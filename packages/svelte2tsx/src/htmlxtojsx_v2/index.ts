import MagicString from 'magic-string';
import { walk } from 'estree-walker';
// @ts-ignore
import { TemplateNode, Text } from 'svelte/types/compiler/interfaces';
import {
    Attribute,
    BaseNode,
    BaseDirective,
    StyleDirective,
    ConstTag,
    DeclarationTag
} from '../interfaces';
import { parseHtmlx } from '../utils/htmlxparser';
import { handleActionDirective } from './nodes/Action';
import { handleAnimateDirective } from './nodes/Animation';
import { handleAttribute } from './nodes/Attribute';
import { handleAwait } from './nodes/AwaitPendingCatchBlock';
import { handleBinding } from './nodes/Binding';
import { handleClassDirective } from './nodes/Class';
import {
    handleComment,
    handleLeadingStartComment,
    handleTrailingEndComment
} from './nodes/Comment';
import { handleConstTag } from './nodes/ConstTag';
import { handleDeclarationTag } from './nodes/DeclarationTag';
import { handleDebug } from './nodes/DebugTag';
import { handleEach } from './nodes/EachBlock';
import { Element } from './nodes/Element';
import { handleEventHandler } from './nodes/EventHandler';
import { handleElse, handleIf } from './nodes/IfElseBlock';
import { InlineComponent } from './nodes/InlineComponent';
import { handleKey } from './nodes/Key';
import { handleLet } from './nodes/Let';
import { handleMustacheTag } from './nodes/MustacheTag';
import { handleRawHtml } from './nodes/RawMustacheTag';
import { handleSpread } from './nodes/Spread';
import { handleStyleDirective } from './nodes/StyleDirective';
import { handleText } from './nodes/Text';
import { handleTransitionDirective } from './nodes/Transition';
import {
    collectSnippetComponentGlobals,
    handleImplicitChildren,
    handleSnippet,
    hoistSnippetBlock
} from './nodes/SnippetBlock';
import { handleRenderTag } from './nodes/RenderTag';
import { ComponentDocumentation } from '../svelte2tsx/nodes/ComponentDocumentation';
import { ScopeStack } from '../svelte2tsx/utils/Scope';
import { Stores } from '../svelte2tsx/nodes/Stores';
import { Scripts } from '../svelte2tsx/nodes/Scripts';
import { SlotHandler } from '../svelte2tsx/nodes/slot';
import TemplateScope from '../svelte2tsx/nodes/TemplateScope';
import {
    handleScopeAndResolveForSlot,
    handleScopeAndResolveLetVarForSlot
} from '../svelte2tsx/nodes/handleScopeAndResolveForSlot';
import { EventHandler } from '../svelte2tsx/nodes/event-handler';
import { ComponentEvents } from '../svelte2tsx/nodes/ComponentEvents';
import type { TsFacade } from '../facade';
import { analyze } from 'periscopic';
import { handleAttachTag } from './nodes/AttachTag';
import { surroundWithIgnoreComments } from '../utils/ignore';
import {
    getExternalImportRewrite,
    RewriteExternalImportsOptions
} from '../helpers/rewriteExternalImports';
import { SpanMapGenerator } from '../utils/spanMap';

export interface TemplateProcessResult {
    /**
     * The HTML part of the Svelte AST.
     */
    htmlAst: TemplateNode;
    uses$$props: boolean;
    uses$$restProps: boolean;
    uses$$slots: boolean;
    slots: Map<string, Map<string, string>>;
    scriptTag: BaseNode;
    moduleScriptTag: BaseNode;
    /** Start/end positions of snippets that should be moved to the instance script or possibly even module script */
    rootSnippets: Array<[start: number, end: number, globals: Map<string, any>, string]>;
    /** To be added later as a comment on the default class export */
    componentDocumentation: ComponentDocumentation;
    events: ComponentEvents;
    resolvedStores: string[];
    usesAccessors: boolean;
    isRunes: boolean;
    /**
     * Declaration that needs to be added at the top level of the generated code
     * if the component uses a custom renderer.
     */
    customRendererDeclaration?: string;
}

