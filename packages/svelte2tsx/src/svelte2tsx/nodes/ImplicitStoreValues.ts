import MagicString from 'magic-string';
import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { surroundWithIgnoreComments } from '../../utils/ignore';
import { getCurrentPrepends, preprendStr } from '../../utils/magic-string';
import { extractIdentifiers, getNamesFromLabeledStatement } from '../utils/tsAst';
import { SpanMapGenerator } from '../../utils/spanMap';

const runeNames = new Set(['state', 'derived', 'effect', 'props', 'host', 'inspect']);

/**
 * Tracks all store-usages as well as all variable declarations and imports in the component.
 *
 * In the modification-step at the end, all variable declarations and imports which
 * were used as stores are appended with `let $xx = __sveltets_2_store_get(xx)` to create the store variables.
 */
export class ImplicitStoreValues {
    private pendingStores = new Set<string>();
    private possibleRunes = new Set<string>();
    private variableDeclarations: ts.VariableDeclaration[] = [];
    private reactiveDeclarations: ts.LabeledStatement[] = [];
    private importStatements: Array<ts.ImportClause | ts.ImportSpecifier> = [];

    public addReactiveDeclaration = this.reactiveDeclarations.push.bind(this.reactiveDeclarations);
    public addImportStatement = this.importStatements.push.bind(this.importStatements);

    constructor(
        private ts: TsFacade,
        storesResolvedInTemplate: string[] = [],
        private renderFunctionStart: number,
        private isSvelte5Plus: boolean,
        private spanMapGenerator?: SpanMapGenerator
    ) {
        storesResolvedInTemplate.forEach((name) => this.addStoreAccess(name));
    }

    public addStoreAccess(name: string, node?: ts.Identifier) {
        this.pendingStores.add(name);
        if (!this.isSvelte5Plus || !runeNames.has(name)) return;

        // A script reference like `typeof $props` can need a store value, but
        // unlike `$props.id()` it doesn't put the component into runes mode.
        if (node) {
            let callee: ts.Node = node;
            while (
                this.isWrapper(callee.parent) ||
                this.ts.isPropertyAccessExpression(callee.parent)
            ) {
                callee = callee.parent;
            }
            if (!this.ts.isCallExpression(callee.parent) || callee.parent.expression !== callee) {
                return;
            }
        }
        this.possibleRunes.add(name);
    }

    public addVariableDeclaration(node: ts.VariableDeclaration, isModule = false) {
        // Exclude nested declarations, including top-level loop and catch bindings.
        const statement = node.parent.parent;
        if (this.ts.isVariableStatement(statement) && this.ts.isSourceFile(statement.parent)) {
            this.variableDeclarations.push(node);
            // Module scripts don't have the instance script's store-reference walk.
            if (isModule && this.isSvelte5Plus) {
                const rune = this.getRuneInitializer(node.initializer);
                if (rune) this.possibleRunes.add(rune);
            }
        }
    }

    /**
     * All variable declarations and imports which
     * were used as stores are appended with `let $xx = __sveltets_2_store_get(xx)` to create the store variables.
     */
    public modifyCode(astOffset: number, str: MagicString) {
        this.attachStoreValueDeclarationOfImportsToRenderFn(str);

        this.variableDeclarations.forEach((node) =>
            this.attachStoreValueDeclarationToDecl(node, astOffset, str)
        );

        this.reactiveDeclarations.forEach((node) =>
            this.attachStoreValueDeclarationToReactiveAssignment(node, astOffset, str)
        );

        // Only unresolved references carry over from the instance to the module script.
        this.variableDeclarations.length = 0;
        this.reactiveDeclarations.length = 0;
        this.importStatements.length = 0;
    }

    public getAccessedStores(): string[] {
        return [...this.pendingStores];
    }

    public hasRunes(): boolean {
        return this.possibleRunes.size > 0;
    }

    private isWrapper(node: ts.Node) {
        return (
            this.ts.isParenthesizedExpression(node) ||
            this.ts.isAsExpression(node) ||
            this.ts.isSatisfiesExpression(node) ||
            this.ts.isNonNullExpression(node)
        );
    }

    private getRuneInitializer(init: ts.Expression | undefined, name?: string): string | undefined {
        while (init && this.isWrapper(init)) init = init.expression;
        if (!init || !this.ts.isCallExpression(init)) return;
        let callee: ts.Expression = init.expression;
        while (this.isWrapper(callee)) callee = callee.expression;
        // A rune can initialize a binding named after *another* rune too, e.g.
        // `let derived = $state(0)`. Props other than `props` can still be stores.
        if (this.ts.isIdentifier(callee) && callee.text === '$props' && name !== 'props') return;
        const root = this.ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
        if (!this.ts.isIdentifier(root) || !root.text.startsWith('$')) return;
        const rune = root.text.slice(1);
        if (runeNames.has(rune)) return rune;
    }

