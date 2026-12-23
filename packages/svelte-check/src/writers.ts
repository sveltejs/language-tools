import { relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import pc from 'picocolors';
import { Writable } from 'stream';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver-types';

export interface Writer {
    start: (workspaceDir: string) => void;
    file: (d: Diagnostic[], filename: string, text: string) => void;
    completion: (
        fileCount: number,
        errorCount: number,
        warningCount: number,
        fileCountWithProblems: number
    ) => void;
    failure: (err: Error) => void;
}

export type DiagnosticFilter = (diagnostic: Diagnostic) => boolean;
export const DEFAULT_FILTER: DiagnosticFilter = () => true;

interface Group {
    error: boolean;
    label: string;
    count: number;
    // One code can have different messages, e.g. for different event names.
    locations: Map<string, string[]>;
}

function count(n: number, noun: string) {
    return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** Show just the first affected line, even when the diagnostic spans a whole element. */
function excerpt(line: string, { start, end }: Diagnostic['range']) {
    const indent = Math.min(line.length - line.trimStart().length, start.character);
    const from = Math.max(indent, start.character - 60);
    const to = from + 100;
    const prefix = from > indent ? '…' : '';
    const code = prefix + line.slice(from, to) + (line.length > to ? '…' : '');
    // Source positions use UTF-16 offsets, not terminal cells. Don't draw a
    // misleading underline when the excerpt contains wide or combining characters.
    if (/[^\t\x20-\x7e]/.test(line.slice(from, to)))
        return `\n    ${stripVTControlCharacters(code)}`;
    const before = prefix + line.slice(from, start.character);
    const until = start.line === end.line ? end.character : line.length;
    const width = Math.max(1, Math.min(to, until, line.length) - start.character);
    return `\n    ${code}\n    ${before.replace(/[^\t]/g, ' ')}${'^'.repeat(width)}`;
}

export class HumanFriendlyWriter implements Writer {
    private groups = new Map<string, Group>();

    constructor(
        private stream: Writable,
        private isVerbose = false,
        private isWatchMode = false,
        private clearScreen = true,
        private diagnosticFilter: DiagnosticFilter = DEFAULT_FILTER
    ) {}

    start() {
        if (process.stdout.isTTY && this.isWatchMode && this.clearScreen) {
            this.stream.write('\n'.repeat(process.stdout.rows));
            process.stdout.cursorTo(0, 0);
            process.stdout.clearScreenDown();
        }
    }

    file(diagnostics: Diagnostic[], filename: string, text: string) {
        let lines: string[] | undefined;
        for (const diagnostic of diagnostics) {
            if (!this.diagnosticFilter(diagnostic)) continue;
            const { severity, source, code, range, message } = diagnostic;
            const error = severity === DiagnosticSeverity.Error;
            const key = JSON.stringify([severity, source, code]);
            let group = this.groups.get(key);
            if (!group) {
                const label = [source, code].filter((v) => v != null).join('/');
                group = { error, label, count: 0, locations: new Map() };
                this.groups.set(key, group);
            }
            // Svelte's docs link can be followed by preprocessing suggestions.
            const parts = stripVTControlCharacters(message).split(/\r?\n/);
            if (source === 'svelte' && code != null) {
                const link = parts.indexOf(`https://svelte.dev/e/${code}`);
                if (link !== -1) group.label = parts.splice(link, 1)[0];
            }
            const description = parts.join('\n');
            group.count++;

            // Keep the entire relative file:line:column together for terminal links.
            const displayRange = diagnostic.data?.displayRange ?? range;
            const { line, character } = displayRange.start;
            let location = filename;
            if (diagnostic.data?.referencedFile) {
                const file = stripVTControlCharacters(
                    relative(process.cwd(), diagnostic.data.referencedFile)
                );
                location = `${file}:${line + 1}:${character + 1} (via ${filename})`;
            } else if (!diagnostic.data?.positionUnknown) {
                location += `:${line + 1}:${character + 1}`;
                if ((error || this.isVerbose) && text) {
                    lines ??= text.split(/\r\n?|\n/);
                    // Only the compiler strips the BOM before calculating positions.
                    const sourceLine =
                        source === 'svelte' && line === 0
                            ? lines[0].replace(/^\uFEFF/, '')
                            : lines[line];
                    if (sourceLine) location += excerpt(sourceLine, displayRange);
                }
            }
            if (diagnostic.data?.frame) {
                const frame = stripVTControlCharacters(diagnostic.data.frame).replace(/^\r?\n/, '');
                location += `\n    ${frame.replace(/\r?\n/g, '\n    ')}`;
            }
            const locations = group.locations.get(description) ?? [];
            locations.push(location);
            group.locations.set(description, locations);
        }
    }

    completion(files: number, errors: number, warnings: number, affected: number) {
        const groups = [...this.groups.values()].sort(
            (a, b) => Number(b.error) - Number(a.error) || b.count - a.count
        );
        for (const group of groups) {
            const title = group.error
                ? pc.red(count(group.count, 'error'))
                : pc.yellow(count(group.count, 'warning'));
            this.stream.write(title + (group.label ? `  ${group.label}` : '') + '\n');
            for (const [message, locations] of group.locations) {
                this.stream.write(`${message}\n`);
                for (const location of locations) this.stream.write(`  ${location}\n`);
                this.stream.write('\n');
            }
        }

        this.groups.clear();

        const hidden =
            warnings && !groups.some((group) => !group.error) ? ' (warnings hidden)' : '';
        const summary = affected
            ? `${count(errors, 'error')}, ${count(warnings, 'warning')} in ${count(affected, 'file')}${hidden}`
            : files
              ? `${count(files, 'file')} checked, no problems found`
              : 'no Svelte files found';
        this.stream.write(`svelte-check: ${summary}\n`);
        if (this.isWatchMode) this.stream.write('Watching for file changes...\n');
    }

    failure(err: Error) {
        this.stream.write(`${stripVTControlCharacters(String(err))}\n`);
    }
}

export class MachineFriendlyWriter implements Writer {
    constructor(
        private stream: Writable,
        private isVerbose = false,
        private diagnosticFilter = DEFAULT_FILTER
    ) {}

    private log(msg: string) {
        this.stream.write(`${new Date().getTime()} ${msg}\n`);
    }

    start(workspaceDir: string) {
        this.log(`START ${JSON.stringify(workspaceDir)}`);
    }

    file(diagnostics: Diagnostic[], filename: string, _text: string) {
        diagnostics.filter(this.diagnosticFilter).forEach((d) => {
            const { message, severity, range, code, codeDescription, source } = d;
            const type =
                severity === DiagnosticSeverity.Error
                    ? 'ERROR'
                    : severity === DiagnosticSeverity.Warning
                      ? 'WARNING'
                      : null;

            if (type) {
                const { start, end } = range;
                if (this.isVerbose) {
                    this.log(
                        JSON.stringify({
                            type,
                            filename,
                            start,
                            end,
                            message,
                            code,
                            codeDescription,
                            source
                        })
                    );
                } else {
                    const fn = JSON.stringify(filename);
                    const msg = JSON.stringify(message);
                    this.log(`${type} ${fn} ${start.line + 1}:${start.character + 1} ${msg}`);
                }
            }
        });
    }

    completion(
        fileCount: number,
        errorCount: number,
        warningCount: number,
        fileCountWithProblems: number
    ) {
        this.log(
            [
                'COMPLETED',
                `${fileCount} FILES`,
                `${errorCount} ERRORS`,
                `${warningCount} WARNINGS`,
                `${fileCountWithProblems} FILES_WITH_PROBLEMS`
            ].join(' ')
        );
    }

    failure(err: Error) {
        this.log(`FAILURE ${JSON.stringify(err.message)}`);
    }
}
