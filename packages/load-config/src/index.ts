import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL, URL } from 'node:url';

const VITE_CONFIG_EXTENSIONS = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'] as const;
const SVELTE_CONFIG_EXTENSIONS = ['js', 'cjs', 'mjs'] as const;
const SVELTE_CONFIG_TS_EXTENSIONS = ['ts', 'mts'] as const;

type ConfigSource = 'svelte' | 'vite';

interface SvelteConfig {
    compilerOptions?: Record<string, unknown>;
    preprocess?: unknown;
    extensions?: string[];
    /** NOTE: SvelteKit 3 has all at its config merged into the top level and this entry is deprecated so this may not exist anymore at some point */
    kit?: unknown;
    vitePlugin?: unknown;
    [key: string]: unknown;
}

interface LoadedConfig {
    config: SvelteConfig;
    configFilePath: string;
    configSource: ConfigSource;
}

interface FailedConfig {
    error: unknown;
    configFilePath: string;
    configSource: ConfigSource;
}

type LoadConfigResult = LoadedConfig | FailedConfig | undefined;

interface ViteModule {
    resolveConfig(
        inlineConfig: { root: string; configFile: string; logLevel?: string },
        command: 'build' | 'serve'
    ): Promise<{
        plugins: Array<{ name?: string; api?: { options?: SvelteConfig } }>;
    }>;
}

const cache = new Map<string, Promise<LoadConfigResult>>();

/**
 * This function encapsulates the import call in a way
 * that TypeScript does not transpile `import()`.
 * https://github.com/microsoft/TypeScript/issues/43329
 */
const dynamicImport = new Function('modulePath', 'return import(modulePath)') as (
    modulePath: URL | string
) => Promise<any>;

/**
 * Loads the Svelte configuration by searching for `vite.config` and `svelte.config` files.
 *
 * If `dirOrFile` is a file path, that config file is loaded directly.
 *
 * If `dirOrFile` is a directory and `traverse` is true, it starts from the provided directory and traverses up the directory tree until it finds a config or reaches the root.
 * Else it only checks the provided directory.
 *
 * `vite.config` with either vite-plugin-svelte or the SvelteKit plugin providing options is preferred over `svelte.config`.
 *
 * The results are cached to optimize subsequent calls.
 *
 * `version` is for reloading a config that may have changed on disk (pass something derived from
 * the contents of the config files): the result cache is bypassed, and a `svelte.config` is evaluated
 * again unless it was already imported with that version. ES modules are imported with the version in
 * the URL, CommonJS modules are removed from `require.cache` first. Every version of an ES module
 * stays in memory (Node has no way to unload it), and files a config imports are not evaluated again.
 * `vite.config`s are bundled again by Vite on every load anyway.
 */
export function loadConfig(
    dirOrFile: string,
    {
        traverse = true,
        clearCache = false,
        version
    }: { traverse?: boolean; clearCache?: boolean; version?: string } = {}
): Promise<LoadConfigResult> {
    const resolved = path.resolve(dirOrFile);
    if (version !== undefined) {
        return isFile(resolved)
            ? loadConfigFromFile(resolved, version)
            : loadConfigUncached(resolved, traverse, version);
    }

    if (clearCache) cache.clear();

    const cached = cache.get(resolved);
    if (cached) {
        return cached;
    }

    const loading = isFile(resolved)
        ? loadConfigFromFile(resolved)
        : loadConfigUncached(resolved, traverse);
    cache.set(resolved, loading);
    return loading;
}

function isFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

async function loadConfigFromFile(
    configFilePath: string,
    version?: string
): Promise<LoadConfigResult> {
    const basename = path.basename(configFilePath);
    const root = path.dirname(configFilePath);

    if (/^svelte\.config\./.test(basename)) {
        return (await loadSvelteConfig(configFilePath, version)) ?? undefined;
    }

    const viteResult = await loadSvelteConfigFromVite(root, configFilePath);
    if (viteResult !== undefined) {
        return viteResult;
    }

    return loadSvelteConfig(configFilePath, version);
}

