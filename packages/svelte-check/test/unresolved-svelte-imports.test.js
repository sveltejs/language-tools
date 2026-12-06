// @ts-check
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, describe, it } = require('node:test');

if (!process.features?.typescript) {
    require('ts-node/register/transpile-only');
}

const {
    applyUnresolvedRelativeSvelteImports
} = require('../src/unresolvedRelativeSvelteImports.ts');

/** @type {string[]} */
const tempDirs = [];

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

/**
 * @param {Record<string, string>} files
 * @param {Array<{ sourceRel: string, outCode: string, isTsFile?: boolean }>} [svelteEntries]
 */
function setupWorkspace(files, svelteEntries = []) {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-3187-'));
    tempDirs.push(workspacePath);

    for (const [relPath, content] of Object.entries(files)) {
        const fullPath = path.join(workspacePath, relPath);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf-8');
    }

    const cacheDir = path.join(workspacePath, '.svelte-check');
    const emitDir = path.join(cacheDir, 'svelte');
    fs.mkdirSync(emitDir, { recursive: true });

    const entries = svelteEntries.map(({ sourceRel, outCode, isTsFile = true }) => {
        const sourcePath = path.join(workspacePath, sourceRel);
        const relNoExt = sourceRel.replace(/\.svelte$/, '');
        const ext = isTsFile ? 'ts' : 'js';
        const outPath = path.join(
            emitDir,
            path.dirname(relNoExt),
            `++${path.basename(relNoExt)}.svelte.${ext}`
        );
        const dtsPath = path.join(emitDir, `${relNoExt}.d.svelte.ts`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, outCode, 'utf-8');
        fs.writeFileSync(
            dtsPath,
            `export { default } from "./${path.basename(outPath)}";\nexport * from "./${path.basename(outPath)}";\n`,
            'utf-8'
        );
        return {
            sourcePath,
            outPath,
            dtsPath,
            mtimeMs: 1,
            size: outCode.length,
            isTsFile
        };
    });

    return {
        workspacePath,
        tsconfigPath: path.join(workspacePath, 'tsconfig.json'),
        emitResult: {
            cacheDir,
            emitDir,
            manifestPath: path.join(cacheDir, 'manifest.json'),
            entries,
            changedFiles: entries.map((e) => e.sourcePath),
            workspacePath,
            manifest: { version: 3, entries: {} }
        }
    };
}

const defaultTsconfig = JSON.stringify({
    compilerOptions: {
        target: 'ESNext',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true
    },
    include: ['src/**/*']
});

