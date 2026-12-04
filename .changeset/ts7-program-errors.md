---
'svelte-check': patch
'svelte-language-server': patch
---

fix: with TypeScript 7, report program-wide and global errors (like a referenced project without `composite`) as errors, like `tsc`
