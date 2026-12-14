---
'svelte-check': patch
---

fix: exit after flushing output even when preprocessors such as `sass-embedded` keep the process alive
