import { EOL } from 'os';
import { SvelteDocument } from '@sveltejs/diagnostics/svelte';
import {
    Position,
    CompletionList,
    CompletionItemKind,
    CompletionItem,
    InsertTextFormat,
    MarkupKind
} from 'vscode-languageserver';
import { SvelteTag, documentation, getLatestOpeningTag } from './SvelteTags';
import { Document } from '../../../lib/documents';
import { AttributeContext, getAttributeContextAtPosition } from '@sveltejs/diagnostics/documents';
import { getModifierData } from './getModifierData';
import { attributeCanHaveEventModifier, inStyleOrScript } from './utils';

const HTML_COMMENT_START = '<!--';

const componentDocumentationCompletion: CompletionItem = {
    label: '@component',
    insertText: `component${EOL}$1${EOL}`,
    documentation:
        'Documentation for this component. ' +
        'It will show up on hover. You can use markdown and code blocks here',
    insertTextFormat: InsertTextFormat.Snippet,
    kind: CompletionItemKind.Snippet,
    sortText: '-1',
    filterText: 'component',
    preselect: true
};

export function getCompletions(
    document: Document,
    svelteDoc: SvelteDocument,
    position: Position
): CompletionList | null {
    if (inStyleOrScript(svelteDoc, position)) {
        return null;
    }

    const offset = svelteDoc.offsetAt(position);
    const lastCharactersBeforePosition = svelteDoc
        .getText()
        // use last 10 characters, should cover 99% of all cases
        .substr(Math.max(offset - 10, 0), Math.min(offset, 10));
    const precededByOpeningBracket = /[\s\S]*{\s*[#:/@]\w*$/.test(lastCharactersBeforePosition);

    if (precededByOpeningBracket) {
        return getTagCompletionsWithinMoustache();
    }

    const attributeContext = getAttributeContextAtPosition(document, position);

    if (attributeContext) {
        return getEventModifierCompletion(attributeContext);
    }

    return getComponentDocumentationCompletions();

    /**
     * Get completions for special svelte tags within moustache tags.
     */
    function getTagCompletionsWithinMoustache() {
        const triggerCharacter = getTriggerCharacter(lastCharactersBeforePosition);
        // return all, filtering with regards to user input will be done client side
        return getCompletionsWithRegardToTriggerCharacter(triggerCharacter, svelteDoc, offset);
    }

    function getComponentDocumentationCompletions() {
        if (!lastCharactersBeforePosition.includes(HTML_COMMENT_START)) {
            return null;
        }

        const commentStartIndex = lastCharactersBeforePosition.lastIndexOf(HTML_COMMENT_START);
        const text = lastCharactersBeforePosition
            .substring(commentStartIndex + HTML_COMMENT_START.length)
            .trimLeft();

        if (componentDocumentationCompletion.label.includes(text)) {
            return CompletionList.create([componentDocumentationCompletion], false);
        }
        return null;
    }
}

function getEventModifierCompletion(attributeContext: AttributeContext): CompletionList | null {
    const modifiers = getModifierData();

    if (!attributeContext || !attributeCanHaveEventModifier(attributeContext)) {
        return null;
    }

    const items = modifiers
        .filter(
            (modifier) =>
                !attributeContext.name.includes('|' + modifier.modifier) &&
                !modifier.modifiersInvalidWith?.some((invalidWith) =>
                    attributeContext.name.includes(invalidWith)
                )
        )
        .map(
            (m): CompletionItem => ({
                label: m.modifier,
                documentation: m.documentation,
                kind: CompletionItemKind.Event
            })
        );

    return CompletionList.create(items);
}

const atCompletionItems = createCompletionItems([
    { tag: 'html', label: 'html' },
    { tag: 'debug', label: 'debug' },
    { tag: 'const', label: 'const' },
    { tag: 'render', label: 'render' },
    { tag: 'attach', label: 'attach' }
]);

const hashtagCompletionItems = createCompletionItems([
    { tag: 'if', label: 'if', insertText: 'if $1}\n\t$2\n{/if' },
    { tag: 'each', label: 'each', insertText: 'each $1 as $2}\n\t$3\n{/each' },
    {
        tag: 'await',
        label: 'await :then',
        insertText: 'await $1}\n\t$2\n{:then $3} \n\t$4\n{/await'
    },
    {
        tag: 'await',
        label: 'await then',
        insertText: 'await $1 then $2}\n\t$3\n{/await'
    },
    { tag: 'key', label: 'key', insertText: 'key $1}\n\t$2\n{/key' },
    { tag: 'snippet', label: 'snippet', insertText: 'snippet $1($2)}\n\t$3\n{/snippet' }
]);

const beginningAwaitOpenCompletionItems = createCompletionItems([
    { tag: 'await', label: 'then' },
    { tag: 'await', label: 'catch' }
]);

const beginningEachOpenCompletionItems = createCompletionItems([{ tag: 'each', label: 'else' }]);

const beginningIfOpenCompletionItems = createCompletionItems([
    { tag: 'if', label: 'else' },
    { tag: 'if', label: 'else if' }
]);

const endAwaitOpenCompletionItems = createCompletionItems([{ tag: 'await', label: 'await' }]);
const endEachOpenCompletionItems = createCompletionItems([{ tag: 'each', label: 'each' }]);
const endIfOpenCompletionItems = createCompletionItems([{ tag: 'if', label: 'if' }]);
const endKeyOpenCompletionItems = createCompletionItems([{ tag: 'key', label: 'key' }]);

/**
 * Get completions with regard to trigger character.
 */
function getCompletionsWithRegardToTriggerCharacter(
    triggerCharacter: string,
    svelteDoc: SvelteDocument,
    offset: number
) {
    if (triggerCharacter === '@') {
        return atCompletionItems;
    }

    if (triggerCharacter === '#') {
        return hashtagCompletionItems;
    }

    if (triggerCharacter === ':') {
        return showCompletionWithRegardsToOpenedTags(
            {
                awaitOpen: beginningAwaitOpenCompletionItems,
                eachOpen: beginningEachOpenCompletionItems,
                ifOpen: beginningIfOpenCompletionItems
            },
            svelteDoc,
            offset
        );
    }

    if (triggerCharacter === '/') {
        return showCompletionWithRegardsToOpenedTags(
            {
                awaitOpen: endAwaitOpenCompletionItems,
                eachOpen: endEachOpenCompletionItems,
                ifOpen: endIfOpenCompletionItems,
                keyOpen: endKeyOpenCompletionItems
            },
            svelteDoc,
            offset
        );
    }

    return null;
}

/**
 * Get trigger character in front of current position.
 */
function getTriggerCharacter(content: string) {
    const chars = [
        getLastIndexOf('#'),
        getLastIndexOf('/'),
        getLastIndexOf(':'),
        getLastIndexOf('@')
    ];
    return chars.sort((c1, c2) => c2.idx - c1.idx)[0].char;

    function getLastIndexOf(char: '#' | '/' | ':' | '@') {
        return { char, idx: content.lastIndexOf(char) };
    }
}

/**
 * Return completions with regards to last opened tag.
 */
function showCompletionWithRegardsToOpenedTags(
    on: {
        eachOpen: CompletionList;
        ifOpen: CompletionList;
        awaitOpen: CompletionList;
        keyOpen?: CompletionList;
        snippetOpen?: CompletionList;
    },
    svelteDoc: SvelteDocument,
    offset: number
) {
    switch (getLatestOpeningTag(svelteDoc, offset)) {
        case 'each':
            return on.eachOpen;
        case 'if':
            return on.ifOpen;
        case 'await':
            return on.awaitOpen;
        case 'key':
            return on?.keyOpen ?? null;
        case 'snippet':
            return on.snippetOpen ?? null;
        default:
            return null;
    }
}

/**
 * Create the completion items for given labels and tags.
 */
function createCompletionItems(
    items: Array<{ label: string; tag: SvelteTag; insertText?: string }>
): CompletionList {
    return CompletionList.create(
        // add sortText/preselect so it is ranked higher than other completions and selected first
        items.map(
            (item) =>
                <CompletionItem>{
                    insertTextFormat: InsertTextFormat.Snippet,
                    insertText: item.insertText,
                    label: item.label,
                    sortText: '-1',
                    kind: CompletionItemKind.Keyword,
                    preselect: true,
                    documentation: {
                        kind: MarkupKind.Markdown,
                        value: documentation[item.tag]
                    }
                }
        )
    );
}
