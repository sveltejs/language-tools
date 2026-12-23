import {
    CancellationToken,
    CodeDescription,
    Diagnostic,
    DiagnosticSeverity,
    Position,
    Range
} from 'vscode-languageserver';
import {
    Document,
    isInTag,
    mapObjWithRangeToOriginal,
    mapRangeToOriginal,
    TagInformation
} from '../../../lib/documents';
import { Logger } from '../../../logger';
import { CompilerWarningsSettings } from '../../../ls-config';
import { getLastPartOfPath, moveRangeStartToEndIfNecessary } from '../../../utils';
import { ITranspiledSvelteDocument, SvelteDocument, TranspileErrorSource } from '../SvelteDocument';

/**
 * Returns diagnostics from the svelte compiler.
 * Also tries to return errors at correct position if transpilation/preprocessing fails.
 */
export async function getDiagnostics(
    document: Document,
    svelteDoc: SvelteDocument,
    settings: CompilerWarningsSettings,
    cancellationToken?: CancellationToken,
    mode: 'editor' | 'cli' = 'editor'
): Promise<Diagnostic[]> {
    const config = await svelteDoc.config;
    if (config?.loadConfigError) {
        const diagnostics = getConfigLoadErrorDiagnostics(
            config.loadConfigError,
            config.configSource
        );
        if (mode === 'cli') diagnostics[0].data = { positionUnknown: true };
        return diagnostics;
    }

    if (cancellationToken?.isCancellationRequested) {
        return [];
    }

    try {
        return await tryGetDiagnostics(document, svelteDoc, settings, cancellationToken, mode);
    } catch (error) {
        const diagnostics = getPreprocessErrorDiagnostics(document, error);
        // The CLI cannot certify a component that failed to preprocess.
        if (mode === 'cli') {
            for (const diagnostic of diagnostics) {
                diagnostic.severity = DiagnosticSeverity.Error;
                diagnostic.data = getPreprocessErrorData(error, document, diagnostic);
            }
        } else {
            Logger.error('Preprocessing failed');
            Logger.error(error);
        }
        return diagnostics;
    }
}

/**
 * Try to transpile and compile the svelte file and return diagnostics.
 */
async function tryGetDiagnostics(
    document: Document,
    svelteDoc: SvelteDocument,
    settings: CompilerWarningsSettings,
    cancellationToken: CancellationToken | undefined,
    mode: 'editor' | 'cli'
): Promise<Diagnostic[]> {
    const transpiled = await svelteDoc.getTranspiled();
    if (cancellationToken?.isCancellationRequested) {
        return [];
    }

    try {
        const res = await svelteDoc.getCompiled();
        if (cancellationToken?.isCancellationRequested) {
            return [];
        }

        let ignoreScriptWarnings = false;
        let ignoreStyleWarnings = false;
        let ignoreTemplateWarnings = false;
        if (
            mode === 'editor' &&
            (!document.config?.preprocess || document.config.isFallbackConfig)
        ) {
            ignoreTemplateWarnings = !!document.getLanguageAttribute('template');
            ignoreStyleWarnings = !!document.getLanguageAttribute('style');
            const scriptAttr = document.getLanguageAttribute('script');
            ignoreScriptWarnings = !!scriptAttr && scriptAttr !== 'ts';
        }

        return (res.warnings || [])
            .filter((warning) => settings[warning.code] !== 'ignore')
            .map((warning) => {
                const start = warning.start || { line: 1, column: 0 };
                const end = warning.end || start;
                const result: Diagnostic = {
                    range: Range.create(start.line - 1, start.column, end.line - 1, end.column),
                    message: warning.message,
                    severity:
                        settings[warning.code] === 'error'
                            ? DiagnosticSeverity.Error
                            : DiagnosticSeverity.Warning,
                    source: 'svelte',
                    code: warning.code
                };
                if (mode === 'cli' && !warning.start) result.data = { positionUnknown: true };
                const codeDescription = getCodeDescription(
                    warning.code,
                    'https://svelte.dev/docs/svelte/compiler-warnings#'
                );
                if (codeDescription) {
                    result.codeDescription = codeDescription;
                }
                return result;
            })
            .map((diag) => mapDiagnostic(diag, transpiled, document, mode))
            .filter((diag) =>
                isNoFalsePositive(
                    diag,
                    document,
                    ignoreScriptWarnings,
                    ignoreStyleWarnings,
                    ignoreTemplateWarnings
                )
            );
    } catch (err) {
        return createParserErrorDiagnostic(err, document, mode).map((diag) =>
            mapDiagnostic(diag, transpiled, document, mode)
        );
    }
}

