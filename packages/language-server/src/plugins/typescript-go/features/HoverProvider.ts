import { Hover, Position } from 'vscode-languageserver';
import { Document, getNodeIfIsInTagName, getWordAt } from '../../../lib/documents';
import { TsApiLocationMapper } from '../TsApiLocationMapper';
import { TsApiService } from '../TsApiService';
import type { tsApiAsync, tsAst } from '../types';

/**
 * Hovers TS7 doesn't give in Svelte files (it returns null there), which the TS6 `HoverProvider`
 * added from the checker. What this does:
 * - a custom element tag (`<custom-element>`): the documentation of its
 *   `svelteHTML.IntrinsicElements` entry. (Its attributes do get TS7 hovers.)
 * - an `on:event` directive on a component (Svelte 4 style events): the event's type and docs, from
 *   the component instance's `$$events_def`
 */
export async function getFallbackHover(
    tsApi: TsApiService,
    document: Document,
    position: Position
): Promise<Hover | null> {
    const offset = document.offsetAt(position);
    const tag = getNodeIfIsInTagName(document.html, offset);
    let resolve:
        | ((
              project: tsApiAsync.Project,
              sourceFile: tsAst.SourceFile
          ) => Promise<string | undefined>)
        | undefined;

    if (tag?.tag?.includes('-')) {
        resolve = (project, sourceFile) =>
            getCustomElementHover(tsApi, project, sourceFile, tag.tag!);
    } else {
        const word = getWordAt(document.getText(), offset, { left: /\S+$/, right: /[\s=]/ });
        const node = word.startsWith('on:') ? document.html.findNodeAt(offset) : undefined;
        if (
            node?.tag &&
            (/^[A-Z]/.test(node.tag) || node.tag.includes('.')) &&
            (node.startTagEnd === undefined || offset <= node.startTagEnd)
        ) {
            resolve = (project, sourceFile) =>
                getComponentEventHover(
                    tsApi,
                    project,
                    sourceFile,
                    { start: node.start, tag: node.tag! },
                    word.slice('on:'.length)
                );
        }
    }
    if (!resolve) {
        return null;
    }

    const value = await tsApi.withSourceFile(document.uri, async (project, sourceFile) =>
        sourceFile.originalText === document.getText() ? resolve!(project, sourceFile) : undefined
    );
    return value ? { contents: { kind: 'markdown', value } } : null;
}

async function getCustomElementHover(
    tsApi: TsApiService,
    project: tsApiAsync.Project,
    sourceFile: tsAst.SourceFile,
    tagName: string
): Promise<string | undefined> {
    const checker = project.checker;
    // TODO: the namespace is configurable (tsconfig `svelteOptions.namespace`, which the
    // mapper uses)
    const namespace = await checker.resolveName(
        'svelteHTML',
        tsApi.apiModule.SymbolFlags.Namespace,
        sourceFile
    );
    const intrinsicElements = (await namespace?.getExports())?.get(
        'IntrinsicElements' as tsApiAsync.Symbol['escapedName']
    );
    if (!intrinsicElements) {
        return undefined;
    }
    const element = await checker.getPropertyOfType(
        await checker.getDeclaredTypeOfSymbol(intrinsicElements),
        tagName
    );
    return element ? checker.getDocumentationCommentOfSymbol(element) : undefined;
}

async function getComponentEventHover(
    tsApi: TsApiService,
    project: tsApiAsync.Project,
    sourceFile: tsAst.SourceFile,
    component: { start: number; tag: string },
    eventName: string
): Promise<string | undefined> {
    const ast = tsApi.astModule;
    const { SymbolFlags, SignatureKind } = tsApi.apiModule;
    const checker = project.checker;
    // The component's name in the virtual code (the tag start also maps to generated code).
    // For `<UI.EventChild>` the last part: that is the component, `UI` only its container.
    const lastDot = component.tag.lastIndexOf('.');
    const name = component.tag.slice(lastDot + 1);
    const virtualOffset = new TsApiLocationMapper(ast)
        .toVirtualOffsets(sourceFile, component.start + lastDot + 2, ast.SpanMapFeature.Definition)
        .find((virtual) => sourceFile.text.startsWith(name, virtual));
    if (virtualOffset === undefined) {
        return undefined;
    }
    let symbol = await checker.getSymbolAtPosition(sourceFile.fileName, virtualOffset);
    if (symbol && symbol.flags & SymbolFlags.Alias) {
        symbol = await checker.getAliasedSymbol(symbol);
    }
    if (!symbol) {
        return undefined;
    }
    const [construct] = await checker.getSignaturesOfType(
        await checker.getTypeOfSymbol(symbol),
        SignatureKind.Construct
    );
    const eventsDef =
        construct &&
        (await checker.getPropertyOfType(
            await checker.getReturnTypeOfSignature(construct),
            '$$events_def'
        ));
    const event =
        eventsDef &&
        (await checker.getPropertyOfType(await checker.getTypeOfSymbol(eventsDef), eventName));
    if (!event) {
        return undefined;
    }
    const type = await checker.typeToString(await checker.getTypeOfSymbol(event));
    const doc = await checker.getDocumentationCommentOfSymbol(event);
    return ['```typescript', `${eventName}: ${type}`, '```', doc || ''].join('\n');
}
