import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    createTsgoFacade,
    internalHelpers,
    svelte2tsx,
    type SvelteCompiledToTsx,
    type TsgoFacade
} from 'svelte2tsx/tsgo';
import { createMessageConnection } from 'vscode-jsonrpc';
import { StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';
import { loadProjectSvelteConfig, type SvelteCompilerOptions } from './svelte-config.js';
import { cacheEntry } from './cache.js';
import { findTypeScript, type FoundTypeScript } from './typescript.js';

// stdout is the protocol channel: only the message writer gets the real stdout. Everything else
// written to it (`console.log` and `process.stdout.write` in svelte2tsx, a Svelte config or its
// plugins) goes to stderr, where TS ignores it.
let closed = false;
const writeStdout = process.stdout.write.bind(process.stdout);
const protocolOutput = new Writable({
    write(chunk, encoding, callback) {
        if (closed) {
            callback();
            return;
        }
        writeStdout(chunk, encoding, callback);
    }
});
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

function startServer() {
    const connection = createMessageConnection(
        new StreamMessageReader(process.stdin),
        new StreamMessageWriter(protocolOutput)
    );

    connection.onClose(() => {
        closed = true;
        connection.dispose();
        for (const facade of typescriptFacades.values()) {
            facade.then((f) => f.dispose()).catch(() => {});
        }
        typescriptFacades.clear();
    });

    connection.onRequest(
        'initialize',
        (): InitializeResult => ({
            positionEncoding: 'utf-16',
            diagnosticSource: 'svelte'
        })
    );

    const projects = new Map<string, Project>();
    /** For transforms of projects that weren't opened (shouldn't happen) */
    const unknownProjectContexts = new Map<string, Promise<ProjectContext>>();

    connection.onRequest(
        'openProject',
        async (v: OpenProjectParams): Promise<OpenProjectResult> => {
            const project: Project = {
                params: v,
                contexts: new Map(),
                typingsNamespace: getTypingsNamespace(v.configFileName)
            };
            if (!v.configFileName) {
                projects.set(v.projectHandle, project);
                // The inferred project: its files can belong to different Svelte projects, the Svelte
                // config is loaded on the first transform and not watched
                return { configIdentity: 'inferred project' };
            }
            // The manifest declares `dynamicConfig`: TS asks again when one of the `watchedFiles`
            // changes, and transforms the files again if `configIdentity` changed
            const configPromise = loadProjectSvelteConfig(path.dirname(v.configFileName));
            project.svelteOptions = configPromise.then((config) => config.compilerOptions);
            projects.set(v.projectHandle, project);
            const svelteConfig = await configPromise;
            return {
                configIdentity: `${svelteConfig.identity}\n${project.typingsNamespace}`,
                watchedFiles: svelteConfig.watchedFiles
            };
        }
    );

    connection.onRequest('closeProject', (v: CloseProjectParams) => {
        projects.delete(v.projectHandle);
        return {};
    });

    connection.onRequest('transform', async (v: TransformParams): Promise<TransformResult> => {
        const { fileName, content } = v;
        let context: ProjectContext | undefined;

        try {
            const project = projects.get(v.projectHandle);
            // In the inferred project, configFileName is an empty string
            const resolveTarget = project?.params.configFileName || fileName;
            context = await getOrCreate(
                project?.contexts ?? unknownProjectContexts,
                path.dirname(resolveTarget),
                () => createProjectContext(resolveTarget)
            );
            const { compiler, isSvelte3, globalTypes } = context;

            const svelteOptions = await (project?.svelteOptions ??
                loadProjectSvelteConfig(path.dirname(fileName)).then((c) => c.compilerOptions));
            if (closed) {
                return { text: '', extension: '.js', diagnostics: [] };
            }
            const mode = project?.params.options?.mode === 'dts' ? 'dts' : 'ts';
            const options = {
                filename: fileName,
                isTsFile: 'infer',
                mode,
                // Keep template mappings for editors unless recovery was explicitly disabled.
                emitOnTemplateError:
                    mode === 'ts' &&
                    process.env.SVELTE_TS_CONTENT_MAPPER_EMIT_ON_TEMPLATE_ERROR !== 'false',
                emitJsDoc: true,
                namespace: svelteOptions.namespace,
                typingsNamespace: project?.typingsNamespace ?? DEFAULT_TYPINGS_NAMESPACE,
                accessors: getAccessors(svelteOptions, fileName),
                version: compiler.VERSION,
                shimPaths: globalTypes,
                generateSpanMapping: true,
                isolatedDeclarations: Boolean(
                    project?.params.compilerOptions?.isolatedDeclarations
                ),
                // @ts-expect-error internal
                noSvelteComponentTyped: !isSvelte3
            } satisfies Omit<NonNullable<Parameters<typeof svelte2tsx>[1]>, 'typescript' | 'parse'>;
            const entry = cacheDir
                ? cacheEntry(cacheDir, project?.params.configFileName ?? '', fileName, [
                      context.identity,
                      options,
                      content
                  ])
                : undefined;
            const cached = entry?.get();
            if (cached) {
                return cached;
            }
            const diagnostics: MapperDiagnostic[] = [];
            // -2 distinguishes a recovered template from the script-only fallback (-1),
            // so the language server knows that template usages are still available.
            function onRecoverableError(error: { message: string; position: [number, number] }) {
                const [start, end] = error.position;
                diagnostics.push({
                    messageText: error.message,
                    start,
                    length: end - start,
                    code: -2
                });
            }
            const res = await svelte2tsx(content, {
                ...options,
                typescript: await context.getTypeScript(),
                // Older project compilers ignore the callback.
                parse: (source: string, opts?: object) =>
                    compiler.parse(
                        source,
                        opts && 'loose' in opts && opts.loose
                            ? { ...opts, onRecoverableError }
                            : opts
                    )
            });
            // invalid segments or directives that svelte2tsx dropped (a bug), the rest still works
            const spanMapIssues: string[] | undefined = (res as any).spanMapIssues;
            if (spanMapIssues) {
                console.warn(`Invalid span map for ${fileName}:\n${spanMapIssues.join('\n')}`);
            }

            const result: TransformResult = {
                text: res.code,
                extension: res.isTsFile ? '.ts' : '.js',
                mappings: res.spanMappings ?? [],
                diagnosticDirectives: res.diagnosticDirectives,
                diagnostics
            };
            // Not a result that warned: a cached one would not warn again
            if (!spanMapIssues) {
                entry?.set(result);
            }
            return result;
        } catch (error: any) {
            if (closed) {
                return { text: '', extension: '.js', diagnostics: [] };
            }
            // Only located source errors can use the script-only fallback. Reject unlocated
            // errors so TypeScript reports a failed transform (TS18069), rather than treating
            // an incomplete transform as successful with an ordinary source diagnostic.
            if (error?.start == null) {
                throw error;
            }
            const scriptTags = internalHelpers.extractScriptTags(
                content,
                context && {
                    parse: context.compiler.parse,
                    svelte5Plus: Number(context.compiler.VERSION.split('.')[0]) >= 5
                }
            );
            const isTs = (lang: unknown) => lang === 'ts' || lang === 'typescript';
            const extension =
                isTs(scriptTags.instance?.attributes?.lang) ||
                isTs(scriptTags.module?.attributes?.lang)
                    ? '.ts'
                    : '.js';
            const start = error.start != null ? offsetAt(content, error.start) : 0;
            const diagnostic: MapperDiagnostic = {
                messageText: (error as Error).message,
                start,
                length: error.end != null ? Math.max(0, offsetAt(content, error.end) - start) : 0,
                code: -1
            };

            const script = scriptTags.instance ?? scriptTags.module;
            const length = script ? script.content.end - script.content.start : 0;
            return {
                text: script ? content.slice(script.content.start, script.content.end) : '',
                extension,
                mappings: script
                    ? [[0, length, script.content.start, length, SPAN_MAP_VERBATIM]]
                    : [],
                // Like TS6, only the parse error is reported: TypeScript's errors in the script alone
                // would be guesses (e.g. everything used only in the template is "unused")
                diagnosticDirectives:
                    script && length > 0
                        ? {
                              unusedExpectDirectiveDiagnostics: [],
                              directives: [
                                  [script.content.start, length, 0, length, DIRECTIVE_IGNORE]
                              ]
                          }
                        : undefined,
                diagnostics: [diagnostic]
            };
        }
    });
    connection.listen();
}

startServer();

interface Project {
    params: OpenProjectParams;
    /**
     * Keyed by the directory the project's packages are resolved from: the directory of the tsconfig,
     * so there's one per configured project. The inferred project has no tsconfig, its files resolve
     * from their own directories.
     */
    contexts: Map<string, Promise<ProjectContext>>;
    /** The namespace of the element typings (`svelteOptions.namespace` of the tsconfig) */
    typingsNamespace: string;
    /** The Svelte config of a configured project, loaded by `openProject` */
    svelteOptions?: Promise<SvelteCompilerOptions>;
}

/** What a transform needs that only depends on the project. Resolved on the first transform. */
interface ProjectContext {
    /** `svelte/compiler` of the project */
    compiler: { parse: any; VERSION: string };
    isSvelte3: boolean;
    globalTypes: string[];
    /**
     * The facade svelte2tsx parses the scripts with: TypeScript 7's. Loaded on the first transform
     * that isn't cached; it starts a `tsc --api` process on its first parse.
     */
    getTypeScript(): Promise<TsgoFacade>;
    /** Packages affecting the transform, by location and version */
    identity: string[];
}

const require = createRequire(import.meta.url);
const mapperDir = path.dirname(fileURLToPath(import.meta.url));
const svelte2tsxDir = path.dirname(require.resolve('svelte2tsx/package.json'));
/** Keyed by the TypeScript package directory, so projects using the same TypeScript share it */
const typescriptFacades = new Map<string, Promise<TsgoFacade>>();

// Only svelte-check --incremental opts into the on-disk transform cache.
const cacheDir = process.env.SVELTE_TS_CONTENT_MAPPER_CACHE;

async function createProjectContext(resolveTarget: string): Promise<ProjectContext> {
    const paths = [path.dirname(resolveTarget), mapperDir];
    const compilerPath = require.resolve('svelte/compiler', { paths });
    const { default: compiler } = await import(pathToFileURL(compilerPath).toString());
    const isSvelte3 = compiler.VERSION.split('.')[0] === '3';
    const globalTypes = internalHelpers.get_global_types(
        fsSystem,
        isSvelte3,
        path.dirname(require.resolve('svelte/package.json', { paths })),
        svelte2tsxDir,
        resolveTarget
    );
    // Throws if there is no usable TypeScript; the transform then fails
    const typescript = findTypeScript(paths);
    return {
        compiler,
        isSvelte3,
        globalTypes,
        getTypeScript: () => getTypeScriptFacade(typescript),
        identity: [
            mapperDir,
            require('../package.json').version,
            svelte2tsxDir,
            require('svelte2tsx/package.json').version,
            compilerPath,
            compiler.VERSION,
            typescript.packageDir,
            typescript.version
        ]
    };
}

/**
 * svelte2tsx parses the scripts with the project's TypeScript 7.1+ (see `findTypeScript`), so that
 * it understands the same syntax as the TypeScript running this mapper.
 */
function getTypeScriptFacade({ packageDir, version }: FoundTypeScript): Promise<TsgoFacade> {
    return getOrCreate(typescriptFacades, packageDir, async () => {
        const typescript = await createTsgoFacade({ typescript: packageDir });
        console.warn(`Parsing with TypeScript ${version} (${packageDir})`);
        return typescript;
    });
}

/** Caches the promise, but not a failure (e.g. Svelte not installed yet): that's retried next time */
function getOrCreate<T>(
    cache: Map<string, Promise<T>>,
    key: string,
    create: () => Promise<T>
): Promise<T> {
    let promise = cache.get(key);
    if (!promise) {
        const created = create();
        cache.set(key, created);
        created.catch(() => {
            if (cache.get(key) === created) {
                cache.delete(key);
            }
        });
        promise = created;
    }
    return promise;
}

/** `ts.sys` for `get_global_types`, without loading TypeScript */
const fsSystem = {
    fileExists: (file: string) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false,
    directoryExists: (dir: string) =>
        fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false,
    resolvePath: (file: string) => path.resolve(file),
    readFile: (file: string) => {
        try {
            return fs.readFileSync(file, 'utf-8');
        } catch {
            return undefined;
        }
    },
    writeFile: (file: string, data: string) => fs.writeFileSync(file, data)
};

const DEFAULT_TYPINGS_NAMESPACE = 'svelteHTML';

/**
 * `svelteOptions.namespace` of the tsconfig, e.g. `svelteNative` for Svelte Native. TS doesn't pass
 * it along (it's not a compiler option). Like TS6, only the tsconfig itself counts, not the ones it
 * extends. Parses JSONC without loading TypeScript.
 */
function getTypingsNamespace(configFileName: string): string {
    const text = configFileName ? fsSystem.readFile(configFileName) : undefined;
    if (text) {
        try {
            const namespace = JSON.parse(stripJsonComments(text))?.svelteOptions?.namespace;
            if (typeof namespace === 'string' && namespace) {
                return namespace;
            }
        } catch {
            // ignore unreadable/invalid tsconfig
        }
    }
    return DEFAULT_TYPINGS_NAMESPACE;
}

/** Removes the comments and trailing commas of JSONC, keeping the strings as they are */
function stripJsonComments(text: string): string {
    let result = '';
    let i = 0;
    while (i < text.length) {
        const char = text[i];
        if (char === '"') {
            const start = i++;
            while (i < text.length && text[i] !== '"') {
                i += text[i] === '\\' ? 2 : 1;
            }
            result += text.slice(start, ++i);
        } else if (char === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                i++;
            }
        } else if (char === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end === -1 ? text.length : end + 2;
        } else if (char === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) {
            i++;
        } else {
            result += char;
            i++;
        }
    }
    return result;
}

