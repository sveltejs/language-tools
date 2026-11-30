///<reference types="svelte" />
/*Ωignore_startΩ*/const $$customRenderer = __sveltets_2_customRenderer("three-renderer", () => import("three-renderer"));/*Ωignore_endΩ*/
;function $$render() {

    let speed = 1;
;
async () => {

 { $$customRenderer.createElement("mesh", { "rotation":[0, speed, 0],});
     { $$customRenderer.createElement("boxGeometry", {  "args":[1, 1, 1],});}
 }};
return { props: /** @type {Record<string, never>} */ ({}), slots: {}, events: {} }}

export default class Input__SvelteComponent_ extends __sveltets_2_createSvelte2TsxComponent(__sveltets_2_partial(__sveltets_2_with_any_event($$render()))) {
}