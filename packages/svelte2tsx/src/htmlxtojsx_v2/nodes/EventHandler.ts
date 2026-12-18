import MagicString from 'magic-string';
import { BaseDirective } from '../../interfaces';
import {
    rangeWithTrailingPropertyAccess,
    surroundWith,
    TransformationArray
} from '../utils/node-utils';
import { Element } from './Element';
import { InlineComponent } from './InlineComponent';
import { getLeadingCommentTransformation, getTrailingCommentTransformation } from './Comment';
import { mapGenerated, SpanMapFeature, SpanMapGenerator } from '../../utils/spanMap';

const eventNameFeatures =
    SpanMapFeature.Definition |
    SpanMapFeature.Hover |
    SpanMapFeature.References |
    SpanMapFeature.Completion;

const componentNameFeatures = eventNameFeatures | SpanMapFeature.Rename;

/**
 * Transform on:xxx={yyy}
 * - For DOM elements: ---> onxxx: yyy,
 * - For Svelte components/special elements: ---> componentInstance.$on("xxx", yyy)}
 */
export function handleEventHandler(
    str: MagicString,
    attr: BaseDirective,
    element: Element | InlineComponent,
    spanMapGenerator: SpanMapGenerator | undefined
): void {
    const nameStart = str.original.indexOf(':', attr.start) + 1;
    // If there's no expression, it's event bubbling (on:click)
    const nameEnd = nameStart + attr.name.length;
    const leadingComments = getLeadingCommentTransformation(attr);
    const trailingComments = getTrailingCommentTransformation(attr);
    spanMapGenerator?.addSourceSpan(nameStart, nameEnd);
    // Quote event names because they can contain invalid property characters.
    const prefix = mapGenerated(
        spanMapGenerator,
        element instanceof Element ? '"on:' : '"',
        [nameStart, nameStart],
        element instanceof InlineComponent ? componentNameFeatures : eventNameFeatures
    );
    // Map `>` to the closing quote so completion at `on:tou|>` lands inside
    // the string (`"on:tou|"`). In an unfinished tag keep the quote on the name.
    const atTagEnd = nameEnd + 1 === element.startTagEnd && str.original[nameEnd] === '>';
    const name: TransformationArray = [
        surroundWith(str, [nameStart, nameEnd], prefix, atTagEnd ? '' : '"')
    ];
    if (atTagEnd) name.push('"');

    if (element instanceof Element) {
        element.addAttribute(
            [...leadingComments, ...name],
            attr.expression
                ? [
                      rangeWithTrailingPropertyAccess(str.original, attr.expression),
                      ...trailingComments
                  ]
                : ['undefined', ...trailingComments],
            `on:${attr.name}`
        );
    } else {
        element.addEvent(
            name,
            attr.expression
                ? rangeWithTrailingPropertyAccess(str.original, attr.expression)
                : undefined,
            leadingComments,
            trailingComments
        );
    }
}
