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

describe('with TypeScript 7', () => {
    it("checks Svelte files with a registration without `extensions` (the manifest's default)", () => {
        const dir = createHostProject({ package: '@sveltejs/ts-content-mapper' });
        let output = '';
        try {
            execFileSync(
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
            );
        } catch (error) {
            output = error.stdout;
        }
        assert.match(output, /src\/App\.svelte\(2,9\): error TS2322/);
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
        let output = '';
        try {
            execFileSync(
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
                    encoding: 'utf-8'
                }
            );
        } catch (error) {
            output = error.stdout;
        }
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

const svelteMajor = Number(fromSvelte2tsx('svelte/package.json').version.split('.')[0]);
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

describe(
    'with TypeScript 7: declaration maps of the declaration mode',
    {
        skip: svelteMajor < 5 && 'the fixtures are Svelte 5 components'
    },
    () => {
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
            assert.ok(copies >= 5, `${copies} copies`);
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
                originalOf(generic, '        ‸items: T[];'),
                null,
                'an inferred property has no original'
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
                    declaration.map.sources.map((s) =>
                        path.resolve(path.join(emit.dir, 'dist'), s)
                    ),
                    [path.join(emit.dir, file)]
                );
                assert.ok(mappedOffsets(declaration).length > 0, `${name} has original positions`);
            }

            // and of the ordinary TS file
            const index = declarationOf(emit, 'index.d.ts');
            assert.equal(index.map.file, 'index.d.ts');
            assert.equal(
                index.text.trimEnd().split('\n').at(-1),
                '//# sourceMappingURL=index.d.ts.map'
            );
            assert.deepEqual(
                originalOf(index, 'export declare const ‸value'),
                positionIn(src('index.ts'), 'export const ‸value')
            );
            assert.deepEqual(
                originalOf(index, 'default as ‸Test'),
                positionIn(src('index.ts'), 'default as ‸Test')
            );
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
                [
                    [
                        'JsAuthoredTs.svelte',
                        authored.indexOf('number'),
                        authored.indexOf('number') + 6
                    ]
                ]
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
            const { svelte2tsx, internalHelpers, createTsgoFacade } = await import(
                'svelte2tsx/tsgo'
            );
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
                assert.equal(
                    withoutMapUrl(emit.outputs.get(`${name}.d.svelte.ts`)),
                    plain.outputs.get(`${name}.svelte.d.ts`),
                    name
                );
            }

            for (const [outputs, extension] of [
                [emit.outputs, '.d.svelte.ts'],
                [plain.outputs, '.svelte.d.ts']
            ]) {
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
                            [...outputs]
                                .filter(([name]) => name.endsWith(extension))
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
                            [
                                path.join(typescript, 'bin', 'tsc'),
                                '-p',
                                consumer,
                                '--pretty',
                                'false'
                            ],
                            { encoding: 'utf-8' }
                        );
                    } catch (error) {
                        assert.fail(
                            `${path.basename(typescript)} ${extension}:\n${error.stdout}${error.stderr}`
                        );
                    }
                }
            }
        });
    }
);
