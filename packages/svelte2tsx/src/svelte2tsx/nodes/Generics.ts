import MagicString from 'magic-string';
import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { Node } from 'estree-walker';
import { surroundWithIgnoreComments } from '../../utils/ignore';
import { mapCopy, SpanMapGenerator } from '../../utils/spanMap';
import { throwError } from '../utils/error';

export class Generics {
    /**
     * The whole `T extends boolean`. In declaration mode, they're copies of the original text mapped
     * there (so don't parse them).
     */
    private definitions: string[] = [];
    /**
     * Like `definitions`, without the `const` modifier (`const T extends string` → `T extends string`),
     * which is only allowed on type parameters of functions, methods and classes (TS1277)
     */
    private typeAliasDefinitions: string[] = [];
    private typeReferences: string[] = [];
    /** The `T` in `T extends boolean` */
    private references: string[] = [];
    genericsAttr: Node | undefined;

    constructor(
        private ts: TsFacade,
        private str: MagicString,
        private astOffset: number,
        script: Node,
        private spanMapGenerator?: SpanMapGenerator
    ) {
        this.genericsAttr = script.attributes.find((attr) => attr.name === 'generics');
        const generics = this.genericsAttr?.value[0]?.raw as string | undefined;
        if (generics) {
            const typeParameters = this.getGenericTypeParameters(generics);
            // Offsets in the parsed `<${generics}>` are one more than in the attribute value
            const valueStart = this.getAttributeValueStart(generics);
            const copy = (text: string, offset: number) =>
                valueStart === undefined
                    ? text
                    : mapCopy(this.spanMapGenerator, text, valueStart + offset - 1);

            this.definitions =
                typeParameters?.map((param) => copy(param.getText(), param.getStart())) ?? [];
            this.typeAliasDefinitions =
                typeParameters?.map((param) =>
                    copy(
                        param.getText().slice(param.name.getStart() - param.getStart()),
                        param.name.getStart()
                    )
                ) ?? [];
            this.references = typeParameters?.map((param) => param.name.getText()) ?? [];
        } else {
            this.genericsAttr = undefined;
        }
    }

    /** Original start of the generics attribute's value `raw`, without the quote */
    private getAttributeValueStart(raw: string): number | undefined {
        let start: number = this.genericsAttr.value[0].start;
        const original = this.str.original;
        if (original.charAt(start) === '"' || original.charAt(start) === "'") {
            start++;
        }
        return original.startsWith(raw, start) ? start : undefined;
    }

    private getGenericTypeParameters(rawGenericsAttr: string) {
        const sourceFile = this.ts.createSourceFile(
            'index.ts',
            `<${rawGenericsAttr}>() => {}`,
            this.ts.ScriptTarget.Latest,
            true
        );
        const firstStatement = sourceFile.statements[0];

        if (!firstStatement || !this.ts.isExpressionStatement(firstStatement)) {
            return;
        }

        const arrowFunction = firstStatement.expression;
        if (!this.ts.isArrowFunction(arrowFunction)) {
            return;
        }

        return arrowFunction.typeParameters;
    }

    addIfIsGeneric(node: ts.Node) {
        if (this.ts.isTypeAliasDeclaration(node) && this.is$$GenericType(node.type)) {
            if (this.genericsAttr) {
                throw new Error(
                    'Invalid $$Generic declaration: $$Generic definitions are not allowed when the generics attribute is present on the script tag'
                );
            }
            if (node.type.typeArguments?.length > 1) {
                throw new Error('Invalid $$Generic declaration: Only one type argument allowed');
            }
            // the name and the constraint are copies, ` extends ` is not
            const name = mapCopy(
                this.spanMapGenerator,
                node.name.text,
                this.astOffset + node.name.getStart()
            );
            if (node.type.typeArguments?.length === 1) {
                const typeArgument = node.type.typeArguments[0];
                const typeReference = typeArgument.getText();
                const definition = `${name} extends ${mapCopy(this.spanMapGenerator, typeReference, this.astOffset + typeArgument.getStart())}`;
                this.typeReferences.push(typeReference);
                this.definitions.push(definition);
                this.typeAliasDefinitions.push(definition);
            } else {
                this.definitions.push(name);
                this.typeAliasDefinitions.push(name);
            }
            this.references.push(node.name.text);
            this.str.remove(this.astOffset + node.getStart(), this.astOffset + node.getEnd());
        }
    }

    throwIfIsGeneric(node: ts.Node) {
        if (this.ts.isTypeAliasDeclaration(node) && this.is$$GenericType(node.type)) {
            throwError(
                this.astOffset + node.getStart(),
                this.astOffset + node.getEnd(),
                '$$Generic declarations are only allowed in the instance script',
                this.str.original
            );
        }
    }

    private is$$GenericType(node: ts.TypeNode): node is ts.TypeReferenceNode {
        return (
            this.ts.isTypeReferenceNode(node) &&
            this.ts.isIdentifier(node.typeName) &&
            node.typeName.text === '$$Generic'
        );
    }

    getTypeReferences() {
        return this.typeReferences;
    }

    getReferences() {
        return this.references;
    }

    toDefinitionString(addIgnore = false) {
        const surround = addIgnore ? surroundWithIgnoreComments : (str: string) => str;
        return this.definitions.length ? surround(`<${this.definitions.join(',')}>`) : '';
    }

    /** For type aliases: type parameters can't be `const` there */
    toTypeAliasDefinitionString() {
        return this.typeAliasDefinitions.length ? `<${this.typeAliasDefinitions.join(',')}>` : '';
    }

    toReferencesString() {
        return this.references.length ? `<${this.references.join(',')}>` : '';
    }

    toReferencesAnyString() {
        return this.references.length ? `<${this.references.map(() => 'any').join(',')}>` : '';
    }

    has() {
        return this.definitions.length > 0;
    }
}
