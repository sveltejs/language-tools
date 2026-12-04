import * as assert from 'assert';
import sinon from 'sinon';
import path from 'path';
import { fdir } from 'fdir';
import { Position } from 'vscode-languageserver';
import { Document } from '../../../src/lib/documents';
import * as importPackage from '../../../src/importPackage';
import {
    SvelteDocument,
    ITranspiledSvelteDocument
} from '../../../src/plugins/svelte/SvelteDocument';
import { ConfigLoader, configLoader, SvelteConfig } from '../../../src/lib/documents/configLoader';
// @ts-ignore
import { Preprocessor } from 'svelte/types/compiler/preprocess';

describe('Svelte Document', () => {
    function getSourceCode(transpiled: boolean): string {
        return `
        <p>jo</p>
        <script>${transpiled ? '\n' : ''}const a = true</script>
        <h1>Hello, world!</h1>
        <style>.bla {}</style>
        `;
    }

    function setup(config: SvelteConfig = {}) {
        sinon.stub(configLoader, 'getConfig').returns(config);
        const parent = new Document('file:///hello.svelte', getSourceCode(false));
        sinon.restore();
        const svelteDoc = new SvelteDocument(parent);
        return { parent, svelteDoc };
    }

    it('gets the parents text', () => {
        const { parent, svelteDoc } = setup();
        assert.strictEqual(svelteDoc.getText(), parent.getText());
    });

    it('passes the document filepath to compile for warningFilter filename support', async () => {
        const { parent, svelteDoc } = setup();
        const compileStub = sinon.stub(parent.compiler, 'compile').returns(<any>{});
        const compileOptions = {
            generate: false
        };

        await svelteDoc.getCompiledWith(<any>compileOptions);

        sinon.assert.calledOnce(compileStub);
        const passedOptions = compileStub.firstCall.args[1];
        assert.strictEqual(passedOptions?.filename, parent.getFilePath() || '');
        assert.strictEqual(passedOptions?.generate, compileOptions.generate);
    });

    it('does not generate with a no-config fallback but still supports explicit compiled output', async () => {
        const loader = new ConfigLoader(
            fdir,
            { existsSync: () => false },
            path,
            process.features,
            async () => undefined
        );
        loader.setFallbackWithoutTypeScript(true);
        const fallback = await loader.loadConfigForDirectory('/no-config-project');
        const { parent, svelteDoc } = setup(fallback);
        const diagnostics = await svelteDoc.getCompiled();
        assert.strictEqual(diagnostics.js, null);

        const preview = await svelteDoc.getCompiledWith(<any>{
            generate: parent.isSvelte5 ? 'client' : 'dom'
        });
        assert.ok(preview.js?.code);
    });

    describe('#transpiled (fallback)', () => {
        async function setupTranspiledWithStringSourceMap() {
            const stringSourceMapScript = () => ({
                code: '',
                map: JSON.stringify({
                    version: 3,
                    file: '',
                    names: [],
                    sources: [],
                    sourceRoot: '',
                    mappings: ''
                })
            });

            return setupTranspiled(stringSourceMapScript);
        }

        async function setupTranspiledWithObjectSourceMap() {
            const rawObjectSourceMapScript = () => ({
                code: '',
                map: {
                    version: 3,
                    file: '',
                    names: [],
                    sources: [],
                    sourceRoot: '',
                    mappings: ''
                }
            });

            return setupTranspiled(rawObjectSourceMapScript);
        }

        async function setupTranspiledWithClassSourceMap() {
            const rawObjectSourceMapScript = () => ({
                code: '',
                map: {
                    toString: () =>
                        JSON.stringify({
                            version: 3,
                            file: '',
                            names: [],
                            sources: [],
                            sourceRoot: '',
                            mappings: ''
                        })
                }
            });

            return setupTranspiled(rawObjectSourceMapScript);
        }

        async function setupTranspiled(sourceMapPreProcessor: Preprocessor) {
            const { parent, svelteDoc } = setup({
                preprocess: {
                    script: sourceMapPreProcessor
                }
            });

            // stub svelte preprocess and getOriginalPosition
            // to fake a source mapping process with the fallback version
            sinon
                .stub(importPackage, 'getPackageInfo')
                .returns({ path: '', version: { full: '', major: 3, minor: 31, patch: 0 } });
            // @ts-ignore
            sinon.stub(importPackage, 'importSvelte').returns({
                preprocess: (text, preprocessor) => {
                    preprocessor = Array.isArray(preprocessor) ? preprocessor : [preprocessor];
                    preprocessor.forEach((p) => p.script?.(<any>{}));
                    return Promise.resolve({
                        code: getSourceCode(true),
                        dependencies: [],
                        toString: () => getSourceCode(true),
                        map: <any>null
                    });
                },
                VERSION: <any>'',
                compile: <any>null,
                parse: <any>null
            });
            const transpiled = await svelteDoc.getTranspiled();
            const scriptSourceMapper = (<any>transpiled).scriptMapper.sourceMapper;
            // hacky reset of method because mocking the SourceMap constructor is an impossible task
            scriptSourceMapper.getOriginalPosition = ({ line, character }: Position) => ({
                line: line - 1,
                character
            });
            scriptSourceMapper.getGeneratedPosition = ({ line, character }: Position) => ({
                line: line + 1,
                character
            });
            sinon.restore();

            return { parent, svelteDoc, transpiled };
        }

        function assertCanMapBackAndForth(
            transpiled: ITranspiledSvelteDocument,
            generatedPosition: Position,
            originalPosition: Position
        ) {
            assert.deepStrictEqual(
                transpiled.getOriginalPosition(generatedPosition),
                originalPosition,
                'error mapping to original position'
            );

            assert.deepStrictEqual(
                transpiled.getGeneratedPosition(originalPosition),
                generatedPosition,
                'error mapping to generated position'
            );
        }

        it('should map correctly within string valued sourcemapped script', async () => {
            const { transpiled } = await setupTranspiledWithStringSourceMap();

            assertCanMapBackAndForth(transpiled, Position.create(3, 2), Position.create(2, 18));
        });

        it('should map correctly within object valued sourcemapped script', async () => {
            const { transpiled } = await setupTranspiledWithObjectSourceMap();

            assertCanMapBackAndForth(transpiled, Position.create(3, 2), Position.create(2, 18));
        });

        it('should map correctly within class valued sourcemapped script', async () => {
            const { transpiled } = await setupTranspiledWithClassSourceMap();

            assertCanMapBackAndForth(transpiled, Position.create(3, 2), Position.create(2, 18));
        });

        it('should map correctly in template before script', async () => {
            const { transpiled } = await setupTranspiledWithStringSourceMap();

            assertCanMapBackAndForth(transpiled, Position.create(1, 1), Position.create(1, 1));
        });

        it('should map correctly in template after script', async () => {
            const { transpiled } = await setupTranspiledWithStringSourceMap();

            assertCanMapBackAndForth(transpiled, Position.create(4, 1), Position.create(3, 1));
        });

        it('should map correctly in style', async () => {
            const { transpiled } = await setupTranspiledWithStringSourceMap();

            assertCanMapBackAndForth(transpiled, Position.create(5, 18), Position.create(4, 18));
        });
    });
});
