---
'svelte2tsx': patch
'@sveltejs/ts-content-mapper': patch
'svelte-language-server': patch
---

Report invalid store subscriptions at each `$store` usage instead of in generated code when using TypeScript 7.1 with the Svelte content mapper.
