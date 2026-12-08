import { spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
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
}

export interface CompilerResult {
    output: string;
    stdout: string;
    code: number;
}

export interface ResolvedCompiler {
    bin: string;
    nodeScript: boolean;
    packageDirectory: string;
    pkg: TypeScript7Package;
}

export function resolveCompiler(pkg: TypeScript7Package): ResolvedCompiler {
    const packageDirectory = path.dirname(pkg.packageJsonPath);
    const packageJson = JSON.parse(fs.readFileSync(pkg.packageJsonPath, 'utf8'));
    const binName =
        packageJson.name === 'tsrs'
            ? 'tsrs'
            : packageJson.name === '@typescript/native-preview'
              ? 'tsgo'
              : 'tsc';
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
            const bytes = new Uint8Array(256);
            const length = fs.readSync(fd, bytes, 0, bytes.length, 0);
            header = Buffer.from(bytes.subarray(0, length)).toString();
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        throw new SvelteCheckTs7Error(`Cannot read TypeScript CLI ${bin}: ${String(error)}`);
    }
    const nodeScript = /\.[cm]?js$/i.test(bin) || /^#![^\r\n]*\bnode\b/.test(header);
    return { bin, nodeScript, packageDirectory, pkg };
}

export function compilerEnv(compiler: ResolvedCompiler): NodeJS.ProcessEnv {
    return {
        // The pipeline sets its Svelte config override just before getDiagnostics.
        ...process.env,
        PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? ''),
        SVELTE_CONTENT_MAPPER_TYPESCRIPT:
            process.env.SVELTE_CONTENT_MAPPER_TYPESCRIPT ?? compiler.packageDirectory
    };
}

export function buildInfoPath(
    compiler: ResolvedCompiler,
    root: string,
    tsconfig: string,
    workspacePath?: string
): string {
    // Stable across processes, but never collide with another config or compiler install.
    // TypeScript only creates this file/directory when incremental checking is enabled.
    return path.join(
        getCacheDir(workspacePath ?? path.dirname(root)),
        'ts7',
        createHash('sha256')
            .update(JSON.stringify([tsconfig, compiler.pkg.packageJsonPath, compiler.pkg.version]))
            .digest('hex') + '.tsbuildinfo'
    );
}

