import { lstatSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { URI } from 'vscode-uri';
import { createComponentChecker } from 'svelte-language-server/component-diagnostics';
import { parseOptions } from './options';
import { exitAfterFlush, getExitCode, instantiateWriter, writeDiagnostics } from './output';
import { selectFiles } from './utils';

parseOptions(async (opts) => {
    const writer = instantiateWriter(opts);
    const fail = (error: unknown) => {
        writer.failure(error instanceof Error ? error : new Error(String(error)));
        exitAfterFlush(1);
    };

    try {
        const workspace = realpathSync.native(process.cwd());
        const check = createComponentChecker({ ...opts, workspace });
        const results = new Map<string, Awaited<ReturnType<typeof check>>>();
        const report = () => writeDiagnostics(URI.file(workspace), writer, [...results.values()]);
        const { findFiles, selected } = selectFiles(workspace, opts.inputs, opts.filePathsToIgnore);
        if (!opts.watch) {
            for (const file of findFiles()) {
                results.set(file, await check(file, readFileSync(file, 'utf8')));
            }
            return exitAfterFlush(getExitCode(report(), opts));
        }

        const watchers = new Map<
            string,
            { watcher: FSWatcher; ino: number; birthtimeMs: number }
        >();
        const pending = new Set<string>();
        let files = new Set<string>();
        let timer: NodeJS.Timeout | undefined;
        let running = false;
        let rescan = true;

        function schedule() {
            // Coalesce bursts without postponing diagnostics indefinitely under continuous writes.
            if (running || timer) return;
            timer = setTimeout(() => {
                timer = undefined;
                void flush().catch(fail);
            }, 100);
        }

        function recover(error: unknown) {
            // A directory can disappear between readdir, watch and reading a component.
            if (
                !['ENOENT', 'ENOTDIR', 'EISDIR'].includes(
                    (error as NodeJS.ErrnoException).code ?? ''
                )
            ) {
                return fail(error);
            }
            rescan = true;
        }

        // Watch directories, not file inodes: editors often save by renaming a new file.
        function watchDirectory(dir: string) {
            const stat = lstatSync(dir, { throwIfNoEntry: false });
            if (!stat?.isDirectory()) return;
            const previous = watchers.get(dir);
            if (previous?.ino === stat.ino && previous.birthtimeMs === stat.birthtimeMs) return;
            previous?.watcher.close();
            const watcher = watch(dir, (event, name) => {
                const path = name && join(dir, name);
                if (path && files.has(path)) {
                    pending.add(path);
                } else {
                    if (path && !watchers.has(path)) {
                        if (event !== 'rename' && !path.endsWith('.svelte')) return;
                        try {
                            const stat = lstatSync(path, { throwIfNoEntry: false });
                            if (
                                !stat ||
                                stat.isSymbolicLink() ||
                                !selected(path, stat.isDirectory())
                            )
                                return;
                        } catch (error) {
                            recover(error);
                        }
                    }
                    rescan = true;
                }
                schedule();
            });
            watcher.on('error', (error) => {
                if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return fail(error);
                rescan = true;
                schedule();
            });
            watchers.set(dir, { watcher, ino: stat.ino, birthtimeMs: stat.birthtimeMs });
        }

        const versions = new Map<string, number>();
        let changed = true;
        function rediscover() {
            rescan = false;
            const seen = new Set<string>();
            files = findFiles((dir) => {
                if (!seen.has(dir)) watchDirectory(dir);
                seen.add(dir);
            });
            for (const [dir, { watcher }] of watchers) {
                if (!seen.has(dir)) {
                    watcher.close();
                    watchers.delete(dir);
                }
            }
            for (const file of results.keys()) {
                if (!files.has(file)) {
                    results.delete(file);
                    versions.delete(file);
                    changed = true;
                }
            }
            // A directory can be replaced without any events for its children.
            for (const file of files) {
                if (
                    !versions.has(file) ||
                    versions.get(file) !== lstatSync(file, { throwIfNoEntry: false })?.ctimeMs
                )
                    pending.add(file);
            }
        }

        async function flush() {
            running = true;
            try {
                if (rescan) rediscover();
                for (const file of [...pending]) {
                    pending.delete(file);
                    if (!files.has(file)) continue;
                    const stat = lstatSync(file, { throwIfNoEntry: false });
                    if (!stat?.isFile()) {
                        rescan = true;
                        continue;
                    }
                    const text = readFileSync(file, 'utf8');
                    results.set(file, await check(file, text));
                    versions.set(file, stat.ctimeMs);
                    changed = true;
                }
            } catch (error) {
                recover(error);
            }
            if (changed && !rescan) {
                report();
                changed = false;
            }
            running = false;
            if (rescan || pending.size) schedule();
        }
        await flush();
    } catch (error) {
        fail(error);
    }
});
