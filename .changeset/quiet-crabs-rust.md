---
'svelte-check': patch
---

feat: support tsrs as TypeScript 7: svelte-check uses its TypeScript 7 support with tsrs 7.1 automatically when there's no TypeScript 5 or 6 (`--experimental-ts7` next to TypeScript 5 or 6), and accepts tsrs for `--tsgo` and `--tsgo-experimental-api`
