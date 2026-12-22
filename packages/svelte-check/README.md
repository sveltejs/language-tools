# svelte-check

Check Svelte 5 components for Svelte compiler errors and warnings (including accessibility and unused selectors) and CSS diagnostics. Requires Node.js 24 or newer. No TypeScript installation or tsconfig is required.

```sh
pnpm add -D svelte-check
pnpm exec svelte-check
```

## Type checking separately

**Breaking change:** `svelte-check` no longer checks types, including in templates. For type checking, install TypeScript 7.1+ and `@sveltejs/ts-content-mapper` and register the [mapper](../typescript-content-mapper/README.md) at the top level of `tsconfig.json`:

```json
{
    "contentMappers": [{ "package": "@sveltejs/ts-content-mapper", "include": ["src/**/*"] }]
}
```

If the root tsconfig only contains `files: []` and `references`, plain `tsc` skips the referenced projects. Register the mapper in the app project and run `tsc -p tsconfig.app.json --noEmit --runExternalCode` instead, checking each project separately.

For a single project, in `package.json`:

```json
{
    "scripts": {
        "check": "tsc --noEmit --runExternalCode && svelte-check"
    }
}
```

`--runExternalCode` lets TypeScript execute the mapper. Only enable it in trusted projects. For SvelteKit, run `svelte-kit sync` first. With `&&`, component diagnostics run only when type checking succeeds. Use separate CI steps to always run both.

Remove `--tsconfig`, `--no-tsconfig`, `--tsgo`, `--tsgo-experimental-api`, `--incremental` and the `js` diagnostic source from `svelte-check` invocations. Pass TypeScript project and build options to `tsc` instead. The CLI no longer modifies installed Svelte declarations or rewrites TypeScript diagnostics. Svelte’s ambient `*.svelte` declaration can mask missing imports in `tsc`.

## Usage

```sh
svelte-check                        # recursively check the current directory
svelte-check src tests              # check multiple directories
svelte-check 'src/**/*.svelte'      # quote globs to let the checker expand them
svelte-check src/App.svelte         # check a single component
```

Pass files, directories and globs together. Each component is checked once. Existing paths are treated literally, including routes such as `src/routes/[id]/+page.svelte`. Use `svelte-check src` instead of `svelte-check --workspace src`.

Discovery respects `.gitignore` (including nested files), skips hidden directories and `node_modules`, and is independent of tsconfig. Paths and output are relative to the current working directory.

-   `--ignore "dist,build"`: skip additional path prefixes.
-   `--config <path>`: use an explicit Svelte or Vite config for all inputs. Otherwise discover configuration per component.
-   `--watch`: recheck changed components. Restart after changing `.gitignore`, configuration or preprocessor dependencies. Use `--preserveWatchOutput` to keep previous output.
-   `--diagnostic-sources svelte,css`: select one or both checks.
-   `--compiler-warnings "a11y_missing_attribute:error,css_unused_selector:ignore"`: treat specific compiler warnings as errors or ignore them.
-   `--fail-on-warnings`: exit with status 1 for warnings as well as errors.
-   `--threshold error`: display only errors. This does not affect the exit status.
-   `--output`: choose `human` (default), `human-verbose`, `machine` or `machine-verbose`.

Human-readable output groups diagnostics by severity, source and code. Errors come first, then warnings, with the most frequent groups first within each severity. Each distinct message appears once above its locations. Paths are relative to the current directory, with 1-based line and column numbers. Errors include a source excerpt; use `--output human-verbose` to see excerpts for warnings too.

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
1590680326778 WARNING "imported-file.svelte" 1:38 "Component has unused export property 'prop'. If it is for external reference only, please consider using `export const prop`"
```

If the argument is `machine-verbose` it will tell us the filename, the starting line and column numbers, the ending line and column numbers, the error message, the code of diagnostic, the human-friendly description of the code and the human-friendly source of the diagnostic (eg. svelte/css). The filename is relative to the workspace directory. Each diagnostic is represented as an [ndjson](https://en.wikipedia.org/wiki/JSON_streaming#Newline-Delimited_JSON) line prefixed by the timestamp of the log. Unlike in the `machine` output, line and character numbers are 0-based, as in the [Language Server Protocol](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#position).

### Example:

```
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
