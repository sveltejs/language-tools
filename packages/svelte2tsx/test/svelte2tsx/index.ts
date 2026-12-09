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

    it('avoids imported names when naming a declaration-mode component', function () {
        if (Number(VERSION.split('.')[0]) < 5) this.skip();

        const input = `
<script module lang="ts">
    import type { Label as Axis_1 } from './types';
</script>
<script lang="ts">
    import { type Axis } from './types';
    let { axis, label }: { axis: Axis; label: Axis_1 } = $props();
</script>
{axis}{label}
`;

        const { code } = svelte2tsx(input, { filename: 'Axis.svelte', mode: 'dts' });
        assert.match(code, /const Axis_2\b/);
        assert.match(code, /type Axis_2 = ReturnType<typeof Axis_2>/);
        assert.match(code, /export default Axis_2;/);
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
