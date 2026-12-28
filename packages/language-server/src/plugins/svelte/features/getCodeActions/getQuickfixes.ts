import { BaseNode, walk } from 'estree-walker';
import { EOL } from 'os';
// @ts-ignore
import { TemplateNode } from 'svelte/types/compiler/interfaces';
import {
    CodeAction,
    CodeActionKind,
    Diagnostic,
    DiagnosticSeverity,
    OptionalVersionedTextDocumentIdentifier,
    Position,
    TextDocumentEdit,
    TextEdit
} from 'vscode-languageserver';
import {
    getLineOffsets,
    mapObjWithRangeToOriginal,
    offsetAt,
    positionAt
} from '../../../../lib/documents';
import { getIndent, pathToUrl } from '../../../../utils';
import {
    ITranspiledSvelteDocument,
    SvelteCompileResult,
    SvelteDocument
} from '../../SvelteDocument';
import type ts from 'typescript';
// estree does not have start/end in their public Node interface,
// but the AST returned by svelte/compiler does. Type as any as a workaround.
type Node = any;

type Ast = SvelteCompileResult['ast'];

/**
 * Get applicable quick fixes.
 */
export async function getQuickfixActions(
    svelteDoc: SvelteDocument,
    svelteDiagnostics: Diagnostic[]
): Promise<CodeAction[]> {
    const textDocument = OptionalVersionedTextDocumentIdentifier.create(
        pathToUrl(svelteDoc.getFilePath()),
        null
    );

    const { ast, warnings } = await svelteDoc.getCompiled();
    const transpiled = await svelteDoc.getTranspiled();
    const content = transpiled.getText();
    const lineOffsets = getLineOffsets(content);

    const codeActions: CodeAction[] = [];

    const stateDiagnostics = svelteDiagnostics.filter((d) => d.code === 'non_reactive_update');
    if (stateDiagnostics.length) {
        codeActions.push(
            ...getAddStateActions(textDocument, svelteDoc, transpiled, warnings, stateDiagnostics)
        );
    }

    for (const diagnostic of svelteDiagnostics) {
        codeActions.push(
            ...(await createQuickfixActions(
                textDocument,
                transpiled,
                content,
                lineOffsets,
                ast,
                diagnostic
            ))
        );
    }

    return codeActions;
}

