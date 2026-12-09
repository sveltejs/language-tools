import assert from 'assert';
import './infer';
import { svelte2tsx } from '../build';
import { get_svelte2tsx_config, test_samples } from '../helpers';

describe('svelte2tsx', () => {
    test_samples(
        __dirname,
        (input, config) => {
            return svelte2tsx(input, get_svelte2tsx_config(config, config.sampleName));
        },
        'ts'
    );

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
        it('omits __SvelteComponent_ when no identifier matches the filename', () => {
            const { code } = svelte2tsx(
                `<script lang="ts">
    import Other from './Other.svelte';
    let input = 1;
    let el: HTMLInputElement;
</script>
<Other />
{input}{el}`,
                { filename: 'my-input.svelte', isTsFile: true }
            );
            assert.ok(code.includes('export default MyInput;'), code);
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
                const { code } = svelte2tsx(source, { filename: 'Input.svelte', isTsFile: true });
                assert.ok(
                    code.includes('export default Input__SvelteComponent_;'),
                    `${source}\n${code}`
                );
            }
        });

        it('keeps __SvelteComponent_ when module script has a matching identifier', () => {
            const cases = [
                `<script module lang="ts">import Input from './Input';</script>`,
                `<script module lang="ts">export const Input = 1;</script>`,
                `<script module>/** @typedef {{ a: number }} Input */</script>`
            ];
            for (const source of cases) {
                const { code } = svelte2tsx(source, { filename: 'Input.svelte', isTsFile: true });
                assert.ok(
                    code.includes('export default Input__SvelteComponent_;'),
                    `${source}\n${code}`
                );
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
                `{#snippet Input()}{/snippet}`,
                `<div style:Input></div>`,
                `<script lang="ts"></script>{#snippet content<T extends Input>(value: T)}{value}{/snippet}`,
                `<button onclick={(event) => (/** @type {Input} */ (event)).value}></button>`
            ];
            for (const source of cases) {
                const { code } = svelte2tsx(source, { filename: 'Input.svelte', isTsFile: true });
                assert.ok(
                    code.includes('export default Input__SvelteComponent_;'),
                    `${source}\n${code}`
                );
            }
        });

        it('keeps __SvelteComponent_ when generated template helpers reference filename globals', () => {
            const styleNumber = svelte2tsx(`<div style:opacity={0.5}></div>`, {
                filename: 'Number.svelte',
                isTsFile: true
            });
            assert.ok(
                styleNumber.code.includes('export default Number__SvelteComponent_;'),
                styleNumber.code
            );

            const styleString = svelte2tsx(`<div style:color={'red'}></div>`, {
                filename: 'String.svelte',
                isTsFile: true
            });
            assert.ok(
                styleString.code.includes('export default String__SvelteComponent_;'),
                styleString.code
            );

            const plainNumber = svelte2tsx(`<div>123</div>`, {
                filename: 'Number.svelte',
                isTsFile: true
            });
            assert.ok(plainNumber.code.includes('export default Number;'), plainNumber.code);

            const attachSymbol = svelte2tsx(`<div {@attach () => {}}></div>`, {
                filename: 'Symbol.svelte',
                isTsFile: true
            });
            assert.ok(
                attachSymbol.code.includes('export default Symbol__SvelteComponent_;'),
                attachSymbol.code
            );

            const plainSymbol = svelte2tsx(`<span>*</span>`, {
                filename: 'Symbol.svelte',
                isTsFile: true
            });
            assert.ok(plainSymbol.code.includes('export default Symbol;'), plainSymbol.code);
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
                { filename: 'Input.svelte', isTsFile: true }
            );
            assert.ok(ignored.code.includes('export default Input;'), ignored.code);
            assert.ok(!ignored.code.includes('__SvelteComponent_'), ignored.code);

            const afterTemplateAndRegex = [
                `<script lang="ts">const s = \`a \${1} b\`; const Input = 1;</script>{s}{Input}`,
                `<script lang="ts">const s = \`a \${Input} b\`;</script>{s}`,
                `<script lang="ts">const re = /\`/; const Input = 1;</script>{re}{Input}`,
                `<script lang="ts">const re = /'/; const Input = 1;</script>{re}{Input}`
            ];
            for (const source of afterTemplateAndRegex) {
                const { code } = svelte2tsx(source, { filename: 'Input.svelte', isTsFile: true });
                assert.ok(
                    code.includes('export default Input__SvelteComponent_;'),
                    `${source}\n${code}`
                );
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
                const { code } = svelte2tsx(source, { filename: 'Input.svelte', isTsFile: true });
                assert.ok(code.includes('export default Input;'), `${source}\n${code}`);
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
                const { code } = svelte2tsx(source, { filename: 'Input.svelte', isTsFile: true });
                assert.ok(
                    code.includes('export default Input__SvelteComponent_;'),
                    `${source}\n${code}`
                );
            }
        });

        it('keeps __SvelteComponent_ for reserved generated global type names', () => {
            for (const filename of ['Record.svelte', 'ReturnType.svelte', 'InstanceType.svelte']) {
                const { code } = svelte2tsx(`<script lang="ts">let x = 1;</script>{x}`, {
                    filename,
                    isTsFile: true
                });
                assert.ok(code.includes('__SvelteComponent_'), `${filename}\n${code}`);
            }
        });

        it('handles conflicts in dts mode without breaking non-conflicting files', () => {
            const clean = svelte2tsx(
                `<script lang="ts">let { a }: { a: number } = $props();</script>{a}`,
                {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    mode: 'dts'
                }
            );
            assert.ok(clean.code.includes('export default Input;'), clean.code);

            const conflicted = svelte2tsx(
                `<script lang="ts">import type Input from './types'; let { a }: { a: Input } = $props();</script>{a}`,
                {
                    filename: 'Input.svelte',
                    isTsFile: true,
                    mode: 'dts'
                }
            );
            assert.ok(
                conflicted.code.includes('export default Input__SvelteComponent_;'),
                conflicted.code
            );
        });
    });
});
