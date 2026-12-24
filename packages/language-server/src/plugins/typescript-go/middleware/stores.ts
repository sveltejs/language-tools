import {
    Location,
    LocationLink,
    Position,
    PrepareRenameParams,
    PrepareRenameResult,
    Range,
    ReferenceParams,
    RenameParams,
    TextDocumentPositionParams,
    TextEdit,
    WorkspaceEdit
} from 'vscode-languageserver';
import { isNotNullOrUndefined, isPositionEqual, normalizeUri } from '../../../utils';
import { TsApiLocationMapper } from '../TsApiLocationMapper';
import { TsApiService } from '../TsApiService';
import type { tsApiAsync, tsAst } from '../types';
import { crossProjectResults, dedupeBy } from '../utils';

/** Has to match the extension's `$store` rename middleware */
export const StoreBindingRequest = '$/tsgoStoreBinding';

export interface StoreBinding {
    uri: string;
    position: Position;
}

const storeGetName = '__sveltets_2_store_get';

export interface RequestContext {
    project: tsApiAsync.Project;
    mapper: TsApiLocationMapper;
}

/** `let $store = __sveltets_2_store_get(store)`, the hidden declaration of a `$store` subscription */
export interface Subscription {
    /** The `$store` variable name */
    name: tsAst.Identifier;
    /** The `store` argument */
    store: tsAst.Identifier;
}

type DefinitionResult = Location | Location[] | LocationLink[] | null;

/** `node` if it's the hidden `let $store = __sveltets_2_store_get(store)` */
function asSubscription(ast: typeof tsAst, node: tsAst.Node): Subscription | undefined {
    if (
        !ast.isVariableDeclaration(node) ||
        !ast.isIdentifier(node.name) ||
        !node.initializer ||
        !ast.isCallExpression(node.initializer)
    ) {
        return undefined;
    }
    const { expression, arguments: args } = node.initializer;
    const store = args[0];
    if (
        !ast.isIdentifier(expression) ||
        expression.text !== storeGetName ||
        !store ||
        !ast.isIdentifier(store)
    ) {
        return undefined;
    }
    return { name: node.name, store };
}

/** The subscription whose store argument is `node` */
export function subscriptionOfArgument(
    ast: typeof tsAst,
    node: tsAst.Node
): Subscription | undefined {
    const declaration = node.parent?.parent;
    const subscription = declaration && asSubscription(ast, declaration);
    return subscription && sameNode(subscription.store, node) ? subscription : undefined;
}

/** Resolves each entry's definition and references concurrently (definition is also resolved when unused so stale snapshots fail closed) */
async function getResolvedReferenceEntries(ctx: RequestContext, node: tsAst.Node) {
    const entries = await ctx.project.languageService.getReferencedSymbolsForNode(
        node,
        node.getStart()
    );
    return Promise.all(
        entries.map(async (entry) => {
            const [definition, references] = await Promise.all([
                entry.definition.resolve(),
                resolveAll(entry.references)
            ]);
            return { definition, references };
        })
    );
}

/**
 * The `$store` usages of a subscription in the original files (its declaration is unmapped and
 * drops out). With a `feature`, only the usages that feature may see, like in TS7's LSP.
 */
export async function findSubscriptionUsages(
    ctx: RequestContext,
    subscription: Subscription,
    feature?: tsAst.SpanMapFeature
): Promise<Location[]> {
    const entries = await getResolvedReferenceEntries(ctx, subscription.name);
    return entries
        .flatMap((entry) => entry.references)
        .map((node) => ctx.mapper.toOriginalLocation(node, feature))
        .filter(isNotNullOrUndefined);
}

/**
 * Subscriptions of the store `node` refers to, in all files.
 *
 * Only resolves the references in Svelte files: subscriptions (the hidden
 * `__sveltets_2_store_get(store)`) only exist in their virtual code, and resolving a reference
 * fetches the AST of its file. For an identifier that is used all over a project, that would be most
 * of the work, and this runs for every references and rename request.
 */
