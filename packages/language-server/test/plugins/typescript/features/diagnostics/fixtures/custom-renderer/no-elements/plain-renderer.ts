export interface PlainNode {
    type: 'plain';
}

// What `createRenderer<{ fragment: ...; element: PlainNode; text: ...; comment: ... }>()` of `svelte/renderer`
// returns for a renderer without element typings: `elements` is `undefined`
declare const renderer: {
    readonly '~nodes'?: {
        fragment: object;
        element: PlainNode;
        text: object;
        comment: object;
        elements: undefined;
    };
    createElement(name: string): object;
};

export default renderer;
