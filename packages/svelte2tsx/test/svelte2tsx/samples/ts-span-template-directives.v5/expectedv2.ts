///<reference types="svelte" />
;function $$render() {

    let n: number = 1;
;
async () => {

/* @ts-expect-error */
 { svelteHTML.createElement("input", {  "value":n.notThere,});}
/* @ts-expect-error */
 { svelteHTML.createElement("input", {  "value":n,});}
/* @ts-ignore */
 { svelteHTML.createElement("input", {  "value":n.alsoNotThere,});}

 { svelteHTML.createElement("input", {  "value":n.reported,});}};
return { props: {} as Record<string, never>, exports: {}, bindings: "", slots: {}, events: {} }}
const Input: __sveltets_2_IsomorphicComponent<Record<string, never>, { [evt: string]: CustomEvent<any> }, {}, {}, string> = __sveltets_2_isomorphic_component(__sveltets_2_with_any_event($$render()));
/*Ωignore_startΩ*/type Input = InstanceType<typeof Input>;
/*Ωignore_endΩ*/export default Input;