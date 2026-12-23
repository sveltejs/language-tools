// The mapper as TypeScript 7 uses it (the repo's TypeScript 7, svelte2tsx's dev dependency): what
// the manifest in package.json declares only shows here, not when the mapper process is spoken to
// directly
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProject, writeFile } from './utils.mjs';

const mapperDir = fileURLToPath(new URL('..', import.meta.url));
const fromSvelte2tsx = createRequire(
    createRequire(import.meta.url).resolve('svelte2tsx/package.json')
);
const typescript7 = fs.realpathSync(
    path.dirname(fromSvelte2tsx.resolve('@typescript/native/package.json'))
);
const svelte = fs.realpathSync(path.dirname(fromSvelte2tsx.resolve('svelte/package.json')));

/** A TS7-only project with the mapper (this package) registered, `mapper` is the registration */
function createHostProject(mapper) {
    const dir = createProject(
        {},
        {
            'package.json': JSON.stringify({ type: 'module' }),
            'tsconfig.json': JSON.stringify({
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    module: 'esnext',
                    moduleResolution: 'bundler',
                    types: []
                },
                include: ['src/**/*'],
                contentMappers: [mapper]
            }),
            // `fooBar`: the namespace `foreign` keeps the attribute's case in the error message
            'src/App.svelte':
                '<script lang="ts">\n    let ok: number = "not a number";\n</script>\n\n<div fooBar={ok}></div>\n'
        }
    );
    const nodeModules = path.join(dir, 'node_modules');
    fs.mkdirSync(path.join(nodeModules, '@sveltejs'), { recursive: true });
    fs.symlinkSync(typescript7, path.join(nodeModules, 'typescript'));
    fs.symlinkSync(svelte, path.join(nodeModules, 'svelte'));
    fs.symlinkSync(mapperDir, path.join(nodeModules, '@sveltejs', 'ts-content-mapper'));
    return dir;
}

function runTsc(dir) {
    try {
        return {
            ok: true,
            output: execFileSync(
                process.execPath,
                [
                    path.join(typescript7, 'bin', 'tsc'),
                    '-p',
                    dir,
                    '--runExternalCode',
                    '--pretty',
                    'false'
                ],
                {
                    encoding: 'utf-8',
                    env: { ...process.env, SVELTE_CONTENT_MAPPER_TYPESCRIPT: '' }
                }
            )
        };
    } catch (error) {
        return { ok: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
    }
}

describe('with TypeScript 7', () => {
    it("checks Svelte files with a registration without `extensions` (the manifest's default)", () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        const { output } = runTsc(dir);
        assert.match(output, /src\/App\.svelte\(2,9\): error TS2322/);
    });

    it('reports a non-bindable prop without masking type errors or breaking template directives', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'Child.svelte'),
            `<script lang="ts">
    let { foo, bar = $bindable() }: { foo?: number; bar?: number } = $props();
</script>
{foo}{bar}`
        );
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import Child from './Child.svelte';
    let n = $state(0);
    let text = $state('');
</script>
<Child bind:foo={text} bind:bar={n} />
<!-- @ts-expect-error -->
<Child bind:foo={n} />
<!-- @ts-ignore -->
<Child bind:bar={n} />
<!-- @ts-expect-error -->
<Child bind:bar={n} />
<!-- @ts-ignore -->
plain text
<Child bind:bar={n} />
<Child
    // @ts-expect-error
    bind:bar={text} />
<Child
    /* @ts-expect-error */
    bind:foo={n} />
<Child
    // @ts-ignoreTODO
    bind:bar={n} />`
        );

        const { output } = runTsc(dir);
        assert.match(
            output,
            /App\.svelte\(6,8\): error svelte1001: Cannot bind to 'foo'.*\$bindable\(\)/
        );
        assert.match(
            output,
            /App\.svelte\(6,13\): error TS2322: Type 'string' is not assignable to type 'number'/
        );
        assert.match(output, /App\.svelte\(11,1\): error TS2578/);
        assert.equal(output.match(/: error /g)?.length, 3, output);
    });

    it('reports invalid store subscriptions at authored uses and keeps store value inference', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import { writable } from 'svelte/store';
    const ok = writable(42);
    const count = 1;
    const wrong: string = $ok;
    console.log($count, '$count', wrong);
</script>
<!-- $count -->
{$count} {$count}
{#if true}
    {#snippet show(value = $ok)}{value}{/snippet}
    {@render show()}
{/if}
<script module lang="ts">
    export const ok = 1;
    export function f() { const count = 2; return count; }
</script>`
        );
        const { output } = runTsc(dir);
        assert.match(
            output,
            /App\.svelte\(5,11\): error TS2322: Type 'number' is not assignable to type 'string'/
        );
        for (const position of ['6,17', '9,2', '9,11']) {
            assert.ok(
                output.includes(
                    `App.svelte(${position}): error svelte1002: Cannot use 'count' as a store.`
                ),
                output
            );
        }
        assert.equal(output.match(/: error /g)?.length, 4, output);
        assert.doesNotMatch(output, /virtual code|__sveltets_/);
    });

    it('checks only real store uses, even before assignment or under a TS directive', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    let count: number;
    count = 1;
    const obj = { $count() {} };
    function f(value = $count) { return value; }
    // @ts-expect-error
    // Deliberately not a store
    console.log($count, obj, f);
</script>
{#each [42] as $count}{$count}{/each}
{#snippet foo($count: number)}{$count}{/snippet}{@render foo(1)}
<!-- @ts-expect-error -->
{$count}
{#each [42] as item, $count}{$count}{/each}
{#await Promise.resolve(1) then $count}{$count}{/await}
<div>
    <!-- @ts-ignore -->
</div>
{JSON.stringify({[$count]: 1})}`
        );
        const { output } = runTsc(dir);
        assert.match(output, /App\.svelte\(5,24\): error svelte1002/);
        assert.match(output, /App\.svelte\(19,19\): error svelte1002/);
        assert.equal(output.match(/: error /g)?.length, 2, output);
    });

    it('distinguishes store reads from property names and template locals', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'Form.svelte'),
            `<script lang="ts">export let value: number;</script>
<slot form={value}/>`
        );
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import Form from './Form.svelte';
    const id = 1;
    class Example { value = $id; }
    function getId({ $id: n }: { $id: number }) { return n; }
    const docs = [{ $id: id }];
</script>
{docs.map((doc: { $id: number }) => doc.$id)}
{#if $id}
    {@const $id = 0}
    {$id}
{:else}
    {$id}
{/if}
<Form value={$id} let:form={$id}>{$id}</Form>
{#each docs as doc ($id)}{doc.$id}{/each}`
        );
        const { output } = runTsc(dir);
        for (const position of ['4,29', '9,6', '13,6', '15,14', '16,21']) {
            assert.ok(output.includes(`App.svelte(${position}): error svelte1002`), output);
        }
        assert.equal(output.match(/: error /g)?.length, 5, output);
    });

    it('checks the root of a dotted directive or type query, not its members', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'types.ts'),
            `export type $id = string; export namespace $id { export type Value = string; }`
        );
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import { writable } from 'svelte/store';
    const id: import('./types').$id.Value = 'a';
    const doc = { $id: id };
    const value: typeof doc.$id = id;
    const actions = { tooltip(_node: HTMLElement) {} };
    const valid = writable(actions);
    type Tooltip = typeof $actions.tooltip;
</script>
{[value].map((v: typeof doc.$id & import('./types').$id & import('./types').$id.Value) => v)}
<div use:$valid.tooltip></div>
<div use:$actions.tooltip></div>
{$actions}`
        );
        const { output } = runTsc(dir);
        for (const position of ['8,27', '12,10', '13,2']) {
            assert.ok(output.includes(`App.svelte(${position}): error svelte1002`), output);
        }
        assert.equal(output.match(/: error /g)?.length, 3, output);
    });

    it('keeps default-slot constants out of named slots', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(path.join(dir, 'src', 'Pane.svelte'), `<slot name="header"/><slot n={1}/>`);
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import Pane from './Pane.svelte';
    import { writable } from 'svelte/store';
    const item = writable({ title: 'Edit' });
    const form = { title: 'Edit' };
</script>
<Pane>
    {@const $form = form}
    {@const $item = 'local'}
    <h1 slot="header">{$form.title} {$item.title}</h1>
    {$form.title} {$item.toUpperCase()}
</Pane>
<Pane let:n={$item}>
    <h1 slot="header">{$item.title}</h1>
    <p slot="default">{$item.toFixed()}</p>
</Pane>`
        );
        const { output } = runTsc(dir);
        assert.match(output, /App\.svelte\(10,24\): error svelte1002/);
        assert.equal(output.match(/: error /g)?.length, 1, output);
    });

    it('does not subscribe to type-only imports or re-exports', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'stores.ts'),
            `import { writable } from 'svelte/store';
export const count = writable(1);`
        );
        writeFile(path.join(dir, 'src', 'barrel.ts'), `export type { count } from './stores';`);
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import type { count } from './stores';
    import { type count as alias } from './stores';
    import { count as indirect } from './barrel';
