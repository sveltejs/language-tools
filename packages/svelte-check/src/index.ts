import { watch } from 'chokidar';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { normalize } from 'node:path';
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
        const { watchRoots, ignored, findFiles } = selectFiles(
            workspace,
            opts.inputs,
            opts.filePathsToIgnore
        );
        if (!opts.watch) {
            for (const file of findFiles()) {
                if (results.has(file)) continue;
                results.set(file, await check(file, readFileSync(file, 'utf8')));
            }
            return exitAfterFlush(getExitCode(report(), opts));
        }

        // Chokidar supplies the initial set too, so edits during the first pass aren't lost.
        const pending = new Set<string>();
        let busy = true;
        let timer: NodeJS.Timeout;
        async function flush() {
            busy = true;
            for (const file of pending) {
                pending.delete(file);
                // A pending path may have been removed or replaced during the debounce.
                if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
                    results.delete(file);
                    continue;
                }
                let text: string;
                try {
                    text = readFileSync(file, 'utf8');
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                    results.delete(file);
                    continue;
                }
                results.set(file, await check(file, text));
            }
            report();
            busy = false;
        }
        watch([...watchRoots], {
            followSymlinks: false,
            ignored: (file, stats) => {
                if (!stats) return false;
                // Chokidar uses forward slashes even on Windows.
                const path = normalize(file);
                return (
                    !watchRoots.has(path) &&
                    (stats.isSymbolicLink() || ignored(path, stats.isDirectory()))
                );
            }
        })
            .on('all', (event, file) => {
                if (event === 'addDir' || event === 'unlinkDir' || !file.endsWith('.svelte'))
                    return;
                pending.add(normalize(file));
                if (!busy) {
                    clearTimeout(timer);
                    timer = setTimeout(() => void flush().catch(fail), 100);
                }
            })
            .on('ready', () => void flush().catch(fail))
            .on('error', fail);
    } catch (error) {
        fail(error);
    }
});
