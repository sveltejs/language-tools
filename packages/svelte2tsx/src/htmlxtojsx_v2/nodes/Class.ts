import MagicString from 'magic-string';
import { BaseDirective } from '../../interfaces';
import { rangeWithTrailingPropertyAccess } from '../utils/node-utils';
import { Element } from './Element';
import type { SpanMapGenerator } from '../../utils/spanMap';

/**
 * class:xx={yyy}   --->   yyy;
 */
export function handleClassDirective(
    str: MagicString,
    attr: BaseDirective,
    element: Element,
    spanMapGenerator?: SpanMapGenerator
): void {
    element.appendToStartEnd([
        rangeWithTrailingPropertyAccess(str.original, attr.expression, spanMapGenerator),
        ';'
    ]);
}
