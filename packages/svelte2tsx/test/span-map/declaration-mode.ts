import assert from 'assert';
import path from 'path';
import { VERSION } from 'svelte/compiler';
import { svelte2tsx } from '../build';
import { each_sample, get_svelte2tsx_config } from '../helpers';
import {
    assertDirectivesCoverIgnoreRegions,
    assertValidSpanMap,
    exactOriginalPosition,
    lineAndColumn,
    offsetOf,
    offsetsOf,
    segmentsIn
} from './check';

const isSvelte5Plus = Number(VERSION[0]) >= 5;
/** Runes */
const itSvelte5 = isSvelte5Plus ? it : it.skip;
const VERBATIM = 0;
const ATOM = 1;
const DEFINITION = 1 << 3;

type SpanMapping = [number, number, number, number, number, number?];

/**
 * Declaration mode (`mode: 'dts'`) span maps. TypeScript 7 composes the declaration maps of
 * `.svelte` files from them, using only `Verbatim` segments (`exactOriginalPosition`), so the
 * positional tests check what a declaration map would resolve a virtual position to.
 */
describe('span maps: declaration mode', function () {
    for (const dir of ['svelte2tsx', 'sourcemaps']) {
        for (const sample of each_sample(path.join(__dirname, '..', dir))) {
            if (sample.name.endsWith('.v5') && !isSvelte5Plus) continue;
            if (sample.has('expected.error.json')) continue;
            const svelteFile = sample.find_file('*.svelte');
            const config = {
                ...get_svelte2tsx_config(
                    { filename: svelteFile, emitOnTemplateError: sample.emitOnTemplateError },
                    sample.name
                ),
                ...JSON.parse(sample.get('config.json') || '{}'),
                mode: 'dts' as const,
                noSvelteComponentTyped: isSvelte5Plus
            };

            it(`${dir}/${sample.name}${sample.emitOnTemplateError ? ' (loose)' : ''}`, () => {
                const input = sample.get(svelteFile);
                const result = svelte2tsx(input, { ...config, generateSpanMapping: true }) as any;
                assertValidSpanMap(input, result);
                assertDirectivesCoverIgnoreRegions(
                    result.code,
                    result.diagnosticDirectives?.directives,
                    true
                );
                assertGeneratedDeclarationsUnmapped(result.code, result.spanMappings);
            });
        }
    }

    it('returns only code and the resolved script kind without generateSpanMapping', () => {
        const input = '<script lang="ts">export let a: string;</script>{a}';
        const plain = svelte2tsx(input, { filename: 'Input.svelte', isTsFile: true, mode: 'dts' });
        assert.deepStrictEqual(Object.keys(plain), ['code', 'isTsFile']);
        assert.strictEqual(plain.isTsFile, true);
        const mapped = svelte2tsx(input, {
            filename: 'Input.svelte',
            isTsFile: true,
            mode: 'dts',
            generateSpanMapping: true
        });
        assert.strictEqual(mapped.code, plain.code);
        assert.deepStrictEqual(Object.keys(mapped).sort(), [
            'code',
            'diagnosticDirectives',
            'isTsFile',
            'spanMapIssues',
            'spanMappings'
        ]);
        if (isSvelte5Plus) {
            const isolated = svelte2tsx(input, {
                filename: 'Input.svelte',
                isTsFile: true,
                mode: 'dts',
                generateSpanMapping: true,
                isolatedDeclarations: true
            });
            assert.ok(
                isolated.code.includes(
                    'const Input: $$__sveltets_2_IsomorphicComponent<{ a: string }, { [evt: string]: CustomEvent<any> }, {}, {}, string> ='
                ),
                isolated.code
            );
        }
    });

    itSvelte5('maps the typed $props() member to its type annotation (the TS7 report)', () => {
        // with the tab
        const t = transform(
            '<script lang="ts">\n\tlet { foo }: { foo: string } = $props();\n</script>\n\n{foo}\n'
        );
        const foo = t.exact('type $$ComponentProps =  { ‸foo: string }', '{ ‸foo: string }');
        assert.deepStrictEqual(lineAndColumn(t.input, foo), { line: 2, column: 16 });
        t.exact('type $$ComponentProps =  { foo: ‸string }', '{ foo: ‸string }');
        t.exact('type $$ComponentProps =  ‸{ foo: string }', ': ‸{ foo: string }');
        // the alias and the props object are generated
        t.unmapped('type $$ComponentProps =  ');
        t.unmapped('props: {} as any as $$ComponentProps');
    });

    it('maps the public props of `export let` to their declarations', () => {
        const t = transform(`<script lang="ts">
    import type { Item } from './types';
    /** The item */
    export let item: Item;
    export let mode: 'a' | 'b' = 'a';
    export let count = 0;
    let local = 1;
    export { local as renamed };
</script>

{item}{mode}{count}{local}`);
        // the props type: names, types and the doc are copies
        const propsType = 'as {\n/** The item */item: Item, ';
        t.exact(`as {\n‸/** The item */item: Item, `, '‸/** The item */');
        t.exact(`${propsType}‸mode?: 'a' | 'b'`, 'export let ‸mode:');
        t.exact(`${propsType}mode?: ‸'a' | 'b'`, "export let mode: ‸'a' | 'b'");
        t.exact(`as {\n/** The item */item: ‸Item, `, 'export let item: ‸Item;');
        t.exact('‸count?: typeof count', 'export let ‸count');
        t.exact('‸renamed?: typeof local', 'local as ‸renamed');
        // the name right after the doc: TS doesn't map its first position (it touches the doc's
        // segment), its other positions are exact
        t.exact(`as {\n/** The item */i‸tem: Item, `, 'export let i‸tem: Item;');
        // the props object's keys, too
        t.exact('props: {‸item: item , mode: mode', 'export let ‸item: Item;');
        t.exact('‸renamed: local', 'local as ‸renamed');
        // inferred types and the referenced locals are not
        t.unmapped('typeof count');
        t.unmapped('typeof local');
        t.unmapped(': local');
        // the copies differ: a constant offset or everything at 0 doesn't pass
        assert.strictEqual(
            new Set([
                t.original(`${propsType}‸mode?:`),
                t.original(offsetsOf(t.code, '‸count?:')[0]),
                t.original(offsetsOf(t.code, '‸renamed?:')[0]),
                t.original(offsetsOf(t.code, 'item: ‸Item, ')[0])
            ]).size,
            4
        );
    });

    it('maps the scripts at their place after rearranging them (module script after instance script)', () => {
        const t = transform(`<script lang="ts">
    export let value: Shape;
</script>

<p>{value.name}</p>

<script lang="ts" context="module">
    export interface Shape {
        name: string;
    }
    export const DEFAULT: Shape = { name: 'x' };
</script>
`);
        assert.ok(t.code.indexOf('interface Shape') < t.code.indexOf('let value: Shape'));
        t.exact('export interface ‸Shape', 'export interface ‸Shape');
        t.exact('‸name: string;', '‸name: string;');
        t.exact('export const ‸DEFAULT', 'export const ‸DEFAULT');
        t.exact('DEFAULT: ‸Shape', 'DEFAULT: ‸Shape');
        t.exact('let value: ‸Shape', 'let value: ‸Shape');
        // the props type's copy maps to the annotation of the prop, not to another `Shape`
        t.exact('{value: ‸Shape}', 'let value: ‸Shape');
        assert.notStrictEqual(t.original('{value: ‸Shape}'), t.original('export interface ‸Shape'));
    });

    itSvelte5('maps hoisted and non-hoisted props types', () => {
        const hoisted = transform(`<script lang="ts">
    import type { Snippet } from 'svelte';
    interface Props {
        title: string;
        children?: Snippet;
    }
    let { title, children }: Props = $props();
</script>

{title}{@render children?.()}`);
        // moved out of the render function
        assert.ok(hoisted.code.indexOf('interface Props') < hoisted.code.indexOf('$$render'));
        hoisted.exact('interface ‸Props', 'interface ‸Props');
        hoisted.exact('‸title: string;', '‸title: string;');
        hoisted.exact('children?: ‸Snippet;', 'children?: ‸Snippet;');
        hoisted.exact('props: {} as any as ‸Props', '}: ‸Props = $props()');

        // `Local` uses an instance variable: both stay in the render function, and become types
        const inRender = transform(`<script lang="ts">
    interface Props {
        title: string;
    }
    const local = 1;
    interface Local {
        value: typeof local;
    }
    let { title, value }: Props & Local = $props();
</script>

{title}{value}`);
        inRender.exact('type ‸Props ={', 'interface ‸Props');
        inRender.exact('‸title: string;', '‸title: string;');
        inRender.exact('type ‸Local ={', 'interface ‸Local');
        inRender.exact('‸value: typeof local;', '‸value: typeof local;');
        inRender.exact('value: ‸typeof local;', 'value: ‸typeof local;');
        inRender.exact('type $$ComponentProps =  ‸Props & Local', '}: ‸Props & Local');
        // `interface` → `type` is an edit (an atom, which declaration maps don't use), `=` is generated
        assert.strictEqual(inRender.original('‸type Props ={'), undefined);
        inRender.unmappedAt('type Props ‸={', 1);
    });

    it('maps JSDoc props in JS, without changing the code', () => {
        const legacy = transform(
            `<script>
    /** @type {string} */
    export let name;
    /** @type {number | undefined} */
    export let age = undefined;
    export function greet() { return 'hi ' + name; }
</script>

<p>{name}{age}</p>`,
            { isTsFile: false }
        );
        // the copied JSDoc types are the types of the props
        legacy.exact('props: {\n/** @type {‸string} */name: name', '/** @type {‸string} */');
        legacy.exact(
            '\n/** @type {‸number | undefined} */age: age',
            '/** @type {‸number | undefined} */'
        );
        legacy.exact('{string} */n‸ame: name', 'export let n‸ame;');
        if (isSvelte5Plus) {
            legacy.exact('/** @type {{‸greet: typeof greet}} */', 'function ‸greet()');
        } else {
            legacy.exact('get ‸greet()', 'function ‸greet()');
        }
        assert.strictEqual(legacy.code, legacy.plain.code);

        if (!isSvelte5Plus) return;
        const runes = transform(
            `<script>
    /** @type {{ label: string, size?: number }} */
    let { label, size = 1 } = $props();
</script>

<p>{label}{size}</p>`,
            { isTsFile: false }
        );
        runes.exact('/** @typedef {{ ‸label: string', '/** @type {{ ‸label: string');
        runes.exact('size?: ‸number }}', 'size?: ‸number }}');
        // the alias is generated; the edit of `*/` is an atom, which declaration maps don't use
        runes.unmapped('$$ComponentProps */');
        assert.strictEqual(runes.original('size?: number }} ‸ $$ComponentProps'), undefined);
        assert.strictEqual(runes.code, runes.plain.code);
    });

    itSvelte5('maps the prop names of an untyped $props()', () => {
        const t = transform(`<script lang="ts">
    let { a = 'x', b, c: renamed } = $props();
</script>

{a}{b}{renamed}`);
        t.exact('{ ‸a?: string', 'let { ‸a = ');
        t.exact(', ‸b: any', ', ‸b, c');
        t.exact(', ‸c: any', ', ‸c: renamed');
        // the guessed types are not mapped
        t.unmapped('?: string');
        t.unmapped(': any }');
    });

    it('maps every copy of the generics to the generics attribute', () => {
        const t =
            transform(`<script lang="ts" generics="T extends { id: string }, K extends keyof T = keyof T">
    export let items: T[];
    export let key: K;
</script>

{#each items as item}{item[key]}{/each}`);
        const copies = offsetsOf(t.code, '‸T extends { id: string }');
        // the render function (in place), and the copies in the generated signatures
        assert.ok(copies.length >= (isSvelte5Plus ? 5 : 3), `${copies.length} copies`);
        const T = offsetOf(t.input, 'generics="‸T extends');
        const id = offsetOf(t.input, '{ ‸id: string }');
        const keyofDefault = offsetOf(t.input, '= ‸keyof T"');
        for (const copy of copies) {
            assert.strictEqual(exactOriginalPosition(t.mappings, copy), T, t.show(copy));
            assert.strictEqual(exactOriginalPosition(t.mappings, copy + 'T extends { '.length), id);
        }
        const defaults = offsetsOf(t.code, '= ‸keyof T>');
        assert.strictEqual(defaults.length, copies.length);
        for (const copy of defaults) {
            assert.strictEqual(exactOriginalPosition(t.mappings, copy), keyofDefault, t.show(copy));
        }
        // `$$render<T,K>` and co. are references, not copies of the definitions
        t.unmapped('$$render<T,K>', 0);
    });

    it('maps the copies of $$Generic definitions', () => {
        const t = transform(`<script lang="ts">
    type T = $$Generic<string>;
    export let value: T;
</script>

{value}`);
        const copies = offsetsOf(t.code, '‸T extends string');
        assert.ok(copies.length >= 2, `${copies.length} copies`);
        for (const copy of copies) {
            t.exact(copy, 'type ‸T = ');
            t.exact(copy + 'T extends '.length, '$$Generic<‸string>');
        }
    });

    it('maps exported methods to their declarations', () => {
        if (isSvelte5Plus) {
            const runes = transform(`<script lang="ts">
    let { a }: { a: string } = $props();
    export function reset(to: number): number { return to; }
</script>

{a}`);
            runes.exact('{ ‸reset: typeof reset }', 'function ‸reset(');
            runes.exact('function ‸reset(', 'function ‸reset(');
            runes.exact('reset(‸to: number)', 'reset(‸to: number)');
            runes.exact('reset(to: number): ‸number', 'reset(to: number): ‸number');
        }

        const legacy = transform(`<script lang="ts">
    export let value: string;
    export function focus(options?: { preventScroll: boolean }): void {}
</script>

{value}`);
        legacy.exact('function ‸focus(', 'function ‸focus(');
        for (const copy of offsetsOf(legacy.code, '‸preventScroll: boolean')) {
            legacy.exact(copy, '‸preventScroll: boolean');
        }
        for (const copy of offsetsOf(legacy.code, '‸focus?: typeof focus')) {
            legacy.exact(copy, 'function ‸focus(');
        }
        if (isSvelte5Plus) {
            legacy.exact('exports: {} as any as { ‸focus: typeof focus }', 'function ‸focus(');
        } else {
            // the class getter of the Svelte 4 declaration
            legacy.exact('get ‸focus()', 'function ‸focus(');
        }
    });

    it('maps event dispatcher types, but no template-derived slot or event types', () => {
        const t = transform(`<script lang="ts">
    import { createEventDispatcher } from 'svelte';
    export let mode: 'a' | 'b';
    const dispatch = createEventDispatcher<{ select: { id: number } }>();
</script>

<button on:click>{mode}</button>
<slot name="footer" {mode} />`);
        t.exact(
            '__sveltets_2_toEventTypings<‸{ select: { id: number } }>',
            'createEventDispatcher<‸{'
        );
        t.exact('__sveltets_2_toEventTypings<{ select: { ‸id: number } }>', '{ ‸id: number }');
        // inferred from the template: no precision to fabricate
        t.unmapped("slots: {'footer': {mode:mode}}");
        t.unmapped("'click':__sveltets_2_mapElementEvent('click')");
    });

    it('keeps the generated helpers unmapped, in TS and in JS', () => {
        for (const isTsFile of [true, false]) {
            const t = transform(
                `<script${isTsFile ? ' lang="ts"' : ''}>
    export let a = 1;
</script>

{a}<slot />`,
                { isTsFile, filename: 'Helpers.svelte' }
            );
            assertGeneratedDeclarationsUnmapped(t.code, t.mappings);
            t.unmapped('import { SvelteComponent');
            if (isSvelte5Plus) {
                t.unmapped('export default Helpers;');
                t.unmapped('interface $$__sveltets_2_IsomorphicComponent');
                t.unmapped('type $$__sveltets_2_PropsWithChildren');
                t.unmapped('declare function $$__sveltets_2_isomorphic_component_slots');
                t.unmapped('type Helpers = InstanceType<typeof Helpers>;');
                // the default export is anchored at the start of the file, like in mode 'ts'
                const anchorStart = offsetOf(t.code, '‸const Helpers');
                const [anchor] = segmentsIn(
                    t.mappings,
                    anchorStart,
                    anchorStart + 'const Helpers'.length
                );
                assert.deepStrictEqual(anchor?.slice(2), [0, 0, ATOM, DEFINITION]);
            }
        }
    });

    it('maps UTF-16 positions in CRLF files with characters outside the BMP', () => {
        const t = transform(
            [
                '<script lang="ts" context="module">',
                '\t// 👍🏽 before',
                "\texport type Mood = '😀' | '🙃';",
                '</script>',
                '',
                '<script lang="ts">',
                '\t/** 🎉 doc */',
                "\texport let mood: Mood = '😀';",
                "\texport let label: '🍕' | 'x';",
                '</script>',
                '',
                '<p>{mood}{label}</p>',
                ''
            ].join('\r\n')
        );
        t.exact('export type ‸Mood', 'export type ‸Mood');
        t.exact("'😀' | ‸'🙃'", "'😀' | ‸'🙃'");
        t.exact('{‸mood: mood', 'export let ‸mood');
        for (const copy of offsetsOf(t.code, 'm‸ood?: Mood')) {
            t.exact(copy, 'export let m‸ood');
        }
        for (const copy of offsetsOf(t.code, 'mood?: ‸Mood')) {
            t.exact(copy, 'export let mood: ‸Mood');
        }
        for (const copy of offsetsOf(t.code, "label: ‸'🍕' | 'x'")) {
            t.exact(copy, "export let label: ‸'🍕'");
        }
        for (const copy of offsetsOf(t.code, "label: '🍕' | ‸'x'")) {
            t.exact(copy, "export let label: '🍕' | ‸'x'");
        }
        for (const copy of offsetsOf(t.code, '‸/** 🎉 doc */mood')) {
            t.exact(copy, '‸/** 🎉 doc */');
        }
        assert.deepStrictEqual(
            lineAndColumn(t.input, t.original(offsetsOf(t.code, "label: ‸'🍕' | 'x'")[0])),
            {
                line: 9,
                column: 19
            }
        );
        assert.deepStrictEqual(
            lineAndColumn(t.input, t.original(offsetsOf(t.code, "label: '🍕' | ‸'x'")[0])),
            {
                line: 9,
                column: 26
            }
        );
    });

    it('removes no code with a store in a module script only (no TSX scaffolding)', () => {
        const t = transform(
            `<script context="module">
    import { store } from './store';
    export const x = 1;
</script>

{$store}`,
            { isTsFile: false }
        );
        assert.ok(!/<\/?>/.test(t.code), t.code);
        assert.ok(t.code.includes('let $store = __sveltets_2_store_get(store);'), t.code);
        t.exact('export const ‸x = 1', 'export const ‸x = 1');
    });

    it("doesn't map copies in mode 'ts'", () => {
        const input = `<script lang="ts">
    export let item: string;
    export function focus(): void {}
</script>

{item}`;
        const result = svelte2tsx(input, {
            filename: 'Input.svelte',
            isTsFile: true,
            mode: 'ts',
            generateSpanMapping: true
        });
        const copies = result.spanMappings.filter(
            ([, , , , kind, features]) => kind === VERBATIM && features === 0
        );
        assert.deepStrictEqual(copies, []);
    });
});

