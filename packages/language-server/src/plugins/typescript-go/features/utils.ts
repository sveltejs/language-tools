import { internalHelpers } from 'svelte2tsx';
import type { tsAst } from '../types';

/**
 * https://github.com/microsoft/typescript-go/blob/2a5e1cf9fe2261f2ad56871a6d2ed12d6ac34083/internal/scanner/scanner.go#L2473
 * TODO: check if it's added to the ast package
 */
export function getStartOfNode(
    tsAstModule: typeof tsAst,
    node: tsAst.Node,
    sourceFile: tsAst.SourceFile
): number {
    if (nodeIsMissing(tsAstModule, node)) {
        return node.pos;
    }

    if (tsAstModule.isJSDoc(node) || node.kind === tsAstModule.SyntaxKind.JSDocText) {
        return tsAstModule.skipTrivia(
            sourceFile.text,
            node.pos,
            /*stopAfterLineBreak*/ false,
            /*stopAtComments*/ true
        );
    }

    return tsAstModule.skipTrivia(
        sourceFile.text,
        node.pos,
        /*stopAfterLineBreak*/ false,
        /*stopAtComments*/ false,
        /*inJSDoc*/ (node.flags & tsAstModule.NodeFlags.JSDoc) !== 0
    );
}

function nodeIsMissing(tsAstModule: typeof tsAst, node: tsAst.Node): boolean {
    return (
        !node ||
        (node.pos === node.end && node.pos >= 0 && node.kind !== tsAstModule.SyntaxKind.EndOfFile)
    );
}

function isRenderFunctionBody(ast: typeof tsAst, node: tsAst.Node | undefined): boolean {
    const fn = node && ast.isBlock(node) ? node.parent : undefined;
    return (
        !!fn &&
        ast.isFunctionDeclaration(fn) &&
        fn.name?.text === internalHelpers.renderName &&
        fn.parent?.kind === ast.SyntaxKind.SourceFile
    );
}

export function isReactiveStatement(
    ast: typeof tsAst,
    node: tsAst.Node | undefined | void | null
): node is tsAst.LabeledStatement {
    if (!node || !ast.isLabeledStatement(node) || node.label.text !== '$') {
        return false;
    }
    const block = node.parent;
    return (
        // function $$render() { $: x2 = __sveltets_2_invalidate(() => x * x) }
        isRenderFunctionBody(ast, block) ||
        // function $$render() { ;() => {$: x, update(); } }
        (!!block &&
            ast.isBlock(block) &&
            !!block.parent &&
            ast.isArrowFunction(block.parent) &&
            !!block.parent.parent &&
            ast.isExpressionStatement(block.parent.parent) &&
            isRenderFunctionBody(ast, block.parent.parent.parent))
    );
}

export function isInReactiveStatement(ast: typeof tsAst, node: tsAst.Node): boolean {
    for (let parent = node.parent; parent; parent = parent.parent) {
        if (isReactiveStatement(ast, parent)) {
            return true;
        }
    }
    return false;
}

export function gatherIdentifiers(
    ast: typeof tsAst,
    node: tsAst.Node,
    dest: tsAst.Identifier[] = []
): tsAst.Identifier[] {
    if (ast.isIdentifier(node)) {
        dest.push(node);
    } else {
        node.forEachChild((child) => {
            gatherIdentifiers(ast, child, dest);
        });
    }
    return dest;
}