</script>
{$count} {$alias}
{$indirect}`
        );
        const { output } = runTsc(dir);
        assert.match(output, /App\.svelte\(6,2\): error TS\d+: Cannot find name '\$count'/);
        assert.match(output, /App\.svelte\(6,11\): error TS\d+: Cannot find name '\$alias'/);
        assert.match(output, /App\.svelte\(7,2\): error TS1362/);
        assert.doesNotMatch(output, /virtual code/);
    });

    it('honors store directives inside expressions without eagerly reading a later store', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import { writable } from 'svelte/store';
    // @ts-expect-error
    const read = () => $ok;
    const ok = writable(1);
    const count = 1;
    const values = [
        // @ts-expect-error
        $count, $count,
        // @ts-expect-error
        () => { return $count; }
    ];
    [
        // @ts-expect-error
        $ok
    ] = [1];
    ({ values: [
        // @ts-expect-error
        $ok
    ] } = { values: [1] });
    const obj = {
        // @ts-expect-error
        read() { return $count; }
    };
    switch (1) {
        case
            // @ts-expect-error
            $count: break;
    }
</script>
<div
    // @ts-expect-error
    title={$count}
    // @ts-expect-error
    bind:this={$count}
    // @ts-expect-error
    on:click={() => $count}
    // @ts-expect-error
    class:active={$count}
    // @ts-expect-error
    style:color={$count}
></div>
<button onclick={() => {
    // @ts-expect-error
    console.log($count);
}}>Log</button>
{[
    // @ts-expect-error
    $count,
    // @ts-expect-error
    $ok
]}
<div title={
    // @ts-expect-error
    $count
}></div>
<button on:click={
    // @ts-expect-error
    () => $count
}>Log</button>`
        );
        const { output } = runTsc(dir);
        for (const position of ['3,5', '14,9', '18,9', '50,5']) {
            assert.ok(output.includes(`App.svelte(${position}): error TS2578`), output);
        }
        assert.equal(output.match(/: error /g)?.length, 4, output);
    });

    it('keeps store checks on protected lines across statements, calls and spreads', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">import { writable } from 'svelte/store';
    // @ts-expect-error
    const count = 1; console.log($count);
    // @ts-expect-error
    const ok = writable(1); const wrong: string = $ok;
    [1, 2]
        // @ts-expect-error
        .includes($count);
    // @ts-expect-error
    let later: typeof ok; later = writable(1);
    const attrs = { title: 'Hello' };
    // @ts-expect-error
</script>
<div {...
    // @ts-expect-error
    $attrs
}></div>
{$count} {$ok} {$later}
{[1, 2]
    // @ts-expect-error
    .slice().includes($count)}`
        );
        const { output } = runTsc(dir);
        assert.match(output, /App\.svelte\(9,5\): error TS2578/);
        assert.match(output, /App\.svelte\(12,5\): error TS2578/);
        assert.match(output, /App\.svelte\(18,2\): error svelte1002/);
        assert.equal(output.match(/: error /g)?.length, 3, output);
    });

    it('honors TS comments inside Svelte directives and before slot names', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(path.join(dir, 'src', 'Pane.svelte'), '<slot name="header" />');
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts">
    import Pane from './Pane.svelte';
    import { writable } from 'svelte/store';
    const count = 1;
    const input = writable<HTMLInputElement>();
    function tip(node: HTMLElement, value: number) {}
</script>
<div class:active={
    // @ts-expect-error
    ($count > 0)
} use:tip={
    // @ts-expect-error
    $count
} {@attach
    // @ts-ignore
    $count
}></div>
<input bind:value={
    // @ts-expect-error
    $count
} bind:this={
    // @ts-expect-error
    $input!
}
    title={missing}
/>
<slot
    // @ts-expect-error
    name="content" count={$count}
/>
<Pane>
    <div
        // @ts-expect-error
        slot="header" title={$count}
    ></div>
</Pane>
{$count}
<input bind:value={
    // @ts-expect-error
    (() => $count),
    // @ts-expect-error
    (v => $count = v)
}/>
<div {...
    // @ts-expect-error
    ($count)
} class:active={
    // @ts-expect-error
    $count
}>{alsoMissing}</div>
<div title={earlierMissing} use:tip={
    // @ts-expect-error
    $count} hidden></div>
<div class:active={
    // @ts-expect-error
    $count} hidden
>{laterMissing}</div>
<div hidden title={
    // @ts-expect-error
    'ok'} id={sameLineMissing}
></div>`
        );
        const { output } = runTsc(dir);
        assert.match(output, /App\.svelte\(22,5\): error TS2578/);
        assert.match(output, /App\.svelte\(25,12\): error TS2304/);
        assert.match(output, /App\.svelte\(37,2\): error svelte1002/);
        assert.match(output, /App\.svelte\(50,4\): error TS2304/);
        assert.match(output, /App\.svelte\(51,13\): error TS2304/);
        assert.match(output, /App\.svelte\(57,3\): error TS2304/);
        assert.equal(output.match(/: error /g)?.length, 6, output);
    });

    it('checks bindability when the binding names are generic', () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        writeFile(
            path.join(dir, 'src', 'App.svelte'),
            `<script lang="ts" generics="B extends 'bar'">
    import type { Component } from 'svelte';
    let { Child }: { Child: Component<{ foo: number; bar?: number }, {}, B> } = $props();
    let n = $state(0);
</script>
<Child bind:foo={n} />`
        );
        const { output } = runTsc(dir);
        assert.match(output, /App\.svelte\(6,8\): error svelte1001: Cannot bind to 'foo'/);
    });

    it('gives custom elements accessors with `customElement` as a function of the file name', () => {
        const dir = createHostProject({
            package: '@sveltejs/ts-content-mapper',
            extensions: ['.svelte']
        });
        writeFile(
            path.join(dir, 'svelte.config.js'),
            "export default { compilerOptions: { customElement: ({ filename }) => filename.endsWith('Child.svelte') } };"
        );
        writeFile(
            path.join(dir, 'src', 'Child.svelte'),
            '<script lang="ts">export let value: string;</script>\n{value}\n'
        );
        writeFile(
            path.join(dir, 'src', 'read.ts'),
            "import Child from './Child.svelte';\nexport const read = (component: InstanceType<typeof Child>) => {\n    const n: number = component.value;\n    return n;\n};\n"
        );
        const { output } = runTsc(dir);
        // with the accessor, `value` is a string
        assert.match(
            output,
            /src\/read\.ts\(3,11\): error TS2322: Type 'string' is not assignable to type 'number'/
        );
    });

    it("reports only the parse error when the template doesn't parse, like TS6", async () => {
        const dir = createHostProject({
            package: '@sveltejs/ts-content-mapper',
            extensions: ['.svelte']
        });
        const tsconfig = path.join(dir, 'tsconfig.json');
        const config = JSON.parse(fs.readFileSync(tsconfig, 'utf-8'));
        config.compilerOptions.noUnusedLocals = true;
        fs.writeFileSync(tsconfig, JSON.stringify(config));
        // a type error, and a variable only the template uses (unused without the template); the
        // template doesn't parse (`<svelte:element>` without `this`), the mapper falls back to the script
        const app = path.join(dir, 'src', 'App.svelte');
        writeFile(
            app,
            '<script lang="ts">\n    let ok: number = "not a number";\n    let usedInTemplate = 1;\n</script>\n\n{usedInTemplate}{ok}\n<svelte:element />\n'
        );
        // `tsc` skips semantic diagnostics when a file has syntactic ones (the parse error), the
        // editor and svelte-check (API) don't
        const requireTs = createRequire(path.join(typescript7, 'package.json'));
        const { API } = await import(pathToFileURL(requireTs.resolve('typescript/async')).href);
        const api = new API({ cwd: dir, runExternalCode: true });
        const snapshot = await api.createSnapshot({ openProjects: [tsconfig] });
        try {
            const program = snapshot.getConfiguredProject(tsconfig).program;
            const syntactic = await program.getSyntacticDiagnostics([app]);
            const semantic = await program.getSemanticDiagnostics([app]);
            assert.match(JSON.stringify(syntactic), /must have a 'this' attribute/);
            assert.deepEqual(
                semantic.map((d) => d.code),
                []
            );
        } finally {
            await snapshot.dispose().catch(() => {});
            await api.close().catch(() => {});
        }
    });

    it('transforms the files again when the Svelte config changes (dynamicConfig)', async () => {
        const dir = createHostProject({
            package: '@sveltejs/ts-content-mapper',
            extensions: ['.svelte']
        });
        const requireTs = createRequire(path.join(typescript7, 'package.json'));
        const { API } = await import(pathToFileURL(requireTs.resolve('typescript/async')).href);
        const api = new API({ cwd: dir, runExternalCode: true });
        const tsconfig = path.join(dir, 'tsconfig.json');
        const app = path.join(dir, 'src', 'App.svelte');
        const config = path.join(dir, 'svelte.config.js');
        let snapshot = await api.createSnapshot({ openProjects: [tsconfig] });
        const attribute = async () => {
            const diagnostics = await snapshot
                .getConfiguredProject(tsconfig)
                .program.getSemanticDiagnostics([app]);
            return JSON.stringify(diagnostics).match(/'\\"(fooBar|foobar)\\"'/)?.[1];
        };
        const update = async (fileNotifications) => {
            const previous = snapshot;
            snapshot = await previous.update({ fileNotifications, ensurePrograms: true });
            if (snapshot !== previous) await previous.dispose();
        };
        try {
            assert.equal(await attribute(), 'foobar');
            writeFile(config, "export default { compilerOptions: { namespace: 'foreign' } };");
            await update({ created: [config] });
            assert.equal(await attribute(), 'fooBar');
            fs.rmSync(config);
            await update({ deleted: [config] });
            assert.equal(await attribute(), 'foobar');
        } finally {
            await snapshot.dispose().catch(() => {});
            await api.close().catch(() => {});
        }
    });
});

