import { ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    SvelteCheckTs7,
    SvelteCheckTs7CliBackend,
    SvelteCheckTs7CliDiagnostic,
    SvelteCheckTs7Error
} from 'svelte-language-server/svelte-check-ts7';
import { SvelteCheckCliOptions } from '../options';
import { writeDiagnostics } from '../output';
import { Writer } from '../writers';
import { parseTypeScriptDiagnostics } from './diagnostics';
import {
    checkCompilerArgs,
    collectExtendedConfigs,
    configKey,
    discoverProjectGraph,
    isCompilerFailure,
    isConfigFile,
    missingConfigError,
    patchSvelteAmbientDeclarations,
    programFiles,
    Project,
    projectReferences,
    resolveCompiler,
    runShowConfig,
    spawnCompiler,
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
    compiling: boolean;
    missing: boolean;
    fatalError?: SvelteCheckTs7Error;
    child?: ChildProcess;
    stopping: boolean;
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
    let lastStateKey: string | undefined;
    let lastSvelteHashes = new Map<string, string>();
    let onUpdateCallback: (() => Promise<void> | void) | undefined;
    let startup: { resolve(): void; reject(error: unknown): void } | undefined;
    let cycleChain = Promise.resolve();

    function createProjectEntry(project: Project, missing = false): WatchedProject {
        const extendedConfigs = missing ? [] : collectExtendedConfigs(project.tsconfig);
        return {
            tsconfig: project.tsconfig,
            rawConfig: project.rawConfig,
            referencedBy: project.referencedBy,
            extendedConfigs,
            configFingerprint: missing ? '' : fingerprintConfigs(project.tsconfig, extendedConfigs),
            files: [],
            diagnostics: [],
            compiling: !missing,
            missing,
            stopping: false
        };
    }

    function markMissing(project: WatchedProject) {
        project.missing = true;
        project.files = [];
        project.diagnostics = [];
        project.fatalError = undefined;
    }

    function failStartup(error: unknown) {
        const pending = startup;
        startup = undefined;
        pending?.reject(error);
    }

    function spawnProjectWatcher(project: Project): WatchedProject {
        const entry = createProjectEntry(project);
        const args = checkCompilerArgs(compiler, root, project, { ...options, watch: true });
        const { child, command } = spawnCompiler(compiler, project.tsconfig, args);
        entry.child = child;

        let stdoutBuf = '';
        let cycleStdout = '';
        let cycleStderr = '';

        const finish = (fatalMessage?: string) => {
            if (fatalMessage !== undefined) {
                entry.fatalError = new SvelteCheckTs7Error(fatalMessage);
            }
            entry.compiling = false;
            queueCycleComplete(entry);
        };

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
            if (!doneMatch) {
                cycleStdout += rawLine + '\n';
                return;
            }

            const stdout = cycleStdout;
            const output = stdout + (cycleStderr ? '\n' + cycleStderr : '');
            cycleStdout = '';
            cycleStderr = '';
            const reportedErrors = doneMatch[1] !== undefined ? Number(doneMatch[1]) : 0;

            if (!isConfigFile(entry.tsconfig)) {
                markMissing(entry);
            } else {
                entry.missing = false;
                const parsed = parseTypeScriptDiagnostics(output, path.dirname(entry.tsconfig));
                if (isCompilerFailure(output, parsed, reportedErrors > 0)) {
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
            finish();
        };

        child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            if (entry.stopping || disposed) return;
            stdoutBuf += chunk;
            const lines = stdoutBuf.split(/\r?\n/);
            stdoutBuf = lines.pop() ?? '';
            for (const line of lines) handleLine(line);
        });

        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
            if (!entry.stopping && !disposed) cycleStderr += chunk;
        });

        child.on('error', (error) => {
            if (!entry.stopping && !disposed) {
                finish(`Cannot start TypeScript CLI ${command}: ${error.message}`);
            }
        });

        child.on('close', (code, signal) => {
            if (entry.stopping || disposed) return;
            const output = (
                cycleStdout +
                stdoutBuf +
                (cycleStderr ? '\n' + cycleStderr : '')
            ).trim();
            finish(
                `TypeScript CLI watch terminated for ${entry.tsconfig} (${signal ?? `exit ${code ?? 'unknown'}`}):\n${output}`
            );
        });

        return entry;
    }

    function queueCycleComplete(project: WatchedProject) {
        cycleChain = cycleChain
            .then(() => handleCycleComplete(project))
            .catch((error) => {
                if (startup) {
                    failStartup(error);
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
        if (disposed || project.stopping || !graph.includes(project)) {
            return;
        }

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
                            markMissing(project);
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
                for (const file of newDeclarations) seenDeclarations.add(file);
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

        if (startup) {
            if (syncDepth === 0 && allIdle()) {
                const pending = startup;
                startup = undefined;
                const firstFatal = graph.find((p) => p.fatalError)?.fatalError;
                if (firstFatal) {
                    await dispose();
                    pending.reject(firstFatal);
                } else {
                    pending.resolve();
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
            await disposeProject(existing);
            const replacement = spawnProjectWatcher(existing);
            byKey.set(key, replacement);
            nextGraph.push(replacement);
        }
        if (!disposed) {
            graph = nextGraph;
        }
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

        for (const { tsconfig: currentTsconfig, referencedBy } of queue) {
            const key = configKey(currentTsconfig);
            let entry = byKey.get(key);

            if (!entry || (entry.missing && !entry.child && isConfigFile(currentTsconfig))) {
                if (isConfigFile(currentTsconfig)) {
                    const project: Project = {
                        tsconfig: currentTsconfig,
                        rawConfig: {},
                        referencedBy
                    };
                    project.rawConfig = await runShowConfig(compiler, project);
                    await patchSvelteAmbientDeclarations([currentTsconfig]);
                    entry = spawnProjectWatcher(project);
                } else {
                    entry = createProjectEntry(
                        { tsconfig: currentTsconfig, rawConfig: {}, referencedBy },
                        true
                    );
                }
                // Register in byKey immediately so dispose() can clean up provisional children,
                // while keeping graph committed only after the full sync succeeds.
                byKey.set(key, entry);
            } else {
                entry.referencedBy = referencedBy;
            }

            nextGraph.push(entry);
            nextKeys.add(key);

            for (const referenced of projectReferences(entry)) {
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
                await disposeProject(entry);
            }
        }
        if (!disposed) {
            graph = nextGraph;
        }
    }

    function allIdle(): boolean {
        return graph.length > 0 && graph.every((project) => !project.compiling);
    }

    function scheduleSettle(delayMs: number) {
        clearTimeout(coalesceTimer);
        if (disposed || syncDepth > 0 || !allIdle()) return;
        coalesceTimer = setTimeout(() => {
            if (!disposed && syncDepth === 0 && allIdle() && recordSnapshotIfChanged()) {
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
        const svelteHashes = new Map<string, string>();
        const fileStats = new Map<string, string>();
        let svelteChanged = false;

        if (!error) {
            for (const project of graph) {
                recordStat(fileStats, project.tsconfig);
                for (const base of project.extendedConfigs) recordStat(fileStats, base);
                for (const file of project.files) {
                    if (NODE_MODULES_REGEX.test(file)) continue;
                    recordStat(fileStats, file);
                    if (SVELTE_FILE_REGEX.test(file) && !svelteHashes.has(file)) {
                        svelteHashes.set(file, hashFile(file));
                    }
                }
            }
            for (const [file, previous] of lastSvelteHashes) {
                if (svelteHashes.get(file) !== previous) {
                    pendingChangedSvelteFiles.add(file);
                    svelteChanged = true;
                }
            }
        }

        const stateKey = error
            ? JSON.stringify({ error: error.message })
            : JSON.stringify([
                  graph.map((p) => [p.tsconfig, p.files, p.diagnostics]),
                  [...fileStats].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              ]);

        if (stateKey === lastStateKey && !svelteChanged) {
            return false;
        }

        if (!error) {
            lastSvelteHashes = svelteHashes;
        }
        lastStateKey = stateKey;
        return true;
    }

    // Best-effort synchronous cleanup so abrupt process exit never orphans tsc --watch children.
    const killOnExit = () => {
        for (const project of byKey.values()) {
            if (isChildRunning(project.child)) {
                try {
                    project.child.kill('SIGTERM');
                } catch {
                    // already exited
                }
            }
        }
    };
    process.once('exit', killOnExit);

    async function dispose() {
        process.removeListener('exit', killOnExit);
        if (disposed) return;
        disposed = true;
        clearTimeout(coalesceTimer);
        failStartup(new SvelteCheckTs7Error('The TypeScript CLI watch backend has been disposed.'));
        await Promise.all([...byKey.values()].map(disposeProject));
        byKey.clear();
        graph = [];
    }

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
                    startup = { resolve, reject };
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
            if (error) throw error;
            return graph.map((project) => ({
                tsconfig: project.tsconfig,
                rawConfig: project.rawConfig,
                files: [...project.files],
                diagnostics: [...project.diagnostics]
            }));
        },
        dispose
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

function isChildRunning(child: ChildProcess | undefined): child is ChildProcess {
    return !!child && child.exitCode === null && child.signalCode === null;
}

async function disposeProject(project: WatchedProject): Promise<void> {
    if (project.stopping) return;
    project.stopping = true;
    const child = project.child;
    if (!isChildRunning(child)) return;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        timer.unref?.();
        const done = () => {
            clearTimeout(timer);
            resolve();
        };
        child.once('close', done);
        try {
            child.kill('SIGTERM');
        } catch {
            done();
        }
    });
}

function hashFile(file: string): string {
    try {
        return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
        return '<missing>';
    }
}

function fingerprintConfigs(tsconfig: string, extendedConfigs: readonly string[]): string {
    return createHash('sha256')
        .update([tsconfig, ...extendedConfigs].map((f) => `${f}\0${hashFile(f)}`).join('\0'))
        .digest('hex');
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
