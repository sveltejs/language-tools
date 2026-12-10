// Text-only helpers for completions at a component tag name in the template (`<|`, `<Chi|`).
// No vscode dependency, so they are unit-testable.
// The script query offset only exists for the TS7 workarounds in `transformCompletions`
// (`<` trigger rejected, no auto-imports in the template); remove it with them.

export interface TagNameContext {
    /** What has been typed after `<` so far (may be empty) */
    word: string;
    /**
     * Offset in the instance script (or else the module script) where TS7 sees all top-level
     * bindings of the component, see `getScriptQueryOffset`. Undefined if the file has no script.
     */
    scriptQueryOffset: number | undefined;
    /** Text of that script block (cache key for the completions there) */
    scriptText: string | undefined;
}

export interface Block {
    start: number;
    end: number;
    tag: 'script' | 'style';
    attributes: string;
    contentStart: number;
    contentEnd: number;
}

const blockRegex = /<(script|style)(\s[^>]*)?>([\s\S]*?)(<\/\1\s*>|$)/g;

export function findBlocks(text: string): Block[] {
    const blocks: Block[] = [];
    for (const match of text.matchAll(blockRegex)) {
        const start = match.index!;
        const contentStart = start + match[0].length - match[3].length - match[4].length;
        blocks.push({
            start,
            end: start + match[0].length,
            tag: match[1] as Block['tag'],
            attributes: match[2] ?? '',
            contentStart,
            contentEnd: contentStart + match[3].length
        });
    }
    return blocks;
}

const moduleScriptRegex = /\bcontext\s*=\s*["']?module\b|(^|\s)module(\s|=|$)/;

export function isModuleScript(block: Block) {
    return moduleScriptRegex.test(block.attributes);
}

/**
 * Returns the context if `offset` is at the name of a start tag in the template, i.e. after `<` or
 * `<Name` in markup, and not inside script/style, a `{...}` expression or an HTML comment.
 * Dotted names (`<ui.Button`) are member completions and return undefined.
 */
export function getTagNameContext(text: string, offset: number): TagNameContext | undefined {
    const match = /<([A-Za-z_$][\w$]*)?$/.exec(text.slice(Math.max(0, offset - 200), offset));
    if (!match) {
        return undefined;
    }
    const tagStart = offset - match[0].length;
    const blocks = findBlocks(text);
    if (blocks.some((block) => tagStart >= block.start && tagStart < block.end)) {
        return undefined;
    }
    if (isInExpressionOrComment(text, tagStart, blocks)) {
        return undefined;
    }

    const scripts = blocks.filter((block) => block.tag === 'script');
    const script = scripts.find((block) => !isModuleScript(block)) ?? scripts[0];
    return {
        word: match[1] ?? '',
        scriptQueryOffset: script && getScriptQueryOffset(text, script),
        scriptText: script && text.slice(script.start, script.end)
    };
}

/**
 * Start of the first content line after `<script ...>` if the content starts with a line break
 * (the usual formatting), else the end of the content.
 * Landing after the leading line break (column 0 of the next line) maps cleanly both when the
 * script has hoisted imports (whose leading `\n` right after `<script>` is unmapped so imports
 * sorting before the first import work) and when it has none.
 */
function getScriptQueryOffset(text: string, script: Block) {
    const leadingBreak = /^[ \t]*\r?\n/.exec(text.slice(script.contentStart, script.contentEnd));
    if (leadingBreak && script.contentStart + leadingBreak[0].length < script.contentEnd) {
        return script.contentStart + leadingBreak[0].length;
    }
    return leadingBreak ? script.contentStart : script.contentEnd;
}

/**
 * Whether `offset` is at the end of an identifier in the template (inside `{...}` or a Svelte
 * directive like `transition:fa|`, `use:act|`) or right before `</script>`, where TS7 drops
 * auto-imports because `offset` lands on the exclusive end of a non-last `Verbatim` span.
 * Excludes member accesses (`foo.bar|`), strings, comments, HTML attribute names, and normal
 * positions inside `<script>` (which already receive auto-imports directly).
 */
export function isAtTemplateIdentifierEnd(text: string, offset: number): boolean {
    if (offset <= 0 || !/[\w$]/.test(text[offset - 1])) {
        return false;
    }
    if (offset < text.length && /[\w$]/.test(text[offset])) {
        return false;
    }
    let idStart = offset - 1;
    while (idStart > 0 && /[\w$]/.test(text[idStart - 1])) {
        idStart--;
    }
    if (idStart > 0 && text[idStart - 1] === '.') {
        return false;
    }

    const blocks = findBlocks(text);
    const block = blocks.find((b) => offset >= b.start && offset <= b.end);
    if (block) {
        return block.tag === 'script' && offset === block.contentEnd;
    }

    const templateState = getTemplateState(text, idStart, blocks);
    if (templateState === 'expression') {
        return true;
    }
    if (templateState === 'comment' || templateState === 'string') {
        return false;
    }

    // Directives whose name is a JS identifier: `use:act|`, `transition:fa|`, `in:fa|`, `out:fa|`,
    // `animate:fl|`
    const beforeId = text.slice(Math.max(0, idStart - 20), idStart);
    return /(?:^|[\s<])(?:use|transition|in|out|animate):$/.test(beforeId);
}

/** Scans the markup up to `offset`, skipping script/style blocks */
function isInExpressionOrComment(text: string, offset: number, blocks: Block[]): boolean {
    return getTemplateState(text, offset, blocks) !== 'markup';
}

function getTemplateState(
    text: string,
    offset: number,
    blocks: Block[]
): 'markup' | 'expression' | 'string' | 'comment' {
    let depth = 0;
    let i = 0;
    while (i < offset) {
        const block = blocks.find((b) => b.start === i);
        if (block) {
            i = block.end;
            continue;
        }
        if (depth === 0 && text.startsWith('<!--', i)) {
            const end = text.indexOf('-->', i + 4);
            if (end === -1 || end + 3 > offset) {
                return 'comment';
            }
            i = end + 3;
            continue;
        }
        const char = text[i];
        if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth = Math.max(0, depth - 1);
        } else if (depth > 0 && (char === '"' || char === "'" || char === '`')) {
            // skip JS strings inside expressions, they may contain braces
            let j = i + 1;
            while (j < offset && text[j] !== char) {
                j += text[j] === '\\' ? 2 : 1;
            }
            if (j >= offset) {
                return 'string';
            }
            i = j;
        }
        i++;
    }
    return depth > 0 ? 'expression' : 'markup';
}

