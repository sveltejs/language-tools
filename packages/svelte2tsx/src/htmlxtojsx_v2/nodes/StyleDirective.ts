import MagicString from 'magic-string';
import { StyleDirective } from '../../interfaces';
import { Element } from './Element';

/**
 * style:xx         --->  __sveltets_2_ensureType(String, Number, xx);
 * style:xx={yy}    --->  __sveltets_2_ensureType(String, Number, yy);
 * style:xx="yy"    --->  __sveltets_2_ensureType(String, Number, `yy`);
 * style:xx="a{b}"  --->  __sveltets_2_ensureType(String, Number, `a${b}`);
 */
export function handleStyleDirective(
    str: MagicString,
    style: StyleDirective,
    element: Element
): void {
    const htmlx = str.original;
    const ensureType = '__sveltets_2_ensureType(String, Number, ';
    if (style.value === true || style.value.length === 0) {
        element.appendToStartEnd([
            ensureType,
            [htmlx.indexOf(':', style.start) + 1, style.end],
            ');'
        ]);
        return;
    }

    const first = style.value[0];
    if (style.value.length === 1 && first.type === 'MustacheTag') {
        element.appendToStartEnd([ensureType, [first.start + 1, first.end - 1], ');']);
        return;
    }

    // Even plain text can span multiple lines. handleText strips everything but whitespace.
    for (const n of style.value) {
        if (n.type === 'MustacheTag') {
            str.appendRight(n.start, '$');
        }
    }
    element.appendToStartEnd([
        ensureType + '`',
        [first.start, style.value[style.value.length - 1].end],
        '`);'
    ]);
}
