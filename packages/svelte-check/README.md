# Check your code with svelte-check

Provides CLI diagnostics checks for:

-   Unused CSS
-   Svelte A11y hints
-   JavaScript/TypeScript compiler errors

Requires Node 18 or later.

### Usage:

#### Local / in your project

Installation:

```sh
npm i svelte-check --save-dev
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

#### Global (not recommended)

Installation:

```sh
npm i svelte-check svelte -g
```

Usage:

1. Go to folder where to start checking
2. `svelte-check`

### TypeScript 7 (experimental)

With TypeScript 7.1 or newer as your project's `typescript`, plain `svelte-check` automatically uses the native TypeScript 7 CLI. If TypeScript 5 or 6 is your primary `typescript`, use `svelte-check --tsgo` to opt into TypeScript 7.1 installed alongside it. This support is experimental: results can differ from the default mode, and they can change with the TypeScript build you use.

| Project installation                                              | Command                                 | Checking path                                         |
| ----------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------- |
| `typescript` 7.1 or newer                                         | `svelte-check` or `svelte-check --tsgo` | Native TypeScript CLI with the Svelte content mapper  |
| `typescript` 5/6, optionally with a TypeScript 7 alias            | `svelte-check`                          | Default TypeScript 5/6 checker                        |
| `typescript` 5/6 plus `@typescript/native` or `tsrs` 7.1 or newer | `svelte-check --tsgo`                   | Native TypeScript CLI with the Svelte content mapper  |
| `@typescript/native` 7.1 or newer, without a primary `typescript` | `svelte-check --tsgo`                   | Native TypeScript CLI; TypeScript 5/6 is not required |
| `tsrs` 7.1 or newer, without TypeScript 5/6                       | `svelte-check` or `svelte-check --tsgo` | Native TypeScript CLI with the Svelte content mapper  |
| `typescript` 5/6 plus a TypeScript 7.0 alias                      | `svelte-check --tsgo`                   | Legacy generated-source checker                       |

`--tsgo` therefore has a version-dependent meaning: 7.1 or newer selects native content mapping, while 7.0 retains the older generated-source path. TypeScript 7.0 cannot be the primary `typescript` package; that legacy path still needs TypeScript 5/6.

TypeScript 7 has no in-process JavaScript compiler API, which the TypeScript 5/6 mode of svelte-check needs. Instead, TypeScript 7.1 checks `.svelte` files itself, with a _content mapper_: [`@sveltejs/ts-content-mapper`](https://github.com/sveltejs/language-tools/tree/master/packages/typescript-content-mapper), which you register in your tsconfig. svelte-check invokes the project's native compiler, parses its diagnostics and complete program file list, and adds the Svelte compiler and CSS diagnostics. This permits native parallel checking and TypeScript's persisted incremental cache. The language server's programmatic TypeScript 7 checker implementation remains available to API consumers, but is not selectable through a svelte-check CLI flag.

#### Requirements

-   Svelte 5
-   TypeScript 7.1 or higher (tested with `7.1.1-rc`). Use this RC or newer for declaration fallback when library `.svelte` sources are excluded from content mapping. TypeScript 7.0 has no content mappers and only works through the [legacy generated-source path](#legacy-typescript-7-api-flag).
-   `@sveltejs/ts-content-mapper`, registered in your tsconfig (see [below](#tsconfig))
-   Node.js 20.16 or later: TypeScript 7's API, which svelte-check and the content mapper use, needs it

#### Installation

TypeScript 7.1 as your project's `typescript`:

```sh
npm install --save-dev svelte-check typescript@^7.1 @sveltejs/ts-content-mapper
```

Then plain `svelte-check` uses the TypeScript 7 support, as its default mode can't run with TypeScript 7.

Alternatively you can also use [tsrs](https://www.npmjs.com/package/tsrs), a Rust port of TypeScript 7 with the same API:

```sh
npm install --save-dev svelte-check tsrs @sveltejs/ts-content-mapper
```

> tsrs (tested with `7.1.0-beta.tsrs7`) doesn't take the extensions from the content mapper's package yet, so add them to the [tsconfig](#tsconfig) entry: `{ "package": "@sveltejs/ts-content-mapper", "extensions": [".svelte"] }`.

Or, if other tools of your project still need TypeScript 6 (or 5) as `typescript`, install TypeScript 7.1 next to it under the npm alias `@typescript/native`, and run `svelte-check --tsgo`:

```sh
npm install --save-dev svelte-check typescript@^6 @typescript/native@npm:typescript@^7.1 @sveltejs/ts-content-mapper
```

#### tsconfig

Add the content mapper to the tsconfig that includes your Svelte files, at the top level next to `"compilerOptions"`:

```jsonc
{
    "compilerOptions": {
        // ...
    },
    "contentMappers": [{ "package": "@sveltejs/ts-content-mapper", "include": ["src/**/*"] }]
}
```

Adjust the mapper's `include` to cover your component source directories. Restricting mapping to your own sources lets TypeScript use dependencies' published `.d.ts`/`.d.svelte.ts` declarations instead of checking their `.svelte` implementation against your project's options. This declaration fallback needs TypeScript `7.1.1-rc` or newer; older builds can silently lose library types when the sources are excluded. Libraries without declarations need to supply them or be deliberately included in mapping.

Also make sure that the tsconfig's `include` (or `files`) covers your Svelte entry files. Imported files are discovered by TypeScript even when they aren't roots. Only actual program members receive Svelte/CSS diagnostics. Without a content mapper for `.svelte`, TypeScript silently leaves Svelte files out.

#### Svelte config

There's one Svelte config (`svelte.config.*`, or `vite.config.*` with `@sveltejs/vite-plugin-svelte`) per TypeScript project: the one in the directory of its tsconfig, or the first one above. It applies to all Svelte files of the project, for the TypeScript and the Svelte compiler diagnostics. When using TS6, the config nearest to each Svelte file is used instead, so if you have a monorepo with a shared tsconfig and switch to TS7, the Svelte configs of the packages below it aren't used anymore. To check packages with their own Svelte config, give them their own tsconfig and reference them from the tsconfig svelte-check checks (`"references"`), or run `svelte-check` in each of the packages separatly (preferred). A Svelte file in several projects is checked with the config of each of them. `--config` sets the Svelte config of all projects.

#### Usage

```sh
svelte-check                       # TypeScript 7.1 as `typescript`, or tsrs without TypeScript 5 or 6
svelte-check --tsgo                 # Opt into a TypeScript 7.1 alias next to TypeScript 5 or 6
svelte-check --incremental          # Reuse native checker and Svelte/CSS diagnostics caches
svelte-check --tsgo --incremental   # The same caches when opting into a TypeScript 7.1 alias
```

svelte-check prints `svelte-check: experimental TypeScript 7 support, with TypeScript <version> (<package>)` to stderr when it uses the TypeScript 7 support. It needs a tsconfig/jsconfig (the one found next to or above the workspace, or `--tsconfig`) and works with `--watch` and `--incremental`. It can't be combined with `--no-tsconfig` or the separate legacy `--tsgo-experimental-api` flag.

In this native mode, `--incremental` persists the native compiler's checker/build-info cache and reuses Svelte compiler and CSS diagnostics from the existing incremental manifest on subsequent runs. It does not write transformed Svelte sources to disk. Without the flag, Svelte/CSS diagnostics are not read from or written to the persistent cache; TypeScript's own `incremental`/`composite` config settings are still honored.

The native backend removes Svelte's catch-all `declare module '*.svelte'` block from the installed Svelte type declarations so that TypeScript itself can report missing components, including dynamic imports and import types. This is an idempotent on-disk patch: it requires a writable installation, persists until Svelte is reinstalled, and affects other tools using that same Svelte installation. User-authored ambient declarations are not changed.

#### Known limitations

-   **Svelte 5 only.**
-   **SvelteKit's implicit types for route files are not applied.** In the default mode, svelte-check types the exports of files like `+page.ts`, `+layout.ts`, `+server.ts` and `hooks.server.ts` without annotations (for example the parameter of `load` or of a `GET` handler). Content mappers can only transform `.svelte` files, not `.ts` files, so with TypeScript 7 these exports are untyped: with `strict`, you get errors like "Binding element 'params' implicitly has an 'any' type" (7031), and type errors that depend on the implicit types are missed. Annotate them instead, e.g. `export const load: PageLoad = ...` with `import type { PageLoad } from './$types'`.
-   **The native backend uses check-only CLI project semantics.** Solution-style references are discovered, but source-consuming references need their declaration outputs built first. Unlike the API backend, the CLI does not redirect missing referenced outputs to source. It reports native errors such as TS6305/TS6310 rather than silently emitting project artifacts. Build your project's declaration outputs before checking it.
-   **Store-error relocation is text-based.** Invalid `$store` diagnostics are placed using a simple regex over authored uses rather than symbol references, so shadowing or same-spelled text can affect locations. The programmatic language-server checker retains semantic relocation.
-   **Terminal output is not a lossless diagnostic protocol.** Messages and available pretty-output underlines are preserved, but a few ranges and generated-code locations can differ from the API backend.
-   Diagnostics in code that svelte-check generates for Svelte files are mapped back differently than in the default mode, so a few messages and positions differ. If you find a difference that looks wrong, please [open an issue](https://github.com/sveltejs/language-tools/issues).

#### Legacy TypeScript 7 API flag

`--tsgo-experimental-api` is a separate, legacy flag: it checks svelte2tsx-generated code through the TypeScript 7 API, not through content mappers. It needs TypeScript 5 or 6 as `typescript` and TypeScript 7 as `@typescript/native` (or `@typescript/native-preview`, or `tsrs`). It cannot be combined with `--tsgo` or `--incremental`. This flag does not select the programmatic content-mapper checker described above.

`--tsgo` also retains generated-source behavior when the installed alias is TypeScript 7.0. Prefer TypeScript 7.1 or newer with `--tsgo` for native content mapping instead.

### Args:

| Flag                                                            | Description                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--workspace <path>`                                            | Path to your workspace. All subdirectories except node_modules and those listed in `--ignore` are checked                                                                                                                                                                                                                                                                                   |
| `--config <path>`                                               | Pass a path to a `svelte.config` or `vite.config` file. The path can be relative to the workspace path or absolute. Use this when your config file has a non-standard name or location. This also turns off discovery of Svelte config files below the given path.                                                                                                                          |
| `--output <human\|human-verbose\|machine\|machine-verbose>`     |
| `--watch`                                                       | Will not exit after one pass but keep watching files for changes and rerun diagnostics                                                                                                                                                                                                                                                                                                      |
| `--preserveWatchOutput`                                         | Do not clear the screen in watch mode                                                                                                                                                                                                                                                                                                                                                       |
| `--tsconfig <path>`                                             | Pass a path to a tsconfig or jsconfig file. The path can be relative to the workspace path or absolute. Doing this means that only files matched by the files/include/exclude pattern of the config file are diagnosed. It also means that errors from TypeScript and JavaScript files are reported. If not given, will do an upwards traversal looking for the next jsconfig/tsconfig.json |
| `--no-tsconfig`                                                 | Use this if you only want to check Svelte files found in the current directory and below and ignore JS/TS files (they will not be type-checked). Not available in native TypeScript 7.1 mode.                                                                                                                                                                                               |
| `--ignore <path1,path2>`                                        | Can only be used in conjunction with `--no-tsconfig`. Files/folders to ignore - relative to workspace root, comma-separated, inside quotes. Example: `--ignore "dist,build"`.                                                                                                                                                                                                               |
| `--fail-on-warnings`                                            | Will also exit with error code when there are warnings                                                                                                                                                                                                                                                                                                                                      |
| `--compiler-warnings <code1:error\|ignore,code2:error\|ignore>` | A list of Svelte compiler warning codes. Each entry defines whether that warning should be ignored or treated as an error. Warnings are comma-separated, between warning code and error level is a colon; all inside quotes. Example: `--compiler-warnings "css-unused-selector:ignore,unused-export-let:error"`                                                                            |
| `--diagnostic-sources <js,svelte,css>`                          | A list of diagnostic sources which should run diagnostics on your code. Possible values are `js` (includes TS), `svelte`, `css`. Comma-separated, inside quotes. By default all are active. Example: `--diagnostic-sources "js,svelte"`                                                                                                                                                     |
| `--threshold <error\|warning>`                                  | Filters the diagnostics to display. `error` will output only errors while `warning` will output warnings and errors.                                                                                                                                                                                                                                                                        |
| `--incremental`                                                 | With native TypeScript 7.1 checking, persists the checker/build-info cache and reuses Svelte/CSS diagnostics from disk without generating transformed Svelte sources. With TypeScript 5 or 6, uses the legacy generated-source cache in `.svelte-kit` or `.svelte-check`; that path does not support Svelte files outside the tsconfig root.                                                |
| `--tsgo`                                                        | Select TypeScript 7.1 or newer installed as `@typescript/native` or `tsrs` for native content-mapper checking. Optional when the primary `typescript` is 7.1 or newer. With a TypeScript 7.0 alias, retains legacy generated-source checking, which requires TypeScript 5/6 as `typescript`. See [routing](#typescript-7-experimental).                                                     |
| `--tsgo-experimental-api`                                       | Legacy generated-source TypeScript 7 API checker. Requires TypeScript 5/6 as `typescript` and a TypeScript 7 alias. Does not support content mappers and cannot be combined with `--tsgo` or `--incremental`.                                                                                                                                                                               |

### FAQ

#### Why is there no option to only check specific files (for example only staged files)?

`svelte-check` needs to know the whole project to do valid checks. Imagine you alter a component property `export let foo` to `export let bar`, but you don't update any of the component usages. They all have errors now but you would not catch them if you only run checks on changed files.

### More docs, preprocessor setup and troubleshooting

[See here](/docs/README.md).

### Machine-Readable Output

Setting the `--output` to `machine` or `machine-verbose` will format output in a way that is easier to read
by machines, e.g. inside CI pipelines, for code quality checks, etc.

Each row corresponds to a new record. Rows are made up of columns that are separated by a
single space character. The first column of every row contains a timestamp in milliseconds
which can be used for monitoring purposes. The second column gives us the "row type", based
on which the number and types of subsequent columns may differ.

The first row is of type `START` and contains the workspace folder (wrapped in quotes).

###### Example:

```
1590680325583 START "/home/user/language-tools/packages/language-server/test/plugins/typescript/testfiles"
```

Any number of `ERROR` or `WARNING` records may follow. Their structure is identical and depends on the output argument.

If the argument is `machine` it will tell us the filename, the starting line and column numbers, and the error message. The filename is relative to the workspace directory. The filename and the message are both wrapped in quotes. Line and column numbers are 1-based.

###### Example:

```
1590680326283 ERROR "codeactions.svelte" 2:17 "Cannot find module 'blubb' or its corresponding type declarations."
1590680326778 WARNING "imported-file.svelte" 1:38 "Component has unused export property 'prop'. If it is for external reference only, please consider using `export const prop`"
```

If the argument is `machine-verbose` it will tell us the filename, the starting line and column numbers, the ending line and column numbers, the error message, the code of diagnostic, the human-friendly description of the code and the human-friendly source of the diagnostic (eg. svelte/typescript). The filename is relative to the workspace directory. Each diagnostic is represented as an [ndjson](https://en.wikipedia.org/wiki/JSON_streaming#Newline-Delimited_JSON) line prefixed by the timestamp of the log. Unlike in the `machine` output, line and character numbers are 0-based, as in the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#position).

###### Example:

```
1590680326283 {"type":"ERROR","filename":"codeactions.svelte","start":{"line":1,"character":16},"end":{"line":1,"character":23},"message":"Cannot find module 'blubb' or its corresponding type declarations.","code":2307,"source":"js"}
1590680326778 {"type":"WARNING","filename":"imported-file.svelte","start":{"line":0,"character":37},"end":{"line":0,"character":51},"message":"Component has unused export property 'prop'. If it is for external reference only, please consider using `export
const prop`","code":"unused-export-let","source":"svelte"}
```

The output concludes with a `COMPLETED` message that summarizes total numbers of files, errors and warnings that were encountered during the check.

###### Example:

```
1590680326807 COMPLETED 20 FILES 21 ERRORS 1 WARNINGS 3 FILES_WITH_PROBLEMS
```

If the application experiences a runtime error, this error will appear as a `FAILURE` record.

###### Example:

```
1590680328921 FAILURE "Connection closed"
```

### Credits

-   Vue's [VTI](https://github.com/vuejs/vetur/tree/master/vti) which laid the foundation for `svelte-check`
