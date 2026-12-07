import * as path from 'path';
import type { SvelteCheckTs7CliDiagnostic } from 'svelte-language-server/svelte-check-ts7';
import { DiagnosticSeverity, type Diagnostic, type Range } from 'vscode-languageserver';

// Both CSI (colors, inverse-video gutters, clear-line) and OSC (terminal hyperlinks).
const ansi = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
const virtualCodeNote =
    /^\s*(?:TS18074:\s*)?This location is in virtual code produced by the content mapper\b.*$/;
const diagnosticMessage =
    /^(error|warning|suggestion|message)\s+([\w.-]*?[A-Za-z_][\w.-]*?)(-?\d+):\s?(.*)$/;

interface Header {
    filePath: string | null;
    diagnostic: Diagnostic;
}

/**
 * Parse native tsc/tsgo output, preferably `--pretty true` (underlines supply end positions).
 * Plain output has only starts, so its fallback range is one UTF-16 character. No compiler API
 * is loaded. Source excerpts and related-location excerpts are never part of the message chain.
 */
export function parseTypeScriptDiagnostics(
    output: string,
    cwd: string
): SvelteCheckTs7CliDiagnostic[] {
    const result: SvelteCheckTs7CliDiagnostic[] = [];
    let header: Header | undefined;
    let body: string[] = [];
    const flush = () => {
        if (header) {
            result.push(parseBody(header, body));
        }
        header = undefined;
        body = [];
    };

    for (const line of output.replace(ansi, '').split(/\r\n|[\r\n]/)) {
        const next = parseHeader(line, cwd);
        if (next) {
            flush();
            header = next;
        } else if (header) {
            // Watch/build summaries, --listFiles, tracing and --extendedDiagnostics aren't messages.
            // Continuations are indented, except URLs embedded in content-mapper parse errors.
            if (
                line &&
                !/^\s|^https?:\/\//.test(line) &&
                !/^\d+\s/.test(line) &&
                !/^\.\.\.\s*$/.test(line)
            ) {
                flush();
            } else {
                body.push(line);
            }
        }
    }
    flush();
    return result;
}

function parseHeader(line: string, cwd: string): Header | undefined {
    // A related location is indented. Don't mistake an error-looking related message for a header.
    if (/^\s/.test(line)) {
        return;
    }
    let location: RegExpExecArray | null;
    let file: string | undefined;
    let start: { line: number; character: number } | undefined;
    let end: { line: number; character: number } | undefined;
    let message = line;
    // Greedy paths intentionally allow spaces, parentheses and Windows drive letters.
    if ((location = /^(.*)\((\d+),(\d+)(?:,(\d+),(\d+))?\):\s*(.*)$/.exec(line))) {
        file = location[1];
        start = position(location[2], location[3]);
        end = location[4] ? position(location[4], location[5]) : undefined;
        message = location[6];
    } else if ((location = /^(.*):(\d+):(\d+)\s+-\s+(.*)$/.exec(line))) {
        file = location[1];
        start = position(location[2], location[3]);
        message = location[4];
    } else if ((location = /^(.*):\s*((?:error|warning|suggestion|message)\s+.*)$/.exec(line))) {
        file = location[1];
        message = location[2];
    }
    const match = diagnosticMessage.exec(message);
    if (!match) {
        return;
    }
    const range: Range = start
        ? { start, end: end ?? { ...start, character: start.character + 1 } }
        : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
    return {
        filePath: file ? resolvePath(file, cwd) : null,
        diagnostic: {
            range,
            severity: severity(match[1]),
            source: match[2] === 'TS' ? undefined : match[2],
            code: Number(match[3]),
            message: match[4],
            ...(!start ? { data: { positionUnknown: true } } : {})
        }
    };
}

function parseBody(header: Header, body: string[]): SvelteCheckTs7CliDiagnostic {
    const result: SvelteCheckTs7CliDiagnostic = { ...header };
    const messages = [header.diagnostic.message];
    const excerpts: string[] = [];
    let related = false;
    let inExcerpt = false;
    for (let i = 0; i < body.length; i++) {
        const line = body[i];
        if (virtualCodeNote.test(line)) {
            // A related declaration can be virtual even when the primary error is mapped (e.g.
            // a missing component prop). Only primary message-chain notes classify its range.
            if (!related) {
                result.inVirtualCode = true;
            }
            continue;
        }
        if (/^\s+.+:\d+:\d+\s+-\s+/.test(line)) {
            related = true;
            continue;
        }
        // TS's gutter is the (possibly padded) line number followed by one space.
        // Some tsc-compatible tools additionally include a pipe in that gutter.
        const source = /^(\s*\d+(?:\s+\|)?[ \t])(.*)$/.exec(line);
        const marker = body[i + 1];
        if (source && marker && /^[\s|]*[~^][\s~^]*$/.test(marker)) {
            inExcerpt = true;
            if (!related) {
                excerpts.push(source[2]);
                const marks = marker.slice(source[1].length);
                const last = Math.max(marks.lastIndexOf('~'), marks.lastIndexOf('^'));
                const end = {
                    line: Number(source[1].trim().split(/\s/)[0]) - 1,
                    character: last + 1
                };
                const range = header.diagnostic.range;
                if (
                    last >= 0 &&
                    (end.line > range.start.line ||
                        (end.line === range.start.line && end.character > range.start.character))
                ) {
                    range.end = end;
                }
            }
            i++;
            continue;
        }
        if (related || (inExcerpt && /^\s*(?:\.\.\.|[~^]+)\s*$/.test(line))) {
            continue;
        }
        // Plain output can contain empty lines inside a multiline message. Trim only its edges.
        if (!inExcerpt) {
            messages.push(line);
        }
    }
    if (virtualCodeNote.test(messages[0])) {
        result.inVirtualCode = true;
        messages[0] = '';
    }
    result.diagnostic.message = messages.join('\n').trimEnd();
    if (excerpts.length) {
        result.generatedText = excerpts.join('\n');
    }
    return result;
}

function position(line: string, character: string) {
    return { line: Math.max(0, Number(line) - 1), character: Math.max(0, Number(character) - 1) };
}

function resolvePath(file: string, cwd: string): string {
    // Also parse captured Windows output when the consumer/tests run on another platform.
    if (path.win32.isAbsolute(cwd) && !path.posix.isAbsolute(cwd)) {
        return path.win32.resolve(cwd, file);
    }
    if (/^[A-Za-z]:[\\/]|^\\\\/.test(file)) {
        return path.win32.normalize(file);
    }
    return path.resolve(cwd, file);
}

function severity(category: string): DiagnosticSeverity {
    switch (category) {
        case 'warning':
            return DiagnosticSeverity.Warning;
        case 'suggestion':
            return DiagnosticSeverity.Hint;
        case 'message':
            return DiagnosticSeverity.Information;
        default:
            return DiagnosticSeverity.Error;
    }
}