describe('applyUnresolvedRelativeSvelteImports', () => {
    it('reports TS2307 for non-existent relative .svelte imports in .svelte and .ts files', () => {
        const { tsconfigPath, emitResult } = setupWorkspace(
            {
                'tsconfig.json': defaultTsconfig,
                'node_modules/svelte/types/index.d.ts':
                    "declare module '*.svelte' {\n    const component: any;\n    export default component;\n}\n",
                'src/App.svelte':
                    '<script lang="ts">\n    import Missing from \'./DoesNotExist.svelte\';\n</script>\n<Missing />\n',
                'src/a.ts':
                    "import X from './DoesNotExist.svelte';\nexport { default as Y } from '../MissingRoot.svelte';\nexport default X;\n"
            },
            [
                {
                    sourceRel: 'src/App.svelte',
                    outCode:
                        '///<reference types="svelte" />\nimport Missing from \'./DoesNotExist.svelte\';\nfunction $$render() { Missing; }\nexport default class App {}\n'
                }
            ]
        );

        const result = applyUnresolvedRelativeSvelteImports([], emitResult, tsconfigPath);
        const simplified = result
            .map((d) => ({
                file: path.basename(d.filePath ?? ''),
                line: d.line,
                character: d.character,
                length: d.length,
                code: d.code,
                message: d.message
            }))
            .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

        assert.deepEqual(simplified, [
            {
                file: '++App.svelte.ts',
                line: 1,
                character: 20,
                length: 23,
                code: 2307,
                message:
                    "Cannot find module './DoesNotExist.svelte' or its corresponding type declarations."
            },
            {
                file: 'a.ts',
                line: 0,
                character: 14,
                length: 23,
                code: 2307,
                message:
                    "Cannot find module './DoesNotExist.svelte' or its corresponding type declarations."
            },
            {
                file: 'a.ts',
                line: 1,
                character: 29,
                length: 23,
                code: 2307,
                message:
                    "Cannot find module '../MissingRoot.svelte' or its corresponding type declarations."
            }
        ]);
    });

    it('passes existing relative .svelte components, sidecar declarations, rootDirs, and non-relative package imports', () => {
        const { tsconfigPath, emitResult } = setupWorkspace(
            {
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        target: 'ESNext',
                        module: 'ESNext',
                        moduleResolution: 'bundler',
                        rootDirs: ['src', 'generated'],
                        strict: true
                    },
                    include: ['src/**/*']
                }),
                'src/Exists.svelte': '<p>ok</p>\n',
                'src/Prebuilt.d.svelte.ts': 'export default class Prebuilt {}\n',
                'generated/FromRootDir.svelte': '<p>generated</p>\n',
                'src/App.svelte':
                    "<script lang=\"ts\">\n    import Exists from './Exists.svelte';\n    import Prebuilt from './Prebuilt.svelte';\n    import FromRootDir from './FromRootDir.svelte';\n    import Pkg from 'ui-lib/Button.svelte';\n    import Subpath from '#lib/Card.svelte';\n</script>\n",
                'src/index.ts':
                    "import Exists from './Exists.svelte';\nimport Prebuilt from './Prebuilt.svelte';\nimport FromRootDir from './FromRootDir.svelte';\nimport Pkg from 'ui-lib/Button.svelte';\nexport { Exists, Prebuilt, FromRootDir, Pkg };\n"
            },
            [
                {
                    sourceRel: 'src/Exists.svelte',
                    outCode: 'export default class Exists {}\n'
                },
                {
                    sourceRel: 'generated/FromRootDir.svelte',
                    outCode: 'export default class FromRootDir {}\n'
                },
                {
                    sourceRel: 'src/App.svelte',
                    outCode:
                        "import Exists from './Exists.svelte';\nimport Prebuilt from './Prebuilt.svelte';\nimport FromRootDir from './FromRootDir.svelte';\nimport Pkg from 'ui-lib/Button.svelte';\nimport Subpath from '#lib/Card.svelte';\nexport default class App {}\n"
                }
            ]
        );

        const result = applyUnresolvedRelativeSvelteImports([], emitResult, tsconfigPath);
        assert.deepEqual(result, []);
    });

    it('respects @ts-ignore, @ts-expect-error (dropping TS2578), checkJs, and project wildcard declarations', () => {
        const { workspacePath, tsconfigPath, emitResult } = setupWorkspace({
            'tsconfig.json': JSON.stringify({
                compilerOptions: {
                    target: 'ESNext',
                    module: 'ESNext',
                    moduleResolution: 'bundler',
                    allowJs: true,
                    checkJs: false,
                    strict: true
                },
                include: ['src/**/*']
            }),
            'src/suppressed.ts':
                "// @ts-ignore\nimport A from './MissingA.svelte';\n// @ts-expect-error\nimport B from './MissingB.svelte';\nexport { A, B };\n",
            'src/unchecked.js': "import C from './MissingC.svelte';\nexport default C;\n",
            'src/checked.js':
                "// @ts-check\nimport D from './MissingD.svelte';\nexport default D;\n"
        });

        const suppressedPath = path.join(workspacePath, 'src/suppressed.ts');
        const unusedExpectError = {
            filePath: suppressedPath,
            line: 2,
            character: 0,
            length: 19,
            severity: /** @type {1} */ (1),
            code: 2578,
            message: "Unused '@ts-expect-error' directive."
        };

        const result = applyUnresolvedRelativeSvelteImports(
            [unusedExpectError],
            emitResult,
            tsconfigPath
        );
        assert.equal(result.length, 1);
        assert.equal(path.basename(result[0].filePath ?? ''), 'checked.js');
        assert.equal(result[0].code, 2307);

        // Adding a project-level `declare module '*.svelte'` silences missing .svelte imports
        fs.writeFileSync(
            path.join(workspacePath, 'src/ambient.d.ts'),
            "declare module '*.svelte' {\n    const component: any;\n    export default component;\n}\n",
            'utf-8'
        );
        const withUserAmbient = applyUnresolvedRelativeSvelteImports([], emitResult, tsconfigPath);
        assert.deepEqual(withUserAmbient, []);
    });

    it('handles rewritten out-of-workspace specifiers, transitive files, and skips on syntax errors', () => {
        const { workspacePath, tsconfigPath, emitResult } = setupWorkspace(
            {
                'tsconfig.json': JSON.stringify({
                    compilerOptions: {
                        target: 'ESNext',
                        module: 'ESNext',
                        moduleResolution: 'bundler',
                        strict: true
                    },
                    files: ['./Index.svelte']
                }),
                'Index.svelte':
                    "<script lang=\"ts\">\n    import Outside from '../outside/Missing.svelte';\n    import { helper } from './sub/helper';\n</script>\n",
                'sub/helper.ts':
                    "import MissingSub from './MissingSub.svelte';\nexport const helper = MissingSub;\n",
                'unused/Ignored.svelte':
                    '<script lang="ts">\n    import Ignored from \'./NeverChecked.svelte\';\n</script>\n'
            },
            [
                {
                    sourceRel: 'Index.svelte',
                    outCode:
                        "import Outside from '../../../outside/Missing.svelte';\nimport { helper } from './sub/helper';\nexport default class Index {}\n"
                },
                {
                    sourceRel: 'unused/Ignored.svelte',
                    outCode:
                        "import Ignored from './NeverChecked.svelte';\nexport default class IgnoredComp {}\n"
                }
            ]
        );

        const result = applyUnresolvedRelativeSvelteImports([], emitResult, tsconfigPath);
        const messages = result.map((d) => d.message).sort();
        assert.deepEqual(messages, [
            "Cannot find module '../outside/Missing.svelte' or its corresponding type declarations.",
            "Cannot find module './MissingSub.svelte' or its corresponding type declarations."
        ]);

        const syntaxError = {
            filePath: path.join(workspacePath, 'sub/helper.ts'),
            line: 0,
            character: 0,
            length: 1,
            severity: /** @type {1} */ (1),
            code: 1005,
            message: "';' expected."
        };
        assert.deepEqual(
            applyUnresolvedRelativeSvelteImports([syntaxError], emitResult, tsconfigPath),
            [syntaxError]
        );
    });
});
