import { builtinModules } from 'node:module';
import typescript from '@rollup/plugin-typescript';
import commonjs from '@rollup/plugin-commonjs';
import resolve from '@rollup/plugin-node-resolve';
import json from '@rollup/plugin-json';
import replace from '@rollup/plugin-replace';
import cleanup from 'rollup-plugin-cleanup';

export default [
    {
        input: 'src/index.ts',
        output: [
            {
                sourcemap: false,
                format: 'cjs',
                file: 'dist/src/index.js',
                inlineDynamicImports: true
            }
        ],
        plugins: [
            replace({
                // This replace-step is a hacky workaround to not transform the dynamic
                // requires inside importPackage.ts of svelte-language-server in any way
                'return require(dynamicFileToRequire);': 'return "XXXXXXXXXXXXXXXXXXXXX";',
                delimiters: ['', '']
            }),
            resolve({ browser: false, preferBuiltins: true }),
            commonjs({
                ignore: ['typescript']
            }),
            json(),
            typescript(),
            replace({
                // This replace-step is a hacky workaround to not transform the dynamic
                // requires inside importPackage.ts of svelte-language-server in any way
                'return "XXXXXXXXXXXXXXXXXXXXX";': 'return require(dynamicFileToRequire);',
                delimiters: ['', '']
            }),
            cleanup({ comments: ['some', 'ts', 'ts3s'] })
        ],
        watch: {
            clearScreen: false
        },
        external: [
            ...builtinModules,
            // svelte-check dependencies that are system-dependent and should
            // be installed as dependencies through npm
            'ignore',
            'minimatch',
            'picocolors',
            'chokidar',
            // Dependencies of svelte-language-server
            // we don't want to bundle and instead require them as dependencies
            'typescript',
            'sade',
            '@sveltejs/load-config',
            'svelte',
            'svelte/compiler',
            '@jridgewell/trace-mapping'
            // import-fresh removed some time ago, no dependency uses it anymore.
            // if it creeps back in check if the dependency uses a version that
            // fixed https://github.com/sindresorhus/import-fresh/issues/18
        ]
    }
];
