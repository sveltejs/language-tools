import { CancellationToken } from 'vscode-languageserver-protocol';
import { Location } from 'vscode-languageserver-types';
import { isNotNullOrUndefined, pathToUrl } from '../../../utils';
import { TsApiLocationMapper } from '../TsApiLocationMapper';
import { TsApiService } from '../TsApiService';
import type { tsApiAsync, tsAst } from '../types';
import { crossProjectResults, trackNewInSet } from '../utils';

export async function findComponentReferences(
    tsApiService: TsApiService,
    uri: string,
    includeDeclaration: boolean,
    cancellationToken?: CancellationToken
): Promise<Location[] | null> {
    const ast = tsApiService.astModule;

    const loadProjectResult = async (
        project: tsApiAsync.Project,
        seen?: Set<string> | undefined
    ) => {
        if (cancellationToken?.isCancellationRequested) {
            return null;
        }
        const file = await project.program.getSourceFile({ uri });
        if (!file) {
            return null;
        }
        const node = findDefinitionNode(ast, file);
        if (!node) {
            return null;
        }

        const refs = await project.languageService.getReferencedSymbolsForNode(
            node,
            node.getStart()
        );
        if (cancellationToken?.isCancellationRequested) {
            return null;
        }

        const locationPromises: Promise<Location | null>[] = [];
        const mapper = new TsApiLocationMapper(ast);
        for (const entry of refs) {
            const declarations = includeDeclaration
                ? undefined
                : (
                      await waitWithCancellation(
                          entry.symbol?.declarations?.map((v) => v.resolve()) ?? [],
                          cancellationToken
                      )
                  ).filter(isNotNullOrUndefined);

            if (cancellationToken?.isCancellationRequested) {
                return null;
            }
            for (const ref of entry.references) {
                locationPromises.push(
                    ref.resolve().then((resolved) => {
                        if (!resolved || isDeclarationOfSymbol(ast, declarations, resolved)) {
                            return null;
                        }
                        if (seen) {
                            const key = ref.path + "-" + resolved.pos + '-' + resolved.end;
                            if (!trackNewInSet(seen, key)) {
                                return null;
                            }
                        }
                        const sourceFile = resolved.getSourceFile();
                        // Undefined for references in generated code (e.g. svelte2tsx's hidden helpers), which
                        // otherwise map to an insertion point with "none" fidelity
                        const span =
                            sourceFile &&
                            mapper.toOriginalSpan(
                                sourceFile,
                                resolved.getStart(),
                                resolved.end,
                                ast.SpanMapFeature.References
                            );
                        if (!span) {
                            return null;
                        }
                        if (
                            sourceFile.spanMap &&
                            // svelte2tsx anchors the default export at the start of the file (go-to-definition),
                            // and only start tags (not `</Component>`) should be reported
                            (span.start === 0 ||
                                (span.start >= 2 &&
                                    sourceFile.originalText.startsWith('</', span.start - 2)))
                        ) {
                            return null;
                        }
                        return {
                            uri: pathToUrl(sourceFile.fileName),
                            range: mapper.toRange(sourceFile, span.start, span.end)
                        };
                    })
                );
            }
        }

        return (await waitWithCancellation(locationPromises, cancellationToken)).filter(
            isNotNullOrUndefined
        );
    };

    const result = await tsApiService.withAllProjectsForFile(
        uri,
        async (defaultProject, otherProjects) => {
            return crossProjectResults(defaultProject, otherProjects, loadProjectResult);
        }
    );

    return result ?? null;
}

function findDefinitionNode(ast: typeof tsAst, file: tsAst.SourceFile) {
    for (const statement of file.statements) {
        if (
            ast.isClassDeclaration(statement) &&
            statement.modifierFlags & ast.ModifierFlags.Default
        ) {
            return statement.name;
        }
        if (ast.isExportAssignment(statement) && ast.isIdentifier(statement.expression)) {
            return statement.expression;
        }
    }
    return null;
}

function isDeclarationOfSymbol(
    ast: typeof tsAst,
    symbolDeclarations: tsAst.Node[] | undefined,
    node: tsAst.Node
): boolean {
    if (!symbolDeclarations) {
        return false;
    }
    const declaration = getDeclarationFromName(ast, node);
    return symbolDeclarations.some((decl) => decl === declaration);
}

