import MagicString from 'magic-string';
import { BaseNode } from '../../interfaces';
import { TransformationArray } from '../utils/node-utils';
import { hasTsDirective, SpanMapGenerator } from '../../utils/spanMap';

/**
 * Removes comment altogether as it's unimportant for the output.
 *
 * In content mapper mode, `<!-- @ts-expect-error -->` and `<!-- @ts-ignore -->` become the same
 * TypeScript comment directive, mapped to the HTML comment. Like in TypeScript (and JSX), it's
 * line-based: it applies to the errors on the next line of the template (the template's line
 * structure is kept), not to a whole multi-line element or its children, and an unused
 * `@ts-expect-error` is reported on the HTML comment. Only a comment that ends its line counts: an
 * inline one (`<!-- @ts-ignore --><input ...>`) would apply to the next line instead of its element.
 */
export function handleComment(
    str: MagicString,
    node: BaseNode,
    spanMapGenerator?: SpanMapGenerator
): boolean {
    let replacement = '';
    if (spanMapGenerator && /^[ \t]*(?:\r?\n|$)/.test(str.original.slice(node.end))) {
        const directive = /^\s*@(ts-expect-error|ts-ignore)\b/.exec(node.data ?? '')?.[1];
        if (directive) {
            replacement = spanMapGenerator.mapGenerated(`/* @${directive} */`, [
                node.start,
                node.end
            ]);
        }
    }
    str.overwrite(node.start, node.end, replacement, { contentOnly: true });
    return !!replacement;
}

/**
 * Handles comments that are directly before an element start tag and output them into the generated code as leading comments for the given node.
 * @param str The MagicString instance to operate on
 * @param node The node above which should be searched for a comment
 * @param ast The full Svelte AST
 */
export function handleLeadingStartComment(
    str: MagicString,
    node: BaseNode & { leadingComments?: BaseNode[] },
    ast: BaseNode
): void {
    if (!node.leadingComments?.length) {
        collectLeadingComments(str, node, ast);
    }
    const comments = node.leadingComments;
    if (comments?.length) {
        // Keep this newline on the comment itself so directive checks can follow it.
        str.appendLeft(comments[comments.length - 1].end, '\n');
    }
}

export function handleAttributeDirectives(
    str: MagicString,
    node: BaseNode,
    parent: BaseNode,
    ast: BaseNode
) {
    const source = str.original;
    const inline = source.slice(node.start, node.end).includes('@ts-');
    if (!inline && !hasTsDirective(source, node.start)) return;

    const expression = node.value?.length === 1 ? node.value[0].expression : node.expression;
    // Actions precede properties, and properties precede assignment statements.
    // An inline directive can therefore end up before an earlier attribute or
    // immediately before a child, even when it's not the last attribute.
    const attributes: BaseNode[] = parent.attributes ?? [];
    const end = inline && expression ? expression.end : node.start;
    const last = inline && attributes.length ? attributes[attributes.length - 1] : node;
    if (
        (inline && attributes[0] !== node) ||
        source.slice(end, last.end).includes('\n') ||
        /^\s*\n/.test(source.slice(last.end))
    ) {
        // Properties stay together in the generated object. Don't split off
        // siblings that are still on the directive's source line.
        let trailing = node;
        if (inline && isProperty(node)) {
            const newline = source.indexOf('\n', end);
            for (const sibling of attributes) {
                if (newline !== -1 && sibling.end > newline) break;
                if (sibling.start >= node.end && isProperty(sibling)) trailing = sibling;
            }
        }
        trailing._trailingNewline = true;
    }

    function isProperty(attr: BaseNode) {
        return (
            (attr.type === 'Attribute' && attr.name !== 'slot' && parent.type !== 'Slot') ||
            attr.type === 'Spread' ||
            attr.type === 'AttachTag' ||
            (attr.type === 'EventHandler' && parent.type !== 'InlineComponent')
        );
    }

    // Style uses the full mustache tag, which handles its own comments.
    if (!inline || !expression || node.type === 'Let' || node.type === 'StyleDirective') return;
    recoverExpressionDirective(str, expression, ast, node.type !== 'Spread');
    if (node.type === 'Binding' && expression.type === 'SequenceExpression') {
        recoverExpressionDirective(str, expression.expressions[1], ast, true);
    }
}

