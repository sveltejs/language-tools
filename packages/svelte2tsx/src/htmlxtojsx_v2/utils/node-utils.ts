import { Node } from 'estree-walker';
import MagicString from 'magic-string';
import { BaseDirective } from '../../interfaces';
import { mapGenerated, SpanMapFeature, SpanMapGenerator } from '../../utils/spanMap';

/**
 * A transformation array consists of three types:
 * - string: a generated code that is appended
 * - [number, number]: original code that is included in the transformation as-is
 * - number: a position after which things that should be deleted are moved to the end first
 */
export type TransformationArray = Array<string | [number, number] | number>;

/**
 * Moves or inserts text to the specified end in order.
 * "In order" means that the transformation of the text before
 * the given position reads exactly what was moved/inserted
 * from left to right.
 * After the transformation is done, everything inside the start-end-range that was
 * not moved will be removed. If there's a delete position given, things will be moved
 * to the end first before getting deleted. This may ensure better mappings for auto completion
 * for example.
 * Note: If you need the last char to be mapped so that it follows the previous character,
 * you may need to find a different way because MagicString does not allow us to move a range
 * that goes from `start` to `end` to the `end` position.
 */
export function transform(
    str: MagicString,
    start: number,
    end: number,
    transformations: TransformationArray,
    spanMapGenerator: SpanMapGenerator | undefined,
    sharesEndWithParent = false
) {
    const moves: Array<[number, number]> = [];
    // For a directive ending right before `>`, use its discarded `:` as a move target
    // so we can include `>` in the range. Keep the generated prefix on `<` instead of
    // `>` in that case, since `>` will carry the text following the directive name.
    const directive =
        !sharesEndWithParent &&
        str.original[end - 1] === '>' &&
        transformations.find(
            (t) =>
                Array.isArray(t) &&
                t[1] === end - 1 &&
                t[0] < t[1] &&
                str.original[t[0] - 1] === ':'
        );
    let directiveColon: number | undefined;
    let appendPosition = directive ? start + 1 : end;
    let ignoreNextString = false;
    let deletePos: number | undefined;
    let deleteDest: number | undefined;
    for (let i = 0; i < transformations.length; i++) {
        const transformation = transformations[i];
        if (typeof transformation === 'number') {
            deletePos = moves.length;
            deleteDest = transformation;
        } else if (typeof transformation === 'string') {
            if (!ignoreNextString) {
                str.appendLeft(appendPosition, transformation);
            }
            ignoreNextString = false;
        } else {
            const tStart = transformation[0];
            let tEnd = transformation[1];
            if (tStart === tEnd) {
                // zero-range selection, don't move, it would
                // cause bugs and isn't necessary anyway
                continue;
            }

            if (
                (tEnd < end - 1 || transformation === directive) &&
                // TODO can we somehow make this more performant?
                !transformations.some((t) => typeof t !== 'string' && t[0] === tEnd)
            ) {
                tEnd += 1;
                const next = transformations[i + 1];
                ignoreNextString = typeof next === 'string';
                // Do not append the next string, rather overwrite the next character. This ensures
                // that mappings of the string afterwards are not mapped to a previous character, making
                // mappings of ranges one character too short. If there's no string in the next transformation,
                // completely delete the first character afterwards. This also makes the mapping more correct,
                // so that autocompletion triggered on the last character works correctly.
                const overwrite = typeof next === 'string' ? next : '';
                str.overwrite(tEnd - 1, tEnd, overwrite, { contentOnly: true });
                spanMapGenerator?.ignoreMappingForPosition(tEnd - 1);
            }

            appendPosition = tEnd;
            if (transformation === directive && tEnd === end) {
                // MagicString cannot move a range to its own end. Move the name and
                // an empty `:` in order, then insert the overwritten `>` between them.
                directiveColon = tStart - 1;
                str.overwrite(directiveColon, tStart, '');
                moves.push([tStart, tEnd - 1], [directiveColon, tStart]);
            } else {
                moves.push([tStart, tEnd]);
            }
        }
    }

    deletePos = deletePos ?? moves.length;
    for (let i = 0; i < deletePos; i++) {
        str.move(moves[i][0], moves[i][1], end);
    }

    let removeStart = start;
    const sortedMoves = [...moves].sort((t1, t2) => t1[0] - t2[0]);
    // Remove everything between the transformations up until the end position
    for (const transformation of sortedMoves) {
        if (removeStart < transformation[0]) {
            if (
                deletePos !== moves.length &&
                removeStart > deleteDest &&
                removeStart < end &&
                transformation[0] < end
            ) {
                str.move(removeStart, transformation[0], end);
            }
            if (transformation[0] < end) {
                // Use one space because of hover etc: This will make map deleted characters to the whitespace
                str.overwrite(removeStart, transformation[0], ' ', { contentOnly: true });
            }
        }
        removeStart = transformation[1];
    }

    if (removeStart > end) {
        // Reset the end to the last transformation before the end if there were transformations after the end
        // so we still delete the correct range afterwards
        let idx = sortedMoves.findIndex((m) => m[0] > end) - 1;
        removeStart = sortedMoves[idx]?.[1] ?? end;
    }

    if (directiveColon !== undefined) {
        removeStart = end;
    }
    if (removeStart < end) {
        // Completely delete the first character afterwards. This makes the mapping more correct,
        // so that autocompletion triggered on the last character works correctly.
        str.overwrite(removeStart, removeStart + 1, '', { contentOnly: true });
        removeStart++;
    }
    if (removeStart < end) {
        // Use one space because of hover etc: This will map deleted characters to the whitespace
        if (deletePos !== moves.length && removeStart > deleteDest && removeStart + 1 < end) {
            // Can only move stuff up to the end, not including, else we get a "cannot move inside itself" error
            str.move(removeStart, end - 1, end);
            str.overwrite(removeStart, end - 1, ' ', { contentOnly: true });
            str.overwrite(end - 1, end, '', { contentOnly: true });
        } else {
            str.overwrite(removeStart, end, ' ', { contentOnly: true });
        }
    }

    for (let i = deletePos; i < moves.length; i++) {
        // Can happen when there's not enough space left at the end of an unfininished element/component tag.
        // Better to leave potentially slightly disarranged code than fail loudly
        if (moves[i][1] >= end && moves[i][0] <= end) break;

        str.move(moves[i][0], moves[i][1], end);
    }

    if (directiveColon !== undefined) {
        str.move(end - 1, end, directiveColon);
    }
}

