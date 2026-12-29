# Check your code with svelte-check

`svelte-check` finds errors and warnings in your project, such as:

-   unused CSS
-   accessibility hints
-   JavaScript/TypeScript compiler errors

Requires Node 18 or later.

## Usage

### Local / in your project

Installation:

```sh
npm i -D svelte-check
```

Package.json:

```json
{
    // ...
    "scripts": {
        "svelte-check": "svelte-check"
        // ...
    },
    // ...
    "devDependencies": {
        "svelte-check": "..."
        // ...
    }
}
```

Usage:

`npm run svelte-check`

### Global (not recommended)

Installation:

```sh
npm i svelte-check svelte -g
```

Usage:

1. Go to the folder where you want to start checking
2. `svelte-check`

## TypeScript 7 (experimental)

With TypeScript 7.1 or newer as your project's `typescript` (or `tsrs` 7.1+ without TypeScript 5/6), `svelte-check` uses TypeScript 7 automatically. If TypeScript 5 or 6 is your primary `typescript`, install TypeScript 7.1+ alongside it and run `svelte-check --tsgo`. This support is experimental: results can differ from the default mode.

TypeScript 7.1 checks `.svelte` files through a _content mapper_, [`@sveltejs/ts-content-mapper`](https://github.com/sveltejs/language-tools/tree/master/packages/typescript-content-mapper), registered in your `tsconfig.json`. `svelte-check` runs your project's native TypeScript compiler and combines its diagnostics with Svelte compiler and CSS diagnostics.

### Requirements

-   Svelte 5
-   TypeScript 7.1 or higher (or `tsrs` 7.1+)
-   `@sveltejs/ts-content-mapper`, registered in your `tsconfig.json`
-   Node.js 20.16 or later

### Installation

With TypeScript 7.1 as your project's `typescript`:

```sh
npm install --save-dev svelte-check typescript@^7.1 @sveltejs/ts-content-mapper
```

Or with [tsrs](https://www.npmjs.com/package/tsrs):

```sh
npm install --save-dev svelte-check tsrs @sveltejs/ts-content-mapper
```

Or alongside TypeScript 5 or 6 under the `@typescript/native` alias (run with `svelte-check --tsgo`):

```sh
npm install --save-dev svelte-check typescript@^6 @typescript/native@npm:typescript@^7.1 @sveltejs/ts-content-mapper
```

### tsconfig

Add the content mapper at the top level of the `tsconfig.json` that includes your Svelte files:

```jsonc
{
    "compilerOptions": {
        // ...
    },
    "contentMappers": [{ "package": "@sveltejs/ts-content-mapper", "include": ["src/**/*"] }]
}
```

Scoping `include` to your own sources lets TypeScript use dependencies' published `.d.ts`/`.d.svelte.ts` declarations instead of checking their `.svelte` sources. Make sure your tsconfig's `include` (or `files`) covers your Svelte entry files; imported Svelte files are discovered automatically.

### Svelte config

One Svelte config (`svelte.config.*`, or `vite.config.*` with `@sveltejs/vite-plugin-svelte`) is resolved per TypeScript project — from the tsconfig directory or the nearest parent — rather than per file as in TypeScript 5/6 mode. In a monorepo where packages have separate Svelte configs, give each package its own `tsconfig.json`/`svelte.config.*`/`vite.config.*` (either checked separately or via `"references"`).

With `--config <path>`:

-   All projects whose tsconfig is in the explicit config's directory or a subdirectory use that config, ignoring standard configs in that tree or above it.
-   Projects outside that directory tree resolve their nearest own or ancestor Svelte/Vite config normally. The explicit config is not a fallback when none is found.
-   The entry project has no special treatment: it uses the explicit config only when it is in scope. Multiple tsconfigs in the same directory select the same config.

These rules apply to both TypeScript content-mapper diagnostics and Svelte/CSS diagnostics. TypeScript 5/6 behavior is unchanged.

### Usage

```sh
svelte-check                       # automatic with TypeScript 7.1+ (or tsrs 7.1+)
svelte-check --tsgo                # opt into a TypeScript 7.1+ alias next to TypeScript 5/6
svelte-check --incremental         # persist compiler build-info, Svelte/CSS diagnostics and transformed Svelte files
```

Requires a `tsconfig.json`/`jsconfig.json` (cannot be combined with `--no-tsconfig`) and supports `--watch` and `--incremental`.

### Known limitations

-   **Svelte 5 only.**
-   **SvelteKit route files are not typed implicitly.** Because content mappers only transform `.svelte` files, exports in files like `+page.ts`, `+layout.ts`, `+server.ts`, and `hooks.server.ts` need explicit annotations (e.g. `export const load: PageLoad = ...` from `./$types`).
-   **Referenced projects must be built first.** Like `tsc --noEmit`, `svelte-check` does not emit declaration outputs for referenced projects. See the [project references FAQ](#why-do-i-get-ts6305--ts6310-errors-for-tsconfig-references-when-vs-code-shows-none) for details.
-   **Minor diagnostic differences.** Some diagnostics originating in generated code may differ slightly in wording or position compared to TypeScript 5/6 mode. If something looks wrong, please [open an issue](https://github.com/sveltejs/language-tools/issues).

## Options

| Flag                                                            | Description                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--workspace <path>`                                            | Path to your workspace. All subdirectories except `node_modules` and those listed in `--ignore` are checked                                                                                                                                                                                                                                                                                                                         |
| `--config <path>`                                               | Pass a path to a `svelte.config` or `vite.config` file, relative to the workspace or absolute. Use for non-standard names/locations. With TypeScript 5/6, disables discovery below that path. With TypeScript 7.1+, overrides all projects in this config's directory tree; projects outside it resolve their own/ancestor config normally. See [Svelte config](#svelte-config).                                                    |
| `--output <human\|human-verbose\|machine\|machine-verbose>`     | How to display errors and warnings. See [machine-readable output](#machine-readable-output) for `machine` and `machine-verbose`.                                                                                                                                                                                                                                                                                                    |
| `--watch`                                                       | Keeps the process alive and watches for changes, rerunning diagnostics                                                                                                                                                                                                                                                                                                                                                              |
| `--preserveWatchOutput`                                         | Do not clear the screen in watch mode                                                                                                                                                                                                                                                                                                                                                                                               |
| `--tsconfig <path>`                                             | Pass a path to a `tsconfig` or `jsconfig` file. The path can be relative to the workspace path or absolute. Doing this means that only files matched by the `files`/`include`/`exclude` pattern of the config file are diagnosed. It also means that errors from TypeScript and JavaScript files are reported. If not given, will traverse upwards from the project directory looking for the next `jsconfig.json`/`tsconfig.json`. |
| `--no-tsconfig`                                                 | Use this if you only want to check Svelte files found in the current directory and below and ignore JS/TS files (they will not be type-checked). Not available in TypeScript 7.1 mode.                                                                                                                                                                                                                                              |
| `--ignore <path1,path2>`                                        | Can only be used in conjunction with `--no-tsconfig`. Files/folders to ignore — relative to workspace root, comma-separated, inside quotes. Example: `--ignore "dist,build"`.                                                                                                                                                                                                                                                       |
| `--fail-on-warnings`                                            | Will also exit with error code when there are warnings                                                                                                                                                                                                                                                                                                                                                                              |
| `--compiler-warnings <code1:error\|ignore,code2:error\|ignore>` | A list of Svelte compiler warning codes (see the [compiler warning docs](https://svelte.dev/docs/svelte/compiler-warnings)). Each entry defines whether that warning should be ignored or treated as an error. Warnings are comma-separated, between warning code and error level is a colon; all inside quotes. Example: `--compiler-warnings "css_unused_selector:ignore,a11y_missing_attribute:error"`                           |
| `--diagnostic-sources <js,svelte,css>`                          | A list of diagnostic sources which should run diagnostics on your code. Possible values are `js` (includes TypeScript), `svelte`, `css`. Comma-separated, inside quotes. By default all are active. Example: `--diagnostic-sources "js,svelte"`                                                                                                                                                                                     |
| `--threshold <error\|warning>`                                  | Filters the diagnostics to display. `error` will output only errors while `warning` (default) will output warnings and errors.                                                                                                                                                                                                                                                                                                      |
| `--incremental`                                                 | Cache compiler build-info, Svelte/CSS diagnostics and transformed Svelte files on disk (in `.svelte-kit/.svelte-check`, `node_modules/.svelte-check`, or `.svelte-check` for TypeScript 7.1; `.svelte-kit/.svelte-check` or `.svelte-check` for TypeScript 5/6). With TypeScript 5 or 6, does not support Svelte files outside the tsconfig root.                                                                                   |
| `--tsgo`                                                        | Opt into TypeScript 7 installed as `@typescript/native` or `tsrs` alongside TypeScript 5/6 (automatic when `typescript` is 7.1+). TypeScript 7.1+ uses content mappers; TypeScript 7.0 uses the legacy generated-source mode and still requires TypeScript 5/6.                                                                                                                                                                     |
| `--tsgo-experimental-api`                                       | Legacy generated-source TypeScript 7 API mode (requires TypeScript 5/6 as `typescript` and a TypeScript 7 alias; incompatible with `--tsgo` and `--incremental`).                                                                                                                                                                                                                                                                   |
| `--color`                                                       | Force enabling of color output.                                                                                                                                                                                                                                                                                                                                                                                                     |

## FAQ

### Why do my Vite plugins run during a type check?

When `svelte-check` resolves your Vite config to read Svelte options, Vite also runs other plugins' `config` and `configResolved` hooks. This can trigger build tasks such as generating assets.

To skip Vite config discovery, pass a Svelte config directly. If your project already uses `svelte.config.js`, run `svelte-check --config ./svelte.config.js`.

If you configure Svelte in `vite.config.*`, export a Svelte config object from a separate file such as `svelte-check.config.js`. This also works with SvelteKit 3, which rejects a root `svelte.config.js`. You can import shared compiler options and preprocessors into both configs from a common module.

```sh
svelte-check --config ./svelte-check.config.js
```

`vitePreprocess()` can still load `vite.config.*` when it encounters a `<style>` block, even for plain CSS. To prevent this, use `vitePreprocess({ style: { configFile: false } })` in the check config. The check then skips CSS options defined only in `vite.config.*`.

See [Svelte config](#svelte-config) for how the override applies to referenced projects.

### Why do I get TS6305 / TS6310 errors for tsconfig `"references"` when VS Code shows none?

VS Code (and legacy TypeScript 5/6 `svelte-check`) enables TypeScript's _project reference source redirection_, which resolves imports from referenced projects straight to their `.ts`/`.svelte` source files even when their declaration outputs have not been built (or are stale).

TypeScript 7.1 `svelte-check` (as well as `--incremental` and `--tsgo` modes) runs `tsc --noEmit` directly to match `tsc` without emitting files into your workspace. Because `tsc --noEmit` reads built `.d.ts` files across composite project boundaries:

-   **Solution-style tsconfigs work out of the box.** A root `tsconfig.json` with `"files": []` referencing independent configs (such as `tsconfig.app.json` and `tsconfig.node.json`) does not need a build step.
-   **Composite library references need built `.d.ts` files.** If one project imports from another referenced project, build upstream declarations first (for example via `tsc -b --emitDeclarationOnly` or your monorepo task runner's dependency build step) before running `svelte-check`. Keep in mind that stale `.d.ts` files on disk are not rebuilt automatically by `svelte-check`.
-   **Alternative for monorepos without a build step:** If you want unbuilt "live types" across workspace packages, point each workspace package's `package.json` `exports` (or custom condition) directly to its source files and remove the `"references"` entry from `tsconfig.json`.

### Why is there no option to only check specific files (for example only staged files)?

`svelte-check` needs to 'see' the whole project for checks to be valid. Suppose you renamed a component prop but didn't update any of the places where the prop is used — the usage sites are all errors now, but you would miss them if checks only ran on changed files.

## More docs, preprocessor setup and troubleshooting

[See here](/docs/README.md).

## Machine-Readable Output

Setting the `--output` to `machine` or `machine-verbose` will format output in a way that is easier to read by machines, e.g. inside CI pipelines, for code quality checks, etc.

Each row corresponds to a new record. Rows are made up of columns that are separated by a single space character. The first column of every row contains a timestamp in milliseconds which can be used for monitoring purposes. The second column gives us the "row type", based on which the number and types of subsequent columns may differ.

The first row is of type `START` and contains the workspace folder (wrapped in quotes).

### Example:

```
1590680325583 START "/home/user/language-tools/packages/language-server/test/plugins/typescript/testfiles"
```

Any number of `ERROR` or `WARNING` records may follow. Their structure is identical and depends on the output argument.

If the argument is `machine` it will tell us the filename, the starting line and column numbers, and the error message. The filename is relative to the workspace directory. The filename and the message are both wrapped in quotes. Line and column numbers are 1-based.

### Example:

```
1590680326283 ERROR "codeactions.svelte" 2:17 "Cannot find module 'blubb' or its corresponding type declarations."
1590680326778 WARNING "imported-file.svelte" 1:38 "Component has unused export property 'prop'. If it is for external reference only, please consider using `export const prop`"
```

If the argument is `machine-verbose` it will tell us the filename, the starting line and column numbers, the ending line and column numbers, the error message, the code of diagnostic, the human-friendly description of the code and the human-friendly source of the diagnostic (eg. svelte/typescript). The filename is relative to the workspace directory. Each diagnostic is represented as an [ndjson](https://en.wikipedia.org/wiki/JSON_streaming#Newline-Delimited_JSON) line prefixed by the timestamp of the log. Unlike in the `machine` output, line and character numbers are 0-based, as in the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#position).

### Example:

```
1590680326283 {"type":"ERROR","filename":"codeactions.svelte","start":{"line":1,"character":16},"end":{"line":1,"character":23},"message":"Cannot find module 'blubb' or its corresponding type declarations.","code":2307,"source":"js"}
1590680326778 {"type":"WARNING","filename":"imported-file.svelte","start":{"line":0,"character":37},"end":{"line":0,"character":51},"message":"Component has unused export property 'prop'. If it is for external reference only, please consider using `export
const prop`","code":"unused-export-let","source":"svelte"}
```

The output concludes with a `COMPLETED` message that summarizes total numbers of files, errors and warnings that were encountered during the check.

### Example:

```
1590680326807 COMPLETED 20 FILES 21 ERRORS 1 WARNINGS 3 FILES_WITH_PROBLEMS
```

If the application experiences a runtime error, this error will appear as a `FAILURE` record.

### Example:

```
1590680328921 FAILURE "Connection closed"
```

## Credits

-   Vue's [VTI](https://github.com/vuejs/vetur/tree/master/vti) which laid the foundation for `svelte-check`