// The parser drops the leading comments of a parenthesized expression along
// with the parentheses. Recover them without copying unmatched opening `(`s.
export function recoverExpressionDirective(
    str: MagicString,
    expression: BaseNode,
    ast: BaseNode,
    stripParens: boolean
) {
    const source = str.original;
    if (expression.leadingComments?.length || !hasTsDirective(source, expression.start)) return;
    let start = expression.start;
    while (start > 0 && /[ \t(]/.test(source[start - 1])) start--;
    if (start === expression.start) return;
    collectLeadingComments(str, expression, ast, start);
    if (stripParens && expression.leadingComments?.length) str.remove(start, expression.start);
}

function collectLeadingComments(
    str: MagicString,
    node: BaseNode,
    ast: BaseNode,
    searchEnd = node.start
) {
    const comments = ast._comments ?? [];
    if (!comments.length) {
        return;
    }

    const leadingComments: BaseNode[] = [];

    for (let i = comments.length - 1; i >= 0; i--) {
        const comment = comments[i];

        if (comment.end > searchEnd) {
            continue;
        }

        if (!/^\s*$/.test(str.original.slice(comment.end, searchEnd))) {
            break;
        }

        leadingComments.unshift(comment);
        searchEnd = comment.start;
    }

    if (leadingComments.length) {
        for (const leading of leadingComments) {
            if (
                /\n[ \t]*$/.test(
                    str.original.slice(Math.max(leading.start - 100, 0), leading.start)
                )
            ) {
                leading.newline = true;
            }
        }

        node.leadingComments = leadingComments;
    }
}

/**
 * Handles comments that are directly after the last node inside an element/component start tag
 * and output them into the generated code as trailing comments for the given node.
 */
export function handleTrailingEndComment(
    str: MagicString,
    node: BaseNode & { trailingComments?: BaseNode[] },
    parent: BaseNode,
    ast: BaseNode
): void {
    const comments = ast._comments ?? [];
    const attributes = parent.attributes as BaseNode[] | undefined;

    if (!comments.length || node.trailingComments?.length || !attributes?.length) {
        return;
    }

    if (attributes[attributes.length - 1] !== node) {
        return;
    }

    const tag_end = str.original.indexOf('>', node.end);
    if (tag_end < 0) {
        return;
    }

    const trailingComments: BaseNode[] = [];
    let searchStart = node.end;

    for (const comment of comments) {
        if (comment.start < searchStart) {
            continue;
        }

        if (comment.end > tag_end) {
            break;
        }

        if (!/^\s*$/.test(str.original.slice(searchStart, comment.start))) {
            break;
        }

        trailingComments.push(comment);
        searchStart = comment.end;
    }

    if (!trailingComments.length) {
        return;
    }

    if (!/^\s*\/?\s*$/.test(str.original.slice(searchStart, tag_end))) {
        return;
    }

    for (const trailing of trailingComments) {
        if (
            /\n[ \t]*$/.test(str.original.slice(Math.max(trailing.start - 100, 0), trailing.start))
        ) {
            trailing.newline = true;
        }
    }

    node.trailingComments = trailingComments;
}

export function getLeadingCommentTransformation(
    node: BaseNode & { leadingComments?: BaseNode[] }
): TransformationArray {
    if (!node.leadingComments?.length) {
        return [];
    }

    const transformations: TransformationArray = [];
    for (const comment of node.leadingComments) {
        if (comment.newline) transformations.push('\n');
        transformations.push([comment.start, comment.end]);
    }
    return transformations;
}

export function getTrailingCommentTransformation(
    node: BaseNode & { trailingComments?: BaseNode[] }
): TransformationArray {
    if (!node.trailingComments?.length) {
        return node._trailingNewline ? ['\n'] : [];
    }

    const transformations: TransformationArray = [];
    for (const comment of node.trailingComments) {
        transformations.push(comment.newline ? '\n' : ' ');
        transformations.push([comment.start, comment.end]);
    }
    transformations.push('\n');
    return transformations;
}
