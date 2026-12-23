import assert from 'assert';
import path from 'path';
import { VERSION } from 'svelte/compiler';
import { svelte2tsx } from '../build';
import { each_sample, get_svelte2tsx_config } from '../helpers';
import { SpanMapFeature, SpanMapKind } from '../../src/utils/spanMap';
import {
    assertDirectivesCoverIgnoreRegions,
    assertValidSpanMap,
    exactOriginalPosition
} from './check';
import './declaration-mode';

const isSvelte5Plus = Number(VERSION[0]) >= 5;

/**
 * The span maps and directives of content mapper mode (`generateSpanMapping`) for all svelte2tsx
 * samples. The output itself is covered by the samples' tests, the span maps of a few samples by
 * the `span_mapping.txt` snapshots of the sourcemaps tests.
 */
describe('span maps', function () {
    for (const dir of ['svelte2tsx', 'sourcemaps']) {
        for (const sample of each_sample(path.join(__dirname, '..', dir))) {
            if (sample.name.endsWith('.v5') && !isSvelte5Plus) continue;
            const svelteFile = sample.find_file('*.svelte');
            const config = {
                ...get_svelte2tsx_config(
                    {
                        filename: svelteFile,
                        emitOnTemplateError: sample.emitOnTemplateError
                    },
                    sample.name
                ),
                ...JSON.parse(sample.get('config.json') || '{}')
            };
            if (config.mode === 'dts' || sample.has('expected.error.json')) continue;

            it(`${dir}/${sample.name}${sample.emitOnTemplateError ? ' (loose)' : ''}`, () => {
                const input = sample.get(svelteFile);
                const plain = svelte2tsx(input, config);
                const result = svelte2tsx(input, { ...config, generateSpanMapping: true });

                assertValidSpanMap(input, result as any);
                assertDirectivesCoverIgnoreRegions(
                    result.code,
                    result.diagnosticDirectives?.directives
                );
                if (result.code === plain.code) {
                    // the source map is adjusted for the removed markers
                    assert.strictEqual(result.map.mappings, plain.map.mappings);
                }
            });
        }
    }

    it('maps removed text that starts with an emoji to the whole emoji', () => {
        const input = '<span>👍 text</span>';
        const { spanMappings } = svelte2tsx(input, { version: VERSION, generateSpanMapping: true });
        const start = input.indexOf('👍');
        const mapping = spanMappings.find(([, , originalStart]) => originalStart === start);
        assert.deepStrictEqual(mapping?.slice(1, 5), [1, start, 2, SpanMapKind.Atom]);
    });
});

describe('span maps: one-character edits', () => {
    it('keeps the authored text after the edit verbatim (the generics attribute)', () => {
        const value = 'T extends { id: string }, K extends keyof T';
        const input = `<script lang="ts" generics="${value}">\n    export let item: T;\n    export let key: K;\n</script>\n{item[key]}`;
        const { code, spanMappings } = svelte2tsx(input, {
            filename: 'Input.svelte',
            isTsFile: true,
            mode: 'ts',
            generateSpanMapping: true
        });
        const start = input.indexOf(value);
        const index = spanMappings.findIndex(([, , originalStart]) => originalStart === start);
        const [virtualStart, virtualLength, , originalLength, kind] = spanMappings[index];
        // one Verbatim segment, so that completions, hover and rename work in the whole value
        assert.deepStrictEqual([kind, originalLength], [SpanMapKind.Verbatim, value.length]);
        assert.strictEqual(code.slice(virtualStart, virtualStart + virtualLength), value);
        // after the atom of the edit (the quote becomes `<`)
        const atom = spanMappings[index - 1];
        assert.deepStrictEqual(atom.slice(0, 5), [
            virtualStart - 1,
            1,
            start - 1,
            1,
            SpanMapKind.Atom
        ]);
        assert.strictEqual(code[virtualStart - 1], '<');
    });
});

describe('span maps: attribute names', () => {
    it('keeps one-character attribute names verbatim (completions at `<Child v|`)', () => {
        const input = '<script lang="ts">import Child from "./Child.svelte";</script>\n<Child v />';
        const result = svelte2tsx(input, {
            filename: 'Input.svelte',
            isTsFile: true,
            mode: 'ts',
            generateSpanMapping: true
        }) as any;
        const nameStart = input.indexOf(' v ') + 1;
        // 0: virtual start, 1: virtual length, 2: original start, 3: original length, 4: kind
        const mapping = result.spanMappings.find((m: number[]) => m[2] === nameStart && m[3] === 1);
        assert.ok(mapping, 'the name is mapped');
        assert.strictEqual(mapping[4], 0, 'Verbatim');
        assert.strictEqual(result.code.slice(mapping[0] - 1, mapping[0] + 2), '"v"');
    });
});

