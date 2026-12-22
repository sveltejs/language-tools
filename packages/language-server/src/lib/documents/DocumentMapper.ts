import {
    CompletionItem,
    Hover,
    Diagnostic,
    ColorPresentation,
    SymbolInformation,
    LocationLink,
    TextDocumentEdit,
    CodeAction,
    SelectionRange,
    TextEdit,
    InsertReplaceEdit
} from 'vscode-languageserver';
import {
    DocumentMapper,
    mapObjWithRangeToOriginal,
    mapRangeToGenerated,
    mapRangeToOriginal
} from '@sveltejs/diagnostics/documents';

export function mapCompletionItemToOriginal(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    item: CompletionItem
): CompletionItem {
    if (!item.textEdit) {
        return item;
    }

    return {
        ...item,
        textEdit: mapEditToOriginal(fragment, item.textEdit)
    };
}

export function mapHoverToParent(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    hover: Hover
): Hover {
    if (!hover.range) {
        return hover;
    }

    return { ...hover, range: mapRangeToOriginal(fragment, hover.range) };
}

export function mapInsertReplaceEditToOriginal(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    edit: InsertReplaceEdit
): InsertReplaceEdit {
    return {
        ...edit,
        insert: mapRangeToOriginal(fragment, edit.insert),
        replace: mapRangeToOriginal(fragment, edit.replace)
    };
}

export function mapEditToOriginal(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    edit: TextEdit | InsertReplaceEdit
): TextEdit | InsertReplaceEdit {
    return TextEdit.is(edit)
        ? mapObjWithRangeToOriginal(fragment, edit)
        : mapInsertReplaceEditToOriginal(fragment, edit);
}

export function mapDiagnosticToGenerated(
    fragment: DocumentMapper,
    diagnostic: Diagnostic
): Diagnostic {
    return { ...diagnostic, range: mapRangeToGenerated(fragment, diagnostic.range) };
}

export function mapColorPresentationToOriginal(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    presentation: ColorPresentation
): ColorPresentation {
    const item = {
        ...presentation
    };

    if (item.textEdit) {
        item.textEdit = mapObjWithRangeToOriginal(fragment, item.textEdit);
    }

    if (item.additionalTextEdits) {
        item.additionalTextEdits = item.additionalTextEdits.map((edit) =>
            mapObjWithRangeToOriginal(fragment, edit)
        );
    }

    return item;
}

export function mapSymbolInformationToOriginal(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    info: SymbolInformation
): SymbolInformation {
    return { ...info, location: mapObjWithRangeToOriginal(fragment, info.location) };
}

export function mapLocationLinkToOriginal(
    fragment: DocumentMapper,
    def: LocationLink
): LocationLink {
    return LocationLink.create(
        def.targetUri,
        fragment.getURL() === def.targetUri
            ? mapRangeToOriginal(fragment, def.targetRange)
            : def.targetRange,
        fragment.getURL() === def.targetUri
            ? mapRangeToOriginal(fragment, def.targetSelectionRange)
            : def.targetSelectionRange,
        def.originSelectionRange
            ? mapRangeToOriginal(fragment, def.originSelectionRange)
            : undefined
    );
}

export function mapTextDocumentEditToOriginal(fragment: DocumentMapper, edit: TextDocumentEdit) {
    if (edit.textDocument.uri !== fragment.getURL()) {
        return edit;
    }

    return TextDocumentEdit.create(
        edit.textDocument,
        edit.edits.map((textEdit) => mapObjWithRangeToOriginal(fragment, textEdit))
    );
}

export function mapCodeActionToOriginal(fragment: DocumentMapper, codeAction: CodeAction) {
    return CodeAction.create(
        codeAction.title,
        {
            documentChanges: codeAction.edit!.documentChanges!.map((edit) =>
                mapTextDocumentEditToOriginal(fragment, edit as TextDocumentEdit)
            )
        },
        codeAction.kind
    );
}

export function mapSelectionRangeToParent(
    fragment: Pick<DocumentMapper, 'getOriginalPosition'>,
    selectionRange: SelectionRange
): SelectionRange {
    const { range, parent } = selectionRange;

    return SelectionRange.create(
        mapRangeToOriginal(fragment, range),
        parent && mapSelectionRangeToParent(fragment, parent)
    );
}
