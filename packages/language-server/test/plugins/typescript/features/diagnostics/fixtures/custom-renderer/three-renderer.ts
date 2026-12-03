export interface ThreeObject {
    type: 'three';
}

export interface Mesh extends ThreeObject {
    geometry: string;
}

export interface Group extends ThreeObject {
    children: ThreeObject[];
}

export interface Light extends ThreeObject {
    intensity: number;
}

export interface ThreeTags {
    mesh: { attributes: { position?: [number, number, number]; onclick?: () => void }; node: Mesh };
    // no `node`: uses the renderer's element type. Also replaces the SVG typings of <text>
    text: { attributes: { content?: string } };
    // no `attributes`: accepts none (attachments are always accepted)
    light: { node: Light };
}

// What `createRenderer<{ ...; tags: ThreeTags }>()` of `svelte/renderer` returns: `tags` is
// required when the renderer has tag typings (`svelte/renderer` doesn't exist in the Svelte version of the tests)
declare const renderer: {
    readonly '~nodes'?: {
        fragment: object;
        element: ThreeObject;
        text: object;
        comment: object;
        tags: ThreeTags;
    };
    createElement(name: string): ThreeObject;
};

export default renderer;
