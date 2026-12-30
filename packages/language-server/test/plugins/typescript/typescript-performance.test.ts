import * as assert from 'assert';
import * as path from 'path';
import { performance } from 'perf_hooks';
import ts from 'typescript';
import { Position, Range } from 'vscode-languageserver';
import { Document, DocumentManager } from '../../../src/lib/documents';
import { LSConfigManager } from '../../../src/ls-config';
import { LSAndTSDocResolver, TypeScriptPlugin } from '../../../src/plugins';
import { pathToUrl } from '../../../src/utils';

describe('TypeScript Plugin Performance Tests', () => {
    function setup(filename: string) {
        const docManager = new DocumentManager(
            (textDocument) => new Document(textDocument.uri, textDocument.text)
        );
        const testDir = path.join(__dirname, 'testfiles');
        const filePath = path.join(testDir, filename);
        const uri = pathToUrl(filePath);
        const pluginManager = new LSConfigManager();
        const workspaceUris = [pathToUrl(testDir)];
        const plugin = new TypeScriptPlugin(
            pluginManager,
            new LSAndTSDocResolver(docManager, workspaceUris, pluginManager),
            workspaceUris,
            docManager
        );
        const document = docManager.openClientDocument({
            uri,
            text: ts.sys.readFile(filePath) || ''
        });
        const append = (newText: string) =>
            docManager.updateDocument({ uri, version: 1 }, [
                { range: Range.create(Position.create(9, 0), Position.create(9, 0)), text: newText }
            ]);
        const prepend = (newText: string) =>
            docManager.updateDocument({ uri, version: 1 }, [
                { range: Range.create(Position.create(1, 0), Position.create(1, 0)), text: newText }
            ]);
        return { plugin, document, append, prepend };
    }

    function benchmark(document: Document) {
        const start = performance.now();
        for (let i = 0; i < 5; i++) {
            ts.createProgram({
                options: {},
                rootNames: [document.getFilePath()!]
            });
        }
        return performance.now() - start;
    }

    it('should be fast enough', async function () {
        // allow to set a higher timeout for slow machines from cli flag
        const performanceTimeout = Math.max(this.timeout(), 25_000);
        this.timeout(performanceTimeout);

        const { document, plugin, append, prepend } = setup('performance.svelte');

        const benchmarkElapse = Math.ceil(benchmark(document));
        // it usually takes around 5-6 times of the benchmark result
        // plus 1 for the benchmark itself
        const newTimeout = benchmarkElapse * 7;

        if (newTimeout < performanceTimeout) {
            console.log(`Benchmark took ${benchmarkElapse}ms. Setting timeout to ${newTimeout}ms`);
            this.timeout(newTimeout);
        }

        const start = performance.now();
        for (let i = 0; i < 100; i++) {
            const position = Position.create(Math.floor(i / 2) + 1, 15);
            await plugin.doHover(document, position);
            await plugin.getDiagnostics(document);
            await plugin.findReferences(document, position, {
                includeDeclaration: true
            });
            await plugin.getDocumentSymbols(document);
            await plugin.getSemanticTokens(document);
            await plugin.prepareRename(document, position);
            if (i % 2) {
                prepend('function asd() {}\n');
            } else {
                append('function asd() {}\n');
            }
        }
        const end = performance.now();

        console.log(`Performance test took ${end - start}ms`);
    });

    it('completes a local function inside a script', async function () {
        this.timeout(Math.max(this.timeout(), 25_000));

        const { document, plugin, append } = setup('performance.svelte');
        // Warm up the language service at `const foo = sub|Function()`.
        const position = Position.create(3, 23);
        await plugin.getCompletions(document, position);

        const budget = benchmark(document);
        const start = performance.now();
        for (let i = 0; i < 10; i++) {
            // Edit below the cursor so each request needs a fresh snapshot.
            append(' ');
            const completions = await plugin.getCompletions(document, position);
            assert.ok(completions?.items.some((item) => item.label === 'subFunction'));
        }
        const elapsed = performance.now() - start;
        console.log(`Script completions took ${elapsed}ms (budget: ${budget}ms)`);
        assert.ok(elapsed < budget, `Script completions exceeded the ${budget}ms budget`);
    });
});
