import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import MagicString from 'magic-string';
import type { RootSnippet } from '../../htmlxtojsx_v2/nodes/SnippetBlock';

/**
 * Collects all imports and module-level declarations to then find out which interfaces/types are hoistable.
 */
export class HoistableInterfaces {
    private module_types: Set<string> = new Set();
    private disallowed_types = new Set<string>();
    private disallowed_values = new Set<string>();
    private interface_map: Map<
        string,
        { type_deps: Set<string>; value_deps: Set<string>; node: ts.Node }
    > = new Map();
    private props_interface = {
        name: '',
        node: null as ts.Node | null,
        type_deps: new Set<string>(),
        value_deps: new Set<string>()
    };
    private public_type_roots: Set<string> = new Set();
    private hoisted_names: Set<string> = new Set();

    constructor(
        private readonly ts: TsFacade,
        private readonly hoistAllPublicTypes = false
    ) {}

    analyzeSnippets(rootSnippets: RootSnippet[], generics: string[]) {
        let prev_disallowed_values_size;
        // we need to recalculate the disallowed values until they are stable because
        // one snippet might depend on another snippet which was previously hoistable
        while (
            prev_disallowed_values_size == null ||
            this.disallowed_values.size !== prev_disallowed_values_size
        ) {
            prev_disallowed_values_size = this.disallowed_values.size;
            for (const [, , globals, name, typeReferences] of rootSnippets) {
                const hoist_to_module =
                    !generics.some((generic) => typeReferences.has(generic)) &&
                    [...globals.keys()].every((id) => this.isAllowedReference(id));
                if (!hoist_to_module) {
                    this.disallowed_values.add(name);
                }
            }
        }
    }

    /** should be called before analyzeInstanceScriptNode */
    analyzeModuleScriptNode(node: ts.Node) {
        // Handle Import Declarations
        if (this.ts.isImportDeclaration(node) && node.importClause) {
            const is_type_only = node.importClause.isTypeOnly;

            if (
                node.importClause.namedBindings &&
                this.ts.isNamedImports(node.importClause.namedBindings)
            ) {
                node.importClause.namedBindings.elements.forEach((element) => {
                    const import_name = element.name.text;
                    if (is_type_only || element.isTypeOnly) {
                        this.module_types.add(import_name);
                    }
                });
            }

            // Handle default imports
            if (node.importClause.name) {
                const default_import = node.importClause.name.text;
                if (is_type_only) {
                    this.module_types.add(default_import);
                }
            }

            // Handle namespace imports
            if (
                node.importClause.namedBindings &&
                this.ts.isNamespaceImport(node.importClause.namedBindings)
            ) {
                const namespace_import = node.importClause.namedBindings.name.text;
                if (is_type_only) {
                    this.module_types.add(namespace_import);
                }
            }
        }

        if (this.ts.isTypeAliasDeclaration(node)) {
            this.module_types.add(node.name.text);
        }

        if (this.ts.isInterfaceDeclaration(node)) {
            this.module_types.add(node.name.text);
        }

        if (this.ts.isEnumDeclaration(node)) {
            this.module_types.add(node.name.text);
        }

        if (this.ts.isModuleDeclaration(node) && this.ts.isIdentifier(node.name)) {
            this.module_types.add(node.name.text);
        }
    }

