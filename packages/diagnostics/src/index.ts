import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig } from '@sveltejs/load-config';
import { normalizeConfig, type SvelteConfig } from './config';
import { CSSDocument, createLanguageServices } from './css';
import { Document } from './documents';
import { getDiagnostics, SvelteDocument, type CompilerWarningsSettings } from './svelte';
import { pathToUrl } from './utils';

export { offsetAt } from './documents';

function loadCompiler(file: string): typeof import('svelte/compiler') {
    return require(require.resolve('svelte/compiler', { paths: [dirname(file), __dirname] }));
}

function fallbackConfig(path: string): SvelteConfig {
    const config: SvelteConfig = {
        compilerOptions: { dev: true, generate: false },
        isFallbackConfig: true
    };
    try {
        // Svelte 5 parses TypeScript itself. Only use a project's optional preprocessor
        // for other languages when it hasn't supplied a config.
        const preprocess = require(require.resolve('svelte-preprocess', { paths: [path] }));
        config.preprocess = preprocess({ typescript: false });
    } catch {
        // No fallback preprocessor installed.
    }
    return config;
}

/** Create one checker per run, sharing configuration and CSS services across components. */
export function createComponentChecker(options: {
    config?: string;
    diagnosticSources: ('svelte' | 'css')[];
    compilerWarnings: CompilerWarningsSettings;
}) {
    if (options.config && !statSync(options.config, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Expected a config file: ${options.config}`);
    }

    // Share parent lookups (including failed Vite evaluations) across sibling directories.
    const configs = new Map<string, Promise<SvelteConfig | undefined>>();
    const fallbacks = new Map<string, SvelteConfig>();
    function resolveConfig(path: string): Promise<SvelteConfig | undefined> {
        let config = configs.get(path);
        if (!config) {
            config = loadConfig(path, { traverse: false }).then((result) => {
                if (result && 'config' in result) return normalizeConfig(result);
                if (result) {
                    return {
                        loadConfigError:
                            result.error || new Error(`Failed to load ${result.configFilePath}`),
                        configSource: result.configSource
                    };
                }
                if (options.config) throw new Error(`No Svelte configuration found at ${path}`);
                if (path !== dirname(path)) return resolveConfig(dirname(path));
            });
            configs.set(path, config);
        }
        return config;
    }

    const css = options.diagnosticSources.includes('css') && createLanguageServices();
    const svelte = options.diagnosticSources.includes('svelte');

    return async (filePath: string, text: string) => {
        const directory = dirname(filePath);
        let config = (await resolveConfig(options.config ?? directory)) ?? fallbacks.get(directory);
        if (!config) {
            // Unlike an inherited config, the fallback resolves packages from the component.
            config = fallbackConfig(directory);
            fallbacks.set(directory, config);
        }
        const document = new Document(pathToUrl(filePath), text, { config, loadCompiler });
        const diagnostics = svelte
            ? await getDiagnostics(
                  document,
                  new SvelteDocument(document),
                  options.compilerWarnings,
                  undefined,
                  'cli'
              )
            : [];
        if (css && document.styleInfo) {
            diagnostics.push(...new CSSDocument(document, css).getDiagnostics(css));
        }
        return { filePath, text: diagnostics.length ? text : '', diagnostics };
    };
}