/**
 * Identifier of the typings object used for the elements of a component that uses a custom renderer
 */
const CUSTOM_RENDERER_TYPINGS = '$$customRenderer';

/**
 * Returns the custom renderer module of the component: `<svelte:options customRenderer="...">`
 * takes precedence over the renderer configured through the compiler options.
 * `null` means the component renders to the DOM.
 */
function getCustomRenderer(ast: TemplateNode, configured: string | null | undefined) {
    const options = (ast.children as BaseNode[] | undefined)?.find(
        (node) => node.type === 'Options'
    );
    const attribute = (options?.attributes as BaseNode[] | undefined)?.find(
        (attr) => attr.type === 'Attribute' && attr.name === 'customRenderer'
    );

    if (!attribute) {
        return configured || null;
    }

    const value = Array.isArray(attribute.value) ? attribute.value[0] : undefined;
    if (value?.type === 'Text') {
        return value.data ?? value.raw ?? null;
    }
    if (
        (value?.type === 'MustacheTag' || value?.type === 'ExpressionTag') &&
        value.expression?.type === 'Literal' &&
        typeof value.expression.value === 'string'
    ) {
        return value.expression.value;
    }

    // `customRenderer={null}` or something we can't statically analyze -> DOM
    return null;
}

/**
 * Walks the HTMLx part of the Svelte component
 * and converts it to JSX
 */
