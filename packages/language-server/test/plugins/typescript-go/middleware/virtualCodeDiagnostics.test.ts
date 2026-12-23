import assert from 'assert';
import { DiagnosticSeverity, DocumentDiagnosticReport, Range } from 'vscode-languageserver';
import { Document, DocumentManager } from '../../../../src/lib/documents';
import type { TemplateAstWalker } from '../../../../src/plugins/svelte/templateAst';
import { TsgoResponseTransformer } from '../../../../src/plugins/typescript-go/middleware';
import { TsgoDiagnosticCode } from '../../../../src/plugins/typescript-go/middleware/diagnostics';
import { relocateVirtualCodeDiagnostics } from '../../../../src/plugins/typescript-go/middleware/virtualCodeDiagnostics';
import type { TsApiAccess, TsApiService } from '../../../../src/plugins/typescript-go/TsApiService';
import type { tsApiAsync } from '../../../../src/plugins/typescript-go/types';
import { postProcessSvelteDiagnostics } from '../../../../src/svelte-check-ts7/postprocess';

type ApiDiagnostic = tsApiAsync.Diagnostic;

const fileName = '/test/Test.svelte';
const uri = `file://${fileName}`;

function diagnostic(code: number, extra: Partial<ApiDiagnostic> = {}): ApiDiagnostic {
    return {
        code,
        category: 1,
        text: `error ${code}`,
        fileName,
        pos: 0,
        end: 1,
        messageChain: [{ code: TsgoDiagnosticCode.IN_VIRTUAL_CODE, text: 'virtual code' }],
        ...extra
    } as ApiDiagnostic;
}

function setup(text = '<p />', virtualText = text) {
    const document = new Document(uri, text);
    const sourceFile = { fileName, originalText: text, text: virtualText };
    const fetched: string[] = [];
    const groups: ApiDiagnostic[][] = [[], [], []];
    const program = Object.fromEntries(
        ['Syntactic', 'Semantic', 'Suggestion'].map((name, index) => [
            `get${name}Diagnostics`,
            async (file: { uri: string }) => {
                assert.deepStrictEqual(file, { uri });
                fetched.push(name);
                return groups[index];
            }
        ])
    );
    const project = { program, languageService: {} };
    const ast: Record<string, any> = {};
    let snapshots = 0;
    const api = {
        astModule: ast,
        withSourceFile: async (requestedUri: string, callback: any) => {
            assert.strictEqual(requestedUri, uri);
            snapshots++;
            return callback(project, sourceFile);
        }
    } as unknown as TsApiAccess;
    return { document, sourceFile, api, ast, project, groups, fetched, snapshots: () => snapshots };
}

const noTemplateAst = () => assert.fail('loaded the template AST');