describe('span maps: hoisted imports (auto-import anchors)', () => {
    function transform(input: string, isTsFile = true) {
        const res = svelte2tsx(input, {
            filename: 'Input.svelte',
            isTsFile,
            mode: 'ts',
            version: VERSION,
            generateSpanMapping: true
        }) as any;
        assertValidSpanMap(input, res);
        return res as { code: string; spanMappings: number[][] };
    }

    it('keeps both before-first-import and after-last-import positions exact for indented scripts', () => {
        const input = `<script lang="ts">\n\timport Child from './Child.svelte';\n\tlet x = 1;\n</script>\n<div>{x}</div>\n`;
        const { code, spanMappings } = transform(input);
        const impStart = code.indexOf('\timport Child');
        const impLineEnd = code.indexOf('\n', impStart) + 1;
        const origImpStart = input.indexOf('\timport Child');
        const origNextLine = input.indexOf('\tlet x = 1;');

        // Nothing in $$render() touches origImpStart in original space
        const touchingStart = spanMappings.filter(
            (m) => m[0] > impLineEnd && m[2] + m[3] === origImpStart
        );
        assert.deepStrictEqual(touchingStart, []);
        assert.strictEqual(exactOriginalPosition(spanMappings as any, impStart), origImpStart);

        // Start of the line after the last import maps cleanly to column 0 of the next script line
        assert.strictEqual(exactOriginalPosition(spanMappings as any, impLineEnd), origNextLine);
        const anchor = spanMappings.find((m) => m[0] === impLineEnd);
        assert.strictEqual(anchor?.[5], SpanMapFeature.None);
    });

    it('anchors the post-import position when the next line is unindented or </script>', () => {
        for (const input of [
            `<script lang="ts">\nimport Child from './Child.svelte';\nlet x = 1;\n</script>\n`,
            `<script lang="ts">\n\timport Child from './Child.svelte';\n</script>\n`
        ]) {
            const { code, spanMappings } = transform(input);
            const impStart = code.indexOf("import Child from './Child.svelte';");
            const impLineEnd = code.indexOf('\n', impStart) + 1;
            const origNl = input.indexOf('\n', input.indexOf('import Child'));
            assert.strictEqual(exactOriginalPosition(spanMappings as any, impLineEnd), origNl);
        }
    });

    it('separates a preceding statement from a hoisted import in original space', () => {
        const input = `<script lang="ts">\n\tlet pre = 1;\n\timport Child from './Child.svelte';\n\tlet x = 1;\n</script>\n`;
        const { code, spanMappings } = transform(input);
        const origImpStart = input.indexOf('\timport Child');
        const impStart = code.indexOf('\timport Child');
        const touchingStart = spanMappings.filter(
            (m) => m[0] > impStart && m[2] + m[3] === origImpStart
        );
        assert.deepStrictEqual(touchingStart, []);
    });

    it('keeps auto-imports out of hoisted JSDoc imports', () => {
        const comment = `/** @import { Props } from './props.js' */`;
        for (const script of [
            `\n\t${comment}\n\tlet x = 1;\n`,
            `${comment}\n\tlet x = 1;\n`,
            `let x = 1,\n\t${comment}\n\ty = 2;\n`
        ]) {
            const { spanMappings } = transform(`<script>${script}</script>`, false);
            // TS7 inserts at the first verbatim segment: the start of the script
            const first = spanMappings.find((m) => m[4] === SpanMapKind.Verbatim);
            assert.strictEqual(first?.[2], '<script>'.length);
        }

        // With a regular import, TS7 inserts next to that
        const { code } = transform(
            `<script>\n\timport a from './a.js';\n\t${comment}\n\tlet x = 1;\n</script>`,
            false
        );
        assert.ok(!code.includes('/*\n*/'));
    });
});