function transform(input: string, options: { isTsFile?: boolean; filename?: string } = {}) {
    const config = {
        filename: options.filename ?? 'Input.svelte',
        isTsFile: options.isTsFile ?? true,
        mode: 'dts' as const,
        emitJsDoc: true,
        noSvelteComponentTyped: isSvelte5Plus
    };
    const plain = svelte2tsx(input, config);
    const result = svelte2tsx(input, { ...config, generateSpanMapping: true }) as any;
    assertValidSpanMap(input, result);
    assertDirectivesCoverIgnoreRegions(result.code, result.diagnosticDirectives?.directives, true);
    const code: string = result.code;
    const mappings: SpanMapping[] = result.spanMappings;
    const virtual = (at: string | number) => (typeof at === 'number' ? at : offsetOf(code, at));
    const show = (at: number) =>
        JSON.stringify(code.slice(Math.max(0, at - 30), at) + '⟨⟩' + code.slice(at, at + 30));
    return {
        input,
        plain,
        code,
        mappings,
        show,
        /** The original position the declaration map gives the virtual position */
        original(at: string | number) {
            return exactOriginalPosition(mappings, virtual(at));
        },
        /** The virtual position (`‸` in a pattern of the code) maps exactly to the original one */
        exact(at: string | number, original: string) {
            const position = virtual(at);
            assert.strictEqual(
                exactOriginalPosition(mappings, position),
                offsetOf(input, original),
                `${show(position)} should map to ${JSON.stringify(original)}`
            );
            return offsetOf(input, original);
        },
        /** No segment covers the text */
        unmapped(text: string, occurrence?: number) {
            const start = offsetOf(code, '‸' + text, occurrence);
            assert.deepStrictEqual(
                segmentsIn(mappings, start, start + text.length),
                [],
                `${JSON.stringify(text)} should be unmapped`
            );
        },
        /** No segment covers the `length` characters at the `‸` in the pattern */
        unmappedAt(pattern: string, length: number) {
            const start = offsetOf(code, pattern);
            assert.deepStrictEqual(
                segmentsIn(mappings, start, start + length),
                [],
                `${show(start)} should be unmapped`
            );
        }
    };
}

