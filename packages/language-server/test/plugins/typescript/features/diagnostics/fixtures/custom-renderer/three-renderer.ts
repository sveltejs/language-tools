export interface ThreeObject {
    type: 'three';
}

export interface Mesh extends ThreeObject {
    geometry: string;
}

export interface ThreeElements {
    mesh: { attributes: { position?: [number, number, number]; onclick?: () => void }; node: Mesh };
    // overrides the SVG <text> typings
    text: { attributes: { content?: string } };
}

// What `createRenderer<{ ...; elements: ThreeElements }>()` of `svelte/renderer` returns (`svelte/renderer`
// doesn't exist in the Svelte version of the tests)
declare const renderer: {
    readonly '~nodes'?: {
        fragment: object;
        element: ThreeObject;
        text: object;
        comment: object;
        elements: ThreeElements;
    };
    createElement(name: string): ThreeObject;
};

export default renderer;
