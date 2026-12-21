import {
    CompletionList,
    CompletionParams,
    DocumentDiagnosticParams,
    DocumentDiagnosticReport,
    DocumentHighlight,
    DocumentSymbolParams,
    Position,
    PrepareRenameParams,
    PrepareRenameResult,
    TextDocumentIdentifier,
    TextDocumentPositionParams
} from 'vscode-languageserver';
import { DocumentManager, getNodeIfIsInHTMLStartTag } from '../../../lib/documents';
import { Logger } from '../../../logger';
import { TemplateAstLoader } from '../../svelte/TemplateASTLoader';
import { TsApiService } from '../TsApiService';
import { dedupeStartTagCompletions, TsgoCompletionResult } from './completions';
import { TsgoDiagnosticCode, transformDiagnostics } from './diagnostics';
import { getLostDocumentSymbols, mergeDocumentSymbols } from './documentSymbols';
import {
    transformHover,
    transformInlayHints,
    transformLocations,
    transformPrepareRename,
    transformSignatureHelp
} from './languageFeatures';
import { StoreBinding, TsgoStores } from './stores';
import { addUnresolvedSvelteImports, findUnresolvedSvelteImports } from './unresolvedSvelteImports';
import { relocateVirtualCodeDiagnostics } from './virtualCodeDiagnostics';

export { StoreBindingRequest } from './stores';
export type { StoreBinding } from './stores';

/**
 * Request sent by the VS Code extension from inside a TypeScript 7 LSP middleware callback
 * (`registerLspMiddleware` of the TS7 extension). It carries TS7's response for a Svelte file,
 * and the Svelte language server returns the adjusted response.
 *
 * Keeping the logic here (instead of in the extension) means it has access to the document,
 * the template AST, the other plugins and the TS7 API (virtual code, checker), and can be reused by
 * other clients / svelte-check.
 *
 * Mostly for Svelte files. References and rename also come for other files when their result
 * reaches into Svelte files (`$store` usages of a store declared in a `.ts` file).
 */
export const TransformTsgoResponseRequest = '$/transformTsgoResponse';

export interface TransformTsgoResponseParams<P = unknown, R = unknown> {
    method: string;
    params: P;
    result: R;
}

export interface TsgoResponseTransformerHost {
    /** Highlights from the Svelte/HTML/CSS plugins */
    findDocumentHighlight(
        textDocument: TextDocumentIdentifier,
        position: Position
    ): Promise<DocumentHighlight[] | null>;
    /** Completions from the Svelte/HTML/CSS plugins (for the start tag dedupe) */
    getCompletions?(
        textDocument: TextDocumentIdentifier,
        position: Position
    ): Promise<CompletionList>;
}

export class TsgoResponseTransformer {
    private readonly stores: TsgoStores | undefined;

    constructor(
        private readonly docManager: DocumentManager,
        private readonly astLoader: TemplateAstLoader,
        private readonly host: TsgoResponseTransformerHost,
        /** Connection to TS7's project state. Without it, only text/AST based rules apply */
        private readonly tsApi?: TsApiService
    ) {
        this.stores = tsApi && new TsgoStores(tsApi, (uri) => this.docManager.get(uri)?.getText());
    }

    async transform({ method, params, result }: TransformTsgoResponseParams): Promise<unknown> {
        try {
            switch (method) {
                case 'textDocument/diagnostic':
                    return await this.transformDiagnostics(
                        params as DocumentDiagnosticParams,
                        result as DocumentDiagnosticReport
                    );
                case 'textDocument/documentHighlight':
                case 'custom/textDocument/multiDocumentHighlight':
                    return await this.transformDocumentHighlight(
                        params as TextDocumentPositionParams,
                        result,
                        method === 'custom/textDocument/multiDocumentHighlight'
                    );
                case 'textDocument/completion':
                    return await this.transformCompletion(
                        params as CompletionParams,
                        result as TsgoCompletionResult
                    );
                case 'textDocument/documentSymbol': {
                    // TS7 drops instance script symbols (nested in unmapped `$$render`), add them back
                    const document = this.docManager.get(
                        (params as DocumentSymbolParams).textDocument.uri
                    );
                    if (!document || !this.tsApi) {
                        return result;
                    }
                    return mergeDocumentSymbols(
                        result as any,
                        await getLostDocumentSymbols(this.tsApi, document),
                        document.uri
                    );
                }
                case 'textDocument/signatureHelp':
                    return transformSignatureHelp(result as any);
                case 'textDocument/hover':
                    return transformHover(result as any);
                case 'textDocument/inlayHint':
                    return transformInlayHints(result as any);
                case 'textDocument/typeDefinition':
                    return transformLocations(result as any);
                case 'textDocument/definition':
                case 'textDocument/implementation':
                case 'textDocument/references': {
                    const locations = transformLocations(result as any);
                    if (!this.stores) {
                        return locations;
                    }
                    return method === 'textDocument/references'
                        ? await this.stores.references(params as any, locations)
                        : await this.stores.definition(params as any, locations);
                }
                case 'textDocument/prepareRename': {
                    const prepareParams = params as PrepareRenameParams;
                    const prepareResult = result as PrepareRenameResult | null;
                    const rangeText =
                        prepareResult && 'placeholder' in prepareResult
                            ? this.docManager
                                  .get(prepareParams.textDocument.uri)
                                  ?.getText(prepareResult.range)
                            : undefined;
                    const prepared = transformPrepareRename(prepareResult, rangeText);
                    return this.stores
                        ? await this.stores.prepareRename(prepareParams, prepared)
                        : prepared;
                }
                case 'textDocument/rename':
                    return this.stores
                        ? await this.stores.rename(params as any, result as any)
                        : result;
                default:
                    return result;
            }
        } catch (error) {
            Logger.error(`Error transforming TypeScript 7 response for ${method}`, error);
            return result;
        }
    }

