import * as assert from 'assert';
import {
    Range,
    Position,
    Hover,
    CompletionItem,
    TextEdit,
    CompletionItemKind,
    InsertTextFormat,
    CompletionTriggerKind,
    FoldingRange,
    DocumentHighlightKind
} from 'vscode-languageserver';
import { HTMLPlugin } from '../../../src/plugins';
import { DocumentManager, Document } from '../../../src/lib/documents';
import { LSConfigManager } from '../../../src/ls-config';
import { DocumentHighlight } from 'vscode-languageserver-types';
import { VERSION } from 'svelte/compiler';
import { FileSystemProvider } from '../../../src/lib/FileSystemProvider';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sinon from 'sinon';
import { Logger } from '../../../src/logger';
import {
    FileService,
    FileType,
    getExpandOptions,
    updateExtensionsPath
} from '@vscode/emmet-helper';
import { URI } from 'vscode-uri';

const isSvelte5Plus = Number(VERSION.split('.')[0]) >= 5;

describe('HTML Plugin', () => {
    function setup(
        content: string,
        configManager = new LSConfigManager(),
        fileSystemProvider: FileService = new FileSystemProvider(),
        workspaceFolders: { name: string; uri: string }[] = []
    ) {
        const document = new Document('file:///hello.svelte', content, /*skipConfigLoading*/ true);
        const docManager = new DocumentManager(() => document);
        const plugin = new HTMLPlugin(
            docManager,
            configManager,
            fileSystemProvider,
            workspaceFolders
        );
        docManager.openClientDocument(<any>'some doc');
        return { plugin, document, configManager };
    }

    function setFoldingRangeCapability(configManager: LSConfigManager) {
        configManager.updateClientCapabilities({
            textDocument: { foldingRange: { lineFoldingOnly: true } }
        });
    }

    describe('HTML custom data', () => {
        let directory: string;
        let clock: sinon.SinonFakeTimers;
        const sandbox = sinon.createSandbox();
        const customData = (name: string) =>
            JSON.stringify({
                version: 1.1,
                tags: [{ name, description: 'Custom element documentation', attributes: [] }]
            });

        beforeEach(() => {
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-html-custom-data-'));
            sandbox.stub(Logger, 'error');
            clock = sandbox.useFakeTimers();
        });

        afterEach(() => {
            sandbox.restore();
            fs.rmSync(directory, { recursive: true, force: true });
        });

        for (const isTrusted of [true, false]) {
            for (const initialize of [true, false]) {
                it(`does not execute JavaScript custom data when ${
                    isTrusted ? 'trusted' : 'untrusted'
                } on ${initialize ? 'initialization' : 'configuration change'}`, () => {
                    const marker = path.join(directory, 'executed');
                    const customDataPath = path.join(directory, 'data.js');
                    fs.writeFileSync(
                        customDataPath,
                        `require('fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n` +
                            'module.exports = { version: 1.1, tags: [] };'
                    );
                    const configManager = new LSConfigManager();
                    configManager.updateIsTrusted(isTrusted);
                    if (initialize) {
                        configManager.updateHTMLConfig({ customData: [customDataPath] });
                    }

                    setup('<', configManager);
                    if (!initialize) {
                        configManager.updateHTMLConfig({ customData: [customDataPath] });
                    }
                    configManager.update({});
                    clock.tick(0);

                    assert.strictEqual(fs.existsSync(marker), false);
                });
            }
        }

        for (const relative of [true, false]) {
            it(`loads valid JSON from ${relative ? 'cwd-relative' : 'absolute'} paths and reloads it on configuration changes`, async () => {
                const customDataPath = path.join(directory, 'data.json');
                const configuredPath = relative
                    ? path.relative(process.cwd(), customDataPath)
                    : customDataPath;
                fs.writeFileSync(customDataPath, customData('custom-element'));
                const configManager = new LSConfigManager();
                configManager.updateHTMLConfig({ customData: [configuredPath] });
                const { plugin, document } = setup('<', configManager);

                let completions = await plugin.getCompletions(document, Position.create(0, 1));
                assert.ok(completions?.items.some((item) => item.label === 'custom-element'));

                const hover = setup('<custom-element></custom-element>', configManager);
                assert.ok(
                    JSON.stringify(
                        hover.plugin.doHover(hover.document, Position.create(0, 2))
                    )?.includes('Custom element documentation')
                );

                fs.writeFileSync(customDataPath, customData('updated-element'));
                configManager.updateHTMLConfig({ customData: [configuredPath] });
                clock.tick(0);
                completions = await plugin.getCompletions(document, Position.create(0, 1));
                assert.ok(completions?.items.some((item) => item.label === 'updated-element'));
                assert.ok(!completions?.items.some((item) => item.label === 'custom-element'));
            });
        }

        it('ignores malformed and missing files without losing valid custom data', async () => {
            const valid = path.join(directory, 'valid.json');
            const malformed = path.join(directory, 'malformed.json');
            const missing = path.join(directory, 'missing.json');
            fs.writeFileSync(valid, customData('custom-element'));
            fs.writeFileSync(malformed, '{ invalid JSON');
            const configManager = new LSConfigManager();
            configManager.updateHTMLConfig({ customData: [malformed, missing, valid] });
            const { plugin, document } = setup('<', configManager);

            for (let i = 0; i < 2; i++) {
                const completions = await plugin.getCompletions(document, Position.create(0, 1));
                assert.ok(completions?.items.some((item) => item.label === 'custom-element'));
                configManager.updateHTMLConfig({ customData: [missing, valid, malformed] });
                clock.tick(0);
            }
        });

        it('does not read any custom data files while untrusted, including outside-workspace paths', async () => {
            const customDataPath = path.join(directory, 'data.json');
            fs.writeFileSync(customDataPath, customData('custom-element'));
            const configManager = new LSConfigManager();
            configManager.updateIsTrusted(false);
            const customDataPaths = [
                customDataPath,
                path.relative(process.cwd(), customDataPath),
                path.join(directory, 'missing.json')
            ];
            configManager.updateHTMLConfig({ customData: customDataPaths });
            const readFile = sandbox.spy(fs, 'readFileSync');
            const { plugin, document } = setup('<', configManager);
            configManager.updateHTMLConfig({ customData: customDataPaths });
            configManager.update({});
            clock.tick(0);

            const completions = await plugin.getCompletions(document, Position.create(0, 1));
            assert.ok(completions?.items.some((item) => item.label === 'div'));
            assert.ok(!completions?.items.some((item) => item.label === 'custom-element'));
            assert.strictEqual(readFile.called, false);
        });

        it('removes loaded custom data when trust is revoked', async () => {
            const customDataPath = path.join(directory, 'data.json');
            fs.writeFileSync(customDataPath, customData('custom-element'));
            const configManager = new LSConfigManager();
            configManager.updateHTMLConfig({ customData: [customDataPath] });
            const { plugin, document } = setup('<', configManager);
            configManager.updateIsTrusted(false);
            clock.tick(0);

            const completions = await plugin.getCompletions(document, Position.create(0, 1));
            assert.ok(!completions?.items.some((item) => item.label === 'custom-element'));
        });
    });

    it('provides hover info', async () => {
        const { plugin, document } = setup('<h1>Hello, world!</h1>');

        assert.deepStrictEqual(plugin.doHover(document, Position.create(0, 2)), <Hover>{
            contents: {
                kind: 'markdown',
                value:
                    'The h1 element represents a section heading.\n\n' +
                    '![Baseline icon](data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTgiIGhlaWdodD0iMTAiIHZpZXdCb3g9IjAgMCA1NDAgMzAwIiBmaWxsPSJub25lIiB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPgogIDxzdHlsZT4KICAgIC5ncmVlbi1zaGFwZSB7CiAgICAgIGZpbGw6ICNDNEVFRDA7IC8qIExpZ2h0IG1vZGUgKi8KICAgIH0KCiAgICBAbWVkaWEgKHByZWZlcnMtY29sb3Itc2NoZW1lOiBkYXJrKSB7CiAgICAgIC5ncmVlbi1zaGFwZSB7CiAgICAgICAgZmlsbDogIzEyNTIyNTsgLyogRGFyayBtb2RlICovCiAgICAgIH0KICAgIH0KICA8L3N0eWxlPgogIDxwYXRoIGQ9Ik00MjAgMzBMMzkwIDYwTDQ4MCAxNTBMMzkwIDI0MEwzMzAgMTgwTDMwMCAyMTBMMzkwIDMwMEw1NDAgMTUwTDQyMCAzMFoiIGNsYXNzPSJncmVlbi1zaGFwZSIvPgogIDxwYXRoIGQ9Ik0xNTAgMEwzMCAxMjBMNjAgMTUwTDE1MCA2MEwyMTAgMTIwTDI0MCA5MEwxNTAgMFoiIGNsYXNzPSJncmVlbi1zaGFwZSIvPgogIDxwYXRoIGQ9Ik0zOTAgMEw0MjAgMzBMMTUwIDMwMEwwIDE1MEwzMCAxMjBMMTUwIDI0MEwzOTAgMFoiIGZpbGw9IiMxRUE0NDYiLz4KPC9zdmc+) _Widely available across major browsers (Baseline since 2015)_\n\n' +
                    '[MDN Reference](https://developer.mozilla.org/docs/Web/HTML/Reference/Elements/Heading_Elements)'
            },

            range: Range.create(0, 1, 0, 3)
        });

        assert.strictEqual(plugin.doHover(document, Position.create(0, 10)), null);
    });

    it('does not provide hover info for component having the same name as a html element but being uppercase', async () => {
        const { plugin, document } = setup('<Div></Div>');

        assert.deepStrictEqual(plugin.doHover(document, Position.create(0, 2)), null);
    });

    it('provides completions', async () => {
        const { plugin, document } = setup('<');

        const completions = await plugin.getCompletions(document, Position.create(0, 1));
        assert.ok(Array.isArray(completions && completions.items));
        assert.ok(completions!.items.length > 0);

        assert.deepStrictEqual(completions!.items[0], <CompletionItem>{
            label: '!DOCTYPE',
            kind: CompletionItemKind.Property,
            documentation: 'A preamble for an HTML document.',
            textEdit: TextEdit.insert(Position.create(0, 1), '!DOCTYPE html>'),
            insertTextFormat: InsertTextFormat.PlainText
        });
    });

    it('provide event handler completions', async () => {
        const { plugin, document } = setup('<div on');

        const completions = await plugin.getCompletions(document, Position.create(0, 7));
        const onClick = completions?.items.find((item) => item.label === 'on:click');

        const expected: CompletionItem = {
            label: 'on:click',
            kind: CompletionItemKind.Value,
            documentation: {
                kind: 'markdown',
                value: 'A pointing device button has been pressed and released on an element.'
            },
            textEdit: TextEdit.replace(
                Range.create(Position.create(0, 5), Position.create(0, 7)),
                'on:click$2={$1}'
            ),
            insertTextFormat: InsertTextFormat.Snippet,
            command: undefined
        };

        if (isSvelte5Plus) {
            expected.sortText = 'zon:click';
        }

        assert.deepStrictEqual(onClick, expected);
    });

    it('provide event handler completions in svelte strict mode', async () => {
        const { plugin, document, configManager } = setup('<div on');
        configManager.update({ svelte: { format: { config: { svelteStrictMode: true } } } });

        const completions = await plugin.getCompletions(document, Position.create(0, 7));
        const onClick = completions?.items.find((item) => item.label === 'on:click');

        assert.deepStrictEqual(
            onClick?.textEdit,
            TextEdit.replace(
                Range.create(Position.create(0, 5), Position.create(0, 7)),
                'on:click$2="{$1}"'
            )
        );
    });

    it('does not provide completions inside of moustache tag', async () => {
        const { plugin, document } = setup('<div on:click={() =>');

        const completions = await plugin.getCompletions(document, Position.create(0, 20));
        assert.strictEqual(completions, null);

        const tagCompletion = plugin.doTagComplete(document, Position.create(0, 20));
        assert.strictEqual(tagCompletion, null);
    });

    it('does provide completions outside of moustache tag', async () => {
        const { plugin, document } = setup('<div on:click={bla} >');

        const completions = await plugin.getCompletions(document, Position.create(0, 21));
        assert.deepEqual(completions?.items[0], <CompletionItem>{
            filterText: '</div>',
            insertTextFormat: 2,
            kind: 10,
            label: '</div>',
            textEdit: {
                newText: '$0</div>',
                range: {
                    end: {
                        character: 21,
                        line: 0
                    },
                    start: {
                        character: 21,
                        line: 0
                    }
                }
            }
        });

        const tagCompletion = plugin.doTagComplete(document, Position.create(0, 21));
        assert.strictEqual(tagCompletion, '$0</div>');
    });

    it('does provide lang in completions', async () => {
        const { plugin, document } = setup('<sty');

        const completions = await plugin.getCompletions(document, Position.create(0, 4));
        assert.ok(Array.isArray(completions && completions.items));
        assert.ok(completions!.items.find((item) => item.label === 'style (lang="less")'));
    });

    it('does not provide lang in completions for attributes', async () => {
        const { plugin, document } = setup('<div sty');

        const completions = await plugin.getCompletions(document, Position.create(0, 8));
        assert.ok(Array.isArray(completions && completions.items));
        assert.strictEqual(
            completions!.items.find((item) => item.label === 'style (lang="less")'),
            undefined
        );
    });

    it('skip HTML completions for non-HTML trigger characters', async () => {
        const { plugin, document } = setup('<div><div>');

        const completions = await plugin.getCompletions(document, Position.create(0, 5), {
            triggerCharacter: '>',
            triggerKind: CompletionTriggerKind.TriggerCharacter
        });
        assert.strictEqual(completions, null);
    });

    it('provide emmet completions with >', async () => {
        const { plugin, document } = setup('div>');

        const completions = await plugin.getCompletions(document, Position.create(0, 5), {
            triggerCharacter: '>',
            triggerKind: CompletionTriggerKind.TriggerCharacter
        });
        assert.strictEqual(completions?.items[0]?.label, 'div>');
    });

    it('skip emmet completions right after start tag close', async () => {
        const { plugin, document } = setup('Test.a>');

        const completions = await plugin.getCompletions(document, Position.create(0, 5), {
            triggerCharacter: '>',
            triggerKind: CompletionTriggerKind.TriggerCharacter
        });
        assert.strictEqual(completions, null);
    });

    it('provides pug emmet completions inside template lang="pug"', async () => {
        const { plugin, document } = setup('<template lang="pug">\ndiv>\n</template>');

        const completions = await plugin.getCompletions(document, Position.create(1, 4), {
            triggerCharacter: '>',
            triggerKind: CompletionTriggerKind.TriggerCharacter
        });

        assert.strictEqual(completions?.items[0]?.label, 'div>');
        assert.strictEqual(completions?.items[0]?.textEdit?.newText, 'div ${0}');
        assert.strictEqual(completions?.items[0]?.documentation, 'div |');
    });

    it('provides html emmet completions outside template lang="pug"', async () => {
        const { plugin, document } = setup('<template lang="pug">\np\n</template>\ndiv>');

        const completions = await plugin.getCompletions(document, Position.create(3, 4), {
            triggerCharacter: '>',
            triggerKind: CompletionTriggerKind.TriggerCharacter
        });

        assert.strictEqual(completions?.items[0]?.label, 'div>');
        assert.strictEqual(completions?.items[0]?.textEdit?.newText, '<div>${0}</div>');
        assert.strictEqual(completions?.items[0]?.documentation, '<div>|</div>');
    });

    it('does not provide rename for element being uppercase', async () => {
        const { plugin, document } = setup('<Div></Div>');

        assert.deepStrictEqual(plugin.prepareRename(document, Position.create(0, 2)), null);
        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 2), 'p'), null);
    });

    it('does not provide rename for valid element but incorrect position #1', () => {
        const { plugin, document } = setup('<div on:click={ab => ab}>asd</div>');
        const newName = 'p';

        assert.deepStrictEqual(plugin.prepareRename(document, Position.create(0, 16)), null);
        assert.deepStrictEqual(plugin.prepareRename(document, Position.create(0, 5)), null);
        assert.deepStrictEqual(plugin.prepareRename(document, Position.create(0, 26)), null);

        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 16), newName), null);
        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 5), newName), null);
        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 26), newName), null);
    });

    it('does not provide rename for valid element but incorrect position #2', () => {
        const { plugin, document } = setup('<svelte:window on:click={ab => ab} />');
        const newName = 'p';

        assert.deepStrictEqual(plugin.prepareRename(document, Position.create(0, 33)), null);
        assert.deepStrictEqual(plugin.prepareRename(document, Position.create(0, 36)), null);

        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 33), newName), null);
        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 36), newName), null);
    });

    it('provides rename for element', () => {
        const { plugin, document } = setup('<div on:click={() => {}}></div>');
        const newName = 'p';

        const pepareRenameInfo = Range.create(Position.create(0, 1), Position.create(0, 4));
        assert.deepStrictEqual(
            plugin.prepareRename(document, Position.create(0, 2)),
            pepareRenameInfo
        );
        assert.deepStrictEqual(
            plugin.prepareRename(document, Position.create(0, 28)),
            pepareRenameInfo
        );

        const renameInfo = {
            changes: {
                [document.uri]: [
                    {
                        newText: 'p',
                        range: {
                            start: { line: 0, character: 1 },
                            end: { line: 0, character: 4 }
                        }
                    },
                    {
                        newText: 'p',
                        range: {
                            start: { line: 0, character: 27 },
                            end: { line: 0, character: 30 }
                        }
                    }
                ]
            }
        };
        assert.deepStrictEqual(plugin.rename(document, Position.create(0, 2), newName), renameInfo);
        assert.deepStrictEqual(
            plugin.rename(document, Position.create(0, 28), newName),
            renameInfo
        );
    });

    it('provides linked editing ranges', async () => {
        const { plugin, document } = setup('<div></div>');

        const ranges = plugin.getLinkedEditingRanges(document, Position.create(0, 3));
        assert.deepStrictEqual(ranges, {
            ranges: [
                { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } },
                { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }
            ],
            wordPattern:
                '(-?\\d*\\.\\d\\w*)|([^\\`\\~\\!\\@\\#\\^\\&\\*\\(\\)\\=\\+\\[\\{\\]\\}\\\\\\|\\;\\:\\\'\\"\\,\\<\\>\\/\\s]+)'
        });
    });

    it('provides folding range', () => {
        const { plugin, document, configManager } = setup('<div>\n  <div>\n  </div>\n  </div>');
        setFoldingRangeCapability(configManager);

        const ranges = plugin.getFoldingRanges(document);
        assert.deepStrictEqual(ranges, <FoldingRange[]>[{ startLine: 0, endLine: 2 }]);
    });

    it('provides folding range for element with arrow function handler', () => {
        const { plugin, document, configManager } = setup('<div \non:click={() => {}}\n />');
        setFoldingRangeCapability(configManager);

        const ranges = plugin.getFoldingRanges(document);
        assert.deepStrictEqual(ranges, <FoldingRange[]>[{ startLine: 0, endLine: 1 }]);
    });

    it('provides indent based folding range for template tag', () => {
        const { plugin, document, configManager } = setup(
            '<template lang="pug">\np\n  div\n</template>'
        );
        setFoldingRangeCapability(configManager);

        const ranges = plugin.getFoldingRanges(document);
        assert.deepStrictEqual(ranges, <FoldingRange[]>[
            { startLine: 0, endLine: 2 },
            { startLine: 1, endLine: 2 }
        ]);
    });

    it('provides folding range for element with arrow function handler', () => {
        const { plugin, document, configManager } = setup(
            [
                '{#if step < 1}',
                '    <div>',
                '        Not collapsible (Neither <!-- {#if} nor <div> -->)',
                '    </div>',
                '{/if}'
            ].join('\n')
        );
        setFoldingRangeCapability(configManager);

        const ranges = plugin.getFoldingRanges(document);
        assert.deepStrictEqual(ranges, <FoldingRange[]>[{ startLine: 1, endLine: 2 }]);
    });

    it('provide document highlight', () => {
        const { plugin, document } = setup('<div></div>');

        const highlight = plugin.findDocumentHighlight(document, Position.create(0, 1));

        assert.deepStrictEqual(highlight, <DocumentHighlight[]>[
            {
                range: {
                    start: {
                        line: 0,
                        character: 1
                    },
                    end: {
                        line: 0,
                        character: 4
                    }
                },
                kind: DocumentHighlightKind.Read
            },
            {
                range: {
                    start: {
                        line: 0,
                        character: 7
                    },
                    end: {
                        line: 0,
                        character: 10
                    }
                },
                kind: DocumentHighlightKind.Read
            }
        ]);
    });

    it('provide word highlight for unsupported languages', () => {
        const { plugin, document } = setup('<template lang="pug">\n  div\n  p</template>');

        const highlight = plugin.findDocumentHighlight(document, Position.create(1, 5));

        assert.deepStrictEqual(highlight, <DocumentHighlight[]>[
            {
                range: {
                    start: {
                        line: 1,
                        character: 2
                    },
                    end: {
                        line: 1,
                        character: 5
                    }
                },
                kind: DocumentHighlightKind.Text
            }
        ]);
    });

    it('provide directive completions', async () => {
        const { plugin, document } = setup('<div t');

        const completions = await plugin.getCompletions(document, Position.create(0, 6));
        const item = completions?.items.find((item) => item.label === 'transition:');
        assert.equal(item?.kind, CompletionItemKind.Keyword);
        assert.deepStrictEqual(item?.textEdit, {
            newText: 'transition:',
            range: {
                start: { line: 0, character: 5 },
                end: { line: 0, character: 6 }
            }
        });
    });

    if (!isSvelte5Plus) {
        return;
    }

    it('provide event handler completions (svelte 5+)', async () => {
        const { plugin, document } = setup('<div on');

        const completions = await plugin.getCompletions(document, Position.create(0, 7));
        const onClick = completions?.items.find((item) => item.label === 'onclick');

        const expected: CompletionItem = {
            label: 'onclick',
            kind: CompletionItemKind.Value,
            documentation: {
                kind: 'markdown',
                value: 'A pointing device button has been pressed and released on an element.'
            },
            textEdit: TextEdit.replace(
                Range.create(Position.create(0, 5), Position.create(0, 7)),
                'onclick={$1}'
            ),
            insertTextFormat: InsertTextFormat.Snippet,
            command: undefined
        };

        assert.deepStrictEqual(onClick, expected);
    });
});