async function loadConfigUncached(
    dir: string,
    traverse: boolean,
    version?: string
): Promise<LoadConfigResult> {
    let currentDir = dir;
    const dirs = [dir];

    while (true) {
        const result = await loadConfigFromDirectory(currentDir, version);
        if (result) {
            // with a `version`, nothing is cached (see `loadConfig`)
            if (version === undefined) {
                if (isLoadedConfig(result)) {
                    // Cache the loaded config for all traversed directories
                    for (const d of dirs) {
                        cache.set(d, Promise.resolve(result));
                    }
                } else {
                    cache.delete(dir);
                }
            }
            return result;
        }

        if (!traverse) {
            return undefined;
        }

        const parentDir = path.dirname(currentDir);
        if (parentDir === currentDir) {
            return undefined;
        }
        currentDir = parentDir;
        dirs.push(currentDir);
    }
}

async function loadConfigFromDirectory(dir: string, version?: string): Promise<LoadConfigResult> {
    const viteConfigPath = findConfigInDirectory(dir, 'vite.config', VITE_CONFIG_EXTENSIONS);
    let viteError: FailedConfig | undefined;

    if (viteConfigPath) {
        const result = await loadSvelteConfigFromVite(dir, viteConfigPath);
        if (isLoadedConfig(result)) {
            return result;
        }
        if (result?.error) {
            viteError = result;
        }
    }

    const svelteConfigPath = findConfigInDirectory(
        dir,
        'svelte.config',
        getSvelteConfigExtensions()
    );
    if (!svelteConfigPath) {
        return viteError;
    }

    return (await loadSvelteConfig(svelteConfigPath, version)) ?? viteError;
}

let resolving: Promise<void> | null = null;

async function loadSvelteConfigFromVite(
    root: string,
    configFilePath: string
): Promise<LoadConfigResult> {
    const vite = await tryImportVite(root);
    if (!vite) {
        return undefined;
    }

    // Make sure that only one Vite config is resolved at a time, to prevent race conditions with multiple
    // calls to `loadConfig` ending up with changing the process' current working directory mid-resolution.
    const previous = resolving;
    let resolve;
    resolving = new Promise((r) => (resolve = r));
    await previous;

    // Setting the cwd is only necessary for SvelteKit < 3, where the cwd was used to look up the svelte.config.js file.
    const changeBack = changeCwd(root);

    try {
        const resolved = await vite.resolveConfig(
            { root, configFile: configFilePath, logLevel: 'error' },
            'build'
        );
        const kitPlugin = resolved.plugins.find(
            (plugin) => plugin.name === 'vite-plugin-sveltekit-setup'
        );
        // `api.options` is already the split config shape with kit options under `kit`
        const kitOptions = kitPlugin?.api?.options;
        if (kitOptions) {
            return {
                config: kitOptions,
                configFilePath,
                configSource: 'vite'
            };
        }

        const sveltePlugin = resolved.plugins.find(
            (plugin) => plugin.name === 'vite-plugin-svelte:config'
        );
        const options = sveltePlugin?.api?.options;
        if (options) {
            return {
                config: options,
                configFilePath,
                configSource: 'vite'
            };
        }
    } catch (error) {
        return {
            error,
            configFilePath,
            configSource: 'vite'
        };
    } finally {
        changeBack();
        resolve!();
    }
}

function changeCwd(dir: string): () => void {
    const cwd = process.cwd();
    try {
        // May throw in e.g. workers, where changing the cwd is not allowed
        process.chdir(dir);
        return () => process.chdir(cwd);
    } catch {
        return () => {};
    }
}

const nodeRequire = createRequire(__filename);

/** The version each config file was last imported with (see `loadConfig`) */
const importedVersions = new Map<string, string>();

