import MagicString from 'magic-string';
import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { internalHelpers } from '../../helpers';
import { surroundWithIgnoreComments } from '../../utils/ignore';
import { preprendStr, overwriteStr } from '../../utils/magic-string';
import {
    findExportKeyword,
    getLastLeadingDocComment,
    isInterfaceOrTypeDeclaration,
    nextLineOrNonWhitespace
} from '../utils/tsAst';
import { HoistableInterfaces } from './HoistableInterfaces';
import { isKitErrorFile } from '../../helpers/sveltekit';
import { mapCopy, mapGenerated, SpanMapGenerator } from '../../utils/spanMap';
import type { Generics } from './Generics';

export function is$$PropsDeclaration(
    ts: TsFacade,
    node: ts.Node
): node is ts.TypeAliasDeclaration | ts.InterfaceDeclaration {
    return isInterfaceOrTypeDeclaration(ts, node) && node.name.text === '$$Props';
}

interface ExportedName {
    isLet: boolean;
    type?: string;
    typeNode?: ts.TypeNode;
    identifierText?: string;
    required?: boolean;
    doc?: string;
    isNamedExport?: boolean;
    /**
     * Original starts of the public name: in declaration mode, their copies in
     * the props and exports types map there
     */
    nameStart?: number;
    /**
     * Original starts of the public `type`: in declaration mode, their copies in
     * the props and exports types map there
     */
    typeStart?: number;
    /**
     * Original starts of the public `doc`: in declaration mode, their copies in
     * the props and exports types map there
     */
    docStart?: number;
}

interface SynthesizedStaticType {
    type: string;
    typeScopes: Array<{ typeNodes: ts.Node[]; localTypeParams: string[] }>;
}

export class ExportedNames {
    public hoistableInterfaces: HoistableInterfaces;
    public hoistedJsDocImports?: [number, number][];
    public usesAccessors = false;
    /**
     * Uses the `$$Props` type
     */
    public uses$$Props = false;
    /** Original range of the name of the `$$Props` declaration */
    public $$propsNameRange: [number, number] | undefined;
    /**
     * Component contains globals that have a rune name
     */
    private hasRunesGlobals = false;
    /**
     * The `$props()` rune's type info as a string, if it exists.
     * If using TS, this returns the generic string, if using JS, returns the `@type {..}` string.
     */
    private $props = {
        /** The JSDoc type; not set when TS type exists */
        comment: '',
        /** The TS type */
        type: '',
        /** The AST type node of the `$props()` annotation, if user-annotated */
        typeNode: undefined as ts.TypeNode | undefined,
        /** Deferred inline `$props()` declaration for generic hoisting in content-mapper mode */
        inlineVarDecl: undefined as ts.VariableDeclaration | undefined,
        /** Deferred untyped `$props()` alias for hoisting in content-mapper mode */
        untypedProps: undefined as
            | {
                  node: ts.VariableDeclaration;
                  propsStr: string;
                  annotate: boolean;
                  valueDeps: string[];
                  typeNodes: ts.TypeNode[];
              }
            | undefined,
        /** Generic references appended to `$$ComponentProps` when hoisted with component generics */
        genericRefs: '',
        /** Original start of `type` or `comment`, if it's the user's */
        start: undefined as number | undefined,
        bindings: [] as string[]
    };
    /** Map of all props and exports. Exposing it publicly is no longer necessary for runes mode */
    private exports = new Map<string, ExportedName>();
    private possibleExports = new Map<
        string,
        ExportedName & {
            declaration: ts.VariableDeclarationList;
        }
    >();
    private functionDeclarations = new Map<string, ts.FunctionDeclaration[]>();
    private variableDeclarations = new Map<
        string,
        { decl: ts.VariableDeclaration; isConst: boolean; kitSnapshot?: boolean }
    >();
    private synthesizedStaticTypes = new Map<string, SynthesizedStaticType | null>();
    private doneDeclarationTransformation = new Set<ts.VariableDeclarationList>();
    /** Name → original start of the name */
    private getters = new Map<string, number>();

    constructor(
        private ts: TsFacade,
        private str: MagicString,
        private astOffset: number,
        private basename: string,
        private isTsFile: boolean,
        private isSvelte5Plus: boolean,
        private isRunes: boolean,
        private emitJsDoc: boolean,
        private spanMapGenerator?: SpanMapGenerator
    ) {
        this.hoistableInterfaces = new HoistableInterfaces(ts, !!spanMapGenerator);
    }

    /**
     * Emits a Kit type annotation (e.g. `: import('./$types.js').PageData`) either as a
     * JSDoc @type comment (for JS files in emitJsDoc mode) or as a TS type annotation
     * wrapped in ignore comments.
     */
    private emitKitType(kitType: string, nameStart: number, nameEnd: number): void {
        if (!kitType) return;
        if (this.emitJsDoc && !this.isTsFile) {
            const kitTypeRef = kitType.slice(2); // strip leading ": "
            preprendStr(this.str, nameStart, `/** @type {${kitTypeRef}} */ `);
        } else {
            preprendStr(this.str, nameEnd, surroundWithIgnoreComments(kitType));
        }
    }

    handleVariableStatement(node: ts.VariableStatement, parent: ts.Node): void {
        const exportModifier = findExportKeyword(this.ts, node);
        const isConst = node.declarationList.flags === this.ts.NodeFlags.Const;
        if (this.spanMapGenerator && this.ts.isSourceFile(parent)) {
            for (const decl of node.declarationList.declarations) {
                if (this.ts.isIdentifier(decl.name)) {
                    this.variableDeclarations.set(decl.name.text, { decl, isConst });
                }
            }
        }
        if (exportModifier) {
            const isLet = node.declarationList.flags === this.ts.NodeFlags.Let;

            this.handleExportedVariableDeclarationList(node.declarationList, (_, ...args) =>
                this.addExportForBindingPattern(...args)
            );
            if (isLet) {
                this.propTypeAssertToUserDefined(node.declarationList);
            } else if (isConst) {
                node.declarationList.forEachChild((n) => {
                    if (this.ts.isVariableDeclaration(n) && this.ts.isIdentifier(n.name)) {
                        this.addGetter(n.name);

                        const type = n.type || this.ts.getJSDocType(n);
                        const isKitExport =
                            internalHelpers.isKitRouteFile(this.basename) &&
                            n.name.getText() === 'snapshot';
                        if (isKitExport && !type && this.spanMapGenerator) {
                            this.variableDeclarations.set(n.name.text, {
                                decl: n,
                                isConst: true,
                                kitSnapshot: true
                            });
                        }
                        // TS types are not allowed in JS files, but TS will still pick it up and the ignore comment will filter out the error
                        const kitType =
                            isKitExport && !type ? `: import('./$types.js').Snapshot` : '';
                        this.emitKitType(
                            kitType,
                            n.name.getStart() + this.astOffset,
                            n.name.end + this.astOffset
                        );
                    }
                });
            }
            this.removeExport(exportModifier.getStart(), exportModifier.end);
        } else if (this.ts.isSourceFile(parent)) {
            this.handleExportedVariableDeclarationList(
                node.declarationList,
                this.addPossibleExport.bind(this)
            );
            for (const declaration of node.declarationList.declarations) {
                if (
                    declaration.initializer !== undefined &&
                    this.ts.isCallExpression(declaration.initializer) &&
                    declaration.initializer.expression.getText() === '$props'
                ) {
                    // @ts-expect-error TS is too stupid to narrow this properly
                    this.handle$propsRune(declaration);
                    break;
                }
            }
        }
    }

