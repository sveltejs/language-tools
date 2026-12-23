import { mapGenerated, SpanMapGenerator } from '../../utils/spanMap';
import MagicString from 'magic-string';
import {
    expressionStart,
    getEnd,
    isTypescriptNode,
    rangeWithTrailingPropertyAccess,
    TransformationArray,
    unwrapTypescriptNode
} from '../utils/node-utils';
import { BaseDirective, BaseNode } from '../../interfaces';
import { Element } from './Element';
import { InlineComponent } from './InlineComponent';
import { surroundWithIgnoreComments } from '../../utils/ignore';
import { SequenceExpression } from 'estree';
import { getLeadingCommentTransformation, getTrailingCommentTransformation } from './Comment';

/**
 * List of binding names that are transformed to sth like `binding = variable`.
 */
const oneWayBindingAttributes: Set<string> = new Set([
    'clientWidth',
    'clientHeight',
    'offsetWidth',
    'offsetHeight',
    'duration',
    'seeking',
    'ended',
    'readyState',
    'naturalWidth',
    'naturalHeight'
]);

/**
 * List of binding names that are transformed to sth like `binding = variable as GeneratedCode`.
 */
const oneWayBindingAttributesNotOnElement: Map<string, string> = new Map([
    ['contentRect', 'DOMRectReadOnly'],
    ['contentBoxSize', 'ResizeObserverSize[]'],
    ['borderBoxSize', 'ResizeObserverSize[]'],
    ['devicePixelContentBoxSize', 'ResizeObserverSize[]'],
    // available on the element, but with a different type
    ['buffered', "import('svelte/elements').SvelteMediaTimeRange[]"],
    ['played', "import('svelte/elements').SvelteMediaTimeRange[]"],
    ['seekable', "import('svelte/elements').SvelteMediaTimeRange[]"]
]);

const supportsBindThis = [
    'InlineComponent',
    'Element',
    'Body',
    'Slot' // only valid for Web Components compile target
];

/**
 * Transform bind:xxx into something that conforms to JS/TS
 */