describe('span maps: start tag whitespace (prop/attribute completions)', () => {
    it('maps whitespace inside component and element start tags to props/attrs with Completion feature', () => {
        for (const [input, needle, origNeedle] of [
            [
                '<script lang="ts">import Child from "./Child.svelte";</script>\n<Child  />',
                'props: {',
                '  '
            ],
            [
                '<script lang="ts">import Child from "./Child.svelte";</script>\n<Child />',
                'props: {',
                ' '
            ],
            ['<div  />', 'createElement("div", {', '  ']
        ]) {
            const res = svelte2tsx(input, {
                filename: 'Input.svelte',
                isTsFile: true,
                mode: 'ts',
                version: VERSION,
                generateSpanMapping: true
            }) as any;
            assertValidSpanMap(input, res);
            const origStart = input.lastIndexOf(origNeedle);
            const objStart = res.code.indexOf(needle) + needle.length;
            const objEnd = res.code.indexOf('}', objStart);
            const mapping = res.spanMappings.find(
                (m: number[]) =>
                    m[2] === origStart &&
                    m[3] === origNeedle.length &&
                    m[4] === SpanMapKind.Verbatim &&
                    m[0] >= objStart &&
                    m[0] + m[1] <= objEnd
            );
            assert.ok(mapping, `expected mapped whitespace in ${needle} for ${input}`);
            assert.strictEqual(mapping[5], SpanMapFeature.Completion);
        }
    });
});

