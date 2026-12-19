import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver-protocol';
import * as path from 'path';
import { URI } from 'vscode-uri';
import { SvelteCheckCliOptions } from './options';
import {
    DEFAULT_FILTER,
    DiagnosticFilter,
    HumanFriendlyWriter,
    MachineFriendlyWriter,
    Writer
} from './writers';

/**
 * Output and exit code, shared by the TypeScript 6 (`ts6.ts`) and TypeScript 7 (`ts7/`) paths.
 */

export type Result = {
    fileCount: number;
    errorCount: number;
    warningCount: number;
    fileCountWithProblems: number;
};

function createFilter(opts: SvelteCheckCliOptions): DiagnosticFilter {
    switch (opts.threshold) {
        case 'error':
            return (d) => d.severity === DiagnosticSeverity.Error;
        case 'warning':
            return (d) =>
                d.severity === DiagnosticSeverity.Error ||
                d.severity === DiagnosticSeverity.Warning;
        default:
            return DEFAULT_FILTER;
    }
}

export function instantiateWriter(opts: SvelteCheckCliOptions): Writer {
    const filter = createFilter(opts);

    if (opts.outputFormat === 'human-verbose' || opts.outputFormat === 'human') {
        return new HumanFriendlyWriter(
            process.stdout,
            opts.outputFormat === 'human-verbose',
            opts.watch,
            !opts.preserveWatchOutput,
            filter
        );
    } else {
        return new MachineFriendlyWriter(
            process.stdout,
            opts.outputFormat === 'machine-verbose',
            filter
        );
    }
}

export function writeDiagnostics(
    workspaceUri: URI,
    writer: Writer,
    diagnostics: Array<{ filePath: string; text: string; diagnostics: Diagnostic[] }>
): Result {
    writer.start(workspaceUri.fsPath);

    const result: Result = {
        fileCount: diagnostics.length,
        errorCount: 0,
        warningCount: 0,
        fileCountWithProblems: 0
    };

    for (const diagnostic of diagnostics) {
        if (!diagnostic.diagnostics.length) {
            // Most files: writers only output diagnostics, so skip the relative path
            continue;
        }
        writer.file(
            diagnostic.diagnostics,
            workspaceUri.fsPath,
            path.relative(workspaceUri.fsPath, diagnostic.filePath),
            diagnostic.text
        );

        let fileHasProblems = false;

        diagnostic.diagnostics.forEach((d: Diagnostic) => {
            if (d.severity === DiagnosticSeverity.Error) {
                result.errorCount += 1;
                fileHasProblems = true;
            } else if (d.severity === DiagnosticSeverity.Warning) {
                result.warningCount += 1;
                fileHasProblems = true;
            }
        });

        if (fileHasProblems) {
            result.fileCountWithProblems += 1;
        }
    }

    writer.completion(
        result.fileCount,
        result.errorCount,
        result.warningCount,
        result.fileCountWithProblems
    );

    return result;
}

export function getExitCode(result: Result | null, opts: SvelteCheckCliOptions): number {
    return result && result.errorCount === 0 && (!opts.failOnWarnings || result.warningCount === 0)
        ? 0
        : 1;
}

export function exitAfterFlush(code: number): void {
    // Preprocessors like sass-embedded can keep the event loop alive. Wait only for
    // our output, without a timeout that could truncate a slow pipe.
    let pending = 2;
    const onFlush = () => {
        if (--pending === 0) process.exit(code);
    };
    for (const stream of [process.stdout, process.stderr]) {
        if (process.versions.bun) {
            // Bun can complete an empty write ahead of queued writes. end() flushes its sink.
            stream.end(onFlush);
        } else {
            // Node orders write callbacks. Don't end the stream: with 2>&1, ending one
            // side can shut down the shared socket while the other still has data queued.
            stream.write('', onFlush);
        }
    }
}
