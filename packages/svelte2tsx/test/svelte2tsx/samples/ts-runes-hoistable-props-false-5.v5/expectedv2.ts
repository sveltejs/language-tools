///<reference types="svelte" />
;
    type Shadowed = string;
;;function $$render() {

    type Shadowed = boolean;;type $$ComponentProps =  { someProp: Shadowed };
    let { someProp }:/*Ωignore_startΩ*/$$ComponentProps/*Ωignore_endΩ*/ = $props();
;
async () => {

};
return { props: {} as any as $$ComponentProps, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;