    handleFunctionDeclaration(node: ts.FunctionDeclaration, parent: ts.Node): void {
        if (this.spanMapGenerator && this.ts.isSourceFile(parent) && node.name) {
            const existing = this.functionDeclarations.get(node.name.text);
            if (existing) {
                existing.push(node);
            } else {
                this.functionDeclarations.set(node.name.text, [node]);
            }
        }
        this.handleExportFunctionOrClass(node);
    }

    handleExportFunctionOrClass(node: ts.ClassDeclaration | ts.FunctionDeclaration): void {
        const exportModifier = findExportKeyword(this.ts, node);
        if (!exportModifier) {
            return;
        }

        this.removeExport(exportModifier.getStart(), exportModifier.end);
        this.addGetter(node.name);

        // Can't export default here
        if (node.name && !this.exports.has(node.name.text)) {
            this.addExport(node.name, false);
        }
    }

    handleExportDeclaration(node: ts.ExportDeclaration): void {
        const { exportClause } = node;
        if (this.ts.isNamedExports(exportClause)) {
            for (const ne of exportClause.elements) {
                if (ne.propertyName) {
                    this.addExport(ne.propertyName, false, ne.name, undefined, undefined, true);
                } else {
                    this.addExport(ne.name, false, undefined, undefined, undefined, true);
                }
            }
            //we can remove entire statement
            this.removeExport(node.getStart(), node.end);
        }
    }

    private handle$propsRune(
        node: ts.VariableDeclaration & {
            initializer: ts.CallExpression & { expression: ts.Identifier };
        }
    ): void {
        const bindingLocalNames: string[] = [];
        // Check if the $props() rune uses $bindable()
        if (this.ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
                if (
                    this.ts.isIdentifier(element.name) &&
                    (!element.propertyName || this.ts.isIdentifier(element.propertyName)) &&
                    !element.dotDotDotToken
                ) {
                    const name = element.propertyName
                        ? (element.propertyName as ts.Identifier).text
                        : element.name.text;

                    if (element.initializer) {
                        let call = element.initializer;
                        // if it's an as expression we need to check wether the as
                        // expression expression is a call
                        if (this.ts.isAsExpression(call)) {
                            call = call.expression;
                        }
                        if (
                            this.ts.isCallExpression(call) &&
                            this.ts.isIdentifier(call.expression)
                        ) {
                            if (call.expression.text === '$bindable') {
                                this.$props.bindings.push(name);
                                bindingLocalNames.push(element.name.text);
                            }
                        }
                    }
                }
            }
        }

        if (bindingLocalNames.length > 0) {
            this.str.appendLeft(
                node.end + this.astOffset,
                surroundWithIgnoreComments(
                    ';' + bindingLocalNames.map((prop) => prop + ';').join('')
                )
            );
        }

        // Easy mode: User uses TypeScript and typed the $props() rune
        if (node.type) {
            // Leave invalid JS annotations in place for TypeScript to diagnose at source.
            if (!this.isTsFile && this.spanMapGenerator?.declarationMode) return;
            this.hoistableInterfaces.analyze$propsRune(node);

            const props_type = node.type;
            this.$props.typeNode = props_type;
            const type_name = props_type.getText();
            if (this.ts.isTypeReferenceNode(props_type)) {
                this.$props.type = type_name;
                this.$props.start = this.startOf(props_type);
            } else {
                // Create a virtual type alias for the unnamed generic and reuse it for the props return type
                // so that rename, find references etc works seamlessly across components
                this.$props.type = '$$ComponentProps';
                if (this.spanMapGenerator) {
                    this.$props.inlineVarDecl = node;
                } else {
                    this.emitInlinePropsAlias(node, props_type, '', '');
                }
            }

            return;
        }

        // Hard mode: User uses JSDoc or didn't type the $props() rune
        if (!this.isTsFile) {
            const text = node.getSourceFile().getFullText();
            let start = -1;
            let comment: string;
            // reverse because we want to look at the last comment before the node first
            for (const c of [
                ...(this.ts.getLeadingCommentRanges(text, node.pos) || [])
            ].reverse()) {
                const potential_match = text.substring(c.pos, c.end);
                if (/@type\b/.test(potential_match)) {
                    comment = potential_match;
                    start = c.pos + this.astOffset;
                    break;
                }
            }
            if (!comment) {
                for (const c of [
                    ...(this.ts.getLeadingCommentRanges(text, node.parent.pos) || []).reverse()
                ]) {
                    const potential_match = text.substring(c.pos, c.end);
                    if (/@type\b/.test(potential_match)) {
                        comment = potential_match;
                        start = c.pos + this.astOffset;
                        break;
                    }
                }
            }

            if (comment && /\/\*\*[^@]*?@type\s*{\s*{.*}\s*}\s*\*\//.test(comment)) {
                // Create a virtual type alias for the unnamed generic and reuse it for the props return type
                // so that rename, find references etc works seamlessly across components
                this.$props.comment = '/** @type {$$ComponentProps} */';
                const type_start = this.str.original.indexOf('@type', start);
                this.str.overwrite(type_start, type_start + 5, '@typedef');
                const end = this.str.original.indexOf('*/', start);
                this.str.overwrite(end, end + 2, ' $$ComponentProps */' + this.$props.comment);
            } else {
                // Complex comment or simple `@type {AType}` comment which we just use as-is.
                // For the former this means things like rename won't work properly across components.
                this.$props.comment = comment || '';
                this.$props.start = comment ? start : undefined;
            }
        }

        if (this.$props.comment) {
            // User uses JsDoc
            return;
        }

        // Do a best-effort to extract the props from the object literal
        let propsStr = '';
        let withUnknown = false;
        let props = [];
        const untypedValueDeps: string[] = [];
        const untypedTypeNodes: ts.TypeNode[] = [];

        const isKitRouteFile = internalHelpers.isKitRouteFile(this.basename);
        const isKitLayoutFile = isKitRouteFile && this.basename.includes('layout');

