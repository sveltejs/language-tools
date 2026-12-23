import assert from 'assert';

/**
 * Checks what TypeScript 7 checks for a content mapper's span map and diagnostic directives
 * (independent of svelte2tsx's own validation):
 * - segments sorted, non-overlapping, non-empty and in bounds; `Verbatim` text identical on both sides
 * - no segment boundary between the two code units of a surrogate pair (an emoji)
 * - directives in bounds, sorted and non-overlapping, with valid policies and diagnostic indices
 * - no marker comments left in the output
 * - the Formatting feature off for every segment (svelte2tsx's own rule)
 */
export function assertValidSpanMap(
    original: string,
    result: {
        code: string;
        spanMappings: SpanMapping[];
        diagnosticDirectives?: {
            directives: Directive[];
            unusedExpectDirectiveDiagnostics: unknown[];
        };
        spanMapIssues?: string[];
    }
) {
    const { code, spanMappings } = result;
    assert.deepStrictEqual(result.spanMapIssues, undefined, 'svelte2tsx dropped invalid parts');
    assert.ok(!/\/\*Ω+#\d+Ω\*\//.test(code), 'span map markers must be stripped');

    let previousEnd = 0;
    for (const mapping of spanMappings) {
        const [virtualStart, virtualLength, originalStart, originalLength, kind, features] =
            mapping;
        const message = `invalid segment ${JSON.stringify(mapping)}`;
        assert.ok(
            [virtualStart, virtualLength, originalStart, originalLength].every(
                (n) => Number.isInteger(n) && n >= 0
            ),
            message
        );
        assert.ok(virtualLength > 0, `${message}: empty`);
        assert.ok(virtualStart >= previousEnd, `${message}: unsorted or overlapping`);
        assert.ok(virtualStart + virtualLength <= code.length, `${message}: out of bounds`);
        assert.ok(originalStart + originalLength <= original.length, `${message}: out of bounds`);
        for (const [text, offset] of [
            [code, virtualStart],
            [code, virtualStart + virtualLength],
            [original, originalStart],
            [original, originalStart + originalLength]
        ] as const) {
            assert.ok(!splitsSurrogatePair(text, offset), `${message}: splits a surrogate pair`);
        }
        assert.ok([0, 1, 2].includes(kind), `${message}: kind`);
        assert.ok(
            features === undefined || (features >= 0 && features < 1 << 20),
            `${message}: features`
        );
        // Formatting (1 << 11) is off for every span: TS7 must not format Svelte files through the
        // virtual code (`SpanMapGenerator.generate`)
        assert.ok(
            features !== undefined && !(features & (1 << 11)),
            `${message}: formatting enabled`
        );
        if (kind === 0) {
            assert.strictEqual(
                code.slice(virtualStart, virtualStart + virtualLength),
                original.slice(originalStart, originalStart + originalLength),
                'Verbatim spans must have the same generated and original text'
            );
        }
        previousEnd = virtualStart + virtualLength;
    }

    previousEnd = 0;
    for (const directive of result.diagnosticDirectives?.directives ?? []) {
        const [originalStart, originalLength, virtualStart, virtualEnd, policy, index] = directive;
        const message = `invalid directive ${JSON.stringify(directive)}`;
        assert.ok(
            [originalStart, originalLength, virtualStart, virtualEnd].every(
                (n) => Number.isInteger(n) && n >= 0
            ),
            message
        );
        assert.ok(originalStart + originalLength <= original.length, `${message}: out of bounds`);
        assert.ok(virtualStart < virtualEnd && virtualEnd <= code.length, `${message}: range`);
        assert.ok(virtualStart >= previousEnd, `${message}: unsorted or overlapping`);
        if (policy === 1) {
            assert.ok(
                index !== undefined &&
                    Number.isInteger(index) &&
                    index >= 0 &&
                    index < result.diagnosticDirectives!.unusedExpectDirectiveDiagnostics.length,
                `${message}: index`
            );
        } else {
            assert.strictEqual(policy, 0, `${message}: policy`);
            assert.strictEqual(index, undefined, `${message}: index`);
        }
        previousEnd = virtualEnd;
    }
}

function splitsSurrogatePair(text: string, offset: number) {
    const high = text.charCodeAt(offset - 1);
    const low = text.charCodeAt(offset);
    return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

const IGNORE_END = '/*Ωignore_endΩ*/';

/**
 * Each position inside an ignore region (TS6's `isInGeneratedCode`, outermost regions) is
 * covered by an `Ignore` directive, except for inverted store checks (in declaration mode,
 * the argument of the original store lookup instead). So is the `$` of each top-level `$:`
 * statement (at a line start, or right after the `;() => {` svelte2tsx wraps blocks with).
 * Nothing else is covered.
 */
export function assertDirectivesCoverIgnoreRegions(
    code: string,
    directives: Directive[] | undefined,
    declarationMode = false
) {
    const expected = new Uint8Array(code.length);
    let depth = 0;
    let start = 0;
    for (const match of code.matchAll(/\/\*Ωignore_(start|end)Ω\*\//g)) {
        if (match[1] === 'start') {
            if (depth++ === 0) start = match.index;
        } else if (depth > 0 && --depth === 0) {
            expected.fill(1, start, match.index + IGNORE_END.length);
        }
    }
    for (const match of code.matchAll(/(?:^[ \t]*|;\(\) => \{)(\$)\s*:/gm)) {
        const labelStart = match.index + match[0].indexOf('$');
        expected[labelStart] = 1;
    }
    if (declarationMode) {
        for (const match of code.matchAll(/__sveltets_2_store_get\(([^)]*)\)/g)) {
            const argumentStart = match.index + '__sveltets_2_store_get('.length;
            expected.fill(0, argumentStart, argumentStart + match[1].length);
        }
    }
    for (const match of code.matchAll(/\$\$check(?:_[^\s(]+)?\(\);/g)) {
        expected.fill(0, match.index, match.index + match[0].length);
    }

    const actual = new Uint8Array(code.length);
    for (const [, , virtualStart, virtualEnd, policy] of directives ?? []) {
        if (policy === 0) actual.fill(1, virtualStart, virtualEnd);
    }
    for (let i = 0; i < code.length; i++) {
        if (actual[i] !== expected[i]) {
            assert.fail(
                `position ${i} ${expected[i] ? 'should' : 'should not'} be ignored: ` +
                    JSON.stringify(
                        code.slice(Math.max(0, i - 40), i) + '⟨⟩' + code.slice(i, i + 40)
                    )
            );
        }
    }
}

/**
 * Where TypeScript 7 maps the virtual `position` to in a declaration map: its
 * `VirtualToOriginalPositionExact` (`spanmap.go`), which the declaration emitter uses. Only a position
 * in a `Verbatim` segment maps, and not the first one of a segment that touches a segment before it
 * which doesn't continue it verbatim.
 */
export function exactOriginalPosition(
    mappings: SpanMapping[],
    position: number
): number | undefined {
    const [index, inside] = segmentIndexAt(mappings, position);
    if (!inside) return undefined;
    const [virtualStart, , originalStart, originalLength, kind] = mappings[index];
    if (kind !== 0) return undefined;
    if (index > 0) {
        const [
            previousStart,
            previousLength,
            previousOriginal,
            previousOriginalLength,
            previousKind
        ] = mappings[index - 1];
        if (
            previousStart + previousLength === position &&
            (previousKind !== 0 || previousOriginal + previousOriginalLength !== originalStart)
        ) {
            return undefined;
        }
    }
    return Math.min(originalStart + position - virtualStart, originalStart + originalLength);
}

/**
 * The segment `position` is in, like `segmentIndexAt` of `spanmap.go`: a segment's end belongs to
 * it only for the last segment
 */
function segmentIndexAt(mappings: SpanMapping[], position: number): [number, boolean] {
    let low = 0;
    let high = mappings.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (mappings[mid][0] < position) low = mid + 1;
        else high = mid;
    }
    if (low < mappings.length && mappings[low][0] === position) return [low, true];
    const previous = low - 1;
    if (previous < 0) return [previous, false];
    const end = mappings[previous][0] + mappings[previous][1];
    return [previous, position < end || (previous === mappings.length - 1 && position === end)];
}

/** The segments that overlap the virtual range `[start, end)` */
export function segmentsIn(mappings: SpanMapping[], start: number, end: number) {
    return mappings.filter(
        ([virtualStart, length]) => virtualStart < end && virtualStart + length > start
    );
}

/**
 * The offset of the cursor `‸` in `pattern` in `text`. `pattern` without the `‸` must occur once in `text`,
 * or give `occurrence` (0-based).
 */
export function offsetOf(text: string, pattern: string, occurrence?: number): number {
    const bar = pattern.indexOf('‸');
    assert.ok(bar !== -1 && pattern.indexOf('‸', bar + 1) === -1, `one ‸ in ${pattern}`);
    const needle = pattern.slice(0, bar) + pattern.slice(bar + 1);
    const matches: number[] = [];
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
        matches.push(i);
    }
    if (occurrence === undefined) {
        assert.strictEqual(matches.length, 1, `${JSON.stringify(needle)} should occur once`);
    }
    const match = matches[occurrence ?? 0];
    assert.ok(match !== undefined, `${JSON.stringify(needle)} #${occurrence} not found`);
    return match + bar;
}

/** All occurrences of `pattern` (see `offsetOf`) */
export function offsetsOf(text: string, pattern: string): number[] {
    const needle = pattern.replace('‸', '');
    const offsets: number[] = [];
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
        offsets.push(offsetOf(text, pattern, offsets.length));
    }
    return offsets;
}

/** 1-based line, 0-based UTF-16 column, with `\r\n`, `\n` and `\r` as line breaks */
export function lineAndColumn(text: string, offset: number) {
    const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
    return { line: lines.length, column: lines[lines.length - 1].length };
}

type SpanMapping = [number, number, number, number, number, number?];
type Directive = [number, number, number, number, number, number?];