function getDeclarationFromName(ast: typeof tsAst, name: tsAst.Node) {
    const parent = name.parent;
    if (!parent) {
        return undefined;
    }

    const { SyntaxKind } = ast;
    switch (name.kind) {
        case SyntaxKind.StringLiteral:
        case SyntaxKind.NoSubstitutionTemplateLiteral:
        case SyntaxKind.NumericLiteral:
            if (ast.isComputedPropertyName(parent)) {
                return parent.parent;
            }
            break;
        case SyntaxKind.Identifier:
            if (isDeclaration(ast, parent)) {
                return parent;
            } else if (ast.isQualifiedName(parent)) {
                const tag = parent.parent;
                return ast.isJSDocParameterTag(tag) && tag.name === parent ? tag : undefined;
            }
            break;
        case SyntaxKind.PrivateIdentifier:
            if (isDeclaration(ast, parent) && parent.name === name) {
                return parent;
            }
            break;
    }

    return undefined;
}

function isDeclaration(
    ast: typeof tsAst,
    node: tsAst.Node
): node is tsAst.Declaration & { name?: tsAst.DeclarationName } {
    if (node.kind === ast.SyntaxKind.TypeParameter) {
        return !!node.parent && node.parent.kind !== ast.SyntaxKind.JSDocTemplateTag;
    }

    const { SyntaxKind } = ast;
    const kind = node.kind;
    return (
        kind === SyntaxKind.ArrowFunction ||
        kind === SyntaxKind.BindingElement ||
        kind === SyntaxKind.ClassDeclaration ||
        kind === SyntaxKind.ClassExpression ||
        kind === SyntaxKind.ClassStaticBlockDeclaration ||
        kind === SyntaxKind.Constructor ||
        kind === SyntaxKind.EnumDeclaration ||
        kind === SyntaxKind.EnumMember ||
        kind === SyntaxKind.ExportSpecifier ||
        kind === SyntaxKind.FunctionDeclaration ||
        kind === SyntaxKind.FunctionExpression ||
        kind === SyntaxKind.GetAccessor ||
        kind === SyntaxKind.ImportClause ||
        kind === SyntaxKind.ImportEqualsDeclaration ||
        kind === SyntaxKind.ImportSpecifier ||
        kind === SyntaxKind.InterfaceDeclaration ||
        kind === SyntaxKind.JsxAttribute ||
        kind === SyntaxKind.MethodDeclaration ||
        kind === SyntaxKind.MethodSignature ||
        kind === SyntaxKind.ModuleDeclaration ||
        kind === SyntaxKind.NamespaceExportDeclaration ||
        kind === SyntaxKind.NamespaceImport ||
        kind === SyntaxKind.NamespaceExport ||
        kind === SyntaxKind.Parameter ||
        kind === SyntaxKind.PropertyAssignment ||
        kind === SyntaxKind.PropertyDeclaration ||
        kind === SyntaxKind.PropertySignature ||
        kind === SyntaxKind.SetAccessor ||
        kind === SyntaxKind.ShorthandPropertyAssignment ||
        kind === SyntaxKind.TypeAliasDeclaration ||
        kind === SyntaxKind.VariableDeclaration ||
        kind === SyntaxKind.JSDocTypedefTag ||
        kind === SyntaxKind.JSDocCallbackTag ||
        kind === SyntaxKind.JSDocPropertyTag ||
        kind === SyntaxKind.NamedTupleMember
    );
}

async function waitWithCancellation<T>(
    promises: Promise<T>[],
    cancellationToken: CancellationToken | undefined
): Promise<T[]> {
    if (cancellationToken == null) {
        return await Promise.all(promises);
    }
    if (cancellationToken.isCancellationRequested) {
        return [];
    }

    const all = Promise.all(promises);
    // After a cancellation the API snapshot is released while requests may still be in flight.
    // Their failures don't matter anymore, but must not become unhandled rejections.
    all.catch(() => {});
    let listener: { dispose(): void } | undefined;
    try {
        return await Promise.race([
            all,
            new Promise<T[]>((resolve) => {
                listener = cancellationToken.onCancellationRequested(() => resolve([]));
            })
        ]);
    } finally {
        listener?.dispose();
    }
}