function getAddStateActions(
    textDocument: OptionalVersionedTextDocumentIdentifier,
    svelteDoc: SvelteDocument,
    transpiled: ITranspiledSvelteDocument,
    warnings: SvelteCompileResult['warnings'],
    diagnostics: Diagnostic[]
): CodeAction[] {
    const { script } = svelteDoc;
    if (!script) {
        return [];
    }

    // The client may only send the diagnostic at the cursor. Use the compiler's
    // warnings for the file-wide fix, mapping them back to the original script.
    const flagged = new Set<number>();
    for (const { code, start } of warnings) {
        if (code === 'non_reactive_update' && start) {
            const position = transpiled.getOriginalPosition(
                Position.create(start.line - 1, start.column)
            );
            flagged.add(svelteDoc.offsetAt(position));
        }
    }

    const selected = new Set(diagnostics.map((d) => svelteDoc.offsetAt(d.range.start)));

    // Keep TypeScript out of the TS7 diagnostics path. TypeScript 7 itself
    // doesn't expose the JS compiler API.
    const compiler: typeof ts = require('typescript');
    if (typeof compiler.createSourceFile !== 'function') {
        return [];
    }

    // The compiled AST can omit type assertions and parentheses around initializers.
    const source = compiler.createSourceFile(
        'script.ts',
        script.content,
        compiler.ScriptTarget.Latest
    );
    const text = svelteDoc.getText();
    const offsets = getLineOffsets(text);
    const at = (pos: number) => positionAt(script.start + pos, text, offsets);
    const action = (title: string, edits: TextEdit[]) =>
        CodeAction.create(
            title,
            { documentChanges: [TextDocumentEdit.create(textDocument, edits)] },
            CodeActionKind.QuickFix
        );

    const actions: CodeAction[] = [];
    const fixes: TextEdit[][] = [];
    for (const [index, statement] of source.statements.entries()) {
        if (
            !compiler.isVariableStatement(statement) ||
            !(statement.declarationList.flags & compiler.NodeFlags.Let)
        ) {
            continue;
        }

        for (const declaration of statement.declarationList.declarations) {
            const start = script.start + declaration.name.getStart(source);
            if (
                !flagged.has(start) ||
                !compiler.isIdentifier(declaration.name) ||
                declaration.exclamationToken
            ) {
                continue;
            }

            const { initializer } = declaration;
            let edits: TextEdit[];
            if (initializer) {
                edits = [
                    TextEdit.insert(at(initializer.getStart(source)), '$state('),
                    TextEdit.insert(at(initializer.end), ')')
                ];
            } else {
                // After adding an initializer, a following expression like `[1].map(...)`
                // could become part of it if the declaration omitted the semicolon.
                const next = source.statements[index + 1];
                const terminate =
                    declaration.end === statement.end &&
                    next &&
                    compiler.isExpressionStatement(next);
                edits = [
                    TextEdit.insert(at(declaration.end), terminate ? ' = $state();' : ' = $state()')
                ];
            }

            fixes.push(edits);
            if (selected.has(start)) {
                actions.push(action('(svelte) Add $state(...)', edits));
            }
        }
    }

    if (actions.length && fixes.length > 1 && fixes.length === flagged.size) {
        actions.push(action('(svelte) Add $state(...) for all', fixes.flat()));
    }
    return actions;
}

async function createQuickfixActions(
    textDocument: OptionalVersionedTextDocumentIdentifier,
    transpiled: ITranspiledSvelteDocument,
    content: string,
    lineOffsets: number[],
    ast: Ast,
    diagnostic: Diagnostic
): Promise<CodeAction[]> {
    const {
        range: { start, end }
    } = diagnostic;
    const generatedStart = transpiled.getGeneratedPosition(start);
    const generatedEnd = transpiled.getGeneratedPosition(end);
    const diagnosticStartOffset = offsetAt(generatedStart, content, lineOffsets);
    const diagnosticEndOffset = offsetAt(generatedEnd, content, lineOffsets);
    const offsetRange: ts.TextRange = {
        pos: diagnosticStartOffset,
        end: diagnosticEndOffset
    };
    const { html, instance, module } = ast;
    const tree = [instance, module, html].find((part) => {
        return (
            part &&
            part.start !== null &&
            part.end !== null &&
            offsetRange.pos >= part.start &&
            offsetRange.pos <= part.end &&
            offsetRange.end <= part.end &&
            offsetRange.end >= part.start
        );
    });

    const node = findTagForRange(tree!, offsetRange, tree === html);

    const codeActions: CodeAction[] = [];

    if (diagnostic.code == 'security-anchor-rel-noreferrer') {
        codeActions.push(
            createSvelteAnchorMissingAttributeQuickfixAction(
                textDocument,
                transpiled,
                content,
                lineOffsets,
                node
            )
        );
    }

    codeActions.push(
        createSvelteIgnoreQuickfixAction(
            textDocument,
            transpiled,
            content,
            lineOffsets,
            node,
            diagnostic,
            tree === html
        )
    );

    return codeActions;
}
function createSvelteAnchorMissingAttributeQuickfixAction(
    textDocument: OptionalVersionedTextDocumentIdentifier,
    transpiled: ITranspiledSvelteDocument,
    content: string,
    lineOffsets: number[],
    node: Node
): CodeAction {
    // Assert non-null because the node target attribute is required for 'security-anchor-rel-noreferrer'
    const targetAttribute = node.attributes.find((i: any) => i.name == 'target')!;
    const relAttribute = node.attributes.find((i: any) => i.name == 'rel');

    const codeActionTextEdit = relAttribute
        ? TextEdit.insert(positionAt(relAttribute.end - 1, content, lineOffsets), ' noreferrer')
        : TextEdit.insert(
              positionAt(targetAttribute.end, content, lineOffsets),
              ' rel="noreferrer"'
          );

    return CodeAction.create(
        '(svelte) Add missing attribute rel="noreferrer"',
        {
            documentChanges: [
                TextDocumentEdit.create(textDocument, [
                    mapObjWithRangeToOriginal(transpiled, codeActionTextEdit)
                ])
            ]
        },
        CodeActionKind.QuickFix
    );
}

