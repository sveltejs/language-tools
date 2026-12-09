import type ts from 'typescript';
import type { TsFacade } from '../../facade';
import { walk } from 'estree-walker';
import MagicString from 'magic-string';
import { BaseNode } from '../../interfaces';
import { isImplicitlyClosedBlock, transform, TransformationArray } from '../utils/node-utils';
import { InlineComponent } from './InlineComponent';
import { IGNORE_POSITION_COMMENT, surroundWithIgnoreComments } from '../../utils/ignore';
import { Element } from './Element';
import { SpanMapGenerator } from '../../utils/spanMap';

/**
 * Transform #snippet into a function
 *
 * ```html
 * {#snippet foo(bar)}
 * ..
 * {/snippet}
 * ```
 * --> if standalone:
 * ```ts
 * const foo = (bar) => { async () => {
 * ..
 * };return return __sveltets_2_any(0)};
 * ```
 * --> if slot prop:
 * ```ts
 * foo: (bar) => {
 * ..
 * }
 * ```
 */
export function handleSnippet(
    str: MagicString,
    snippetBlock: BaseNode,
    spanMapGenerator: SpanMapGenerator | undefined,
    component?: InlineComponent | Element,
    emitJsDoc = false,
    isTsFile = false
): void {
    const isImplicitProp = component !== undefined;
    const endSnippet = str.original.lastIndexOf('{', snippetBlock.end - 1);
    const usTSSyntax = isTsFile || !emitJsDoc;

    const afterSnippet = isImplicitProp
        ? `};return __sveltets_2_any(0)}`
        : `};return __sveltets_2_any(0)};`;

    if (isImplicitlyClosedBlock(endSnippet, snippetBlock)) {
        str.prependLeft(snippetBlock.end, afterSnippet);
    } else {
        str.overwrite(endSnippet, snippetBlock.end, afterSnippet, {
            contentOnly: true
        });
    }

    const lastParameter = snippetBlock.parameters?.at(-1);

    const startEnd =
        str.original.indexOf(
            '}',
            lastParameter?.typeAnnotation?.end ?? lastParameter?.end ?? snippetBlock.expression.end
        ) + 1;

    let parameters: [number, number] | undefined;

    if (snippetBlock.parameters?.length) {
        const firstParameter = snippetBlock.parameters[0];
        const start = firstParameter?.leadingComments?.[0]?.start ?? firstParameter.start;
        const end = lastParameter.typeAnnotation?.end ?? lastParameter.end;
        parameters = [start, end];
    }

    // inner async function for potential #await blocks
    const afterParameters = ` => { async ()${IGNORE_POSITION_COMMENT} => {`;

    if (isImplicitProp) {
        /** Can happen in loose parsing mode, e.g. code is currently `{#snippet }` */
        const emptyId = snippetBlock.expression.start === snippetBlock.expression.end;

        if (emptyId) {
            // Give intellisense a way to map into the right position for implicit prop completion
            str.overwrite(snippetBlock.start, snippetBlock.expression.start - 1, '', {
                contentOnly: true
            });
            str.overwrite(snippetBlock.expression.start - 1, snippetBlock.expression.start, ' ', {
                contentOnly: true
            });
        } else {
            str.overwrite(snippetBlock.start, snippetBlock.expression.start, '', {
                contentOnly: true
            });
        }

        const transforms: TransformationArray = ['('];

        if (parameters) {
            transforms.push(parameters);
            const [start, end] = parameters;
            str.overwrite(snippetBlock.expression.end, start, '', {
                contentOnly: true
            });
            str.overwrite(end, startEnd, '', { contentOnly: true });
        } else {
            str.overwrite(snippetBlock.expression.end, startEnd, '', { contentOnly: true });
        }

        transforms.push(')' + afterParameters);
        transforms.push([startEnd, snippetBlock.end]);

        if (component instanceof InlineComponent) {
            component.addImplicitSnippetProp(
                [snippetBlock.expression.start - (emptyId ? 1 : 0), snippetBlock.expression.end],
                transforms
            );
        } else {
            component.addAttribute(
                [[snippetBlock.expression.start - (emptyId ? 1 : 0), snippetBlock.expression.end]],
                transforms
            );
        }
    } else {
        const transforms: TransformationArray = [
            'const ',
            [snippetBlock.expression.start, snippetBlock.expression.end],
            IGNORE_POSITION_COMMENT,
            ` = ${usTSSyntax ? '' : "/** @returns {ReturnType<import('svelte').Snippet>} */ "}${
                usTSSyntax && snippetBlock.typeParams ? `<${snippetBlock.typeParams}>` : ''
            }(`
        ];

        if (parameters) {
            transforms.push(parameters);
        }

        transforms.push(
            ')',
            usTSSyntax
                ? surroundWithIgnoreComments(`: ReturnType<import('svelte').Snippet>`) // shows up nicely preserved on hover, other alternatives don't
                : '',
            afterParameters
        );

        transform(str, snippetBlock.start, startEnd, transforms, spanMapGenerator);
    }
}

