// Runner for the `fixtures` suite: opens the files of fixtures/basic, exercises the language
// features the Svelte TS7 middleware touches and records both the raw TS7 responses (via a spy
// middleware) and what VS Code ends up with (all providers merged). Expectations are checked
// afterwards by scripts/expectations.mjs.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
    createLogger,
    sleep,
    setupTsExtension,
    waitForSvelteLanguageServer,
    waitForStableDiagnostics,
    serializeRange,
    serializeLspDiagnostic,
    positionOf
} = require('./utils.cjs');

const OUT = process.env.E2E_OUT;
/** `--only a,b`: run only these probe groups (see `enabled(...)` below) */
const ONLY = process.env.E2E_ONLY ? process.env.E2E_ONLY.split(',') : undefined;
const enabled = (group) => !ONLY || ONLY.includes(group);

const FILES = [
    'Diag.svelte',
    'Legacy.svelte',
    'DupAttr.svelte',
    'Highlight.svelte',
    'Complete.svelte',
    'Inlay.svelte',
    'Stores.svelte',
    'StoreUser.svelte',
    'StoreAlias.svelte',
    'stores.ts',
    'Child.svelte',
    'TagComplete.svelte',
    'TagCompleteNoImports.svelte',
    'TagNoScript.svelte',
    'TagEmptyScript.svelte'
];

