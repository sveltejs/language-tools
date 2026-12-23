import MagicString from 'magic-string';
import { Node } from 'estree-walker';
import type ts from 'typescript';
import type { TsFacade } from '../facade';
import {
    createScriptParseRequest,
    getBinaryAssignmentExpr,
    isNotPropertyNameOfImport,
    moveNode,
    parseScriptRequest
} from './utils/tsAst';
import { ExportedNames, is$$PropsDeclaration } from './nodes/ExportedNames';
import { ImplicitTopLevelNames } from './nodes/ImplicitTopLevelNames';
import { ComponentEvents, is$$EventsDeclaration } from './nodes/ComponentEvents';
import { Scope } from './utils/Scope';
import { handleTypeAssertion } from './nodes/handleTypeAssertion';
import { ImplicitStoreValues } from './nodes/ImplicitStoreValues';
import { Generics } from './nodes/Generics';
import { is$$SlotsDeclaration } from './nodes/slot';
import { moveAllInstanceImports } from './nodes/handleImportDeclaration';
import { InterfacesAndTypes } from './nodes/InterfacesAndTypes';
import { ModuleAst } from './processModuleScriptTag';
import {
    rewriteExternalImportsInNode,
    RewriteExternalImportsOptions
} from '../helpers/rewriteExternalImports';
import { hasTsDirective, SpanMapGenerator } from '../utils/spanMap';
import type { DirectiveTarget } from './nodes/Stores';
import { handleReactiveStatementDiagnostics } from './nodes/reactiveStatementDiagnostics';

export interface InstanceScriptProcessResult {
    exportedNames: ExportedNames;
    events: ComponentEvents;
    uses$$props: boolean;
    uses$$restProps: boolean;
    uses$$slots: boolean;
    uses$$SlotsInterface: boolean;
    generics: Generics;
    /** Can only be true in Svelte 5 */
    hasTopLevelAwait: boolean;
}

interface PendingStoreResolution {
    node: ts.Identifier;
    parent: ts.Node;
    scope: Scope;
    isPropsId: boolean;
}

