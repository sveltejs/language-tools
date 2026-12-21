Monorepo with a hoisted `node_modules` (linked by `scripts/paths.mjs`). The `hoisted` suite opens
only `packages/app`, so TypeScript 7 refuses to load the content mapper (TS18124).
