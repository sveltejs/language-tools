import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as nodeModule from 'module';
import * as path from 'path';
import * as url from 'url';
import { SvelteCheckTs7Error } from 'svelte-language-server/svelte-check-ts7';
import type {
    SvelteCheckTs7CliBackend,
    SvelteCheckTs7CliDiagnostic,
    SvelteCheckTs7CliProject
} from 'svelte-language-server/svelte-check-ts7';
import { parseTypeScriptDiagnostics } from './diagnostics';
import { removeSvelteAmbientDeclarations } from './svelteTypes';
import { getCacheDir } from '../incrementalManifest';
import type { TypeScript7Package } from './typescript';

export interface Config {
    compilerOptions?: { incremental?: boolean; composite?: boolean };
    references?: { path?: string }[];
    contentMappers?: unknown;
    extends?: string | string[];
    [key: string]: unknown;
}

export interface Project {
    tsconfig: string;
    rawConfig: Config;
    referencedBy?: string;
    /** false: rawConfig is the config file's own (plus inherited contentMappers), not --showConfig's */
    configShown?: boolean;
}

interface CompilerResult {
    output: string;
    stdout: string;
    code: number;
}

export interface ResolvedCompiler {
    bin: string;
    nodeScript: boolean;
    packageDirectory: string;
    pkg: TypeScript7Package;
    /** Memoized by nativeExecutable */
    native?: Promise<string | undefined>;
}

const BIN_NAMES: Record<string, string> = {
    tsrs: 'tsrs',
    '@typescript/native-preview': 'tsgo'
};

const BASE_COMPILER_ARGS = [
    '--runExternalCode',
    '--noEmit',
    '--pretty',
    'true',
    '--noErrorTruncation',
    '--locale',
    'en'
];

export function resolveCompiler(pkg: TypeScript7Package): ResolvedCompiler {
    const packageDirectory = path.dirname(pkg.packageJsonPath);
    const packageJson = JSON.parse(fs.readFileSync(pkg.packageJsonPath, 'utf8'));
    const binName = BIN_NAMES[packageJson.name] ?? 'tsc';
    const binEntry =
        typeof packageJson.bin === 'string' ? packageJson.bin : packageJson.bin?.[binName];
    if (typeof binEntry !== 'string') {
        throw new SvelteCheckTs7Error(
            `TypeScript ${pkg.version} (${pkg.packageJsonPath}) has no ${binName} CLI.`
        );
    }
    const bin = path.resolve(packageDirectory, binEntry);
    let header: string;
    try {
        const fd = fs.openSync(bin, 'r');
        try {
            const bytes = Buffer.alloc(256);
            const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
            header = bytes.toString('utf8', 0, length);
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        throw new SvelteCheckTs7Error(`Cannot read TypeScript CLI ${bin}: ${String(error)}`);
    }
    const nodeScript = /\.[cm]?js$/i.test(bin) || /^#![^\r\n]*\bnode\b/.test(header);
    return { bin, nodeScript, packageDirectory, pkg };
}

/**
 * TypeScript 7 and tsrs start with a Node.js launcher whose only job is to find the platform's
 * native executable with `lib/getExePath.js` (which VS Code uses too) and `execve` it. Running
 * that executable directly saves starting Node.js for every compiler run. Without that module, or
 * when it fails (e.g. the platform package is missing, which the launcher reports), the launcher
 * runs as before.
 */
export function nativeExecutable(compiler: ResolvedCompiler): Promise<string | undefined> {
    if (!compiler.nodeScript) {
        return Promise.resolve(undefined);
    }
    return (compiler.native ??= (async () => {
        try {
            const getExePathModule = path.join(compiler.packageDirectory, 'lib', 'getExePath.js');
            if (!fs.existsSync(getExePathModule)) {
                return undefined;
            }
            const getExePath = (await import(url.pathToFileURL(getExePathModule).href))
                .default;
            const executable: unknown = getExePath({ fs, module: nodeModule, path, url });
            return typeof executable === 'string' &&
                path.isAbsolute(executable) &&
                !/\.[cm]?js$/i.test(executable) &&
                fs.statSync(executable).isFile()
                ? executable
                : undefined;
        } catch {
            return undefined;
        }
    })());
}

function compilerEnv(compiler: ResolvedCompiler): NodeJS.ProcessEnv {
    return {
        // The pipeline sets its Svelte config override just before getDiagnostics.
        ...process.env,
        PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? ''),
        SVELTE_CONTENT_MAPPER_TYPESCRIPT:
            process.env.SVELTE_CONTENT_MAPPER_TYPESCRIPT ?? compiler.packageDirectory,
        // Unlike editors, svelte-check must report template parse errors, just like its TS6 path.
        SVELTE_TS_CONTENT_MAPPER_EMIT_ON_TEMPLATE_ERROR: 'false'
    };
}