        if (this.ts.isObjectBindingPattern(node.name)) {
            for (const element of node.name.elements) {
                if (
                    !this.ts.isIdentifier(element.name) ||
                    (element.propertyName && !this.ts.isIdentifier(element.propertyName)) ||
                    !!element.dotDotDotToken
                ) {
                    withUnknown = true;
                } else {
                    const nameNode = (element.propertyName as ts.Identifier) ?? element.name;
                    const name = nameNode.text;
                    // the prop names of the generated props type are copies
                    const propName = this.copy(name, this.startOf(nameNode));
                    if (isKitRouteFile) {
                        // TODO once we know we can assume SvelteKit 2.16+, simplify this to always using LayoutProps/PageProps
                        if (name === 'data') {
                            props.push(
                                `data: import('./$types.js').${
                                    isKitLayoutFile ? 'LayoutData' : 'PageData'
                                }`
                            );
                        }
                        if (name === 'form' && !isKitLayoutFile) {
                            props.push(`form: import('./$types.js').ActionData`);
                        }
                        if (name === 'params') {
                            props.push(
                                `params: import('./$types.js').${
                                    isKitLayoutFile ? 'LayoutProps' : 'PageProps'
                                }['params']`
                            );
                        }
                    } else if (isKitErrorFile(this.basename)) {
                        if (name === 'error') {
                            props.push(`error: App.Error`);
                        }
                    } else if (element.initializer) {
                        const initializer =
                            this.ts.isCallExpression(element.initializer) &&
                            this.ts.isIdentifier(element.initializer.expression) &&
                            element.initializer.expression.text === '$bindable'
                                ? element.initializer.arguments[0]
                                : element.initializer;

                        const type = !initializer
                            ? 'any'
                            : this.ts.isAsExpression(initializer)
                              ? (untypedTypeNodes.push(initializer.type),
                                initializer.type.getText())
                              : this.ts.isStringLiteral(initializer)
                                ? 'string'
                                : this.ts.isNumericLiteral(initializer)
                                  ? 'number'
                                  : initializer.kind === this.ts.SyntaxKind.TrueKeyword ||
                                      initializer.kind === this.ts.SyntaxKind.FalseKeyword
                                    ? 'boolean'
                                    : this.ts.isIdentifier(initializer) &&
                                        initializer.text !== 'undefined'
                                      ? (untypedValueDeps.push(initializer.text),
                                        `typeof ${initializer.text}`)
                                      : this.ts.isArrowFunction(initializer)
                                        ? 'Function'
                                        : this.ts.isObjectLiteralExpression(initializer)
                                          ? 'Record<string, any>'
                                          : this.ts.isArrayLiteralExpression(initializer)
                                            ? 'any[]'
                                            : 'any';

                        props.push(`${propName}?: ${type}`);
                    } else {
                        props.push(`${propName}: any`);
                    }
                }
            }

            if (isKitLayoutFile) {
                props.push(`children: import('svelte').Snippet`);
            }

            if (props.length > 0) {
                propsStr =
                    `{ ${props.join(', ')} }` + (withUnknown ? ' & Record<string, any>' : '');
            } else if (withUnknown) {
                propsStr = 'Record<string, any>';
            } else {
                propsStr = 'Record<string, never>';
            }
        } else {
            propsStr = 'Record<string, any>';
        }

