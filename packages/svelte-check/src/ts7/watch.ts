import { ChildProcess, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    SvelteCheckTs7,
    SvelteCheckTs7CliBackend,
    SvelteCheckTs7CliDiagnostic,
    SvelteCheckTs7CliProject,
    SvelteCheckTs7Error
} from 'svelte-language-server/svelte-check-ts7';
import { SvelteCheckCliOptions } from '../options';
import { writeDiagnostics } from '../output';
import { Writer } from '../writers';
import { parseTypeScriptDiagnostics } from './diagnostics';
import {
    buildInfoPath,
    collectExtendedConfigs,
    compilerEnv,
    Config,
    configKey,
    discoverProjectGraph,
    hasCompilerCrash,
    isConfigFile,
    isIncrementalProject,
    missingConfigError,
    patchSvelteAmbientDeclarations,
    programFiles,
    Project,
    resolveCompiler,
    runShowConfig,
    stripAnsi,
    toConfigPath
} from './projects';
import type { TypeScript7Package } from './typescript';

/**
 * Native `tsc --watch` cycle markers (with `--locale en --preserveWatchOutput`).
 * Note: deleting a tsconfig emits `error TS5083` + `Watching for file changes.` without a
 * preceding `File change detected...` header, so cycles are framed by the trailing marker.
 */
const WATCH_START_REGEX =
    /\b(?:Starting compilation in watch mode|File change detected\. Starting incremental compilation)\.\.\./;
const WATCH_DONE_REGEX = /(?:\bFound (\d+) errors?\.\s*)?Watching for file changes\.\s*$/;

const SVELTE_FILE_REGEX = /\.svelte$/i;
const DECLARATION_FILE_REGEX = /\.d\.[cm]?ts$/i;
const NODE_MODULES_REGEX = /[\\/]node_modules[\\/]/;

/** Short window to coalesce multi-project watch cycles triggered by a shared file edit. */
const COALESCE_MS = 150;

export interface TypeScript7WatchBackend extends SvelteCheckTs7CliBackend {
    /**
     * Discovers the project graph, starts `tsc --watch` per project, waits for the initial check
     * to finish, and invokes `onUpdate` for the initial result and every subsequent real change.
     */
    start(onUpdate: () => Promise<void> | void): Promise<void>;
    /** `.svelte` files whose on-disk content changed since the previous emitted pass. */
    takeChangedSvelteFiles(): string[];
}

interface WatchedProject extends Project {
    extendedConfigs: string[];
    configFingerprint: string;
    files: string[];
    diagnostics: SvelteCheckTs7CliDiagnostic[];
    ready: boolean;
    compiling: boolean;
    missing: boolean;
    fatalError?: SvelteCheckTs7Error;
    child?: ChildProcess;
    stopping: boolean;
    dispose(): Promise<void>;
}

interface EmittedState {
    errorKey: string | undefined;
    structureKey: string;
    svelteHashes: Map<string, string>;
    fileStats: Map<string, string>;
}

/**
 * Persistent `tsc --watch` backend for TypeScript 7.1+.
 *
 * Delegates file watching to native `tsc --watch` (one process per project in the reference graph)
 * rather than chokidar, avoiding per-directory/per-file descriptor exhaustion while keeping both
 * TypeScript's in-memory program and `@sveltejs/ts-content-mapper` warm across edits.
 */