    analyzeInstanceScriptNode(node: ts.Node) {
        // Handle Import Declarations
        if (this.ts.isImportDeclaration(node) && node.importClause) {
            const is_type_only = node.importClause.isTypeOnly;

            if (
                node.importClause.namedBindings &&
                this.ts.isNamedImports(node.importClause.namedBindings)
            ) {
                node.importClause.namedBindings.elements.forEach((element) => {
                    const import_name = element.name.text;
                    if (is_type_only) {
                        this.module_types.add(import_name);
                    }
                });
            }

            // Handle default imports
            if (node.importClause.name) {
                const default_import = node.importClause.name.text;
                if (is_type_only) {
                    this.module_types.add(default_import);
                }
            }

            // Handle namespace imports
            if (
                node.importClause.namedBindings &&
                this.ts.isNamespaceImport(node.importClause.namedBindings)
            ) {
                const namespace_import = node.importClause.namedBindings.name.text;
                if (is_type_only) {
                    this.module_types.add(namespace_import);
                }
            }
        }

        // Handle Interface Declarations
        if (this.ts.isInterfaceDeclaration(node)) {
            const interface_name = node.name.text;
            const type_dependencies: Set<string> = new Set();
            const value_dependencies: Set<string> = new Set();
            const generics = node.typeParameters?.map((param) => param.name.text) ?? [];

            if (this.hoistAllPublicTypes && node.typeParameters?.length) {
                this.collectTypeParameterDependencies(
                    node.typeParameters,
                    type_dependencies,
                    value_dependencies,
                    generics,
                    interface_name
                );
            }

            node.members.forEach((member) => {
                if (
                    this.hoistAllPublicTypes &&
                    (member.kind === this.ts.SyntaxKind.MethodSignature ||
                        member.kind === this.ts.SyntaxKind.CallSignature ||
                        member.kind === this.ts.SyntaxKind.ConstructSignature)
                ) {
                    this.collectTypeDependencies(
                        member,
                        type_dependencies,
                        value_dependencies,
                        generics,
                        interface_name
                    );
                    return;
                }
                if (
                    this.hoistAllPublicTypes &&
                    member.name &&
                    this.ts.isComputedPropertyName(member.name)
                ) {
                    this.collectTypeDependencies(
                        member.name,
                        type_dependencies,
                        value_dependencies,
                        generics,
                        interface_name
                    );
                }
                if (this.ts.isPropertySignature(member) && member.type) {
                    this.collectTypeDependencies(
                        member.type,
                        type_dependencies,
                        value_dependencies,
                        generics,
                        interface_name
                    );
                } else if (this.ts.isIndexSignatureDeclaration(member)) {
                    this.collectTypeDependencies(
                        member.type,
                        type_dependencies,
                        value_dependencies,
                        generics,
                        interface_name
                    );
                    member.parameters.forEach((param) => {
                        this.collectTypeDependencies(
                            param.type,
                            type_dependencies,
                            value_dependencies,
                            generics,
                            interface_name
                        );
                    });
                }
            });

            node.heritageClauses?.forEach((clause) => {
                // TypeScript 6 parses these as ExpressionWithTypeArguments,
                // TypeScript 7 parses the ones of interfaces as TypeReferences
                clause.types.forEach(
                    (type: ts.ExpressionWithTypeArguments | ts.TypeReferenceNode) => {
                        const expression = this.ts.isTypeReferenceNode(type)
                            ? type.typeName
                            : type.expression;
                        if (this.ts.isIdentifier(expression)) {
                            const type_name = expression.text;
                            if (!generics.includes(type_name)) {
                                type_dependencies.add(type_name);
                            }
                        }

                        type.typeArguments?.forEach((typeArgument) =>
                            this.collectTypeDependencies(
                                typeArgument,
                                type_dependencies,
                                value_dependencies,
                                generics,
                                interface_name
                            )
                        );
                    }
                );
            });

            if (
                this.module_types.has(interface_name) ||
                (this.hoistAllPublicTypes &&
                    (this.disallowed_types.has(interface_name) ||
                        this.interface_map.has(interface_name)))
            ) {
                // shadowed or merged declarations; don't split across scopes
                this.disallowed_types.add(interface_name);
                this.interface_map.delete(interface_name);
            } else {
                this.interface_map.set(interface_name, {
                    type_deps: type_dependencies,
                    value_deps: value_dependencies,
                    node
                });
            }
        }

        // Handle Type Alias Declarations
        if (this.ts.isTypeAliasDeclaration(node)) {
            const alias_name = node.name.text;
            const type_dependencies: Set<string> = new Set();
            const value_dependencies: Set<string> = new Set();
            const generics = node.typeParameters?.map((param) => param.name.text) ?? [];

            if (this.hoistAllPublicTypes && node.typeParameters?.length) {
                this.collectTypeParameterDependencies(
                    node.typeParameters,
                    type_dependencies,
                    value_dependencies,
                    generics,
                    alias_name
                );
            }

            this.collectTypeDependencies(
                node.type,
                type_dependencies,
                value_dependencies,
                generics,
                alias_name
            );

            if (
                this.module_types.has(alias_name) ||
                (this.hoistAllPublicTypes &&
                    (this.disallowed_types.has(alias_name) || this.interface_map.has(alias_name)))
            ) {
                // shadowed or duplicate declarations; we can't hoist
                this.disallowed_types.add(alias_name);
                this.interface_map.delete(alias_name);
            } else {
                this.interface_map.set(alias_name, {
                    type_deps: type_dependencies,
                    value_deps: value_dependencies,
                    node
                });
            }
        }

        // Handle top-level declarations: They could shadow module declarations; delete them from the set of allowed import values
        if (this.ts.isVariableStatement(node)) {
            node.declarationList.declarations.forEach((declaration) => {
                if (this.ts.isIdentifier(declaration.name)) {
                    this.disallowed_values.add(declaration.name.text);
                } else {
                    const walk = (node: ts.Node) => {
                        if (
                            this.ts.isIdentifier(node) &&
                            this.ts.isBindingElement(node.parent) &&
                            node.parent.name === node
                        ) {
                            this.disallowed_values.add(node.text);
                        }
                        this.ts.forEachChild(node, walk);
                    };

                    walk(declaration.name);
                }
            });
        }

        if (this.ts.isFunctionDeclaration(node) && node.name) {
            this.disallowed_values.add(node.name.text);
        }

        if (this.ts.isClassDeclaration(node) && node.name) {
            if (this.hoistAllPublicTypes) {
                this.disallowed_types.add(node.name.text);
            }
            this.disallowed_values.add(node.name.text);
        }

        if (this.ts.isEnumDeclaration(node)) {
            if (this.hoistAllPublicTypes) {
                this.disallowed_types.add(node.name.text);
            }
            this.disallowed_values.add(node.name.text);
        }

        // namespace declaration should not be in the instance script.
        // Only adding the top-level name to the disallowed list,
        // so that at least there won't a confusing error message of "can't find namespace Foo"
        if (this.ts.isModuleDeclaration(node) && this.ts.isIdentifier(node.name)) {
            this.disallowed_types.add(node.name.text);
            this.disallowed_values.add(node.name.text);
        }
    }

