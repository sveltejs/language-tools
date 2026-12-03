import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '@sveltejs/load-config';
import { fdir } from 'fdir';
import { ConfigLoader } from '../../../src/lib/documents/configLoader';
import { TsApiService } from '../../../src/plugins/typescript-go/TsApiService';
import { normalizePath, pathToUrl } from '../../../src/utils';
import {
    createTsApiServiceForTest,
    createTsGoServiceForTest,
    isSvelte5Plus,
    TsGoServiceSetupResult
} from './test-utils';

/**
 * Content mapper mode: the Svelte config of a Svelte file is the one of its TypeScript project
 * (like for the content mapper), which the language server asks TS7 for. The files are never
 * opened in TS7 through LSP here, like a file the client hasn't opened in TS7 yet.
 *
 * Each `svelte.config.mjs` of the fixture has its directory as `configName`. `root/nested` has a
 * Svelte config, but no tsconfig: its files belong to the root tsconfig's project.
 */
const fixtureDir = path.join(__dirname, 'project-svelte-config');
const fixtureFile = (name: string) => path.join(fixtureDir, name);

(isSvelte5Plus ? describe : describe.skip)('Svelte config of the TypeScript project', function () {
    this.timeout(60_000);

    let services: TsGoServiceSetupResult;
    let api: TsApiService;

    before(async function () {
        this.timeout(60_000);
        services = await createTsGoServiceForTest(fixtureDir);
        api = await createTsApiServiceForTest(services.service, services.lsConfigManager);
    });

    after(async () => {
        await api?.dispose().catch(() => {});
        services?.service.dispose();
    });

    it('finds the tsconfig of a file that the client did not open', async () => {
        const tsconfigOf = async (name: string) => {
            const tsconfig = await api.getTsconfigOfFile(pathToUrl(fixtureFile(name)));
            return tsconfig && normalizePath(tsconfig);
        };
        assert.strictEqual(
            await tsconfigOf('root/nested/Nested.svelte'),
            normalizePath(fixtureFile('tsconfig.json'))
        );
        assert.strictEqual(
            await tsconfigOf('app/App.svelte'),
            normalizePath(fixtureFile('app/tsconfig.json'))
        );
        // in no tsconfig: the inferred project
        assert.strictEqual(await tsconfigOf('loose/Loose.svelte'), undefined);
    });

    it("uses the Svelte config of the file's project", async () => {
        const configLoader = new ConfigLoader(fdir, fs, path, process.features, loadConfig);
        configLoader.setProjectDirectoryResolver(async (file) => {
            const tsconfig = await api.getTsconfigOfFile(pathToUrl(file));
            return tsconfig && path.dirname(tsconfig);
        });
        const configNameOf = async (name: string) =>
            ((await configLoader.awaitConfig(fixtureFile(name))) as { configName?: string })
                ?.configName;

        assert.strictEqual(await configNameOf('root/Root.svelte'), 'root');
        // not the closer one in its directory
        assert.strictEqual(await configNameOf('root/nested/Nested.svelte'), 'root');
        assert.strictEqual(await configNameOf('app/App.svelte'), 'app');
        // in no project: the one of its directory
        assert.strictEqual(await configNameOf('loose/Loose.svelte'), 'loose');
    });
});
