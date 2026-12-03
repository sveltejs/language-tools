import { Logger } from '../../logger';
import { loadConfig as loadConfigFromDirectory } from '@sveltejs/load-config';
import { normalizePath } from '../../utils';
// @ts-ignore
import { CompileOptions } from 'svelte/types/compiler/interfaces';
// @ts-ignore
import { PreprocessorGroup } from 'svelte/types/compiler/preprocess';
import { importSveltePreprocess } from '../../importPackage';
import { fdir } from 'fdir';
import _path from 'path';
import _fs from 'fs';
import { URL } from 'url';
import { FileMap, FileSet } from './fileCollection';

export type InternalPreprocessorGroup = PreprocessorGroup & {
    /**
     * svelte-preprocess has this since 4.x
     */
    defaultLanguages?: {
        markup?: string;
        script?: string;
        style?: string;
    };
};

export interface SvelteConfig {
    compilerOptions?: CompileOptions;
    preprocess?: InternalPreprocessorGroup | InternalPreprocessorGroup[];
    loadConfigError?: any;
    isFallbackConfig?: boolean;
    configSource?: 'svelte' | 'vite';
    files?: any;
}

export interface ExplicitConfigScope {
    configPath: string;
    /** Directory of the initial tsconfig or svelte-check workspace */
    rootDirectory: string;
}

type LoadConfigFromDirectoryFn = typeof loadConfigFromDirectory;

interface LoadedSvelteConfig {
    config: SvelteConfig;
    configFilePath: string;
}

const DEFAULT_OPTIONS: CompileOptions = {
    dev: true
};

const NO_GENERATE: CompileOptions = {
    generate: false
};

const SVELTE_CONFIG_EXTENSIONS = ['js', 'cjs', 'mjs'] as const;
const SVELTE_CONFIG_TS_EXTENSIONS = ['ts', 'mts'] as const;
const VITE_CONFIG_EXTENSIONS = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'] as const;

const configRegex =
    /\/(svelte\.config\.(js|ts|cjs|mjs|mts)|vite\.config\.(js|mjs|ts|cjs|mts|cts))$/;
const configRegexWithoutTs =
    /\/(svelte\.config\.(js|cjs|mjs)|vite\.config\.(js|mjs|ts|cjs|mts|cts))$/;

/**
 * Loads vite.config.* and svelte.config.{js,ts,cjs,mjs,mts} files. Provides both
 * a synchronous and asynchronous interface to get a config file
 * because snapshots need access to it synchronously.
 * This means that another instance (the ts service host on startup) should make
 * sure that all config files are loaded before snapshots are retrieved.
 * Asynchronousity is needed because we use the dynamic `import()` statement.
 */
export class ConfigLoader {
    private configFiles = new FileMap<SvelteConfig>();
    private configFilesAsync = new FileMap<Promise<SvelteConfig>>();
    /** The config files `loadAndCacheConfig` is loading, they're in `configFiles` when done */
    private loadingConfigFiles = new FileSet();
    private disabled = false;
    private disabledConfig?: SvelteConfig;
    private loadSvelteConfigTs: boolean;
    private explicitConfigScope?: ExplicitConfigScope;
    private fallbackWithoutTypeScript = false;

    constructor(
        private globSync: typeof fdir,
        private fs: Pick<typeof _fs, 'existsSync'>,
        private path: Pick<typeof _path, 'dirname' | 'relative' | 'join'>,
        processFeatures: (typeof process)['features'] & {
            typescript?: false | 'transform';
        },
        private loadFromDirectory: LoadConfigFromDirectoryFn
    ) {
        this.loadSvelteConfigTs =
            processFeatures && 'typescript' in processFeatures && !!processFeatures.typescript;
    }

    /**
     * Enable/disable loading of configs (for security reasons for example)
     */
    setDisabled(disabled: boolean): void {
        this.disabled = disabled;
    }

    /**
     * Keep TypeScript out of the automatic fallback preprocessing, used when there's no Svelte
     * config: svelte-preprocess doesn't transpile TypeScript, and the barebones TypeScript
     * preprocessor isn't used. For svelte-check on TypeScript 7, which has no JS compiler API (and
     * Svelte 5, which parses TypeScript itself).
     */
    setFallbackWithoutTypeScript(withoutTypeScript: boolean): void {
        this.fallbackWithoutTypeScript = withoutTypeScript;
    }