        // Create a virtual type alias for the unnamed generic and reuse it for the props return type
        // so that rename, find references etc works seamlessly across components.
        // The alias is always declared, because the props return type refers to it. The variable is only
        // annotated with it if props were found: `let props = $props()` stays `any`, and names that a
        // SvelteKit route file doesn't type aren't errors.
        const annotate = props.length > 0 || withUnknown;
        if (this.isTsFile) {
            this.$props.type = '$$ComponentProps';
            if (this.spanMapGenerator) {
                this.$props.untypedProps = {
                    node,
                    propsStr,
                    annotate,
                    valueDeps: untypedValueDeps,
                    typeNodes: untypedTypeNodes
                };
            } else {
                preprendStr(
                    this.str,
                    this.getInsertPosForComponentProps(node),
                    surroundWithIgnoreComments(`;type $$ComponentProps = ${propsStr};`)
                );
                if (annotate) {
                    preprendStr(this.str, node.name.end + this.astOffset, `: ${this.$props.type}`);
                }
            }
        } else {
            this.$props.comment = '/** @type {$$ComponentProps} */';
            preprendStr(
                this.str,
                node.pos + this.astOffset,
                `/** @typedef {${propsStr}} $$ComponentProps */${annotate ? this.$props.comment : ''}`
            );
        }
    }

    private getInsertPosForComponentProps(node: ts.VariableDeclaration) {
        // Prevent the insertion being moved with import declarations.
        const tsAst = node.getSourceFile();
        const index = tsAst.statements.indexOf(node.parent.parent);
        if (index > 0) {
            const previousStatement = tsAst.statements[index - 1];
            if (this.ts.isImportDeclaration(previousStatement)) {
                return nextLineOrNonWhitespace(
                    this.ts,
                    this.str.original,
                    previousStatement.end + this.astOffset
                );
            }
        }

        return node.parent.pos + this.astOffset;
    }

    private removeExport(start: number, end: number) {
        const exportStart = this.str.original.indexOf('export', start + this.astOffset);
        const exportEnd = exportStart + (end - start);
        this.str.remove(exportStart, exportEnd);
    }

    /**
     * Appends `prop = __sveltets_2_any();prop;`  to given declaration in order to
     * trick TS into widening the type. Else for example `let foo: string | undefined = undefined`
     * is narrowed to `undefined` by TS.
     */
    private propTypeAssertToUserDefined(node: ts.VariableDeclarationList) {
        if (this.doneDeclarationTransformation.has(node)) {
            return;
        }

        const handleTypeAssertion = (declaration: ts.VariableDeclaration) => {
            const identifier = declaration.name;
            const tsType = declaration.type;
            const jsDocType = this.ts.getJSDocType(declaration);
            const type = tsType || jsDocType;
            const name = identifier.getText();
            const isKitExport =
                internalHelpers.isKitRouteFile(this.basename) &&
                (name === 'data' || name === 'form' || name === 'snapshot');
            // TS types are not allowed in JS files, but TS will still pick it up and the ignore comment will filter out the error
            const kitType =
                isKitExport && !type
                    ? `: import('./$types.js').${
                          name === 'data'
                              ? this.basename.includes('layout')
                                  ? 'LayoutData'
                                  : 'PageData'
                              : name === 'form'
                                ? 'ActionData'
                                : 'Snapshot'
                      }`
                    : '';
            const nameEnd = identifier.end + this.astOffset;
            const end = declaration.end + this.astOffset;

            if (
                this.ts.isIdentifier(identifier) &&
                // Ensure initialization for proper control flow and to avoid "possibly undefined" type errors.
                // Also ensure prop is typed as any with a type annotation in TS strict mode
                (!declaration.initializer ||
                    // Widen the type, else it's narrowed to the initializer
                    type ||
                    // Edge case: TS infers `export let bla = false` to type `false`.
                    // prevent that by adding the any-wrap in this case, too.
                    (!type &&
                        [this.ts.SyntaxKind.FalseKeyword, this.ts.SyntaxKind.TrueKeyword].includes(
                            declaration.initializer.kind
                        )))
            ) {
                const name = identifier.getText();

                if (nameEnd === end) {
                    if (kitType && this.emitJsDoc && !this.isTsFile) {
                        const kitTypeRef = kitType.slice(2);
                        const nameStart = identifier.getStart() + this.astOffset;
                        preprendStr(this.str, nameStart, `/** @type {${kitTypeRef}} */ `);
                    }
                    preprendStr(
                        this.str,
                        end,
                        surroundWithIgnoreComments(
                            `${(this.isTsFile || !this.emitJsDoc) && kitType ? kitType : ''};${name} = __sveltets_2_any();${name};`
                        )
                    );
                } else {
                    this.emitKitType(kitType, identifier.getStart() + this.astOffset, nameEnd);
                    preprendStr(
                        this.str,
                        end,
                        surroundWithIgnoreComments(`;${name} = __sveltets_2_any();${name};`)
                    );
                }
            } else {
                this.emitKitType(kitType, identifier.getStart() + this.astOffset, nameEnd);
            }
        };

        const findComma = (target: ts.Node) =>
            target.getChildren().filter((child) => child.kind === this.ts.SyntaxKind.CommaToken);
        const splitDeclaration = () => {
            const commas = node
                .getChildren()
                .filter((child) => child.kind === this.ts.SyntaxKind.SyntaxList)
                .map(findComma)
                .reduce((current, previous) => [...current, ...previous], []);

            commas.forEach((comma) => {
                const start = comma.getStart() + this.astOffset;
                const end = comma.getEnd() + this.astOffset;

                overwriteStr(this.str, start, end, ';let ');
            });
        };

        for (const declaration of node.declarations) {
            handleTypeAssertion(declaration);
        }

        // need to be append after the type assert treatment
        splitDeclaration();

        this.doneDeclarationTransformation.add(node);
    }

    private handleExportedVariableDeclarationList(
        list: ts.VariableDeclarationList,
        add: ExportedNames['addPossibleExport']
    ) {
        const isLet = list.flags === this.ts.NodeFlags.Let;
        this.ts.forEachChild(list, (node) => {
            if (this.ts.isVariableDeclaration(node)) {
                if (this.ts.isIdentifier(node.name)) {
                    add(list, node.name, isLet, node.name, node.type, !node.initializer);
                } else if (
                    this.ts.isObjectBindingPattern(node.name) ||
                    this.ts.isArrayBindingPattern(node.name)
                ) {
                    this.ts.forEachChild(node.name, (element) => {
                        if (this.ts.isBindingElement(element)) {
                            add(list, element.name, isLet);
                        }
                    });
                }
            }
        });
    }

    private addGetter(node: ts.Identifier): void {
        if (!node) {
            return;
        }
        this.getters.set(node.text, node.getStart() + this.astOffset);
    }

    /** `text`, a copy of the original text at `originalStart`, mapped there in declaration mode */
    private copy(text: string, originalStart: number | undefined): string {
        return mapCopy(this.spanMapGenerator, text, originalStart);
    }

    /** Like `copy`, but without `@import` tags: those are hoisted, a copy would import twice */
    private copyComment(text: string, originalStart: number | undefined): string {
        if (originalStart === undefined || !this.hoistedJsDocImports?.length) {
            return this.copy(text, originalStart);
        }
        let result = '';
        let offset = originalStart;
        for (const [start, end] of this.hoistedJsDocImports) {
            if (start < offset || end > originalStart + text.length) continue;
            result += this.copy(text.slice(offset - originalStart, start - originalStart), offset);
            offset = end;
        }
        return result + this.copy(text.slice(offset - originalStart), offset);
    }

    createClassGetters(generics = ''): string {
        if (this.isRunesMode()) {
            // In runes mode, exports are no longer part of props
            return Array.from(this.getters)
                .map(
                    ([name, start]) =>
                        `\n    get ${this.copy(name, start)}() { return ${internalHelpers.renderName}${generics}().exports.${name} }`
                )
                .join('');
        } else {
            return Array.from(this.getters)
                .map(
                    ([name, start]) =>
                        // getters are const/classes/functions, which are always defined.
                        // We have to remove the `| undefined` from the type here because it was necessary to
                        // be added in a previous step so people are not expected to provide these as props.
                        `\n    get ${this.copy(name, start)}() { return __sveltets_2_nonNullable(this.$$prop_def.${name}) }`
                )
                .join('');
        }
    }

    createClassAccessors(): string {
        const accessors: Array<[name: string, start: number | undefined]> = [];
        for (const value of this.exports.values()) {
            if (this.getters.has(value.identifierText)) {
                continue;
            }

            accessors.push([value.identifierText, value.nameStart]);
        }

        return accessors
            .map(
                ([name, start]) =>
                    `\n    get ${this.copy(name, start)}() { return this.$$prop_def.${name} }` +
                    `\n    /**accessor*/\n    set ${this.copy(name, start)}(_) {}`
            )
            .join('');
    }

    /**
     * Marks a top level declaration as a possible export
     * which could be exported through `export { .. }` later.
     */
    private addPossibleExport(
        declaration: ts.VariableDeclarationList,
        name: ts.BindingName,
        isLet: boolean,
        target: ts.BindingName = null,
        type: ts.TypeNode = null,
        required = false
    ) {
        if (!this.ts.isIdentifier(name)) {
            return;
        }

        if (target && this.ts.isIdentifier(target)) {
            const doc = this.getDoc(target);
            this.possibleExports.set(name.text, {
                declaration,
                isLet,
                type: type?.getText(),
                typeNode: type ?? undefined,
                identifierText: target.text,
                required,
                doc: doc?.text,
                nameStart: this.startOf(target),
                typeStart: this.startOf(type),
                docStart: doc?.start
            });
        } else {
            this.possibleExports.set(name.text, {
                declaration,
                isLet
            });
        }
    }

    /**
     * Adds export to map
     */
    private addExport(
        name: ts.ModuleExportName,
        isLet: boolean,
        target: ts.ModuleExportName = null,
        type: ts.TypeNode = null,
        required = false,
        isNamedExport = false
    ): void {
        const existingDeclaration = this.possibleExports.get(name.text);
        if (target) {
            const doc = this.getDoc(target);
            const typeText = type?.getText();
            this.exports.set(name.text, {
                isLet: isLet || existingDeclaration?.isLet,
                type: typeText || existingDeclaration?.type,
                typeNode: type || existingDeclaration?.typeNode,
                identifierText: target.text,
                required: required || existingDeclaration?.required,
                doc: doc?.text || existingDeclaration?.doc,
                isNamedExport,
                nameStart: this.startOf(target),
                typeStart: typeText ? this.startOf(type) : existingDeclaration?.typeStart,
                docStart: doc?.text ? doc.start : existingDeclaration?.docStart
            });
        } else {
            this.exports.set(name.text, {
                isLet: isLet || existingDeclaration?.isLet,
                type: existingDeclaration?.type,
                typeNode: existingDeclaration?.typeNode,
                required: existingDeclaration?.required,
                doc: existingDeclaration?.doc,
                isNamedExport,
                // `export { name }`: the declaration if it's known, else the name in the export
                nameStart: existingDeclaration?.nameStart ?? this.startOf(name),
                typeStart: existingDeclaration?.typeStart,
                docStart: existingDeclaration?.docStart
            });
        }

        if (existingDeclaration?.isLet) {
            this.propTypeAssertToUserDefined(existingDeclaration.declaration);
        }
    }

    private addExportForBindingPattern(
        name: ts.BindingName,
        isLet: boolean,
        target: ts.BindingName = null,
        type: ts.TypeNode = null,
        required = false
    ): void {
        if (this.ts.isIdentifier(name)) {
            if (!target || this.ts.isIdentifier(target)) {
                this.addExport(name, isLet, target as ts.Identifier | null, type, required);
            }
            return;
        }

        name.elements.forEach((child) => {
            // Skip array binding holes (`[a, , c]`), which have no `name`.
            if (this.ts.isOmittedExpression(child)) {
                return;
            }
            this.addExportForBindingPattern(child.name, isLet, undefined, type, required);
        });
    }

    private getDoc(
        target: ts.BindingName | ts.ModuleExportName
    ): { text: string; start: number } | undefined {
        let doc: ReturnType<typeof getLastLeadingDocComment> = undefined;
        // Traverse `a` one up. If the declaration is part of a declaration list,
        // the comment is at this point already
        const variableDeclaration = target?.parent;
        // Traverse `a` up to `export let a`
        const exportExpr = target?.parent?.parent?.parent;

        if (variableDeclaration) {
            doc = getLastLeadingDocComment(this.ts, variableDeclaration);
        }

        if (exportExpr && !doc?.text) {
            doc = getLastLeadingDocComment(this.ts, exportExpr);
        }

        return doc && { text: doc.text, start: doc.pos + this.astOffset };
    }

    /** Original start of a node of the instance script */
    private startOf(node: ts.Node | null | undefined): number | undefined {
        return node ? node.getStart() + this.astOffset : undefined;
    }

    /**
     * Creates a string from the collected props
     *
     * @param uses$$propsOr$$restProps whether the file references the $$props or $$restProps variable
     * @param mode whether the output is used for type checking or for generating declarations
     */
    createPropsStr(uses$$propsOr$$restProps: boolean, mode?: 'ts' | 'dts'): string {
        const names = Array.from(this.exports.entries());

        if (this.isRunesMode()) {
            if (this.$props.type) {
                return (
                    '{} as any as ' +
                    this.copy(this.$props.type, this.$props.start) +
                    this.$props.genericRefs
                );
            }

            if (this.$props.comment) {
                return this.copyComment(this.$props.comment, this.$props.start) + '({})';
            }

            // Necessary, because {} roughly equals to any
            return this.isTsFile
                ? '{} as Record<string, never>'
                : '/** @type {Record<string, never>} */ ({})';
        }

        if (this.uses$$Props) {
            const lets = names.filter(([, { isLet }]) => isLet);
            const others = names.filter(([, { isLet }]) => !isLet);
            // - The check if $$Props is assignable to exports is necessary to make sure no extraneous props
            //   are defined and that no props are required that should be optional
            // - The check if exports are assignable to $$Props is not done because a component should be allowed
            //   to use less props than defined (it just ignores them)
            // - __sveltets_2_ensureRightProps needs to be declared in a way that doesn't affect the type result of props
            // - errors of the check are reported at its argument, place them at the $$Props declaration
            const propsArgument = this.$$propsNameRange
                ? mapGenerated(
                      this.spanMapGenerator,
                      '__sveltets_2_any("") as $$Props',
                      this.$$propsNameRange
                  )
                : '__sveltets_2_any("") as $$Props';
            return (
                '{ ...__sveltets_2_ensureRightProps<{' +
                this.createReturnElementsType(lets).join(',') +
                `}>(${propsArgument})} as ` +
                // We add other exports of classes and functions here because
                // they need to appear in the props object in order to properly
                // type bind:xx but they are not needed to be part of $$Props
                (others.length
                    ? '{' + this.createReturnElementsType(others).join(',') + '} & '
                    : '') +
                '$$Props'
            );
        }

        if (names.length === 0 && !uses$$propsOr$$restProps) {
            // Necessary, because {} roughly equals to any
            return this.isTsFile
                ? '{} as Record<string, never>'
                : '/** @type {Record<string, never>} */ ({})';
        }

        const dontAddTypeDef =
            !this.isTsFile || names.every(([_, value]) => !value.type && value.required);
        const returnElements = this.createReturnElements(names, dontAddTypeDef);
        if (dontAddTypeDef) {
            // Only `typeof` exports -> omit the `as {...}` completely.
            // If not TS, omit the types to not have a "cannot use types in jsx" error.
            return `{${returnElements.join(' , ')}}`;
        }

        const returnElementsType = this.createReturnElementsType(
            names,
            undefined,
            undefined,
            // so that consumers with `exactOptionalPropertyTypes` can pass undefined to them
            uses$$propsOr$$restProps && mode === 'dts'
        );
        return `{${returnElements.join(' , ')}} as {${returnElementsType.join(', ')}}`;
    }

    hasNoProps() {
        if (this.isRunesMode()) {
            return !this.$props.type && !this.$props.comment;
        }

        const names = Array.from(this.exports.entries());
        return names.length === 0;
    }

    createBindingsStr(): string {
        if (this.isRunesMode()) {
            // will be just the empty strings for zero bindings, which is impossible to create a binding for, so it works out fine
            return `__sveltets_$$bindings('${this.$props.bindings.join("', '")}')`;
        } else {
            return '""';
        }
    }

    /**
     * In runes mode, exports are no longer part of props because you cannot `bind:` to them,
     * which is why we need a separate return type for them. In Svelte 5, the isomorphic component
     * needs them separate, too.
     */
    createExportsStr(): string {
        const names = Array.from(this.exports.entries());
        const others = names.filter(
            ([, { isLet, isNamedExport }]) => !isLet || (this.isRunesMode() && isNamedExport)
        );
        const needsAccessors = this.usesAccessors && names.length > 0 && !this.isRunesMode(); // runes mode doesn't support accessors

        if (this.isSvelte5Plus) {
            let str = '';

            if (others.length > 0 || this.isRunesMode() || needsAccessors) {
                const exports = needsAccessors ? names : others;

                if (others.length > 0 || needsAccessors) {
                    if (this.isTsFile) {
                        str +=
                            // Reference imports that have a type, else they are marked as unused if nothing in the component references them
                            `, exports: {${this.createReturnElements(this.isRunesMode() ? others : [], false, true)}} as any as { ` +
                            this.createReturnElementsType(exports, undefined, true).join(',') +
                            ' }';
                    } else {
                        str += `, exports: /** @type {{${this.createReturnElementsType(exports, false, true)}}} */ ({})`;
                    }
                } else {
                    // Always add that, in TS5.5+ the type for Exports is infered to never when this is not present, which breaks types.
                    // Don't cast to `Record<string, never>` because that will break the union type we use elsewhere
                    str += ', exports: {}';
                }

                str += `, bindings: ${this.createBindingsStr()}`;
            } else {
                // always add that, in TS5.5+ the type for Exports is infered to never when this is not present, which breaks types
                str += `, exports: {}, bindings: ${this.createBindingsStr()}`;
            }

            return str;
        }

        return '';
    }

    private createReturnElements(
        names: Array<[string, ExportedName]>,
        dontAddTypeDef: boolean,
        onlyTyped = false
    ): string[] {
        return names
            .map(([key, value]) => {
                if (onlyTyped && !value.type) return;
                // Important to not use shorthand props for rename functionality
                return `${dontAddTypeDef && value.doc ? `\n${this.copyComment(value.doc, value.docStart)}` : ''}${this.copy(
                    value.identifierText || key,
                    value.nameStart
                )}: ${key}`;
            })
            .filter(Boolean);
    }

    private createReturnElementsType(
        names: Array<[string, ExportedName]>,
        addDoc = true,
        forceRequired = false,
        addUndefined = false
    ) {
        return names.map(([key, value]) => {
            const identifier = `${value.doc && addDoc ? `\n${this.copyComment(value.doc, value.docStart)}` : ''}${this.copy(
                value.identifierText || key,
                value.nameStart
            )}${value.required || forceRequired ? '' : '?'}`;
            const type = value.type ? this.copy(value.type, value.typeStart) : `typeof ${key}`;
            if (!addUndefined || value.required) {
                return `${identifier}: ${type}`;
            }

            const needsParens =
                value.typeNode?.kind === this.ts.SyntaxKind.FunctionType ||
                value.typeNode?.kind === this.ts.SyntaxKind.ConstructorType ||
                value.typeNode?.kind === this.ts.SyntaxKind.ConditionalType;
            return `${identifier}: ${needsParens ? `(${type})` : type} | undefined`;
        });
    }

    createOptionalPropsArray(): string[] {
        if (this.isRunesMode()) {
            return [];
        } else {
            return Array.from(this.exports.entries())
                .filter(([_, entry]) => !entry.required)
                .map(([name, entry]) => `'${entry.identifierText || name}'`);
        }
    }

    getExportsMap() {
        return this.exports;
    }

    hasExports(): boolean {
        const names = Array.from(this.exports.entries());
        return this.usesAccessors ? names.length > 0 : names.some(([, { isLet }]) => !isLet);
    }

    hasPropsRune() {
        return this.isSvelte5Plus && !!(this.$props.type || this.$props.comment);
    }

    checkGlobalsForRunes(globals: string[]) {
        const runes = ['$state', '$derived', '$effect']; // no need to check for props, already handled through other means in here
        this.hasRunesGlobals =
            this.isSvelte5Plus && globals.some((global) => runes.includes(global));
    }

    enterRunesMode() {
        this.isRunes = true;
    }

    hasBindings(): boolean {
        return this.isRunesMode() && this.$props.bindings.length > 0;
    }

    createBindingsTypeStr(): string {
        if (this.isRunesMode()) {
            if (this.$props.bindings.length === 0) {
                return '""';
            }
            return this.$props.bindings.map((b) => JSON.stringify(b)).join(' | ');
        }
        return 'string';
    }

    /**
     * Registers all public export type dependencies with `hoistableInterfaces`
     * before hoisting is computed (content-mapper mode only).
     */
    registerPublicTypes(allowedGenerics: string[]): void {
        if (!this.spanMapGenerator) {
            return;
        }
        if (this.$props.untypedProps?.typeNodes.length) {
            this.hoistableInterfaces.addPublicTypeNodes(
                this.$props.untypedProps.typeNodes,
                allowedGenerics
            );
        }
        if (!this.isTsFile) {
            return;
        }
        for (const [key, value] of this.exports.entries()) {
            if (value.typeNode) {
                this.hoistableInterfaces.addPublicTypeNodes([value.typeNode], allowedGenerics);
            } else if (!value.type) {
                const synthesized = this.getSynthesizedStaticType(key, value);
                if (synthesized) {
                    for (const scope of synthesized.typeScopes) {
                        if (scope.typeNodes.length) {
                            this.hoistableInterfaces.addPublicTypeNodes(scope.typeNodes, [
                                ...allowedGenerics,
                                ...scope.localTypeParams
                            ]);
                        }
                    }
                }
            }
        }
    }

    /**
     * Emits the deferred inline `type $$ComponentProps<...> = ...` alias before hoisting moves it
     * (content-mapper mode only).
     */
    finalizeInlinePropsType(generics: Generics, hoistWithGenerics: boolean): void {
        const node = this.$props.inlineVarDecl;
        const props_type = this.$props.typeNode;
        if (!node || !props_type) {
            return;
        }
        const defGenerics = hoistWithGenerics ? generics.toTypeAliasDefinitionString() : '';
        const refGenerics = hoistWithGenerics ? generics.toReferencesString() : '';
        this.$props.genericRefs = refGenerics;
        this.emitInlinePropsAlias(node, props_type, defGenerics, refGenerics);
    }

    private emitInlinePropsAlias(
        node: ts.VariableDeclaration,
        props_type: ts.TypeNode,
        defGenerics: string,
        refGenerics: string
    ): void {
        preprendStr(
            this.str,
            props_type.pos + this.astOffset,
            ` type ${this.$props.type}${defGenerics} = `
        );
        // not a `;`, TS would see it as the end of an import without a semicolon
        this.str.prependRight(props_type.pos + this.astOffset, '\n');
        this.str.appendLeft(props_type.end + this.astOffset, ';');
        this.str.move(
            props_type.pos + this.astOffset,
            props_type.end + this.astOffset,
            this.getInsertPosForComponentProps(node)
        );
        this.str.appendRight(
            props_type.end + this.astOffset,
            // so that semantic tokens ignore it, preventing an overlap of tokens
            surroundWithIgnoreComments(`${this.$props.type}${refGenerics}`)
        );
    }

    /**
     * Emits the deferred untyped `type $$ComponentProps = ...` alias, hoisting it to `scriptStart`
     * when all its dependencies are allowed at module level (content-mapper mode only).
     */
    finalizeUntypedPropsType(scriptStart: number): void {
        const untyped = this.$props.untypedProps;
        if (!untyped) {
            return;
        }
        const { node, propsStr, annotate, valueDeps, typeNodes } = untyped;
        // Untyped `$props()` emits a non-generic `type $$ComponentProps = ...`, so any
        // reference to a component generic cannot be hoisted without losing its type parameter.
        const canHoist =
            valueDeps.every((dep) => this.hoistableInterfaces.isAllowedReference(dep)) &&
            typeNodes.every((t) =>
                this.hoistableInterfaces.canReferenceTypeNodeAtModuleLevel(t, [])
            );
        if (canHoist) {
            this.str.prependLeft(
                scriptStart,
                surroundWithIgnoreComments(`\n;type $$ComponentProps = ${propsStr};`)
            );
            this.hoistableInterfaces.markHoisted('$$ComponentProps');
        } else {
            preprendStr(
                this.str,
                this.getInsertPosForComponentProps(node),
                surroundWithIgnoreComments(`;type $$ComponentProps = ${propsStr};`)
            );
        }
        if (annotate) {
            preprendStr(this.str, node.name.end + this.astOffset, `: ${this.$props.type}`);
        }
    }

    /**
     * Returns a module-level TypeScript type expression for the component's props if statically
     * knowable without inspecting `$$render()`, or `undefined` to fall back to inference.
     */
    getStaticPropsType(canHaveAnyProp: boolean, generics: Generics): string | undefined {
        const allowedGenerics = generics.getReferences();

        if (this.isRunesMode()) {
            if (this.$props.type) {
                if (this.$props.type === '$$ComponentProps') {
                    if (!this.hoistableInterfaces.isHoisted('$$ComponentProps')) {
                        return undefined;
                    }
                    return `$$ComponentProps${this.$props.genericRefs}`;
                }
                if (
                    this.$props.typeNode &&
                    this.hoistableInterfaces.canReferenceTypeNodeAtModuleLevel(
                        this.$props.typeNode,
                        allowedGenerics
                    )
                ) {
                    return this.copy(this.$props.type, this.$props.start);
                }
                return undefined;
            }
            if (this.$props.comment) {
                return undefined;
            }
            return 'Record<string, never>';
        }

        const names = Array.from(this.exports.entries());

        if (this.uses$$Props) {
            return undefined;
        }

        if (names.length === 0) {
            return canHaveAnyProp ? 'Record<string, any>' : 'Record<string, never>';
        }

        if (!this.isTsFile) {
            return undefined;
        }

        const propsObj = this.createStaticObjectType(names, allowedGenerics, false);
        if (!propsObj) {
            return undefined;
        }
        return canHaveAnyProp ? `${propsObj} & Record<string, any>` : propsObj;
    }

    /**
     * Returns a module-level TypeScript type expression for the component's instance exports if
     * statically knowable without inspecting `$$render()`, or `undefined` to fall back.
     */
    getStaticExportsType(generics: Generics): string | undefined {
        const names = Array.from(this.exports.entries());
        const others = names.filter(
            ([, { isLet, isNamedExport }]) => !isLet || (this.isRunesMode() && isNamedExport)
        );
        const needsAccessors = this.usesAccessors && names.length > 0 && !this.isRunesMode();
        const targetExports = needsAccessors ? names : others;

        if (targetExports.length === 0) {
            return '{}';
        }
        if (!this.isTsFile) {
            return undefined;
        }
        return this.createStaticObjectType(targetExports, generics.getReferences(), true);
    }

    private createStaticObjectType(
        entries: Array<[string, ExportedName]>,
        allowedGenerics: string[],
        forceRequired: boolean
    ): string | undefined {
        const parts: string[] = [];
        for (const [key, value] of entries) {
            const identifier = `${value.doc ? `\n${this.copyComment(value.doc, value.docStart)}` : ''}${this.copy(
                value.identifierText || key,
                value.nameStart
            )}${value.required || forceRequired ? '' : '?'}`;

            if (value.type) {
                if (
                    value.typeNode &&
                    !this.hoistableInterfaces.canReferenceTypeNodeAtModuleLevel(
                        value.typeNode,
                        allowedGenerics
                    )
                ) {
                    return undefined;
                }
                parts.push(`${identifier}: ${this.copy(value.type, value.typeStart)}`);
                continue;
            }

            const synthesized = this.getSynthesizedStaticType(key, value);
            if (!synthesized) {
                return undefined;
            }
            for (const scope of synthesized.typeScopes) {
                const scopedGenerics = scope.localTypeParams.length
                    ? [...allowedGenerics, ...scope.localTypeParams]
                    : allowedGenerics;
                if (
                    !scope.typeNodes.every((n) =>
                        this.hoistableInterfaces.canReferenceTypeNodeAtModuleLevel(
                            n,
                            scopedGenerics
                        )
                    )
                ) {
                    return undefined;
                }
            }
            parts.push(`${identifier}: ${synthesized.type}`);
        }
        return `{ ${parts.join(', ')} }`;
    }

    private getSynthesizedStaticType(
        key: string,
        value: ExportedName
    ): SynthesizedStaticType | null {
        if (this.synthesizedStaticTypes.has(key)) {
            return this.synthesizedStaticTypes.get(key)!;
        }
        const computed = this.computeSynthesizedStaticType(key, value) ?? null;
        this.synthesizedStaticTypes.set(key, computed);
        return computed;
    }

    private computeSynthesizedStaticType(
        key: string,
        value: ExportedName
    ): SynthesizedStaticType | undefined {
        const fnDecls = this.functionDeclarations.get(key);
        if (fnDecls?.length) {
            return this.synthesizeFunctionOverloadsType(fnDecls);
        }

        const varInfo = this.variableDeclarations.get(key);
        if (!varInfo) {
            return undefined;
        }
        if (varInfo.kitSnapshot) {
            return {
                type: `import('./$types.js').Snapshot`,
                typeScopes: []
            };
        }
        const initializer = varInfo.decl.initializer;
        if (!initializer) {
            return undefined;
        }
        if (varInfo.isConst) {
            if (this.ts.isArrowFunction(initializer) || this.ts.isFunctionExpression(initializer)) {
                return this.synthesizeSingleCallableType(initializer);
            }
            const constLiteral = this.synthesizeConstLiteralType(initializer);
            if (constLiteral) {
                return {
                    type: constLiteral,
                    typeScopes: []
                };
            }
        } else if (value.isLet) {
            const widened = this.synthesizeWidenedLiteralType(initializer);
            if (widened) {
                return {
                    type: widened,
                    typeScopes: []
                };
            }
        }
        return undefined;
    }

    private synthesizeFunctionOverloadsType(
        decls: ts.FunctionDeclaration[]
    ): SynthesizedStaticType | undefined {
        const overloads = decls.filter((d) => !d.body);
        const signatures = overloads.length > 0 ? overloads : decls;
        if (signatures.length === 1) {
            return this.synthesizeSingleCallableType(signatures[0]);
        }
        const sigStrings: string[] = [];
        const typeScopes: Array<{ typeNodes: ts.Node[]; localTypeParams: string[] }> = [];
        for (const sig of signatures) {
            const built = this.buildCallableSignatureParts(sig);
            if (!built) {
                return undefined;
            }
            sigStrings.push(`${built.typeParams}(${built.params.join(', ')}): ${built.retType}`);
            typeScopes.push({
                typeNodes: built.typeNodes,
                localTypeParams: built.localTypeParams
            });
        }
        return {
            type: `{ ${sigStrings.join('; ')} }`,
            typeScopes
        };
    }

    private synthesizeSingleCallableType(
        sig: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression
    ): SynthesizedStaticType | undefined {
        const built = this.buildCallableSignatureParts(sig);
        if (!built) {
            return undefined;
        }
        return {
            type: `${built.typeParams}(${built.params.join(', ')}) => ${built.retType}`,
            typeScopes: [
                {
                    typeNodes: built.typeNodes,
                    localTypeParams: built.localTypeParams
                }
            ]
        };
    }

    private buildCallableSignatureParts(
        sig: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression
    ):
        | {
              typeParams: string;
              params: string[];
              retType: string;
              typeNodes: ts.Node[];
              localTypeParams: string[];
          }
        | undefined {
        if (!sig.type) {
            return undefined;
        }
        const typeNodes: ts.Node[] = [sig.type];
        const localTypeParams: string[] = [];
        let typeParams = '';
        if (sig.typeParameters?.length) {
            const tpParts: string[] = [];
            for (const tp of sig.typeParameters) {
                localTypeParams.push(tp.name.text);
                if (tp.constraint) {
                    typeNodes.push(tp.constraint);
                }
                if (tp.default) {
                    typeNodes.push(tp.default);
                }
                tpParts.push(this.copy(tp.getText(), this.startOf(tp)));
            }
            typeParams = `<${tpParts.join(', ')}>`;
        }

        const parameters = sig.parameters;
        const hasLaterRequired: boolean[] = new Array(parameters.length).fill(false);
        let seenRequired = false;
        for (let i = parameters.length - 1; i >= 0; i--) {
            hasLaterRequired[i] = seenRequired;
            const p = parameters[i];
            if (!p.questionToken && !p.initializer && !p.dotDotDotToken) {
                seenRequired = true;
            }
        }

        const params: string[] = [];
        const droppedScopeNames = new Set<string>();
        if (this.ts.isFunctionExpression(sig) && sig.name) {
            droppedScopeNames.add(sig.name.text);
        }
        for (let i = 0; i < parameters.length; i++) {
            const param = parameters[i];
            let paramTypeStr: string | undefined;
            if (param.type) {
                typeNodes.push(param.type);
                paramTypeStr = this.copy(param.type.getText(), this.startOf(param.type));
            } else if (param.initializer) {
                paramTypeStr = this.synthesizeWidenedLiteralType(param.initializer);
            }
            if (!paramTypeStr) {
                return undefined;
            }
            let paramName: string;
            if (this.ts.isIdentifier(param.name)) {
                paramName = this.copy(param.name.text, this.startOf(param.name));
            } else {
                paramName = `arg${i}`;
                this.collectBindingIdentifiers(param.name, droppedScopeNames);
            }
            const rest = param.dotDotDotToken ? '...' : '';
            const isOptional =
                !!param.questionToken || (!!param.initializer && !hasLaterRequired[i]);
            const needsUndefined =
                !!param.initializer && hasLaterRequired[i] && !param.questionToken;
            params.push(
                `${rest}${paramName}${isOptional ? '?' : ''}: ${
                    needsUndefined ? `(${paramTypeStr}) | undefined` : paramTypeStr
                }`
            );
        }

        if (
            droppedScopeNames.size > 0 &&
            this.referencesAnyTypeQuery(typeNodes, droppedScopeNames)
        ) {
            return undefined;
        }

        const retType = this.copy(sig.type.getText(), this.startOf(sig.type));
        return { typeParams, params, retType, typeNodes, localTypeParams };
    }

    private collectBindingIdentifiers(node: ts.Node, out: Set<string>): void {
        if (this.ts.isBindingElement(node)) {
            this.collectBindingIdentifiers(node.name, out);
            return;
        }
        if (this.ts.isIdentifier(node)) {
            out.add(node.text);
            return;
        }
        this.ts.forEachChild(node, (child) => this.collectBindingIdentifiers(child, out));
    }

    private referencesAnyTypeQuery(nodes: ts.Node[], names: Set<string>): boolean {
        let found = false;
        const walk = (node: ts.Node) => {
            if (found) return;
            if (this.ts.isTypeQueryNode(node)) {
                let expr: ts.EntityName = node.exprName;
                while (!this.ts.isIdentifier(expr)) {
                    expr = expr.left;
                }
                if (names.has(expr.text)) {
                    found = true;
                    return;
                }
            }
            this.ts.forEachChild(node, walk);
        };
        for (const node of nodes) {
            walk(node);
            if (found) return true;
        }
        return false;
    }

    private synthesizeConstLiteralType(expr: ts.Expression): string | undefined {
        if (this.ts.isStringLiteralLike(expr)) {
            return JSON.stringify(expr.text);
        }
        if (this.ts.isNumericLiteral(expr)) {
            return expr.getText();
        }
        if (expr.kind === this.ts.SyntaxKind.BigIntLiteral) {
            return expr.getText();
        }
        if (expr.kind === this.ts.SyntaxKind.TrueKeyword) {
            return 'true';
        }
        if (expr.kind === this.ts.SyntaxKind.FalseKeyword) {
            return 'false';
        }
        if (expr.kind === this.ts.SyntaxKind.PrefixUnaryExpression) {
            const unary = expr as ts.PrefixUnaryExpression;
            if (
                (unary.operator === this.ts.SyntaxKind.MinusToken ||
                    unary.operator === this.ts.SyntaxKind.PlusToken) &&
                (this.ts.isNumericLiteral(unary.operand) ||
                    unary.operand.kind === this.ts.SyntaxKind.BigIntLiteral)
            ) {
                const sign = unary.operator === this.ts.SyntaxKind.MinusToken ? '-' : '';
                return `${sign}${unary.operand.getText()}`;
            }
        }
        return undefined;
    }

    private synthesizeWidenedLiteralType(expr: ts.Expression): string | undefined {
        if (this.ts.isStringLiteralLike(expr)) {
            return 'string';
        }
        if (this.ts.isNumericLiteral(expr)) {
            return 'number';
        }
        if (expr.kind === this.ts.SyntaxKind.BigIntLiteral) {
            return 'bigint';
        }
        if (
            expr.kind === this.ts.SyntaxKind.TrueKeyword ||
            expr.kind === this.ts.SyntaxKind.FalseKeyword
        ) {
            return 'boolean';
        }
        if (expr.kind === this.ts.SyntaxKind.PrefixUnaryExpression) {
            const unary = expr as ts.PrefixUnaryExpression;
            if (
                unary.operator === this.ts.SyntaxKind.MinusToken ||
                unary.operator === this.ts.SyntaxKind.PlusToken
            ) {
                if (this.ts.isNumericLiteral(unary.operand)) {
                    return 'number';
                }
                if (unary.operand.kind === this.ts.SyntaxKind.BigIntLiteral) {
                    return 'bigint';
                }
            }
        }
        return undefined;
    }

    /**
     * True if uses runes or top level await or await in template expressions
     */
    isRunesMode() {
        return this.hasRunesGlobals || this.hasPropsRune() || this.isRunes;
    }
}