export function processInstanceScriptContent(
    ts: TsFacade,
    str: MagicString,
    script: Node,
    events: ComponentEvents,
    implicitStoreValues: ImplicitStoreValues,
    mode: 'ts' | 'dts',
    moduleAst: ModuleAst | undefined,
    isTSFile: boolean,
    basename: string,
    isSvelte5Plus: boolean,
    isRunes: boolean,
    emitJsDoc: boolean,
    rewriteExternalImports?: RewriteExternalImportsOptions,
    spanMapGenerator: SpanMapGenerator | undefined = undefined
): InstanceScriptProcessResult {
    const htmlx = str.original;
    const tsAst = parseScriptRequest(ts, createScriptParseRequest(ts, htmlx, script, false));
    const astOffset = script.content.start;
    const exportedNames = new ExportedNames(
        ts,
        str,
        astOffset,
        basename,
        isTSFile,
        isSvelte5Plus,
        isRunes,
        emitJsDoc,
        spanMapGenerator
    );
    const generics = new Generics(ts, str, astOffset, script, spanMapGenerator);
    const interfacesAndTypes = new InterfacesAndTypes();

    if (moduleAst) {
        moduleAst.tsAst.forEachChild((n) =>
            exportedNames.hoistableInterfaces.analyzeModuleScriptNode(n)
        );
    }

    const implicitTopLevelNames = new ImplicitTopLevelNames(ts, str, astOffset);
    /** Top-level `$:` statements */
    const reactiveStatements: ts.LabeledStatement[] = [];
    let uses$$props = false;
    let uses$$restProps = false;
    let uses$$slots = false;
    let uses$$SlotsInterface = false;
    let hasTopLevelAwait = false;

    //track if we are in a declaration scope
    let isDeclaration = false;

    //track the variable declaration node
    let variableDeclarationNode: ts.VariableDeclaration | null = null;

    //track $store variables since we are only supposed to give top level scopes special treatment, and users can declare $blah variables at higher scopes
    //which prevents us just changing all instances of Identity that start with $
    let pendingStoreResolutions: PendingStoreResolution[] = [];

    let scope = new Scope();
    const rootScope = scope;

    //track is the variable declared as `props` comes from `$props()`
    let isPropsDeclarationRune = false;

    const pushScope = () => (scope = new Scope(scope));
    const popScope = () => (scope = scope.parent);

    const hasDirectives =
        spanMapGenerator && !spanMapGenerator.declarationMode && htmlx.includes('@ts-');
    const resolveStore = (pending: PendingStoreResolution) => {
        let { node, scope } = pending;
        const name = (node as ts.Identifier).text;
        while (scope) {
            if (scope.declared.has(name)) {
                //we were manually declared, this isn't a store access.
                return;
            }
            scope = scope.parent;
        }
        const storename = node.getText().slice(1);
        const start = astOffset + node.getStart(tsAst);
        const target = hasDirectives
            ? getDirectiveTarget(ts, node, tsAst, htmlx, astOffset, start)
            : undefined;
        implicitStoreValues.accessedStores.add(storename, start, target);
    };

    const handleIdentifier = (ident: ts.Identifier, parent: ts.Node) => {
        spanMapGenerator?.addSourceSpan(astOffset + ident.getStart(tsAst), astOffset + ident.end);

        const text = ident.text;
        if (text === '$$props') {
            uses$$props = true;
            return;
        }
        if (text === '$$restProps') {
            uses$$restProps = true;
            return;
        }
        if (text === '$$slots') {
            uses$$slots = true;
            return;
        }

        if (ts.isLabeledStatement(parent) && parent.label == ident) {
            return;
        }

        //if we are in a variable declaration and the identifier is `props` we check the initializer
        if (
            text === 'props' &&
            variableDeclarationNode &&
            variableDeclarationNode.initializer &&
            ts.isCallExpression(variableDeclarationNode.initializer) &&
            variableDeclarationNode.initializer.getText(tsAst) === '$props()'
        ) {
            isPropsDeclarationRune = true;
        }

        if (isDeclaration || (ts.isParameter(parent) && parent.name === ident)) {
            if (
                isNotPropertyNameOfImport(ts, ident) &&
                (!ts.isBindingElement(ident.parent) || ident.parent.name == ident)
            ) {
                // we are a key, not a name, so don't care
                if (text.startsWith('$') || scope == rootScope) {
                    // track all top level declared identifiers and all $ prefixed identifiers
                    scope.declared.add(text);
                }
            }
        } else {
            //track potential store usage to be resolved
            if (text.startsWith('$')) {
                // Of qualified names, only the root in `typeof $store.x` refers to
                // a value. Even the root of `import('pkg').$type.X` is a member.
                if (ts.isQualifiedName(parent)) {
                    if (parent.left !== ident) return;
                    let owner: ts.Node = parent.parent;
                    while (ts.isQualifiedName(owner)) owner = owner.parent;
                    if (!ts.isTypeQueryNode(owner)) return;
                }
                if (
                    (!ts.isPropertyAccessExpression(parent) || parent.expression == ident) &&
                    (!ts.isPropertyAssignment(parent) || parent.initializer == ident) &&
                    !(ts.isFunctionLike(parent) && parent.name === ident) &&
                    !(ts.isBindingElement(parent) && parent.propertyName === ident) &&
                    !ts.isPropertySignature(parent) &&
                    (!ts.isPropertyDeclaration(parent) || parent.initializer === ident) &&
                    !ts.isTypeReferenceNode(parent) &&
                    !ts.isImportTypeNode(parent) &&
                    !ts.isTypeAliasDeclaration(parent) &&
                    !ts.isInterfaceDeclaration(parent)
                ) {
                    let isPropsId = false;
                    if (
                        text === '$props' &&
                        ts.isPropertyAccessExpression(parent) &&
                        parent.parent &&
                        ts.isCallExpression(parent.parent) &&
                        parent.parent.arguments.length === 0
                    ) {
                        isPropsId = parent.getText(tsAst) === '$props.id';
                    }
                    // Handle the const { ...props } = $props() case
                    const is_rune =
                        (text === '$props' || text === '$derived' || text === '$state') &&
                        ts.isCallExpression(parent) &&
                        ts.isVariableDeclaration(parent.parent) &&
                        parent.parent.name.getText(tsAst).includes(text.slice(1));
                    if (!is_rune) {
                        pendingStoreResolutions.push({ node: ident, parent, scope, isPropsId });
                    }
                }
            }
        }
    };

    moveAllInstanceImports(
        ts,
        tsAst,
        astOffset,
        !!moduleAst,
        script.start,
        str,
        script.content.end,
        spanMapGenerator
    );

    const SK = ts.SyntaxKind;
    // Reuse one callback for every recursive `forEachChild` call; safe because traversal is
    // synchronous and each `walk` frame saves and restores `currentParent` around its children.
    let currentParent: ts.Node = tsAst;
    const walkChild = (child: ts.Node) => walk(child, currentParent);

    const walk = (node: ts.Node, parent: ts.Node) => {
        if (rewriteExternalImports) {
            rewriteExternalImportsInNode(ts, node, rewriteExternalImports, (specifier, rewrite) => {
                str.overwrite(
                    specifier.getStart(tsAst) + astOffset + 1,
                    specifier.getEnd() + astOffset - 1,
                    rewrite.rewritten
                );
            });
        }

        if (parent === tsAst) {
            exportedNames.hoistableInterfaces.analyzeInstanceScriptNode(node);
        }

        let pushedScope = false;
        let resetDeclaration = false;
        let resetVarDecl = false;
        let resetInterface = false;

        if (ts.isBlock(node) || ts.isFunctionLike(node)) {
            pushScope();
            pushedScope = true;
        }

        if (ts.isVariableDeclaration(parent) && parent.name == node) {
            isDeclaration = ts.isIdentifier(node);
            variableDeclarationNode = parent;
            resetDeclaration = true;
            resetVarDecl = true;
        }

        if (ts.isBindingElement(parent) && parent.name == node && ts.isIdentifier(node)) {
            isDeclaration = true;
            resetDeclaration = true;
        }

        switch (node.kind) {
            case SK.Identifier:
                handleIdentifier(node as ts.Identifier, parent);
                break;
            case SK.VariableStatement:
                exportedNames.handleVariableStatement(node as ts.VariableStatement, parent);
                break;
            case SK.FunctionDeclaration:
                exportedNames.handleFunctionDeclaration(node as ts.FunctionDeclaration, parent);
                break;
            case SK.ClassDeclaration:
                exportedNames.handleExportFunctionOrClass(node as ts.ClassDeclaration);
                break;
            case SK.ExportDeclaration:
                exportedNames.handleExportDeclaration(node as ts.ExportDeclaration);
                break;
            case SK.ImportDeclaration:
                // Check if import is the event dispatcher
                events.checkIfImportIsEventDispatcher(node as ts.ImportDeclaration);
                break;
            case SK.VariableDeclaration: {
                const decl = node as ts.VariableDeclaration;
                events.checkIfIsStringLiteralDeclaration(decl);
                events.checkIfDeclarationInstantiatedEventDispatcher(
                    decl,
                    astOffset,
                    spanMapGenerator
                );
                implicitStoreValues.addVariableDeclaration(decl);
                break;
            }
            case SK.CallExpression:
                events.checkIfCallExpressionIsDispatch(node as ts.CallExpression);
                break;
            case SK.ImportClause:
                isDeclaration = true;
                resetDeclaration = true;
                implicitStoreValues.addImportStatement(node as ts.ImportClause);
                break;
            case SK.ImportSpecifier:
                implicitStoreValues.addImportStatement(node as ts.ImportSpecifier);
                break;
            case SK.TypeAliasDeclaration:
            case SK.InterfaceDeclaration: {
                const decl = node as ts.TypeAliasDeclaration | ts.InterfaceDeclaration;
                generics.addIfIsGeneric(decl);
                if (is$$EventsDeclaration(ts, decl)) {
                    events.setComponentEventsInterface(decl, astOffset);
                }
                if (is$$SlotsDeclaration(ts, decl)) {
                    uses$$SlotsInterface = true;
                }
                if (is$$PropsDeclaration(ts, decl)) {
                    exportedNames.uses$$Props = true;
                    exportedNames.$$propsNameRange = [
                        decl.name.getStart(tsAst) + astOffset,
                        decl.name.getEnd() + astOffset
                    ];
                }
                interfacesAndTypes.node = decl;
                interfacesAndTypes.add(decl);
                resetInterface = true;
                break;
            }
            case SK.LabeledStatement: {
                //track implicit declarations in reactive blocks at the top level
                const labeled = node as ts.LabeledStatement;
                if (parent == tsAst && labeled.label.text == '$' && labeled.statement) {
                    reactiveStatements.push(labeled);
                    const binaryExpression = getBinaryAssignmentExpr(ts, labeled);
                    if (binaryExpression) {
                        implicitTopLevelNames.add(labeled);
                        implicitStoreValues.addReactiveDeclaration(labeled);
                    }
                    implicitTopLevelNames.handleReactiveStatement(labeled, binaryExpression);
                }
                break;
            }
            case SK.AwaitExpression:
                // Check for top-level await expressions
                if (isSvelte5Plus && scope === rootScope) {
                    hasTopLevelAwait = true;
                }
                break;
            default:
                // Defensively call function (checking for undefined) because it got added only recently (TS 4.0)
                // and therefore might break people using older TS versions
                // Don't transform in ts mode because <type>value type assertions are valid in this case
                if (mode !== 'ts' && ts.isTypeAssertionExpression?.(node)) {
                    handleTypeAssertion(str, node, astOffset);
                }
                break;
        }

        const prevParent = currentParent;
        currentParent = node;
        node.forEachChild(walkChild);
        currentParent = prevParent;

        if (pushedScope) popScope();
        if (resetDeclaration) isDeclaration = false;
        if (resetVarDecl) variableDeclarationNode = null;
        if (resetInterface) interfacesAndTypes.node = null;
    };

    //walk the ast and convert to tsx as we go
    tsAst.forEachChild(walkChild);

    //resolve stores
    if (isPropsDeclarationRune) {
        //we filter out every pendingStore resolution that `isPropsId` if the variable names `props` comes from `$props()`
        pendingStoreResolutions = pendingStoreResolutions.filter(({ isPropsId }) => !isPropsId);
    }
    pendingStoreResolutions.map(resolveStore);

    handleReactiveStatementDiagnostics(
        ts,
        str,
        astOffset,
        tsAst,
        reactiveStatements,
        spanMapGenerator
    );

    // declare implicit reactive variables we found in the script
    const implicitReactiveNames = implicitTopLevelNames.modifyCode(rootScope.declared);
    implicitStoreValues.modifyCode(astOffset, str, script.content.end);

    // move interfaces and types out of the render function if they are referenced
    // by a $$Generic, otherwise it will be used before being defined after the transformation
    const nodesToMove = interfacesAndTypes.getNodesWithNames(generics.getTypeReferences());
    for (const node of nodesToMove) {
        moveNode(ts, node, str, astOffset, script.start, tsAst);
    }

    exportedNames.hoistableInterfaces.addDisallowed([...implicitStoreValues.accessedStores.keys()]);
    if (spanMapGenerator) {
        exportedNames.hoistableInterfaces.addDisallowed(implicitReactiveNames);
        const genericRefs = generics.getReferences();
        exportedNames.registerPublicTypes(genericRefs);
        events.registerPublicTypes(exportedNames.hoistableInterfaces, genericRefs);
    }

    const alreadyMovedNames = new Set(nodesToMove.map((n) => n.name.text));
    const { hoistable, hoistedPropsUsesGenerics } =
        exportedNames.hoistableInterfaces.computeHoistable(
            generics.getReferences(),
            alreadyMovedNames
        );
    if (spanMapGenerator) {
        exportedNames.finalizeInlinePropsType(generics, hoistedPropsUsesGenerics);
    }
    const hoisted = exportedNames.hoistableInterfaces.moveComputedHoistable(
        hoistable,
        str,
        astOffset,
        script.start + 1, // +1 because imports are also moved at that position, and we want to move interfaces after imports
        new Set(nodesToMove)
    );
    if (spanMapGenerator) {
        exportedNames.finalizeUntypedPropsType(script.start + 1);
    }

    if (mode === 'dts') {
        // Transform interface declarations to type declarations because indirectly
        // using interfaces inside the return type of a function is forbidden.
        // This is not a problem for intellisense/type inference but it will
        // break dts generation (file will not be generated).
        if (hoisted) {
            transformInterfacesToTypes(
                ts,
                tsAst,
                str,
                astOffset,
                [...hoisted.values()].concat(nodesToMove)
            );
        } else {
            transformInterfacesToTypes(ts, tsAst, str, astOffset, nodesToMove);
        }
    }

    return {
        exportedNames,
        events,
        uses$$props,
        uses$$restProps,
        uses$$slots,
        uses$$SlotsInterface,
        generics,
        hasTopLevelAwait
    };
}