describe('virtual code diagnostic relocation', () => {
    it('uses supplied raw diagnostics without fetching and keeps the virtual-code filters', async () => {
        const { api, document, fetched, snapshots } = setup();
        const dropped = diagnostic(TsgoDiagnosticCode.DEPRECATED);
        const result = await relocateVirtualCodeDiagnostics(api, document, noTemplateAst, [
            dropped,
            diagnostic(9999, { fileName: '/other.svelte' as ApiDiagnostic['fileName'] }),
            diagnostic(9999, { pos: -1 }),
            diagnostic(9999, { messageChain: undefined })
        ]);
        assert.deepStrictEqual(result, {
            diagnostics: [],
            handledMessages: [dropped.text],
            complete: true
        });
        assert.deepStrictEqual(fetched, []);
        assert.strictEqual(snapshots(), 1);
    });

    it('treats an empty supplied array as supplied, not as a request to fetch', async () => {
        const { api, document, groups, fetched } = setup();
        groups[1].push(diagnostic(9999));
        assert.deepStrictEqual(
            await relocateVirtualCodeDiagnostics(api, document, noTemplateAst, []),
            { diagnostics: [], handledMessages: [], complete: true }
        );
        assert.deepStrictEqual(fetched, []);
    });

    it('retains the editor fetch fallback and does not load the AST for irrelevant virtual errors', async () => {
        const { api, document, groups, fetched } = setup();
        groups[0].push(diagnostic(9999));
        // The right code alone is not enough: this isn't a generated $$bindings assignment.
        groups[1].push(diagnostic(TsgoDiagnosticCode.TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y));
        const deprecated = diagnostic(TsgoDiagnosticCode.DEPRECATED_SIGNATURE);
        groups[2].push(deprecated);
        const docManager = new DocumentManager((doc) => new Document(doc.uri, doc.text));
        docManager.openClientDocument({ uri, text: document.getText() });
        const transformer = new TsgoResponseTransformer(
            docManager,
            { loadTemplateAst: noTemplateAst },
            { findDocumentHighlight: async () => null },
            api as TsApiService
        );
        const aggregate = {
            range: Range.create(0, 0, 0, 0),
            code: TsgoDiagnosticCode.VIRTUAL_CODE_PROBLEMS,
            message: 'virtual problems',
            relatedInformation: [diagnostic(9999), groups[1][0], deprecated].map((d) => ({
                location: { uri, range: Range.create(0, 0, 0, 0) },
                message: d.text
            }))
        };
        const report = (await transformer.transform({
            method: 'textDocument/diagnostic',
            params: { textDocument: { uri } },
            result: { kind: 'full', items: [aggregate] }
        })) as DocumentDiagnosticReport;
        assert.deepStrictEqual(fetched, ['Syntactic', 'Semantic', 'Suggestion']);
        assert.strictEqual(report.kind, 'full');
        assert.deepStrictEqual(report.items, [
            { ...aggregate, relatedInformation: aggregate.relatedInformation.slice(0, 2) }
        ]);
    });

    it('retains the originalText guard with supplied diagnostics and with fetch fallback', async () => {
        const { api, document, sourceFile, fetched } = setup();
        sourceFile.originalText = 'stale';
        for (const supplied of [undefined, [diagnostic(TsgoDiagnosticCode.DEPRECATED)]]) {
            assert.strictEqual(
                await relocateVirtualCodeDiagnostics(api, document, noTemplateAst, supplied),
                undefined
            );
        }
        assert.deepStrictEqual(fetched, []);
    });

    it('relocates store misuse without loading the template AST', async () => {
        const { api, document, sourceFile, ast, project } = setup('{$store}');
        const store: any = {
            type: 'identifier',
            text: 'store',
            getSourceFile: () => sourceFile
        };
        const name = { type: 'identifier', getStart: () => 0 };
        const call = {
            type: 'call',
            expression: { type: 'identifier', text: '__sveltets_2_store_get' },
            arguments: [store]
        };
        const declaration = { type: 'declaration', name, initializer: call };
        store.parent = { ...call, parent: declaration };
        const usage = {
            getSourceFile: () => sourceFile,
            getStart: () => 1,
            end: 7
        };
        Object.assign(ast, {
            getTouchingToken: () => store,
            isNonNullExpression: (node: any) => node.type === 'nonNull',
            isVariableDeclaration: (node: any) => node.type === 'declaration',
            isIdentifier: (node: any) => node.type === 'identifier',
            isCallExpression: (node: any) => node.type === 'call'
        });
        Object.assign(project.languageService, {
            getReferencedSymbolsForNode: async () => [
                {
                    definition: { resolve: async () => undefined },
                    references: [{ resolve: async () => usage }]
                }
            ]
        });
        const error = diagnostic(TsgoDiagnosticCode.ARG_TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y, {
            messageChain: [
                { code: 1234, text: 'more detail' },
                { code: TsgoDiagnosticCode.IN_VIRTUAL_CODE, text: 'virtual code' }
            ] as ApiDiagnostic['messageChain']
        });
        assert.deepStrictEqual(
            await relocateVirtualCodeDiagnostics(api, document, noTemplateAst, [error]),
            {
                diagnostics: [
                    {
                        range: Range.create(0, 1, 0, 7),
                        code: error.code,
                        source: 'ts',
                        severity: DiagnosticSeverity.Error,
                        message:
                            "Cannot use 'store' as a store. 'store' needs to be an object with a subscribe method on it.\n\n" +
                            error.text +
                            '\n  more detail'
                    }
                ],
                handledMessages: [error.text],
                complete: true
            }
        );
    });

    it('loads a lazy AST only once for applicable binding relocations', async () => {
        const text = '<Child bind:value={x} bind:other={y} />';
        const virtual = "$$_child.$$bindings = 'value'; $$_child.$$bindings = 'other';";
        const { api, document, sourceFile, ast } = setup(text, virtual);
        const componentName = {
            getSourceFile: () => sourceFile,
            getStart: () => 1,
            end: 6
        };
        const block = {
            type: 'block',
            statements: [
                {
                    type: 'variable',
                    declarationList: {
                        declarations: [
                            {
                                initializer: {
                                    type: 'call',
                                    expression: {
                                        type: 'identifier',
                                        text: '__sveltets_2_ensureComponent'
                                    },
                                    arguments: [componentName]
                                }
                            }
                        ]
                    }
                }
            ]
        };
        Object.assign(ast, {
            getTouchingToken: () => block,
            isBlock: (node: any) => node.type === 'block',
            isVariableStatement: (node: any) => node.type === 'variable',
            isCallExpression: (node: any) => node.type === 'call',
            isIdentifier: (node: any) => node.type === 'identifier'
        });
        let loads = 0;
        const load = async (): Promise<TemplateAstWalker> => {
            loads++;
            return {
                parserError: false,
                walkSvelteAst: (walker) =>
                    walker.enter?.call(
                        { skip() {}, remove() {}, replace() {} },
                        {
                            type: 'InlineComponent',
                            start: 0,
                            end: text.length,
                            attributes: ['value', 'other'].map((name) => ({
                                type: 'Binding',
                                name,
                                start: text.indexOf(`bind:${name}`),
                                end: text.indexOf(`bind:${name}`) + `bind:${name}={x}`.length
                            }))
                        } as any,
                        undefined as any,
                        '',
                        0
                    )
            };
        };
        const errors = [0, virtual.indexOf('$$_child', 1)].map((pos) =>
            diagnostic(TsgoDiagnosticCode.TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y, {
                pos,
                end: pos + '$$_child.$$bindings'.length
            })
        );
        const result = await relocateVirtualCodeDiagnostics(api, document, load, errors);
        assert.strictEqual(loads, 1);
        assert.strictEqual(result?.complete, true);
        assert.deepStrictEqual(
            result?.diagnostics.map((d) => d.range),
            [Range.create(0, 7, 0, 21), Range.create(0, 22, 0, 36)]
        );
        assert.deepStrictEqual(
            result?.diagnostics.map((d) => d.message),
            ['value', 'other'].map(
                (name) =>
                    "Cannot use 'bind:' with this property. It is declared as non-bindable inside the component.\n" +
                    `To mark a property as bindable: 'let { ${name} = $bindable() } = $props()'`
            )
        );
    });

    it('CLI passes its raw diagnostics and preserves unknown virtual problems', async () => {
        const { api, document, fetched } = setup();
        const unknown = diagnostic(9999, { text: 'unknown virtual problem' });
        const result = await postProcessSvelteDiagnostics(
            document,
            [diagnostic(TsgoDiagnosticCode.DEPRECATED), unknown],
            api,
            { source: 'js', svelteDiagnostics: [], unresolvedSvelteImports: false }
        );
        assert.deepStrictEqual(fetched, []);
        assert.deepStrictEqual(result, [
            {
                range: Range.create(0, 0, 0, 0),
                code: unknown.code,
                source: 'js',
                severity: DiagnosticSeverity.Error,
                message:
                    unknown.text +
                    '\n(in code generated for this Svelte file, without a corresponding location)',
                data: { positionUnknown: true }
            }
        ]);
    });
});
