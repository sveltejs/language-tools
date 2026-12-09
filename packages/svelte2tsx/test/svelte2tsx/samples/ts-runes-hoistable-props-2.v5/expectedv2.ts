///<reference types="svelte" />
;
    let value = 1;
;;;
    interface Dependency {
        a: number;
        b: typeof value;
    };
;type $$ComponentProps =  { a: Dependency, b: string };function $$render() {



    let { a, b }:/*Ωignore_startΩ*/$$ComponentProps/*Ωignore_endΩ*/ = $props();
;
async () => {

};
return { props: {} as any as $$ComponentProps, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;