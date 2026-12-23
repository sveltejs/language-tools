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
import { getSlotName } from '../utils/svelteAst';
import { parseHtmlx } from '../utils/htmlxparser';
import { handleActionDirective } from './nodes/Action';
import { handleAnimateDirective } from './nodes/Animation';
import { handleAttribute } from './nodes/Attribute';
import { handleAwait } from './nodes/AwaitPendingCatchBlock';
import { handleBinding } from './nodes/Binding';
import { handleClassDirective } from './nodes/Class';
import {
    getLeadingCommentTransformation,
    getTrailingCommentTransformation,
    handleComment,
    handleAttributeDirectives,
    handleLeadingStartComment,
    handleTrailingEndComment,
    recoverExpressionDirective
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
import { DirectiveTarget, StoreAccesses, Stores } from '../svelte2tsx/nodes/Stores';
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
import { analyze, extract_identifiers } from 'periscopic';
import { handleAttachTag } from './nodes/AttachTag';
import {
    getExternalImportRewrite,
    RewriteExternalImportsOptions
} from '../helpers/rewriteExternalImports';
import { hasTsDirective, SpanMapGenerator } from '../utils/spanMap';

function getInlineDirectiveTarget(
    node: BaseNode,
    parent: BaseNode,
    path: BaseNode[],
    prop: string
): DirectiveTarget | undefined {
    const grandparent = path[path.length - 3];
    if (
        parent.type === 'BlockStatement' ||
        (parent.type === 'SwitchCase' && prop === 'consequent')
    ) {
        return { kind: 'statement', start: node.start };
    }
    if (parent.type === 'ObjectExpression') {
        return { kind: 'property', start: node.start };
    }
    // A directive above `.method($store)` is attached to `method`, which isn't
    // an expression position. The first argument is, even if it's a spread.
    if (parent.type === 'MemberExpression' && prop === 'property') {
        // Follow the chain past calls without arguments, e.g. `.slice().includes($store)`.
        for (let i = path.length - 3; i >= 0; i--) {
            const outer = path[i];
            if (outer.type === 'MemberExpression' && outer.object === path[i + 1]) continue;
            if (outer.type !== 'CallExpression' || outer.callee !== path[i + 1]) break;
            const arg = outer.arguments[0];
            if (!arg) continue;
            const { start, end } = arg.type === 'SpreadElement' ? arg.argument : arg;
            return { kind: 'expression', start, end };
        }
    }
    // Only wrap expression positions, never a binding or an assignment target.
    if (
        parent.type === 'ArrayExpression' ||
        (parent.type === 'SwitchCase' && prop === 'test') ||
        prop === 'arguments' ||
        parent.type === 'MustacheTag' ||
        parent.type === 'Spread' ||
        parent.type === 'EventHandler' ||
        parent.type === 'Class' ||
        parent.type === 'Action' ||
        parent.type === 'Transition' ||
        parent.type === 'Animation' ||
        parent.type === 'AttachTag' ||
        (parent.type === 'SequenceExpression' && grandparent.type === 'Binding') ||
        (parent.type === 'VariableDeclarator' && prop === 'init') ||
        (parent.type === 'ArrowFunctionExpression' &&
            prop === 'body' &&
            node.type !== 'BlockStatement') ||
        parent.type === 'ConditionalExpression' ||
        parent.type === 'LogicalExpression' ||
        parent.type === 'BinaryExpression' ||
        (parent.type === 'AssignmentExpression' && prop === 'right') ||
        (parent.type === 'Property' && grandparent.type === 'ObjectExpression' && prop === 'value')
    ) {
        const { start, end } = node.type === 'SpreadElement' ? node.argument : node;
        return { kind: 'expression', start, end };
    }
}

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
    resolvedStores: StoreAccesses;
    usesAccessors: boolean;
    isRunes: boolean;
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
    } = { svelte5Plus: false }
): TemplateProcessResult {
    options.typingsNamespace = options.typingsNamespace || 'svelteHTML';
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

    //track $store variables since we are only supposed to give top level scopes special treatment, and users can declare $blah variables at higher scopes
    //which prevents us just changing all instances of Identity that start with $

    const scopeStack = new ScopeStack();
    const stores = new Stores(scopeStack);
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

    // Each slot has its own scope, even when their children are interleaved.
    function declareSlotLocal(component: BaseNode, slotName: string, name: string) {
        if (!name.startsWith('$')) return;
        for (const child of component.children) {
            if ((getSlotName(child) ?? 'default') === slotName) {
                stores.declareLocal(name, child);
            } else if (slotName === 'default' && element instanceof InlineComponent) {
                element.separateDefaultSlot = true;
            }
        }
    }

    const handleComponentLet = (component: BaseNode) => {
        templateScope = templateScope.child();
        const lets = slotHandler.getSlotConsumerOfComponent(component);

        for (const { letNode, slotName } of lets) {
            const bindings = handleScopeAndResolveLetVarForSlot({
                letNode,
                slotName,
                slotHandler,
                templateScope,
                component
            });
            // A let: alias binds only its own slot, not the component props or sibling slots.
            for (const { name } of bindings) {
                stores.declareLocal(name, letNode);
                declareSlotLocal(component, slotName, name);
            }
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

    function handleAttributeComments(node: BaseNode, parent: BaseNode) {
        handleLeadingStartComment(str, node, ast);
        handleTrailingEndComment(str, node, parent, ast);
        if (options.spanMapGenerator && ast._comments?.length) {
            handleAttributeDirectives(str, node, parent, ast);
        }
    }

    // Leading comments move with the generated property or statement. Anchor the
    // check to the comment, even when the property name is entirely generated.
    function registerAttributeCheck(node: BaseNode, kind: 'property' | 'statement') {
        const comments = node.leadingComments;
        if (
            options.spanMapGenerator &&
            comments?.length &&
            hasTsDirective(str.original, node.start)
        ) {
            stores.directiveTargets.set(str.original.lastIndexOf('\n', node.start), {
                kind,
                start: comments[comments.length - 1].end
            });
        }
    }

    const eventHandler = new EventHandler();
    const path: BaseNode[] = [];
    let pendingTsDirective: BaseNode | undefined;
    const isParameter = (prop: string, parent: BaseNode) =>
        (prop === 'parameters' && parent.type === 'SnippetBlock') ||
        (prop === 'params' &&
            (parent.type === 'FunctionDeclaration' ||
                parent.type === 'ArrowFunctionExpression' ||
                parent.type === 'FunctionExpression'));

    walk(ast as any, {
        enter: (estreeTypedNode, estreeTypedParent, prop: string) => {
            const node = estreeTypedNode as TemplateNode;
            const parent = estreeTypedParent as BaseNode;

            path.push(node);

            // Template text and ordinary comments are erased, so the next generated
            // statement is the first safe place to add a directive's store checks.
            if (pendingTsDirective && node.type !== 'Text' && node.type !== 'Comment') {
                stores.directiveTargets.set(str.original.lastIndexOf('\n', node.start), {
                    kind: 'statement',
                    start: node.start
                });
                pendingTsDirective = undefined;
            }

            // Comments inside template JavaScript stay on their original statements or
            // expressions, unlike comments preceding an attribute or template tag.
            if (
                options.spanMapGenerator &&
                node.leadingComments?.length &&
                hasTsDirective(str.original, node.start)
            ) {
                const target = getInlineDirectiveTarget(node, parent, path, prop);
                const line = str.original.lastIndexOf('\n', node.start);
                if (target && str.original.lastIndexOf('\n', target.start) === line)
                    stores.directiveTargets.set(line, target);
            }

            if (isParameter(prop, parent)) stores.declare(node as import('estree').Pattern);

            try {
                rewriteNodeCommentImports(node as BaseNode);

                switch (node.type) {
                    case 'Identifier':
                        handleIdentifier(node);
                        stores.handleIdentifier(node, path, prop);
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
                            const body = {
                                start: node.context.start,
                                end: node.else?.start ?? node.end
                            };
                            stores.declare(node.context, body);
                            if (node.index) stores.declareLocal(node.index, body);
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
                    case 'FunctionExpression':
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
                        if (options.spanMapGenerator && ast._comments?.length) {
                            recoverExpressionDirective(str, node.expression, ast, false);
                        }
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
                        if (parent.type === 'InlineComponent') {
                            for (const { name } of extract_identifiers(node.expression.left)) {
                                declareSlotLocal(parent, 'default', name);
                            }
                        } else {
                            // The block header and any alternate branch are outside this scope.
                            stores.declare(node.expression.left, {
                                start: parent.children[0].start,
                                end: parent.children[parent.children.length - 1].end
                            });
                        }
                        handleConstTag(str, node as ConstTag);
                        break;
                    case 'DeclarationTag':
                        handleDeclarationTag(str, node as DeclarationTag);
                        break;
                    case 'RenderTag':
                        handleRenderTag(str, node);
                        break;
                    case 'AttachTag':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'property');
                        handleAttachTag(str.original, node, element, options.spanMapGenerator);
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
                                    options.typingsNamespace,
                                    options.spanMapGenerator,
                                    element
                                );
                                element = element.child;
                            } else {
                                element = new Element(
                                    str,
                                    node,
                                    options.typingsNamespace,
                                    options.spanMapGenerator
                                );
                            }
                        }
                        break;
                    case 'Comment':
                        componentDocumentation.handleComment(node);
                        if (handleComment(str, node, options.spanMapGenerator))
                            pendingTsDirective = parent;
                        break;
                    case 'Binding':
                        handleAttributeComments(node, parent);
                        const bindingKind = handleBinding(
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
                        registerAttributeCheck(node, bindingKind);
                        const expression = node.expression;
                        if (
                            options.spanMapGenerator &&
                            expression.leadingComments?.length &&
                            hasTsDirective(str.original, expression.start)
                        ) {
                            // A function binding turns the sequence into two arguments.
                            const value =
                                expression.type === 'SequenceExpression'
                                    ? expression.expressions[0]
                                    : expression;
                            stores.directiveTargets.set(
                                str.original.lastIndexOf('\n', expression.start),
                                bindingKind === 'statement'
                                    ? { kind: 'statement', start: expression.start }
                                    : { kind: 'expression', start: value.start, end: value.end }
                            );
                        }
                        break;
                    case 'Class':
                    case 'StyleDirective':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'statement');
                        element.appendToStartEnd(getLeadingCommentTransformation(node));
                        if (node.type === 'Class') {
                            handleClassDirective(
                                str,
                                node as BaseDirective,
                                element as Element,
                                options.spanMapGenerator
                            );
                        } else {
                            handleStyleDirective(str, node as StyleDirective, element as Element);
                        }
                        element.appendToStartEnd(getTrailingCommentTransformation(node));
                        break;
                    case 'Action':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'statement');
                        stores.handleDirective(node, str);
                        handleActionDirective(node as BaseDirective, element as Element);
                        break;
                    case 'Transition':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'statement');
                        stores.handleDirective(node, str);
                        handleTransitionDirective(
                            str,
                            node as BaseDirective,
                            element as Element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Animation':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'statement');
                        stores.handleDirective(node, str);
                        handleAnimateDirective(
                            str,
                            node as BaseDirective,
                            element as Element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Attribute':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'property');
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
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(node, 'property');
                        handleSpread(node, element);
                        break;
                    case 'EventHandler':
                        handleAttributeComments(node, parent);
                        registerAttributeCheck(
                            node,
                            element instanceof Element ? 'property' : 'statement'
                        );
                        eventHandler.handleEventHandler(node, parent);
                        handleEventHandler(
                            str,
                            node as BaseDirective,
                            element,
                            options.spanMapGenerator
                        );
                        break;
                    case 'Let':
                        handleAttributeComments(node, parent);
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
                        stores.declare(node.id);
                        break;
                    case 'AwaitBlock':
                        templateScope = templateScope.child();
                        if (node.value) {
                            stores.declare(node.value, {
                                start: node.value.start,
                                end: node.then.end
                            });
                            handleScopeAndResolveForSlotInner(
                                node.value,
                                node.expression,
                                node.then
                            );
                        }
                        if (node.error) {
                            stores.declare(node.error, {
                                start: node.error.start,
                                end: node.catch.end
                            });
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

        leave: (estreeTypedNode) => {
            const node = estreeTypedNode as TemplateNode;

            path.pop();

            if (node === pendingTsDirective) pendingTsDirective = undefined;
            const onTemplateScopeLeave = () => {
                templateScope = templateScope.parent;
            };

            try {
                switch (node.type) {
                    case 'BlockStatement':
                    case 'FunctionDeclaration':
                    case 'FunctionExpression':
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
    const resolvedStores = stores.getStoreAccesses(str.original);

    return {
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
    }
) {
    const { htmlxAst, tags } = parseHtmlx(htmlx, parse, { ...options });
    const str = new MagicString(htmlx);

    convertHtmlxToJsx(options.typescript, str, htmlxAst, tags, {
        ...options,
        namespace: options?.preserveAttributeCase ? 'foreign' : undefined
    });

    return {
        map: str.generateMap({ hires: true }),
        code: str.toString()
    };
}