export function createTypeScript7WatchBackend(
    pkg: TypeScript7Package,
    tsconfig: string,
    options: { incremental?: boolean; workspacePath?: string }
): TypeScript7WatchBackend {
    const root = toConfigPath(path.resolve(tsconfig));
    const compiler = resolveCompiler(pkg);

    let disposed = false;
    let started = false;
    let graph: WatchedProject[] = [];
    const byKey = new Map<string, WatchedProject>();
    const seenDeclarations = new Set<string>();
    const pendingChangedSvelteFiles = new Set<string>();

    let syncDepth = 0;
    let coalesceTimer: NodeJS.Timeout | undefined;
    let lastEmitted: EmittedState | undefined;
    const lastSvelteHashes = new Map<string, string>();
    let onUpdateCallback: (() => Promise<void> | void) | undefined;
    let startupResolve: (() => void) | undefined;
    let startupReject: ((error: unknown) => void) | undefined;
    let cycleChain = Promise.resolve();

    function spawnProjectWatcher(project: Project): WatchedProject {
        const extendedConfigs = collectExtendedConfigs(project.tsconfig);
        const entry: WatchedProject = {
            tsconfig: project.tsconfig,
            rawConfig: project.rawConfig,
            referencedBy: project.referencedBy,
            extendedConfigs,
            configFingerprint: fingerprintConfigs(project.tsconfig, extendedConfigs),
            files: [],
            diagnostics: [],
            ready: false,
            compiling: true,
            missing: false,
            stopping: false,
            async dispose() {
                if (entry.stopping) return;
                entry.stopping = true;
                const child = entry.child;
                if (!child || child.exitCode !== null || child.signalCode !== null) {
                    return;
                }
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, 1000);
                    timer.unref?.();
                    child.once('close', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    try {
                        child.kill('SIGTERM');
                    } catch {
                        clearTimeout(timer);
                        resolve();
                    }
                });
            }
        };

        const args = [
            '--project',
            project.tsconfig,
            '--watch',
            '--preserveWatchOutput',
            '--runExternalCode',
            '--noEmit',
            '--pretty',
            'true',
            '--noErrorTruncation',
            '--locale',
            'en',
            '--listFiles',
            '--explainFiles',
            'false',
            '--tsBuildInfoFile',
            buildInfoPath(compiler, root, project.tsconfig, options.workspacePath)
        ];
        if (isIncrementalProject(project, options.incremental)) {
            args.push('--incremental', 'true');
        }

        const command = compiler.nodeScript ? process.execPath : compiler.bin;
        const spawnArgs = compiler.nodeScript ? [compiler.bin, ...args] : args;
        const child = spawn(command, spawnArgs, {
            cwd: path.dirname(project.tsconfig),
            env: compilerEnv(compiler),
            stdio: ['ignore', 'pipe', 'pipe']
        });
        entry.child = child;

        let stdoutBuf = '';
        let cycleStdout = '';
        let cycleStderr = '';

        const handleLine = (rawLine: string) => {
            if (entry.stopping || disposed) return;
            const plain = stripAnsi(rawLine);

            if (WATCH_START_REGEX.test(plain)) {
                entry.compiling = true;
                cycleStdout = '';
                cycleStderr = '';
                clearTimeout(coalesceTimer);
                return;
            }

            const doneMatch = WATCH_DONE_REGEX.exec(plain);
            if (doneMatch) {
                const stdout = cycleStdout;
                const stderr = cycleStderr;
                cycleStdout = '';
                cycleStderr = '';
                const output = stdout + (stderr ? '\n' + stderr : '');
                const reportedErrors =
                    doneMatch[1] !== undefined ? Number(doneMatch[1]) : undefined;

                if (!isConfigFile(entry.tsconfig)) {
                    entry.missing = true;
                    entry.files = [];
                    entry.diagnostics = [];
                    entry.fatalError = undefined;
                } else {
                    entry.missing = false;
                    const parsed = parseTypeScriptDiagnostics(output, path.dirname(entry.tsconfig));
                    if (
                        hasCompilerCrash(output) ||
                        (reportedErrors !== undefined &&
                            reportedErrors > 0 &&
                            parsed.length === 0) ||
                        (parsed.length === 0 &&
                            /(?:^|\n)[^\n]*\b(?:error|warning)\s+(?:TS|svelte-)\S*:/i.test(
                                stripAnsi(output)
                            ))
                    ) {
                        entry.fatalError = new SvelteCheckTs7Error(
                            `TypeScript CLI watch failed for ${entry.tsconfig}:\n${output.trim()}`
                        );
                        entry.files = [];
                        entry.diagnostics = [];
                    } else {
                        entry.fatalError = undefined;
                        entry.diagnostics = parsed;
                        entry.files = programFiles(stdout, path.dirname(entry.tsconfig));
                    }
                }

                entry.compiling = false;
                entry.ready = true;
                queueCycleComplete(entry);
                return;
            }

            cycleStdout += rawLine + '\n';
        };

        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            if (entry.stopping || disposed) return;
            stdoutBuf += chunk;
            const lines = stdoutBuf.split(/\r?\n/);
            stdoutBuf = lines.pop() ?? '';
            for (const line of lines) {
                handleLine(line);
            }
        });

        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            if (entry.stopping || disposed) return;
            cycleStderr += chunk;
        });

        child.on('error', (error) => {
            if (entry.stopping || disposed) return;
            entry.fatalError = new SvelteCheckTs7Error(
                `Cannot start TypeScript CLI ${command}: ${error.message}`
            );
            entry.compiling = false;
            entry.ready = true;
            queueCycleComplete(entry);
        });

        child.on('close', (code, signal) => {
            if (entry.stopping || disposed) return;
            const output = (
                cycleStdout +
                stdoutBuf +
                (cycleStderr ? '\n' + cycleStderr : '')
            ).trim();
            entry.fatalError = new SvelteCheckTs7Error(
                `TypeScript CLI watch terminated for ${entry.tsconfig} (${signal ?? `exit ${code ?? 'unknown'}`}):\n${output}`
            );
            entry.compiling = false;
            entry.ready = true;
            queueCycleComplete(entry);
        });

        return entry;
    }

    function createMissingProject(tsconfigPath: string, referencedBy?: string): WatchedProject {
        return {
            tsconfig: tsconfigPath,
            rawConfig: {},
            referencedBy,
            extendedConfigs: [],
            configFingerprint: '',
            files: [],
            diagnostics: [],
            ready: true,
            compiling: false,
            missing: true,
            stopping: false,
            async dispose() {}
        };
    }

    function queueCycleComplete(project: WatchedProject) {
        cycleChain = cycleChain
            .then(() => handleCycleComplete(project))
            .catch((error) => {
                if (startupReject) {
                    const reject = startupReject;
                    startupResolve = undefined;
                    startupReject = undefined;
                    reject(error);
                } else {
                    project.fatalError =
                        error instanceof SvelteCheckTs7Error
                            ? error
                            : new SvelteCheckTs7Error(
                                  error instanceof Error ? error.message : String(error)
                              );
                    scheduleSettle(0);
                }
            });
    }

    async function handleCycleComplete(project: WatchedProject) {
        if (disposed || project.stopping) return;
        // Ignore events from watchers that have already been removed from the graph.
        if (!graph.includes(project)) return;

        syncDepth++;
        try {
            if (!project.missing && !project.fatalError) {
                // Reload config metadata & project references if this tsconfig (or a base it
                // extends) changed on disk.
                const nextExtended = collectExtendedConfigs(project.tsconfig);
                const nextFingerprint = fingerprintConfigs(project.tsconfig, nextExtended);
                if (nextFingerprint !== project.configFingerprint) {
                    try {
                        project.rawConfig = await runShowConfig(compiler, project);
                    } catch (error) {
                        if (!isConfigFile(project.tsconfig)) {
                            project.missing = true;
                            project.files = [];
                            project.diagnostics = [];
                            project.fatalError = undefined;
                            return;
                        }
                        throw error;
                    }
                    project.extendedConfigs = nextExtended;
                    project.configFingerprint = nextFingerprint;
                    await syncReferences();
                }

                // Patch any newly discovered private Svelte installs (e.g. a dependency's copy).
                const newDeclarations = project.files.filter(
                    (file) => DECLARATION_FILE_REGEX.test(file) && !seenDeclarations.has(file)
                );
                for (const file of newDeclarations) {
                    seenDeclarations.add(file);
                }
                if (newDeclarations.length > 0) {
                    const patched = await patchSvelteAmbientDeclarations(
                        graph.filter((p) => !p.missing).map((p) => p.tsconfig),
                        newDeclarations
                    );
                    if (patched.length > 0) {
                        // tsc --watch may not watch inside node_modules; restart active watchers
                        // so they pick up the patched declaration immediately.
                        await restartActiveWatchers();
                        return;
                    }
                }
            }
        } finally {
            syncDepth--;
        }

        if (startupResolve) {
            if (syncDepth === 0 && allReadyAndIdle()) {
                const firstFatal = graph.find((p) => p.fatalError)?.fatalError;
                const resolve = startupResolve;
                const reject = startupReject!;
                startupResolve = undefined;
                startupReject = undefined;
                if (firstFatal) {
                    await dispose();
                    reject(firstFatal);
                } else {
                    resolve();
                }
            }
            return;
        }

        scheduleSettle(COALESCE_MS);
    }

    async function restartActiveWatchers() {
        const nextGraph: WatchedProject[] = [];
        for (const existing of graph) {
            const key = configKey(existing.tsconfig);
            if (existing.missing) {
                nextGraph.push(existing);
                continue;
            }
            await existing.dispose();
            const replacement = spawnProjectWatcher(existing);
            byKey.set(key, replacement);
            nextGraph.push(replacement);
        }
        graph = nextGraph;
    }

    async function syncReferences() {
        const rootEntry = graph[0];
        if (!rootEntry) return;

        const nextGraph: WatchedProject[] = [];
        const nextKeys = new Set<string>();
        const queue: Array<{ tsconfig: string; referencedBy?: string }> = [
            { tsconfig: rootEntry.tsconfig }
        ];
        const queuedKeys = new Set([configKey(rootEntry.tsconfig)]);

        for (let i = 0; i < queue.length; i++) {
            const { tsconfig: currentTsconfig, referencedBy } = queue[i];
            const key = configKey(currentTsconfig);
            let entry = byKey.get(key);

            if (!entry) {
                if (isConfigFile(currentTsconfig)) {
                    const rawConfig = await runShowConfig(compiler, {
                        tsconfig: currentTsconfig,
                        rawConfig: {},
                        referencedBy
                    });
                    await patchSvelteAmbientDeclarations([currentTsconfig]);
                    entry = spawnProjectWatcher({
                        tsconfig: currentTsconfig,
                        rawConfig,
                        referencedBy
                    });
                } else {
                    entry = createMissingProject(currentTsconfig, referencedBy);
                }
                byKey.set(key, entry);
            } else {
                entry.referencedBy = referencedBy;
                // A previously missing reference might now exist on disk.
                if (entry.missing && !entry.child && isConfigFile(currentTsconfig)) {
                    const rawConfig = await runShowConfig(compiler, {
                        tsconfig: currentTsconfig,
                        rawConfig: {},
                        referencedBy
                    });
                    await patchSvelteAmbientDeclarations([currentTsconfig]);
                    entry = spawnProjectWatcher({
                        tsconfig: currentTsconfig,
                        rawConfig,
                        referencedBy
                    });
                    byKey.set(key, entry);
                }
            }

            nextGraph.push(entry);
            nextKeys.add(key);

            const references = entry.rawConfig.references;
            for (const reference of Array.isArray(references) ? references : []) {
                if (typeof reference?.path !== 'string') continue;
                const referenced = toConfigPath(
                    path.resolve(path.dirname(entry.tsconfig), reference.path)
                );
                const refKey = configKey(referenced);
                if (!queuedKeys.has(refKey)) {
                    queuedKeys.add(refKey);
                    queue.push({ tsconfig: referenced, referencedBy: entry.tsconfig });
                }
            }
        }

        // Stop watchers for projects that are no longer referenced.
        for (const [key, entry] of [...byKey]) {
            if (!nextKeys.has(key)) {
                byKey.delete(key);
                await entry.dispose();
            }
        }
        graph = nextGraph;
    }

    function allReadyAndIdle(): boolean {
        return graph.length > 0 && graph.every((project) => project.ready && !project.compiling);
    }

    function scheduleSettle(delayMs: number) {
        clearTimeout(coalesceTimer);
        if (disposed || syncDepth > 0 || !allReadyAndIdle()) {
            return;
        }
        coalesceTimer = setTimeout(() => {
            if (disposed || syncDepth > 0 || !allReadyAndIdle()) {
                return;
            }
            if (recordSnapshotIfChanged()) {
                void onUpdateCallback?.();
            }
        }, delayMs);
    }

    function currentError(): SvelteCheckTs7Error | undefined {
        for (const project of graph) {
            if (project.fatalError) return project.fatalError;
            if (project.missing) return missingConfigError(project);
        }
        return undefined;
    }

    /**
     * Compares the settled watch state against the last emitted run. Returns `false` for no-op
     * cycles (e.g. cache writes in `.svelte-check` or edits in excluded directories) where neither
     * diagnostics, program membership, `.svelte` content, nor any source/config stat changed.
     */
    function recordSnapshotIfChanged(): boolean {
        const error = currentError();
        const errorKey = error?.message;
        const structureKey = errorKey
            ? ''
            : JSON.stringify(
                  graph.map((project) => [project.tsconfig, project.files, project.diagnostics])
              );

        const svelteHashes = new Map<string, string>();
        const fileStats = new Map<string, string>();

        if (!errorKey) {
            for (const project of graph) {
                recordStat(fileStats, project.tsconfig);
                for (const base of project.extendedConfigs) {
                    recordStat(fileStats, base);
                }
                for (const file of project.files) {
                    if (NODE_MODULES_REGEX.test(file)) continue;
                    recordStat(fileStats, file);
                    if (SVELTE_FILE_REGEX.test(file) && !svelteHashes.has(file)) {
                        svelteHashes.set(file, hashFile(file));
                    }
                }
            }
        }

        let svelteChanged = false;
        if (!errorKey) {
            for (const [file, hash] of svelteHashes) {
                const previous = lastSvelteHashes.get(file);
                if (previous !== undefined && previous !== hash) {
                    pendingChangedSvelteFiles.add(file);
                    svelteChanged = true;
                }
            }
            for (const file of lastSvelteHashes.keys()) {
                if (!svelteHashes.has(file)) {
                    pendingChangedSvelteFiles.add(file);
                    svelteChanged = true;
                }
            }
        }

        const changed =
            !lastEmitted ||
            errorKey !== lastEmitted.errorKey ||
            structureKey !== lastEmitted.structureKey ||
            svelteChanged ||
            !mapsEqual(fileStats, lastEmitted.fileStats);

        if (!changed) {
            return false;
        }

        if (!errorKey) {
            lastSvelteHashes.clear();
            for (const [file, hash] of svelteHashes) {
                lastSvelteHashes.set(file, hash);
            }
        }
        lastEmitted = { errorKey, structureKey, svelteHashes, fileStats };
        return true;
    }

    async function dispose() {
        if (disposed) return;
        disposed = true;
        clearTimeout(coalesceTimer);
        const reject = startupReject;
        startupResolve = undefined;
        startupReject = undefined;
        reject?.(new SvelteCheckTs7Error('The TypeScript CLI watch backend has been disposed.'));
        await Promise.all([...byKey.values()].map((project) => project.dispose()));
        byKey.clear();
        graph = [];
    }

    // Best-effort synchronous cleanup so abrupt process exit never orphans tsc --watch children.
    const killOnExit = () => {
        for (const project of byKey.values()) {
            try {
                if (
                    project.child &&
                    project.child.exitCode === null &&
                    project.child.signalCode === null
                ) {
                    project.child.kill('SIGTERM');
                }
            } catch {
                // already exited
            }
        }
    };
    process.once('exit', killOnExit);

    return {
        async start(onUpdate) {
            if (started) {
                throw new Error('TypeScript 7 watch backend has already been started.');
            }
            started = true;
            onUpdateCallback = onUpdate;

            try {
                // Fail fast on missing root or referenced tsconfig on startup, matching tsc.
                const discovered = await discoverProjectGraph(compiler, root);
                await patchSvelteAmbientDeclarations(discovered.map((p) => p.tsconfig));

                const initialReady = new Promise<void>((resolve, reject) => {
                    startupResolve = resolve;
                    startupReject = reject;
                });

                for (const project of discovered) {
                    const entry = spawnProjectWatcher(project);
                    byKey.set(configKey(project.tsconfig), entry);
                    graph.push(entry);
                }

                await initialReady;
                recordSnapshotIfChanged();
                await onUpdate();
            } catch (error) {
                await dispose();
                throw error;
            }
        },
        takeChangedSvelteFiles() {
            const files = [...pendingChangedSvelteFiles];
            pendingChangedSvelteFiles.clear();
            return files;
        },
        async getDiagnostics() {
            if (disposed) {
                throw new SvelteCheckTs7Error(
                    'The TypeScript CLI watch backend has been disposed.'
                );
            }
            const error = currentError();
            if (error) {
                throw error;
            }
            return graph.map((project) => ({
                tsconfig: project.tsconfig,
                rawConfig: project.rawConfig,
                files: [...project.files],
                diagnostics: [...project.diagnostics]
            }));
        },
        async dispose() {
            process.removeListener('exit', killOnExit);
            await dispose();
        }
    };
}

