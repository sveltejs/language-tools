import type { Diagnostic } from 'vscode-languageserver';
import type { Document } from '../lib/documents';
import {
    TsgoDiagnosticCode,
    transformDiagnostics
} from '../plugins/typescript-go/middleware/diagnostics';
import { getSvelteFileSource } from './convert';

/** A compiler diagnostic parsed from terminal output. Ranges are zero-based UTF-16. */
export interface SvelteCheckTs7CliDiagnostic {
    filePath: string | null;
    diagnostic: Diagnostic;
    /** The reported range is in generated text, not the authored Svelte document. */
    inVirtualCode?: boolean;
    /** Source excerpt from pretty output, useful for recognizing generated checks. */
    generatedText?: string;
}

/** One configured project, including its complete program file list. */
export interface SvelteCheckTs7CliProject {
    tsconfig: string;
    files: readonly string[];
    /** Effective raw config, including contentMappers inherited through extends. */
    rawConfig: unknown;
    diagnostics: readonly SvelteCheckTs7CliDiagnostic[];
}

/** Compiler transport injected by svelte-check; the API backend remains available separately. */
export interface SvelteCheckTs7CliBackend {
    getDiagnostics(): Promise<readonly SvelteCheckTs7CliProject[]>;
    /** Discovered directories, also available when a missing project prevents checking. */
    getWatchDirectories?(): readonly string[];
    dispose?(): Promise<void>;
}

const TS_PROJECT_REFERENCE_NOT_BUILT = 6305;
const TS_REFERENCED_PROJECT_NO_EMIT = 6310;

const PROJECT_REFERENCE_NOT_BUILT_HINT =
    "Hint: svelte-check matches `tsc` and requires referenced projects' declaration files (`.d.ts`) to be built first (e.g. via your workspace build). If you do not want a build step, point package exports directly to source files and remove the `references` entry from tsconfig.json.";

const REFERENCED_PROJECT_NO_EMIT_HINT =
    'Hint: TypeScript requires referenced projects to allow emit (e.g. `composite: true` and `emitDeclarationOnly: true` instead of `noEmit: true`), and their `.d.ts` files must be built before running svelte-check.';

/**
 * Appends an actionable hint to CLI project-reference diagnostics (`TS6305`/`TS6310`) explaining
 * why `svelte-check` requires built `.d.ts` outputs even when editors do not.
 */
export function addCliProjectReferenceHint(diagnostic: Diagnostic): Diagnostic {
    if (diagnostic.source && diagnostic.source !== 'ts' && diagnostic.source !== 'js') {
        return diagnostic;
    }
    const hint =
        diagnostic.code === TS_PROJECT_REFERENCE_NOT_BUILT
            ? PROJECT_REFERENCE_NOT_BUILT_HINT
            : diagnostic.code === TS_REFERENCED_PROJECT_NO_EMIT
              ? REFERENCED_PROJECT_NO_EMIT_HINT
              : undefined;
    if (!hint || diagnostic.message.includes(hint)) {
        return diagnostic;
    }
    return {
        ...diagnostic,
        message: `${diagnostic.message}\n${hint}`
    };
}

/**
 * The native compiler already maps ordinary diagnostics to authored Svelte coordinates. Reuse
 * the editor's text-only rewrites, without asking a checker or an AST service for anything.
 * Only store errors with a recognizable pretty-output excerpt can be relocated from virtual code.
 */
export function postProcessCliSvelteDiagnostics(
    document: Document,
    diagnostics: readonly SvelteCheckTs7CliDiagnostic[],
    options: { keepMapperDiagnostics: boolean }
): Diagnostic[] {
    const source = getSvelteFileSource(document);
    const mapped: Diagnostic[] = [];
    const mapper: Diagnostic[] = [];
    for (const item of diagnostics) {
        const diagnostic = item.diagnostic;
        if (diagnostic.source === 'svelte') {
            // Keep these in the middleware input even when dropping the duplicate parse error:
            // its presence suppresses misleading unused diagnostics after a mapper parse failure.
            mapped.push(diagnostic);
            mapper.push({ ...diagnostic, source });
        } else if (item.inVirtualCode) {
            if (
                diagnostic.code === TsgoDiagnosticCode.DEPRECATED ||
                diagnostic.code === TsgoDiagnosticCode.DEPRECATED_SIGNATURE
            ) {
                continue;
            }
            const relocated = relocateStoreDiagnostic(document, item);
            mapped.push(...(relocated ?? [withUnknownPosition(diagnostic)]));
        } else if (diagnostic.code === TsgoDiagnosticCode.VIRTUAL_CODE_PROBLEMS) {
            mapped.push(withUnknownPosition(diagnostic));
        } else {
            mapped.push(diagnostic);
        }
    }
    const result: Diagnostic[] = transformDiagnostics(mapped, { document }).map((diagnostic) => ({
        ...diagnostic,
        source
    }));
    if (options.keepMapperDiagnostics) {
        result.push(...mapper);
    }
    return result;
}

function withUnknownPosition(diagnostic: Diagnostic): Diagnostic {
    return {
        ...diagnostic,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        message:
            diagnostic.message +
            '\n(in code generated for this Svelte file, without a corresponding location)',
        data: { ...diagnostic.data, positionUnknown: true }
    };
}

/** Deliberately text-only: find `$store` usages with a simple regex, not a checker/AST service. */
function relocateStoreDiagnostic(
    document: Document,
    { diagnostic, generatedText }: SvelteCheckTs7CliDiagnostic
): Diagnostic[] | undefined {
    if (
        !generatedText ||
        (diagnostic.code !== TsgoDiagnosticCode.NO_OVERLOAD_MATCHES_CALL &&
            diagnostic.code !== TsgoDiagnosticCode.ARG_TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y)
    ) {
        return;
    }
    const calls = [...generatedText.matchAll(/__sveltets_2_store_get\s*\(\s*([\w$]+)\s*\)/g)];
    // Several declarations can share a line. Prefer the call containing the diagnostic's column,
    // rather than attributing every error to the first store in that excerpt.
    const call =
        calls.find((match) => {
            const start = match.index!;
            return (
                !generatedText.slice(0, start).includes('\n') &&
                start <= diagnostic.range.start.character &&
                diagnostic.range.start.character < start + match[0].length
            );
        }) ?? (calls.length === 1 ? calls[0] : undefined);
    const store = call?.[1];
    if (!store) {
        return;
    }
    const escaped = store.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const usages = document
        .getText()
        .matchAll(new RegExp(`(?<![\\w$])\\$${escaped}(?![\\w$])`, 'g'));
    const relocated: Diagnostic[] = [];
    for (const match of usages) {
        relocated.push({
            ...diagnostic,
            range: {
                start: document.positionAt(match.index!),
                end: document.positionAt(match.index! + match[0].length)
            },
            message:
                `Cannot use '${store}' as a store. '${store}' needs to be an object with a subscribe method on it.\n\n` +
                diagnostic.message
        });
    }
    return relocated.length ? relocated : undefined;
}