// Declarations through the mapper's declaration mode, the way @sveltejs/package emits them: a
// configured project with the mapper (`options.mode: 'dts'`) and the ambient svelte2tsx shims,
// `emitToString(EmitOnly.OnlyDts)` without type checking (`noCheck`)

const typescript6 = fs.realpathSync(
    path.dirname(fromSvelte2tsx.resolve('typescript/package.json'))
);
const svelteShims = path.join(
    path.dirname(fromSvelte2tsx.resolve('./package.json')),
    'svelte-shims-v4.d.ts'
);
const { TraceMap, decodedMappings, originalPositionFor } = fromSvelte2tsx(
    '@jridgewell/trace-mapping'
);

/** The codes of TypeScript syntax in JS files, which declaration mode generates (helpers, aliases) */
const generatedJsDiagnostics = new Set([8004, 8006, 8008, 8009, 8010, 8017]);

const declarationFixtures = {
    // the report's reproduction, with the tab
    'src/Test.svelte':
        '<script lang="ts">\n\tlet { foo }: { foo: string } = $props();\n</script>\n\n{foo}\n',
    'src/Card.svelte': `<script lang="ts" module>
    export type Size = 'small' | 'large';
    export interface Item { id: number; label: string }
    export const DEFAULT_SIZE: Size = 'small';
</script>

<script lang="ts" strictEvents>
    import { createEventDispatcher } from 'svelte';
    /** The item to show */
    export let item: Item;
    export let size: Size = DEFAULT_SIZE;
    export function focus(options?: { preventScroll: boolean }): void {}
    const dispatch = createEventDispatcher<{ select: Item }>();
</script>

<button on:click={() => dispatch('select', item)}>{item.label}</button>
<slot name="footer" {size} />
`,
    'src/Generic.svelte': `<script lang="ts" generics="T extends { id: string }, K extends keyof T = keyof T">
    let { items, key }: { items: T[]; key: K } = $props();
</script>

{#each items as item}{item[key]}{/each}
`,
    'src/Runes.svelte': `<script lang="ts">
    interface Props {
        /** The title */
        title: string;
        count?: number;
    }
    let { title, count = 0 }: Props = $props();
    export function reset(to: number): number {
        return to;
    }
</script>

<h1>{title} {count}</h1>
`,
    'src/JsProps.svelte': `<script>
    /** @type {string} */
    export let name;
    /** @type {number | undefined} */
    export let age = undefined;
    export function greet() {
        return 'hi ' + name;
    }
</script>

<p>{name}{age}</p>
`,
    'src/JsRunes.svelte': `<script>
    /** @type {{ label: string, size?: number }} */
    let { label, size = 1 } = $props();
</script>

<p>{label}{size}</p>
`,
    'src/Crlf.svelte': [
        '<script lang="ts">',
        '\t// 👍🏽 emoji',
        "\tlet { mood }: { mood: '😀' | '🙃' } = $props();",
        '</script>',
        '',
        '{mood}',
        ''
    ].join('\r\n'),
    'src/index.ts':
        "export { default as Test } from './Test.svelte';\nexport const value: number = 1;\n"
};