/**
 * Try to infer a nice diagnostic error message from the compilation error.
 */
function createParserErrorDiagnostic(error: any, document: Document, mode: 'editor' | 'cli') {
    const start = error.start || { line: 1, column: 0 };
    const end = error.end || start;
    const diagnostic: Diagnostic = {
        range: Range.create(start.line - 1, start.column, end.line - 1, end.column),
        message: error.message,
        severity: DiagnosticSeverity.Error,
        source: 'svelte',
        code: error.code
    };

    if (mode === 'cli' && !error.start) diagnostic.data = { positionUnknown: true };

    if (diagnostic.message.includes('expected')) {
        const isInStyle = isInTag(diagnostic.range.start, document.styleInfo);
        const isInScript = isInTag(
            diagnostic.range.start,
            document.scriptInfo || document.moduleScriptInfo
        );

        if (
            mode === 'editor' &&
            (!document.config?.preprocess || document.config.isFallbackConfig) &&
            document.hasLanguageAttribute()
        ) {
            Logger.error(
                `Parsing ${document.getFilePath()} failed. No preprocess config found but lang tag exists. Skip showing error because they likely use other preprocessors.`
            );
            return [];
        }

        if (isInStyle || isInScript) {
            diagnostic.message +=
                '\n\nIf you expect this syntax to work, here are some suggestions: ';
            if (isInScript) {
                diagnostic.message +=
                    '\nIf you use typescript with `svelte-preprocess`, did you add `lang="ts"` to your `script` tag? ';
            } else {
                diagnostic.message +=
                    '\nIf you use less/SCSS with `svelte-preprocess`, did you add `lang="scss"`/`lang="less"` to your `style` tag? ' +
                    scssNodeRuntimeHint;
            }
            diagnostic.message +=
                '\nDid you setup a `svelte.config.js` or `vite.config.js`? ' +
                '\nSee https://github.com/sveltejs/language-tools/tree/master/docs#using-with-preprocessors for more info.';
        }
    }

    const codeDescription = getCodeDescription(
        error.code,
        'https://svelte.dev/docs/svelte/compiler-errors#'
    );
    if (codeDescription) {
        diagnostic.codeDescription = codeDescription;
    }

    return [diagnostic];
}

function getCodeDescription(code: unknown, url: string): CodeDescription | undefined {
    if (typeof code !== 'string') {
        return undefined;
    }

    const firstChar = code.charCodeAt(0);
    if (isLowerLetter(firstChar) && (code.includes('-') || code.includes('_'))) {
        return {
            href: url + code.replace(/-/g, '_')
        };
    }
}

function isLowerLetter(charCode: number) {
    return charCode >= 97 && charCode <= 122;
}

/**
 * Try to infer a nice diagnostic error message from the transpilation error.
 */
function getPreprocessErrorDiagnostics(document: Document, error: any): Diagnostic[] {
    if (document.styleInfo && error?.__source === TranspileErrorSource.Style) {
        return getStyleErrorDiagnostics(error, document);
    }

    if (
        (document.scriptInfo || document.moduleScriptInfo) &&
        error?.__source === TranspileErrorSource.Script
    ) {
        return getScriptErrorDiagnostics(error, document);
    }

    return getOtherErrorDiagnostics(error);
}

function getConfigLoadErrorDiagnostics(error: any, configSource?: 'svelte' | 'vite'): Diagnostic[] {
    const configFile = configSource === 'vite' ? 'vite.config' : 'svelte.config.js';
    return [
        {
            message: `Error in ${configFile}\n\n` + error,
            range: Range.create(Position.create(0, 0), Position.create(0, 5)),
            severity: DiagnosticSeverity.Error,
            source: 'svelte'
        }
    ];
}

function getPreprocessErrorData(error: any, document: Document, diagnostic: Diagnostic) {
    // A preprocessor's coordinates can refer to a script fragment or an imported
    // stylesheet. Prefer its own frame over a caret at the editor's fallback range.
    const frame = typeof error?.frame === 'string' ? error.frame.trimEnd() : '';
    const location = diagnostic.source === 'svelte(style)' && getStyleErrorData(error, document);
    return {
        ...(location || { positionUnknown: true }),
        frame: frame && !diagnostic.message.includes(frame) ? frame : undefined
    };
}

