// Typings for components that use a custom renderer (`experimental.customRenderer`).
// This file is deliberately a module (see `export {}` at the bottom) so that it augments `svelte/elements`
// instead of overriding it. It's loaded alongside the other svelte2tsx shims.
//
// The element typings come from the renderer itself: the type-only `'~nodes'` property of the `Renderer` type
// of `svelte/renderer` carries the record passed to `createRenderer<{ ...; elements: ... }>()`.
// It is read structurally, without importing `svelte/renderer`, so that this file works with every Svelte version.

import type { SvelteCustomRendererElements, SvelteCustomRendererNodes } from 'svelte/elements';

declare module 'svelte/elements' {
    /**
     * Overrides the element typings of a custom renderer, keyed by the renderer module exactly as it's
     * written in `<svelte:options customRenderer="...">` or in the `experimental.customRenderer` compiler option.
     *
     * Renderers usually ship their element typings through `createRenderer<{ ...; elements: ... }>()`,
     * so this is only needed for renderers without typings, or to change the typings of a renderer locally:
     *
     * ```ts
     * declare module 'svelte/elements' {
     *     export interface SvelteCustomRendererElements {
     *         'three-renderer': {
     *             mesh: { position?: [number, number, number] };
     *         };
     *     }
     * }
     *
     * export {};
     * ```
     *
     * Elements declared here take precedence over the elements of the renderer, which take precedence
     * over the built-in DOM typings (including your `SvelteHTMLElements` augmentations).
     */
    export interface SvelteCustomRendererElements {}

    /**
     * Overrides the node typings of the elements of a custom renderer, keyed like `SvelteCustomRendererElements`.
     * They are used for `bind:this`, attachments and actions.
     *
     * ```ts
     * declare module 'svelte/elements' {
     *     export interface SvelteCustomRendererNodes {
     *         'three-renderer': {
     *             mesh: Mesh;
     *         };
     *     }
     * }
     *
     * export {};
     * ```
     */
    export interface SvelteCustomRendererNodes {}
}

/**
 * The node types of the renderer (the default export of the renderer module), as carried by the
 * type-only `'~nodes'` property of `Renderer` from `svelte/renderer`, or `unknown`.
 * Mirrors `RendererElementsOf` of `svelte/renderer` structurally, which can't be imported here.
 * @internal do not use
 */
type __sveltets_2_RendererNodesOf<Module> = 0 extends 1 & Module
    ? unknown // the module could not be resolved
    : Module extends { default: infer Renderer }
      ? Renderer extends { readonly '~nodes'?: infer Nodes }
          ? 0 extends 1 & Nodes
              ? unknown // `Renderer<any>`
              : Nodes
          : unknown
      : unknown;

/**
 * The `elements` of the renderer's node types, or `{}`
 * (`createRenderer` sets `elements: undefined` for renderers without element typings)
 * @internal do not use
 */
type __sveltets_2_RendererElementMap<Nodes> = Nodes extends { elements: infer Elements extends object }
    ? Elements
    : {};

/**
 * The type of the elements that aren't declared with a specific node:
 * the `element` of the renderer's node types, else the return type of `createElement`
 * @internal do not use
 */
type __sveltets_2_RendererDefaultNode<Module> = 0 extends 1 & Module
    ? any
    : __sveltets_2_RendererNodesOf<Module> extends { element: infer Node }
      ? Node
      : Module extends { default: { createElement(...args: any[]): infer Node } }
        ? Node
        : any;

/**
 * @internal do not use
 */
type __sveltets_2_RendererEntryAttributes<Entry> = Entry extends { attributes: infer Attributes }
    ? Attributes
    : Entry extends { attributes?: infer Attributes }
      ? 'attributes' extends keyof Entry
          ? Exclude<Attributes, undefined>
          : {}
      : {};

/**
 * @internal do not use
 */
type __sveltets_2_RendererEntryNode<Entry, DefaultNode> = Entry extends { node: infer Node }
    ? Node
    : Entry extends { node?: infer Node }
      ? 'node' extends keyof Entry
          ? Exclude<Node, undefined>
          : DefaultNode
      : DefaultNode;

/**
 * @internal do not use
 */