    private attachStoreValueDeclarationToDecl(
        node: ts.VariableDeclaration,
        astOffset: number,
        str: MagicString
    ) {
        const init = node.initializer;
        const storeNames = extractIdentifiers(this.ts, node.name)
            .map((id) => id.text)
            .filter((name) => {
                if (!this.pendingStores.has(name)) return false;
                if (this.possibleRunes.has(name)) {
                    const rune = this.getRuneInitializer(init, name);
                    if (rune && this.possibleRunes.has(rune)) {
                        this.pendingStores.delete(name);
                        return false;
                    }
                }
                return true;
            });
        if (!storeNames.length) {
            return;
        }

        const storeDeclarations = surroundWithIgnoreComments(
            this.createStoreDeclarations(storeNames)
        );
        const nodeEnd =
            this.ts.isVariableDeclarationList(node.parent) && node.parent.declarations.length > 1
                ? node.parent.declarations[node.parent.declarations.length - 1].getEnd()
                : node.getEnd();

        // Quick-fixing https://github.com/sveltejs/language-tools/issues/1950
        // TODO think about a SourceMap-wrapper that does these things for us,
        // or investigate altering the inner workings of SourceMap, or investigate
        // if we can always use prependStr here (and elsewhere, too)
        if (getCurrentPrepends(str, nodeEnd + astOffset).length) {
            preprendStr(str, nodeEnd + astOffset, storeDeclarations);
        } else {
            str.appendRight(nodeEnd + astOffset, storeDeclarations);
        }
    }

    private attachStoreValueDeclarationToReactiveAssignment(
        node: ts.LabeledStatement,
        astOffset: number,
        str: MagicString
    ) {
        const storeNames = getNamesFromLabeledStatement(this.ts, node).filter((name) =>
            this.pendingStores.has(name)
        );
        if (!storeNames.length) {
            return;
        }

        const storeDeclarations = surroundWithIgnoreComments(
            this.createStoreDeclarations(storeNames)
        );
        const endPos = node.getEnd() + astOffset;

        // Quick-fixing https://github.com/sveltejs/language-tools/issues/1097
        // TODO think about a SourceMap-wrapper that does these things for us,
        // or investigate altering the inner workings of SourceMap, or investigate
        // if we can always use prependStr here (and elsewhere, too)
        if (str.original.charAt(endPos - 1) !== ';') {
            preprendStr(str, endPos, storeDeclarations);
        } else {
            str.appendRight(endPos, storeDeclarations);
        }
    }

    private attachStoreValueDeclarationOfImportsToRenderFn(str: MagicString) {
        const storeNames = this.importStatements
            .filter(
                (declaration) =>
                    declaration.name &&
                    (!this.isSvelte5Plus || !this.isSvelteStoreDerivedImport(declaration)) &&
                    this.pendingStores.has(declaration.name.getText())
            )
            .map(({ name }) => name.getText());
        if (!storeNames.length) {
            return;
        }

        const storeDeclarations = surroundWithIgnoreComments(
            this.createStoreDeclarations(storeNames)
        );

        str.appendRight(this.renderFunctionStart, storeDeclarations);
    }

    private isSvelteStoreDerivedImport(declaration: ts.ImportClause | ts.ImportSpecifier): boolean {
        // named import of 'derived' from 'svelte/store'
        if (!this.ts.isImportSpecifier(declaration) || declaration.name.text !== 'derived') {
            return false;
        }
        const importDeclaration = declaration.parent.parent.parent;
        return (
            this.ts.isImportDeclaration(importDeclaration) &&
            importDeclaration.moduleSpecifier &&
            this.ts.isStringLiteral(importDeclaration.moduleSpecifier) &&
            importDeclaration.moduleSpecifier.text === 'svelte/store'
        );
    }

    private createStoreDeclarations(storeNames: string[]): string {
        let declarations = '';
        for (let i = 0; i < storeNames.length; i++) {
            declarations += this.createStoreDeclaration(storeNames[i]);
        }
        return declarations;
    }

    private createStoreDeclaration(storeName: string): string {
        this.pendingStores.delete(storeName);
        this.possibleRunes.delete(storeName);
        // The language server reports misused stores (errors at the argument) at the $store usages
        const argument = this.spanMapGenerator
            ? this.spanMapGenerator.keepDiagnostics(storeName)
            : storeName;
        return `;let $${storeName} = __sveltets_2_store_get(${argument});`;
    }
}
