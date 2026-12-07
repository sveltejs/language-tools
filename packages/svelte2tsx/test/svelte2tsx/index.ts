import assert from 'assert';
import { VERSION } from 'svelte/compiler';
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

    it('transforms each blocks with object type annotations', function () {
        const [major, minor] = VERSION.split('.').map(Number);
        // Svelte 5.60 fixed parsing object type annotations in each blocks.
        if (major < 5 || (major === 5 && minor < 60)) {
            this.skip();
        }

        const { code } = svelte2tsx(`
<script lang="ts">
    const rows: { i?: number }[] = [];
</script>
{#each rows as row: { i?: number }}{row.i}{/each}
{#each rows as row: { i?: number }, i}{row.i}{i}{/each}
{#each rows as row: { i?: number }, i (row.i)}{row.i}{i}{/each}
`);

        assert.ok(code.includes('for(let row of __sveltets_2_ensureArray(rows)){row.i;}'), code);
        assert.ok(
            code.includes('for(let row of __sveltets_2_ensureArray(rows)){let i = 1;row.i;i;}'),
            code
        );
        assert.ok(
            code.includes(
                'for(let row of __sveltets_2_ensureArray(rows)){let i = 1;row.i;row.i;i;}'
            ),
            code
        );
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
});
