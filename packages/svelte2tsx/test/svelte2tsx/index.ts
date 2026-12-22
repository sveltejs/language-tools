import assert from 'assert';
import { VERSION } from 'svelte/compiler';
import { facadeMembers } from '../../src/facade';
import { createTsgoFacade, type Ts7Api } from '../../src/tsgo-facade';
import './infer';
import './tsgo-batch';
import { svelte2tsx } from '../build';
import { get_svelte2tsx_config, test_samples } from '../helpers';

const isSvelte5Plus = Number(VERSION.split('.')[0]) >= 5;

describe('svelte2tsx', () => {
    test_samples(
        __dirname,
        (input, config) => {
            return svelte2tsx(input, get_svelte2tsx_config(config, config.sampleName));
        },
        'ts'
    );

    if (isSvelte5Plus) {
        it('keeps named let exports when runes look like stores', () => {
            for (const [name, initializer] of [
                ['state', '$state(0)'],
                ['state', '$state.raw(0)'],
                ['state', '($state(0) as number)'],
                ['state', '<number>$state(0)'],
                ['state', '($state).raw(0)'],
                ['derived', '$state(0); let derivedValue = $derived(derived + 1)'],
                ['derived', '$derived(1)'],
                ['id', '$props.id()'],
                ['host', '$host()'],
                ['count', '1; $inspect(count)']
            ]) {
                const { code } = svelte2tsx(
                    `<script lang="ts">let ${name} = ${initializer}; export { ${name} };</script>`,
                    { isTsFile: true }
                );
                assert.ok(code.includes(`exports: {} as any as { ${name}: typeof ${name} }`), code);
                assert.ok(!code.includes('__sveltets_2_store_get'), code);
            }
        });

        it('keeps named exports when the only rune is in the module script', () => {
            for (const module of [
                'let value = $state(0);',
                'class Counter { count = $state(0); } const value = new Counter();',
                'function create() { let state = $state(0); return () => state; } const value = create();'
            ]) {
                const { code } = svelte2tsx(
                    `<script module>${module}</script>
                     <script>let counter = value; export { counter };</script>`
                );
                assert.ok(code.includes('counter: typeof counter'), code);
            }
        });

        it('distinguishes module stores from runes when typing named exports', () => {
            const module = `<script module>
                import { writable } from 'svelte/store';
                const props = writable({ id: () => 1 });
                function run($state) { return $state(); }
                for (const state of [1, 2]) {}
            </script>`;
            const legacy = svelte2tsx(
                `${module}<script>let id = $props.id(); export { id };</script>`
            );
            assert.ok(legacy.code.includes('exports: {}'), legacy.code);
            assert.ok(legacy.code.includes('__sveltets_2_store_get(props)'), legacy.code);
            const conflict = svelte2tsx(
                `<script module>class Counter { count = $state(0); }</script>
                 <script>import { writable } from 'svelte/store';
                 const state = writable(1); let value = $state; export { value };</script>`
            );
            assert.ok(conflict.code.includes('exports: {}'), conflict.code);
            assert.ok(conflict.code.includes('__sveltets_2_store_get(state)'), conflict.code);
            const factory = svelte2tsx(
                `<script module>import { writable } from 'svelte/store';
                 const derived = writable(() => writable(() => 1));</script>
                 <script>const state = $derived(); let value = 1; export { value };</script>{$state()}`
            );
            assert.ok(factory.code.includes('exports: {}'), factory.code);
            assert.ok(factory.code.includes('__sveltets_2_store_get(derived)'), factory.code);
            assert.ok(factory.code.includes('__sveltets_2_store_get(state)'), factory.code);
            const nested = svelte2tsx(
                `${module}<script>let value = $state(0); export { value };</script>`
            );
            assert.ok(nested.code.includes('value: typeof value'), nested.code);
            assert.ok(!nested.code.includes('__sveltets_2_store_get'), nested.code);
            const runes = svelte2tsx(
                `${module}<script>let props = $props.id(); export { props };</script>`
            );
            assert.ok(runes.code.includes('props: typeof props'), runes.code);
            assert.ok(!runes.code.includes('__sveltets_2_store_get'), runes.code);
        });
    }

    it('ignores component documentation that would close the generated JSDoc', () => {
        const convert = (comments: string) =>
            svelte2tsx(`${comments}<p>Example</p>`, { isTsFile: true }).code;
        const valid = '<!-- @component Use /* to start a comment -->';
        const documented = convert(valid);
        assert.ok(documented.includes('/** Use /* to start a comment */'));

        for (const invalid of [
            '<!-- @component /* one */ and /* two */ -->',
            '<!-- /**\n * @component Example\n */ -->',
            '<!-- *@component/ -->'
        ]) {
            assert.strictEqual(convert(invalid), convert(''));
            assert.strictEqual(convert(valid + invalid), documented);
        }
    });

    it('keeps the order of shimPaths and leaves the array as it is', () => {
        const shimPaths = ['/shims/a.d.ts', '/shims/b.d.ts', '/shims/c.d.ts'];
        const references = () =>
            svelte2tsx('<script lang="ts">let a = 1;</script>', { shimPaths })
                .code.split('\n')
                .filter((line) => line.startsWith('///<reference path='));
        const expected = shimPaths.map((shimPath) => `///<reference path="${shimPath}" />`);

        assert.deepStrictEqual(references(), expected);
        // the same array again (the content mapper passes its cached array to every transform)
        assert.deepStrictEqual(references(), expected);
        assert.deepStrictEqual(shimPaths, ['/shims/a.d.ts', '/shims/b.d.ts', '/shims/c.d.ts']);
    });

    it('names the generics in the JSDoc @template tags (commas in constraints, const)', () => {
        const { code } = svelte2tsx(
            `<script generics="T extends Record<string, number>, const K extends string">
    /** @type {T} */
    export let a;
    /** @type {K} */
    export let k;
</script>
{a}{k}`,
            { filename: 'Input.svelte', emitJsDoc: true }
        );
        const tags = [...code.matchAll(/@template ([^*\n]*)/g)].map((match) => match[1].trim());
        assert.ok(tags.length >= 2, code);
        for (const tag of tags) {
            assert.ok(['T, K', 'T', 'K'].includes(tag), `@template ${tag}`);
        }
    });

    describe('default export component suffix', () => {
        function assertDefaultExport(code: string, name: string, message = code) {
            const pattern = new RegExp(`export default (?:class )?${name}[;<\\s]`);
            assert.match(code, pattern, message);
        }

        it('preserves legacy suffix behavior when generateSpanMapping is not enabled', () => {
            const tsMode = svelte2tsx(`<script lang="ts">let x = 1;</script>{x}`, {
                filename: 'MyInput.svelte',
                isTsFile: true
            });
            assertDefaultExport(tsMode.code, 'MyInput__SvelteComponent_');

            const dtsMode = svelte2tsx(
                `<script lang="ts">import type Input from './types'; export let a: Input;</script>{a}`,
                {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    mode: 'dts'
                }
            );
            assertDefaultExport(dtsMode.code, 'Input');
            assert.ok(!dtsMode.code.includes('__SvelteComponent_'), dtsMode.code);
        });

        it('omits __SvelteComponent_ when no identifier matches the filename', () => {
            const { code } = svelte2tsx(
                `<script lang="ts">
    import Other from './Other.svelte';
    let input = 1;
    let el: HTMLInputElement;
</script>
<Other />
{input}{el}`,
                { filename: 'my-input.svelte', isTsFile: true, generateSpanMapping: true }
            );
            assertDefaultExport(code, 'MyInput');
            assert.ok(!code.includes('__SvelteComponent_'), code);
        });

        it('keeps __SvelteComponent_ when instance script has a matching identifier', () => {
            const cases = [
                `<script lang="ts">import Input from './Input';</script>`,
                `<script lang="ts">const Input = 1;</script>`,
                `<script lang="ts">type Input = string;</script>`,
                `<script>/** @type {Input} */ let x;</script>`,
                `<script lang="ts" generics="Input">export let x: Input;</script>`,
                `<script lang="ts" generics="T extends Input">export let x: T;</script>`
            ];
            for (const source of cases) {
                const { code } = svelte2tsx(source, {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(code, 'Input__SvelteComponent_', `${source}\n${code}`);
            }
        });

        it('keeps __SvelteComponent_ when module script has a matching identifier', () => {
            const moduleAttr = isSvelte5Plus ? 'module' : 'context="module"';
            const cases = [
                `<script ${moduleAttr} lang="ts">import Input from './Input';</script>`,
                `<script ${moduleAttr} lang="ts">export const Input = 1;</script>`,
                `<script ${moduleAttr}>/** @typedef {{ a: number }} Input */</script>`
            ];
            for (const source of cases) {
                const { code } = svelte2tsx(source, {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(code, 'Input__SvelteComponent_', `${source}\n${code}`);
            }
        });

        it('keeps __SvelteComponent_ when template has a matching identifier', () => {
            const cases = [
                `{Input}`,
                `<Input />`,
                `<Input.Sub />`,
                `<div use:Input></div>`,
                `<div transition:Input></div>`,
                `<div animate:Input></div>`,
                `<Child let:Input></Child>`,
                `{#each items as Input}{Input}{/each}`,
                `<div style:Input></div>`,
                `<button onclick={(event) => (/** @type {Input} */ (event)).value}></button>`,
                ...(isSvelte5Plus
                    ? [
                          `{#snippet Input()}{/snippet}`,
                          `<script lang="ts"></script>{#snippet content<T extends Input>(value: T)}{value}{/snippet}`
                      ]
                    : [])
            ];
            for (const source of cases) {
                const { code } = svelte2tsx(source, {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(code, 'Input__SvelteComponent_', `${source}\n${code}`);
            }
        });

        it('keeps __SvelteComponent_ when generated template helpers reference filename globals', () => {
            const styleNumber = svelte2tsx(`<div style:opacity={0.5}></div>`, {
                filename: 'Number.svelte',
                isTsFile: true,
                generateSpanMapping: true
            });
            assertDefaultExport(styleNumber.code, 'Number__SvelteComponent_');

            const styleString = svelte2tsx(`<div style:color={'red'}></div>`, {
                filename: 'String.svelte',
                isTsFile: true,
                generateSpanMapping: true
            });
            assertDefaultExport(styleString.code, 'String__SvelteComponent_');

            const plainNumber = svelte2tsx(`<div>123</div>`, {
                filename: 'Number.svelte',
                isTsFile: true,
                generateSpanMapping: true
            });
            assertDefaultExport(plainNumber.code, 'Number');

            if (isSvelte5Plus) {
                const attachSymbol = svelte2tsx(`<div {@attach () => {}}></div>`, {
                    filename: 'Symbol.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(attachSymbol.code, 'Symbol__SvelteComponent_');
            }

            const plainSymbol = svelte2tsx(`<span>*</span>`, {
                filename: 'Symbol.svelte',
                isTsFile: true,
                generateSpanMapping: true
            });
            assertDefaultExport(plainSymbol.code, 'Symbol');
        });

        it('ignores strings, non-JSDoc comments, and regexes while handling template interpolations', () => {
            const ignored = svelte2tsx(
                `<script lang="ts">
    // Input comment
    /* Input block comment */
    const a = "Input";
    const b = 'Input';
    const c = \`Input\`;
    const re = /\`/;
    const x = 1;
</script>
<div aria-label="Input" title="Input">Input</div>
{a}{b}{c}{re}{x}`,
                { filename: 'Input.svelte', isTsFile: true, generateSpanMapping: true }
            );
            assertDefaultExport(ignored.code, 'Input');
            assert.ok(!ignored.code.includes('__SvelteComponent_'), ignored.code);

            const afterTemplateAndRegex = [
                `<script lang="ts">const s = \`a \${1} b\`; const Input = 1;</script>{s}{Input}`,
                `<script lang="ts">const s = \`a \${Input} b\`;</script>{s}`,
                `<script lang="ts">const re = /\`/; const Input = 1;</script>{re}{Input}`,
                `<script lang="ts">const re = /'/; const Input = 1;</script>{re}{Input}`
            ];
            for (const source of afterTemplateAndRegex) {
                const { code } = svelte2tsx(source, {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(code, 'Input__SvelteComponent_', `${source}\n${code}`);
            }
        });

        it('ignores aliased named imports and property accesses while catching real bindings', () => {
            const ignoredCases = [
                `<script lang="ts">import { Input as I } from './other';</script><I />`,
                `<script lang="ts">import type { Input as I } from './other'; let x: I;</script>{x}`,
                `<script lang="ts">import { type Input as I } from './other'; let x: I;</script>{x}`,
                `<script lang="ts">import Def, { Input as I } from './other';</script><Def /><I />`,
                `<script lang="ts">import { Input /* comment */ as I } from './other';</script><I />`,
                `<script lang="ts">let x = obj.Input; let y = obj?.Input; let z: Ns.Input;</script>{x}{y}{z}`
            ];
            for (const source of ignoredCases) {
                const { code } = svelte2tsx(source, {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(code, 'Input', `${source}\n${code}`);
                assert.ok(!code.includes('__SvelteComponent_'), `${source}\n${code}`);
            }

            const conflictingCases = [
                `<script lang="ts">import { Input } from './other';</script><Input />`,
                `<script lang="ts">import { Other as Input } from './other';</script><Input />`,
                `<script lang="ts">import { Input as Input } from './other';</script><Input />`,
                `<script lang="ts">import Input, { Input as I } from './other';</script><Input /><I />`,
                `<script lang="ts">import * as Input from './other';</script>{Input}`,
                `<script lang="ts">let x = { ...Input };</script>{x}`,
                `<script lang="ts">let x = Input.foo;</script>{x}`
            ];
            for (const source of conflictingCases) {
                const { code } = svelte2tsx(source, {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assertDefaultExport(code, 'Input__SvelteComponent_', `${source}\n${code}`);
            }
        });

        it('keeps __SvelteComponent_ for reserved generated global type names', () => {
            for (const filename of ['Record.svelte', 'ReturnType.svelte', 'InstanceType.svelte']) {
                const { code } = svelte2tsx(`<script lang="ts">let x = 1;</script>{x}`, {
                    filename,
                    isTsFile: true,
                    generateSpanMapping: true
                });
                assert.ok(code.includes('__SvelteComponent_'), `${filename}\n${code}`);
            }
        });

        it('handles conflicts in dts mode without breaking non-conflicting files', () => {
            const clean = svelte2tsx(`<script lang="ts">export let a: number;</script>{a}`, {
                filename: 'Input.svelte',
                isTsFile: true,
                mode: 'dts',
                generateSpanMapping: true
            });
            assertDefaultExport(clean.code, 'Input');

            const conflicted = svelte2tsx(
                `<script lang="ts">import type Input from './types'; export let a: Input;</script>{a}`,
                {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    mode: 'dts',
                    generateSpanMapping: true
                }
            );
            assertDefaultExport(conflicted.code, 'Input__SvelteComponent_');
        });
    });

    describe('tsgo facade batched release', () => {
        const fakeAst: Record<string, unknown> = {
            SyntaxKind: {},
            NodeFlags: {},
            ScriptKind: { JS: 1, JSX: 2, TS: 3, TSX: 4, JSON: 6 },
            ScriptTarget: {},
            isParameterDeclaration: () => false,
            isPropertySignatureDeclaration: () => false,
            isTypeAssertion: () => false
        };
        for (const name of facadeMembers) {
            fakeAst[name] ??= () => false;
        }

        it('closes and drops the API when batch release throws, propagating the error and respawning on next parse', () => {
            const apis: Array<{ closed: number }> = [];
            class FakeApi implements Ts7Api {
                closed = 0;
                constructor() {
                    apis.push(this);
                }
                createSourceFile(fileName: string) {
                    const dispose = Object.assign(() => {}, { gen: () => ({ fileName }) });
                    return { sourceFile: { fileName }, dispose };
                }
                batch() {
                    throw new Error('batch send failed');
                }
                close() {
                    this.closed++;
                }
            }

            const facade = createTsgoFacade({ ast: fakeAst, sync: { API: FakeApi } });
            for (let i = 0; i < 63; i++) {
                facade.createSourceFile(`f${i}.ts`, '', 0);
            }
            assert.strictEqual(apis.length, 1);
            assert.strictEqual(apis[0].closed, 0);

            assert.throws(() => facade.createSourceFile('f63.ts', '', 0), /batch send failed/);
            assert.strictEqual(apis[0].closed, 1);

            const next = facade.createSourceFile('next.ts', '', 0) as any;
            assert.strictEqual(next.fileName, 'next.ts');
            assert.strictEqual(apis.length, 2);
            assert.strictEqual(apis[1].closed, 0);

            assert.throws(() => facade.dispose(), /batch send failed/);
            assert.strictEqual(apis[1].closed, 1);
        });

        it('disposes retained handles immediately when the API has no batch method', () => {
            let disposed = 0;
            class NoBatchApi implements Ts7Api {
                createSourceFile(fileName: string) {
                    return {
                        sourceFile: { fileName },
                        dispose: () => {
                            disposed++;
                        }
                    };
                }
                close() {}
            }

            const facade = createTsgoFacade({ ast: fakeAst, sync: { API: NoBatchApi } });
            facade.createSourceFile('a.ts', '', 0);
            facade.createSourceFile('b.ts', '', 0);
            assert.strictEqual(disposed, 2);
            facade.dispose();
        });
    });
});