    analyze$propsRune(
        node: ts.VariableDeclaration & {
            initializer: ts.CallExpression & { expression: ts.Identifier };
        }
    ) {
        if (node.type) {
            const props_type = node.type;
            if (this.ts.isTypeReferenceNode(props_type)) {
                const name = this.getEntityNameRoot(props_type.typeName);
                const interface_node = this.interface_map.get(name);
                if (interface_node) {
                    this.props_interface.name = name;
                    this.props_interface.type_deps = interface_node.type_deps;
                    this.props_interface.value_deps = interface_node.value_deps;
                }
                if (this.hoistAllPublicTypes) {
                    this.addPublicTypeNodes([props_type]);
                }
            } else {
                this.props_interface.name = '$$ComponentProps';
                this.props_interface.node = props_type;
                this.collectTypeDependencies(
                    props_type,
                    this.props_interface.type_deps,
                    this.props_interface.value_deps,
                    [],
                    undefined
                );
            }
        }
    }

    addPublicTypeNodes(nodes: ts.Node[], allowedTypeParams: string[] = []) {
        const typeDeps = new Set<string>();
        const valueDeps = new Set<string>();
        for (const node of nodes) {
            this.collectTypeDependencies(node, typeDeps, valueDeps, allowedTypeParams, undefined);
        }
        for (const dep of typeDeps) {
            this.public_type_roots.add(dep);
        }
    }

    markHoisted(name: string) {
        this.hoisted_names.add(name);
    }

    isHoisted(name: string) {
        return this.hoisted_names.has(name);
    }

    canReferenceTypeNodeAtModuleLevel(node: ts.Node, allowedTypeParams: string[] = []): boolean {
        const typeDeps = new Set<string>();
        const valueDeps = new Set<string>();
        this.collectTypeDependencies(node, typeDeps, valueDeps, allowedTypeParams, undefined);
        for (const dep of typeDeps) {
            if (this.disallowed_types.has(dep)) {
                return false;
            }
            if (this.interface_map.has(dep) && !this.hoisted_names.has(dep)) {
                return false;
            }
        }
        for (const dep of valueDeps) {
            if (!this.isAllowedReference(dep)) {
                return false;
            }
        }
        return true;
    }

    addDisallowed(names: string[]) {
        for (const name of names) {
            this.disallowed_values.add(name);
        }
    }

