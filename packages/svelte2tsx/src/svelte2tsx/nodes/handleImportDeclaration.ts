import MagicString from 'magic-string';
import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { SpanMapFeature, SpanMapGenerator } from '../../utils/spanMap';
import { nextLineOrNonWhitespace } from '../utils/tsAst';

export function moveAllInstanceImports(
    ts: TsFacade,
    tsAst: ts.SourceFile,
    astOffset: number,
    hasModuleScript: boolean,
    scriptStart: number,
    str: MagicString,
    scriptContentEnd?: number,
    spanMapGenerator?: SpanMapGenerator
) {
    let prepend = hasModuleScript ? '\n\n' : '\n';
    const pending: Array<ts.ImportDeclaration | ts.ImportEqualsDeclaration> = [];
    let lastMovedEnd: number | undefined;
    const adjustSpanMap = spanMapGenerator && !spanMapGenerator.declarationMode;

    for (const statement of tsAst.statements) {
        if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
            pending.push(statement);
            continue;
        }
        if (pending.length) {
            lastMovedEnd = moveImportGroup(
                ts,
                pending,
                str,
                astOffset,
                scriptStart,
                prepend,
                adjustSpanMap ? spanMapGenerator : undefined
            );
            pending.length = 0;
            prepend = '\n';
        }
    }
    if (pending.length) {
        lastMovedEnd = moveImportGroup(
            ts,
            pending,
            str,
            astOffset,
            scriptStart,
            prepend,
            adjustSpanMap ? spanMapGenerator : undefined
        );
        pending.length = 0;
    }

    if (lastMovedEnd != undefined) {
        const charBefore = str.original.charCodeAt(lastMovedEnd - 1);
        if (charBefore !== 10 /*\n*/) {
            str.appendLeft(lastMovedEnd, '\n');
        }
        if (adjustSpanMap) {
            anchorPostImportPosition(str, lastMovedEnd, scriptContentEnd, spanMapGenerator);
        }
    }
}

/**
 * TS7 rejects JSDoc imports inside $$render, and drops them during declaration emit.
 * (TS6 treats them as if they were at the top level of the file.)
 */
export function moveJsDocImports(
    ts: TsFacade,
    tsAst: ts.SourceFile,
    astOffset: number,
    scriptStart: number,
    str: MagicString,
    spanMapGenerator?: SpanMapGenerator
) {
    let hasImports = false;
    const moved: [number, number][] = [];

    // getJSDocTags only sees the last block. Move just the import tags so that
    // other tags (e.g. @type) stay attached to the original declaration.
    const move = (root: ts.Node) => {
        // `/** .. */ (a).b()`: the comment belongs to the parenthesized expression, not the statement
        let node: ts.Node & { jsDoc?: ts.NodeArray<ts.JSDoc> } = root;
        while (!node.jsDoc) {
            node = ts.forEachChild(node, (child) => child);
            if (node?.pos !== root.pos) return;
        }
        for (const doc of node.jsDoc) {
            for (const tag of doc.tags ?? []) {
                if (tag.kind === ts.SyntaxKind.JSDocImportTag) {
                    const start = astOffset + tag.pos;
                    const end = astOffset + tag.end;
                    moved.push([start, end]);

                    const directive =
                        doc.tags.length === 1
                            ? precedingDirective(str.original, astOffset, start)
                            : undefined;
                    if (directive !== undefined) {
                        // Keep the script-start insertion point for snippets and store declarations.
                        const from = Math.max(directive, astOffset + 1);
                        if (from !== directive) {
                            str.overwrite(directive, from, ' ', { contentOnly: true });
                        }
                        str.appendRight(from, '\n' + str.original.slice(directive, from));
                        str.appendLeft(astOffset + doc.end, '\n');
                        str.move(from, astOffset + doc.end, scriptStart + 1);
                    } else {
                        str.appendRight(start, '\n/** ');
                        str.appendLeft(end, ' */\n');
                        str.move(start, end, scriptStart + 1);
                    }
                }
            }
        }
    };

    for (const node of [...tsAst.statements, tsAst.endOfFileToken]) {
        // Leading comments on regular imports already moved with them.
        if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
            hasImports = true;
            continue;
        }
        move(node);
        // `let a, /** @import .. */ b`: the comment belongs to the declaration of `b`
        if (ts.isVariableStatement(node)) {
            node.declarationList.declarations.forEach(move);
        }
    }

    // Without regular imports, TS7 maps the position of new auto-imports to the next verbatim segment.
    // That would be inside the user's comment, so put the first character of the script before it.
    if (moved.length && !hasImports && spanMapGenerator && !spanMapGenerator.declarationMode) {
        const first = String.fromCodePoint(str.original.codePointAt(astOffset));
        str.appendLeft(scriptStart + 1, `/*${spanMapGenerator.mapVerbatim(first, astOffset)}*/`);
    }
    return moved;
}