    /**
     * For the extension: where to rename when a rename starts at `$store`.
     *
     * Null means "no store subscription there", and the extension then uses TS7's own rename. That
     * rename breaks the code if it is a `$store` after all, so this fails instead of answering null
     * when it can't tell (no API connection, stale snapshot, API error).
     */
    async getStoreBinding(params: TextDocumentPositionParams): Promise<StoreBinding | null> {
        if (!this.stores) {
            throw new Error('No connection to the TypeScript API');
        }
        try {
            return await this.stores.getStoreBinding(params);
        } catch (error) {
            Logger.error('Error resolving the store of a $store', error);
            throw error;
        }
    }

    private async transformDiagnostics(
        params: DocumentDiagnosticParams,
        report: DocumentDiagnosticReport
    ): Promise<DocumentDiagnosticReport> {
        const document = this.docManager.get(params.textDocument.uri);
        // `!document` can happen for tabs not opened yet; `'unchanged'` keeps the last transformed full report
        if (!document || report?.kind !== 'full') {
            return report;
        }
        const log = (msg: string) => (error: unknown) => {
            Logger.error(msg, error);
            return undefined;
        };

        const virtualCode =
            this.tsApi &&
            report.items.some((d) => d.code === TsgoDiagnosticCode.VIRTUAL_CODE_PROBLEMS)
                ? await relocateVirtualCodeDiagnostics(this.tsApi, document, () =>
                      this.astLoader.loadTemplateAst(document)
                  ).catch(log('Error placing virtual code diagnostics'))
                : undefined;

        let items = transformDiagnostics(report.items, { document, virtualCode });
        if (this.tsApi) {
            const unresolved = await findUnresolvedSvelteImports(
                this.tsApi,
                document.uri,
                document.getText()
            ).catch(log('Error checking the Svelte imports'));
            if (unresolved) {
                items = addUnresolvedSvelteImports(items, unresolved);
            }
        }
        return { ...report, items };
    }

    /** Only forwarded by the client at start tag positions, see `dedupeStartTagCompletions` */
    private async transformCompletion(
        params: CompletionParams,
        result: TsgoCompletionResult
    ): Promise<TsgoCompletionResult> {
        const document = this.docManager.get(params.textDocument.uri);
        if (
            !document ||
            !result ||
            !this.host.getCompletions ||
            !getNodeIfIsInHTMLStartTag(document.html, document.offsetAt(params.position))
        ) {
            return result;
        }
        const svelteCompletions = await this.host.getCompletions(
            params.textDocument,
            params.position
        );
        return dedupeStartTagCompletions(
            result,
            new Set(svelteCompletions.items.map((item) => item.label))
        );
    }

    /**
     * VS Code only asks one highlight provider (the first that returns a non-empty result).
     * So instead of letting the Svelte and TS7 providers compete, the Svelte client defers to
     * TS7 and we merge here, with the same precedence as in TS6 mode: Svelte syntax
     * (blocks, tags, HTML tags, CSS) first, TypeScript otherwise.
     */
    private async transformDocumentHighlight(
        params: TextDocumentPositionParams,
        result: unknown,
        multi: boolean
    ): Promise<unknown> {
        if (!this.docManager.get(params.textDocument.uri)) {
            return result;
        }
        const highlights = await this.host.findDocumentHighlight(
            params.textDocument,
            params.position
        );
        if (!highlights?.length) {
            return result;
        }
        return multi ? [{ uri: params.textDocument.uri, highlights }] : highlights;
    }
}
