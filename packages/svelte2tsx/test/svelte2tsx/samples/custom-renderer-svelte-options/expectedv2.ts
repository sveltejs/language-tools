///<reference types="svelte" />
/*Ωignore_startΩ*/const $$customRenderer = __sveltets_2_customRenderer("./renderer.js", () => import("./renderer.js"));/*Ωignore_endΩ*/
;function $$render() {

    let mesh;
    let tag = 'group';
;
async () => { { svelteHTML.createElement("svelte:options", {  "customRenderer":`./renderer.js`,});}



 { const $$_mesh0 = $$customRenderer.createElement("mesh", {    "position":[0, 1, 0],"onclick":() => {},});mesh = $$_mesh0;
     { $$customRenderer.createElement("text", {  "content":`hello`,});}
      { $$customRenderer.createElement(tag, {  "visible":true,});}
 }};
return { props: /** @type {Record<string, never>} */ ({}), slots: {}, events: {} }}

export default class Input__SvelteComponent_ extends __sveltets_2_createSvelte2TsxComponent(__sveltets_2_partial(__sveltets_2_with_any_event($$render()))) {
}