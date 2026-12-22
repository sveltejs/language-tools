import { DocumentSymbol, Range, SymbolInformation, SymbolKind } from 'vscode-languageserver';
import { Document } from '../../../lib/documents';
import { isInTag } from '@sveltejs/diagnostics/documents';
import { isBeforeOrEqualToPosition } from '../../../utils';
import { TsApiLocationMapper } from '../TsApiLocationMapper';
import { TsApiAccess } from '../TsApiService';
import type { tsAst } from '../types';

/**
 * TS7 returns no document symbols for the instance script of a Svelte file. svelte2tsx puts its
 * code into `function $$render() { … }`; TS7 (`ProvideDocumentSymbols` in `tsc/internal/ls/symbols.go`)
 * drops a symbol whose name isn't mapped for `DocumentSymbols`, and with it all its children. So the
 * outline loses everything declared in `<script>` (the module script is top level and unaffected).
 *
 * This walks the virtual code like TS7 does, except that a container without a mapped name is
 * transparent: its mapped children take its place. Only symbols inside a script tag are kept (the
 * template's generated code has mapped names too, e.g. `{#each}` variables; TS6 mode filtered those
 * by a list of heuristics instead). Unnamed functions (callbacks) are skipped together with their
 * contents. Positions are mapped with the `DocumentSymbols` feature, like TS7 does.
 *
 * Upstream ask: hoist the mapped children of an unmapped container in TS7 itself. Then this is not
 * needed (`mergeDocumentSymbols` already drops what TS7 returns itself).
 */
export async function getLostDocumentSymbols(
    tsApi: TsApiAccess,
    document: Document
): Promise<DocumentSymbol[]> {
    const symbols = await tsApi.withSourceFile(document.uri, async (_project, sourceFile) => {
        if (!sourceFile.spanMap || sourceFile.originalText !== document.getText()) {
            return [];
        }
        return collectDocumentSymbols(tsApi.astModule, sourceFile, document);
    });
    return symbols ?? [];
}

