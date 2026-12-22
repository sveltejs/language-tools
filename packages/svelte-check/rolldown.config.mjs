import { defineConfig } from 'rolldown';
import pkg from './package.json' with { type: 'json' };

// TODO: Once the CLI and language server share a standalone diagnostics package,
// drop Rolldown and compile with tsc. For now, bundle just the parts of the server
// we use so installing svelte-check doesn't pull in the server and its TypeScript peer.
export default defineConfig({
    input: 'src/index.ts',
    platform: 'node',
    // Use the ESM builds of the VS Code language services instead of their UMD wrappers.
    resolve: { mainFields: ['module', 'main'] },
    transform: { target: 'node24' },
    external: [
        ...Object.keys(pkg.dependencies),
        'svelte',
        'svelte/compiler',
        'typescript',
        '../../package.json'
    ],
    output: { format: 'cjs', file: 'dist/src/index.js', codeSplitting: false }
});