/**
 * A TS7-only project emitting declarations of `src` into `dist`: through the mapper in declaration
 * mode with declaration maps, or (`mapper: false`) of files that are already virtual code
 */
function createDeclarationProject(files, { mapper = true } = {}) {
    const dir = createProject(
        {},
        {
            'package.json': JSON.stringify({ type: 'module' }),
            'tsconfig.json': JSON.stringify({
                compilerOptions: {
                    strict: true,
                    target: 'esnext',
                    module: 'esnext',
                    moduleResolution: 'bundler',
                    types: [],
                    allowJs: true,
                    noCheck: true,
                    declaration: true,
                    emitDeclarationOnly: true,
                    declarationMap: mapper,
                    rootDir: 'src',
                    outDir: 'dist',
                    declarationDir: 'dist'
                },
                files: [svelteShims],
                include: ['src/**/*'],
                ...(mapper
                    ? {
                          contentMappers: [
                              {
                                  package: '@sveltejs/ts-content-mapper',
                                  options: { mode: 'dts' }
                              }
                          ]
                      }
                    : {})
            }),
            ...files
        }
    );
    const nodeModules = path.join(dir, 'node_modules');
    fs.mkdirSync(path.join(nodeModules, '@sveltejs'), { recursive: true });
    fs.symlinkSync(typescript7, path.join(nodeModules, 'typescript'));
    fs.symlinkSync(svelte, path.join(nodeModules, 'svelte'));
    fs.symlinkSync(mapperDir, path.join(nodeModules, '@sveltejs', 'ts-content-mapper'));
    return dir;
}

/** `emitToString(EmitOnly.OnlyDts)` of the project, and its syntactic diagnostics */
async function emitDeclarations(dir) {
    const requireTs = createRequire(path.join(typescript7, 'package.json'));
    const ts = await import(pathToFileURL(requireTs.resolve('typescript/async')).href);
    const api = new ts.API({ cwd: dir, runExternalCode: true });
    const tsconfig = path.join(dir, 'tsconfig.json');
    const snapshot = await api.createSnapshot({ openProjects: [tsconfig] });
    try {
        const program = snapshot.getConfiguredProject(tsconfig).program;
        const syntactic = await program.getSyntacticDiagnostics();
        const result = await program.emitToString(ts.EmitOnly.OnlyDts);
        const outputs = new Map();
        for (const [fileName, output] of result.outputFiles) {
            outputs.set(path.relative(path.join(dir, 'dist'), fileName), output.text);
        }
        return { dir, syntactic, result, outputs };
    } finally {
        await snapshot.dispose().catch(() => {});
        await api.close().catch(() => {});
    }
}

/** The offset of the cursor `‸` in `pattern` in `text`; `pattern` without it must occur once, or give `occurrence` */
function offsetOf(text, pattern, occurrence) {
    const cursor = pattern.indexOf('‸');
    const needle = pattern.replace('‸', '');
    const matches = [];
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) matches.push(i);
    if (occurrence === undefined) {
        assert.equal(matches.length, 1, `${JSON.stringify(needle)} should occur once in ${text}`);
    }
    assert.ok(matches[occurrence ?? 0] !== undefined, `${JSON.stringify(needle)} not found`);
    return matches[occurrence ?? 0] + cursor;
}

/** 1-based line, 0-based UTF-16 column (`\r\n` is one line break) */
function lineAndColumn(text, offset) {
    const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
    return { line: lines.length, column: lines[lines.length - 1].length };
}

function declarationOf({ dir, outputs }, name) {
    const text = outputs.get(name);
    assert.ok(text !== undefined, `${name} is emitted: ${[...outputs.keys()]}`);
    const map = JSON.parse(outputs.get(name + '.map'));
    return { file: path.join(dir, 'dist', name), text, map, trace: new TraceMap(map) };
}

/**
 * Where the declaration map puts the `‸` of `pattern` in the declaration: the segment at exactly
 * that position (not a preceding one on the line), or null if there's none with an original
 */
function originalOf(declaration, pattern, occurrence) {
    const offset = offsetOf(declaration.text, pattern, occurrence);
    const { line, column } = lineAndColumn(declaration.text, offset);
    const segment = decodedMappings(declaration.trace)[line - 1]?.find((s) => s[0] === column);
    if (!segment || segment.length < 4) return null;
    // the library's lookup agrees
    const position = originalPositionFor(declaration.trace, { line, column });
    assert.deepEqual([position.line, position.column], [segment[2] + 1, segment[3]]);
    return {
        source: path.resolve(path.dirname(declaration.file), declaration.map.sources[segment[1]]),
        line: segment[2] + 1,
        column: segment[3]
    };
}

/** The position of the `‸` of `pattern` in the file */
function positionIn(file, pattern) {
    const text = fs.readFileSync(file, 'utf-8');
    return { source: file, ...lineAndColumn(text, offsetOf(text, pattern)) };
}

/** The generated offsets of the declaration's segments with an original position */
function mappedOffsets(declaration) {
    const lineStarts = [0];
    for (let i = 0; i < declaration.text.length; i++) {
        if (declaration.text[i] === '\n') lineStarts.push(i + 1);
    }
    return decodedMappings(declaration.trace).flatMap((segments, line) =>
        segments.filter((s) => s.length >= 4).map((s) => lineStarts[line] + s[0])
    );
}

/**
 * A strict consumer of the declarations, without svelte2tsx's shims: what they accept and reject
 * (an `any` would make an `@ts-expect-error` unused)
 */