function createSvelteIgnoreQuickfixAction(
    textDocument: OptionalVersionedTextDocumentIdentifier,
    transpiled: ITranspiledSvelteDocument,
    content: string,
    lineOffsets: number[],
    node: Node,
    diagnostic: Diagnostic,
    isHtml: boolean
): CodeAction {
    return CodeAction.create(
        getCodeActionTitle(diagnostic),
        {
            documentChanges: [
                TextDocumentEdit.create(textDocument, [
                    getSvelteIgnoreEdit(transpiled, content, lineOffsets, node, diagnostic, isHtml)
                ])
            ]
        },
        CodeActionKind.QuickFix
    );
}

function getCodeActionTitle(diagnostic: Diagnostic) {
    // make it distinguishable with eslint's code action
    return `(svelte) Disable ${diagnostic.code} for this line`;
}

/**
 * Whether or not the given diagnostic can be ignored via a
 * <!-- svelte-ignore <code> -->
 */
export function isIgnorableSvelteDiagnostic(diagnostic: Diagnostic) {
    const { source, severity, code } = diagnostic;
    return (
        code &&
        !nonIgnorableWarnings.includes(<string>code) &&
        source === 'svelte' &&
        severity !== DiagnosticSeverity.Error
    );
}
const nonIgnorableWarnings = [
    'missing-custom-element-compile-options',
    'unused-export-let',
    'css-unused-selector'
];

function getSvelteIgnoreEdit(
    transpiled: ITranspiledSvelteDocument,
    content: string,
    lineOffsets: number[],
    node: Node,
    diagnostic: Diagnostic,
    isHtml: boolean
) {
    const { code } = diagnostic;

    const nodeStartPosition = positionAt(node.start, content, lineOffsets);
    const nodeLineStart = offsetAt(
        {
            line: nodeStartPosition.line,
            character: 0
        },
        content,
        lineOffsets
    );
    const afterStartLineStart = content.slice(nodeLineStart);
    const indent = getIndent(afterStartLineStart);

    // TODO: Make all code action's new line consistent
    let ignore = `${indent}// svelte-ignore ${code}${EOL}`;
    if (isHtml) {
        ignore = `${indent}<!-- svelte-ignore ${code} -->${EOL}`;
    }
    const position = Position.create(nodeStartPosition.line, 0);

    return mapObjWithRangeToOriginal(transpiled, TextEdit.insert(position, ignore));
}

const elementOrComponent = ['Component', 'Element', 'InlineComponent'];

function findTagForRange(ast: BaseNode, range: ts.TextRange, isHtml: boolean) {
    let nearest: BaseNode = ast;

    walk(ast, {
        enter(node, parent) {
            if (isHtml) {
                const { type } = node;
                const isBlock = 'block' in node || node.type.toLowerCase().includes('block');
                const isFragment = type === 'Fragment';
                const keepLooking = isFragment || elementOrComponent.includes(type) || isBlock;
                if (!keepLooking) {
                    this.skip();
                    return;
                }
            }

            if (within(node, range) && parent === nearest) {
                nearest = node;
            }
        }
    });

    return nearest;
}

function within(node: Node, range: ts.TextRange) {
    return node.end >= range.end && node.start <= range.pos;
}