/**
 * Maps whitespace runs between attributes (and between the tag name and closing `>` / `/>`)
 * verbatim inside the generated props/attributes object literal with `SpanMapFeature.Completion`.
 * TS7 needs a mapped span inside `{ ... }` to offer prop/attribute completions on whitespace
 * (e.g. `<Component | />`, `<Component |/>`, `<Component prop={1} | />`), whereas the TS6
 * `overwrite(..., '')` trick produces a zero-length chunk that TS7's span map drops.
 */
export function mapStartTagWhitespace(
    str: MagicString,
    tagNameEnd: number,
    startTagEnd: number,
    isSelfclosing: boolean,
    attributes: Array<{ start: number; end: number }> | undefined,
    spanMapGenerator: SpanMapGenerator | undefined,
    expressionEnd?: number
): string[] {
    if (!spanMapGenerator || spanMapGenerator.declarationMode) {
        return [];
    }
    const original = str.original;
    let contentEnd = startTagEnd;
    if (isSelfclosing && original.slice(contentEnd - 2, contentEnd) === '/>') {
        contentEnd -= 2;
    } else if (original[contentEnd - 1] === '>') {
        contentEnd -= 1;
    }
    if (contentEnd <= tagNameEnd) {
        return [];
    }

    let scanStart = tagNameEnd;
    if (expressionEnd !== undefined && expressionEnd > scanStart && expressionEnd <= contentEnd) {
        scanStart = expressionEnd;
        while (scanStart < contentEnd && !/\s/.test(original[scanStart])) {
            scanStart++;
        }
    }

    const sortedAttrs = (attributes ?? [])
        .filter((attr) => attr.start >= scanStart && attr.end <= contentEnd)
        .sort((a, b) => a.start - b.start);

    const mapped: string[] = [];
    let cursor = scanStart;
    let mappedTrailingGap = false;
    const emitGap = (gapStart: number, gapEnd: number, isTrailing: boolean) => {
        if (gapEnd <= gapStart) {
            return;
        }
        const ws = original.slice(gapStart, gapEnd);
        if (!/^\s+$/.test(ws)) {
            return;
        }
        for (let i = gapStart; i < gapEnd; i++) {
            spanMapGenerator.ignoreMappingForPosition(i);
        }
        mapped.push(spanMapGenerator.mapVerbatim(ws, gapStart, SpanMapFeature.Completion));
        if (isTrailing) {
            mappedTrailingGap = true;
        }
    };

    for (const attr of sortedAttrs) {
        emitGap(cursor, attr.start, false);
        cursor = Math.max(cursor, attr.end);
    }
    emitGap(cursor, contentEnd, true);

    // Avoid a stray Atom on `/` or `>` stealing completion requests at `<Comp prop={1} |/>`
    // (the exclusive end of the trailing mapped whitespace).
    if (mappedTrailingGap && contentEnd < startTagEnd) {
        spanMapGenerator.ignoreMappingForPosition(contentEnd);
    }
    return mapped;
}