/**
 * Like TS6: `accessors`, else `customElement` (custom elements have accessors), which can also be a
 * function of the file name (`(options: { filename: string }) => boolean` in Svelte 5)
 */
function getAccessors(options: SvelteCompilerOptions, fileName: string): boolean | undefined {
    if (options.accessors !== undefined) {
        return options.accessors;
    }
    let customElement = options.customElement;
    if (typeof customElement === 'function') {
        try {
            customElement = customElement({ filename: fileName });
        } catch (error) {
            console.warn(
                `compilerOptions.customElement of the Svelte config threw for ${fileName}:`,
                error
            );
            return undefined;
        }
    }
    return customElement == null ? undefined : !!customElement;
}

function offsetAt(text: string, pos: { line?: number; column?: number }): number {
    const line = (pos.line ?? 1) - 1;
    const column = pos.column ?? 0;
    if (line < 0) {
        return 0;
    }
    let currentLine = 0;
    let lineStart = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        if (ch === 13 || ch === 10) {
            if (ch === 13 && text.charCodeAt(i + 1) === 10) {
                i++;
            }
            if (currentLine === line) {
                return Math.max(lineStart, Math.min(lineStart + column, i + 1));
            }
            currentLine++;
            lineStart = i + 1;
        }
    }
    return currentLine === line
        ? Math.max(lineStart, Math.min(lineStart + column, text.length))
        : text.length;
}

