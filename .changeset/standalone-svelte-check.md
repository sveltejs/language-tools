---
'svelte-check': major
---

Check Svelte 5 components for compiler and CSS diagnostics without loading TypeScript. Requires Node.js 24 or newer. Run `tsc --noEmit --runExternalCode && svelte-check` with TypeScript 7.1+ and `@sveltejs/ts-content-mapper` configured for type checking. Replace type-checking flags with `tsc` options and pass files, directories or globs instead of `--workspace` to scope component checks. Discovery respects `.gitignore` by default.
