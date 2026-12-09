///<reference types="svelte" />
;;
    interface Dependency {
        a: number;
    };;

    interface Props {
        [k: string]: Dependency;
    };function $$render() {




    let { foo }: Props = $props();
;
async () => {};
return { props: {} as any as Props, exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input = ReturnType<typeof Input>;
/*Ωignore_endΩ*/export default Input;