    /**
     * Config loading is disabled: don't search for config files, use the fallback right away.
     * Workspace packages are not resolved in that case either (see `importPackage.ts`),
     * so this is the built-in TypeScript-only preprocessor.
     */
    private getDisabledConfig(): SvelteConfig {
        return (this.disabledConfig ??= {
            ...this.useFallbackPreprocessor('', false, 'none'),
            compilerOptions: {
                ...DEFAULT_OPTIONS,
                ...NO_GENERATE
            },
            loadConfigError: new Error('Config loading is disabled')
        });
    }

    /**
     * Use a specific config file path instead of searching for standard config filenames.
     * Only applies within `rootDirectory` (the initial tsconfig/workspace being checked).
     */
    setExplicitConfigScope(scope: ExplicitConfigScope | undefined): void {
        this.explicitConfigScope = scope;
    }

    private isInExplicitConfigScope(fileOrDirPath: string): boolean {
        if (!this.explicitConfigScope) {
            return false;
        }

        const normalized = normalizePath(fileOrDirPath);
        const root = normalizePath(this.explicitConfigScope.rootDirectory);
        return normalized === root || normalized.startsWith(root + '/');
    }

    /**
     * Tries to load all `svelte.config.js` files below given directory
     * and the first one found inside/above that directory.
     *
     * @param directory Directory where to load the configs from
     */
    async loadConfigs(directory: string): Promise<void> {
        if (this.disabled) {
            return;
        }

        // TODO at some point we gotta find a good way to not do this anymore. Nowadays most if not all projects have one svelte.config/vite.config file at the root of the project,
        // no need to traverse each time when there's a tsconfig.json. Something like "if Svelte 5 && tsconfig.json found then don't?"
        const targetRegex = this.loadSvelteConfigTs ? configRegex : configRegexWithoutTs;
        Logger.log('Trying to load configs for', directory);

        try {
            if (this.explicitConfigScope && this.isInExplicitConfigScope(directory)) {
                await this.loadAndCacheConfig(this.explicitConfigScope.configPath, directory);
                return;
            }

            const pathResults = new this.globSync({})
                .withPathSeparator('/')
                .exclude((dirName) => {
                    return dirName === 'node_modules' || dirName.startsWith('.');
                })
                .filter((path, isDir) => {
                    return !isDir && targetRegex.test(path);
                })
                .withRelativePaths()
                .crawl(directory)
                .sync();

            const someConfigIsImmediateFileInDirectory =
                pathResults.length > 0 &&
                pathResults.some((res) => {
                    const dirname = this.path.dirname(res);
                    return !dirname || dirname === '.';
                });
            if (!someConfigIsImmediateFileInDirectory) {
                const configPathUpwards = this.searchConfigPathUpwards(directory);
                if (configPathUpwards) {
                    pathResults.push(this.path.relative(directory, configPathUpwards));
                }
            }
            if (pathResults.length === 0) {
                await this.addFallbackConfig(directory);
                return;
            }

            const promises = pathResults
                .map((pathResult) => this.path.join(directory, pathResult))
                .filter((pathResult) => {
                    const config = this.configFiles.get(pathResult);
                    return !config || config.loadConfigError;
                })
                .map(async (pathResult) => {
                    await this.loadAndCacheConfig(pathResult, directory);
                });
            await Promise.all(promises);
        } catch (e) {
            Logger.error(e);
        }
    }

    private async addFallbackConfig(directory: string) {
        const configPath = this.searchConfigPathUpwards(directory);
        if (configPath) {
            const loadedConfigPath = await this.loadAndCacheConfig(configPath, directory);
            const config = loadedConfigPath && this.configFiles.get(loadedConfigPath);
            if (config && !config.loadConfigError && !config.isFallbackConfig) {
                return;
            }
        }

        const fallback = this.useFallbackPreprocessor(
            directory,
            false,
            configPath && isViteConfigPath(configPath) ? 'vite-error' : 'none'
        );
        const path = this.path.join(directory, 'svelte.config.js');
        this.configFilesAsync.set(path, Promise.resolve(fallback));
        this.configFiles.set(path, fallback);
    }

