import { Document as ComponentDocument } from '@sveltejs/diagnostics/documents';
import { importSvelte } from '../../importPackage';
import { configLoader, type SvelteConfig } from './configLoader';

/** Supply the editor's trusted compiler resolution and live config cache. */
export class Document extends ComponentDocument {
    constructor(
        url: string,
        content: string,
        skipConfigLoading = false,
        fixedConfig?: SvelteConfig
    ) {
        super(url, content, {
            loadCompiler: (file) => importSvelte(file),
            config: fixedConfig,
            getConfig: (file) => configLoader.getConfig(file),
            awaitConfig:
                fixedConfig || skipConfigLoading
                    ? undefined
                    : (file) => configLoader.awaitConfig(file)
        });
    }

    static createForTest(url: string, content: string) {
        return new Document(url, content, true);
    }
}