const consumerCheck = `import type { ComponentInternals, ComponentProps } from 'svelte';
import Test from './lib/Test.svelte';
import Card, { DEFAULT_SIZE, type Item, type Size } from './lib/Card.svelte';
import * as CardModule from './lib/Card.svelte';
import Generic from './lib/Generic.svelte';
import Runes from './lib/Runes.svelte';
import JsProps from './lib/JsProps.svelte';
import JsRunes from './lib/JsRunes.svelte';
import Crlf from './lib/Crlf.svelte';

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
type IsAny<T> = 0 extends 1 & T ? true : false;
function expect<T extends true>() {}

export function check(internals: ComponentInternals, target: HTMLElement) {
    // typed $props()
    expect<Equal<ComponentProps<typeof Test>, { foo: string }>>();
    Test(internals, { foo: 'x' });
    // @ts-expect-error wrong prop type
    Test(internals, { foo: 1 });
    // @ts-expect-error required prop
    Test(internals, {});

    // legacy props, module exports, events, slots, exported method
    expect<Equal<keyof typeof CardModule, 'default' | 'DEFAULT_SIZE'>>();
    expect<Equal<typeof DEFAULT_SIZE, Size>>();
    const item: Item = { id: 1, label: 'a' };
    const card = new Card({ target, props: { item, size: DEFAULT_SIZE } });
    new Card({ target, props: { item } });
    // @ts-expect-error wrong prop type
    new Card({ target, props: { item: { id: '1', label: 'a' } } });
    // @ts-expect-error required prop
    new Card({ target, props: {} });
    // @ts-expect-error not a Size
    new Card({ target, props: { item, size: 'medium' } });
    card.focus({ preventScroll: true });
    // @ts-expect-error wrong argument
    card.focus({ preventScroll: 'yes' });
    card.$on('select', (event) => expect<Equal<typeof event.detail, Item>>());
    // @ts-expect-error strict events
    card.$on('other', () => {});
    expect<Equal<(typeof card.$$slot_def)['footer'], { size: Size }>>();
    expect<Equal<IsAny<ComponentProps<typeof Card>>, false>>();

    // generic constraints
    Generic(internals, { items: [{ id: 'a', n: 1 }], key: 'n' });
    // @ts-expect-error T extends { id: string }
    Generic(internals, { items: [{ id: 1 }], key: 'id' });
    // @ts-expect-error K extends keyof T
    Generic(internals, { items: [{ id: 'a' }], key: 'nope' });

    // props interface, exported method
    const runes = Runes(internals, { title: 't' });
    expect<Equal<ReturnType<typeof runes.reset>, number>>();
    // @ts-expect-error wrong argument
    runes.reset('1');
    // @ts-expect-error required prop
    Runes(internals, { count: 1 });

    // JSDoc types
    const js = JsProps(internals, { name: 'x', age: 1 });
    expect<Equal<ReturnType<typeof js.greet>, string>>();
    expect<Equal<ComponentProps<typeof JsProps>['name'], string>>();
    // @ts-expect-error wrong prop type
    JsProps(internals, { name: 1 });
    // @ts-expect-error required prop
    JsProps(internals, { age: 1 });
    // @ts-expect-error wrong prop type
    JsProps(internals, { name: 'x', age: '1' });
    JsRunes(internals, { label: 'a', size: 2 });
    // @ts-expect-error wrong prop type
    JsRunes(internals, { label: 1 });
    // @ts-expect-error required prop
    JsRunes(internals, {});

    Crlf(internals, { mood: '😀' });
    // @ts-expect-error not a mood
    Crlf(internals, { mood: '🍕' });
}
`;

const isUnmapped = (diagnostic) => !!diagnostic.messageChain?.some((c) => c.code === 18074);