/** Less reports a 1-based line and 0-based column. Vite wraps these in `loc`. */
function getStyleErrorData(error: any, document: Document) {
    const file = error.loc?.file ?? error.filename;
    const { line, column } = error.loc ?? error;
    if (
        typeof file !== 'string' ||
        !Number.isInteger(line) ||
        line < 1 ||
        !Number.isInteger(column) ||
        column < 0
    )
        return;

    const name = getLastPartOfPath(file);
    const component = getLastPartOfPath(document.getFilePath() || '');
    if (name !== component && !name.startsWith(`${component}.vite-preprocess.`)) {
        const point = Position.create(line - 1, column);
        return { referencedFile: file, displayRange: Range.create(point, point) };
    }

    // Injected Less (e.g. Vite's additionalData) can shift even in-bounds positions.
    // Direct Less errors include a source extract; Vite's virtual files don't.
    if (!Array.isArray(error.extract)) return;
    const [before, current, after] = error.extract;
    const { content, startPos } = document.styleInfo!;
    const lines = content.split(/\r?\n/);
    // An earlier occurrence could be the actual error shifted by prepended lines.
    const match = lines.findIndex(
        (text, i) => text === current && lines[i - 1] === before && lines[i + 1] === after
    );
    if (match !== line - 1 || column > lines[match].length) return;
    const point = Position.create(
        startPos.line + line - 1,
        column + (line === 1 ? startPos.character : 0)
    );
    return { displayRange: Range.create(point, point) };
}

/**
 * Try to infer a nice diagnostic error message from the transpilation error.
 */
function getStyleErrorDiagnostics(error: any, document: Document): Diagnostic[] {
    // Error could be from another file that was mixed into the Svelte file as part of preprocessing.
    // Some preprocessors set the file property from which we can infer that
    const isErrorFromOtherFile =
        typeof error?.file === 'string' &&
        getLastPartOfPath(error.file) !== getLastPartOfPath(document.getFilePath() || '');

    return [
        {
            message: getStyleErrorMessage(),
            range: getStyleErrorRange(),
            severity: DiagnosticSeverity.Error,
            source: 'svelte(style)'
        }
    ];

    function getStyleErrorMessage() {
        if (isSveltePreprocessCannotFindModulesError(error)) {
            const hint = error.message.includes('node-sass') ? scssNodeRuntimeHint : '';
            return getErrorMessage(error.message, 'style', hint);
        }

        const msg =
            error.formatted /* sass error messages have this */ ||
            error.message ||
            'Style error. Transpilation failed.';
        return isErrorFromOtherFile ? 'Error in referenced file\n\n' + msg : msg;
    }

    function getStyleErrorRange() {
        const lineOffset = document.styleInfo?.startPos.line || 0;
        const position =
            !isErrorFromOtherFile &&
            // Some preprocessors like sass or less return error objects with these attributes.
            // Use it to display message at better position.
            typeof error?.column === 'number' &&
            typeof error?.line === 'number'
                ? Position.create(lineOffset + error.line - 1, error.column)
                : document.styleInfo?.startPos || Position.create(0, 0);
        return Range.create(position, position);
    }
}

/**
 * Try to infer a nice diagnostic error message from the transpilation error.
 */
function getScriptErrorDiagnostics(error: any, document: Document): Diagnostic[] {
    return [
        {
            message: getScriptErrorMessage(),
            range: getScriptErrorRange(),
            severity: DiagnosticSeverity.Error,
            source: 'svelte(script)'
        }
    ];

    function getScriptErrorMessage() {
        if (isSveltePreprocessCannotFindModulesError(error)) {
            return getErrorMessage(error.message, 'script');
        }

        return error.message || 'Script error. Transpilation failed.';
    }

    function getScriptErrorRange() {
        const position =
            document.scriptInfo?.startPos ||
            document.moduleScriptInfo?.startPos ||
            Position.create(0, 0);
        return Range.create(position, position);
    }
}

/**
 * Try to infer a nice diagnostic error message from the transpilation error.
 */
function getOtherErrorDiagnostics(error: any): Diagnostic[] {
    return [
        {
            message: getOtherErrorMessage(),
            range: Range.create(Position.create(0, 0), Position.create(0, 5)),
            severity: DiagnosticSeverity.Warning,
            source: 'svelte'
        }
    ];

    function getOtherErrorMessage() {
        if (isSveltePreprocessCannotFindModulesError(error)) {
            return getErrorMessage(error.message, 'it');
        }

        if (typeof error === 'string' && error) return error;
        return error?.message || 'Error. Transpilation failed.';
    }
}

/**
 * Preprocessing could fail if packages cannot be resolved.
 * A warning about a broken svelte.configs.js/preprocessor setup should be added then.
 */
function isSveltePreprocessCannotFindModulesError(error: any): error is Error {
    return error instanceof Error && error.message.startsWith('Cannot find any of modules');
}