async function findSubscriptions(
    ast: typeof tsAst,
    ctx: RequestContext,
    node: tsAst.Node
): Promise<Subscription[]> {
    const entries = await ctx.project.languageService.getReferencedSymbolsForNode(
        node,
        node.getStart()
    );
    const references = await resolveAll(
        entries
            .flatMap((entry) => entry.references)
            .filter((reference) => reference.path.endsWith('.svelte'))
    );
    return references
        .map((reference) => subscriptionOfArgument(ast, reference))
        .filter(isNotNullOrUndefined);
}

/**
 * `$store` <-> `store` for references, definition/implementation and rename.
 *
 * svelte2tsx emits one unmapped `let $store = __sveltets_2_store_get(store);` per subscribed store, so
 * TS7's LSP sees `store` and `$store` as unrelated variables (rename of either side breaks code, the
 * definition of `$store` is empty). The TS7 API sees the virtual code, so we can follow that hidden
 * declaration semantically: from `$store` to its store, and from a store to every subscription of
 * it, in any file. TS7 still does scoping, aliases and cross-file work.
 *
 * Rename starting at `$store` needs TS7's rename at the `store` binding, which only the extension can
 * request (`StoreBindingRequest` gives it the position). Its result comes back through `rename`.
 */
export class TsgoStores {
    constructor(
        private readonly api: TsApiService,
        /** Text of the document as the Svelte language server knows it, if open */
        private readonly getDocumentText: (uri: string) => string | undefined
    ) {}

    private get ast() {
        return this.api.astModule;
    }

    /**
     * References of `$store`/`store`: both sides, plus the `$store` usages of every subscription.
     * `result` is TS7's answer, which this adds to.
     */
    async references(
        params: ReferenceParams,
        result: Location[] | null
    ): Promise<Location[] | null> {
        const references = await this.withIdentifiers(
            params,
            this.ast.SpanMapFeature.References,
            async (ctx, identifier) => {
                const subscription = await this.getSubscriptionAt(ctx, identifier);
                if (subscription) {
                    // From `$store`: TS7 only has the `$store` usages of this file
                    return this.findStoreReferences(
                        ctx,
                        subscription.store,
                        params.context.includeDeclaration
                    );
                }
                // From a store: TS7 has everything but the `$store` usages. Other identifiers have
                // no subscriptions, TS7's answer is complete
                const subscriptions = await findSubscriptions(this.ast, ctx, identifier);
                return subscriptions.length ? this.findAllUsages(ctx, subscriptions) : undefined;
            }
        );
        if (!references) {
            return result;
        }
        return dedupeBy([...(result ?? []), ...references.flat()], (loc) => [
            normalizeUri(loc.uri),
            loc.range
        ]);
    }

    /** TS7 finds nothing for `$store`, so go where `store` goes */
    async definition(
        params: TextDocumentPositionParams,
        result: DefinitionResult
    ): Promise<DefinitionResult> {
        if (result && (!Array.isArray(result) || result.length)) {
            return result;
        }
        const links = await this.withSubscriptions(
            params,
            this.ast.SpanMapFeature.Definition,
            async (ctx, identifier, subscription) => {
                const origin = ctx.mapper.toOriginalLocation(identifier);
                if (!origin) {
                    return undefined;
                }
                const checker = ctx.project.checker;
                let symbol = await checker.getSymbolAtLocation(subscription.store);
                if (symbol && symbol.flags & this.api.apiModule.SymbolFlags.Alias) {
                    symbol = await checker.getAliasedSymbol(symbol);
                }
                return (await resolveAll(symbol?.declarations))
                    .map((declaration) => this.toLocationLink(ctx, declaration, origin.range))
                    .filter(isNotNullOrUndefined);
            }
        );
        const flattened = links?.flat();
        return flattened?.length
            ? dedupeBy(flattened, (link) => [
                  normalizeUri(link.targetUri),
                  link.targetSelectionRange
              ])
            : result;
    }