/**
 * The declaration-mode invariants for generated code:
 * - nothing maps the import svelte2tsx prepends, nor the inlined shims (Svelte 5)
 * - after the render function (the component's declaration), only copies of authored text map
 *   (`Verbatim`), and the default export's anchor at the start of the file
 */
function assertGeneratedDeclarationsUnmapped(code: string, mappings: SpanMapping[]) {
    const header = /^import \{ SvelteComponent(?:Typed)? \} from "svelte"\n\n/.exec(code);
    assert.ok(header, 'the prepended import');
    assert.deepStrictEqual(segmentsIn(mappings, 0, header[0].length), [], 'prepended import');

    const shimStart = code.indexOf('\ninterface $$__sveltets_2_IsomorphicComponent');
    if (shimStart !== -1) {
        const declaration = code.indexOf(
            'declare function $$__sveltets_2_isomorphic_component',
            shimStart
        );
        const shimEnd = code.indexOf('>;\n', declaration) + 3;
        assert.ok(declaration !== -1 && shimEnd > declaration, 'the inlined shims');
        assert.deepStrictEqual(segmentsIn(mappings, shimStart, shimEnd), [], 'inlined shims');
    }

    const returnStart = code.lastIndexOf('\nreturn { props: ');
    const renderEnd = code.indexOf(' }}\n', returnStart);
    assert.ok(returnStart !== -1 && renderEnd !== -1, 'the end of the render function');
    for (const segment of segmentsIn(mappings, renderEnd + 3, code.length)) {
        const [start, length, originalStart, originalLength, kind, features] = segment;
        const isAnchor =
            kind === ATOM && originalStart === 0 && originalLength === 0 && features === DEFINITION;
        assert.ok(
            kind === VERBATIM || isAnchor,
            `generated code after the render function is mapped: ${JSON.stringify(
                code.slice(start, start + length)
            )} ${JSON.stringify(segment)}`
        );
    }
}