describe('with TypeScript 7: declaration maps of the declaration mode', () => {
    let emitted;
    const emitMapped = () =>
        (emitted ??= emitDeclarations(createDeclarationProject(declarationFixtures)));
    const svelteFiles = Object.keys(declarationFixtures).filter((f) => f.endsWith('.svelte'));

    it('maps the declarations of Svelte files to their original positions', async () => {
        const emit = await emitMapped();
        const src = (name) => path.join(emit.dir, 'src', name);
        assert.deepEqual(emit.result.diagnostics, []);
        assert.equal(emit.result.emitSkipped, false);

        // the report's case: line 2, column 16
        const test = declarationOf(emit, 'Test.d.svelte.ts');
        assert.deepEqual(originalOf(test, '    ‸foo: string;'), {
            source: src('Test.svelte'),
            line: 2,
            column: 16
        });
        assert.deepEqual(originalOf(test, 'foo: ‸string;'), {
            source: src('Test.svelte'),
            line: 2,
            column: 21
        });

        // declarations elsewhere in a file, each at its own place: the rearranged module script,
        // legacy props (their types, the doc), an exported method
        const card = declarationOf(emit, 'Card.d.svelte.ts');
        for (const [declaration, original, occurrence] of [
            ['export type ‸Size', 'export type ‸Size'],
            ['export interface ‸Item', 'export interface ‸Item'],
            ['    ‸label: string;', '‸label: string }'],
            ['DEFAULT_SIZE: ‸Size;', 'DEFAULT_SIZE: ‸Size'],
            ['‸/** The item to show */ item', '‸/** The item to show */'],
            ['/** The item to show */ item: ‸Item;', 'export let item: ‸Item;'],
            ['    size?: ‸Size;', 'export let size: ‸Size'],
            ['focus?: (options?: ‸{', 'focus(options?: ‸{'],
            // the method's type in the props (the one in the exports has no original)
            ['‸preventScroll: boolean;', '‸preventScroll: boolean', 0],
            ['}) => ‸void;', '}): ‸void {}', 0]
        ]) {
            assert.deepEqual(
                originalOf(card, declaration, occurrence),
                positionIn(src('Card.svelte'), original),
                declaration
            );
        }
        // the copies of the type map to the prop's annotation, not to the declaration of `Item`
        assert.notEqual(
            originalOf(card, '/** The item to show */ item: ‸Item;').line,
            originalOf(card, 'export interface ‸Item').line
        );

        // the constraints of all signatures, from the generics attribute
        const generic = declarationOf(emit, 'Generic.d.svelte.ts');
        const copies = generic.text.split('T extends {').length - 1;
        assert.ok(copies >= 4, `${copies} copies`);
        for (let i = 0; i < copies; i++) {
            assert.deepEqual(
                originalOf(generic, '‸T extends {', i),
                positionIn(src('Generic.svelte'), 'generics="‸T extends'),
                `copy ${i}`
            );
            assert.deepEqual(
                originalOf(generic, '    ‸id: string;', i),
                positionIn(src('Generic.svelte'), '{ ‸id: string }'),
                `copy ${i}`
            );
        }
        assert.deepEqual(
            originalOf(generic, '    ‸items: T[];'),
            positionIn(src('Generic.svelte'), '‸items: T[]')
        );
        assert.deepEqual(
            originalOf(generic, 'items: ‸T[];'),
            positionIn(src('Generic.svelte'), 'items: ‸T[]')
        );

        const runes = declarationOf(emit, 'Runes.d.svelte.ts');
        assert.deepEqual(
            originalOf(runes, 'interface ‸Props'),
            positionIn(src('Runes.svelte'), 'interface ‸Props')
        );
        assert.deepEqual(
            originalOf(runes, '    ‸count?: number;'),
            positionIn(src('Runes.svelte'), '‸count?: number;')
        );
        assert.deepEqual(
            originalOf(runes, 'reset: (to: ‸number)'),
            positionIn(src('Runes.svelte'), 'reset(to: ‸number)')
        );

        // JSDoc types
        const jsProps = declarationOf(emit, 'JsProps.d.svelte.ts');
        assert.deepEqual(
            originalOf(jsProps, '    name: ‸string;'),
            positionIn(src('JsProps.svelte'), '/** @type {‸string} */')
        );
        assert.deepEqual(
            originalOf(jsProps, '    age?: ‸number | undefined;'),
            positionIn(src('JsProps.svelte'), '/** @type {‸number | undefined} */')
        );
        const jsRunes = declarationOf(emit, 'JsRunes.d.svelte.ts');
        assert.deepEqual(
            originalOf(jsRunes, '    label: ‸string;'),
            positionIn(src('JsRunes.svelte'), '{{ label: ‸string')
        );

        // CRLF and characters outside the BMP: UTF-16 columns
        const crlf = declarationOf(emit, 'Crlf.d.svelte.ts');
        assert.deepEqual(originalOf(crlf, '    ‸mood:'), {
            source: src('Crlf.svelte'),
            line: 3,
            column: 17
        });
        assert.deepEqual(originalOf(crlf, "'😀' | ‸'🙃';"), {
            source: src('Crlf.svelte'),
            line: 3,
            column: 30
        });

        // the generated helpers, the component's declaration and its instance type have no original
        for (const offset of mappedOffsets(card)) {
            assert.ok(
                offset < card.text.indexOf('interface $$__sveltets_2_IsomorphicComponent') ||
                    offset >
                        card.text.indexOf(
                            'declare const Card: $$__sveltets_2_IsomorphicComponent<{'
                        ) +
                            'declare const Card: $$__sveltets_2_IsomorphicComponent<'.length,
                `generated code at ${offset} is mapped`
            );
            assert.ok(
                offset < card.text.indexOf('type Card = InstanceType<typeof Card>;'),
                `${offset}`
            );
        }

        // the maps of all Svelte files: their file, their source, their URL
        for (const file of svelteFiles) {
            const name = path.basename(file, '.svelte') + '.d.svelte.ts';
            const declaration = declarationOf(emit, name);
            assert.equal(declaration.map.file, name);
            assert.equal(
                declaration.text.trimEnd().split('\n').at(-1),
                `//# sourceMappingURL=${name}.map`
            );
            assert.deepEqual(
                declaration.map.sources.map((s) => path.resolve(path.join(emit.dir, 'dist'), s)),
                [path.join(emit.dir, file)]
            );
            assert.ok(mappedOffsets(declaration).length > 0, `${name} has original positions`);
        }
    });

    it('keeps the generated TypeScript in JS files unmapped', async () => {
        const emit = await emitMapped();
        const js = new Set(['JsProps.svelte', 'JsRunes.svelte']);
        assert.ok(emit.syntactic.length > 0);
        for (const diagnostic of emit.syntactic) {
            const where = `${path.basename(diagnostic.fileName)}: ${diagnostic.code} ${diagnostic.text}`;
            assert.ok(js.has(path.basename(diagnostic.fileName)), where);
            assert.ok(generatedJsDiagnostics.has(diagnostic.code), where);
            assert.ok(isUnmapped(diagnostic), where);
        }
    });

    it('reports authored TypeScript in JS at its place, and declaration errors (TS4094)', async () => {
        const authored = '<script>\n    export let count: number = 1;\n</script>\n\n{count}\n';
        const emit = await emitDeclarations(
            createDeclarationProject({
                'src/JsAuthoredTs.svelte': authored,
                'src/Private.svelte': `<script lang="ts">
    let { a }: { a: string } = $props();
    export const Thing = class { private secret = 1; };
</script>

{a}
`
            })
        );
        const typeAnnotation = emit.syntactic.filter((d) => d.code === 8010 && !isUnmapped(d));
        assert.deepEqual(
            typeAnnotation.map((d) => [path.basename(d.fileName), d.pos, d.end]),
            [['JsAuthoredTs.svelte', authored.indexOf('number'), authored.indexOf('number') + 6]]
        );
        for (const diagnostic of emit.syntactic.filter((d) => !typeAnnotation.includes(d))) {
            assert.ok(
                generatedJsDiagnostics.has(diagnostic.code) && isUnmapped(diagnostic),
                diagnostic.text
            );
        }
        // still an error, at the default export's anchor (the start of the file)
        assert.deepEqual(
            emit.result.diagnostics.map((d) => [path.basename(d.fileName), d.code, d.pos]),
            [['Private.svelte', 4094, 0]]
        );
    });

    it('emits the same declarations as without span maps, which strict consumers accept', async () => {
        const emit = await emitMapped();
        // the same files, transformed like the mapper does, but without span maps, as virtual files
        const { svelte2tsx, internalHelpers, createTsgoFacade } = await import('svelte2tsx/tsgo');
        const typescript = await createTsgoFacade({ typescript: typescript7 });
        const virtualFiles = {};
        try {
            for (const file of svelteFiles) {
                const content = declarationFixtures[file];
                const scripts = internalHelpers.extractScriptTags(content);
                const isTsFile = [scripts.instance, scripts.module].some(
                    (script) => script?.attributes.lang === 'ts'
                );
                const { code } = await svelte2tsx(content, {
                    typescript,
                    filename: path.join(emit.dir, file),
                    isTsFile,
                    mode: 'dts',
                    emitOnTemplateError: true,
                    emitJsDoc: true,
                    noSvelteComponentTyped: true
                });
                virtualFiles[`${file}.${isTsFile ? 'ts' : 'js'}`] = code;
            }
        } finally {
            typescript.dispose();
        }
        const plain = await emitDeclarations(
            createDeclarationProject(virtualFiles, { mapper: false })
        );
        assert.deepEqual(plain.result.diagnostics, []);

        const withoutMapUrl = (text) => text.replace(/\n\/\/# sourceMappingURL=.*\n?$/, '\n');
        for (const file of svelteFiles) {
            const name = path.basename(file, '.svelte');
            if (name === 'Generic') {
                // Content-mapper mode hoists generic `$$ComponentProps<...>`
                const emitted = withoutMapUrl(emit.outputs.get(`${name}.d.svelte.ts`));
                assert.ok(emitted.includes('type $$ComponentProps<T extends {'), emitted);
                continue;
            }
            assert.equal(
                withoutMapUrl(emit.outputs.get(`${name}.d.svelte.ts`)),
                plain.outputs.get(`${name}.svelte.d.ts`),
                name
            );
        }

        const consumer = createProject(
            {},
            {
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        strict: true,
                        skipLibCheck: false,
                        noEmit: true,
                        target: 'esnext',
                        module: 'esnext',
                        moduleResolution: 'bundler',
                        allowArbitraryExtensions: true,
                        lib: ['esnext', 'dom'],
                        types: []
                    },
                    include: ['*.ts', 'lib/*']
                }),
                'check.ts': consumerCheck,
                ...Object.fromEntries(
                    [...emit.outputs]
                        .filter(([name]) => name.endsWith('.d.svelte.ts'))
                        .map(([name, text]) => [`lib/${name}`, text])
                )
            }
        );
        fs.mkdirSync(path.join(consumer, 'node_modules'), { recursive: true });
        fs.symlinkSync(svelte, path.join(consumer, 'node_modules', 'svelte'));
        for (const typescript of [typescript7, typescript6]) {
            try {
                execFileSync(
                    process.execPath,
                    [path.join(typescript, 'bin', 'tsc'), '-p', consumer, '--pretty', 'false'],
                    { encoding: 'utf-8' }
                );
            } catch (error) {
                assert.fail(`${path.basename(typescript)}:\n${error.stdout}${error.stderr}`);
            }
        }
    });
});