/** TS 7 `SpanMapKind.Verbatim` */
const SPAN_MAP_VERBATIM = 0;
/** TS 7 `DiagnosticDirectivePolicy.Ignore` */
const DIRECTIVE_IGNORE = 0;

interface InitializeResult {
    /** The position encoding the mapper will use for all span mapping positions and diagnostic positions. */
    positionEncoding: 'utf-8' | 'utf-16';
    /**
     * The source identifier displayed for mapper-produced diagnostics.
     * Must not be "ts", "tsc", "typescript", or any file extension TypeScript understands.
     */
    diagnosticSource: string;
}

interface OpenProjectParams {
    /** Absolute tsconfig path, or an empty string for a project without a config file. */
    configFileName: string;
    /** Opaque process-local handle assigned by TypeScript. */
    projectHandle: string;
    /** Object from the contentMappers entry, when specified. */
    options?: Record<string, unknown>;
    /** The project's effective compiler options. */
    compilerOptions: {
        isolatedDeclarations?: boolean;
    };
}

interface OpenProjectResult {
    /**
     * Stable fingerprint of all dynamically discovered configuration that can affect transforms.
     * Required, and only allowed, when the mapper declares `dynamicConfig: true`.
     */
    configIdentity?: string;
    /**
     * Absolute file names whose changes may alter configIdentity or transform output.
     * May only be returned when the package declares `dynamicConfig: true`. Do not include
     * the files being transformed; those are watched separately.
     */
    watchedFiles?: string[];
}

interface CloseProjectParams {
    /** Project handle supplied in openProject. */
    projectHandle: string;
}

interface TransformParams {
    fileName: string;
    /** Original content of the file to be transformed. */
    content: string;
    /** Project handle supplied in openProject. */
    projectHandle: string;
}

export interface TransformResult {
    /** Valid JS or TS text that TypeScript can parse. */
    text: string;
    /** The virtual file extension that determines how TypeScript parses this output. */
    extension: '.ts' | '.js';
    /** Mappings between the original and transformed content. */
    mappings?: SvelteCompiledToTsx['spanMappings'];
    /** Framework-specific directives that suppress TypeScript diagnostics in virtual ranges. */
    diagnosticDirectives?: SvelteCompiledToTsx['diagnosticDirectives'];
    /** Parse errors in the original content. */
    diagnostics?: MapperDiagnostic[];
}

/** Start and length are in the specified `positionEncoding`. */
interface MapperDiagnostic {
    messageText: string;
    start: number;
    length: number;
    code?: number;
}
