---
'svelte2tsx': patch
'@sveltejs/ts-content-mapper': patch
'svelte-language-server': patch
---

Report a Svelte diagnostic explaining how to use `$bindable()` when binding to a non-bindable component prop with TypeScript 7.1 and the content mapper. Update the editor extension before updating the mapper or `svelte2tsx`: older language servers discard this diagnostic as a duplicate parse error.
