# Changelog

## 0.3.56

### Patch Changes

-   fix: gracefully handle missing ambient Svelte module declaration ([#3297](https://github.com/sveltejs/language-tools/pull/3297))

## 0.3.55

### Patch Changes

-   fix: add peerDependency on typescript ([`90785ca`](https://github.com/sveltejs/language-tools/commit/90785ca10a99774b1d0140fd68e06922ca074a60))

## 0.3.54

### Patch Changes

-   fix: scan the project once per burst of `.svelte` file changes instead of once per file ([#3223](https://github.com/sveltejs/language-tools/pull/3223))

-   fix: support SvelteKit's `QUERY` handler in `+server` files ([#3239](https://github.com/sveltejs/language-tools/pull/3239))

## 0.3.53

### Patch Changes

-   fix: don't load the project's Svelte compiler while the TypeScript plugin is disabled ([#3230](https://github.com/sveltejs/language-tools/pull/3230))

## 0.3.52

### Patch Changes

-   fix: prevent incorrect $types imports being injected when moving +page.svelte files ([#3010](https://github.com/sveltejs/language-tools/pull/3010))

-   Updated dependencies [[`8b103ba`](https://github.com/sveltejs/language-tools/commit/8b103bab7a8234397a8d4b88f75c88514354b5c5)]:
    -   svelte2tsx@0.7.54

## 0.3.51

### Patch Changes

-   perf: various optimization with ast walk ([#2969](https://github.com/sveltejs/language-tools/pull/2969))

-   Updated dependencies [[`5b9a4ac`](https://github.com/sveltejs/language-tools/commit/5b9a4ac9f5949f709667d43a16766475bc5a63d8)]:
    -   svelte2tsx@0.7.53

See https://github.com/sveltejs/language-tools/releases