    private searchConfigPathUpwards(path: string) {
        if (this.explicitConfigScope && this.isInExplicitConfigScope(path)) {
            return this.explicitConfigScope.configPath;
        }

        let currentDir = path;
        let nextDir = this.path.dirname(path);
        while (currentDir !== nextDir) {
            const configPath =
                findViteConfigInDirectory(this.fs, this.path, currentDir) ??
                findSvelteConfigInDirectory(
                    this.fs,
                    this.path,
                    currentDir,
                    this.loadSvelteConfigTs
                );
            if (configPath) {
                return configPath;
            }

            currentDir = nextDir;
            nextDir = this.path.dirname(currentDir);
        }
    }

    private async loadAndCacheConfig(configPath: string, directory: string): Promise<string> {
        const loadingConfig = this.configFilesAsync.get(configPath);
        if (loadingConfig) {
            await loadingConfig;
            return configPath;
        } else {
            const newConfig = this.loadConfig(configPath, directory);
            this.configFilesAsync.set(
                configPath,
                newConfig.then(({ config }) => config)
            );
            // Before the first `await`: a `getConfig` right after this started knows it's loading
            this.loadingConfigFiles.add(configPath);
            try {
                const { config, configFilePath } = await newConfig;
                this.configFiles.set(configFilePath, config);
                if (configFilePath !== configPath) {
                    this.configFiles.set(configPath, config);
                }
                return configFilePath;
            } finally {
                this.loadingConfigFiles.delete(configPath);
            }
        }
    }

    private async loadConfig(configPath: string, directory: string): Promise<LoadedSvelteConfig> {
        const configDirectory = this.path.dirname(configPath);

        if (this.disabled) {
            return {
                config: {
                    ...this.useFallbackPreprocessor(directory, true, getConfigSource(configPath)),
                    configSource: getConfigSource(configPath),
                    compilerOptions: {
                        ...DEFAULT_OPTIONS,
                        ...NO_GENERATE
                    },
                    loadConfigError: new Error('Config loading is disabled')
                },
                configFilePath: configPath
            };
        }

        const isExplicitConfig =
            !!this.explicitConfigScope &&
            configPath === this.explicitConfigScope.configPath &&
            this.isInExplicitConfigScope(directory);
        const result = await this.loadFromDirectory(
            isExplicitConfig ? configPath : configDirectory,
            { traverse: false }
        );

        if (result && 'config' in result) {
            const configSource = result.configSource;
            if ('kit' in result.config && !('prerender' in result.config)) {
                // SvelteKit 3 puts its options at the top level, SvelteKit < 3 inside `kit`,
                // so we need to normalize it.
                result.config = {
                    ...result.config,
                    ...(result.config.kit as any)
                };
            } else {
                // Accessing `kit` emits a warning in 3 so we delete it.
                delete result.config.kit;
            }

            const config: SvelteConfig = {
                ...(result.config as SvelteConfig),
                configSource,
                compilerOptions: {
                    ...DEFAULT_OPTIONS,
                    ...(result.config.compilerOptions as CompileOptions | undefined),
                    ...NO_GENERATE
                }
            };
            Logger.log('Loaded config at ', result.configFilePath);
            return {
                config,
                configFilePath: result.configFilePath
            };
        }

        const configSource = result?.configSource ?? getConfigSource(configPath);
        // A vite config that loads fine but has no Svelte plugin is not an error: in a monorepo
        // the crawler also visits packages that don't use Svelte at all. Only report loading
        // failures, which are the cases where `loadConfig` hands back an `error`.
        const loadFailed = result?.error !== undefined;
        const error =
            result?.error ??
            new Error(
                configSource === 'vite'
                    ? 'No Svelte configuration found in vite config. Is @sveltejs/vite-plugin-svelte configured?'
                    : 'No Svelte configuration found'
            );
        const errorConfigPath = result?.configFilePath ?? configPath;
        if (loadFailed) {
            Logger.error('Error while loading config at ', errorConfigPath);
            Logger.error(error);
        } else {
            Logger.log('No Svelte config found at ', errorConfigPath);
        }

        if (!loadFailed && configSource === 'vite' && !isExplicitConfig) {
            // Not a Svelte config, so treat it like there was no vite config: use the config above
            // (for example a svelte.config.js at the monorepo root) or the fallback.
            return (
                (await this.loadConfigAbove(configDirectory, directory)) ?? {
                    config: {
                        ...this.useFallbackPreprocessor(directory, false, 'none'),
                        compilerOptions: {
                            ...DEFAULT_OPTIONS,
                            ...NO_GENERATE
                        }
                    },
                    configFilePath: configPath
                }
            );
        }

        return {
            config: {
                ...this.useFallbackPreprocessor(directory, true, configSource),
                configSource,
                compilerOptions: {
                    ...DEFAULT_OPTIONS,
                    ...NO_GENERATE
                },
                loadConfigError: error
            },
            configFilePath: errorConfigPath
        };
    }

