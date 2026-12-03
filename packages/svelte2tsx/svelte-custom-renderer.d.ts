// Typings for components that use a custom renderer (`experimental.customRenderer`).
// This file is deliberately a module (see `export {}` at the bottom) so that it augments `svelte/elements`
// instead of overriding it. It's loaded alongside the other svelte2tsx shims.
//
// The tag typings come from the renderer itself: the type-only `'~nodes'` property of the `Renderer` type
// of `svelte/renderer` carries the record passed to `createRenderer<{ ...; tags: ... }>()`.
// It is read structurally, without importing `svelte/renderer`, so that this file works with every Svelte version.

import type { SvelteCustomRendererElements, SvelteCustomRendererNodes } from 'svelte/elements';

declare module 'svelte/elements' {
    /**
     * Tag typings of a custom renderer, keyed by the renderer module exactly as it's written in
     * `<svelte:options customRenderer="...">` or in the `experimental.customRenderer` compiler option.
     *
     * Renderers usually ship their tag typings through `createRenderer<{ ...; tags: ... }>()`,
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
     * Tags declared here take precedence over the tags of the renderer, which take precedence
     * over the built-in DOM typings (including your `SvelteHTMLElements` augmentations).
     * Attachments are always accepted, whatever the source of the typings.
     */
    export interface SvelteCustomRendererElements {}

    /**
     * Node typings of the tags of a custom renderer, keyed like `SvelteCustomRendererElements`.
     * They are used for `bind:this`, attachments and actions, and take precedence over the nodes of the renderer.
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
 * The tag typings of the renderer (the default export of the renderer module), as carried by the
 * type-only `'~nodes'` property of `Renderer` from `svelte/renderer`, or `undefined` if it has none.
 * The same reading as `RendererTagsOf` of `svelte/renderer`, which can't be imported here.
 * @internal do not use
 */
type __sveltets_2_RendererTags<Module> = Module extends { default: infer R }
    ? R extends { readonly '~nodes'?: infer N }
        ? N extends { tags?: infer T }
            ? unknown extends T
                ? undefined // no `tags` key (or `any`)
                : [Exclude<T, undefined>] extends [never]
                  ? undefined // `tags?: undefined`
                  : Exclude<T, undefined>
            : undefined
        : undefined
    : undefined;

/**
 * The tag typings of the renderer, or `{}` if it has none
 * @internal do not use
 */
type __sveltets_2_RendererTagMap<Module> =
    __sveltets_2_RendererTags<Module> extends infer Tags extends object ? Tags : {};

/**
 * The node of the tags that don't declare one: the renderer's element type,
 * i.e. the return type of `createElement` (`N['element']` for a `Renderer<N>`)
 * @internal do not use
 */
type __sveltets_2_RendererDefaultNode<Module> = 0 extends 1 & Module
    ? any // the module could not be resolved
    : Module extends { default: { createElement(...args: any[]): infer Node } }
      ? Node
      : any;

/**
 * The `attributes` of a tag entry, or `{}` if it doesn't declare any
 * @internal do not use
 */
type __sveltets_2_RendererTagAttributes<Entry> = Entry extends { attributes: infer Attributes }
    ? Attributes
    : Entry extends { attributes?: infer Attributes }
      ? 'attributes' extends keyof Entry
          ? Exclude<Attributes, undefined>
          : {}
      : {};

/**
 * The `node` of a tag entry, or the renderer's element type if it doesn't declare one
 * @internal do not use
 */
type __sveltets_2_RendererTagNode<Entry, DefaultNode> = Entry extends { node: infer Node }
    ? Node
    : Entry extends { node?: infer Node }
      ? 'node' extends keyof Entry
          ? Exclude<Node, undefined>
          : DefaultNode
      : DefaultNode;

/**
 * The node of a tag: `SvelteCustomRendererNodes`, else the tag's `node`, else the renderer's element type
 * @internal do not use
 */
type __sveltets_2_CustomRendererTagNode<
    OverrideNodes,
    Tags,
    Key extends string,
    DefaultNode
> = Key extends keyof OverrideNodes
    ? OverrideNodes[Key]
    : Key extends keyof Tags
      ? __sveltets_2_RendererTagNode<Tags[Key], DefaultNode>
      : DefaultNode;

/**
 * Removes the symbol keys (i.e. the DOM attachment typings) from the attributes
 * @internal do not use
 */
type WithoutDomAttachments<T> = { [K in keyof T as K extends symbol ? never : K]: T[K] };

/**
 * `{@attach ...}` is transformed to `[Symbol("@attach")]: ...`. Attachments are accepted on every tag,
 * so this is added to the attributes of every tag, whatever the source of its typings.
 * Not `Attachment` of `svelte/attachments`, which only accepts `EventTarget`s in older Svelte versions.
 * @internal do not use
 */
type RendererAttachments<Node> = {
    [key: symbol]: ((node: Node) => void | (() => void)) | false | undefined | null;
};

/**
 * The attributes of a tag, without attachments: `SvelteCustomRendererElements`, else the tags of the renderer,
 * else the DOM typings
 * @internal do not use
 */
type __sveltets_2_CustomRendererAttributes<
    Overrides,
    Tags,
    Key extends string
> = Key extends keyof Overrides
    ? Overrides[Key]
    : Key extends keyof Tags
      ? __sveltets_2_RendererTagAttributes<Tags[Key]>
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
interface __sveltets_2_CustomRendererTypings<Overrides, OverrideNodes, Tags, DefaultNode> {
    createElement<Key extends string>(
        // "undefined | null" because of <svelte:element>
        element: Key | undefined | null,
        attrs: __sveltets_2_CustomRendererAttributes<Overrides, Tags, Key> &
            RendererAttachments<
                __sveltets_2_CustomRendererTagNode<OverrideNodes, Tags, Key, DefaultNode>
            >
    ): __sveltets_2_CustomRendererTagNode<OverrideNodes, Tags, Key, DefaultNode>;
    createElement<Key extends string, T>(
        // "undefined | null" because of <svelte:element>
        element: Key | undefined | null,
        attrsEnhancers: T,
        attrs: __sveltets_2_CustomRendererAttributes<Overrides, Tags, Key> &
            RendererAttachments<
                __sveltets_2_CustomRendererTagNode<OverrideNodes, Tags, Key, DefaultNode>
            > &
            T
    ): __sveltets_2_CustomRendererTagNode<OverrideNodes, Tags, Key, DefaultNode>;
    mapElementTag<Key extends string>(
        tag: Key
    ): __sveltets_2_CustomRendererTagNode<OverrideNodes, Tags, Key, DefaultNode>;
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
        __sveltets_2_RendererTagMap<Module>,
        __sveltets_2_RendererDefaultNode<Module>
    >;
}

export {};
