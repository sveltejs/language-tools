import { describe, expect, it } from 'vitest';
import type { CompletionItem } from '@typescript/native/vscode' with { 'resolution-mode': 'import' };
import { fixImportEdits } from '../src/typescript-go/middleware/importEdits';

function view(text: string) {
    const lineStarts = [0, ...[...text.matchAll(/\n/g)].map((m) => m.index! + 1)];
    return {
        getText: () => text,
        offsetAt: (p: { line: number; character: number }) => lineStarts[p.line] + p.character,
        positionAt: (o: number) => {
            const line = lineStarts.filter((start) => start <= o).length - 1;
            return { line, character: o - lineStarts[line] };
        }
    };
}

/** Applies the item's additional edits (non-overlapping) */
function apply(text: string, item: CompletionItem) {
    const doc = view(text);
    const edits = [...(item.additionalTextEdits ?? [])].sort(
        (a, b) => doc.offsetAt(b.range.start) - doc.offsetAt(a.range.start)
    );
    for (const edit of edits) {
        text =
            text.slice(0, doc.offsetAt(edit.range.start)) +
            edit.newText +
            text.slice(doc.offsetAt(edit.range.end));
    }
    return text;
}

const options = { newScriptTag: '<script lang="ts">' };
const importAt = (line: number, character: number, newText: string): CompletionItem => ({
    label: 'Child',
    additionalTextEdits: [
        { range: { start: { line, character }, end: { line, character } }, newText }
    ]
});

describe('fixImportEdits', () => {
    it('creates a script tag if there is none (TS7 inserts after the first `<`)', () => {
        const text = '<Child ';
        const item = fixImportEdits(
            importAt(0, 1, '\nimport Child from "./Child.svelte";\n\n'),
            view(text),
            options
        );
        expect(apply(text, item)).toBe(
            '<script lang="ts">\n\timport Child from "./Child.svelte";\n</script>\n\n<Child '
        );
    });

    it('moves imports into an empty script (TS7 inserts after `</script>`)', () => {
        const text = '<script></script>\n\n<div><Di</div>';
        const item = fixImportEdits(
            importAt(0, 17, '\nimport Diag from "./Diag.svelte";\n'),
            view(text),
            options
        );
        expect(apply(text, item)).toBe(
            '<script>\n\timport Diag from "./Diag.svelte";\n</script>\n\n<div><Di</div>'
        );
    });

    it('moves imports into the start of a non-empty script, using its indentation', () => {
        const text = '<script>\n    let a = 1;\n</script>\n<Di';
        const item = fixImportEdits(
            importAt(3, 0, 'import Diag from "./Diag.svelte";\n'),
            view(text),
            options
        );
        expect(apply(text, item)).toBe(
            '<script>\n    import Diag from "./Diag.svelte";\n    let a = 1;\n</script>\n<Di'
        );
    });

    it('prefers the instance script over the module script', () => {
        const text = '<script module>\n\texport const x = 1;\n</script>\n<script></script>\n<Di';
        const item = fixImportEdits(
            importAt(4, 0, 'import Diag from "./Diag.svelte";\n'),
            view(text),
            options
        );
        expect(apply(text, item)).toContain(
            '<script>\n\timport Diag from "./Diag.svelte";\n</script>'
        );
    });

    it('indents an import inserted at the start of a line in the script', () => {
        const text = '<script>\n\tlet a = 1;\n</script>\n<Di';
        const item = fixImportEdits(
            importAt(1, 0, 'import Diag from "./Diag.svelte";\n'),
            view(text),
            options
        );
        expect(apply(text, item)).toBe(
            '<script>\n\timport Diag from "./Diag.svelte";\n\tlet a = 1;\n</script>\n<Di'
        );
    });

    describe('an import edit after the indentation of a line', () => {
        const text = '<script>\n\timport B from "./B.svelte";\n</script>\n<Di';

        it('is not indented twice, and the rest of the line keeps its indentation', () => {
            for (const newText of [
                'import Diag from "./Diag.svelte";\n',
                '    import Diag from "./Diag.svelte";\n'
            ]) {
                const item = fixImportEdits(importAt(1, 1, newText), view(text), options);
                expect(apply(text, item)).toBe(
                    '<script>\n\timport Diag from "./Diag.svelte";\n\timport B from "./B.svelte";\n</script>\n<Di'
                );
            }
        });

        it('indents the following import lines of a multi-line edit', () => {
            const item = fixImportEdits(
                importAt(1, 1, 'import A from "./A.svelte";\nimport Diag from "./Diag.svelte";\n'),
                view(text),
                options
            );
            expect(apply(text, item)).toBe(
                '<script>\n\timport A from "./A.svelte";\n\timport Diag from "./Diag.svelte";\n\timport B from "./B.svelte";\n</script>\n<Di'
            );
        });

        it('keeps the indentation of a replaced import', () => {
            const item: CompletionItem = {
                label: 'Diag',
                additionalTextEdits: [
                    {
                        range: {
                            start: { line: 1, character: 1 },
                            end: { line: 1, character: 28 }
                        },
                        newText: 'import B, { Diag } from "./B.svelte";'
                    }
                ]
            };
            expect(apply(text, fixImportEdits(item, view(text), options))).toBe(
                '<script>\n\timport B, { Diag } from "./B.svelte";\n</script>\n<Di'
            );
        });
    });

    it('places an import inserted at the end of an existing import line onto a new indented line', () => {
        const onlyImport = '<script lang="ts">\n\timport A from "./A.svelte";\n</script>\n';
        const item1 = fixImportEdits(
            importAt(1, 28, 'import B from "./B.svelte";\n'),
            view(onlyImport),
            options
        );
        expect(apply(onlyImport, item1)).toBe(
            '<script lang="ts">\n\timport A from "./A.svelte";\n\timport B from "./B.svelte";\n</script>\n'
        );

        const unindented =
            '<script lang="ts">\nimport A from "./A.svelte";\nlet x = 1;\n</script>\n';
        const item2 = fixImportEdits(
            importAt(1, 27, 'import B from "./B.svelte";\n'),
            view(unindented),
            options
        );
        expect(apply(unindented, item2)).toBe(
            '<script lang="ts">\nimport A from "./A.svelte";\nimport B from "./B.svelte";\nlet x = 1;\n</script>\n'
        );
    });

    it('keeps edits inside a script and non-import edits', () => {
        const text = '<script>\n\tlet a = 1;\n</script>\n<Di';
        const inside = importAt(0, 8, '\n\timport Diag from "./Diag.svelte";');
        expect(fixImportEdits(inside, view(text), options)).toBe(inside);
        const other = importAt(3, 0, 'x');
        expect(fixImportEdits(other, view(text), options)).toBe(other);
    });
});
