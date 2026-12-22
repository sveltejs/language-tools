import { dirname } from 'path';
import { Document } from './lib/documents';
import { createConfigLoader, SvelteConfig } from './lib/documents/configLoader';
import { Logger } from './logger';
import { CSSDocument } from './plugins/css/CSSDocument';
import { createLanguageServices } from './plugins/css/service';
import { getDiagnostics } from './plugins/svelte/features/getDiagnostics';
import { SvelteDocument } from './plugins/svelte/SvelteDocument';
import { pathToUrl } from './utils';

export { offsetAt } from './lib/documents/utils';

/** CLI entry point. Use the editor's diagnostics without loading the language server or TypeScript. */
export function createComponentChecker(options: {
    workspace: string;
    config?: string;
    diagnosticSources: ('svelte' | 'css')[];
    compilerWarnings: Record<string, 'error' | 'ignore'>;
}) {
    Logger.setLogErrorsOnly(true);
    const configLoader = createConfigLoader();
    const configs = new Map<string, Promise<SvelteConfig>>();
    configLoader.setFallbackWithoutTypeScript(true);
    configLoader.setExplicitConfigScope(
        options.config
            ? { configPath: options.config, rootDirectory: options.workspace }
            : undefined
    );
    const css = options.diagnosticSources.includes('css') && createLanguageServices();
    const svelte = options.diagnosticSources.includes('svelte');

    return async (filePath: string, text: string) => {
        const directory = options.config ? options.workspace : dirname(filePath);
        let config = configs.get(directory);
        if (!config) {
            config = configLoader.loadConfigForDirectory(directory);
            configs.set(directory, config);
        }
        const document = new Document(pathToUrl(filePath), text, false, await config);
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