    private async loadConfigAbove(
        configDirectory: string,
        directory: string
    ): Promise<LoadedSvelteConfig | undefined> {
        const parentDirectory = this.path.dirname(configDirectory);
        const configPath =
            parentDirectory !== configDirectory && this.searchConfigPathUpwards(parentDirectory);
        if (!configPath) {
            return;
        }

        const configFilePath = await this.loadAndCacheConfig(configPath, directory);
        const config = await this.configFilesAsync.get(configPath);
        return config && { config, configFilePath };
    }

    /**
     * Returns config associated to file. If no config is found, the file
     * was called in a context where no config file search was done before,
     * which can happen
     * - if TS intellisense is turned off and the search did not run on tsconfig init
     * - if the file was opened not through the TS service crawl, but through the LSP
     *
     * Also none while a config closer to the file than the loaded ones is still loading: it's not
     * known yet which one applies (`awaitConfig` waits for it).
     *
     * Not cached: a config closer to the file can be loaded later (e.g. by the crawl of its
     * project), it applies from then on.
     *
     * @param file
     */
    getConfig(file: string): SvelteConfig | undefined {
        if (this.disabled) {
            return this.getDisabledConfig();
        }

        const found = this.findConfig(file);
        return found.loading.length ? undefined : found.config;
    }

    /**
     * Like `getConfig`, but waits for the configs closer to the file that are still loading, and
     * will search for a config above if no config found.
     */
    async awaitConfig(file: string): Promise<SvelteConfig | undefined> {
        if (this.disabled) {
            return this.getDisabledConfig();
        }

        // A config further up can be loaded while one closer to the file is still loading (the
        // crawl loads them in parallel): wait for the closer ones. If one fails (logged by
        // `loadConfig`), the next one above applies.
        let found = this.findConfig(file);
        while (found.loading.length) {
            await Promise.all(
                found.loading.map((configPath) =>
                    this.configFilesAsync.get(configPath)?.catch(() => {})
                )
            );
            found = this.findConfig(file);
        }
        if (found.config) {
            return found.config;
        }

        const fileDirectory = this.path.dirname(file);
        const configPath = this.searchConfigPathUpwards(fileDirectory);
        if (configPath) {
            await this.loadAndCacheConfig(configPath, fileDirectory);
        } else {
            await this.addFallbackConfig(fileDirectory);
        }
        return this.getConfig(file);
    }

    /**
     * The loaded config closest to the file, and the configs closer to the file than that which are
     * still loading (`loading`).
     */
    private findConfig(
        file: string
    ):
        | { config: SvelteConfig; configPath: string; loading: string[] }
        | { config?: undefined; loading: string[] } {
        const loading: string[] = [];
        for (const configPath of this.getConfigPathCandidates(file)) {
            if (this.loadingConfigFiles.has(configPath)) {
                loading.push(configPath);
                continue;
            }
            const config = this.configFiles.get(configPath);
            if (config) {
                return { config, configPath, loading };
            }
        }
        return { loading };
    }

    /** The config files that can apply to the file, closest first */
    private *getConfigPathCandidates(file: string): Generator<string> {
        if (this.explicitConfigScope && this.isInExplicitConfigScope(file)) {
            yield this.explicitConfigScope.configPath;
        }

        let currentDir = file;
        let nextDir = this.path.dirname(file);
        while (currentDir !== nextDir) {
            currentDir = nextDir;
            for (const ending of VITE_CONFIG_EXTENSIONS) {
                yield this.path.join(currentDir, `vite.config.${ending}`);
            }
            for (const ending of getSvelteConfigExtensions(this.loadSvelteConfigTs)) {
                yield this.path.join(currentDir, `svelte.config.${ending}`);
            }
            nextDir = this.path.dirname(currentDir);
        }
    }

