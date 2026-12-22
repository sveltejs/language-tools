import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { DocumentDiagnosticRequest } from 'vscode-languageserver';
import { pathToUrl } from '../../../../../src/utils';
import { isSvelte5Plus, setupSharedServices } from '../../test-utils';

const testDir = path.join(__dirname, '..', '..', 'testfiles', 'bindings');

// TS7 alone (no middleware, like `tsc` or other editors) reports only the
// non-bindable prop, with the mapper's own message and the entire directive range.
(isSvelte5Plus ? describe : describe.skip)(
    'bind: on a non-bindable prop (TS GO, raw)',
    function () {
        const getServices = setupSharedServices(testDir);

        it('is reported on the directive', async () => {
            const filePath = path.join(testDir, 'Parent.svelte');
            const { docManager, service } = getServices();
            const document = docManager.openClientDocument({
                uri: pathToUrl(filePath),
                text: fs.readFileSync(filePath, 'utf-8')
            });
            const report = await service.sendRequest(DocumentDiagnosticRequest.type, {
                textDocument: { uri: document.uri }
            });
            assert.strictEqual(report.kind, 'full');
            assert.deepStrictEqual(
                report.items.map((d) => ({
                    source: d.source,
                    code: d.code,
                    range: d.range,
                    message: d.message
                })),
                [
                    {
                        source: 'svelte',
                        code: 1001,
                        // bind:readonly={v}
                        range: {
                            start: { line: 5, character: 22 },
                            end: { line: 5, character: 39 }
                        },
                        message:
                            "Cannot bind to 'readonly'. Only props declared with $bindable() in the child component can be bound."
                    }
                ]
            );
        });
    }
);
