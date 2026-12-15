import assert from 'assert';
import { Diagnostic, DiagnosticSeverity, Range } from 'vscode-languageserver';
import { Document } from '../../src/lib/documents';
import type { ApiDiagnostic } from '../../src/svelte-check-ts7/convert';
import { postProcessSvelteDiagnostics } from '../../src/svelte-check-ts7/postprocess';
import type { SvelteCheckTs7ApiAccess } from '../../src/svelte-check-ts7/resolvedImports';

const range = Range.create(0, 0, 0, 1);
const localError: Diagnostic = {
    range,
    source: 'svelte',
    severity: DiagnosticSeverity.Error,
    code: 'expected_whitespace',
    message: 'Expected whitespace'
};
const mapperError = (text: string): ApiDiagnostic =>
    ({
        code: -1,
        category: 1,
        text,
        source: 'svelte',
        pos: 0,
        end: 0,
        startPosition: range.start,
        endPosition: range.end
    }) as ApiDiagnostic;

describe('TS7 API mapper diagnostic deduplication', () => {
    const document = Document.createForTest('file:///project/App.svelte', '<p>hello</p>');
    const process = (svelteDiagnostics: Diagnostic[]) =>
        postProcessSvelteDiagnostics(
            document,
            [mapperError(localError.message), mapperError('Unexpected mapper exception')],
            {} as SvelteCheckTs7ApiAccess,
            { source: 'js', svelteDiagnostics, unresolvedSvelteImports: false }
        );

    it('suppresses only the mapper error replaced by a local compiler error', async () => {
        const result = await process([{ ...localError, message: localError.message + '\nAdvice' }]);
        assert.deepStrictEqual(
            result.map((diagnostic) => diagnostic.message),
            ['Unexpected mapper exception']
        );
        assert.strictEqual(result[0].source, 'js');
    });

    it('retains unmatched mapper errors despite warnings, other errors, or different positions', async () => {
        for (const local of [
            [],
            [{ ...localError, severity: DiagnosticSeverity.Warning }],
            [{ ...localError, message: 'Other compiler error' }],
            [{ ...localError, source: 'css' }],
            [{ ...localError, range: Range.create(0, 2, 0, 3) }]
        ]) {
            const result = await process(local);
            assert.deepStrictEqual(
                result.map((diagnostic) => diagnostic.message),
                [localError.message, 'Unexpected mapper exception']
            );
        }
    });
});