function collectDocumentSymbols(
    ast: typeof tsAst,
    sourceFile: tsAst.SourceFile,
    document: Document
): DocumentSymbol[] {
    const K = ast.SyntaxKind;
    const mapper = new TsApiLocationMapper(ast);
    const feature = ast.SpanMapFeature.DocumentSymbols;
    const symbolKinds: Partial<Record<tsAst.SyntaxKind, SymbolKind>> = {
        [K.ModuleDeclaration]: SymbolKind.Namespace,
        [K.ClassDeclaration]: SymbolKind.Class,
        [K.ClassExpression]: SymbolKind.Class,
        [K.TypeAliasDeclaration]: SymbolKind.Class,
        [K.InterfaceDeclaration]: SymbolKind.Interface,
        [K.EnumDeclaration]: SymbolKind.Enum,
        [K.ArrowFunction]: SymbolKind.Function,
        [K.FunctionDeclaration]: SymbolKind.Function,
        [K.FunctionExpression]: SymbolKind.Function,
        [K.MethodDeclaration]: SymbolKind.Method,
        [K.MethodSignature]: SymbolKind.Method,
        [K.CallSignature]: SymbolKind.Method,
        [K.GetAccessor]: SymbolKind.Property,
        [K.SetAccessor]: SymbolKind.Property,
        [K.PropertyDeclaration]: SymbolKind.Property,
        [K.PropertySignature]: SymbolKind.Property,
        [K.PropertyAssignment]: SymbolKind.Property,
        [K.ShorthandPropertyAssignment]: SymbolKind.Property,
        [K.IndexSignature]: SymbolKind.Property,
        [K.Constructor]: SymbolKind.Constructor,
        [K.ConstructSignature]: SymbolKind.Constructor,
        [K.EnumMember]: SymbolKind.EnumMember
    };

    const childrenOf = (node: tsAst.Node | undefined): DocumentSymbol[] => {
        const symbols: DocumentSymbol[] = [];
        node?.forEachChild((child) => {
            symbols.push(...visit(child));
            return undefined;
        });
        return symbols;
    };

    const symbol = (
        node: tsAst.Node,
        name: tsAst.Node | undefined,
        children: DocumentSymbol[],
        fallbackName?: string
    ): DocumentSymbol[] => {
        const nameNode = name ?? node;
        const text =
            name && (name.kind === K.Identifier || 'text' in name)
                ? ((name as any).text ?? name.getText(sourceFile))
                : fallbackName;
        const nameStart = nameNode.getStart(sourceFile);
        const selectionRange = mapper.toOriginalRange(
            sourceFile,
            nameStart,
            name ? nameNode.end : nameStart,
            feature,
            true
        );
        if (
            !text ||
            !selectionRange ||
            (!isInTag(selectionRange.start, document.scriptInfo) &&
                !isInTag(selectionRange.start, document.moduleScriptInfo))
        ) {
            // not shown by TS7 either: hand the children up
            return children;
        }
        let range =
            mapper.toOriginalRange(sourceFile, node.getStart(sourceFile), node.end, feature) ??
            selectionRange;
        if (
            !isBeforeOrEqualToPosition(selectionRange.start, range.start) ||
            !isBeforeOrEqualToPosition(range.end, selectionRange.end)
        ) {
            range = selectionRange;
        }
        return [
            {
                name: text,
                kind: symbolKinds[node.kind] ?? SymbolKind.Variable,
                range,
                selectionRange,
                children
            }
        ];
    };

    /** Symbols for `node`: one, or (transparent node) those of its descendants */
    const visit = (node: tsAst.Node): DocumentSymbol[] => {
        const n = node as any;
        switch (node.kind) {
            case K.ImportDeclaration:
            case K.ImportEqualsDeclaration:
                // like TS7 for top-level imports (svelte2tsx hoists them)
                return [];
            case K.ClassDeclaration:
            case K.ClassExpression:
            case K.InterfaceDeclaration:
            case K.EnumDeclaration:
                return symbol(node, n.name, childrenOf(node));
            case K.Constructor:
                return symbol(node, undefined, childrenOf(n.body), 'constructor');
            case K.ModuleDeclaration:
            case K.FunctionDeclaration:
            case K.FunctionExpression:
            case K.ArrowFunction:
            case K.MethodDeclaration:
            case K.GetAccessor:
            case K.SetAccessor:
                // skip unnamed callbacks etc.
                return n.name ? symbol(node, n.name, childrenOf(n.body)) : [];
            case K.VariableDeclaration:
            case K.BindingElement:
            case K.PropertyAssignment:
            case K.PropertyDeclaration:
                if (!n.name) {
                    return [];
                }
                return ast.isBindingPattern(n.name)
                    ? childrenOf(n.name)
                    : symbol(node, n.name, childrenOf(n.initializer));
            case K.MethodSignature:
            case K.PropertySignature:
            case K.CallSignature:
            case K.ConstructSignature:
            case K.IndexSignature:
            case K.EnumMember:
            case K.ShorthandPropertyAssignment:
            case K.TypeAliasDeclaration:
                return symbol(node, n.name, []);
            default:
                return childrenOf(node);
        }
    };

    return childrenOf(sourceFile);
}

function symbolKey(name: string, range: Range) {
    return `${name}|${range.start.line}:${range.start.character}`;
}

/**
 * Adds `extra` to TS7's result, skipping symbols TS7 already has (with their subtree), so this
 * keeps working once TS7 returns them itself. Flat `SymbolInformation[]` if TS7 answered flat.
 */
export function mergeDocumentSymbols(
    result: DocumentSymbol[] | SymbolInformation[] | null,
    extra: DocumentSymbol[],
    uri: string
): DocumentSymbol[] | SymbolInformation[] | null {
    if (extra.length === 0) {
        return result;
    }
    const isFlat = !!result?.length && 'location' in result[0];
    const known = new Set<string>();
    const record = (s: DocumentSymbol | SymbolInformation) => {
        if ('location' in s) {
            known.add(symbolKey(s.name, s.location.range));
        } else {
            // TS7's selection range is the name, its range the declaration
            known.add(symbolKey(s.name, s.selectionRange));
            s.children?.forEach(record);
        }
    };
    result?.forEach(record);

    const prune = (symbols: DocumentSymbol[]): DocumentSymbol[] =>
        symbols
            .filter((s) => !known.has(symbolKey(s.name, s.selectionRange)))
            .map((s) => ({ ...s, children: s.children && prune(s.children) }));
    const added = prune(extra);
    if (added.length === 0) {
        return result;
    }

    if (isFlat) {
        const flatten = (symbols: DocumentSymbol[], containerName?: string): SymbolInformation[] =>
            symbols.flatMap((s) => [
                {
                    name: s.name,
                    kind: s.kind,
                    location: { uri, range: s.selectionRange },
                    containerName
                },
                ...flatten(s.children ?? [], s.name)
            ]);
        return [...(result as SymbolInformation[]), ...flatten(added)];
    }
    return [...((result as DocumentSymbol[] | null) ?? []), ...added];
}
