///<reference types="svelte" />
;function $$render() {

    const rows: { i?: number }[] = [];
;
async () => {

   for(let row of __sveltets_2_ensureArray(rows)){row.i;}
   for(let row of __sveltets_2_ensureArray(rows)){let i = 1;row.i;i;}
    for(let row of __sveltets_2_ensureArray(rows)){let i = 1;row.i;row.i;i;}
   for(let row of __sveltets_2_ensureArray(rows)){row.i;row.i;}};
return { props: {} as Record<string, never>, exports: {}, bindings: "", slots: {}, events: {} }}
const Input__SvelteComponent_ = __sveltets_2_isomorphic_component(__sveltets_2_with_any_event($$render()));
/*Ωignore_startΩ*/type Input__SvelteComponent_ = InstanceType<typeof Input__SvelteComponent_>;
/*Ωignore_endΩ*/export default Input__SvelteComponent_;