export function handleImplicitChildren(componentNode: BaseNode, component: InlineComponent): void {
    if (componentNode.children?.length === 0) {
        return;
    }

    let hasSlot = false;

    for (const child of componentNode.children) {
        if (
            child.type === 'SvelteSelf' ||
            child.type === 'InlineComponent' ||
            child.type === 'Element' ||
            child.type === 'SlotTemplate'
        ) {
            if (
                child.attributes.some(
                    (a) =>
                        a.type === 'Attribute' &&
                        a.name === 'slot' &&
                        a.value[0]?.data !== 'default'
                )
            ) {
                continue;
            }
        }
        if (
            child.type === 'Comment' ||
            child.type === 'Slot' ||
            (child.type === 'Text' && child.data.trim() === '')
        ) {
            continue;
        }
        if (child.type !== 'SnippetBlock') {
            hasSlot = true;
            break;
        }
    }

    if (!hasSlot) {
        return;
    }

    // it's enough to fake a children prop, we don't need to actually move the content inside (which would also reset control flow)
    component.addProp(['children'], ['() => { return __sveltets_2_any(0); }']);
}

export function hoistSnippetBlock(str: MagicString, blockOrEl: BaseNode) {
    if (blockOrEl.type === 'InlineComponent' || blockOrEl.type === 'SvelteBoundary') {
        // implicit props, handled in InlineComponent
        return;
    }

    let targetPosition: number | undefined;

    for (const node of blockOrEl.children ?? []) {
        if (node.type !== 'SnippetBlock') {
            if (targetPosition === undefined && (node.type !== 'Text' || node.data.trim() !== '')) {
                targetPosition = node.type === 'Text' ? node.end : node.start;
            }
            continue;
        }

        // already first
        if (targetPosition === undefined) {
            continue;
        }

        if (node.start === targetPosition) {
            continue;
        }

        str.move(node.start, node.end, targetPosition);
    }
}

/**
 * Periscopic's `analyze()` does not treat `<Foo />` template tags as references to `Foo`.
 * Collect those component names so snippet hoisting does not move snippets that use
 * instance-scope components into the module script.
 */
export function collectSnippetComponentGlobals(body: BaseNode[] | undefined): string[] {
    const names = new Set<string>();

    for (const root of body ?? []) {
        walk(root as any, {
            enter(node: BaseNode) {
                if (node.type === 'InlineComponent') {
                    if (node.name === 'svelte:component') {
                        if (node.expression?.type === 'Identifier') {
                            names.add(node.expression.name);
                        }
                    } else if (
                        node.name !== 'svelte:self' &&
                        !node.name.startsWith('svelte:') &&
                        /^([A-Z]|([a-zA-Z]+\.))/.test(node.name)
                    ) {
                        names.add(node.name);
                    }
                }
            }
        });
    }

    return [...names];
}

export type RootSnippet = [
    start: number,
    end: number,
    globals: Map<string, unknown>,
    name: string,
    typeReferences: Set<string>
];

export function collectSnippetTypeReferences(
    ts: TsFacade,
    snippet: BaseNode,
    source: string
): Set<string> {
    const references = new Set<string>();
    const localTypes = new Set<string>();
    const visit = (node: ts.Node) => {
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
            references.add(node.typeName.text);
        }
        ts.forEachChild(node, visit);
    };

    if (snippet.typeParams) {
        const declaration = ts.createSourceFile(
            'snippet.ts',
            `type Snippet<${snippet.typeParams}> = never;`,
            ts.ScriptTarget.Latest,
            true
        ).statements[0];
        if (declaration && ts.isTypeAliasDeclaration(declaration)) {
            for (const parameter of declaration.typeParameters ?? []) {
                localTypes.add(parameter.name.text);
            }

            for (const parameter of declaration.typeParameters ?? []) {
                visit(parameter);
            }
        }
    }

    // Periscopic skips some Svelte-specific template nodes, such as {@const}.
    walk(snippet as any, {
        enter(node: BaseNode) {
            if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier') {
                references.add(node.typeName.name);
            } else if (node.type === 'ConstTag') {
                // The legacy Svelte AST omits annotations on {@const} bindings.
                const expression = node.expression;
                if (
                    expression?.left &&
                    expression.right &&
                    source.slice(expression.left.end, expression.right.start).includes(':')
                ) {
                    visit(
                        ts.createSourceFile(
                            'snippet.ts',
                            `const ${source.slice(expression.start, expression.end)};`,
                            ts.ScriptTarget.Latest,
                            true
                        )
                    );
                }
            }
        }
    });

    for (const name of localTypes) references.delete(name);
    return references;
}
