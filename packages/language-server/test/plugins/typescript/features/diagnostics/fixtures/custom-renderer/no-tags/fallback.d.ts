// The renderer has no tag typings: they come from the string-keyed interfaces
import type { Widget } from './plain-renderer';

declare module 'svelte/elements' {
    export interface SvelteCustomRendererElements {
        './plain-renderer': {
            widget: { color?: string };
        };
    }

    export interface SvelteCustomRendererNodes {
        './plain-renderer': {
            widget: Widget;
        };
    }
}

export {};