describe('with TypeScript 7: isolatedDeclarations', () => {
    function createIsolatedProject(files, extraCompilerOptions = {}) {
        const dir = createProject(
            {},
            {
                'package.json': JSON.stringify({ type: 'module' }),
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        strict: true,
                        noUnusedLocals: true,
                        exactOptionalPropertyTypes: true,
                        noEmit: true,
                        declaration: true,
                        isolatedDeclarations: true,
                        module: 'esnext',
                        moduleResolution: 'bundler',
                        types: [],
                        ...extraCompilerOptions
                    },
                    include: ['src/**/*'],
                    contentMappers: [{ package: '@sveltejs/ts-content-mapper' }]
                }),
                ...files
            }
        );
        const nodeModules = path.join(dir, 'node_modules');
        fs.mkdirSync(path.join(nodeModules, '@sveltejs'), { recursive: true });
        fs.symlinkSync(typescript7, path.join(nodeModules, 'typescript'));
        fs.symlinkSync(svelte, path.join(nodeModules, 'svelte'));
        fs.symlinkSync(mapperDir, path.join(nodeModules, '@sveltejs', 'ts-content-mapper'));
        return dir;
    }

    it('checks Svelte components with statically knowable types without isolatedDeclarations errors', () => {
        const dir = createIsolatedProject({
            'src/types.ts': 'export interface Box<T> { value: T }\n',
            'src/Greeting.svelte':
                '<script lang="ts">\n    let { name }: { name: string } = $props();\n</script>\n<p>Hello {name}</p>\n',
            'src/InterfaceProps.svelte':
                '<script lang="ts">\n    interface Props { title: string; count?: number }\n    let { title, count = 0 }: Props = $props();\n</script>\n<h1>{title} {count}</h1>\n',
            'src/ImportedGenericProps.svelte':
                '<script lang="ts">\n    import type { Box } from "./types.js";\n    interface Item { id: number }\n    let { value }: Box<Item> = $props();\n</script>\n<p>{value.id}</p>\n',
            'src/Bindable.svelte':
                '<script lang="ts">\n    let { value = $bindable("") }: { value?: string } = $props();\n</script>\n<p>{value}</p>\n',
            'src/Exports.svelte': `<script lang="ts">
    interface Result { ok: boolean }
    let { name }: { name: string } = $props();
    export const version: number = 1;
    export const tag = "v1";
    export const double = (n: number): number => n * 2;
    export function greet(prefix: string = "hi"): string { return prefix + name; }
    export function parse(x: string): number;
    export function parse(x: number): string;
    export function parse(x: string | number): string | number { return typeof x === "string" ? x.length : String(x); }
    export function check(): Result { return { ok: true }; }
</script>
<p>{name}</p>
`,
            'src/Generic.svelte': `<script lang="ts" generics="T extends { id: string }, K extends keyof T = keyof T">
    let { items, key }: { items: T[]; key: K } = $props();
    export function first(): T | undefined { return items[0]; }
</script>
{#each items as item}{item[key]}{/each}
`,
            'src/NoProps.svelte':
                '<script lang="ts">\n    let count = $state(0);\n</script>\n<p>{count}</p>\n',
            'src/UntypedProps.svelte':
                '<script lang="ts">\n    let { a = "hi", b = 1, c } = $props();\n</script>\n<p>{a}{b}{c}</p>\n',
            'src/TopLevelAwait.svelte':
                '<script lang="ts">\n    let { name }: { name: string } = $props();\n    const ready = await Promise.resolve(true);\n</script>\n<p>{name}{ready}</p>\n',
            'src/EmptySlot.svelte':
                '<script lang="ts">\n    let { name }: { name: string } = $props();\n</script>\n<p>{name}</p><slot />\n',
            'src/LegacyTyped.svelte':
                '<script lang="ts">\n    export let name: string;\n    export let count: number = 1;\n    export let flag = false;\n</script>\n<p>{name}{count}{flag}</p>\n',
            'src/LegacyEvents.svelte': `<script lang="ts">
    import { createEventDispatcher } from "svelte";
    interface Detail { id: number }
    const dispatch = createEventDispatcher<{ select: Detail }>();
    export let id: number;
</script>
<button onclick={() => dispatch("select", { id })}>{id}</button>
`,
            'src/ModuleScript.svelte': `<script module lang="ts">
    export const FOO: string = "bar";
</script>
<script lang="ts">
    let { name }: { name: string } = $props();
</script>
<p>{name}{FOO}</p>
`,
            'src/NoScript.svelte': '<p>Hello</p>\n',
            'src/index.ts': `export { default as Greeting } from "./Greeting.svelte";
export { default as InterfaceProps } from "./InterfaceProps.svelte";
export { default as Bindable } from "./Bindable.svelte";
export { default as Exports } from "./Exports.svelte";
export { default as Generic } from "./Generic.svelte";
export { default as NoScript } from "./NoScript.svelte";
`
        });

        const res = runTsc(dir);
        assert.equal(res.ok, true, res.output);
    });

    it('emits valid declarations under emitDeclarationOnly + isolatedDeclarations', () => {
        const dir = createIsolatedProject(
            {
                'src/Greeting.svelte':
                    '<script lang="ts">\n    let { name }: { name: string } = $props();\n    export function greet(): string { return name; }\n</script>\n<p>Hello {name}</p>\n',
                'src/Generic.svelte':
                    '<script lang="ts" generics="T extends string">\n    let { item }: { item: T } = $props();\n</script>\n<p>{item}</p>\n'
            },
            { noEmit: false, emitDeclarationOnly: true, rootDir: 'src', outDir: 'dist' }
        );

        const res = runTsc(dir);
        assert.equal(res.ok, true, res.output);
        const greetingDts = fs.readFileSync(
            path.join(dir, 'dist', 'Greeting.d.svelte.ts'),
            'utf-8'
        );
        assert.match(
            greetingDts,
            /declare const Greeting: import\("svelte"\)\.Component<\$\$ComponentProps, \{/
        );
        const genericDts = fs.readFileSync(path.join(dir, 'dist', 'Generic.d.svelte.ts'), 'utf-8');
        assert.match(genericDts, /type \$\$ComponentProps<T extends string>/);
    });

    it('does not report a duplicate TS2344 error for mistyped $bindable()', () => {
        const dir = createIsolatedProject({
            'src/BadBindable.svelte':
                '<script lang="ts">\n    let { bad = $bindable() }: { good: string } = $props();\n</script>\n<p>{bad}</p>\n'
        });

        const res = runTsc(dir);
        assert.equal(res.ok, false);
        assert.match(res.output, /error TS2339/);
        assert.doesNotMatch(res.output, /error TS2344/);
    });

    it('still reports isolatedDeclarations errors when component types genuinely require inference', () => {
        const dir = createIsolatedProject({
            'src/UntypedExport.svelte':
                '<script lang="ts">\n    let { name }: { name: string } = $props();\n    export function greet() { return name; }\n</script>\n<p>{name}</p>\n'
        });

        const res = runTsc(dir);
        assert.equal(res.ok, false);
        assert.match(res.output, /error TS9010/);
    });

    it('falls back safely without broken hoisting or invalid static types (non-isolatedDeclarations)', () => {
        const dir = createIsolatedProject(
            {
                'src/UntypedGeneric.svelte':
                    '<script lang="ts" generics="T extends string">\n    let { item = "" as T } = $props();\n</script>\n{item}\n',
                'src/UntypedGenericConsumer.svelte':
                    '<script lang="ts">\n    import UntypedGeneric from "./UntypedGeneric.svelte";\n</script>\n<UntypedGeneric item={123} />\n',
                'src/ConstrainedLocal.svelte': `<script lang="ts">
    class Local {}
    interface Result<T extends Local = Local> { value: T }
    export function result(): Result { return { value: new Local() }; }
</script>
`,
                'src/ComputedMember.svelte': `<script lang="ts">
    const key = Symbol();
    interface Result { [key]: string }
    export function result(): Result { return { [key]: "ok" }; }
</script>
`,
                'src/MergedInterface.svelte': `<script lang="ts">
    interface Result { a: string }
    interface Result { b: number }
    export function result(): Result { return { a: "hi", b: 1 }; }
</script>
`,
                'src/DestructuredTypeof.svelte': `<script lang="ts">
    export function f({ x }: { x: string }): typeof x { return x; }
    export const g = function self(): typeof self { return self; };
</script>
`
            },
            { declaration: false, isolatedDeclarations: false, noUnusedLocals: false }
        );

        const res = runTsc(dir);
        assert.equal(res.ok, false);
        // UntypedGenericConsumer must still reject `item={123}` against `T extends string`
        assert.match(res.output, /UntypedGenericConsumer\.svelte.*error TS2322/);
        // None of the safe-fallback components should have any errors
        assert.doesNotMatch(res.output, /ConstrainedLocal\.svelte/);
        assert.doesNotMatch(res.output, /ComputedMember\.svelte/);
        assert.doesNotMatch(res.output, /MergedInterface\.svelte/);
        assert.doesNotMatch(res.output, /DestructuredTypeof\.svelte/);
    });

    it('avoids TS2590 for union HTML attribute props when isolatedDeclarations is false', () => {
        const dir = createIsolatedProject(
            {
                'src/Button.svelte': `<script lang="ts">
    import type { HTMLAnchorAttributes, HTMLButtonAttributes } from 'svelte/elements';
    type Props =
        | (HTMLAnchorAttributes & { href: string; type?: never; ref?: HTMLElement | null })
        | (HTMLButtonAttributes & { href?: never; ref?: HTMLElement | null });
    let { ref = $bindable(null), ...rest }: Props = $props();
</script>
`,
                'src/UnionDiv.svelte': `<script lang="ts">
    import type { HTMLAttributes } from 'svelte/elements';
    type Props = HTMLAttributes<HTMLDivElement> &
        ({ mode: 'single'; value?: string } | { mode: 'multiple'; value?: string[] });
    let { value = $bindable(), ...rest }: Props = $props();
</script>
`,
                'src/Consumer.svelte': `<script lang="ts">
    import Button from './Button.svelte';
    import UnionDiv from './UnionDiv.svelte';
</script>
<Button href="/home" />
<Button type="button" />
<UnionDiv mode="single" value="a" />
<UnionDiv mode="multiple" value={['a']} />
`
            },
            { declaration: false, isolatedDeclarations: false, noUnusedLocals: false }
        );

        const res = runTsc(dir);
        assert.equal(res.ok, true, res.output);
    });

    it('emits valid declarations for scriptless components under mode: dts + isolatedDeclarations', () => {
        const dir = createProject(
            {},
            {
                'package.json': JSON.stringify({ type: 'module' }),
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        strict: true,
                        noCheck: true,
                        declaration: true,
                        isolatedDeclarations: true,
                        emitDeclarationOnly: true,
                        rootDir: 'src',
                        outDir: 'dist',
                        module: 'esnext',
                        moduleResolution: 'bundler',
                        types: []
                    },
                    files: [svelteShims],
                    include: ['src/**/*'],
                    contentMappers: [
                        { package: '@sveltejs/ts-content-mapper', options: { mode: 'dts' } }
                    ]
                }),
                'src/NoScript.svelte': '<p>Hello</p>\n',
                'src/NoScriptRunes.svelte': '<svelte:options runes={true} />\n<p>Hello</p>\n',
                'src/ModuleTsOnly.svelte':
                    '<script module lang="ts">\n    export const x: number = 1;\n</script>\n<p>{x}</p>\n',
                'src/index.ts': `export { default as NoScript } from './NoScript.svelte';
export { default as NoScriptRunes } from './NoScriptRunes.svelte';
export { default as ModuleTsOnly } from './ModuleTsOnly.svelte';
`
            }
        );
        const nodeModules = path.join(dir, 'node_modules');
        fs.mkdirSync(path.join(nodeModules, '@sveltejs'), { recursive: true });
        fs.symlinkSync(typescript7, path.join(nodeModules, 'typescript'));
        fs.symlinkSync(svelte, path.join(nodeModules, 'svelte'));
        fs.symlinkSync(mapperDir, path.join(nodeModules, '@sveltejs', 'ts-content-mapper'));

        const res = runTsc(dir);
        assert.equal(res.ok, true, res.output);

        const noScriptDts = fs.readFileSync(
            path.join(dir, 'dist', 'NoScript.d.svelte.ts'),
            'utf-8'
        );
        assert.match(
            noScriptDts,
            /declare const NoScript: \$\$__sveltets_2_IsomorphicComponent<Record<string, never>/
        );
        assert.doesNotMatch(noScriptDts, /export declare const NoScript/);

        const noScriptRunesDts = fs.readFileSync(
            path.join(dir, 'dist', 'NoScriptRunes.d.svelte.ts'),
            'utf-8'
        );
        assert.match(
            noScriptRunesDts,
            /declare const NoScriptRunes: import\("svelte"\)\.Component<Record<string, never>, \{\}, "">/
        );
    });
});
