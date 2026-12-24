# Changelog

## 4.8.3

### Patch Changes

-   fix: keep checking all project files in `svelte-check` above the editor size limit ([#3360](https://github.com/sveltejs/language-tools/pull/3360))

-   fix: ignore `@component` comments containing `*/` so they don't hide unrelated type errors ([#3310](https://github.com/sveltejs/language-tools/pull/3310))

## 4.8.2

### Patch Changes

-   perf: reuse cached Svelte transformations across `svelte-check --tsgo --incremental` runs ([#3319](https://github.com/sveltejs/language-tools/pull/3319))

## 4.8.1

### Patch Changes

-   fix: better surface svelte-check fatal errors in content mapper mode ([#3293](https://github.com/sveltejs/language-tools/pull/3293))

-   fix: better approach to finding ambient Svelte declarations to blank ([#3292](https://github.com/sveltejs/language-tools/pull/3292))

-   fix: report template errors in `dts` mode and TypeScript 7 svelte-check instead of recovering invalid templates ([#3284](https://github.com/sveltejs/language-tools/pull/3284))

-   fix: unwrap nested type assertions in `bind:` directives ([#3282](https://github.com/sveltejs/language-tools/pull/3282))

-   fix: exit after flushing output even when preprocessors such as `sass-embedded` keep the process alive ([#3289](https://github.com/sveltejs/language-tools/pull/3289))

## 4.8.0

### Minor Changes

-   feat: experimental TypeScript 7.1 support in svelte-check ([#3219](https://github.com/sveltejs/language-tools/pull/3219))

### Patch Changes

-   fix: use the Svelte config above a vite config without a Svelte plugin instead of reporting an error ([#3242](https://github.com/sveltejs/language-tools/pull/3242))

-   feat: support tsrs as TypeScript 7: svelte-check uses its TypeScript 7 support with tsrs 7.1 automatically when there's no TypeScript 5 or 6 (`--tsgo` next to TypeScript 5 or 6), and accepts tsrs for `--tsgo` and `--tsgo-experimental-api` ([#3214](https://github.com/sveltejs/language-tools/pull/3214))

-   fix: keep all piped output when running under Bun ([#3180](https://github.com/sveltejs/language-tools/pull/3180))

-   fix: with TypeScript 7, report program-wide and global errors (like a referenced project without `composite`) as errors, like `tsc` ([#3244](https://github.com/sveltejs/language-tools/pull/3244))

-   feat: with TypeScript 7, use the Svelte config of each TypeScript project (the one next to or above its tsconfig, or `--config`) instead of the one nearest to each Svelte file ([#3244](https://github.com/sveltejs/language-tools/pull/3244))

-   chore: support `--isolatedDeclarations` in content mapper mode ([#3259](https://github.com/sveltejs/language-tools/pull/3259))

## 4.7.9

### Patch Changes

-   fix: avoid repeating parsing in --tsgo/--incremental ([#3204](https://github.com/sveltejs/language-tools/pull/3204))

-   fix: report no input files in --tsgo-experimental-api ([#3205](https://github.com/sveltejs/language-tools/pull/3205))

-   fix: resolve `.svelte` files imported through package.json `imports` (e.g. `#lib/*`) with `--tsgo` / `--incremental` ([#3143](https://github.com/sveltejs/language-tools/pull/3143))

## 4.7.8

### Patch Changes

-   Preserve TypeScript files listed in `tsconfig.json` when running with `--tsgo`. ([#3146](https://github.com/sveltejs/language-tools/pull/3146))

-   fix: update --tsgo-experimental-api for typescript 7.1 ([#3168](https://github.com/sveltejs/language-tools/pull/3168))

-   Report a tsconfig parse error instead of an internal error on `--incremental` and `--tsgo` runs when the tsconfig path is not normalized. ([#3169](https://github.com/sveltejs/language-tools/pull/3169))

-   fix: type the exports of `src/hooks.server` with `--tsgo-experimental-api` ([#3154](https://github.com/sveltejs/language-tools/pull/3154))

## 4.7.7

### Patch Changes

-   fix: recognise modern CSS properties such as corner-shape by updating vscode-css-languageservice ([#3122](https://github.com/sveltejs/language-tools/pull/3122))

-   fix: recognise the real `<script>` and `<style>` start tags when a matching token also appears inside the other tag ([#3079](https://github.com/sveltejs/language-tools/pull/3079))

-   fix: resolve symlinked packages when importing their `.svelte` files, so their types are not duplicated ([#3119](https://github.com/sveltejs/language-tools/pull/3119))

-   fix: align default tsconfig "include" logic with tsc/tsserver ([#3110](https://github.com/sveltejs/language-tools/pull/3110))

-   fix: report a failed TypeScript compiler process and exit non-zero when a run fails ([#3133](https://github.com/sveltejs/language-tools/pull/3133))

-   fix: ignore the `.svelte-check` cache directory in `--watch` with `--tsgo` / `--incremental` ([#3128](https://github.com/sveltejs/language-tools/pull/3128))

-   fix: check all files with `--tsgo` / `--incremental` when the tsconfig has no `include` ([#3138](https://github.com/sveltejs/language-tools/pull/3138))

-   fix: disallow `--tsgo` together with `--tsgo-experimental-api` ([#3128](https://github.com/sveltejs/language-tools/pull/3128))

-   fix: type elements from Svelte's `svelte-html.d.ts` with `--tsgo` / `--incremental`, like the language server ([#3141](https://github.com/sveltejs/language-tools/pull/3141))

## 4.7.6

### Patch Changes

-   fix: don't log an error for vite configs without a Svelte plugin ([#3091](https://github.com/sveltejs/language-tools/pull/3091))

-   fix: handle SvelteKit 3 having its config merged at the top level ([#3104](https://github.com/sveltejs/language-tools/pull/3104))

## 4.7.5

### Patch Changes

-   fix: prevent silent error during start-up caused by unhandled promise ([#3096](https://github.com/sveltejs/language-tools/pull/3096))

-   Updated dependencies [[`1df53d8`](https://github.com/sveltejs/language-tools/commit/1df53d83049135e5789daf68416334a6f1b6b2c8)]:
    -   @sveltejs/load-config@0.2.2

## 4.7.4

### Patch Changes

-   fix: support TypeScript 7 Stable under npm alias ([#3073](https://github.com/sveltejs/language-tools/pull/3073))

## 4.7.3

### Patch Changes

-   feat: zero-config `+error.svelte` props ([#3076](https://github.com/sveltejs/language-tools/pull/3076))

## 4.7.2

### Patch Changes

-   fix: resolve tsgo bin path with package.json ([#3074](https://github.com/sveltejs/language-tools/pull/3074))

-   fix: report tsconfig errors in --tsgo-experimental-api ([#3070](https://github.com/sveltejs/language-tools/pull/3070))

## 4.7.1

### Patch Changes

-   fix: correctly parse --tsgo-experimental-api flag ([#3067](https://github.com/sveltejs/language-tools/pull/3067))

## 4.7.0

### Minor Changes

-   feat: add `--config` option ([#3066](https://github.com/sveltejs/language-tools/pull/3066))

-   feat: svelte-check tsgo support with experimental api ([#3036](https://github.com/sveltejs/language-tools/pull/3036))

### Patch Changes

-   fix: load esm version of Vite ([#3065](https://github.com/sveltejs/language-tools/pull/3065))

-   fix: stop excluding workspaces under dot-prefixed ancestors ([#3037](https://github.com/sveltejs/language-tools/pull/3037))

-   Updated dependencies [[`7a3464b`](https://github.com/sveltejs/language-tools/commit/7a3464b54b997c703d5b60cc6ab1ed74c49efffc), [`a2561fc`](https://github.com/sveltejs/language-tools/commit/a2561fc2c52bdcd0bad746261222196fd94d5396)]:
    -   @sveltejs/load-config@0.2.0

## 4.6.0

### Minor Changes

-   feat: support reading Svelte config from `vite.config.js/ts` ([#3031](https://github.com/sveltejs/language-tools/pull/3031))

### Patch Changes

-   Updated dependencies [[`151cf45`](https://github.com/sveltejs/language-tools/commit/151cf4593efb4cc3a88cd3c00d5a2f847ac345fe)]:
    -   @sveltejs/load-config@0.1.1

## 4.5.0

### Minor Changes

-   feat: support Svelte 5 declaration tags ([#3033](https://github.com/sveltejs/language-tools/pull/3033))

### Patch Changes

-   fix: properly handle props with the name `slot` inside Svelte 5 snippets ([#3030](https://github.com/sveltejs/language-tools/pull/3030))

-   feat: add support for svelte config ts/mts files ([#3009](https://github.com/sveltejs/language-tools/pull/3009))

## 4.4.8

### Patch Changes

-   feat: typescript 6.0 support ([#2985](https://github.com/sveltejs/language-tools/pull/2985))

## 4.4.7

### Patch Changes

-   fix: flush stdout/stderr before exit ([#3014](https://github.com/sveltejs/language-tools/pull/3014))

-   fix: report diagnostics in tsconfig.json ([#3005](https://github.com/sveltejs/language-tools/pull/3005))

## 4.4.6

### Patch Changes

-   fix: prevent config loading message in svelte-check --incremental ([#2974](https://github.com/sveltejs/language-tools/pull/2974))

-   fix: resolve svelte files with NodeNext in --incremental/tsgo ([#2990](https://github.com/sveltejs/language-tools/pull/2990))

-   perf: various optimization with ast walk ([#2969](https://github.com/sveltejs/language-tools/pull/2969))

-   fix: prevent error with escape sequence in attribute ([#2968](https://github.com/sveltejs/language-tools/pull/2968))

-   fix: typescript 6.0 compatibility ([#2988](https://github.com/sveltejs/language-tools/pull/2988))

## 4.4.5

### Patch Changes

-   fix: use Promise<Response> for async kit handler return types ([#2966](https://github.com/sveltejs/language-tools/pull/2966))

## 4.4.4

### Patch Changes

-   fix: more robust detection of `lang="ts"` attribute ([#2957](https://github.com/sveltejs/language-tools/pull/2957))

-   fix: pass filename to `warningFilter` ([#2959](https://github.com/sveltejs/language-tools/pull/2959))

-   fix: resolve svelte files under path alias in `--incremental/tsgo` mode ([#2955](https://github.com/sveltejs/language-tools/pull/2955))

## 4.4.3

### Patch Changes

-   fix: respect `@ts-ignore` etc comments within tags ([#2950](https://github.com/sveltejs/language-tools/pull/2950))

## 4.4.2

### Patch Changes

-   fix: resolve shims correctly in `--incremental/tsgo` mode ([`cd1ff2f`](https://github.com/sveltejs/language-tools/commit/cd1ff2f269f3401ad8a5924e208558de868a4f3c))

-   fix: include `references` in generated `tsconfig.json` in `--incremental/tsgo` mode ([`1990f74`](https://github.com/sveltejs/language-tools/commit/1990f7477de44740109e75a7755a92385c195374))

## 4.4.1

### Patch Changes

-   fix: handle relative imports reaching outside working directory when using `--incremental/--tsgo` flags ([#2942](https://github.com/sveltejs/language-tools/pull/2942))

-   fix: support SvelteKit zero types in svelte-check --incremental ([#2939](https://github.com/sveltejs/language-tools/pull/2939))

## 4.4.0

### Minor Changes

-   feat: provide `--incremental` and `--tsgo` flags ([#2932](https://github.com/sveltejs/language-tools/pull/2932))

### Patch Changes

-   fix: ignore Unix domain sockets in file watcher to prevent crashes ([#2931](https://github.com/sveltejs/language-tools/pull/2931))

-   fix: properly use machine output by default for Claude Code ([`e9f58d2`](https://github.com/sveltejs/language-tools/commit/e9f58d2379adf8dc4ea47b2fb3fad2797dd66f04))

## 4.3.6

### Patch Changes

-   fix: don't hoist type/snippet referencing $store ([#2926](https://github.com/sveltejs/language-tools/pull/2926))

## 4.3.5

### Patch Changes

-   fix: ensure await-block type is preserved in the latest Svelte version ([#2895](https://github.com/sveltejs/language-tools/pull/2895))

## 4.3.4

### Patch Changes

-   chore: use machine format when run by Claude Code ([#2870](https://github.com/sveltejs/language-tools/pull/2870))

## 4.3.3

### Patch Changes

-   fix: prevent file watcher issue ([#2859](https://github.com/sveltejs/language-tools/pull/2859))

-   fix: allow `undefined` and `null` values for `#each` in Svelte 5 ([#2863](https://github.com/sveltejs/language-tools/pull/2863))

-   perf: check if file content changed in tsconfig file watch ([#2859](https://github.com/sveltejs/language-tools/pull/2859))

## 4.3.2

### Patch Changes

-   perf: tweak some snapshot hot paths ([#2852](https://github.com/sveltejs/language-tools/pull/2852))

-   perf: more precise module cache invalidation ([#2853](https://github.com/sveltejs/language-tools/pull/2853))

-   fix: properly handle `runes={false}` in `<svelte:options>` ([#2847](https://github.com/sveltejs/language-tools/pull/2847))

See https://github.com/sveltejs/language-tools/releases
