# @sveltejs/ts-content-mapper

## 0.2.2

### Patch Changes

-   fix: include the required shims in declaration mode, preserve authored syntax error locations and quote non-identifier slot props ([#3335](https://github.com/sveltejs/language-tools/pull/3335))

-   perf: reuse cached Svelte transformations across `svelte-check --tsgo --incremental` runs ([#3319](https://github.com/sveltejs/language-tools/pull/3319))

## 0.2.1

### Patch Changes

-   fix: better surface svelte-check fatal errors in content mapper mode ([#3293](https://github.com/sveltejs/language-tools/pull/3293))

-   fix: report template errors in `dts` mode and TypeScript 7 svelte-check instead of recovering invalid templates ([#3284](https://github.com/sveltejs/language-tools/pull/3284))

## 0.2.0

### Minor Changes

-   breaking: no longer depend on `typescript`. Scripts are parsed with the project's TypeScript 7.1+ ([#3215](https://github.com/sveltejs/language-tools/pull/3215))

### Patch Changes

-   feat: pick up changes to `svelte.config.*`/`vite.config.*` without a restart, support `compilerOptions.customElement` as a function, and declare the default `extensions` in the manifest, so a registration can omit them ([#3215](https://github.com/sveltejs/language-tools/pull/3215))

-   feat: support tsrs ([#3214](https://github.com/sveltejs/language-tools/pull/3214))

-   feat: provide option to use dts mode ([#3246](https://github.com/sveltejs/language-tools/pull/3246))

## 0.1.1

### Patch Changes

-   feat: better content-mapper support ([#3192](https://github.com/sveltejs/language-tools/pull/3192))