    private useFallbackPreprocessor(
        path: string,
        foundConfig: boolean,
        configKind: 'svelte' | 'vite' | 'vite-error' | 'none'
    ): SvelteConfig {
        try {
            const sveltePreprocess = importSveltePreprocess(path);
            Logger.log(
                getFallbackLogMessage(foundConfig, configKind) +
                    'Using https://github.com/sveltejs/svelte-preprocess as fallback'
            );
            return {
                preprocess: sveltePreprocess({
                    typescript: this.fallbackWithoutTypeScript
                        ? false
                        : {
                              // 4.x does not have transpileOnly anymore, but if the user has version 3.x
                              // in his repo, that one is loaded instead, for which we still need this.
                              transpileOnly: true,
                              compilerOptions: { sourceMap: true, inlineSourceMap: false }
                          }
                }),
                isFallbackConfig: true
            };
        } catch (e) {
            if (this.fallbackWithoutTypeScript) {
                return { isFallbackConfig: true };
            }
            // User doesn't have svelte-preprocess installed, provide a barebones TS preprocessor
            return {
                preprocess: {
                    // @ts-ignore name property exists in Svelte 4 onwards
                    name: 'svelte-language-tools-ts-fallback-preprocessor',
                    script: async ({ content, attributes, filename }) => {
                        if (attributes.lang !== 'ts') return;

                        // loaded lazily, so that loading the config doesn't load TypeScript
                        const { default: ts } = await import('typescript');
                        if (typeof ts?.transpileModule !== 'function') {
                            // TypeScript 7 installed as `typescript` has no JS compiler API.
                            // Svelte 5 compiles TypeScript (without enums etc.) itself.
                            return;
                        }
                        const { outputText, sourceMapText } = ts.transpileModule(content, {
                            fileName: filename,
                            compilerOptions: {
                                module: ts.ModuleKind.ESNext,
                                target: ts.ScriptTarget.ESNext,
                                sourceMap: true,
                                verbatimModuleSyntax: true
                            }
                        });
                        return { code: outputText, map: sourceMapText };
                    }
                },
                isFallbackConfig: true
            };
        }
    }
}

function getSvelteConfigExtensions(loadSvelteConfigTs: boolean) {
    return loadSvelteConfigTs
        ? [...SVELTE_CONFIG_EXTENSIONS, ...SVELTE_CONFIG_TS_EXTENSIONS]
        : SVELTE_CONFIG_EXTENSIONS;
}

function findSvelteConfigInDirectory(
    fs: Pick<typeof _fs, 'existsSync'>,
    pathUtils: Pick<typeof _path, 'join'>,
    directory: string,
    loadSvelteConfigTs: boolean
) {
    for (const ending of getSvelteConfigExtensions(loadSvelteConfigTs)) {
        const configPath = pathUtils.join(directory, `svelte.config.${ending}`);
        if (fs.existsSync(configPath)) {
            return configPath;
        }
    }
}

function findViteConfigInDirectory(
    fs: Pick<typeof _fs, 'existsSync'>,
    pathUtils: Pick<typeof _path, 'join'>,
    directory: string
) {
    for (const ending of VITE_CONFIG_EXTENSIONS) {
        const configPath = pathUtils.join(directory, `vite.config.${ending}`);
        if (fs.existsSync(configPath)) {
            return configPath;
        }
    }
}

function isViteConfigPath(configPath: string): boolean {
    return /[/\\]vite\.config\.(js|mjs|ts|cjs|mts|cts)$/.test(configPath);
}

function getConfigSource(configPath: string): 'svelte' | 'vite' {
    return isViteConfigPath(configPath) ? 'vite' : 'svelte';
}

function getFallbackLogMessage(
    foundConfig: boolean,
    configKind: 'svelte' | 'vite' | 'vite-error' | 'none'
) {
    if (foundConfig && configKind === 'svelte') {
        return 'Found svelte.config.js but there was an error loading it. ';
    }
    if (foundConfig && configKind === 'vite') {
        return 'Found vite.config but there was an error loading it. ';
    }
    if (configKind === 'vite-error') {
        return 'Found vite.config but there was an error loading Svelte options from it. ';
    }
    return 'No svelte.config.js or vite.config found. ';
}

export const configLoader = new ConfigLoader(
    fdir,
    _fs,
    _path,
    process.features,
    loadConfigFromDirectory
);
