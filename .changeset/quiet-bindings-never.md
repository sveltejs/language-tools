---
'svelte2tsx': patch
---

fix: don't report a constraint error for generics whose constraint is `never` when instantiated with `any`