/**
 * Whether `offset` is in the attribute list of a start tag (outside `{...}` attribute values).
 * Inside `{...}` (e.g. `<Child config={{ | }} />`), JS object literal method snippets are valid;
 * in the start tag's own attribute list (`<Child | />`, `<div | />`) they are invalid Svelte.
 */
export function isInStartTagAttributeList(text: string, offset: number): boolean {
    if (!isInStartTag(text, offset)) {
        return false;
    }
    return getTemplateState(text, offset, findBlocks(text)) === 'markup';
}

/**
 * Whether `offset` is inside a start tag of the template, after its name (`<div |`, `<input on|`,
 * also inside attribute values). That is where the Svelte language server offers HTML attributes
 * and TS7 the same names from the `svelteHTML` typings. A cheap pre-check; the language server
 * decides with the HTML AST.
 */
export function isInStartTag(text: string, offset: number): boolean {
    const before = text.slice(Math.max(0, offset - 2000), offset);
    const base = offset - before.length;
    let tagStart = -1;
    for (let i = before.length - 1; i >= 0; i--) {
        if (before[i] === '<' && /[A-Za-z]/.test(before[i + 1] ?? '')) {
            tagStart = base + i;
            break;
        }
    }
    if (tagStart === -1) {
        return false;
    }
    // a name must have been typed, and the tag must not have been closed yet
    if (/^<[\w$.:-]*$/.test(text.slice(tagStart, offset))) {
        return false;
    }
    let depth = 0;
    let quote: string | undefined;
    for (let i = tagStart + 1; i < offset; i++) {
        const char = text[i];
        if (quote) {
            if (char === quote) quote = undefined;
        } else if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth = Math.max(0, depth - 1);
        } else if (char === '"' || char === "'" || (depth > 0 && char === '`')) {
            quote = char;
        } else if (char === '>' && depth === 0) {
            return false;
        }
    }
    const blocks = findBlocks(text);
    if (blocks.some((block) => tagStart >= block.start && tagStart < block.end)) {
        return false;
    }
    return !isInExpressionOrComment(text, tagStart, blocks);
}

const startsWithUppercase = /^[A-Z]/;

/**
 * Whether a TS7 completion item can be a component tag name. Same rule as the TS6
 * `CompletionProvider` for start tags in broken templates: components start with an uppercase
 * letter (lowercase names are HTML elements, which the Svelte language server completes).
 */
export function isComponentTagCandidate(label: string): boolean {
    return startsWithUppercase.test(label);
}

/** TS sort text of globals and keywords (`SortText.GlobalsOrKeywords`) */
export const globalsSortText = '15';
