import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const e2eRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(e2eRoot, '..');
const require = createRequire(import.meta.url);

export const paths = {
    e2eRoot,
    repoRoot,
    cache: path.join(e2eRoot, '.cache'),
    results: path.join(e2eRoot, '.results'),
    runners: path.join(e2eRoot, 'runner'),
    fixtures: path.join(e2eRoot, 'fixtures'),
    svelteExtension: path.join(repoRoot, 'packages', 'svelte-vscode'),
    contentMapper: path.join(repoRoot, 'packages', 'typescript-content-mapper')
};

/**
 * The TS7 VS Code extension from the marketplace, installed into the harness's extensions dir by
 * run.mjs. Pinned so runs are reproducible. 1.0.2 is the first release with `registerLspMiddleware`
 * and `onLanguageServerInitialized(sdk)`.
 */
export const tsExtension = { id: 'TypeScriptTeam.native-preview', version: '1.0.2' };

/**
 * The TypeScript 7 package used as the language server (`js/ts.tsdk.path`).
 * Defaults to the `typescript-next` devDependency. The real path is needed so that the
 * extension finds the platform package (`@typescript/typescript-<platform>-<arch>`) next to it.
 */
export function getTsdkPath() {
    if (process.env.TSDK) {
        return path.resolve(process.env.TSDK);
    }
    return fs.realpathSync(path.dirname(require.resolve('typescript-next/package.json')));
}

/** The `tsc` executable of the TypeScript 7 package */
export async function getTscExecutable() {
    const tsdk = getTsdkPath();
    const { default: getExePath } = await import(
        pathToFileURL(path.join(tsdk, 'lib', 'getExePath.js')).href
    );
    const [fsModule, moduleModule, pathModule, urlModule] = await Promise.all([
        import('node:fs'),
        import('node:module'),
        import('node:path'),
        import('node:url')
    ]);
    return getExePath({ fs: fsModule, module: moduleModule, path: pathModule, url: urlModule });
}

/**
 * Fixtures aren't workspace packages (see README.md). Their node_modules are symlinks instead:
 * - `@sveltejs/ts-content-mapper` -> packages/typescript-content-mapper (the local build). TS7 only
 *   loads content mappers from inside the open workspace (it checks the unresolved symlink path),
 *   so the mapper has to be linked into each fixture.
 * - `svelte` -> the `svelte` devDependency of this package
 * - `typescript` -> the TypeScript 7.1 package the TS7 server runs (`getTsdkPath`), as in a TS7
 *   project: the mapper parses with the project's TypeScript 7.1 (without one it would find the
 *   repo root's TypeScript 6 and refuse to transform)
 *
 * Runs on install (scripts/link-fixtures.mjs) and before every run.
 */
export function linkFixtures() {
    const svelte = fs.realpathSync(path.dirname(require.resolve('svelte/package.json')));
    for (const fixture of fs.readdirSync(paths.fixtures)) {
        const nodeModules = path.join(paths.fixtures, fixture, 'node_modules');
        link(path.join(nodeModules, '@sveltejs', 'ts-content-mapper'), paths.contentMapper);
        link(path.join(nodeModules, 'svelte'), svelte);
        link(path.join(nodeModules, 'typescript'), getTsdkPath());
    }
}

function link(from, to) {
    fs.mkdirSync(path.dirname(from), { recursive: true });
    try {
        if (fs.realpathSync(from) === fs.realpathSync(to)) {
            return;
        }
    } catch {
        // doesn't exist yet
    }
    fs.rmSync(from, { recursive: true, force: true });
    fs.symlinkSync(to, from, 'junction');
}