/** A suppression on the line directly above a standalone JSDoc import. */
function precedingDirective(source: string, astOffset: number, start: number) {
    const newline = source.lastIndexOf('\n', start - 1);
    if (newline < astOffset || source.slice(newline + 1, start).trim() !== '/**') return;
    const prev = Math.max(astOffset, source.lastIndexOf('\n', newline - 1) + 1);
    const line = source.slice(prev, newline).trim();
    if (
        /^\/\/\/?\s*@ts-(?:expect-error|ignore)\b/.test(line) ||
        (/^\/\*+\s*@ts-(?:expect-error|ignore)\b/.test(line) &&
            line.indexOf('*/') === line.length - 2)
    ) {
        return prev;
    }
}

function moveImportGroup(
    ts: TsFacade,
    imports: Array<ts.ImportDeclaration | ts.ImportEqualsDeclaration>,
    str: MagicString,
    astOffset: number,
    scriptStart: number,
    prependStr: string,
    spanMapGenerator: SpanMapGenerator | undefined
) {
    // Starting from the start line of the import or its leading comment
    // Avoid moving the astOffset so that the $store declaration and snippet won't move with it.
    const start = nextLineOrNonWhitespace(ts, str.original, imports[0].pos + astOffset);

    if (prependStr) {
        str.appendRight(start, prependStr);
    }

    // TS7 rejects auto-imports inserted at `start` if another segment in `$$render()` ends at
    // `start` in original coordinates (e.g. the `\n` right after `<script>` or a preceding
    // statement's trailing `\n`). Drop that single separator character's mapping so `start` is
    // unambiguous.
    if (spanMapGenerator && start > astOffset && /[\r\n \t;]/.test(str.original[start - 1])) {
        spanMapGenerator.ignoreMappingForPosition(start - 1);
    }

    // Next auto-import is inserted here. Remove import also ends with here.
    const end = nextLineOrNonWhitespace(
        ts,
        str.original,
        imports[imports.length - 1].end + astOffset
    );
    str.move(start, end, scriptStart + 1);
    return end;
}

/**
 * TS7 inserts new auto-imports that sort after the last existing import at the start of the line
 * immediately following `lastMovedEnd` (right before `function $$render()`). In TS7's span map,
 * the exclusive end of a non-last `Verbatim` segment does not map cleanly unless a `Verbatim`
 * segment starts there. Emit a `SpanMapFeature.None` verbatim whitespace anchor at `lastMovedEnd`
 * so TS7 can map the insertion edit back into `<script>` without affecting any cursor features.
 */
function anchorPostImportPosition(
    str: MagicString,
    lastMovedEnd: number,
    scriptContentEnd: number | undefined,
    spanMapGenerator: SpanMapGenerator
) {
    const original = str.original;
    const endedWithNewline = original.charCodeAt(lastMovedEnd - 1) === 10; /*\n*/

    // Best case: the next line in `<script>` starts with whitespace (indentation or a blank line).
    // Moving that single whitespace unit to the post-import line keeps the virtual and original
    // spans contiguous and makes TS7 insert directly at column 0 of the next line.
    if (
        endedWithNewline &&
        scriptContentEnd !== undefined &&
        lastMovedEnd < scriptContentEnd &&
        /[ \t\r\n]/.test(original[lastMovedEnd])
    ) {
        const len =
            original.charCodeAt(lastMovedEnd) === 13 /*\r*/ &&
            original.charCodeAt(lastMovedEnd + 1) === 10 /*\n*/
                ? 2
                : 1;
        for (let i = 0; i < len; i++) {
            spanMapGenerator.ignoreMappingForPosition(lastMovedEnd + i);
        }
        const ws = original.slice(lastMovedEnd, lastMovedEnd + len);
        str.appendLeft(
            lastMovedEnd,
            spanMapGenerator.mapVerbatim(ws, lastMovedEnd, SpanMapFeature.None)
        );
        return;
    }

    // Fallback when the line after the last import has no leading whitespace (unindented code or
    // `</script>`): leave the import's trailing line break unmapped and emit a verbatim copy of it
    // on the next virtual line. TS7 inserts right before that line break in the original file.
    if (endedWithNewline) {
        const nlLen = original.charCodeAt(lastMovedEnd - 2) === 13 /*\r*/ ? 2 : 1;
        const nlOrig = lastMovedEnd - nlLen;
        for (let i = 0; i < nlLen; i++) {
            spanMapGenerator.ignoreMappingForPosition(nlOrig + i);
        }
        const nl = original.slice(nlOrig, lastMovedEnd);
        str.appendLeft(lastMovedEnd, spanMapGenerator.mapVerbatim(nl, nlOrig, SpanMapFeature.None));
    }
}
