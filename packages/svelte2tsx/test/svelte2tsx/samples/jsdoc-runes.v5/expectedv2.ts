///<reference types="svelte" />
;function $$render() {

    let/** @typedef {{ a: any, b: any }} $$ComponentProps *//** @type {$$ComponentProps} */ { a, b } = $props();
    let x = $state(0);
    let y = $derived(x * 2);
;
async () => {};
return { props: /** @type {$$ComponentProps} */({}), exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
export const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*//** @typedef {ReturnType<typeof Input>} Input */
/*Ωignore_endΩ*/export default Input;