    /** Only `store` of `$store` is renamed, like in TS6 */
    async prepareRename(
        params: PrepareRenameParams,
        result: PrepareRenameResult | null
    ): Promise<PrepareRenameResult | null> {
        const prepared = await this.withSubscription(
            params,
            this.ast.SpanMapFeature.Rename,
            async (ctx, identifier) => {
                const location = ctx.mapper.toOriginalLocation(identifier);
                if (!location) {
                    return undefined;
                }
                const { start, end } = location.range;
                return {
                    range: Range.create(Position.create(start.line, start.character + 1), end),
                    placeholder: identifier.text.slice(1)
                };
            }
        );
        return prepared ?? result;
    }

    /**
     * Where the store of the `$store` at the position is bound in this file (import, declaration).
     * Null means that there is no store subscription at the position: the caller then uses TS7's
     * own rename. So this throws instead if it can't tell (TS7's snapshot doesn't match the
     * document), because TS7's rename of a `$store` breaks the code.
     */
    async getStoreBinding(params: TextDocumentPositionParams): Promise<StoreBinding | null> {
        const binding = await this.withSubscription(
            params,
            this.ast.SpanMapFeature.Rename,
            (ctx, _identifier, subscription) => this.getLocalBinding(ctx, subscription.store),
            true
        );
        return binding ? { uri: binding.uri, position: binding.range.start } : null;
    }

    /**
     * Renaming a store also renames its `$store` usages, in every file whose local binding TS7
     * renames: `old` -> `new`, or `old` -> `old as new` (renaming at an import specifier). Not for
     * `new as old` (TS keeps the local name when renaming the export) or aliased imports.
     */
    async rename(
        params: RenameParams,
        result: WorkspaceEdit | null
    ): Promise<WorkspaceEdit | null> {
        if (!result) {
            return result;
        }
        const newName = params.newName;
        await this.withIdentifiers(
            params,
            this.ast.SpanMapFeature.Rename,
            async (ctx, identifier) => {
                if (await this.getSubscriptionAt(ctx, identifier)) {
                    // starts at `$store`: the extension renames `store` instead, which comes back here
                    return;
                }
                const editsByUri = getTextEdits(result);
                for (const subscription of await findSubscriptions(this.ast, ctx, identifier)) {
                    const binding = await this.getLocalBinding(ctx, subscription.store);
                    const edits = binding && editsByUri.get(normalizeUri(binding.uri));
                    const renamesLocalBinding = edits?.some(
                        (edit) =>
                            sameRange(edit.range, binding!.range) &&
                            (edit.newText === newName || edit.newText.endsWith(` as ${newName}`))
                    );
                    if (!edits || !renamesLocalBinding) {
                        continue;
                    }
                    const usages = await findSubscriptionUsages(
                        ctx,
                        subscription,
                        this.ast.SpanMapFeature.References
                    );
                    for (const usage of usages) {
                        if (!edits.some((edit) => sameRange(edit.range, usage.range))) {
                            edits.push({ range: usage.range, newText: '$' + newName });
                        }
                    }
                }
            }
        );
        return result;
    }

    private withSubscription<T>(
        params: TextDocumentPositionParams,
        feature: tsAst.SpanMapFeature,
        fn: (
            ctx: RequestContext,
            identifier: tsAst.Identifier,
            subscription: Subscription
        ) => Promise<T | undefined>,
        failOnStaleSnapshot = false
    ): Promise<T | undefined> {
        if (!params.textDocument.uri.endsWith('.svelte')) {
            return Promise.resolve(undefined);
        }
        return this.withIdentifier(
            params,
            feature,
            async (ctx, identifier) => {
                const subscription = await this.getSubscriptionAt(ctx, identifier);
                return subscription && fn(ctx, identifier, subscription);
            },
            failOnStaleSnapshot
        );
    }

