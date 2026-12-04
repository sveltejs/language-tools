import assert from 'assert';
import { extractSvelteImportSpecifiers } from '../../src/svelte-check-ts7/importSpecifiers';

describe('TS7 lightweight Svelte import specifiers', () => {
    it('returns an empty list when there is no raw marker, matching the existing early guard', () => {
        for (const source of [
            '',
            'export const value = 1;',
            `import value from './value.js';`,
            String.raw`import Component from './Component\u002esvelte';`
        ]) {
            assert.deepStrictEqual(extractSvelteImportSpecifiers(source), [], source);
        }
    });

    it('collects static imports and reexports with either quote style', () => {
        const source = `
            import Default from './Default.svelte';
            import { named } from "./Named.svelte";
            import * as Namespace from './Namespace.svelte';
            import './SideEffect.svelte';
            import type Type from './Type.svelte';
            import type { OtherType } from "./OtherType.svelte";
            export { default as Reexport } from './Reexport.svelte';
            export * from "./Star.svelte";
            export type { ExportedType } from './ExportedType.svelte';
        `;
        assert.deepStrictEqual(extractSvelteImportSpecifiers(source), [
            './Default.svelte',
            './Named.svelte',
            './Namespace.svelte',
            './SideEffect.svelte',
            './Type.svelte',
            './OtherType.svelte',
            './Reexport.svelte',
            './Star.svelte',
            './ExportedType.svelte'
        ]);
    });

    it('collects imports in both Svelte script contexts without parsing markup', () => {
        const source = `
            <script module lang="ts">
                export { default as Module } from './Module.svelte';
            </script>
            <script lang="ts">
                import Instance from './Instance.svelte';
            </script>
            <Instance title="example" />
        `;
        assert.deepStrictEqual(extractSvelteImportSpecifiers(source), [
            './Module.svelte',
            './Instance.svelte'
        ]);
    });

    it('deduplicates candidates while preserving their first occurrence order', () => {
        const source = `
            import A from './A.svelte';
            export { default } from "./A.svelte";
            import B from './B.svelte';
            const unrelated = './A.svelte';
        `;
        assert.deepStrictEqual(extractSvelteImportSpecifiers(source), ['./A.svelte', './B.svelte']);
    });

    it('covers every repeated marker inside a single filename', () => {
        assert.deepStrictEqual(
            extractSvelteImportSpecifiers(`import A from './A.svelte.svelte';`),
            ['./A.svelte.svelte']
        );
    });

    it('deliberately overapproximates unrelated strings, comments, and dynamic imports', () => {
        const source = `
            // import Comment from './Comment.svelte';
            /* './BlockComment.svelte' */
            const unrelated = "./Unrelated.svelte";
            const nested = "text './Nested.svelte' text";
            const dynamic = import('./Dynamic.svelte');
            const template = \`text './Template.svelte' text\`;
        `;
        assert.deepStrictEqual(extractSvelteImportSpecifiers(source), [
            './Comment.svelte',
            './BlockComment.svelte',
            './Unrelated.svelte',
            './Nested.svelte',
            './Dynamic.svelte',
            './Template.svelte'
        ]);
    });

    it('falls back when any raw marker is not covered, before, between, or after candidates', () => {
        for (const source of [
            `// stray.svelte\nimport A from './A.svelte';`,
            `import A from './A.svelte'; /* stray.svelte */ import B from './B.svelte';`,
            `import A from './A.svelte'; // stray.svelte`,
            `// stray.svelte`,
            'const template = `./Template.svelte`;',
            `import A from './A.svelte?raw';`,
            `const text = './A.svelte.js';`,
            `import A from './A.svelte.svelte?raw';`
        ]) {
            assert.strictEqual(extractSvelteImportSpecifiers(source), undefined, source);
        }
    });

    it('falls back for quotes inside a module name rather than extracting its suffix', () => {
        for (const source of [
            `import A from "./quote'Name.svelte";`,
            `import A from './quote"Name.svelte';`,
            `import A from "./quote'Name.svelte"; import B from './B.svelte';`
        ]) {
            assert.strictEqual(extractSvelteImportSpecifiers(source), undefined, source);
        }
    });

    it('falls back for escaped paths and escaped quotes that could start partial matches', () => {
        for (const source of [
            String.raw`import A from './\u0041.svelte';`,
            String.raw`import A from './\x41.svelte';`,
            String.raw`import A from './dir\\A.svelte';`,
            String.raw`import A from './prefix\'./Suffix.svelte';`,
            String.raw`import A from "./prefix\"./Suffix.svelte";`,
            String.raw`const nested = "import A from '\'./Suffix.svelte'";`
        ]) {
            assert.strictEqual(extractSvelteImportSpecifiers(source), undefined, source);
        }
    });

    it('falls back for a hidden escaped extension even if an unrelated candidate covers all markers', () => {
        for (const source of [
            String.raw`import A from './A\u002esvelte'; const unrelated = './B.svelte';`,
            String.raw`export * from './A.\u0073velte'; import B from './B.svelte';`,
            String.raw`import './A\x2esvelte'; // './B.svelte'`,
            String.raw`const unrelated = '\n'; import A from './A.svelte';`
        ]) {
            assert.strictEqual(extractSvelteImportSpecifiers(source), undefined, source);
        }
    });

    it('falls back for multiline and unterminated literals', () => {
        for (const source of [
            "import A from './multi\nline.svelte';",
            "import A from './multi\r\nline.svelte';",
            "import A from './unterminated.svelte",
            "import A from './A.svelte'; import B from './unterminated.svelte",
            "import A from './line\\\ncontinuation.svelte';"
        ]) {
            assert.strictEqual(extractSvelteImportSpecifiers(source), undefined, source);
        }
    });
});
