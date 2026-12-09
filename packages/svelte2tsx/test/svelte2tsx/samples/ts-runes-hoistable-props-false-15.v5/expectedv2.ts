///<reference types="svelte" />
;
;;

import { store } from './foo';
;
interface A {
    Abc: typeof store
};function $$render() {



let {Abc}: A = $props()
;
async () => {

};
return { props: {} as any as A, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;