    private async withSubscriptions<T>(
        params: TextDocumentPositionParams,
        feature: tsAst.SpanMapFeature,
        fn: (
            ctx: RequestContext,
            identifier: tsAst.Identifier,
            subscription: Subscription
        ) => Promise<T | undefined>
    ): Promise<T[] | undefined> {
        if (!params.textDocument.uri.endsWith('.svelte')) {
            return undefined;
        }
        return this.withIdentifiers(params, feature, async (ctx, identifier) => {
            const subscription = await this.getSubscriptionAt(ctx, identifier);
            return subscription && fn(ctx, identifier, subscription);
        });
    }

    private async withIdentifier<T>(
        params: TextDocumentPositionParams,
        feature: tsAst.SpanMapFeature,
        fn: (ctx: RequestContext, identifier: tsAst.Identifier) => Promise<T | undefined>,
        /** Throw instead of answering undefined ("nothing there") if TS7's snapshot is stale */
        failOnStaleSnapshot = false
    ): Promise<T | undefined> {
        const uri = params.textDocument.uri;
        return this.api.withSourceFile(uri, async (project, sourceFile) => {
            return this.withIdentifierInProject(
                params,
                project,
                sourceFile,
                feature,
                fn,
                failOnStaleSnapshot
            );
        });
    }

    private async withIdentifiers<T>(
        params: TextDocumentPositionParams,
        feature: tsAst.SpanMapFeature,
        fn: (ctx: RequestContext, identifier: tsAst.Identifier) => Promise<T | undefined>
    ): Promise<T[] | undefined> {
        const uri = params.textDocument.uri;
        const fullResult = await this.api.withAllProjectsForFile(
            uri,
            async (defaultProject, otherProjects) => {
                return crossProjectResults(defaultProject, otherProjects, async (project) => {
                    const sourceFile = await project.program.getSourceFile({ uri });
                    if (!sourceFile) {
                        return null;
                    }
                    const result = await this.withIdentifierInProject(
                        params,
                        project,
                        sourceFile,
                        feature,
                        fn
                    );
                    return result === undefined ? null : [result];
                });
            }
        );
        return fullResult ?? undefined;
    }

    private async withIdentifierInProject<T>(
        params: TextDocumentPositionParams,
        project: tsApiAsync.Project,
        sourceFile: tsAst.SourceFile,
        feature: tsAst.SpanMapFeature,
        fn: (ctx: RequestContext, identifier: tsAst.Identifier) => Promise<T | undefined>,
        failOnStaleSnapshot = false
    ): Promise<T | undefined> {
        const documentText = this.getDocumentText(params.textDocument.uri);
        if (documentText !== undefined && documentText !== sourceFile.originalText) {
            // TS7's snapshot is ahead of or behind what the response was computed for
            if (failOnStaleSnapshot) {
                throw new Error("TypeScript's snapshot doesn't match the document");
            }
            return undefined;
        }
        const ctx: RequestContext = { project, mapper: new TsApiLocationMapper(this.ast) };
        const offset = ctx.mapper.toOriginalOffset(sourceFile, params.position);
        for (const virtualOffset of ctx.mapper.toVirtualOffsets(sourceFile, offset, feature)) {
            const token = this.ast.getTouchingToken(sourceFile, virtualOffset);
            if (token && this.ast.isIdentifier(token)) {
                return fn(ctx, token);
            }
        }
        return undefined;
    }

    /** The subscription `identifier` (a `$store` usage) refers to */
    private async getSubscriptionAt(
        ctx: RequestContext,
        identifier: tsAst.Identifier
    ): Promise<Subscription | undefined> {
        if (!identifier.text.startsWith('$') || identifier.text.startsWith('$$')) {
            return undefined;
        }
        const symbol = await ctx.project.checker.getSymbolAtLocation(identifier);
        const declarations = await resolveAll(symbol?.declarations);
        return declarations.map((d) => asSubscription(this.ast, d)).find(isNotNullOrUndefined);
    }

