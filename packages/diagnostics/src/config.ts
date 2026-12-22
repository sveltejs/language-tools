import type { loadConfig } from '@sveltejs/load-config';
import type { CompileOptions, PreprocessorGroup } from 'svelte/compiler';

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

type LoadedConfig = Extract<Awaited<ReturnType<typeof loadConfig>>, { config: unknown }>;

/** The compiler and CSS checks must see the same options in the CLI and editor. */
export function normalizeConfig({ config, configSource }: LoadedConfig): SvelteConfig {
    // Kit 3 exposes the options at the top level and warns when reading `kit`.
    const legacyKit = 'kit' in config && !('prerender' in config);
    const options = legacyKit
        ? { ...config, ...(config.kit as object) }
        : Object.fromEntries(
              Object.keys(config)
                  .filter((key) => key !== 'kit')
                  .map((key) => [key, config[key]])
          );
    return {
        ...(options as SvelteConfig),
        configSource,
        compilerOptions: {
            dev: true,
            ...((legacyKit ? options : config).compilerOptions as CompileOptions),
            generate: false
        }
    };
}