/**
 * Surrounds given range with a prefix and suffix. This is benefitial
 * for better mappings in some cases. Example: If we transform `foo` to `"foo"`
 * and if TS underlines the whole `"foo"`, we need to make sure that the quotes
 * are also mapped to the correct positions.
 * Returns the input start/end transformation for convenience.
 */
export function surroundWith(
    str: MagicString,
    [start, end]: [number, number],
    prefix: string,
    suffix: string
): [number, number] {
    if (start + 1 === end) {
        str.overwrite(start, end, `${prefix}${str.original.charAt(start)}${suffix}`, {
            contentOnly: true
        });
    } else {
        str.overwrite(start, start + 1, `${prefix}${str.original.charAt(start)}`, {
            contentOnly: true
        });
        str.overwrite(end - 1, end, `${str.original.charAt(end - 1)}${suffix}`, {
            contentOnly: true
        });
    }
    return [start, end];
}

/**
 * Returns the [start, end] indexes of a directive (action,animation,etc) name.
 * Example: use:foo --> [startOfFoo, endOfFoo]
 */
export function getDirectiveNameStartEndIdx(
    str: MagicString,
    node: BaseDirective
): [number, number] {
    const colonIdx = str.original.indexOf(':', node.start);
    return [colonIdx + 1, colonIdx + 1 + `${node.name}`.length];
}

const directiveMappingFeatures =
    SpanMapFeature.Definition |
    SpanMapFeature.References |
    SpanMapFeature.Rename |
    SpanMapFeature.Completion |
    SpanMapFeature.Hover |
    SpanMapFeature.DocumentHighlights |
    SpanMapFeature.CodeActions |
    SpanMapFeature.SemanticTokens |
    SpanMapFeature.SelectionRanges;

/**
 * `use:action`, `transition:fn`, `animate:fn`: maps the name with the directive features, and the
 * generated `svelteHTML.mapElementTag('div')` argument (returned) to the name, so that errors about
 * the element type land there
 */
export function addDirectiveNameMapping(
    spanMapGenerator: SpanMapGenerator | undefined,
    nameRange: [number, number],
    mapElement: string
): string {
    const [start, end] = nameRange;
    spanMapGenerator?.addSourceSpan(start, end, {
        features: directiveMappingFeatures
    });
    return mapGenerated(spanMapGenerator, mapElement, nameRange);
}

/**
 * Removes characters from the string that are invalid for TS variable names.
 * Careful: This does not check if the leading character
 * is valid (numerical values aren't for example).
 */
export function sanitizePropName(name: string): string {
    return name
        .split('')
        .map((char) => (/[0-9A-Za-z$_]/.test(char) ? char : '_'))
        .join('');
}

export function isShortHandAttribute(attr: Node): boolean {
    return attr.expression.end === attr.end;
}

export function isQuote(str: string): boolean {
    return str === '"' || str === "'";
}

/**
 * Check if there's a member access trailing behind given expression and if yes,
 * bump the position to include it.
 * Usually it's there because of the preprocessing we do before we let Svelte parse the template.
 */
export function withTrailingPropertyAccess(originalText: string, position: number): number {
    let index = position;

    while (index < originalText.length) {
        const char = originalText[index];

        if (!char.trim()) {
            index++;
            continue;
        }

        if (char === '.') {
            return index + 1;
        }

        if (char === '?' && originalText[index + 1] === '.') {
            return index + 2;
        }

        break;
    }

    return position;
}

export function rangeWithTrailingPropertyAccess(
    originalText: string,
    node: { start: number; end: number }
): [start: number, end: number] {
    return [node.start, withTrailingPropertyAccess(originalText, node.end)];
}

export function unwrapTypescriptNode(node: any) {
    while (isTypescriptNode(node)) {
        node = node.expression;
    }
    return node;
}

/**
 * Get the end of the node, excluding the type annotation
 */
export function getEnd(node: any) {
    const unwrapped = unwrapTypescriptNode(node);
    return unwrapped.typeAnnotation?.start ?? unwrapped.end;
}

export function isTypescriptNode(node: any) {
    return (
        node.type === 'TSAsExpression' ||
        node.type === 'TSSatisfiesExpression' ||
        node.type === 'TSNonNullExpression'
    );
}

/**
 * Returns `true` if the given block is implicitly closed, which could be the case in loose parsing mode.
 * E.g.:
 * ```html
 * <div>
 *   {#if x}
 * </div>
 * ```
 * @param end
 * @param block
 * @returns
 */
export function isImplicitlyClosedBlock(end: number, block: Node) {
    return end < (block.children[block.children.length - 1]?.end ?? block.expression.end);
}
