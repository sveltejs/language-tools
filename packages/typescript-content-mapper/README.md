# @sveltejs/ts-content-mapper

Type checks Svelte files with TypeScript 7.1+: a content mapper that turns `.svelte` files into TypeScript (with svelte2tsx) for `tsc`, svelte-check and editors.

## Setup

Install it next to `typescript` and `svelte`, and register it in your `tsconfig.json`:

```json
{
    "contentMappers": [{ "package": "@sveltejs/ts-content-mapper" }]
}
```

TypeScript takes the `extensions` (`.svelte`) from the mapper's package. `tsc` needs `--runExternalCode` to run content mappers.

## Declaration emit

Tools that emit declarations can select svelte2tsx's declaration transform with `options.mode`:

```json
{
    "contentMappers": [
        {
            "package": "@sveltejs/ts-content-mapper",
            "options": { "mode": "dts" }
        }
    ]
}
```

The default mode is `"ts"`, for type checking and editors. Use `"dts"` with `declaration`, `allowJs` and `noCheck` for declaration emit. The mapper references the required shims itself. A single `program.emitToString()` emits JavaScript and declarations for ordinary modules and only declarations for `.svelte` files.

TypeScript 7.1 also reports syntactic diagnostics for generated TypeScript helpers in virtual JavaScript components. Don't gate emission on an empty `program.getSyntacticDiagnostics()` result. Authored syntax errors and Svelte parser errors appear in the same result.

With `declarationMap`, the declaration maps of Svelte files point into the `.svelte` files: at the authored declarations, names and types that the declarations repeat. Generated helpers and inferred types have no original position.

## Svelte configuration

The mapper doesn't load or watch `svelte.config.*` or `vite.config.*`. This avoids running project config and plugins when TypeScript opens a project or transforms a file. In SvelteKit projects, run `svelte-kit sync` to generate the tsconfig and types before checking. Sync can itself load project config, as can tools that run the Svelte compiler separately.

For legacy components compiled with prop accessors, set `options.accessors` to `true` so the instance types expose those props:

```json
{
    "contentMappers": [
        {
            "package": "@sveltejs/ts-content-mapper",
            "options": { "accessors": true }
        }
    ]
}
```

This boolean defaults to `false` and affects types only. The mapper can't infer accessors from `compilerOptions.customElement` or evaluate a per-file predicate. For individual legacy components, `<svelte:options accessors />` overrides the project default. This option does not change runes component types.

The mapper still reads `svelteOptions.namespace` directly from the project's tsconfig (not from `extends`) to select the element typings, e.g. `svelteNative.JSX` instead of `svelteHTML`. This is separate from the Svelte compiler's `namespace` option: the mapper no longer preserves attribute case based on `namespace: 'foreign'` in a Svelte config.

## Which TypeScript parses the scripts

The mapper has no TypeScript of its own. It uses the first of:

1. `typescript` or `@typescript/native` at version 7.1 or later, resolved from the tsconfig's directory (its `node_modules` and the ones above it)
2. the same, resolved from the mapper's own location

Without one, every Svelte file gets an error that says which TypeScript was found: a project that stays on TypeScript 6 needs TypeScript 7.1 as `@typescript/native` next to it. A TypeScript installed elsewhere, e.g. in a sibling or nested directory of a monorepo, is not found; set `SVELTE_CONTENT_MAPPER_TYPESCRIPT` for that.
