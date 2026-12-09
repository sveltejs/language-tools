///<reference types="svelte" />
;;
    interface A {
        type: string;
    };;

    interface Props extends A {
        a: string;
    };function $$render() {



    const { }: Props = $props();
;
async () => {};
return { props: {} as any as Props, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;