import MagicString from 'magic-string';
import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { surroundWithIgnoreComments } from '../../utils/ignore';
import { getCurrentPrepends, preprendStr } from '../../utils/magic-string';
import { extractIdentifiers, getNamesFromLabeledStatement } from '../utils/tsAst';
import { SpanMapGenerator } from '../../utils/spanMap';
import type { ModuleAst } from '../processModuleScriptTag';

// Destructured stores share a declaration; imported stores share a script.
type StoreBinding = ts.VariableDeclaration | ts.LabeledStatement | ts.SourceFile;

const runeNames = new Set(['state', 'derived', 'effect', 'props', 'host', 'inspect']);

/**
 * Tracks all store-usages as well as all variable declarations and imports in the component.
 *
 * In the modification-step at the end, all variable declarations and imports which
 * were used as stores are appended with `let $xx = __sveltets_2_store_get(xx)` to create the store variables.
 */
export class ImplicitStoreValues {
    private accessedStores = new Set<string>();
    private possibleRunes = new Set<string>();
    private bindings = new Map<string, StoreBinding>();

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
        this.accessedStores.add(name);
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

    public addVariableDeclaration(node: ts.VariableDeclaration) {
        // Exclude nested declarations, including top-level loop and catch bindings.
        const statement = node.parent.parent;
        if (this.ts.isVariableStatement(statement) && this.ts.isSourceFile(statement.parent)) {
            for (const id of extractIdentifiers(this.ts, node.name)) {
                this.addBinding(id.text, node);
            }
        }
    }

    public addReactiveDeclaration(node: ts.LabeledStatement) {
        for (const name of getNamesFromLabeledStatement(this.ts, node)) {
            this.addBinding(name, node);
        }
    }

    public addImportStatement(node: ts.ImportClause | ts.ImportSpecifier) {
        if (!node.name || (this.isSvelte5Plus && this.isSvelteStoreDerivedImport(node))) return;
        this.addBinding(node.name.text, node.getSourceFile());
    }

    private addBinding(name: string, node: StoreBinding) {
        // The instance walk runs first. Its bindings take precedence over module bindings.
        if (!this.bindings.has(name)) this.bindings.set(name, node);
    }

    // Unlike store bindings, module runes can also occur in class fields and factories.
    public checkModuleCall(node: ts.CallExpression) {
        if (!this.isSvelte5Plus) return;
        const rune = this.getRuneCall(node);
        if (!rune) return;

        // Function parameters can shadow a rune, e.g. `function run($state) { $state(); }`.
        for (let parent: ts.Node = node.parent; parent; parent = parent.parent) {
            if (!this.ts.isFunctionLike(parent)) continue;
            for (const param of parent.parameters) {
                if (extractIdentifiers(this.ts, param.name).some((id) => id.text === '$' + rune)) {
                    return;
                }
            }
        }
        this.possibleRunes.add(rune);
    }

    /**
     * All variable declarations and imports which
     * were used as stores are appended with `let $xx = __sveltets_2_store_get(xx)` to create the store variables.
     */
    public modifyCode(str: MagicString, instanceOffset: number, moduleAst?: ModuleAst) {
        // Resolve calls only after both walks. For `let state = $derived(...)`,
        // `derived` could itself be a store declared in the module script. Recheck
        // dependent names when one is ruled out, regardless of reference order.
        let previousSize: number;
        do {
            previousSize = this.possibleRunes.size;
            for (const name of this.possibleRunes) {
                const binding = this.bindings.get(name);
                if (!binding) continue;
                const rune =
                    this.ts.isVariableDeclaration(binding) &&
                    this.getRuneCall(binding.initializer, name);
                if (!rune || !this.possibleRunes.has(rune)) this.possibleRunes.delete(name);
            }
        } while (this.possibleRunes.size !== previousSize);

        if (!this.accessedStores.size) return;
        const declarations = new Map<StoreBinding, string[]>();
        for (const [name, node] of this.bindings) {
            if (!this.accessedStores.has(name) || this.possibleRunes.has(name)) continue;
            const names = declarations.get(node);
            if (names) names.push(name);
            else declarations.set(node, [name]);
        }
        for (const [node, names] of declarations) {
            if (this.ts.isSourceFile(node)) {
                str.appendRight(
                    this.renderFunctionStart,
                    surroundWithIgnoreComments(this.createStoreDeclarations(names))
                );
            } else if (this.ts.isVariableDeclaration(node)) {
                const offset =
                    moduleAst && node.getSourceFile() === moduleAst.tsAst
                        ? moduleAst.astOffset
                        : instanceOffset;
                this.attachStoreValueDeclarationToDecl(node, offset, str, names);
            } else {
                this.attachStoreValueDeclarationToReactiveAssignment(
                    node,
                    instanceOffset,
                    str,
                    names
                );
            }
        }
    }

    public getAccessedStores(): string[] {
        return [...this.accessedStores];
    }

    public hasRunes(): boolean {
        return this.possibleRunes.size > 0;
    }

    private isWrapper(node: ts.Node) {
        return (
            this.ts.isParenthesizedExpression(node) ||
            this.ts.isAsExpression(node) ||
            this.ts.isTypeAssertionExpression(node) ||
            this.ts.isSatisfiesExpression(node) ||
            this.ts.isNonNullExpression(node)
        );
    }

    private getRuneCall(init: ts.Expression | undefined, name?: string): string | undefined {
        while (init && this.isWrapper(init)) init = init.expression;
        if (!init || !this.ts.isCallExpression(init)) return;
        let callee: ts.Expression = init.expression;
        while (this.isWrapper(callee)) callee = callee.expression;
        // A rune can initialize a binding named after *another* rune too, e.g.
        // `let derived = $state(0)`. Props other than `props` can still be stores.
        if (this.ts.isIdentifier(callee) && callee.text === '$props' && name !== 'props') return;
        let root = this.ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
        while (this.isWrapper(root)) root = root.expression;
        if (!this.ts.isIdentifier(root) || !root.text.startsWith('$')) return;
        const rune = root.text.slice(1);
        if (runeNames.has(rune)) return rune;
    }

    private attachStoreValueDeclarationToDecl(
        node: ts.VariableDeclaration,
        astOffset: number,
        str: MagicString,
        storeNames: string[]
    ) {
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
        str: MagicString,
        storeNames: string[]
    ) {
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
