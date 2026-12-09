///<reference types="svelte" />
;function $$render() {

const a = 1;

namespace A {
    export type Abc = typeof a
}

interface Abc {
    foo: A.Abc
}

let {}: Abc = $props();
;
async () => {};
return { props: {} as any as Abc, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;