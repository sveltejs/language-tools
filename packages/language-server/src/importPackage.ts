import { dirname, resolve } from 'path';
import * as prettier from 'prettier';
import * as svelte from 'svelte/compiler';
import { Logger } from './logger';

/**
 * Whether or not the current workspace can be trusted.
 * TODO rework this to a class which depends on the LsConfigManager
 * and inject that class into all places where it's needed (Document etc.)
 */
let isTrusted = true;

export function setIsTrusted(_isTrusted: boolean) {
    isTrusted = _isTrusted;
    svelteByPath?.clear();
}

/** Svelte compilers by the path they were resolved from, see `cacheSvelteImports` */
let svelteByPath: Map<string, typeof svelte> | undefined;

/**
 * From now on, resolve the Svelte compiler once per path (`Document` passes its directory).
 * Node.js doesn't cache resolutions of packages with `exports` like `svelte`, so each one walks
 * up the directory tree. For checks of many files (svelte-check). A long-running server
 * shouldn't: it would keep using a Svelte that was since reinstalled at another location.
 */
export function cacheSvelteImports(): void {
    svelteByPath ??= new Map();
}

/**
 * This function encapsulates the require call in one place
 * so we can replace its content inside rollup builds
 * so it's not transformed.
 */
function dynamicRequire(dynamicFileToRequire: string): any {
    // prettier-ignore
    return require(dynamicFileToRequire);
}

export function getPackageInfo(packageName: string, fromPath: string, use_fallback = true) {
    const paths: string[] = [];
    if (isTrusted) {
        paths.push(fromPath);
    }
    if (use_fallback) {
        paths.push(__dirname);
    }

    const packageJSONPath = require.resolve(`${packageName}/package.json`, {
        paths
    });
    const { version } = dynamicRequire(packageJSONPath);
    const [major, minor, patch] = version.split('.');

    return {
        path: dirname(packageJSONPath),
        version: {
            full: version,
            major: Number(major),
            minor: Number(minor),
            patch: Number(patch)
        }
    };
}

export function importPrettier(fromPath: string): typeof prettier {
    const pkg = getPackageInfo('prettier', fromPath);
    const main = resolve(pkg.path);
    Logger.debug('Using Prettier v' + pkg.version.full, 'from', main);
    return dynamicRequire(main);
}

export function importSvelte(fromPath: string): typeof svelte {
    const cached = svelteByPath?.get(fromPath);
    if (cached) {
        return cached;
    }
    const pkg = getPackageInfo('svelte', fromPath);
    const main = resolve(pkg.path, 'compiler');
    Logger.debug('Using Svelte v' + pkg.version.full, 'from', main);
    const compiler = dynamicRequire(pkg.version.major === 4 ? main + '.cjs' : main);
    svelteByPath?.set(fromPath, compiler);
    return compiler;
}

/** Can throw because no fallback guaranteed */
export function importSveltePreprocess(fromPath: string): any {
    const pkg = getPackageInfo(
        'svelte-preprocess',
        fromPath,
        false // svelte-language-server doesn't have a dependency on svelte-preprocess so we can't provide a fallback
    );
    const main = resolve(pkg.path);
    Logger.debug('Using svelte-preprocess v' + pkg.version.full, 'from', main);
    return dynamicRequire(main);
}