export function convertHtmlxToJsx(
    ts: TsFacade,
    str: MagicString,
    ast: TemplateNode,
    tags: BaseNode[],
    options: {
        emitOnTemplateError?: boolean;
        namespace?: string;
        accessors?: boolean;
        mode?: 'ts' | 'dts';
        typingsNamespace?: string;
        svelte5Plus: boolean;
        emitJsDoc?: boolean;
        isTsFile?: boolean;
        rewriteExternalImports?: RewriteExternalImportsOptions;
        spanMapGenerator?: SpanMapGenerator | undefined;
        customRenderer?: string | null;
    } = { svelte5Plus: false }
): TemplateProcessResult {
    options.typingsNamespace = options.typingsNamespace || 'svelteHTML';
    const customRenderer = getCustomRenderer(ast, options.customRenderer);
    /**
     * Elements of components that use a custom renderer get their typings from the renderer,
     * except for the special `svelte:xxx` elements which are not handled by the renderer.
     */
    const getTypingsNamespace = (node: BaseNode) =>
        customRenderer && (!node.name?.startsWith('svelte:') || node.name === 'svelte:element')
            ? CUSTOM_RENDERER_TYPINGS
            : options.typingsNamespace;
    const preserveAttributeCase = options.namespace === 'foreign';
    const emitJsDoc = options.emitJsDoc ?? false;
    const isTsFile = options.isTsFile ?? false;

    const rootSnippets: Array<[number, number, Map<string, any>, string]> = [];
    let element: Element | InlineComponent | undefined;

    const pendingSnippetHoistCheck = new Set<BaseNode>();
    let elementBeforeSnippet: Array<Element | InlineComponent | undefined> = [];

    let uses$$props = false;
    let uses$$restProps = false;
    let uses$$slots = false;
    let usesAccessors = !!options.accessors;
    let isRunes = false;

    const componentDocumentation = new ComponentDocumentation();

    //track if we are in a declaration scope
    const isDeclaration = { value: false };

    //track $store variables since we are only supposed to give top level scopes special treatment, and users can declare $blah variables at higher scopes
    //which prevents us just changing all instances of Identity that start with $

    const scopeStack = new ScopeStack();
    const stores = new Stores(scopeStack, isDeclaration);
    const scripts = new Scripts(ast);

    const handleSvelteOptions = (node: BaseNode) => {
        for (let i = 0; i < node.attributes.length; i++) {
            const optionName = node.attributes[i].name;
            const optionValue = node.attributes[i].value;

            switch (optionName) {
                case 'accessors':
                    if (Array.isArray(optionValue)) {
                        if (optionValue[0].type === 'MustacheTag') {
                            usesAccessors = optionValue[0].expression.value;
                        }
                    } else {
                        usesAccessors = true;
                    }
                    break;
                case 'runes':
                    if (Array.isArray(optionValue)) {
                        if (optionValue[0].type === 'MustacheTag') {
                            isRunes = optionValue[0].expression.value;
                        }
                    } else {
                        isRunes = true;
                    }
                    break;
            }
        }
    };

    const handleIdentifier = (node: BaseNode) => {
        // Can happen in loose parsing mode, e.g. code is currently `{a.}`
        if (node.name === '$$props') {
            uses$$props = true;
            return;
        }
        if (node.name === '$$restProps') {
            uses$$restProps = true;
            return;
        }

        if (node.name === '$$slots') {
            uses$$slots = true;
            return;
        }
    };

    const handleStyleTag = (node: BaseNode) => {
        str.remove(node.start, node.end);
    };

    const rewriteImportSpecifier = (importSpecifier: string) => {
        if (!options.rewriteExternalImports) {
            return importSpecifier;
        }
        const rewrite = getExternalImportRewrite(importSpecifier, options.rewriteExternalImports);
        return rewrite?.rewritten ?? importSpecifier;
    };

    const rewriteImportsInComment = (comment: BaseNode) => {
        if (!options.rewriteExternalImports) {
            return;
        }
        const original = str.original.slice(comment.start, comment.end);
        const rewritten = original.replace(
            /import\(\s*(['"])([^'"]+)\1\s*\)/g,
            (fullMatch, quote, importSpecifier) => {
                const specifier = rewriteImportSpecifier(importSpecifier);
                return specifier === importSpecifier
                    ? fullMatch
                    : `import(${quote}${specifier}${quote})`;
            }
        );

        if (rewritten !== original) {
            str.overwrite(comment.start, comment.end, rewritten);
        }
    };

    const rewriteNodeCommentImports = (node: BaseNode) => {
        if (!options.rewriteExternalImports) {
            return;
        }

        const nodeWithcomments = node as BaseNode & {
            leadingComments?: BaseNode[];
            trailingComments?: BaseNode[];
            innerComments?: BaseNode[];
        };

        for (const comment of nodeWithcomments.leadingComments ?? []) {
            rewriteImportsInComment(comment);
        }
        for (const comment of nodeWithcomments.trailingComments ?? []) {
            rewriteImportsInComment(comment);
        }
        for (const comment of nodeWithcomments.innerComments ?? []) {
            rewriteImportsInComment(comment);
        }
    };

    const slotHandler = new SlotHandler(str.original);
    let templateScope = new TemplateScope();

    const handleComponentLet = (component: BaseNode) => {
        templateScope = templateScope.child();
        const lets = slotHandler.getSlotConsumerOfComponent(component);

        for (const { letNode, slotName } of lets) {
            handleScopeAndResolveLetVarForSlot({
                letNode,
                slotName,
                slotHandler,
                templateScope,
                component
            });
        }
    };

    const handleScopeAndResolveForSlotInner = (
        identifierDef: BaseNode,
        initExpression: BaseNode,
        owner: BaseNode
    ) => {
        handleScopeAndResolveForSlot({
            identifierDef,
            initExpression,
            slotHandler,
            templateScope,
            owner
        });
    };

    const eventHandler = new EventHandler();
    const path: BaseNode[] = [];

    walk(ast as any, {
        enter: (estreeTypedNode, estreeTypedParent, prop: string) => {
            const node = estreeTypedNode as TemplateNode;
            const parent = estreeTypedParent as BaseNode;

            path.push(node);

            if (
                prop == 'params' &&
                (parent.type == 'FunctionDeclaration' || parent.type == 'ArrowFunctionExpression')
            ) {
                isDeclaration.value = true;
            }
            if (prop == 'id' && parent.type == 'VariableDeclarator') {
                isDeclaration.value = true;
            }

            try {
                rewriteNodeCommentImports(node as BaseNode);

                switch (node.type) {
                    case 'Identifier':
                        handleIdentifier(node);
                        stores.handleIdentifier(node, parent, prop);
                        eventHandler.handleIdentifier(node, parent, prop);
                        break;
                    case 'ImportExpression': {
                        const source = (node as any).source;
                        if (
                            options.rewriteExternalImports &&
                            source?.type === 'Literal' &&
                            typeof source.value === 'string'
                        ) {
                            const rewrite = getExternalImportRewrite(
                                source.value,
                                options.rewriteExternalImports
                            );
                            if (rewrite) {
                                str.overwrite(source.start + 1, source.end - 1, rewrite.rewritten);
                            }
                        }
                        break;
                    }
                    case 'IfBlock':
                        handleIf(str, node);
                        break;
                    case 'EachBlock':
                        templateScope = templateScope.child();

                        if (node.context) {
                            handleScopeAndResolveForSlotInner(node.context, node.expression, node);
                        }
                        handleEach(str, node, options.spanMapGenerator);
                        break;
                    case 'ElseBlock':
                        handleElse(str, node, parent);
                        break;
                    case 'KeyBlock':
                        handleKey(str, node);
                        break;
                    case 'BlockStatement':
                    case 'FunctionDeclaration':
                    case 'ArrowFunctionExpression':
                        scopeStack.push();
                        break;
                    case 'SnippetBlock':
                        scopeStack.push();
                        const parentComponent =
                            (element instanceof InlineComponent &&
                                estreeTypedParent.type === 'InlineComponent') ||
                            (element instanceof Element && element.tagName === 'svelte:boundary')
                                ? element
                                : undefined;

                        elementBeforeSnippet.push(element);
                        element = undefined;

                        handleSnippet(
                            str,
                            node,
                            options.spanMapGenerator,
                            parentComponent,
                            emitJsDoc,
                            isTsFile
                        );
                        if (parent === ast) {
                            // root snippet -> move to instance script or possibly even module script
                            const result = analyze({
                                type: 'FunctionDeclaration',
                                start: -1,
                                end: -1,
                                id: node.expression,
                                params: node.parameters ?? [],
                                body: {
                                    type: 'BlockStatement',
                                    start: -1,
                                    end: -1,
                                    body: node.children as any[] // wrong AST, but periscopic doesn't care
                                }
                            });

                            for (const name of collectSnippetComponentGlobals(node.children)) {
                                if (!result.globals.has(name)) {
                                    result.globals.set(name, { name } as any);
                                }
                            }

                            rootSnippets.push([
                                node.start,
                                node.end,
                                result.globals,
                                node.expression.name
                            ]);
                        } else {
                            pendingSnippetHoistCheck.add(parent);
                        }
                        break;
                    case 'MustacheTag':
                        handleMustacheTag(str, node, parent);
                        break;
                    case 'RawMustacheTag':
                        scripts.checkIfContainsScriptTag(node);
                        handleRawHtml(str, node);
                        break;
                    case 'DebugTag':
                        handleDebug(str, node);
                        break;
                    case 'ConstTag':
                        handleConstTag(str, node as ConstTag);
                        break;
                    case 'DeclarationTag':
                        handleDeclarationTag(str, node as DeclarationTag);
                        break;
                    case 'RenderTag':
                        handleRenderTag(str, node);
                        break;
                    case 'AttachTag':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        handleAttachTag(node, element);
                        break;
                    case 'InlineComponent':
                        if (element) {
                            element.child = new InlineComponent(
                                str,
                                node,
                                options.spanMapGenerator,
                                element
                            );
                            element = element.child;
                        } else {
                            element = new InlineComponent(str, node, options.spanMapGenerator);
                        }
                        if (options.svelte5Plus) {
                            handleImplicitChildren(node, element as InlineComponent);
                        }
                        handleComponentLet(node);
                        break;
                    case 'Element':
                    case 'Options':
                    case 'Window':
                    case 'Head':
                    case 'Title':
                    case 'Document':
                    case 'Body':
                    case 'SvelteBoundary':
                    case 'Slot':
                    case 'SlotTemplate':
                        if (node.type === 'Element') {
                            scripts.checkIfElementIsScriptTag(node, parent);
                        } else if (node.type === 'Options') {
                            handleSvelteOptions(node);
                        } else if (node.type === 'Slot') {
                            slotHandler.handleSlot(node, templateScope);
                        }

                        if (node.name === '!DOCTYPE') {
                            str.remove(node.start, node.end);
                        } else {
                            if (element) {
                                element.child = new Element(
                                    str,
                                    node,
                                    getTypingsNamespace(node),
                                    options.spanMapGenerator,
                                    element
                                );
                                element = element.child;
                            } else {
                                element = new Element(
                                    str,
                                    node,
                                    getTypingsNamespace(node),
                                    options.spanMapGenerator
                                );
                            }
                        }
                        break;
                    case 'Comment':
                        componentDocumentation.handleComment(node);
                        handleComment(str, node, options.spanMapGenerator);
                        break;
                    case 'Binding':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        handleBinding(
                            str,
                            node as BaseDirective,
                            parent,
                            element,
                            options.typingsNamespace === 'svelteHTML',
                            options.svelte5Plus,
                            emitJsDoc,
                            isTsFile,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Class':
                        handleClassDirective(str, node as BaseDirective, element as Element);
                        break;
                    case 'StyleDirective':
                        handleStyleDirective(str, node as StyleDirective, element as Element);
                        break;
                    case 'Action':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        stores.handleDirective(node, str);
                        handleActionDirective(node as BaseDirective, element as Element);
                        break;
                    case 'Transition':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        stores.handleDirective(node, str);
                        handleTransitionDirective(
                            str,
                            node as BaseDirective,
                            element as Element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Animation':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        stores.handleDirective(node, str);
                        handleAnimateDirective(
                            str,
                            node as BaseDirective,
                            element as Element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Attribute':
                        handleLeadingStartComment(str, node, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        handleAttribute(
                            str,
                            node as Attribute,
                            parent,
                            preserveAttributeCase,
                            options.svelte5Plus,
                            element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Spread':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        handleSpread(node, element);
                        break;
                    case 'EventHandler':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        eventHandler.handleEventHandler(node, parent);
                        handleEventHandler(
                            str,
                            node as BaseDirective,
                            element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Let':
                        handleLeadingStartComment(str, node as BaseNode, ast);
                        handleTrailingEndComment(str, node as BaseNode, parent, ast);
                        handleLet(
                            str,
                            node,
                            parent,
                            preserveAttributeCase,
                            options.svelte5Plus,
                            element
                        );
                        break;
                    case 'Text':
                        handleText(str, node as Text, parent);
                        break;
                    case 'Style':
                        handleStyleTag(node);
                        break;
                    case 'VariableDeclarator':
                        isDeclaration.value = true;
                        break;
                    case 'AwaitBlock':
                        templateScope = templateScope.child();
                        if (node.value) {
                            handleScopeAndResolveForSlotInner(
                                node.value,
                                node.expression,
                                node.then
                            );
                        }
                        if (node.error) {
                            handleScopeAndResolveForSlotInner(
                                node.error,
                                node.expression,
                                node.catch
                            );
                        }
                        break;
                    case 'AwaitExpression':
                        isRunes ||= path.every(
                            ({ type }) =>
                                type !== 'ArrowFunctionExpression' &&
                                type !== 'FunctionExpression' &&
                                type !== 'FunctionDeclaration'
                        );
                }
            } catch (e) {
                console.error('Error walking node ', node, e);
                throw e;
            }
        },

        leave: (estreeTypedNode, estreeTypedParent, prop: string) => {
            const node = estreeTypedNode as TemplateNode;
            const parent = estreeTypedParent as BaseNode;

            path.pop();

            if (
                prop == 'params' &&
                (parent.type == 'FunctionDeclaration' || parent.type == 'ArrowFunctionExpression')
            ) {
                isDeclaration.value = false;
            }

            if (prop == 'id' && parent.type == 'VariableDeclarator') {
                isDeclaration.value = false;
            }
            const onTemplateScopeLeave = () => {
                templateScope = templateScope.parent;
            };

            try {
                switch (node.type) {
                    case 'BlockStatement':
                    case 'FunctionDeclaration':
                    case 'ArrowFunctionExpression':
                        scopeStack.pop();
                        break;
                    case 'SnippetBlock':
                        scopeStack.pop();
                        element = elementBeforeSnippet.pop();
                        break;
                    case 'EachBlock':
                        onTemplateScopeLeave();
                        break;
                    case 'AwaitBlock':
                        onTemplateScopeLeave();
                        handleAwait(str, node, options.spanMapGenerator);
                        break;
                    case 'InlineComponent':
                    case 'Element':
                    case 'Options':
                    case 'Window':
                    case 'Head':
                    case 'Title':
                    case 'Body':
                    case 'SvelteBoundary':
                    case 'Document':
                    case 'Slot':
                    case 'SlotTemplate':
                        if (node.type === 'InlineComponent') {
                            onTemplateScopeLeave();
                        }
                        if (node.name !== '!DOCTYPE') {
                            element.performTransformation();
                            element = element.parent;
                        }
                        break;
                }
            } catch (e) {
                console.error('Error leaving node ', node);
                throw e;
            }
        }
    });

    // hoist inner snippets to top of containing element
    for (const node of pendingSnippetHoistCheck) {
        hoistSnippetBlock(str, node);
    }

    // resolve scripts
    const { scriptTag, moduleScriptTag } = scripts.getTopLevelScriptTags();
    if (options.mode !== 'ts') {
        scripts.blankOtherScriptTags(str);
    }

    //resolve stores
    const resolvedStores = stores.getStoreNames();

    // The import is only used to infer the node types of the renderer. It's wrapped in ignore comments
    // so that errors like an unresolvable renderer module (which the compiler reports anyway) are not shown.
    const customRendererDeclaration = customRenderer
        ? surroundWithIgnoreComments(
              `const ${CUSTOM_RENDERER_TYPINGS} = __sveltets_2_customRenderer(${JSON.stringify(
                  customRenderer
              )}, () => import(${JSON.stringify(rewriteImportSpecifier(customRenderer))}));`
          )
        : undefined;

    return {
        customRendererDeclaration,
        htmlAst: ast,
        moduleScriptTag,
        scriptTag,
        rootSnippets,
        slots: slotHandler.getSlotDef(),
        events: new ComponentEvents(
            ts,
            eventHandler,
            tags.some((tag) => tag.attributes?.some((a) => a.name === 'strictEvents')),
            str
        ),
        uses$$props,
        uses$$restProps,
        uses$$slots,
        componentDocumentation,
        resolvedStores,
        usesAccessors,
        isRunes
    };
}

/**
 * @internal For testing only
 */
export function htmlx2jsx(
    htmlx: string,
    parse: typeof import('svelte/compiler').parse,
    options: {
        typescript: TsFacade;
        emitOnTemplateError?: boolean;
        preserveAttributeCase: boolean;
        typingsNamespace: string;
        svelte5Plus: boolean;
        customRenderer?: string | null;
    }
) {
    const { htmlxAst, tags } = parseHtmlx(htmlx, parse, { ...options });
    const str = new MagicString(htmlx);

    const { customRendererDeclaration } = convertHtmlxToJsx(
        options.typescript,
        str,
        htmlxAst,
        tags,
        {
            ...options,
            namespace: options?.preserveAttributeCase ? 'foreign' : undefined
        }
    );

    if (customRendererDeclaration) {
        str.prepend(customRendererDeclaration + '\n');
    }

    return {
        map: str.generateMap({ hires: true }),
        code: str.toString()
    };
}
