// Users add tags to a renderer by merging into its exported interface
import type { Group } from './three-renderer';

declare module './three-renderer' {
    interface ThreeTags {
        group: { attributes: { visible?: boolean }; node: Group };
    }
}

export {};
