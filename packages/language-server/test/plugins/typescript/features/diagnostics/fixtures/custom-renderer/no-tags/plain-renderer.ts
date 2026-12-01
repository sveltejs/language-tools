export interface PlainNode {
    type: 'plain';
}

export interface Widget extends PlainNode {
    widget: true;
}

// What `createRenderer<{ fragment: ...; element: PlainNode; text: ...; comment: ... }>()` of `svelte/renderer`
// returns for a renderer without tag typings: the record has no `tags` key
declare const renderer: {
    readonly '~nodes'?: {
        fragment: object;
        element: PlainNode;
        text: object;
        comment: object;
    };
    createElement(name: string): PlainNode;
};

export default renderer;