/**
 * `--watch` for the native TypeScript 7 path: keeps `tsc --watch` alive per project and only
 * re-compiles `.svelte` files whose content changed between watch cycles. Never resolves.
 */
export async function watch(
    opts: SvelteCheckCliOptions,
    writer: Writer,
    svelteCheck: SvelteCheckTs7,
    backend: TypeScript7WatchBackend
): Promise<void> {
    let running = false;
    let rerun = false;

    const shutdown = (exitCode: number) => {
        void svelteCheck.dispose().finally(() => process.exit(exitCode));
    };
    process.once('SIGINT', () => shutdown(130));
    process.once('SIGTERM', () => shutdown(143));

    async function check() {
        if (running) {
            rerun = true;
            return;
        }
        running = true;
        try {
            for (const file of backend.takeChangedSvelteFiles()) {
                svelteCheck.fileChanged(file, 'changed');
            }
            writeDiagnostics(opts.workspaceUri, writer, await svelteCheck.getDiagnostics());
        } catch (error: any) {
            // also unexpected errors: keep watching, the next change may fix it
            writer.failure(error);
        } finally {
            running = false;
            if (rerun) {
                rerun = false;
                void check();
            }
        }
    }

    try {
        await backend.start(check);
    } catch (error) {
        if (!(error instanceof SvelteCheckTs7Error)) {
            throw error;
        }
        writer.failure(error);
        await svelteCheck.dispose();
        process.exit(1);
    }

    // Keep watching until terminated by a signal.
    await new Promise<void>(() => {});
}

function hashFile(file: string): string {
    try {
        return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
        return '<missing>';
    }
}

function fingerprintConfigs(tsconfig: string, extendedConfigs: readonly string[]): string {
    const hash = createHash('sha256');
    for (const file of [tsconfig, ...extendedConfigs]) {
        hash.update(file).update('\0').update(hashFile(file)).update('\0');
    }
    return hash.digest('hex');
}

function recordStat(stats: Map<string, string>, file: string): void {
    if (stats.has(file)) return;
    try {
        const info = fs.statSync(file);
        stats.set(file, `${info.mtimeMs}:${info.size}:${info.ino}`);
    } catch {
        stats.set(file, '<missing>');
    }
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
        if (b.get(key) !== value) return false;
    }
    return true;
}