function getErrorMessage(error: any, source: string, hint = '') {
    return (
        error +
        '\n\nThe file cannot be parsed because ' +
        source +
        " requires a preprocessor that doesn't seem to be setup or failed during setup. " +
        'Did you setup a `svelte.config.js` or `vite.config.js`? ' +
        hint +
        '\n\nSee https://github.com/sveltejs/language-tools/tree/master/docs#using-with-preprocessors for more info.'
    );
}

function isNoFalsePositive(
    diag: Diagnostic,
    doc: Document,
    ignoreScriptWarnings: boolean,
    ignoreStyleWarnings: boolean,
    ignoreTemplateWarnings: boolean
): boolean {
    if (
        (ignoreTemplateWarnings || ignoreScriptWarnings) &&
        (typeof diag.code !== 'string' || !diag.code.startsWith('a11y'))
    ) {
        return false;
    }

    if (
        ignoreStyleWarnings &&
        (diag.code === 'css-unused-selector' || diag.code === 'css_unused_selector')
    ) {
        return false;
    }

    if (diag.code !== 'unused-export-let' && diag.code !== 'export_let_unused') {
        return true;
    }

    // TypeScript transpiles `export enum A` and `export namespace A` to `export var A`,
    // which the compiler will warn about.
    // Silence this edge case. We extract the property from the message and don't use the position
    // because that position could be wrong when source mapping trips up.
    const unusedExportName = diag.message.substring(
        diag.message.indexOf("'") + 1,
        diag.message.lastIndexOf("'")
    );
    const hasExportedEnumWithThatName = new RegExp(
        `\\bexport\\s+?(enum|namespace)\\s+?${unusedExportName}\\b`
    ).test(doc.getText());
    return !hasExportedEnumWithThatName;
}

function shiftFirstLine(range: Range, offset: number): Range {
    const shift = (p: Position) =>
        p.line === 0 ? Position.create(0, Math.max(0, p.character + offset)) : p;
    return Range.create(shift(range.start), shift(range.end));
}

function mapDiagnostic(
    generated: Diagnostic,
    transpiled: ITranspiledSvelteDocument,
    doc: Document,
    mode: 'editor' | 'cli'
): Diagnostic {
    const diag = mapObjWithRangeToOriginal(transpiled, generated);
    const unusedSelector =
        diag.code === 'css-unused-selector' || diag.code === 'css_unused_selector';
    // Keep the fallback range for LSP and machine output, but don't point at unrelated source.
    if (mode === 'cli' && !diag.data?.positionUnknown) {
        // The compiler strips the BOM, but source maps and tag offsets count it.
        // Preprocessing can also move text onto or off the first line.
        const generatedRange =
            generated.range.start.line === 0 && transpiled.getText().startsWith('\uFEFF')
                ? shiftFirstLine(generated.range, 1)
                : generated.range;
        let displayRange =
            generatedRange === generated.range
                ? diag.range
                : mapRangeToOriginal(transpiled, generatedRange);
        const { start, end } = displayRange;
        if (
            start.line < 0 ||
            start.character < 0 ||
            transpiled.isMappedToComponent?.(generatedRange.start, doc) === false ||
            (unusedSelector && doc.styleInfo && !isInTag(start, doc.styleInfo))
        ) {
            diag.data = { positionUnknown: true };
        } else {
            if (
                end.line < 0 ||
                end.character < 0 ||
                transpiled.isMappedToComponent?.(generatedRange.end, doc) === false
            ) {
                displayRange = Range.create(start, start);
            }
            if (start.line === 0 && doc.getText().startsWith('\uFEFF')) {
                displayRange = shiftFirstLine(displayRange, -1);
            }
            if (displayRange !== diag.range) diag.data = { displayRange };
        }
    }

    if (diag.range.start.character < 0) {
        diag.range.start.character = 0;
    }
    if (diag.range.end.character < 0) {
        diag.range.end.character = 0;
    }
    if (diag.range.start.line < 0) {
        diag.range.start = { line: 0, character: 0 };
    }
    if (diag.range.end.line < 0) {
        diag.range.end = { line: 0, character: 0 };
    }
    diag.range = moveRangeStartToEndIfNecessary(diag.range);

    if (unusedSelector && doc.styleInfo && !isInTag(diag.range.start, doc.styleInfo)) {
        diag.range.start = (doc.styleInfo as TagInformation).startPos;
        diag.range.end = diag.range.start;
    }

    return diag;
}

const scssNodeRuntimeHint =
    'If you use SCSS, it may be necessary to add the path to your NODE runtime to the setting `svelte.language-server.runtime`, or use `sass` instead of `node-sass`. ';
