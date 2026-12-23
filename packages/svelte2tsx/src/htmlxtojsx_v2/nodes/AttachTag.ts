import { BaseNode } from '../../interfaces';
import type { SpanMapGenerator } from '../../utils/spanMap';
import { expressionStart, TransformationArray } from '../utils/node-utils';
import { Element } from './Element';
import { InlineComponent } from './InlineComponent';
import { getLeadingCommentTransformation, getTrailingCommentTransformation } from './Comment';

/**
 * {@attach xxx}   --->    [Symbol()]: xxx
 */
export function handleAttachTag(
    original: string,
    tag: BaseNode,
    element: Element | InlineComponent,
    spanMapGenerator?: SpanMapGenerator
): void {
    const transformation = [...getLeadingCommentTransformation(tag), '[Symbol("@attach")]'];
    const value: TransformationArray = [
        [expressionStart(original, tag.expression, spanMapGenerator), tag.expression.end],
        ...getTrailingCommentTransformation(tag)
    ];
    // element.addAttachment(attr);
    if (element instanceof InlineComponent) {
        element.addProp(transformation, value);
    } else {
        element.addAttribute(transformation, value);
    }
}