    /**
     * Traverses the AST to collect import statements and top-level interfaces,
     * then determines which interfaces can be hoisted.
     */
    private determineHoistableInterfaces(generics: string[] = []) {
        const hoistable_interfaces: Map<string, ts.Node> = new Map();
        const genericsSet = new Set(generics);
        let progress = true;

        while (progress) {
            progress = false;

            for (const [interface_name, deps] of this.interface_map.entries()) {
                if (hoistable_interfaces.has(interface_name)) {
                    continue;
                }

                let can_hoist = true;

                for (const dep of deps.type_deps) {
                    if (this.disallowed_types.has(dep)) {
                        this.disallowed_types.add(interface_name);
                        can_hoist = false;
                        break;
                    }
                    if (this.interface_map.has(dep) && !hoistable_interfaces.has(dep)) {
                        can_hoist = false;
                    }
                }

                for (const dep of deps.value_deps) {
                    if (!this.isAllowedReference(dep)) {
                        this.disallowed_types.add(interface_name);
                        can_hoist = false;
                        break;
                    }
                }

                if (can_hoist) {
                    hoistable_interfaces.set(interface_name, deps.node);
                    progress = true;
                }
            }
        }

        let hoistedPropsUsesGenerics = false;
        if (this.props_interface.name === '$$ComponentProps') {
            if (this.hoistAllPublicTypes) {
                const can_hoist =
                    [...this.props_interface.type_deps].every(
                        (dep) =>
                            genericsSet.has(dep) ||
                            (!this.disallowed_types.has(dep) &&
                                (!this.interface_map.has(dep) || hoistable_interfaces.has(dep)))
                    ) &&
                    [...this.props_interface.value_deps].every((dep) =>
                        this.isAllowedReference(dep)
                    );

                if (can_hoist) {
                    hoistable_interfaces.set(this.props_interface.name, this.props_interface.node);
                    hoistedPropsUsesGenerics =
                        generics.length > 0 &&
                        [...this.props_interface.type_deps].some((dep) => genericsSet.has(dep));
                }
            } else {
                const can_hoist = [
                    ...this.props_interface.type_deps,
                    ...this.props_interface.value_deps
                ].every((dep) => {
                    return !this.disallowed_types.has(dep) && this.isAllowedReference(dep);
                });

                if (can_hoist) {
                    hoistable_interfaces.set(this.props_interface.name, this.props_interface.node);
                }
            }
        }

        return { hoistable_interfaces, hoistedPropsUsesGenerics };
    }

    /**
     * Computes which interfaces/types will be hoisted, before mutating `str`.
     */
    computeHoistable(
        generics: string[],
        alreadyMovedNames?: Iterable<string>
    ): { hoistable: Map<string, ts.Node> | undefined; hoistedPropsUsesGenerics: boolean } {
        if (alreadyMovedNames) {
            for (const name of alreadyMovedNames) {
                this.hoisted_names.add(name);
            }
        }

        if (!this.hoistAllPublicTypes && !this.props_interface.name) {
            return { hoistable: undefined, hoistedPropsUsesGenerics: false };
        }

        for (const generic of generics) {
            this.disallowed_types.add(generic);
        }

        const { hoistable_interfaces, hoistedPropsUsesGenerics } =
            this.determineHoistableInterfaces(generics);
        const shouldHoist =
            (this.props_interface.name !== '' &&
                hoistable_interfaces.has(this.props_interface.name)) ||
            (this.hoistAllPublicTypes &&
                [...this.public_type_roots].some((root) => hoistable_interfaces.has(root)));

        if (!shouldHoist) {
            return { hoistable: undefined, hoistedPropsUsesGenerics: false };
        }

        for (const name of hoistable_interfaces.keys()) {
            this.hoisted_names.add(name);
        }
        return { hoistable: hoistable_interfaces, hoistedPropsUsesGenerics };
    }

    /**
     * Moves the previously computed hoistable interfaces/types to the top of the script.
     */
    moveComputedHoistable(
        hoistable: Map<string, ts.Node> | undefined,
        str: MagicString,
        astOffset: number,
        scriptStart: number,
        alreadyMovedNodes?: Set<ts.Node>
    ) {
        if (!hoistable) return;

        for (const [name, node] of hoistable) {
            if (alreadyMovedNodes?.has(node)) {
                continue;
            }
            let pos = node.pos + astOffset;

            if (name === '$$ComponentProps') {
                // So that organize imports doesn't mess with the types
                str.prependRight(pos, '\n');
            } else {
                // node.pos includes preceeding whitespace, which could mean we accidentally also move stuff appended to a previous node
                if (str.original[pos] === '\r') {
                    pos++;
                }
                if (/\s/.test(str.original[pos])) {
                    pos++;
                }

                // jsdoc comments would be ignored if they are on the same line as the ;, so we add a newline, too.
                // Also helps with organize imports not messing with the types
                str.prependRight(pos, ';\n');
                str.appendLeft(node.end + astOffset, ';');
            }

            str.move(pos, node.end + astOffset, scriptStart);
        }

        return hoistable;
    }

    private collectTypeParameterDependencies(
        typeParameters: ts.NodeArray<ts.TypeParameterDeclaration>,
        type_dependencies: Set<string>,
        value_dependencies: Set<string>,
        generics: string[],
        root_type_name: string
    ) {
        typeParameters.forEach((tp) => {
            if (tp.constraint) {
                this.collectTypeDependencies(
                    tp.constraint,
                    type_dependencies,
                    value_dependencies,
                    generics,
                    root_type_name
                );
            }
            if (tp.default) {
                this.collectTypeDependencies(
                    tp.default,
                    type_dependencies,
                    value_dependencies,
                    generics,
                    root_type_name
                );
            }
        });
    }