type __sveltets_2_CustomRendererElementNode<
    OverrideNodes,
    Elements,
    Key extends string,
    DefaultNode
> = Key extends keyof OverrideNodes
    ? OverrideNodes[Key]
    : Key extends keyof Elements
      ? __sveltets_2_RendererEntryNode<Elements[Key], DefaultNode>
      : DefaultNode;

/**
 * Removes the symbol keys (i.e. the DOM attachment typings) from the attributes
 * @internal do not use
 */
type WithoutDomAttachments<T> = { [K in keyof T as K extends symbol ? never : K]: T[K] };

/**
 * `{@attach ...}` is transformed to `[Symbol("@attach")]: ...`. Attachments are allowed on every element,
 * whether or not its attributes include `RendererAttributes` of `svelte/renderer`.
 * Not `Attachment` of `svelte/attachments`, which only accepts `EventTarget`s in older Svelte versions.
 * @internal do not use
 */
type RendererAttachments<Node> = {
    [key: symbol]: ((node: Node) => void | (() => void)) | false | undefined | null;
};

/**
 * Adds the attachments to attributes that don't type them already (e.g. through `RendererAttributes`
 * of `svelte/renderer`): two symbol index signatures would break the contextual typing of `{@attach (node) => ...}`
 * @internal do not use
 */
type __sveltets_2_WithRendererAttachments<Attributes, Node> = symbol extends keyof Attributes
    ? Attributes
    : Attributes & RendererAttachments<Node>;

/**
 * Elements declared in `SvelteCustomRendererElements`, else the elements of the renderer, else the DOM typings
 * @internal do not use
 */
type __sveltets_2_CustomRendererAttributes<
    Overrides,
    Elements,
    Key extends string
> = Key extends keyof Overrides
    ? Overrides[Key]
    : Key extends keyof Elements
      ? __sveltets_2_RendererEntryAttributes<Elements[Key]>
      : string extends Key
        ? { [name: string]: any }
        : Key extends keyof svelteHTML.IntrinsicElements
          ? // The DOM attachment typings would expect DOM nodes
            WithoutDomAttachments<svelteHTML.IntrinsicElements[Key]>
          : { [name: string]: any };

/**
 * Implements the same functions as the `svelteHTML` namespace, see `typingsNamespace` in svelte2tsx
 * @internal do not use
 */
interface __sveltets_2_CustomRendererTypings<Overrides, OverrideNodes, Elements, DefaultNode> {
    createElement<Key extends string>(
        // "undefined | null" because of <svelte:element>
        element: Key | undefined | null,
        attrs: __sveltets_2_WithRendererAttachments<__sveltets_2_CustomRendererAttributes<Overrides, Elements, Key>, __sveltets_2_CustomRendererElementNode<OverrideNodes, Elements, Key, DefaultNode>>
    ): __sveltets_2_CustomRendererElementNode<OverrideNodes, Elements, Key, DefaultNode>;
    createElement<Key extends string, T>(
        // "undefined | null" because of <svelte:element>
        element: Key | undefined | null,
        attrsEnhancers: T,
        attrs: __sveltets_2_WithRendererAttachments<__sveltets_2_CustomRendererAttributes<Overrides, Elements, Key>, __sveltets_2_CustomRendererElementNode<OverrideNodes, Elements, Key, DefaultNode>> &
            T
    ): __sveltets_2_CustomRendererElementNode<OverrideNodes, Elements, Key, DefaultNode>;
    mapElementTag<Key extends string>(
        tag: Key
    ): __sveltets_2_CustomRendererElementNode<OverrideNodes, Elements, Key, DefaultNode>;
}

declare global {
    /**
     * @internal do not use
     */
    function __sveltets_2_customRenderer<Renderer extends string, Module>(
        renderer: Renderer,
        module: () => Promise<Module>
    ): __sveltets_2_CustomRendererTypings<
        Renderer extends keyof SvelteCustomRendererElements
            ? SvelteCustomRendererElements[Renderer]
            : {},
        Renderer extends keyof SvelteCustomRendererNodes ? SvelteCustomRendererNodes[Renderer] : {},
        __sveltets_2_RendererElementMap<__sveltets_2_RendererNodesOf<Module>>,
        __sveltets_2_RendererDefaultNode<Module>
    >;
}

export {};
