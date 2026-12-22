import { watch } from 'chokidar';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { URI } from 'vscode-uri';
import { createComponentChecker } from 'svelte-language-server/component-diagnostics';
import { parseOptions } from './options';
import { exitAfterFlush, getExitCode, instantiateWriter, writeDiagnostics } from './output';
import { createIgnored, findFiles } from './utils';

parseOptions(async (opts) => {
    const writer = instantiateWriter(opts);
    const fail = (error: unknown) => {
        writer.failure(error instanceof Error ? error : new Error(String(error)));
        exitAfterFlush(1);
    };

    try {
        const workspace = realpathSync(opts.workspaceUri.fsPath);
        const check = createComponentChecker({ ...opts, workspace });
        const results = new Map<string, Awaited<ReturnType<typeof check>>>();
        const report = () => writeDiagnostics(URI.file(workspace), writer, [...results.values()]);
        if (!statSync(workspace).isDirectory()) throw new Error(`Not a directory: ${workspace}`);
        const ignored = createIgnored(workspace, opts.filePathsToIgnore);
        if (!opts.watch) {
            for (const file of findFiles(workspace, ignored)) {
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
        watch(workspace, {
            followSymlinks: false,
            ignored: (file, stats) =>
                !!stats && (stats.isSymbolicLink() || ignored(file, stats.isDirectory()))
        })
            .on('all', (event, file) => {
                if (event === 'addDir' || event === 'unlinkDir' || !file.endsWith('.svelte'))
                    return;
                pending.add(file);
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