exports.run = async function run() {
    const log = createLogger(OUT + '.log');
    const out = { probes: [], only: ONLY };
    try {
        const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
        const ts = await setupTsExtension(
            [
                'textDocument/diagnostic',
                'textDocument/documentHighlight',
                'textDocument/completion',
                'textDocument/signatureHelp',
                'textDocument/hover',
                'textDocument/inlayHint',
                'textDocument/definition',
                'textDocument/references',
                'textDocument/rename',
                'textDocument/prepareRename'
            ],
            log
        );
        out.middlewareApi = typeof ts.api.registerLspMiddleware === 'function';

        const docs = {};
        for (const file of FILES) {
            docs[file] = await vscode.workspace.openTextDocument(path.join(ws, 'src', file));
            await vscode.window.showTextDocument(docs[file], { preview: false });
        }
        const client = await waitForSvelteLanguageServer();
        out.tsServerVersion = ts.serverVersion;
        out.contentMapperMode =
            !!client?.initializeResult?.customServerStatus?.experimental?.contentMapperModeEnabled;
        log('Svelte LS running, content mapper mode:', out.contentMapperMode);

        const probe = async (feature, name, file, run) => {
            const doc = docs[file];
            await vscode.window.showTextDocument(doc, { preview: false });
            const before = ts.raw.length;
            const start = Date.now();
            try {
                const { final, rawMethod, mapRaw, rawPick } = await run(doc);
                const rawEntries = rawMethod ? ts.rawSince(before, rawMethod) : [];
                // the $store middleware issues nested requests, the user's request is the first one
                const raw = rawEntries.length
                    ? rawEntries[rawPick === 'first' ? 0 : rawEntries.length - 1].result
                    : undefined;
                out.probes.push({
                    feature,
                    name,
                    file,
                    ms: Date.now() - start,
                    final,
                    raw: rawEntries.length ? mapRaw(raw) : 'not called'
                });
            } catch (error) {
                out.probes.push({ feature, name, file, error: String(error && error.stack) });
            }
        };

        // shared by the location and $store probes
        const locationText = (l) => {
            const uri = l.targetUri || l.uri;
            const range = l.targetSelectionRange || l.targetRange || l.range;
            return `${path.relative(ws, uri.fsPath ?? vscode.Uri.parse(uri).fsPath)}:${serializeRange(range).join(',')}`;
        };
        const lspLocationText = (l) => {
            const uri = vscode.Uri.parse(l.targetUri || l.uri);
            const range = l.targetSelectionRange || l.range;
            return `${path.relative(ws, uri.fsPath)}:${serializeRange(range).join(',')}`;
        };

        // --- diagnostics ---------------------------------------------------------------------
        if (enabled('diagnostics')) {
            // let every file get pulled once while visible
            for (const file of FILES) {
                await vscode.window.showTextDocument(docs[file], { preview: false });
                await sleep(1000);
            }
            for (const file of ['Diag.svelte', 'Legacy.svelte', 'DupAttr.svelte']) {
                await probe('diagnostics', file, file, async (doc) => {
                    const final = await waitForStableDiagnostics(doc.uri);
                    return { final, rawMethod: undefined };
                });
                const pulls = ts.raw.filter(
                    (r) => r.method === 'textDocument/diagnostic' && r.uri.endsWith(file)
                );
                const lastFull = pulls.reverse().find((r) => r.result && r.result.kind === 'full');
                out.probes[out.probes.length - 1].raw = lastFull
                    ? lastFull.result.items.map(serializeLspDiagnostic)
                    : 'not called';
            }
        }

        // --- document highlight ----------------------------------------------------------------
        if (enabled('highlight')) {
            const highlightProbes = [
                ['if-keyword', '{#if show', 2],
                ['if-identifier', '{#if show', 6],
                ['each-keyword', '{#each items', 3],
                ['each-else', '\t\t{:else}', 4],
                ['else-if', '{:else if', 3],
                ['if-else', '{:else}\n\t<p>hidden', 2],
                ['end-if', '{/if}', 2],
                ['html-tag', '<button', 2],
                ['identifier', 'onclick={toggle', 10],
                ['at-html', '{@html', 3]
            ];
            for (const [name, needle, delta] of highlightProbes) {
                await probe('highlight', name, 'Highlight.svelte', async (doc) => {
                    const res = await vscode.commands.executeCommand(
                        'vscode.executeDocumentHighlights',
                        doc.uri,
                        positionOf(doc, needle, delta)
                    );
                    return {
                        final: (res || []).map((h) => doc.getText(h.range)),
                        rawMethod: 'textDocument/documentHighlight',
                        mapRaw: (raw) =>
                            (raw || []).map((h) =>
                                doc.getText(
                                    new vscode.Range(
                                        h.range.start.line,
                                        h.range.start.character,
                                        h.range.end.line,
                                        h.range.end.character
                                    )
                                )
                            )
                    };
                });
            }
        }

        // --- completions -------------------------------------------------------------------------
        if (enabled('completion')) {
            const completionProbes = [
                ['script', 'let x = v', 9],
                ['event-handler', '=> v}', 4],
                ['template', '>{v}', 3],
                ['each-block', 'as i}{v', 7]
            ];
            for (const [name, needle, delta] of completionProbes) {
                await probe('completion', name, 'Complete.svelte', async (doc) => {
                    const list = await vscode.commands.executeCommand(
                        'vscode.executeCompletionItemProvider',
                        doc.uri,
                        positionOf(doc, needle, delta)
                    );
                    return {
                        final: list.items.map((i) =>
                            typeof i.label === 'string' ? i.label : i.label.label
                        ),
                        rawMethod: 'textDocument/completion',
                        mapRaw: (raw) =>
                            (Array.isArray(raw) ? raw : raw?.items || []).map((i) => i.label)
                    };
                });
            }
        }

        // --- signature help ------------------------------------------------------------------
        if (enabled('signatureHelp')) {
            const signatureProbes = [
                ['each-expression', 'Diag.svelte', '{#each [1, ', 10],
                ['component-prop', 'Diag.svelte', '<Child foo={', 12],
                ['user-function-in-prop', 'Inlay.svelte', 'value={add(5, ', 14]
            ];
            for (const [name, file, needle, delta] of signatureProbes) {
                await probe('signatureHelp', name, file, async (doc) => {
                    // Without a trigger character VS Code sends `triggerCharacter: null`, which TS7 rejects
                    // (InvalidParams), so pretend `,` was typed.
                    const help = await vscode.commands.executeCommand(
                        'vscode.executeSignatureHelpProvider',
                        doc.uri,
                        positionOf(doc, needle, delta),
                        ','
                    );
                    return {
                        final: (help?.signatures || []).map((s) => s.label),
                        rawMethod: 'textDocument/signatureHelp',
                        mapRaw: (raw) => (raw?.signatures || []).map((s) => s.label)
                    };
                });
            }
        }

        // --- hover -----------------------------------------------------------------------------
        if (enabled('hover')) {
            const hoverText = (contents) =>
                contents.map((c) => (typeof c === 'string' ? c : c.value)).join('\n');
            for (const [name, file, needle, delta] of [
                ['component-tag', 'Diag.svelte', '<Child foo', 2],
                ['variable', 'Diag.svelte', 'let count', 5]
            ]) {
                await probe('hover', name, file, async (doc) => {
                    const hovers = await vscode.commands.executeCommand(
                        'vscode.executeHoverProvider',
                        doc.uri,
                        positionOf(doc, needle, delta)
                    );
                    return {
                        final: (hovers || []).map((h) => hoverText(h.contents)),
                        rawMethod: 'textDocument/hover',
                        mapRaw: (raw) => (raw ? [JSON.stringify(raw.contents)] : [])
                    };
                });
            }
        }

        // --- inlay hints -----------------------------------------------------------------------
        if (enabled('inlayHints')) {
            await probe('inlayHints', 'whole-file', 'Inlay.svelte', async (doc) => {
                const range = new vscode.Range(0, 0, doc.lineCount, 0);
                const label = (l) => (typeof l === 'string' ? l : l.map((p) => p.value).join(''));
                const hints = await vscode.commands.executeCommand(
                    'vscode.executeInlayHintProvider',
                    doc.uri,
                    range
                );
                return {
                    final: (hints || []).map(
                        (h) => `${h.position.line}:${h.position.character} ${label(h.label)}`
                    ),
                    rawMethod: 'textDocument/inlayHint',
                    mapRaw: (raw) =>
                        (raw || []).map(
                            (h) => `${h.position.line}:${h.position.character} ${label(h.label)}`
                        )
                };
            });
        }

        // --- definitions / references ----------------------------------------------------------
        if (enabled('locations')) {
            const locationProbes = [
                ['definition', 'component-tag', 'Diag.svelte', '<Child foo', 2],
                ['definition', 'event-attribute', 'Diag.svelte', 'onclick={handler', 3],
                ['definition', 'store-subscription', 'Stores.svelte', "'ping', $store", 10],
                ['references', 'variable', 'Diag.svelte', 'let count', 5],
                ['references', 'store', 'Stores.svelte', 'const store', 7],
                ['references', 'prop', 'Child.svelte', 'let { value', 7]
            ];
            for (const [kind, name, file, needle, delta] of locationProbes) {
                await probe(kind, name, file, async (doc) => {
                    const command =
                        kind === 'definition'
                            ? 'vscode.executeDefinitionProvider'
                            : 'vscode.executeReferenceProvider';
                    const locations = await vscode.commands.executeCommand(
                        command,
                        doc.uri,
                        positionOf(doc, needle, delta)
                    );
                    return {
                        final: (locations || []).map(locationText),
                        rawMethod: `textDocument/${kind}`,
                        mapRaw: (raw) =>
                            (Array.isArray(raw) ? raw : raw ? [raw] : []).map(lspLocationText)
                    };
                });
            }
        }

        // --- $store <-> store ---------------------------------------------------------------------
        if (enabled('stores')) {
            // Rename results are recorded as the resulting file contents (only changed files), so the
            // expectations can check that the code still fits together.
            const applyEdits = async (edit) => {
                const files = {};
                for (const [uri, edits] of edit ? edit.entries() : []) {
                    const doc = await vscode.workspace.openTextDocument(uri);
                    let text = doc.getText();
                    const sorted = [...edits].sort(
                        (a, b) => doc.offsetAt(b.range.start) - doc.offsetAt(a.range.start)
                    );
                    for (const e of sorted) {
                        text =
                            text.slice(0, doc.offsetAt(e.range.start)) +
                            e.newText +
                            text.slice(doc.offsetAt(e.range.end));
                    }
                    files[path.relative(ws, uri.fsPath)] = text;
                }
                return files;
            };
            const rawEditFiles = (raw) =>
                Object.keys(raw?.changes ?? {})
                    .concat(
                        (raw?.documentChanges ?? []).map((c) => c.textDocument?.uri).filter(Boolean)
                    )
                    .map(
                        (uri) =>
                            path.relative(ws, vscode.Uri.parse(uri).fsPath) +
                            ': ' +
                            JSON.stringify(
                                (
                                    raw.changes?.[uri] ??
                                    raw.documentChanges.find((c) => c.textDocument?.uri === uri)
                                        ?.edits ??
                                    []
                                ).map((e) => e.newText)
                            )
                    );
            const renameProbes = [
                ['local-from-$store', 'Stores.svelte', "'ping', $store", 10, 'renamed'],
                ['local-from-store', 'Stores.svelte', 'const store', 7, 'renamed'],
                ['imported-from-declaration', 'stores.ts', 'const count', 7, 'total'],
                ['imported-from-$store', 'StoreUser.svelte', '{$count}', 3, 'total']
            ];
            for (const [name, file, needle, delta, newName] of renameProbes) {
                await probe('storeRename', name, file, async (doc) => {
                    const edit = await vscode.commands.executeCommand(
                        'vscode.executeDocumentRenameProvider',
                        doc.uri,
                        positionOf(doc, needle, delta),
                        newName
                    );
                    return {
                        final: await applyEdits(edit),
                        rawMethod: 'textDocument/rename',
                        rawPick: 'first',
                        mapRaw: rawEditFiles
                    };
                });
            }
            await probe('storePrepareRename', '$store', 'Stores.svelte', async (doc) => {
                const result = await vscode.commands.executeCommand(
                    'vscode.prepareRename',
                    doc.uri,
                    positionOf(doc, "'ping', $store", 10)
                );
                return {
                    final: result ? [doc.getText(result.range), result.placeholder] : [],
                    rawMethod: 'textDocument/prepareRename',
                    rawPick: 'first',
                    mapRaw: (raw) => [JSON.stringify(raw)]
                };
            });
            const storeLocationProbes = [
                ['references', 'imported-$store', 'StoreUser.svelte', '{$count}', 3],
                ['references', 'imported-store-declaration', 'stores.ts', 'const count', 7],
                ['definition', 'imported-$store', 'StoreUser.svelte', '{$count}', 3]
            ];
            for (const [kind, name, file, needle, delta] of storeLocationProbes) {
                await probe(`store-${kind}`, name, file, async (doc) => {
                    const locations = await vscode.commands.executeCommand(
                        kind === 'definition'
                            ? 'vscode.executeDefinitionProvider'
                            : 'vscode.executeReferenceProvider',
                        doc.uri,
                        positionOf(doc, needle, delta)
                    );
                    const text = async (l) => {
                        const uri = l.targetUri || l.uri;
                        const range = l.targetSelectionRange || l.range;
                        const target = await vscode.workspace.openTextDocument(uri);
                        return `${path.relative(ws, uri.fsPath)}:${target.getText(range)}`;
                    };
                    return {
                        final: (await Promise.all((locations || []).map(text))).sort(),
                        rawMethod: `textDocument/${kind}`,
                        rawPick: 'first',
                        mapRaw: (raw) =>
                            (Array.isArray(raw) ? raw : raw ? [raw] : []).map(lspLocationText)
                    };
                });
            }
        }

        // --- component tag completions ----------------------------------------------------------
        // `<|` and `<C|` in TagComplete.svelte (edited in place, reverted afterwards)
        if (enabled('tagCompletion')) {
            for (const [name, file, typed, triggerCharacter, cursor = typed.length] of [
                ['open', 'TagComplete.svelte', '<', '<'],
                ['partial', 'TagComplete.svelte', '<C', undefined],
                ['lowercase', 'TagComplete.svelte', '<d', undefined],
                ['auto-import', 'TagComplete.svelte', '<Di', undefined],
                ['auto-import-no-imports', 'TagCompleteNoImports.svelte', '<Di', undefined],
                ['expression', 'TagCompleteNoImports.svelte', '{mou}', undefined, 4],
                ['expression-with-imports', 'TagComplete.svelte', '{mou}', undefined, 4]
            ]) {
                const doc = docs[file];
                const editor = await vscode.window.showTextDocument(doc, { preview: false });
                const start = positionOf(doc, '<div>\n\t', 7);
                await probe('tagCompletion', name, file, async () => {
                    const rawBefore = ts.raw.length;
                    await editor.edit((edit) => edit.insert(start, typed));
                    await sleep(300);
                    try {
                        const list = await vscode.commands.executeCommand(
                            'vscode.executeCompletionItemProvider',
                            doc.uri,
                            start.translate(0, cursor),
                            triggerCharacter
                        );
                        const label = (i) =>
                            typeof i.label === 'string' ? i.label : i.label.label;
                        // all TS7 requests incl. the extra one at the script end, for debugging
                        const requests = ts.raw
                            .slice(rawBefore)
                            .filter((q) => q.method === 'textDocument/completion')
                            .map((q) => {
                                const items = Array.isArray(q.result) ? q.result : q.result?.items;
                                return {
                                    position: `${q.position.line}:${q.position.character}`,
                                    items: items?.length ?? null,
                                    sample: (items || [])
                                        .filter((i) => i.data?.autoImport && /^[A-Z]/.test(i.label))
                                        .filter(
                                            (i, index) =>
                                                index < 5 ||
                                                /svelte/.test(i.data.autoImport.moduleSpecifier)
                                        )
                                        .map((i) => ({
                                            label: i.label,
                                            kind: i.kind,
                                            detail: i.detail,
                                            labelDetails: i.labelDetails,
                                            data: i.data
                                        }))
                                };
                            });
                        return {
                            final: {
                                isIncomplete: !!list.isIncomplete,
                                labels: list.items.map(label),
                                // what accepting `Diag` would insert
                                diag: list.items
                                    .filter((i) => label(i) === 'Diag')
                                    .map((i) => ({
                                        insertText:
                                            typeof i.insertText === 'string'
                                                ? i.insertText
                                                : i.insertText?.value,
                                        additionalTextEdits: (i.additionalTextEdits || []).map(
                                            (e) => e.newText
                                        )
                                    })),
                                requests
                            },
                            rawMethod: 'textDocument/completion',
                            rawPick: 'first',
                            mapRaw: (raw) => ({
                                isIncomplete: raw?.isIncomplete,
                                labels: (Array.isArray(raw) ? raw : raw?.items || []).map(
                                    (i) => i.label
                                )
                            })
                        };
                    } finally {
                        await vscode.commands.executeCommand('workbench.action.files.revert');
                    }
                });
            }
        }

        // --- auto-import edits ------------------------------------------------------------------
        // Accepting a component auto-import: records the file text after applying the item's
        // additional edits. Items are resolved (`itemResolveCount`), so this covers
        // `completionItem/resolve`, which recomputes the import edit, too.
        if (enabled('importEdits')) {
            for (const [name, file, needle, delta, typed, label, module, cursor = typed.length] of [
                ['no-script', 'TagNoScript.svelte', '<Child', 6, '', 'Child', './Child.svelte'],
                [
                    'empty-script',
                    'TagEmptyScript.svelte',
                    '<div>\n\t',
                    7,
                    '<Di',
                    'Diag',
                    './Diag.svelte'
                ],
                [
                    'script',
                    'TagCompleteNoImports.svelte',
                    '<div>\n\t',
                    7,
                    '<Di',
                    'Diag',
                    './Diag.svelte'
                ],
                [
                    'script-with-imports',
                    'TagComplete.svelte',
                    '<div>\n\t',
                    7,
                    '<Di',
                    'Diag',
                    './Diag.svelte'
                ],
                [
                    'script-body-with-imports',
                    'Diag.svelte',
                    'const unused = 1;',
                    17,
                    '\n\tconst s = writ',
                    'writable',
                    'svelte/store'
                ],
                [
                    'template-expr-with-imports',
                    'TagComplete.svelte',
                    '<div>\n\t',
                    7,
                    '{mou}',
                    'mount',
                    'svelte',
                    4
                ]
            ]) {
                const doc = docs[file];
                const editor = await vscode.window.showTextDocument(doc, { preview: false });
                await probe('importEdits', name, file, async () => {
                    const start = positionOf(doc, needle, delta);
                    if (typed) {
                        await editor.edit((edit) => edit.insert(start, typed));
                        await sleep(300);
                    }
                    try {
                        const list = await vscode.commands.executeCommand(
                            'vscode.executeCompletionItemProvider',
                            doc.uri,
                            doc.positionAt(doc.offsetAt(start) + cursor),
                            undefined,
                            1000
                        );
                        const labelOf = (i) =>
                            typeof i.label === 'string' ? i.label : i.label.label;
                        const candidates = list.items.filter((i) => labelOf(i) === label);
                        const item = candidates.find((i) =>
                            (i.additionalTextEdits || []).some((e) => e.newText.includes(module))
                        );
                        let text = doc.getText();
                        const edits = [...((item && item.additionalTextEdits) || [])].sort(
                            (a, b) => doc.offsetAt(b.range.start) - doc.offsetAt(a.range.start)
                        );
                        for (const e of edits) {
                            text =
                                text.slice(0, doc.offsetAt(e.range.start)) +
                                e.newText +
                                text.slice(doc.offsetAt(e.range.end));
                        }
                        return {
                            final: {
                                found: !!item,
                                labels: candidates.map(labelOf),
                                generatedLabels: list.items
                                    .map(labelOf)
                                    .filter((l) => l.endsWith('__SvelteComponent_')),
                                text
                            },
                            rawMethod: undefined
                        };
                    } finally {
                        await vscode.commands.executeCommand('workbench.action.files.revert');
                    }
                });
            }
        }

        // --- typing a component tag ---------------------------------------------------------------
        // Types `<Ch` character by character, like a user, and records which completion requests
        // reach TS7 (VS Code only asks a provider again while typing if its last list was
        // `isIncomplete` and non-empty), then accepts the selected suggestion.
        if (enabled('typing')) {
            await probe('typing', 'component-tag', 'TagComplete.svelte', async (doc) => {
                const editor = await vscode.window.showTextDocument(doc, { preview: false });
                const start = positionOf(doc, '<div>\n\t', 7);
                editor.selection = new vscode.Selection(start, start);
                // `type` only reaches an editor with text focus, which needs a focused window. If
                // the window doesn't get focus (e.g. WSLg while the user works in another window),
                // fall back to edits + an explicit suggest trigger. VS Code's suggest model reacts
                // to the cursor moves the same way (re-asks only incomplete providers).
                await vscode.commands.executeCommand('workbench.action.focusWindow');
                await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
                await sleep(500);
                let mode = 'type';
                const typeText = async (text, first) => {
                    const length = doc.getText().length;
                    if (mode === 'type') {
                        await vscode.commands.executeCommand('type', { text });
                        await sleep(100);
                        if (doc.getText().length !== length) {
                            return;
                        }
                        mode = 'edit';
                    }
                    await editor.edit((edit) => edit.insert(editor.selection.active, text));
                    if (first) {
                        await vscode.commands.executeCommand('editor.action.triggerSuggest');
                    }
                };
                const steps = [];
                for (const [i, text] of ['<', 'C', 'h'].entries()) {
                    const before = ts.raw.length;
                    await typeText(text, i === 0);
                    await sleep(1500);
                    steps.push({
                        text: doc.lineAt(start.line).text.trim(),
                        tsRequests: ts.rawSince(before, 'textDocument/completion').map((r) => {
                            const items = Array.isArray(r.result) ? r.result : r.result?.items;
                            return {
                                character: r.position.character,
                                triggerKind: r.context?.triggerKind,
                                triggerCharacter: r.context?.triggerCharacter,
                                items: items ? items.length : null,
                                isIncomplete: r.result?.isIncomplete,
                                hasChild: !!items?.some((i) => i.label === 'Child')
                            };
                        })
                    });
                }
                await vscode.commands.executeCommand('acceptSelectedSuggestion');
                await sleep(300);
                const accepted = doc.lineAt(start.line).text.trim();
                await vscode.commands.executeCommand('workbench.action.files.revert');
                return { final: { mode, steps, accepted }, rawMethod: undefined };
            });
        }

        log('done');
    } catch (error) {
        out.error = String((error && error.stack) || error);
        log('ERROR', out.error);
    }
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
};