export function handleBinding(
    str: MagicString,
    attr: BaseDirective,
    parent: BaseNode,
    element: Element | InlineComponent,
    preserveBind: boolean,
    isSvelte5Plus: boolean,
    emitJsDoc: boolean,
    isTsFile: boolean,
    spanMapGenerator?: SpanMapGenerator
): 'statement' | 'property' {
    const isGetSetBinding = attr.expression.type === 'SequenceExpression';
    const [get, set] = isGetSetBinding ? (attr.expression as SequenceExpression).expressions : [];
    const leadingComments = getLeadingCommentTransformation(attr);
    const trailingComments = getTrailingCommentTransformation(attr);

    const range = rangeWithTrailingPropertyAccess(str.original, attr.expression, spanMapGenerator);
    const start = range[0];
    // One-way bindings use the original expression as an assignment target. Keep
    // the comment before the statement, not inside a wrapped left-hand side.
    const assignmentComments: TransformationArray =
        start < attr.expression.start
            ? [...leadingComments, [start, attr.expression.start]]
            : leadingComments;

    // bind this
    if (attr.name === 'this' && supportsBindThis.includes(parent.type)) {
        // bind:this is effectively only works bottom up - the variable is updated by the element, not
        // the other way round. So we check if the instance is assignable to the variable.
        // Note: If the component unmounts (it's inside an if block, or svelte:component this={null},
        // the value becomes null, but we don't add it to the clause because it would introduce
        // worse DX for the 99% use case, and because null !== undefined which others might use to type the declaration.
        if (isGetSetBinding) {
            element.appendToStartEnd([
                ...assignmentComments,
                '(',
                [expressionStart(str.original, set, spanMapGenerator), set.end],
                `)(${element.name});`,
                ...trailingComments
            ]);
        } else {
            appendOneWayBinding(
                attr,
                ` = ${element.name}`,
                element,
                assignmentComments,
                trailingComments
            );
        }
        return 'statement';
    }

    if (!isGetSetBinding) {
        // bind group on input
        if (element instanceof Element && attr.name == 'group' && parent.name == 'input') {
            // add reassignment to force TS to widen the type of the declaration (in case it's never reassigned anywhere else)
            appendOneWayBinding(
                attr,
                ' = __sveltets_2_any(null)',
                element,
                assignmentComments,
                trailingComments
            );
            return 'statement';
        }

        // one way binding
        if (oneWayBindingAttributes.has(attr.name) && element instanceof Element) {
            appendOneWayBinding(
                attr,
                `= ${element.name}.${attr.name}`,
                element,
                assignmentComments,
                trailingComments
            );
            return 'statement';
        }

        // one way binding whose property is not on the element
        if (oneWayBindingAttributesNotOnElement.has(attr.name) && element instanceof Element) {
            const useTypescriptSyntax = isTsFile || !emitJsDoc;
            const bindingType = oneWayBindingAttributesNotOnElement.get(attr.name)!;
            const bindingValue = useTypescriptSyntax
                ? `null as ${bindingType}`
                : `/** @type {${bindingType}} */ (null)`;
            const unwrapped = unwrapTypescriptNode(attr.expression);
            element.appendToStartEnd([
                ...assignmentComments,
                [unwrapped.start, getEnd(unwrapped)],
                `= ${surroundWithIgnoreComments(bindingValue)};`,
                ...trailingComments
            ]);
            return 'statement';
        }

        // add reassignment to force TS to widen the type of the declaration (in case it's never reassigned anywhere else)
        const unwrapped = unwrapTypescriptNode(attr.expression);
        const expressionStr = str.original.substring(unwrapped.start, getEnd(unwrapped));
        element.appendToStartEnd([
            surroundWithIgnoreComments(`() => ${expressionStr} = __sveltets_2_any(null);`)
        ]);
    }

    // other bindings which are transformed to normal attributes/props
    const isShorthand = attr.expression.start === attr.start + 'bind:'.length;
    let name: TransformationArray;
    if (preserveBind && element instanceof Element) {
        // HTML typings - preserve the bind: prefix
        if (isShorthand) {
            const withQuote = mapGenerated(
                spanMapGenerator,
                `"${str.original.substring(attr.start, attr.end)}"`,
                [attr.start, attr.end]
            );
            name = [...leadingComments, withQuote];
        } else {
            const endIndex = str.original.lastIndexOf('=', start);
            name = [...leadingComments, [attr.start, endIndex], '"'];
            str.overwrite(attr.start, attr.start + 1, '"' + str.original.charAt(attr.start), {
                contentOnly: true
            });
            spanMapGenerator?.addSourceSpan(attr.start, endIndex);
        }
    } else {
        // Other typings - remove the bind: prefix
        name = isShorthand
            ? [...leadingComments, [attr.expression.start, attr.expression.end]]
            : [
                  ...leadingComments,
                  [attr.start + 'bind:'.length, str.original.lastIndexOf('=', start)]
              ];
    }

    const value: TransformationArray | undefined =
        isShorthand && !(preserveBind && element instanceof Element)
            ? undefined
            : isGetSetBinding
              ? [
                    '__sveltets_2_get_set_binding(',
                    // Keep only the leading trivia of the sequence. A parenthesized
                    // getter starts after `(` and its range excludes the closing `)`.
                    [start, attr.expression.start],
                    [get.start, get.end],
                    ',',
                    rangeWithTrailingPropertyAccess(str.original, set, spanMapGenerator),
                    ')',
                    ...trailingComments
                ]
              : [range, ...trailingComments];

    if (!value) {
        name.push(...trailingComments);
    }

    if (isSvelte5Plus && element instanceof InlineComponent) {
        const bindings = `${element.name}.$$bindings`;
        const range: [number, number] = [attr.start, attr.end];
        if (spanMapGenerator && !spanMapGenerator.declarationMode) {
            // Only the generated check is inverted, never the user's prop value above.
            const name = JSON.stringify(attr.name);
            element.appendToStartEnd([
                spanMapGenerator.expectDiagnostic(
                    `__sveltets_2_notBindable(${bindings})(${name})();`,
                    `${bindings} = ${name};`,
                    range,
                    {
                        code: 1001,
                        messageText: `Cannot bind to '${attr.name}'. Only props declared with $bindable() in the child component can be bound.`
                    }
                )
            ]);
        } else {
            element.appendToStartEnd([
                `${mapGenerated(spanMapGenerator, bindings, range)} = '${attr.name}';`
            ]);
        }
    }

    if (element instanceof Element) {
        element.addAttribute(name, value);
    } else {
        element.addProp(name, value);
    }
    return 'property';
}

function appendOneWayBinding(
    attr: BaseDirective,
    assignment: string,
    element: Element | InlineComponent,
    leadingComments: TransformationArray,
    trailingComments: TransformationArray
) {
    const expression = attr.expression;
    const unwrapped = unwrapTypescriptNode(expression);
    const end = getEnd(unwrapped);
    const hasTypeAnnotation = expression.typeAnnotation || isTypescriptNode(expression);
    const array: TransformationArray = [...leadingComments, [unwrapped.start, end]];
    if (hasTypeAnnotation && unwrapped.start > expression.start) {
        const match = assignment.match(/^(\s*=\s*)(.*)$/);
        if (match) {
            array.push(match[1], [expression.start, unwrapped.start], match[2]);
        } else {
            array.push(assignment);
        }
    } else {
        array.push(assignment + (hasTypeAnnotation ? '' : ';'));
    }
    if (hasTypeAnnotation) {
        array.push([end, expression.end], ';');
    }
    array.push(...trailingComments);
    element.appendToStartEnd(array);
}
