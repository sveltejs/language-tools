import assert from 'assert';
import { SvelteCheckTs7 } from '../../src/svelte-check-ts7/SvelteCheckTs7';

const fileName = '/project/App.svelte';
const tsconfig = '/project/tsconfig.json';
const file = { fileName, tsconfigs: [tsconfig] };
const failure = {
    fileName,
    code: 18069,
    category: 1,
    text: 'The content mapper failed to transform this file.',
    pos: 0,
    end: 0
};

describe('TS7 API native mapper failure handling', () => {
    for (const sources of [[], ['svelte'], ['css'], ['js']]) {
        it(`checks mapper failures only for JS diagnostics with sources ${JSON.stringify(sources)}`, async () => {
            let syntacticRequests = 0;
            const project = {
                getProgramFiles: async () => [file],
                getDiagnostics: async (_files: unknown, checkFiles: boolean) => {
                    assert.strictEqual(checkFiles, sources.includes('js'));
                    return {
                        config: [],
                        program: [],
                        files: new Map(
                            checkFiles ? [[fileName, [{ diagnostics: [failure] }]]] : []
                        ),
                        semanticallyChecked: new Map()
                    };
                },
                getSyntacticDiagnostics: async (files: unknown) => {
                    syntacticRequests++;
                    assert.deepStrictEqual(files, [file]);
                    return [failure];
                }
            };
            // Exercise the API collection path without starting a compiler or local plugins.
            const checker = Object.create(SvelteCheckTs7.prototype);
            checker.sources = new Set(sources);
            checker.tsconfigDirectory = '/project';
            checker.checkSvelteFiles = async () => new Map();
            checker.getSvelteFileDiagnostics = async () => ({
                filePath: fileName,
                text: '',
                diagnostics: []
            });
            if (sources.includes('js')) {
                await assert.rejects(checker.check(project, {}), {
                    name: 'SvelteCheckTs7Error',
                    message: /TS18069/
                });
            } else {
                const results = await checker.check(project, {});
                assert.deepStrictEqual(results, [
                    { filePath: fileName, text: '', diagnostics: [] }
                ]);
            }
            assert.strictEqual(syntacticRequests, 0);
        });
    }
});
