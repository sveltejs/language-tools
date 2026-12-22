# @sveltejs/diagnostics

Shared implementation of Svelte compiler and CSS diagnostics for `svelte-check` and `svelte-language-server`. This is an internal package of [Svelte language tools](https://github.com/sveltejs/language-tools).

The CLI uses `createComponentChecker` once per run and passes the absolute path and source text of each component. The checker loads project configuration and the project's Svelte compiler, preprocesses the component, and maps diagnostics back to the original source. Only use it with trusted projects: loading configuration can execute project code.

The language server uses the document, Svelte and CSS modules directly. It supplies its own compiler resolver and config cache so workspace trust, editor updates and the fallback TypeScript preprocessor remain editor concerns.
