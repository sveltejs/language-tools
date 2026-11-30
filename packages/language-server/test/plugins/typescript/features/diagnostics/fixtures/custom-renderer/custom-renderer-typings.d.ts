// Overrides the typings of the renderer, for the components that use it as `../three-renderer` only
declare module 'svelte/elements' {
    export interface SvelteCustomRendererElements {
        '../three-renderer': {
            text: { content?: string; bold?: boolean };
        };
    }
}

export {};
