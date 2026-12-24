# Changelog

## 0.7.69

### Patch Changes

-   fix: ignore `@component` comments containing `*/` so they don't hide unrelated type errors ([#3310](https://github.com/sveltejs/language-tools/pull/3310))

-   fix: hide the generated parameter name hint on attachments ([#3316](https://github.com/sveltejs/language-tools/pull/3316))

## 0.7.68

### Patch Changes

-   fix: include the required shims in declaration mode, preserve authored syntax error locations and quote non-identifier slot props ([#3335](https://github.com/sveltejs/language-tools/pull/3335))

-   fix: hoist `@import` jsdoc statements ([#3325](https://github.com/sveltejs/language-tools/pull/3325))

## 0.7.67

### Patch Changes

-   fix: stop organize imports and auto-imports from breaking scripts without semicolons ([#3296](https://github.com/sveltejs/language-tools/pull/3296))

## 0.7.66

### Patch Changes

-   fix: unwrap nested type assertions in `bind:` directives ([#3282](https://github.com/sveltejs/language-tools/pull/3282))

## 0.7.65

### Patch Changes

-   feat: provide dts source mappings in content mapper mode ([#3246](https://github.com/sveltejs/language-tools/pull/3246))

-   fix: adjust transformation for import statement completion ([#3273](https://github.com/sveltejs/language-tools/pull/3273))

-   fix: deduplicate component names only when necessary, also for dts generation ([#3265](https://github.com/sveltejs/language-tools/pull/3265))

-   fix: correct TypeScript output for each blocks with object type annotations. ([#3256](https://github.com/sveltejs/language-tools/pull/3256))

-   fix: improve diagnostics mapping for bind/transition directive ([#3213](https://github.com/sveltejs/language-tools/pull/3213))

-   feat: support tsrs ([#3214](https://github.com/sveltejs/language-tools/pull/3214))

-   fix: don't split emoji in content mapper span maps ([#3209](https://github.com/sveltejs/language-tools/pull/3209))

-   fix: support SvelteKit's `QUERY` handler in `+server` files ([#3239](https://github.com/sveltejs/language-tools/pull/3239))

-   chore: support `--isolatedDeclarations` in content mapper mode ([#3259](https://github.com/sveltejs/language-tools/pull/3259))

## 0.7.64

### Patch Changes

-   feat: better content-mapper support ([#3192](https://github.com/sveltejs/language-tools/pull/3192))

-   feat: experimental typescript 7 content mapper support ([#3111](https://github.com/sveltejs/language-tools/pull/3111))

-   feat: tsgo entry point that requires TS 7.1 ([#3196](https://github.com/sveltejs/language-tools/pull/3196))

## 0.7.63

### Patch Changes

-   fix: point component declaration maps to the original `.svelte` file instead of a non-existent `.svelte.ts` file ([#3173](https://github.com/sveltejs/language-tools/pull/3173))

## 0.7.62

### Patch Changes

-   perf: skip type-checking in `emitDts` ([#3130](https://github.com/sveltejs/language-tools/pull/3130))

-   fix: ignore `noEmitOnError` and `isolatedDeclarations` in `emitDts` ([#3129](https://github.com/sveltejs/language-tools/pull/3129))

-   perf: use a module resolution cache in emitDts, avoiding a full module resolution walk for every import of every file in the program ([#3093](https://github.com/sveltejs/language-tools/pull/3093))

-   fix: recognise the real `<script>` and `<style>` start tags when a matching token also appears inside the other tag ([#3079](https://github.com/sveltejs/language-tools/pull/3079))

-   fix: don't hide $props type argument error ([#3126](https://github.com/sveltejs/language-tools/pull/3126))

## 0.7.61

### Patch Changes

-   fix: handle SvelteKit 3 changed imports for zero types feature ([#3106](https://github.com/sveltejs/language-tools/pull/3106))

## 0.7.60

### Patch Changes

-   fix: remove type dependency on `magic-string` ([#3101](https://github.com/sveltejs/language-tools/pull/3101))

## 0.7.59

### Patch Changes

-   fix: throw a friendly error for TypeScript 7 stable ([#3073](https://github.com/sveltejs/language-tools/pull/3073))

## 0.7.58

### Patch Changes

-   feat: zero-config `+error.svelte` props ([#3076](https://github.com/sveltejs/language-tools/pull/3076))

## 0.7.57

### Patch Changes

-   fix: don't crash on array binding holes in destructured exports (e.g. `export let { d: [a, , c] } = obj`) ([#3058](https://github.com/sveltejs/language-tools/pull/3058))

## 0.7.56

### Patch Changes

-   fix: properly handle props with the name `slot` inside Svelte 5 snippets ([#3030](https://github.com/sveltejs/language-tools/pull/3030))

-   fix: take into account component references when calculating snippet hoistabilty ([#3032](https://github.com/sveltejs/language-tools/pull/3032))

-   fix: use local name for marking bindable props used ([#3017](https://github.com/sveltejs/language-tools/pull/3017))

-   feat: support Svelte 5 declaration tags ([#3033](https://github.com/sveltejs/language-tools/pull/3033))

-   fix: drop declarations emitted outside declarationDir ([#2965](https://github.com/sveltejs/language-tools/pull/2965))

## 0.7.55

### Patch Changes

-   feat: typescript 6.0 support ([#2985](https://github.com/sveltejs/language-tools/pull/2985))

## 0.7.54

### Patch Changes

-   fix: hoist self-referenced props interface ([#2998](https://github.com/sveltejs/language-tools/pull/2998))

## 0.7.53

### Patch Changes

-   fix: prevent error with escape sequence in attribute ([#2968](https://github.com/sveltejs/language-tools/pull/2968))

## 0.7.52

### Patch Changes

-   fix: use Promise<Response> for async kit handler return types ([#2966](https://github.com/sveltejs/language-tools/pull/2966))

## 0.7.51

### Patch Changes

-   fix: respect `@ts-ignore` etc comments within tags ([#2950](https://github.com/sveltejs/language-tools/pull/2950))

## 0.7.50

### Patch Changes

-   fix: detect existing JSDoc `@satisfies` to prevent duplicate injection ([#2946](https://github.com/sveltejs/language-tools/pull/2946))

## 0.7.49

### Patch Changes

-   fix: handle relative imports reaching outside working directory when using `--incremental/--tsgo` flags ([#2942](https://github.com/sveltejs/language-tools/pull/2942))

-   fix: support SvelteKit zero types in svelte-check --incremental ([#2939](https://github.com/sveltejs/language-tools/pull/2939))

## 0.7.48

### Patch Changes

-   chore: add option to output pure jsdoc-based JS files ([#2932](https://github.com/sveltejs/language-tools/pull/2932))

## 0.7.47

### Patch Changes

-   fix: don't hoist type/snippet referencing $store ([#2926](https://github.com/sveltejs/language-tools/pull/2926))

## 0.7.46

### Patch Changes

-   fix: ensure await-block type is preserved in the latest Svelte version ([#2895](https://github.com/sveltejs/language-tools/pull/2895))

## 0.7.45

### Patch Changes

-   fix: allow `undefined` and `null` values for `#each` in Svelte 5 ([#2863](https://github.com/sveltejs/language-tools/pull/2863))

## 0.7.44

### Patch Changes

-   chore(deps): Replace `pascal-case` with `scule` ([#2842](https://github.com/sveltejs/language-tools/pull/2842))

-   fix: properly handle `runes={false}` in `<svelte:options>` ([#2847](https://github.com/sveltejs/language-tools/pull/2847))

## 0.7.43

### Patch Changes

-   fix: respect moduleResolution setting in emitDts ([#2845](https://github.com/sveltejs/language-tools/pull/2845))

See https://github.com/sveltejs/language-tools/releases for older release notes
