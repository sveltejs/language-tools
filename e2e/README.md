# End-to-end tests (TypeScript 7)

Runs the Svelte extension in TypeScript 7 mode in a real VS Code: the Svelte extension from `packages/svelte-vscode` (development extension), the TypeScript 7 extension (`TypeScriptTeam.native-preview`, pinned marketplace release), a TypeScript 7.1 nightly as the TypeScript 7 server and the content mapper from `packages/typescript-content-mapper`.

This is not part of `pnpm test` or CI: it needs a display and downloads VS Code and the TypeScript 7 extension. Run it locally when you change the TypeScript 7 middleware, the content mapper or the mode selection.

## Setup

`e2e/` is a package of the repo's pnpm workspace (`@svelte/e2e`), so the usual setup is all it needs. `pnpm install` also links the fixtures' `node_modules` (see [How it works](#how-it-works)).

```sh
# repo root
pnpm install
pnpm bootstrap
pnpm build
```

Run `pnpm build` again after changing the language server, the extension or the content mapper. svelte2tsx is bundled separately: after changing it, run `pnpm build` in `packages/svelte2tsx` first.

## Running

In `e2e/` (or from the repo root with `pnpm --filter @svelte/e2e <script>`):

```sh
pnpm e2e              # fixtures suite
pnpm e2e:features     # features + features-ts6
pnpm e2e:lifecycle    # lifecycle + hoisted + old-server
pnpm e2e:all          # all of the above

node scripts/run.mjs <suite> [options]   # a single suite
```

The first run downloads VS Code into `.vscode-test/` (though you can [also reuse your installed version](#using-an-installed-vs-code)) and installs the TypeScript 7 extension into `.cache/extensions/`. Runs keep only the VS Code version they use in `.vscode-test/`, so a new stable release (or another `--vscode`) replaces the previous download. Each suite then opens a VS Code window, so don't use it while the suite runs. A run prints `PASS`/`FAIL` per check and exits with 1 if a check fails.

| Suite          | Opens                           | Checks                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fixtures`     | `fixtures/basic`                | The language features the Svelte middleware changes: diagnostics, highlights, completions, signature help, hover, inlay hints, definitions/references, `$store` renames, component tag completions and auto-imports. Expectations are in `scripts/expectations.mjs`. |
| `features`     | `fixtures/features`             | Features that work differently in content mapper mode than in TS6 mode: symbols, linked editing, formatting, folding, completion dedupe, code actions, unresolved imports, `lang="ts"`, file references, file renames.                                               |
| `features-ts6` | `fixtures/features`             | The same runner in TS6 mode (`useTsgo` off). Only `formatting` is checked: the formatter selection must not change there.                                                                                                                                            |
| `lifecycle`    | `fixtures/lifecycle`            | Mode switches at runtime: `useTsgo` turned on, the tsconfig losing and regaining `contentMappers` (also in an extended `tsconfig.base.json`), unrelated tsconfig changes, a crashed language server.                                                                 |
| `hoisted`      | `fixtures/hoisted/packages/app` | The mapper only in a hoisted `node_modules` outside the workspace folder: TypeScript 7 reports TS18124, and opening the monorepo root fixes it.                                                                                                                      |
| `old-server`   | `fixtures/lifecycle`            | The TypeScript 7 extension's bundled 7.0 server (no content mappers): the Svelte extension stays in TS6 mode.                                                                                                                                                        |
| `project`      | `--workspace <dir>`             | Smoke test on a real project, see below. No expectations.                                                                                                                                                                                                            |

In the `fixtures` suite, `INFO` lines are known TypeScript 7 gaps the middleware can't fix (for example raw TypeScript 7 completions with generated names). They are reported but never fail the run.

Options:

| Option                | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--only <groups>`     | `fixtures` and `features`: run only these probe groups, comma separated (see `enabled('…')` in the runner), e.g. `--only tagCompletion,importEdits` |
| `--vscode <version>`  | VS Code version to download (default `stable`, or the `VSCODE_VERSION` env variable)                                                                |
| `--timeout <seconds>` | Kill VS Code after this long (default 240)                                                                                                          |
| `--workspace <dir>`   | Open this folder instead of the suite's fixture                                                                                                     |

Environment variables:

| Variable                 | Description                                                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `VSCODE_EXECUTABLE_PATH` | Use an installed VS Code instead of downloading one (see below). `--vscode` is ignored then                                |
| `VSCODE_VERSION`         | Same as `--vscode`                                                                                                         |
| `TSDK`                   | Directory of another TypeScript 7 package to use as the TypeScript 7 server instead of the `typescript-next` devDependency |

### Using an installed VS Code

To skip the download, point `VSCODE_EXECUTABLE_PATH` at the VS Code executable of a desktop install:

```sh
VSCODE_EXECUTABLE_PATH=/usr/share/code/code pnpm e2e                                                   # Linux
VSCODE_EXECUTABLE_PATH="/Applications/Visual Studio Code.app/Contents/MacOS/Code" pnpm e2e              # macOS
$env:VSCODE_EXECUTABLE_PATH="$env:LOCALAPPDATA\Programs\Microsoft VS Code\Code.exe"; pnpm e2e        # Windows (PowerShell)
```

(Before VS Code 1.110, the macOS executable was `Contents/MacOS/Electron`.) The run still uses the harness's own profile and extensions dir, so it doesn't touch your settings and extensions, and it works while that VS Code is open. It tests whatever version that install has, though, and it has to be the same platform as the repo checkout. That rules it out under WSL with VS Code's WSL remote: the VS Code you work in is the Windows app, so let the harness download a Linux VS Code there (it runs through WSLg).

`pnpm e2e` passes options on (e.g. `pnpm e2e --only typing`). The scripts that chain several suites only pass them to the last one, so use `node scripts/run.mjs <suite>` for those.

### Results

Every suite writes `.results/<suite>.json` and the runner's log, `.results/<suite>.json.log`. For the `fixtures` suite the JSON has, for every probe, both what TypeScript 7 returned (`raw`) and what VS Code ended up with (`final`), which is usually the quickest way to see whether a problem comes from TypeScript 7 or from the middleware.

### Real projects

```sh
node scripts/run.mjs project --workspace ~/my-app --files src/routes/+page.svelte,src/lib/Foo.svelte
```

Opens the files and prints, per file, the diagnostics from TypeScript 7 vs. the ones shown, and the completion counts at the end of the instance script (including how many generated names leaked through). The project has to be set up for TypeScript 7 mode itself (see the TypeScript 7 section of the extension's README): the `contentMappers` registration in its tsconfig, `@sveltejs/ts-content-mapper` in its own `node_modules` (e.g. a link to `packages/typescript-content-mapper` to test local changes) and TypeScript 7.1 installed. The TypeScript 7 server is the harness's nightly.

## Environment

-   Linux without a display: `xvfb-run -a pnpm e2e`. WSLg works as is.
-   Running from a VS Code terminal is fine; the harness installs the TypeScript 7 extension into its own extensions dir.
-   The `typing` probe simulates keystrokes, which needs a focused VS Code window. If the window doesn't get focus (e.g. under WSLg while you work in another window), the probe reports `INFO … skipped`. The `tagCompletion` probes cover the same completions without keystrokes.
-   The `features` and `lifecycle` runners edit fixture files on disk and restore them when they're done. If a run is killed (or times out), check `git status fixtures` afterwards.

## How it works

-   `scripts/run.mjs` checks that the packages are built, links the fixtures, writes a fresh VS Code profile (`.cache/user-data-<suite>`: `js/ts.experimental.useTsgo`, `js/ts.contentMappers.enabled`, `js/ts.tsdk.path` pointing at the nightly, inlay hints on, plus the suite's `settings`), downloads VS Code (unless `VSCODE_EXECUTABLE_PATH` is set), installs the pinned TypeScript 7 extension and starts VS Code with the suite's runner as `--extensionTestsPath`. Suite configuration is passed to the runner as `E2E_*` env variables.
-   The runners (`runner/*.cjs`) run inside the extension host. Before the Svelte extension activates they register a spy middleware with the TypeScript 7 extension (`registerLspMiddleware`, see `runner/utils.cjs`). Middleware runs in registration order, so the spy records TypeScript 7's raw responses before the Svelte middleware changes them.
-   The `fixtures` suite's runner only records; `scripts/expectations.mjs` evaluates the results afterwards. The other runners record `{ id, ok, detail }` checks themselves.
-   The fixtures aren't workspace packages and have no install of their own. Their `node_modules` are symlinks, created on `pnpm install` and before every run (`linkFixtures` in `scripts/paths.mjs`): the mapper to `packages/typescript-content-mapper` (TypeScript 7 only loads content mappers from inside the open workspace folder, so it has to be in each fixture), `svelte` to this package's Svelte 5, and `typescript` to the TypeScript 7 server's package (the mapper parses with the project's TypeScript; follows `TSDK`). As workspace packages they'd each depend on a TypeScript 7 `typescript`, and `fixtures/hoisted` needs its mapper outside the opened folder.

## Adding tests

-   `fixtures` suite: add a file to `fixtures/basic/src` (and to `FILES` in `runner/fixtures.cjs` if it has to be open), add a probe to one of the groups in `runner/fixtures.cjs` and an expectation to `scripts/expectations.mjs`. Probes find positions by text (`positionOf(doc, needle, delta)`) instead of line/column, so fixture edits don't break them. An expectation returns `true`, `false` or a failure message; mark known TypeScript 7 gaps with `info: true`.
-   Other suites: call `check(id, ok, detail)` in the runner.

## Manual testing

The launch config "Run VS Code Extension with TypeScript 7 (e2e fixture)" opens `fixtures/basic` with the Svelte extension as a development extension. It needs the setup above and the TypeScript 7 extension (`TypeScriptTeam.native-preview` 1.0.2 or newer) installed in your VS Code. The fixture's `.vscode/settings.json` turns on TypeScript 7 mode and points `js/ts.tsdk.path` at the nightly: confirm the TypeScript 7 extension's "use workspace version" prompt once, or set `js/ts.tsdk.path` in your user settings.

## Talking to the TypeScript 7 server directly

`scripts/lsp-dump.mjs` starts the nightly's language server with content mappers enabled, without VS Code, sends a list of requests and prints the raw responses as JSON. Useful to check what TypeScript 7 itself returns for a Svelte file.

```sh
pnpm lsp-dump fixtures/basic requests.json
```

```json
[
    { "file": "src/Diag.svelte", "method": "textDocument/hover", "line": 5, "character": 5 },
    { "method": "$sleep", "ms": 1000 },
    { "file": "src/Diag.svelte", "method": "textDocument/diagnostic" }
]
```

`line`/`character` (0-based) become `params.position`, `extra` is merged into the params. `$sleep` waits (e.g. for TypeScript 7's auto-import registry), `{ "method": "$resolve", "label": "x", "patch": {} }` resolves item `x` of the previous completion result. `LOG_SERVER=1` prints the server's output, `LOG_CONFIG=1` its configuration requests.

## Updating the pins

-   TypeScript 7 nightly: `typescript-next` in `package.json`; keep it in sync with the `@typescript/native` devDependency of the packages. Then `pnpm install` in the repo root.
-   Svelte: keep the `svelte` range compatible with the packages' so the workspace has a single Svelte version. A second one could change which Svelte pnpm hoists for the other packages' tests.
-   TypeScript 7 extension: `tsExtension` in `scripts/paths.mjs`.
-   VS Code: the latest stable by default, `--vscode <version>` to pin one.
