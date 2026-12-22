import MagicString from 'magic-string';
import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { surroundWithIgnoreComments } from '../../utils/ignore';
import { getCurrentPrepends, preprendStr } from '../../utils/magic-string';
import { extractIdentifiers, getNamesFromLabeledStatement } from '../utils/tsAst';
import { SpanMapGenerator } from '../../utils/spanMap';

/**
 * Tracks all store-usages as well as all variable declarations and imports in the component.
 *
 * In the modification-step at the end, all variable declarations and imports which
 * were used as stores are appended with `let $xx = __sveltets_2_store_get(xx)` to create the store variables.
 */
export class ImplicitStoreValues {
    private accessedStores = new Set<string>();
    private topLevelStores = new Set<string>();
    private variableDeclarations: ts.VariableDeclaration[] = [];
    private reactiveDeclarations: ts.LabeledStatement[] = [];
    private importStatements: Array<ts.ImportClause | ts.ImportSpecifier> = [];

    public addStoreAccess = this.accessedStores.add.bind(this.accessedStores);
    public addVariableDeclaration = this.variableDeclarations.push.bind(this.variableDeclarations);
    public addReactiveDeclaration = this.reactiveDeclarations.push.bind(this.reactiveDeclarations);
    public addImportStatement = this.importStatements.push.bind(this.importStatements);

    constructor(
        private ts: TsFacade,
        storesResolvedInTemplate: string[] = [],
        private renderFunctionStart: number,
        private isSvelte5Plus: boolean,
        private spanMapGenerator?: SpanMapGenerator
    ) {
        storesResolvedInTemplate.forEach(this.addStoreAccess);
    }

    /**
     * All variable declartaions and imports which
     * were used as stores are appended with `let $xx = __sveltets_2_store_get(xx)` to create the store variables.
     */
    public modifyCode(astOffset: number, str: MagicString) {
        this.variableDeclarations.forEach((node) =>
            this.attachStoreValueDeclarationToDecl(node, astOffset, str)
        );

        this.reactiveDeclarations.forEach((node) =>
            this.attachStoreValueDeclarationToReactiveAssignment(node, astOffset, str)
        );

        this.attachStoreValueDeclarationOfImportsToRenderFn(str);
    }

    public getAccessedStores(): string[] {
        return [...this.accessedStores.keys()];
    }

    public getDeclaredStores(): ReadonlySet<string> {
        return this.topLevelStores;
    }

    public getGlobals(): string[] {
        const globals = new Set<string>(this.accessedStores);
        this.variableDeclarations.forEach((node) =>
            extractIdentifiers(this.ts, node.name).forEach((id) => globals.delete(id.text))
        );
        this.reactiveDeclarations.forEach((node) =>
            getNamesFromLabeledStatement(this.ts, node).forEach((name) => globals.delete(name))
        );
        this.importStatements.forEach(({ name }) => name && globals.delete(name.getText()));
        return [...globals].map((name) => `$${name}`);
    }

    private attachStoreValueDeclarationToDecl(
        node: ts.VariableDeclaration,
        astOffset: number,
        str: MagicString
    ) {
        const storeNames = extractIdentifiers(this.ts, node.name)
            .map((id) => id.text)
            .filter((name) => this.accessedStores.has(name));
        if (!storeNames.length) {
            return;
        }

        const statement = node.parent.parent;
        if (this.ts.isVariableStatement(statement) && this.ts.isSourceFile(statement.parent)) {
            storeNames.forEach((name) => this.topLevelStores.add(name));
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
            this.accessedStores.has(name)
        );
        if (!storeNames.length) {
            return;
        }

        storeNames.forEach((name) => this.topLevelStores.add(name));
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
                    this.accessedStores.has(declaration.name.getText())
            )
            .map(({ name }) => name.getText());
        if (!storeNames.length) {
            return;
        }

        storeNames.forEach((name) => this.topLevelStores.add(name));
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
        // The language server reports misused stores (errors at the argument) at the $store usages
        const argument = this.spanMapGenerator
            ? this.spanMapGenerator.keepDiagnostics(storeName)
            : storeName;
        return `;let $${storeName} = __sveltets_2_store_get(${argument});`;
    }
}
