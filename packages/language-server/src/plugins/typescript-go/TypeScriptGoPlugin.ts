import { CancellationToken } from 'vscode-languageserver-protocol';
import {
    CodeAction,
    CodeActionContext,
    CodeActionKind,
    CodeLens,
    Hover,
    Location,
    Position,
    Range,
    WorkspaceEdit
} from 'vscode-languageserver-types';
import { Document } from '../../lib/documents';
import { LSConfigManager } from '../../ls-config';
import {
    CodeActionsProvider,
    CodeLensProvider,
    FileReferencesProvider,
    FileRename,
    FindComponentReferencesProvider,
    FindReferencesProvider,
    HoverProvider,
    UpdateImportsProvider
} from '../interfaces';
import { TsApiService } from './TsApiService';
import { getAddLangTsCodeAction } from './features/AddLangTsCodeAction';
import { TsGoCodeLensProvider } from './features/CodeLensProvider';
import { TsGoFileReferencesProvider } from './features/FileReferencesProvider';
import { findComponentReferences } from './features/FindComponentReferencesProvider';
import { getFallbackHover } from './features/HoverProvider';
import { TsGoUpdateImportsProvider } from './features/UpdateImportsProvider';

export class TypeScriptGoPlugin
    implements
        CodeActionsProvider,
        CodeLensProvider,
        FindComponentReferencesProvider,
        FindReferencesProvider,
        FileReferencesProvider,
        HoverProvider,
        UpdateImportsProvider
{
    __name = 'tsgo';

    private readonly codelensProvider: CodeLensProvider;
    private readonly fileReferencesProvider = new TsGoFileReferencesProvider(this.apiService);
    private readonly updateImportsProvider = new TsGoUpdateImportsProvider(this.apiService);

    constructor(
        private readonly apiService: TsApiService,
        configManager: LSConfigManager
    ) {
        this.codelensProvider = new TsGoCodeLensProvider(apiService, configManager);
    }

    /** Edits in Svelte files only (TS7 does the rest), before the rename, see the provider */
    updateImports(fileRename: FileRename): Promise<WorkspaceEdit | null> {
        return this.updateImportsProvider.updateImports(fileRename);
    }

    /** Only where TS7 has no hover: custom element tags, `on:event` on components */
    doHover(document: Document, position: Position): Promise<Hover | null> {
        return getFallbackHover(this.apiService, document, position);
    }

    /** Only the actions TS7 can't offer (it serves the rest itself) */
    getCodeActions(document: Document, _range: Range, context: CodeActionContext): CodeAction[] {
        if (
            context.only &&
            !context.only.some((kind) => CodeActionKind.QuickFix.startsWith(kind))
        ) {
            return [];
        }
        const addLangTs = getAddLangTsCodeAction(document, context);
        return addLangTs ? [addLangTs] : [];
    }

    fileReferences(uri: string): Promise<Location[] | null> {
        return this.fileReferencesProvider.fileReferences(uri);
    }

    async getCodeLens(document: Document): Promise<CodeLens[] | null> {
        return this.codelensProvider.getCodeLens(document);
    }

    async resolveCodeLens(
        textDocument: Document,
        codeLensToResolve: CodeLens,
        cancellationToken?: CancellationToken
    ): Promise<CodeLens> {
        return this.codelensProvider.resolveCodeLens(
            textDocument,
            codeLensToResolve,
            cancellationToken
        );
    }

    findComponentReferences(uri: string): Promise<Location[] | null> {
        return findComponentReferences(this.apiService, uri, true);
    }

    async findReferences(document: Document, position: Position): Promise<Location[] | null> {
        const container = document.scriptInfo?.container;
        if (!container) {
            return null;
        }
        const offset = document.offsetAt(position);
        const inScriptTag =
            (offset >= container.start && offset <= container.start + '<script'.length) ||
            (offset >= container.end - '</script>'.length && offset <= container.end);
        return inScriptTag ? this.findComponentReferences(document.uri) : null;
    }
}