    /** References of the store `node` refers to, plus the `$store` usages of its subscriptions */
    private async findStoreReferences(
        ctx: RequestContext,
        node: tsAst.Node,
        includeDeclaration: boolean
    ): Promise<Location[]> {
        const resolved = await getResolvedReferenceEntries(ctx, node);
        const locations: Location[] = [];
        const subscriptions: Subscription[] = [];
        for (const { definition, references } of resolved) {
            const definitionName = definition && getDeclarationName(this.ast, definition);
            for (const reference of references) {
                const subscription = subscriptionOfArgument(this.ast, reference);
                if (subscription) {
                    subscriptions.push(subscription);
                    continue;
                }
                if (!includeDeclaration && definitionName && sameNode(definitionName, reference)) {
                    continue;
                }
                const location = ctx.mapper.toOriginalLocation(
                    reference,
                    this.ast.SpanMapFeature.References
                );
                if (location) {
                    locations.push(location);
                }
            }
        }
        return [...locations, ...(await this.findAllUsages(ctx, subscriptions))];
    }

    private async findAllUsages(
        ctx: RequestContext,
        subscriptions: Subscription[]
    ): Promise<Location[]> {
        const usages = await Promise.all(
            subscriptions.map((s) =>
                findSubscriptionUsages(ctx, s, this.ast.SpanMapFeature.References)
            )
        );
        return usages.flat();
    }

    /** The local binding of the store `store` (argument of a subscription) in its file */
    private async getLocalBinding(ctx: RequestContext, store: tsAst.Identifier) {
        const symbol = await ctx.project.checker.getSymbolAtLocation(store);
        const [declaration] = await resolveAll(symbol?.declarations);
        const name = declaration && getDeclarationName(this.ast, declaration);
        return name && ctx.mapper.toOriginalLocation(name, this.ast.SpanMapFeature.Rename);
    }

    private toLocationLink(
        ctx: RequestContext,
        declaration: tsAst.Node,
        originSelectionRange: Range
    ): LocationLink | undefined {
        const feature = this.ast.SpanMapFeature.Definition;
        const selection = ctx.mapper.toOriginalLocation(
            getDeclarationName(this.ast, declaration) ?? declaration,
            feature
        );
        if (!selection) {
            return undefined;
        }
        const target = ctx.mapper.toOriginalLocation(declaration, feature) ?? selection;
        return {
            originSelectionRange,
            targetUri: selection.uri,
            targetRange: target.range,
            targetSelectionRange: selection.range
        };
    }
}

function getDeclarationName(ast: typeof tsAst, declaration: tsAst.Node): tsAst.Node | undefined {
    const name = (declaration as { name?: tsAst.Node }).name;
    return name && ast.isIdentifier(name) ? name : undefined;
}

async function resolveAll<T extends tsAst.Node>(
    handles: readonly tsApiAsync.NodeHandle<T>[] | undefined
): Promise<T[]> {
    return (await Promise.all((handles ?? []).map((h) => h.resolve()))).filter(
        isNotNullOrUndefined
    ) as T[];
}

function sameNode(a: tsAst.Node, b: tsAst.Node) {
    return (
        a.pos === b.pos &&
        a.end === b.end &&
        a.getSourceFile()?.fileName === b.getSourceFile()?.fileName
    );
}

/** The text edits of a workspace edit by normalized uri, as mutable arrays of the edit itself */
function getTextEdits(edit: WorkspaceEdit): Map<string, TextEdit[]> {
    const result = new Map<string, TextEdit[]>();
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) {
        result.set(normalizeUri(uri), edits);
    }
    for (const change of edit.documentChanges ?? []) {
        if ('textDocument' in change) {
            result.set(normalizeUri(change.textDocument.uri), change.edits as TextEdit[]);
        }
    }
    return result;
}

function sameRange(a: Range, b: Range) {
    return isPositionEqual(a.start, b.start) && isPositionEqual(a.end, b.end);
}
