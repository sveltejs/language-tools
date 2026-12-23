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

## Which Svelte config applies

Each TypeScript project has one Svelte config: the first `vite.config.*` with a Svelte (or SvelteKit) plugin, or `svelte.config.*`, in the directory of its tsconfig or above.

With svelte-check's `--config`, TypeScript projects whose tsconfig is in the explicit config's directory or any subdirectory use only that config, ignoring normal discovery and any nearer configs. This includes every tsconfig in the subtree, not just the entry project. Projects outside that subtree discover configs normally, exactly as without `--config`.

## Which TypeScript parses the scripts

The mapper has no TypeScript of its own. It uses the first of:

1. `typescript` or `@typescript/native` at version 7.1 or later, resolved from the tsconfig's directory (its `node_modules` and the ones above it)
2. the same, resolved from the mapper's own location

Without one, every Svelte file gets an error that says which TypeScript was found: a project that stays on TypeScript 6 needs TypeScript 7.1 as `@typescript/native` next to it. A TypeScript installed elsewhere, e.g. in a sibling or nested directory of a monorepo, is not found; set `SVELTE_CONTENT_MAPPER_TYPESCRIPT` for that.