export function hasCompilerCrash(output: string): boolean {
    return /(?:^|\n)(?:panic:|fatal error:|(?:[\w.]*Error):|thread ['"].* panicked|\s*at .+\(.+:\d+:\d+\))/m.test(
        stripAnsi(output)
    );
}

export function isIncrementalProject(project: Project, incrementalOption?: boolean): boolean {
    return !!(
        incrementalOption ||
        project.rawConfig.compilerOptions?.incremental ||
        project.rawConfig.compilerOptions?.composite
    );
}

export async function runShowConfig(compiler: ResolvedCompiler, project: Project): Promise<Config> {
    assertConfigExists(project);
    const args = [
        '--project',
        project.tsconfig,
        '--runExternalCode',
        '--noEmit',
        '--pretty',
        'true',
        '--noErrorTruncation',
        '--locale',
        'en',
        '--showConfig'
    ];
    const shown = await runCompiler(
        compiler.nodeScript ? process.execPath : compiler.bin,
        compiler.nodeScript ? [compiler.bin, ...args] : args,
        path.dirname(project.tsconfig),
        compilerEnv(compiler)
    );
    const configDiagnostics = parseDiagnosticsOrThrow(shown, project);
    let rawConfig: Config;
    try {
        rawConfig = JSON.parse(shown.stdout);
        if (shown.code !== 0) {
            throw new Error('Nonzero --showConfig exit');
        }
    } catch {
        // Config errors are reported by the final checking pass, not replaced by JSON
        // parse errors. Direct references still let us discover the rest of a solution.
        if (configDiagnostics.length === 0) {
            throw new SvelteCheckTs7Error(
                `TypeScript CLI --showConfig returned no configuration for ${project.tsconfig}:\n${shown.output.trim()}`
            );
        }
        rawConfig = readConfig(project.tsconfig) ?? {};
    }
    if (!Object.prototype.hasOwnProperty.call(rawConfig, 'contentMappers')) {
        const mappers = inheritedMappers(project.tsconfig, new Set());
        if (mappers !== undefined) {
            rawConfig.contentMappers = mappers;
        }
    }
    return rawConfig;
}

export async function discoverProjectGraph(
    compiler: ResolvedCompiler,
    root: string,
    onReference?: (referenced: string) => void
): Promise<Project[]> {
    const graph: Project[] = [{ tsconfig: root, rawConfig: {} }];
    const seen = new Set([configKey(root)]);
    for (const project of graph) {
        project.rawConfig = await runShowConfig(compiler, project);
        const references = project.rawConfig.references;
        for (const reference of Array.isArray(references) ? references : []) {
            if (typeof reference?.path !== 'string') {
                continue; // Native config diagnostics explain malformed references.
            }
            const referenced = toConfigPath(
                path.resolve(path.dirname(project.tsconfig), reference.path)
            );
            onReference?.(referenced);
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
    const cwd = path.dirname(project.tsconfig);
    const parsed = parseTypeScriptDiagnostics(result.output, cwd);
    // Normal tsc exit codes are 0 (success), 1 (diagnostics, no emit) and 2 (emit skipped).
    // A crash with a diagnostic printed before it must not be mistaken for a normal check.
    if (
        result.code > 2 ||
        result.code < 0 ||
        (result.code !== 0 && parsed.length === 0) ||
        hasCompilerCrash(result.output) ||
        (parsed.length === 0 &&
            /(?:^|\n)[^\n]*\b(?:error|warning)\s+(?:TS|svelte-)\S*:/i.test(
                stripAnsi(result.output)
            ))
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
    let watchDirectories = new Set([path.dirname(root)]);
    // Also serialize overlapping watch requests so ambient edits and buildinfo don't race.
    let pending = Promise.resolve<readonly SvelteCheckTs7CliProject[]>([]);

    async function compile(project: Project) {
        assertConfigExists(project);
        const incremental = isIncrementalProject(project, options.incremental);
        const args = [
            '--project',
            project.tsconfig,
            '--runExternalCode',
            '--noEmit',
            '--pretty',
            'true',
            '--noErrorTruncation',
            '--locale',
            'en',
            '--listFiles',
            // explainFiles wins over listFiles and replaces its absolute paths with prose.
            // Membership is internal metadata, regardless of the user's presentation options.
            '--explainFiles',
            'false',
            // Even an inherited incremental/composite setting on an invalid config must never
            // write buildinfo into the project. The CLI accepts this path without enabling caching.
            '--tsBuildInfoFile',
            buildInfoPath(compiler, root, project.tsconfig, options.workspacePath)
        ];
        if (incremental) {
            args.push('--incremental', 'true');
        }
        return runCompiler(
            compiler.nodeScript ? process.execPath : compiler.bin,
            compiler.nodeScript ? [compiler.bin, ...args] : args,
            path.dirname(project.tsconfig),
            compilerEnv(compiler)
        );
    }

    async function collect(): Promise<readonly SvelteCheckTs7CliProject[]> {
        if (disposed) {
            throw new SvelteCheckTs7Error('The TypeScript CLI backend has been disposed.');
        }
        // Publish each discovered directory before its config is checked. On failure watch mode
        // still needs to observe repairs to missing references outside the root directory.
        watchDirectories = new Set([path.dirname(root)]);
        const graph = await discoverProjectGraph(compiler, root, (referenced) => {
            watchDirectories.add(path.dirname(referenced));
        });

        const configs = graph.map((project) => project.tsconfig);
        // Patch each configured project's own Svelte before the compiler runs. A complete native
        // file list can reveal additional private Svelte installs; only recheck if those changed.
        await patchSvelteAmbientDeclarations(configs);
        for (;;) {
            const results: SvelteCheckTs7CliProject[] = [];
            for (const project of graph) {
                const checked = await compile(project);
                const parsed = parseDiagnosticsOrThrow(checked, project);
                const files = programFiles(checked.stdout, path.dirname(project.tsconfig));
                results.push({
                    tsconfig: project.tsconfig,
                    rawConfig: project.rawConfig,
                    files,
                    diagnostics: parsed
                });
            }
            const patched = await patchSvelteAmbientDeclarations(configs, [
                ...new Set(results.flatMap((project) => project.files))
            ]);
            if (patched.length === 0) {
                return results;
            }
        }
    }

    return {
        getWatchDirectories() {
            return [...watchDirectories];
        },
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

function runCompiler(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv
): Promise<CompilerResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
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

export function collectExtendedConfigs(file: string, seen = new Set<string>()): string[] {
    const key = configKey(file);
    if (seen.has(key)) {
        return [];
    }
    seen.add(key);
    const config = readConfig(file);
    if (!config) {
        return [];
    }
    const bases = Array.isArray(config.extends) ? config.extends : [config.extends];
    const extended: string[] = [];
    for (const base of bases) {
        if (typeof base !== 'string') {
            continue;
        }
        const resolved = resolveExtends(base, path.dirname(file));
        if (resolved) {
            extended.push(resolved, ...collectExtendedConfigs(resolved, seen));
        }
    }
    return extended;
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

function inheritedMappers(file: string, seen: Set<string>): unknown {
    const key = configKey(file);
    if (seen.has(key)) {
        return undefined;
    }
    seen.add(key);
    const config = readConfig(file);
    if (!config) {
        return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(config, 'contentMappers')) {
        return config.contentMappers;
    }
    const bases = Array.isArray(config.extends) ? config.extends : [config.extends];
    let result: unknown;
    for (const base of bases) {
        if (typeof base !== 'string') {
            continue;
        }
        const resolved = resolveExtends(base, path.dirname(file));
        if (resolved) {
            const mappers = inheritedMappers(resolved, new Set(seen));
            if (mappers !== undefined) {
                result = mappers;
            }
        }
    }
    return result;
}

function resolveExtends(base: string, directory: string): string | undefined {
    if (base.startsWith('.') || path.isAbsolute(base)) {
        const resolved = path.resolve(directory, base);
        return [resolved, resolved + '.json'].find((file) => {
            try {
                return fs.statSync(file).isFile();
            } catch {
                return false;
            }
        });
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
