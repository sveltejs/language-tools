///<reference types="svelte" />
;
  import { writable } from 'svelte/store';
  const example/*Ωignore_positionΩ*/ = ()/*Ωignore_startΩ*/: ReturnType<import('svelte').Snippet>/*Ωignore_endΩ*/ => { async ()/*Ωignore_positionΩ*/ => {
  const x = $derived(1);
  x;
};return __sveltets_2_any(0)};
  export function makeStore() {
    const derived = writable(0);
    return derived;
  }
  export { example };
;;function $$render() {
async () => {


;__sveltets_2_ensureSnippet(example());};
return { props: /** @type {Record<string, never>} */ ({}), exports: {}, bindings: __sveltets_$$bindings(''), slots: {}, events: {} }}
const Input__SvelteComponent_ = __sveltets_2_fn_component($$render());
/*Ωignore_startΩ*/type Input__SvelteComponent_ = ReturnType<typeof Input__SvelteComponent_>;
/*Ωignore_endΩ*/export default Input__SvelteComponent_;