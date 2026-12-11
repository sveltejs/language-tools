import { Diagnostic, DiagnosticTag, Range } from 'vscode-languageserver';
import type { Document } from '../lib/documents';
import {
    flattenMessage,
    toSeverity
} from '../plugins/typescript-go/middleware/virtualCodeDiagnostics';
import type { tsApiAsync } from '../plugins/typescript-go/types';

export type ApiDiagnostic = tsApiAsync.Diagnostic;

const UNKNOWN_VIRTUAL_SUFFIX =
    '\n(in code generated for this Svelte file, without a corresponding location)';

/**
 * A TS7 API diagnostic as svelte-check reports it. The API already maps diagnostics of
 * content-mapped files to the original file: `startPosition`/`endPosition` are lines and UTF-16
 * characters of the original text (except in unmapped virtual code, see `isInVirtualCode`).
 */
export function toDiagnostic(diagnostic: ApiDiagnostic, source: string | undefined): Diagnostic {
    const start = diagnostic.startPosition;
    const tags: DiagnosticTag[] = [];
    if (diagnostic.reportsUnnecessary) {
        tags.push(DiagnosticTag.Unnecessary);
    }
    if (diagnostic.reportsDeprecated) {
        tags.push(DiagnosticTag.Deprecated);
    }
    return {
        range: start ? { start, end: diagnostic.endPosition ?? start } : Range.create(0, 0, 0, 0),
        severity: toSeverity(diagnostic.category),
        source,
        message: flattenMessage(diagnostic),
        code: diagnostic.code,
        tags
    };
}

/** Diagnostics of TS/JS files and of the tsconfig: like TS6 svelte-check, flag unknown positions */
export function toFileDiagnostic(diagnostic: ApiDiagnostic): Diagnostic {
    return {
        ...toDiagnostic(diagnostic, diagnostic.source || undefined),
        data: {
            positionUnknown:
                !diagnostic.fileName || !diagnostic.pos || diagnostic.pos === diagnostic.end
        }
    };
}

/** Unmapped virtual-code diagnostic placed at the start of the file with `positionUnknown`. */
export function withUnknownVirtualPosition(diagnostic: Diagnostic): Diagnostic {
    return {
        ...diagnostic,
        range: Range.create(0, 0, 0, 0),
        message: diagnostic.message + UNKNOWN_VIRTUAL_SUFFIX,
        data: { ...diagnostic.data, positionUnknown: true }
    };
}

/**
 * The `source` svelte-check reports for TypeScript diagnostics of a Svelte file: `ts` if a script
 * has `lang="ts"` or `lang="typescript"`, `js` otherwise. Unlike TS6 svelte-check, the `type`
 * attribute (`text/typescript`) doesn't count.
 */
export function getSvelteFileSource(document: Document): 'ts' | 'js' {
    return [document.scriptInfo?.attributes.lang, document.moduleScriptInfo?.attributes.lang].some(
        (lang) => lang === 'ts' || lang === 'typescript'
    )
        ? 'ts'
        : 'js';
}