async function loadSvelteConfig(
    configFilePath: string,
    version?: string
): Promise<LoadConfigResult> {
    try {
        let url = pathToFileURL(configFilePath).href;
        if (version !== undefined) {
            url += `?v=${encodeURIComponent(version)}`;
            // Node's ESM loader evaluates CommonJS through `require.cache` (keyed by file name, so
            // the query doesn't help there)
            if (importedVersions.get(configFilePath) !== version) {
                delete nodeRequire.cache[configFilePath];
                importedVersions.set(configFilePath, version);
            }
        }
        const config = (await dynamicImport(url))?.default;
        if (!config) {
            throw new Error(
                'Missing exports in the config. Make sure to include "export default config" or "module.exports = config"'
            );
        }

        return {
            config,
            configFilePath,
            configSource: 'svelte'
        };
    } catch (error) {
        return {
            error,
            configFilePath,
            configSource: 'svelte'
        };
    }
}

async function tryImportVite(fromPath: string): Promise<ViteModule | undefined> {
    // Vite+ projects depend on `vite-plus` instead of `vite`, so `vite` can't be resolved
    // from the project. `vite-plus` re-exports the Vite API, `resolveConfig` included.
    for (const packageName of ['vite', 'vite-plus']) {
        const vite = await tryImportPackage(packageName, fromPath);
        if (vite) {
            return vite;
        }
    }
}

async function tryImportPackage(
    packageName: string,
    fromPath: string
): Promise<ViteModule | undefined> {
    try {
        const importPath = getPackageImportPath(packageName, fromPath);
        if (importPath) {
            return await dynamicImport(pathToFileURL(importPath).href);
        }
    } catch {
        // fall through to legacy import
    }

    return importPackageLegacy(packageName, fromPath);
}

function getPackageImportPath(packageName: string, fromPath: string): string | undefined {
    const pkgPath = require.resolve(`${packageName}/package.json`, { paths: [fromPath] });
    const pkgDir = path.dirname(pkgPath);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        exports?: Record<string, unknown>;
        module?: string;
        main?: string;
    };

    const entry = resolvePackageImportExport(pkg.exports?.['.']);
    if (entry) {
        return path.join(pkgDir, entry);
    }

    const fallback = pkg.module ?? pkg.main;
    return fallback ? path.join(pkgDir, fallback) : undefined;
}

function resolvePackageImportExport(exportEntry: unknown): string | undefined {
    if (typeof exportEntry === 'string') {
        return exportEntry;
    }

    if (!exportEntry || typeof exportEntry !== 'object') {
        return undefined;
    }

    const entry = exportEntry as Record<string, unknown>;
    const importEntry = entry.import;

    if (typeof importEntry === 'string') {
        return importEntry;
    }

    if (importEntry && typeof importEntry === 'object') {
        const defaultEntry = (importEntry as Record<string, unknown>).default;
        if (typeof defaultEntry === 'string') {
            return defaultEntry;
        }
    }

    if (typeof entry.default === 'string') {
        return entry.default;
    }

    return undefined;
}

async function importPackageLegacy(
    packageName: string,
    fromPath: string
): Promise<ViteModule | undefined> {
    try {
        const main = require.resolve(packageName, { paths: [fromPath] });
        // require.resolve will use the cjs version
        const prev = process.env.VITE_CJS_IGNORE_WARNING;
        process.env.VITE_CJS_IGNORE_WARNING = 'true';
        const result = await dynamicImport(pathToFileURL(main).href);
        process.env.VITE_CJS_IGNORE_WARNING = prev;
        return result;
    } catch {
        return undefined;
    }
}

function findConfigInDirectory(
    dir: string,
    basename: 'svelte.config' | 'vite.config',
    extensions: readonly string[]
): string | undefined {
    for (const extension of extensions) {
        const configPath = path.join(dir, `${basename}.${extension}`);
        if (fs.existsSync(configPath)) {
            return configPath;
        }
    }
}

function getSvelteConfigExtensions() {
    return process.features && 'typescript' in process.features && process.features.typescript
        ? [...SVELTE_CONFIG_EXTENSIONS, ...SVELTE_CONFIG_TS_EXTENSIONS]
        : SVELTE_CONFIG_EXTENSIONS;
}

function isLoadedConfig(result: LoadConfigResult): result is LoadedConfig {
    return !!result && 'config' in result;
}
