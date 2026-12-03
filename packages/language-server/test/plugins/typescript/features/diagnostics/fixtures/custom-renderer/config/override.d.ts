// The string-keyed interfaces take precedence over the typings of the renderer, to override a third-party renderer
declare module 'svelte/elements' {
    export interface SvelteCustomRendererElements {
        '../three-renderer': {
            text: { content?: string; bold?: boolean };
        };
    }
}

export {};