/**
 * Svelte's declarations and svelte2tsx's shims (which the content mapper references from every
 * Svelte file) are global declarations. When one changes, TypeScript rechecks every file, and an
 * incremental build also computes the declaration signature of every file, which costs more than
 * starting over (tsrs 7.1: ~40% more CPU). So another install of either, a new version or a new
 * pnpm directory, starts a new buildinfo instead, and the one it replaces is deleted.
 */
function globalDeclarationsKey(project: Project): string {
    const identify = (name: string, directory: string) => {
        try {
            const packageJson = fs.realpathSync(
                require.resolve(`${name}/package.json`, { paths: [directory] })
            );
            const { version } = JSON.parse(fs.readFileSync(packageJson, 'utf8'));
            return { packageJson, version };
        } catch {
            return undefined; // not installed, or not resolvable like this: key unaffected
        }
    };
    const directory = path.dirname(project.tsconfig);
    const mappers = Array.isArray(project.rawConfig.contentMappers)
        ? project.rawConfig.contentMappers
        : [];
    const svelte2tsx = mappers.map((mapper) => {
        const name = (mapper as { package?: unknown } | undefined)?.package;
        const mapperPackage = typeof name === 'string' ? identify(name, directory) : undefined;
        return mapperPackage && identify('svelte2tsx', path.dirname(mapperPackage.packageJson));
    });
    return createHash('sha256')
        .update(JSON.stringify([identify('svelte', directory), svelte2tsx]))
        .digest('hex')
        .slice(0, 16);
}

function buildInfoPath(
    compiler: ResolvedCompiler,
    root: string,
    project: Project,
    workspacePath?: string
): string {
    // Stable across processes, but never collide with another config or compiler install.
    // TypeScript only creates this file/directory when incremental checking is enabled.
    const directory = path.join(getCacheDir(workspacePath ?? path.dirname(root)), 'ts7');
    const prefix = createHash('sha256')
        .update(
            JSON.stringify([project.tsconfig, compiler.pkg.packageJsonPath, compiler.pkg.version])
        )
        .digest('hex');
    const name = `${prefix}.${globalDeclarationsKey(project)}.tsbuildinfo`;
    removeReplacedBuildInfo(directory, prefix, name);
    return path.join(directory, name);
}

/** Deletes this config's buildinfo files for other global declarations (and the unkeyed name) */
function removeReplacedBuildInfo(directory: string, prefix: string, current: string): void {
    let files: string[];
    try {
        files = fs.readdirSync(directory);
    } catch {
        return;
    }
    for (const file of files) {
        if (
            file !== current &&
            file.startsWith(prefix + '.') &&
            file.endsWith('.tsbuildinfo') &&
            /^[0-9a-f]*$/.test(file.slice(prefix.length + 1, -'.tsbuildinfo'.length))
        ) {
            try {
                fs.unlinkSync(path.join(directory, file));
            } catch {
                // Another check may have replaced it already.
            }
        }
    }
}

export function checkCompilerArgs(
    compiler: ResolvedCompiler,
    root: string,
    project: Project,
    options: { incremental?: boolean; workspacePath?: string; watch?: boolean }
): string[] {
    const args = [
        '--project',
        project.tsconfig,
        ...(options.watch ? ['--watch', '--preserveWatchOutput'] : []),
        ...BASE_COMPILER_ARGS,
        '--listFiles',
        // explainFiles wins over listFiles and replaces its absolute paths with prose.
        // Membership is internal metadata, regardless of the user's presentation options.
        '--explainFiles',
        'false',
        // Even an inherited incremental/composite setting on an invalid config must never
        // write buildinfo into the project. The CLI accepts this path without enabling caching.
        '--tsBuildInfoFile',
        buildInfoPath(compiler, root, project, options.workspacePath)
    ];
    if (
        options.incremental ||
        project.rawConfig.compilerOptions?.incremental ||
        project.rawConfig.compilerOptions?.composite
    ) {
        args.push('--incremental', 'true');
    }
    return args;
}