    isAllowedReference(reference: string) {
        return !(
            this.disallowed_values.has(reference) ||
            reference === '$$props' ||
            reference === '$$restProps' ||
            reference === '$$slots' ||
            // could be a $store reference
            (reference[0] === '$' &&
                reference[1] !== '$' &&
                this.disallowed_values.has(reference.slice(1)))
        );
    }

    /**
     * Collects type and value dependencies from a given TypeNode.
     */
    private collectTypeDependencies(
        type_node: ts.Node,
        type_dependencies: Set<string>,
        value_dependencies: Set<string>,
        generics: string[],
        root_type_name: string | undefined
    ) {
        const walk = (node: ts.Node, localGenerics: string[]) => {
            if (this.ts.isTypeReferenceNode(node)) {
                const type_name = this.getEntityNameRoot(node.typeName);
                const self_reference = type_name === root_type_name;
                if (!self_reference && !localGenerics.includes(type_name)) {
                    type_dependencies.add(type_name);
                }
            } else if (this.ts.isTypeQueryNode(node)) {
                // Handle 'typeof' expressions: e.g., foo: typeof bar
                value_dependencies.add(this.getEntityNameRoot(node.exprName));
            } else if (this.hoistAllPublicTypes && this.ts.isComputedPropertyName(node)) {
                const collectExprIdentifiers = (expr: ts.Node) => {
                    if (this.ts.isIdentifier(expr)) {
                        if (
                            !this.ts.isPropertyAccessExpression(expr.parent) ||
                            expr.parent.expression === expr
                        ) {
                            value_dependencies.add(expr.text);
                        }
                    }
                    this.ts.forEachChild(expr, collectExprIdentifiers);
                };
                collectExprIdentifiers(node.expression);
                return;
            } else if (
                this.hoistAllPublicTypes &&
                (node.kind === this.ts.SyntaxKind.FunctionType ||
                    node.kind === this.ts.SyntaxKind.ConstructorType ||
                    node.kind === this.ts.SyntaxKind.MethodSignature ||
                    node.kind === this.ts.SyntaxKind.CallSignature ||
                    node.kind === this.ts.SyntaxKind.ConstructSignature)
            ) {
                const sig = node as unknown as ts.SignatureDeclarationBase;
                if (sig.typeParameters?.length) {
                    const nextGenerics = [
                        ...localGenerics,
                        ...sig.typeParameters.map((p) => p.name.text)
                    ];
                    this.ts.forEachChild(node, (child) => walk(child, nextGenerics));
                    return;
                }
            } else if (this.hoistAllPublicTypes && node.kind === this.ts.SyntaxKind.MappedType) {
                const mapped = node as ts.MappedTypeNode;
                const paramName = mapped.typeParameter.name.text;
                if (mapped.typeParameter.constraint) {
                    walk(mapped.typeParameter.constraint, localGenerics);
                }
                const nextGenerics = [...localGenerics, paramName];
                if (mapped.nameType) {
                    walk(mapped.nameType, nextGenerics);
                }
                if (mapped.type) {
                    walk(mapped.type, nextGenerics);
                }
                return;
            } else if (
                this.hoistAllPublicTypes &&
                node.kind === this.ts.SyntaxKind.ConditionalType
            ) {
                const cond = node as ts.ConditionalTypeNode;
                walk(cond.checkType, localGenerics);
                const inferred: string[] = [];
                const collectInfer = (n: ts.Node) => {
                    if (n.kind === this.ts.SyntaxKind.InferType) {
                        inferred.push((n as ts.InferTypeNode).typeParameter.name.text);
                    }
                    this.ts.forEachChild(n, collectInfer);
                };
                collectInfer(cond.extendsType);
                walk(cond.extendsType, localGenerics);
                walk(
                    cond.trueType,
                    inferred.length ? [...localGenerics, ...inferred] : localGenerics
                );
                walk(cond.falseType, localGenerics);
                return;
            }

            this.ts.forEachChild(node, (child) => walk(child, localGenerics));
        };

        walk(type_node, generics);
    }

    /**
     * Retrieves the top-level variable/namespace of an EntityName (handles nested names).
     * ex: `foo.bar.baz` -> `foo`
     * @param entity_name The EntityName to extract text from.
     * @returns The top-level name as a string.
     */
    private getEntityNameRoot(entity_name: ts.EntityName): string {
        if (this.ts.isIdentifier(entity_name)) {
            return entity_name.text;
        } else {
            return this.getEntityNameRoot(entity_name.left);
        }
    }
}
