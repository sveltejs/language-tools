# @sveltejs/load-config

## 0.2.5

### Patch Changes

-   fix: respect `traverse` regardless of lookup order and share config evaluation across sibling directories ([#3345](https://github.com/sveltejs/language-tools/pull/3345))

## 0.2.4

### Patch Changes

-   fix: `version` option to load a `svelte.config` again after it changed on disk ([#3217](https://github.com/sveltejs/language-tools/pull/3217))

-   fix: load the Svelte config through `vite-plus` when `vite` can't be resolved from the project ([#3206](https://github.com/sveltejs/language-tools/pull/3206))

-   fix: use `build` instead of `serve` when loading Vite config ([#3217](https://github.com/sveltejs/language-tools/pull/3217))

## 0.2.3

### Patch Changes

-   fix: handle chdir throwing ([#3103](https://github.com/sveltejs/language-tools/pull/3103))

## 0.2.2

### Patch Changes

-   fix: don't double-nest kit options when loading from a vite config ([#3097](https://github.com/sveltejs/language-tools/pull/3097))

## 0.2.1

### Patch Changes

-   fix: ensure config loading happens sequentially ([#3084](https://github.com/sveltejs/language-tools/pull/3084))

## 0.2.0

### Minor Changes

-   feat: make it possible to pass a config file path directly ([#3066](https://github.com/sveltejs/language-tools/pull/3066))

### Patch Changes

-   fix: load esm version of Vite ([#3065](https://github.com/sveltejs/language-tools/pull/3065))

## 0.1.1

### Patch Changes

-   fix: adjust paths in PKG.json ([#3046](https://github.com/sveltejs/language-tools/pull/3046))