export function spawnCompiler(
    compiler: ResolvedCompiler,
    tsconfig: string,
    args: string[],
    /** The launcher's native executable, from nativeExecutable */
    executable?: string
): { child: ChildProcessWithoutNullStreams; command: string } {
    const viaNode = compiler.nodeScript && !executable;
    const command = executable ?? (viaNode ? process.execPath : compiler.bin);
    const child = spawn(command, viaNode ? [compiler.bin, ...args] : args, {
        cwd: path.dirname(tsconfig),
        env: compilerEnv(compiler),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    return { child, command };
}

export function isCompilerFailure(
    output: string,
    parsed: readonly SvelteCheckTs7CliDiagnostic[],
    expectDiagnostics: boolean
): boolean {
    const plain = stripAnsi(output);
    return (
        (expectDiagnostics && parsed.length === 0) ||
        /(?:^|\n)(?:panic:|fatal error:|(?:[\w.]*Error):|thread ['"].* panicked|\s*at .+\(.+:\d+:\d+\))/m.test(
            plain
        ) ||
        (parsed.length === 0 &&
            /(?:^|\n)[^\n]*\b(?:error|warning)\s+(?:TS|svelte-)\S*:/i.test(plain))
    );
}

export function projectReferences(project: Project): string[] {
    if (!Array.isArray(project.rawConfig.references)) return [];
    const dir = path.dirname(project.tsconfig);
    return project.rawConfig.references
        .filter((ref): ref is { path: string } => typeof ref?.path === 'string')
        .map((ref) => toConfigPath(path.resolve(dir, ref.path)));
}

export async function runShowConfig(compiler: ResolvedCompiler, project: Project): Promise<Config> {
    assertConfigExists(project);
    const shown = await runCompiler(compiler, project.tsconfig, [
        '--project',
        project.tsconfig,
        ...BASE_COMPILER_ARGS,
        '--showConfig'
    ]);
    const configDiagnostics = parseDiagnosticsOrThrow(shown, project);
    let rawConfig: Config | undefined;
    if (shown.code === 0) {
        try {
            rawConfig = JSON.parse(shown.stdout);
        } catch {
            // Handled below alongside nonzero exits.
        }
    }
    if (!rawConfig) {
        // Config errors are reported by the final checking pass, not replaced by JSON
        // parse errors. Direct references still let us discover the rest of a solution.
        if (configDiagnostics.length === 0) {
            throw new SvelteCheckTs7Error(
                `TypeScript CLI --showConfig returned no configuration for ${project.tsconfig}:\n${shown.output.trim()}`
            );
        }
        rawConfig = readConfig(project.tsconfig) ?? {};
    }
    if (!('contentMappers' in rawConfig)) {
        const mappers = inheritedMappers(project.tsconfig);
        if (mappers !== undefined) {
            rawConfig.contentMappers = mappers;
        }
    }
    return rawConfig;
}

/**
 * A config's own `references`, read from its file: TypeScript never inherits `references` through
 * `extends`, so a config file that parses and has none has no referenced projects. Then the check
 * itself reports config errors, and --showConfig is only asked for if the metadata is needed
 * (see createTypeScript7CliBackend). Undefined when the file must be shown by the compiler.
 */
function configWithoutReferences(project: Project): Config | undefined {
    assertConfigExists(project);
    const config = readConfig(project.tsconfig);
    if (!config || 'references' in config) {
        return undefined;
    }
    if (!('contentMappers' in config)) {
        const mappers = inheritedMappers(project.tsconfig);
        if (mappers !== undefined) {
            config.contentMappers = mappers;
        }
    }
    return config;
}

export async function discoverProjectGraph(
    compiler: ResolvedCompiler,
    root: string,
    options: { showConfigOnlyForReferences?: boolean } = {}
): Promise<Project[]> {
    const graph: Project[] = [{ tsconfig: root, rawConfig: {} }];
    const seen = new Set([configKey(root)]);
    for (const project of graph) {
        const unshown = options.showConfigOnlyForReferences
            ? configWithoutReferences(project)
            : undefined;
        project.rawConfig = unshown ?? (await runShowConfig(compiler, project));
        project.configShown = !unshown;
        for (const referenced of projectReferences(project)) {
            const key = configKey(referenced);
            if (!seen.has(key)) {
                seen.add(key);
                graph.push({
                    tsconfig: referenced,
                    rawConfig: {},
                    referencedBy: project.tsconfig
                });
            }
        }
    }
    return graph;
}

function parseDiagnosticsOrThrow(
    result: CompilerResult,
    project: Project
): SvelteCheckTs7CliDiagnostic[] {
    const parsed = parseTypeScriptDiagnostics(result.output, path.dirname(project.tsconfig));
    // Normal tsc exit codes are 0 (success), 1 (diagnostics, no emit) and 2 (emit skipped).
    // A crash with a diagnostic printed before it must not be mistaken for a normal check.
    if (
        result.code > 2 ||
        result.code < 0 ||
        isCompilerFailure(result.output, parsed, result.code !== 0)
    ) {
        throw new SvelteCheckTs7Error(
            `TypeScript CLI failed for ${project.tsconfig} (exit ${result.code}):\n${result.output.trim()}`
        );
    }
    return parsed;
}

/**
 * The compiler CLI is the authority for config parsing, file discovery and diagnostics. In
 * particular, --showConfig's roots aren't a program's file list: only --listFiles follows imports
 * (including mapped Svelte imports outside include). Each reference is loaded with its own config.
 *
 * We deliberately don't use --build: it can emit users' JS/declarations, and --build --noEmit
 * cannot supply declarations to dependent projects. Consequently native reference diagnostics
 * such as TS6305/TS6310 are retained; this backend does not emulate the API's source redirects.
 */
export function createTypeScript7CliBackend(
    pkg: TypeScript7Package,
    tsconfig: string,
    options: { incremental?: boolean; workspacePath?: string }
): SvelteCheckTs7CliBackend {
    const root = toConfigPath(path.resolve(tsconfig));
    const compiler = resolveCompiler(pkg);
    let disposed = false;
    // Also serialize overlapping watch requests so ambient edits and buildinfo don't race.
    let pending = Promise.resolve<readonly SvelteCheckTs7CliProject[]>([]);

    async function collect(): Promise<readonly SvelteCheckTs7CliProject[]> {
        if (disposed) {
            throw new SvelteCheckTs7Error('The TypeScript CLI backend has been disposed.');
        }
        const graph = await discoverProjectGraph(compiler, root, {
            showConfigOnlyForReferences: true
        });

        const configs = graph.map((project) => project.tsconfig);
        // Patch each configured project's own Svelte before the compiler runs. A complete native
        // file list can reveal additional private Svelte installs; only recheck if those changed.
        await patchSvelteAmbientDeclarations(configs);
        for (;;) {
            const results: SvelteCheckTs7CliProject[] = [];
            for (const project of graph) {
                assertConfigExists(project);
                const checked = await runCompiler(
                    compiler,
                    project.tsconfig,
                    checkCompilerArgs(compiler, root, project, options)
                );
                const files = programFiles(checked.stdout, path.dirname(project.tsconfig));
                const diagnostics = parseDiagnosticsOrThrow(checked, project);
                // Without Svelte files, the effective contentMappers tell a missing content mapper
                // from a project without components: ask the compiler, as before.
                if (project.configShown === false && !files.some(isSvelteFile)) {
                    project.rawConfig = await runShowConfig(compiler, project);
                    project.configShown = true;
                }
                results.push({
                    tsconfig: project.tsconfig,
                    rawConfig: project.rawConfig,
                    files,
                    diagnostics
                });
            }
            const patched = await patchSvelteAmbientDeclarations(
                [], // no need to search package.json next to tsconfig.json again
                [...new Set(results.flatMap((project) => project.files))]
            );
            if (patched.length === 0) {
                return results;
            }
        }
    }

    return {
        getDiagnostics() {
            const next = pending.then(collect, collect);
            pending = next;
            return next;
        },
        async dispose() {
            disposed = true;
            await pending.catch(() => {});
        }
    };
}

export async function patchSvelteAmbientDeclarations(
    configs: readonly string[],
    files?: readonly string[]
): Promise<string[]> {
    try {
        return await removeSvelteAmbientDeclarations(configs, files);
    } catch (error) {
        if (error instanceof SvelteCheckTs7Error) throw error;
        throw new SvelteCheckTs7Error(
            `Cannot prepare Svelte declarations for TypeScript: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

async function runCompiler(
    compiler: ResolvedCompiler,
    tsconfig: string,
    args: string[]
): Promise<CompilerResult> {
    const executable = await nativeExecutable(compiler);
    return new Promise((resolve, reject) => {
        const { child, command } = spawnCompiler(compiler, tsconfig, args, executable);
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
        child.on('error', (error) => {
            reject(
                new SvelteCheckTs7Error(`Cannot start TypeScript CLI ${command}: ${error.message}`)
            );
        });
        child.on('close', (code, signal) => {
            // Don't interleave user/mapper stderr logs into a pretty diagnostic's source excerpt.
            const output = stdout + (stderr ? '\n' + stderr : '');
            if (signal || code === null) {
                reject(
                    new SvelteCheckTs7Error(
                        `TypeScript CLI terminated (${signal ?? 'unknown exit status'}):\n${output}`
                    )
                );
            } else {
                resolve({ output, stdout, code });
            }
        });
    });
}

function isSvelteFile(file: string): boolean {
    return file.toLowerCase().endsWith('.svelte');
}

export function stripAnsi(text: string): string {
    return text.replace(/\u001b\[[0-9;]*m/g, '');
}

export function programFiles(output: string, cwd: string): string[] {
    // Native --listFiles prints one absolute path per line, even with --pretty. Don't confuse
    // source excerpts, error messages or summary lines with file names (paths may contain spaces).
    return [
        ...new Set(
            stripAnsi(output)
                .split(/\r?\n/)
                .filter(
                    (line) =>
                        path.isAbsolute(line) &&
                        !/\s(?:error|warning|suggestion|message)\s+[\w.-]+:/i.test(line)
                )
                .map((file) => path.resolve(cwd, file))
        )
    ];
}

export function toConfigPath(file: string): string {
    return path.extname(file).toLowerCase() === '.json' ? file : path.join(file, 'tsconfig.json');
}

export function isConfigFile(tsconfig: string): boolean {
    try {
        return fs.statSync(tsconfig).isFile();
    } catch {
        return false;
    }
}

export function missingConfigError(
    project: Pick<Project, 'tsconfig' | 'referencedBy'>
): SvelteCheckTs7Error {
    return new SvelteCheckTs7Error(
        `TypeScript could not load ${project.tsconfig}` +
            (project.referencedBy
                ? `, which ${project.referencedBy} references. Its files would not be checked.`
                : '')
    );
}

function assertConfigExists(project: Project): void {
    if (isConfigFile(project.tsconfig)) return;
    // A deleted or inaccessible config must never turn into a partially checked solution.
    throw missingConfigError(project);
}

export function configKey(file: string): string {
    try {
        file = fs.realpathSync(file);
    } catch {
        // Missing configs still participate in discovery so their diagnostics aren't lost.
    }
    return process.platform === 'win32' ? file.toLowerCase() : file;
}

function extendedFiles(config: Config, tsconfig: string): string[] {
    const bases = Array.isArray(config.extends) ? config.extends : [config.extends];
    const dir = path.dirname(tsconfig);
    return bases
        .filter((base): base is string => typeof base === 'string')
        .map((base) => resolveExtends(base, dir))
        .filter((resolved): resolved is string => !!resolved);
}

export function collectExtendedConfigs(file: string, seen = new Set<string>()): string[] {
    const key = configKey(file);
    if (seen.has(key)) return [];
    seen.add(key);
    const config = readConfig(file);
    if (!config) return [];
    return extendedFiles(config, file).flatMap((resolved) => [
        resolved,
        ...collectExtendedConfigs(resolved, seen)
    ]);
}

/** Only a fallback for metadata omitted by --showConfig; never a compiler config parser. */
function readConfig(file: string): Config | undefined {
    try {
        const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        // Preserve string literals, replacing only comments and commas outside strings.
        const uncommented = text.replace(
            /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
            (match) => (match.startsWith('"') ? match : ' ')
        );
        const config = JSON.parse(
            uncommented.replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (match) =>
                match.startsWith('"') ? match : ''
            )
        );
        return config && typeof config === 'object' && !Array.isArray(config) ? config : undefined;
    } catch {
        return undefined; // The compiler owns missing-file/JSON/extends diagnostics.
    }
}

function inheritedMappers(file: string, seen = new Set<string>()): unknown {
    const key = configKey(file);
    if (seen.has(key)) return undefined;
    const config = readConfig(file);
    if (!config) return undefined;
    if ('contentMappers' in config) return config.contentMappers;
    const nextSeen = new Set(seen).add(key);
    let result: unknown;
    for (const resolved of extendedFiles(config, file)) {
        const mappers = inheritedMappers(resolved, nextSeen);
        if (mappers !== undefined) result = mappers;
    }
    return result;
}

function resolveExtends(base: string, directory: string): string | undefined {
    if (base.startsWith('.') || path.isAbsolute(base)) {
        const resolved = path.resolve(directory, base);
        return [resolved, resolved + '.json'].find(isConfigFile);
    }
    try {
        const packageJson = require.resolve(base + '/package.json', { paths: [directory] });
        const config = JSON.parse(fs.readFileSync(packageJson, 'utf8')).tsconfig;
        if (typeof config === 'string') {
            return path.resolve(path.dirname(packageJson), config);
        }
    } catch {
        // Config subpaths and export-restricted packages need not expose package.json.
    }
    for (const name of [base, base + '.json', base + '/tsconfig.json']) {
        try {
            const resolved = require.resolve(name, { paths: [directory] });
            if (resolved.endsWith('.json')) {
                return resolved;
            }
        } catch {
            // Native --showConfig reports unresolved extends.
        }
    }
    return undefined;
}