describe('content mapper hoisting and explicit component types', () => {
    const itSvelte5 = isSvelte5Plus ? it : it.skip;

    function transformMapped(
        input: string,
        mode: 'ts' | 'dts' = 'ts',
        isolatedDeclarations = true
    ) {
        return svelte2tsx(input, {
            filename: 'Input.svelte',
            isTsFile: true,
            mode,
            version: VERSION,
            noSvelteComponentTyped: isSvelte5Plus,
            generateSpanMapping: true,
            isolatedDeclarations
        });
    }

    itSvelte5(
        'hoists interfaces referenced by exported functions, imported generic props, and typed dispatchers',
        () => {
            const exportedFn = transformMapped(
                `<script lang="ts">
    interface Result { ok: boolean }
    export function check(): Result { return { ok: true }; }
</script>`
            );
            assert.ok(
                exportedFn.code.indexOf('interface Result') <
                    exportedFn.code.indexOf('function $$render'),
                exportedFn.code
            );
            assert.ok(
                exportedFn.code.includes('const Input: __sveltets_2_IsomorphicComponent<'),
                exportedFn.code
            );

            const importedGenericProps = transformMapped(
                `<script lang="ts">
    import type { Box } from './types';
    interface Item { id: number }
    let { value }: Box<Item> = $props();
</script>
{value.id}`
            );
            assert.ok(
                importedGenericProps.code.indexOf('interface Item') <
                    importedGenericProps.code.indexOf('function $$render'),
                importedGenericProps.code
            );
            assert.ok(
                importedGenericProps.code.includes(
                    'const Input: import("svelte").Component<Box<Item>, {}, "">'
                ),
                importedGenericProps.code
            );

            const typedDispatcher = transformMapped(
                `<script lang="ts">
    import { createEventDispatcher } from 'svelte';
    interface Detail { id: number }
    const dispatch = createEventDispatcher<{ select: Detail }>();
</script>
<button on:click={() => dispatch('select', { id: 1 })}></button>`
            );
            assert.ok(
                typedDispatcher.code.indexOf('interface Detail') <
                    typedDispatcher.code.indexOf('function $$render'),
                typedDispatcher.code
            );
            assert.ok(
                typedDispatcher.code.includes(
                    '{ [Key in keyof ({ select: Detail })]: CustomEvent<({ select: Detail })[Key]> }'
                ),
                typedDispatcher.code
            );
        }
    );

    itSvelte5('hoists generic inline $props() as parameterized $$ComponentProps<...>', () => {
        const res = transformMapped(
            `<script lang="ts" generics="T extends { id: string }, K extends keyof T = keyof T">
    let { items, key }: { items: T[]; key: K } = $props();
</script>
{#each items as item}{item[key]}{/each}`
        );
        assert.ok(
            res.code.indexOf(
                'type $$ComponentProps<T extends { id: string },K extends keyof T = keyof T> ='
            ) < res.code.indexOf('function $$render'),
            res.code
        );
        assert.ok(!res.code.includes('class __sveltets_Render'), res.code);
        assert.ok(res.code.includes('$$ComponentProps<T,K>'), res.code);
    });

    itSvelte5(
        'hoists untyped $props() when module-safe, and keeps it inside $$render when referencing locals or component generics',
        () => {
            const hoistable = transformMapped(
                `<script lang="ts">
    let { a = 'hi', b } = $props();
</script>
{a}{b}`
            );
            assert.ok(
                hoistable.code.indexOf('type $$ComponentProps =') <
                    hoistable.code.indexOf('function $$render'),
                hoistable.code
            );
            assert.ok(
                hoistable.code.includes(
                    'const Input: import("svelte").Component<$$ComponentProps, {}, "">'
                ),
                hoistable.code
            );

            const localRef = transformMapped(
                `<script lang="ts">
    const fallback = 'hi';
    let { a = fallback } = $props();
</script>
{a}`
            );
            assert.ok(
                localRef.code.indexOf('type $$ComponentProps =') >
                    localRef.code.indexOf('function $$render'),
                localRef.code
            );
            assert.ok(
                localRef.code.includes('const Input = __sveltets_2_fn_component('),
                localRef.code
            );

            const genericRef = transformMapped(
                `<script lang="ts" generics="T extends string">
    let { item = '' as T } = $props();
</script>
{item}`
            );
            assert.ok(
                genericRef.code.indexOf('type $$ComponentProps =') >
                    genericRef.code.indexOf('function $$render'),
                genericRef.code
            );
            assert.ok(genericRef.code.includes('class __sveltets_Render'), genericRef.code);
        }
    );

    itSvelte5(
        'does not hoist interfaces with local class/enum/computed-key/constraint/merged-declaration dependencies',
        () => {
            const cases = [
                `<script lang="ts">
    class Local {}
    interface Result<T extends Local = Local> { value: T }
    export function result(): Result { return { value: new Local() }; }
</script>`,
                `<script lang="ts">
    enum Kind { A }
    interface Result { kind: Kind }
    export function result(): Result { return { kind: Kind.A }; }
</script>`,
                `<script lang="ts">
    const key = Symbol();
    interface Result { [key]: string }
    export function result(): Result { return { [key]: 'ok' }; }
</script>`,
                `<script lang="ts">
    interface Result { a: string }
    interface Result { b: number }
    export function result(): Result { return { a: 'x', b: 1 }; }
</script>`,
                `<script lang="ts">
    const local = 1;
    interface Result { get(): typeof local }
    export function result(): Result { return { get: () => local }; }
</script>`
            ];

            for (const input of cases) {
                const res = transformMapped(input);
                assert.ok(
                    res.code.indexOf('interface Result') > res.code.indexOf('function $$render'),
                    `should not hoist:\n${res.code}`
                );
                assert.ok(
                    res.code.includes('const Input ='),
                    `should fall back to inferred export:\n${res.code}`
                );
            }
        }
    );

    itSvelte5('falls back to inferred export for legacy $$Props, $$Events, and $$Slots', () => {
        const cases = [
            `<script lang="ts">interface $$Props { name: string } export let name: string;</script>{name}`,
            `<script lang="ts">interface $$Events { select: CustomEvent<number> }</script>`,
            `<script lang="ts">interface $$Slots { default: { name: string } } let { name }: { name: string } = $props();</script><slot />`
        ];
        for (const input of cases) {
            const res = transformMapped(input);
            assert.ok(
                res.code.includes('const Input ='),
                `should fall back for legacy $$ interface:\n${res.code}`
            );
        }
    });

    itSvelte5(
        'omits explicit component export annotations when isolatedDeclarations is false',
        () => {
            const runes = transformMapped(
                `<script lang="ts">
    let { name }: { name: string } = $props();
</script>
{name}`,
                'ts',
                false
            );
            assert.ok(runes.code.includes('const Input = __sveltets_2_fn_component('), runes.code);

            const generic = transformMapped(
                `<script lang="ts" generics="T extends string">
    let { item }: { item: T } = $props();
</script>
{item}`,
                'ts',
                false
            );
            assert.ok(generic.code.includes('class __sveltets_Render'), generic.code);
        }
    );

    itSvelte5(
        'infers TS and annotates no-props for scriptless components under isolatedDeclarations',
        () => {
            for (const mode of ['ts', 'dts'] as const) {
                const res = svelte2tsx('<p>Hello</p>\n', {
                    filename: 'NoScript.svelte',
                    isTsFile: 'infer',
                    mode,
                    version: VERSION,
                    noSvelteComponentTyped: isSvelte5Plus,
                    generateSpanMapping: true,
                    isolatedDeclarations: true
                });
                assert.strictEqual(res.isTsFile, true);
                const prefix = mode === 'dts' ? '$$__sveltets_2_' : '__sveltets_2_';
                assert.ok(
                    res.code.includes(
                        `const NoScript: ${prefix}IsomorphicComponent<Record<string, never>, { [evt: string]: CustomEvent<any> }, {}, {}, string> =`
                    ),
                    res.code
                );
            }
        }
    );
});