/** Find the outermost node on the protected line, without inserting a statement inside an expression. */
function getDirectiveTarget(
    ts: TsFacade,
    node: ts.Node,
    file: ts.SourceFile,
    source: string,
    offset: number,
    start: number
): DirectiveTarget | undefined {
    if (!hasTsDirective(source, start)) return;
    const line = source.lastIndexOf('\n', start);
    // A clause, method or template span may start on the line but cannot itself
    // be wrapped. Keep an expression within it as a safe fallback.
    let expression: ts.Expression | undefined;
    while (node.parent !== file && offset + node.parent.getStart(file) > line) {
        const parent = node.parent;
        if (
            ts.isExpression(node) &&
            (ts.isExpressionStatement(parent) ||
                parent.kind === ts.SyntaxKind.ReturnStatement ||
                parent.kind === ts.SyntaxKind.ThrowStatement ||
                parent.kind === ts.SyntaxKind.TemplateSpan ||
                parent.kind === ts.SyntaxKind.CaseClause ||
                (ts.isVariableDeclaration(parent) && node === parent.initializer))
        ) {
            expression = node;
        }
        node = parent;
    }
    const parent = node.parent;

    // Verify the directive is in leading trivia, not e.g. a multiline string.
    // Include punctuation: in a chained call the `.` may own the comment.
    let first = node;
    if (offset + first.pos > line) {
        first = parent;
        do {
            first = first.getChildren(file).find((child) => offset + child.end > line + 1);
        } while (first && offset + first.getStart(file) <= line);
    }
    if (
        !first ||
        !hasTsDirective(source.slice(offset + first.pos, offset + first.getStart(file)))
    ) {
        return;
    }

    const pos = offset + node.getStart(file);
    if (
        parent === file ||
        ts.isBlock(parent) ||
        (parent.kind === ts.SyntaxKind.CaseClause && !ts.isExpression(node)) ||
        parent.kind === ts.SyntaxKind.DefaultClause
    ) {
        return { kind: 'statement', start: pos };
    }
    // A comma expression or spread is not a legal assignment target, even in a
    // nested pattern. The resulting TS error would consume a valid store's directive.
    let target = node;
    while (
        ts.isArrayLiteralExpression(target.parent) ||
        ts.isObjectLiteralExpression(target.parent) ||
        ts.isPropertyAssignment(target.parent) ||
        ts.isParenthesizedExpression(target.parent)
    ) {
        target = target.parent;
    }
    const owner = target.parent;
    if (
        (ts.isBinaryExpression(owner) &&
            owner.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            owner.left === target) ||
        ((ts.isForOfStatement(owner) || ts.isForInStatement(owner)) && owner.initializer === target)
    ) {
        return;
    }
    if (ts.isObjectLiteralExpression(parent)) {
        return { kind: 'property', start: pos };
    }
    if (ts.isSpreadElement(node) || ts.isExpressionStatement(node)) {
        node = node.expression;
    } else if (
        ts.isParameter(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isVariableDeclaration(node)
    ) {
        node = node.initializer;
    }
    if (!node || !ts.isExpression(node)) node = expression;
    if (node && source.lastIndexOf('\n', offset + node.getStart(file)) === line) {
        return {
            kind: 'expression',
            start: offset + node.getStart(file),
            end: offset + node.end
        };
    }
}

function transformInterfacesToTypes(
    ts: TsFacade,
    tsAst: ts.SourceFile,
    str: MagicString,
    astOffset: any,
    movedNodes: ts.Node[]
) {
    tsAst.statements
        .filter(ts.isInterfaceDeclaration)
        .filter((i) => !movedNodes.includes(i))
        .forEach((node) => {
            str.overwrite(
                node.getStart() + astOffset,
                node.getStart() + astOffset + 'interface'.length,
                'type'
            );

            if (node.heritageClauses?.length) {
                const extendsStart = node.heritageClauses[0].getStart() + astOffset;
                str.overwrite(extendsStart, extendsStart + 'extends'.length, '=');

                const extendsList = node.heritageClauses[0].types;
                let prev = extendsList[0];
                extendsList.slice(1).forEach((heritageClause) => {
                    str.overwrite(
                        prev.getEnd() + astOffset,
                        heritageClause.getStart() + astOffset,
                        ' & '
                    );
                    prev = heritageClause;
                });

                str.appendLeft(node.heritageClauses[0].getEnd() + astOffset, ' & ');
            } else {
                str.prependLeft(str.original.indexOf('{', node.getStart() + astOffset), '=');
            }
        });
}
