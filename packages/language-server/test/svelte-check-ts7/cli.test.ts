import assert from 'assert';
import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver';
import { Document } from '../../src/lib/documents';
import {
    addCliProjectReferenceHint,
    postProcessCliSvelteDiagnostics,
    SvelteCheckTs7CliDiagnostic
} from '../../src/svelte-check-ts7/cli';

const document = (text: string) => Document.createForTest('file:///project/App.svelte', text);
const item = (
    code: number,
    message: string,
    diagnostic: Partial<Diagnostic> = {},
    extra: Partial<SvelteCheckTs7CliDiagnostic> = {}
): SvelteCheckTs7CliDiagnostic => ({
    filePath: '/project/App.svelte',
    diagnostic: {
        code,
        message,
        severity: DiagnosticSeverity.Error,
        range: { start: { line: 99, character: 40 }, end: { line: 99, character: 45 } },
        ...diagnostic
    },
    ...extra
});
const options = { keepMapperDiagnostics: false };

describe('native CLI Svelte diagnostic postprocessing', () => {
    it('fans generated store errors out to simple regex $store usages with the subscribe message', () => {
        const doc = document(
            '<script lang="ts">let count = 1;</script>\n<p>{$count} {$count} {$counter} {$$count}</p>'
        );
        const [first, second, ...rest] = postProcessCliSvelteDiagnostics(
            doc,
            [
                item(
                    2769,
                    'No overload matches this call.\n  Argument is incompatible.',
                    {},
                    {
                        inVirtualCode: true,
                        generatedText: 'let $count = __sveltets_2_store_get(count);'
                    }
                )
            ],
            options
        );
        assert.strictEqual(rest.length, 0);
        for (const diagnostic of [first, second]) {
            assert.strictEqual(diagnostic.source, 'ts');
            assert.strictEqual(
                doc
                    .getText()
                    .slice(
                        doc.offsetAt(diagnostic.range.start),
                        doc.offsetAt(diagnostic.range.end)
                    ),
                '$count'
            );
            assert.strictEqual(
                diagnostic.message,
                "Cannot use 'count' as a store. 'count' needs to be an object with a subscribe method on it.\n\n" +
                    'No overload matches this call.\n  Argument is incompatible.'
            );
        }
        assert.notDeepStrictEqual(first.range, second.range);
    });

    it('picks the store at the reported column when multiple generated calls share a line', () => {
        const generatedText = '__sveltets_2_store_get(first); __sveltets_2_store_get(second);';
        const doc = document('<p>{$first} {$second}</p>');
        const result = postProcessCliSvelteDiagnostics(
            doc,
            [
                item(
                    2345,
                    'Bad.',
                    {
                        range: {
                            start: { line: 20, character: generatedText.indexOf('second') },
                            end: { line: 20, character: generatedText.indexOf('second') + 6 }
                        }
                    },
                    { inVirtualCode: true, generatedText }
                )
            ],
            options
        );
        assert.strictEqual(result.length, 1);
        assert.ok(result[0].message.startsWith("Cannot use 'second' as a store."));
    });

    it('flags unknown virtual positions at the file start, never generated coordinates', () => {
        const [diagnostic] = postProcessCliSvelteDiagnostics(
            document('<p>hello</p>'),
            [item(2345, 'Unknown generated problem.', {}, { inVirtualCode: true })],
            options
        );
        assert.deepStrictEqual(diagnostic.range, {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 }
        });
        assert.strictEqual(diagnostic.data.positionUnknown, true);
        assert.strictEqual(diagnostic.source, 'js');
        assert.ok(diagnostic.message.startsWith('Unknown generated problem.'));
    });

    it('falls back to unknown position if a store excerpt has no matching source usage', () => {
        const [diagnostic] = postProcessCliSvelteDiagnostics(
            document('<p>hello</p>'),
            [
                item(
                    2769,
                    'Bad store.',
                    {},
                    {
                        inVirtualCode: true,
                        generatedText: '__sveltets_2_store_get(count);'
                    }
                )
            ],
            options
        );
        assert.strictEqual(diagnostic.data.positionUnknown, true);
    });

    it('retains mapper parse errors only when requested, while always filtering unused fallout', () => {
        const diagnostics = [
            item(-1, 'Expected whitespace', { source: 'svelte' }),
            item(6133, 'Unused.'),
            item(2322, 'Other problem.')
        ];
        const doc = document('<script lang="typescript">let x;</script>');
        assert.deepStrictEqual(
            postProcessCliSvelteDiagnostics(doc, diagnostics, options).map((d) => d.code),
            [2322]
        );
        const kept = postProcessCliSvelteDiagnostics(doc, diagnostics, {
            keepMapperDiagnostics: true
        });
        assert.deepStrictEqual(
            kept.map((d) => d.code),
            [2322, -1]
        );
        assert.strictEqual(kept[1].source, 'ts');
        assert.strictEqual(diagnostics[0].diagnostic.source, 'svelte');
    });

    it('uses the shared CoffeeScript and Pug filters', () => {
        assert.deepStrictEqual(
            postProcessCliSvelteDiagnostics(
                document('<script lang="coffee">x = 1</script>'),
                [item(2322, 'Bad.')],
                options
            ),
            []
        );
        assert.deepStrictEqual(
            postProcessCliSvelteDiagnostics(
                document('<template lang="pug">p hello</template>'),
                [item(6133, 'Unused.'), item(6192, 'Unused imports.')],
                options
            ),
            []
        );
    });

    it('uses the shared bind rewrite and generated component name cleanup', () => {
        const text = '<Child bind:value />';
        const doc = document(text);
        const [diagnostic] = postProcessCliSvelteDiagnostics(
            doc,
            [
                item(2322, `Type '"value"' is not assignable to type 'never'.`, {
                    range: { start: doc.positionAt(7), end: doc.positionAt(17) }
                })
            ],
            options
        );
        assert.ok(diagnostic.message.startsWith("Cannot use 'bind:' with this property."));
        const [name] = postProcessCliSvelteDiagnostics(
            doc,
            [item(2322, "Type 'Child__SvelteComponent_' is incompatible.")],
            options
        );
        assert.strictEqual(name.message, "Type 'Child' is incompatible.");
    });

    it('drops generated deprecations and deduplicates text-only diagnostics', () => {
        const doc = document('<p>hello</p>');
        const duplicate = item(2322, 'Bad.');
        const result = postProcessCliSvelteDiagnostics(
            doc,
            [
                item(6385, 'Generated deprecation.', {}, { inVirtualCode: true }),
                duplicate,
                duplicate
            ],
            options
        );
        assert.strictEqual(result.length, 1);
    });

    it('does not mutate compiler diagnostic messages or ranges', () => {
        const input = item(2322, 'Bad generated problem.', {}, { inVirtualCode: true });
        const before = JSON.stringify(input);
        postProcessCliSvelteDiagnostics(document('<p>hello</p>'), [input], options);
        assert.strictEqual(JSON.stringify(input), before);
    });

    it('appends actionable hints to TS6305 and TS6310 without mutating or duplicating', () => {
        const ts6305 = item(
            6305,
            "Output file '/lib/dist/index.d.ts' has not been built from source file '/lib/src/index.ts'."
        ).diagnostic;
        const hinted6305 = addCliProjectReferenceHint(ts6305);
        assert.notStrictEqual(hinted6305, ts6305);
        assert.match(hinted6305.message, /tsc -b --emitDeclarationOnly/);
        assert.ok(!ts6305.message.includes('Hint:'));
        assert.strictEqual(addCliProjectReferenceHint(hinted6305), hinted6305);

        const ts6310 = item(6310, "Referenced project '/lib' may not disable emit.").diagnostic;
        const hinted6310 = addCliProjectReferenceHint(ts6310);
        assert.match(hinted6310.message, /emitDeclarationOnly/);

        const unrelated = item(2322, 'Type error').diagnostic;
        assert.strictEqual(addCliProjectReferenceHint(unrelated), unrelated);

        const svelteSource = item(6305, 'Not TS', { source: 'svelte' }).diagnostic;
        assert.strictEqual(addCliProjectReferenceHint(svelteSource), svelteSource);
    });
});
