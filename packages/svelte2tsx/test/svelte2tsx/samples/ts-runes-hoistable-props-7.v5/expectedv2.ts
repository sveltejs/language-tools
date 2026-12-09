///<reference types="svelte" />
;
;;;

interface B<T> {};;
interface A extends B<A> {
    Abc: A
    [key: string]: A
};function $$render() {




let {Abc}: A = $props()
;
async () => {

};
return { props: {} as any as A, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;