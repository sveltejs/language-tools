---
'@sveltejs/ts-content-mapper': minor
---

breaking: stop loading Svelte and Vite configs in the TypeScript content mapper. For legacy components compiled with prop accessors, including custom elements, set `options.accessors: true` on the mapper registration in your tsconfig. The mapper no longer picks up `compilerOptions.namespace: 'foreign'` from Svelte config. The tsconfig's `svelteOptions.namespace` still selects the element typings.
