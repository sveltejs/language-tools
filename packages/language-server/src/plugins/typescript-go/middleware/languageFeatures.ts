import {
    Definition,
    DefinitionLink,
    Hover,
    InlayHint,
    Location,
    MarkedString,
    MarkupContent,
    PrepareRenameResult,
    SignatureHelp
} from 'vscode-languageserver';
import { dedupeBy } from '../utils';
import {
    isGeneratedIdentifier,
    isSvelte2tsxShimUri,
    replaceGeneratedNames
} from './generatedNames';

/**
 * Transformations of TS7 language feature responses for Svelte files that don't need the document.
 * (TS7 already hides most generated code via the span feature masks of the content mapper,
 * these handle what's left.)
 */

/**
 * Typing inside `{#each [1, 2] ...}` or inside a component prop shows the signature of the
 * generated wrapper (`__sveltets_2_ensureArray(array: ...)`, `$$_xyz(options: ComponentConstructorOptions<...>)`).
 */
export function transformSignatureHelp(result: SignatureHelp | null): SignatureHelp | null {
    if (!result?.signatures.length) {
        return result;
    }

    const activeSignature = result.signatures[result.activeSignature ?? 0];
    const signatures = result.signatures.filter(
        ({ label }) => !isGeneratedIdentifier(label.slice(0, label.search(/[(<]|$/)).trim())
    );
    if (signatures.length === result.signatures.length) {
        return result;
    }
    if (!signatures.length) {
        return null;
    }

    const activeIndex = signatures.indexOf(activeSignature);
    return {
        ...result,
        signatures,
        activeSignature: activeIndex === -1 ? 0 : activeIndex
    };
}

const generatedDeclarationRegex =
    /^(?:\([\w\s]+\)\s+)*(?:function|const|let|var|class|type|interface|namespace)?\s*([\w$]+)/;

/**
 * - `Child__SvelteComponent_` -> `Child` (hover on a component tag)
 * - hovers for generated declarations are dropped
 */
export function transformHover(result: Hover | null): Hover | null {
    if (!result) {
        return result;
    }

    const text = getFirstCodeLine(result.contents);
    const name = text && generatedDeclarationRegex.exec(text)?.[1];
    if (name && isGeneratedIdentifier(name) && !name.endsWith('__SvelteComponent_')) {
        return null;
    }

    return { ...result, contents: mapHoverContents(result.contents) };
}

function getFirstCodeLine(contents: Hover['contents']): string | undefined {
    const first = Array.isArray(contents) ? contents[0] : contents;
    if (!first) {
        return;
    }
    const value = typeof first === 'string' ? first : first.value;
    return typeof first === 'string' || MarkupContent.is(first)
        ? (value.match(/```\w*\n(.*)/)?.[1] ?? value.split('\n')[0])
        : value.split('\n')[0];
}

function mapHoverContents(contents: Hover['contents']): Hover['contents'] {
    const mapMarked = (value: MarkedString): MarkedString =>
        typeof value === 'string'
            ? replaceGeneratedNames(value)
            : { ...value, value: replaceGeneratedNames(value.value) };

    if (Array.isArray(contents)) {
        return contents.map(mapMarked);
    }
    return MarkupContent.is(contents)
        ? { ...contents, value: replaceGeneratedNames(contents.value) }
        : mapMarked(contents);
}

/**
 * A node that's split into several spans by the content mapper gets one hint per span
 * (e.g. `{add(item, index)}` inside `{#each}` gets the parameter name hints three times).
 */
export function transformInlayHints(result: InlayHint[] | null): InlayHint[] | null {
    if (!result?.length) {
        return result;
    }
    return dedupeBy(result, (hint) => [
        hint.position.line,
        hint.position.character,
        hint.kind,
        typeof hint.label === 'string' ? hint.label : hint.label.map((p) => p.value).join(''),
        hint.paddingLeft,
        hint.paddingRight
    ]);
}

type LocationsResult = Definition | DefinitionLink[] | Location[] | null;

/**
 * Drops locations inside svelte2tsx's shim files (users can't do anything with them) and
 * dedupes identical locations.
 */
export function transformLocations<T extends LocationsResult>(result: T): T {
    if (!result) {
        return result;
    }
    if (!Array.isArray(result)) {
        return (isSvelte2tsxShimUri(result.uri) ? null : result) as T;
    }
    const filtered = (result as Array<Location | DefinitionLink>).filter(
        (loc) => !isSvelte2tsxShimUri('targetUri' in loc ? loc.targetUri : loc.uri)
    );
    return dedupeBy(filtered, (loc) =>
        'targetUri' in loc ? [loc.targetUri, loc.targetSelectionRange] : [loc.uri, loc.range]
    ) as T;
}

/**
 * svelte2tsx quotes attribute names in the virtual props object (`{"foo": ...}`), so TS7's
 * `prepareRename` returns a quoted `placeholder` (`"foo"`) even though `range` covers `foo`
 * without quotes.
 */
export function transformPrepareRename(
    result: PrepareRenameResult | null,
    rangeText?: string
): PrepareRenameResult | null {
    if (!result || !('placeholder' in result)) {
        return result;
    }
    const unquoted =
        result.placeholder !== rangeText
            ? /^(['"])([\s\S]*)\1$/.exec(result.placeholder)?.[2]
            : undefined;
    return unquoted !== undefined ? { ...result, placeholder: unquoted } : result;
}
