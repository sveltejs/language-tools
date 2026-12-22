import MagicString from 'magic-string';
import { StoreAccesses } from './Stores';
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
    private variableDeclarations: ts.VariableDeclaration[] = [];
    private reactiveDeclarations: ts.LabeledStatement[] = [];
    private importStatements: Array<ts.ImportClause | ts.ImportSpecifier> = [];

    public addVariableDeclaration(node: ts.VariableDeclaration) {
        // A loop header can be just as close to the source file as a top-level declaration.
        const statement = node.parent.parent;
        if (this.ts.isVariableStatement(statement) && this.ts.isSourceFile(statement.parent)) {
            this.variableDeclarations.push(node);
        }
    }
    public addReactiveDeclaration = this.reactiveDeclarations.push.bind(this.reactiveDeclarations);
    public addImportStatement(node: ts.ImportClause | ts.ImportSpecifier) {
        // Type-only imports don't provide a runtime value. Leave $name unresolved.
        if (node.isTypeOnly || (this.ts.isImportSpecifier(node) && node.parent.parent.isTypeOnly)) {
            return;
        }
        this.importStatements.push(node);
    }

    constructor(
        private ts: TsFacade,
        readonly accessedStores: StoreAccesses,
        private renderFunctionStart: number,
        private isSvelte5Plus: boolean,
        private spanMapGenerator?: SpanMapGenerator
    ) {}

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

    public getUnresolvedStores(): StoreAccesses {
        const globals = new StoreAccesses(this.accessedStores);
        this.variableDeclarations.forEach((node) =>
            extractIdentifiers(this.ts, node.name).forEach((id) => globals.delete(id.text))
        );
        this.reactiveDeclarations.forEach((node) =>
            getNamesFromLabeledStatement(this.ts, node).forEach((name) => globals.delete(name))
        );
        this.importStatements.forEach(({ name }) => name && globals.delete(name.getText()));
        return globals;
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

        const storeDeclarations = surroundWithIgnoreComments(
            this.createStoreDeclarations(storeNames, str)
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

        const storeDeclarations = surroundWithIgnoreComments(
            this.createStoreDeclarations(storeNames, str)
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

        let storeDeclarations = surroundWithIgnoreComments(
            this.createStoreDeclarations(storeNames, str)
        );

        // Only TypeScript knows whether an ordinary import resolves to a type-only export.
        // Check it as a value outside the ignored store lookup, at the first unprotected use.
        const mapper = this.spanMapGenerator;
        if (mapper && !mapper.declarationMode) {
            for (const name of storeNames) {
                for (const [start, target] of this.accessedStores.get(name)) {
                    if (target !== undefined) continue;
                    storeDeclarations += `void ${mapper.mapGenerated(name, [start, start + name.length + 1])};`;
                    break;
                }
            }
        }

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

    private createStoreDeclarations(storeNames: string[], str: MagicString): string {
        let declarations = '';
        for (let i = 0; i < storeNames.length; i++) {
            declarations += this.createStoreDeclaration(storeNames[i], str);
        }
        return declarations;
    }

    private createStoreDeclaration(storeName: string, str: MagicString): string {
        const mapper = this.spanMapGenerator;
        const argument = mapper?.declarationMode ? mapper.keepDiagnostics(storeName) : storeName;
        let code = `;let $${storeName} = __sveltets_2_store_get(${argument});`;
        if (mapper && !mapper.declarationMode) {
            // Check once, outside Expect: an uninitialized store can itself trigger TS2454.
            // Keep generated checks off the line of a user-suppressed declaration.
            code = `\n${code}`;
            let checks = '';
            const diagnostic = {
                code: 1002,
                messageText: `Cannot use '${storeName}' as a store. It needs a subscribe method.`
            };
            for (const [start, directiveTarget] of this.accessedStores.get(storeName)) {
                if (directiveTarget !== undefined) {
                    // An ordinary check on the protected line lets TS consume a user's
                    // `@ts-expect-error` only if this or another check really fails.
                    // Defer the read: a callback can close over a store declared later.
                    const check = `__sveltets_2_empty(() => __sveltets_2_store_get(${storeName}))`;
                    switch (directiveTarget.kind) {
                        case 'statement':
                            str.appendLeft(directiveTarget.start, `${check};`);
                            break;
                        case 'property':
                            str.appendLeft(directiveTarget.start, `...${check}, `);
                            break;
                        case 'expression':
                            str.appendRight(directiveTarget.start, `(${check}, `);
                            str.prependLeft(directiveTarget.end, ')');
                            break;
                    }
                    continue;
                }
                checks += mapper.expectDiagnostic(
                    '$$check();',
                    '',
                    [start, start + storeName.length + 1],
                    diagnostic
                );
            }
            if (checks) code += `{const $$check = __sveltets_2_notStore(${storeName});${checks}}`;
        }
        return code;
    }
}
