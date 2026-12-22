---
'svelte-check': major
---

Check Svelte 5 components for compiler and CSS diagnostics without loading TypeScript. Run `tsc --noEmit --runExternalCode && svelte-check` with TypeScript 7.1+ and `@sveltejs/ts-content-mapper` configured for type checking. Replace type-checking flags with `tsc` options and use `--workspace` and `--ignore` to scope component checks instead of tsconfig.
