// Runner for the `features` suite (fixtures/features): the content mapper mode feature gaps
// compared with TS6 mode. Writes `{ checks, raw }`; each check is the
// behaviour we want, so a FAIL is an open gap. The fixture is restored afterwards.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
    createLogger,
    sleep,
    waitFor,
    setupTsExtension,
    waitForSvelteLanguageServer,
    serializeRange
} = require('./utils.cjs');

const OUT = process.env.E2E_OUT;
const ONLY = process.env.E2E_ONLY ? process.env.E2E_ONLY.split(',') : undefined;
const enabled = (group) => !ONLY || ONLY.includes(group);

function snapshotDir(dir) {
    const files = new Map();
    const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, entry.name);
            if (entry.isDirectory()) {
                if (entry.name !== 'node_modules') walk(full);
            } else {
                files.set(full, fs.readFileSync(full, 'utf8'));
            }
        }
    };
    walk(dir);
    return files;
}

function restoreDir(dir, files) {
    const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, entry.name);
            if (entry.isDirectory()) {
                if (entry.name !== 'node_modules') walk(full);
            } else if (!files.has(full)) {
                fs.rmSync(full);
            }
        }
    };
    walk(dir);
    for (const [file, content] of files) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) {
            fs.writeFileSync(file, content);
        }
    }
}

/** DocumentSymbol[] | SymbolInformation[] -> flat names */
function symbolNames(symbols) {
    const names = [];
    const visit = (s) => {
        names.push(s.name);
        (s.children || []).forEach(visit);
    };
    (symbols || []).forEach(visit);
    return names;
}

function labelOf(item) {
    return typeof item.label === 'string' ? item.label : item.label.label;
}

/** Applies a WorkspaceEdit's text edits for `uri` to `text` (edits don't overlap) */
function applyEdits(text, edits, doc) {
    const sorted = [...edits].sort(
        (a, b) => doc.offsetAt(b.range.start) - doc.offsetAt(a.range.start)
    );
    for (const edit of sorted) {
        text =
            text.slice(0, doc.offsetAt(edit.range.start)) +
            edit.newText +
            text.slice(doc.offsetAt(edit.range.end));
    }
    return text;
}

exports.run = async function run() {
    const log = createLogger(OUT + '.log');
    const out = { checks: [], raw: {} };
    const check = (id, ok, detail) => {
        out.checks.push({
            id,
            ok: !!ok,
            detail: detail === undefined ? undefined : String(detail)
        });
        log(ok ? 'PASS' : 'FAIL', id, detail ?? '');
    };
    const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const original = snapshotDir(ws);
    // the formatting group writes a workspace setting for a moment (VS Code creates .vscode/)
    const hadVscodeDir = fs.existsSync(path.join(ws, '.vscode'));
    const src = (file) => path.join(ws, 'src', file);
    try {
        const ts = await setupTsExtension(
            [
                'textDocument/documentSymbol',
                'textDocument/rangeFormatting',
                'textDocument/formatting',
                'textDocument/foldingRange',
                'textDocument/codeAction',
                'textDocument/completion'
            ],
            log
        );
        const docs = {};
        for (const file of [
            'Probe.svelte',
            'Attr.svelte',
            'Fix.svelte',
            'RenameImporter.svelte',
            'renameImporter.ts',
            'sharedImporter.ts',
            'lib/Renamed.svelte',
            'AddLang.svelte',
            'Unresolved.svelte'
        ]) {
            docs[file] = await vscode.workspace.openTextDocument(src(file));
            await vscode.window.showTextDocument(docs[file], { preview: false });
        }
        const client = await waitForSvelteLanguageServer();
        out.contentMapperMode =
            !!client?.initializeResult?.customServerStatus?.experimental?.contentMapperModeEnabled;
        // features-ts6 runs the same runner in TS6 mode (E2E_EXPECT_MAPPER=0)
        const expectMapper = process.env.E2E_EXPECT_MAPPER !== '0';
        check(
            `setup: ${expectMapper ? 'content mapper' : 'TS6'} mode`,
            out.contentMapperMode === expectMapper
        );
        out.tsServerVersion = ts.serverVersion;
        // let TS7 load the project
        await vscode.window.showTextDocument(docs['Probe.svelte'], { preview: false });
        await sleep(3000);
        const rawLast = (method, file) =>
            [...ts.raw].reverse().find((r) => r.method === method && r.uri.endsWith(file))?.result;

        const probe = docs['Probe.svelte'];
        const at = (doc, needle, delta = 0) => {
            const index = doc.getText().indexOf(needle);
            if (index < 0) throw new Error(`${needle} not in ${doc.uri.fsPath}`);
            return doc.positionAt(index + delta);
        };

        // --- document symbols ------------------------------------------------------------------
        if (enabled('symbols')) {
            const symbols = await vscode.commands.executeCommand(
                'vscode.executeDocumentSymbolProvider',
                probe.uri
            );
            const names = symbolNames(symbols);
            out.raw.symbols = {
                final: names,
                ts7: symbolNames(rawLast('textDocument/documentSymbol', 'Probe.svelte'))
            };
            const expected = ['Item', 'items', 'count', 'increment', 'obj', 'Foo', 'bar'];
            const missing = expected.filter((n) => !names.includes(n));
            check(
                'symbols: script declarations in the outline',
                missing.length === 0,
                `missing ${missing.join(', ') || '-'}; got ${names.join(', ')}`
            );
            const generated = names.filter((n) => /^\$\$|__sveltets|svelteHTML/.test(n));
            check('symbols: no generated names', generated.length === 0, generated.join(', '));
            const dupes = names.filter((n, i) => expected.includes(n) && names.indexOf(n) !== i);
            check('symbols: script declarations once', dupes.length === 0, dupes.join(', '));
        }

        // --- linked editing --------------------------------------------------------------------
        if (enabled('linkedEditing')) {
            const result = await vscode.commands.executeCommand(
                '_executeLinkedEditingProvider',
                probe.uri,
                at(probe, '<div class', 2)
            );
            // internal command: editor `IRange`s (1-based)
            out.raw.linkedEditing =
                result &&
                result.ranges &&
                result.ranges.map((r) => [
                    r.startLineNumber - 1,
                    r.startColumn - 1,
                    r.endLineNumber - 1,
                    r.endColumn - 1
                ]);
            const open = at(probe, '<div class', 1);
            const close = at(probe, '</div>', 2);
            check(
                'linkedEditing: <div> open and close tag',
                JSON.stringify(out.raw.linkedEditing) ===
                    JSON.stringify([
                        [open.line, open.character, open.line, open.character + 3],
                        [close.line, close.character, close.line, close.character + 3]
                    ]),
                JSON.stringify(out.raw.linkedEditing)
            );
        }

        // --- formatting ------------------------------------------------------------------------
        if (enabled('formatting')) {
            const fullRange = new vscode.Range(0, 0, probe.lineCount, 0);
            const rangeEdits = await vscode.commands.executeCommand(
                'vscode.executeFormatRangeProvider',
                probe.uri,
                fullRange,
                { tabSize: 4, insertSpaces: false }
            );
            out.raw.rangeFormatting = (rangeEdits || []).map((e) => [
                serializeRange(e.range),
                e.newText
            ]);
            // No formatting middleware any more: the mapper's span map turns TS7's Formatting
            // feature off, so these check TS7 itself (whole-document formatting: LS test
            // features/FormattingProvider.test.ts)
            const rawRange = rawLast('textDocument/rangeFormatting', 'Probe.svelte');
            check(
                'formatting: TS7 does not range-format Svelte files',
                !rangeEdits || rangeEdits.length === 0,
                `${JSON.stringify(out.raw.rangeFormatting)}; TS7 itself: ${rawRange ? rawRange.length : 'no response'} edits`
            );
            const onTypeEdits = await vscode.commands.executeCommand(
                'vscode.executeFormatOnTypeProvider',
                probe.uri,
                at(probe, 'count++', 7),
                ';',
                { tabSize: 4, insertSpaces: false }
            );
            check(
                'formatting: TS7 does not on-type-format Svelte files',
                !onTypeEdits || onTypeEdits.length === 0,
                JSON.stringify(onTypeEdits)
            );

            // Two formatters are registered for Svelte files in mapper mode (TS7's stays registered,
            // it returns no edits). The extension contributes no default (it would override users'
            // own choices, also in TS6 mode); users set it themselves (README). (Format on save
            // can't be driven from here: the same probe fails in TS6 mode.)
            const inspection = vscode.workspace
                .getConfiguration('editor', { languageId: 'svelte' })
                .inspect('defaultFormatter');
            out.raw.defaultFormatter = inspection;
            check(
                'formatting: no contributed or written [svelte] default formatter',
                inspection.defaultLanguageValue === undefined &&
                    inspection.globalLanguageValue === undefined &&
                    inspection.workspaceLanguageValue === undefined,
                JSON.stringify(inspection)
            );
            const documentEdits = await vscode.commands.executeCommand(
                'vscode.executeFormatDocumentProvider',
                probe.uri,
                { tabSize: 4, insertSpaces: false }
            );
            const formatted = applyEdits(probe.getText(), documentEdits || [], probe);
            check(
                'formatting: the Svelte formatter formats the script',
                formatted.includes('function increment()') &&
                    formatted.includes('<span>{count}</span>'),
                formatted.split('\n').slice(5, 9).join(' | ')
            );

            // Whole-document formatting by TS7 itself: make it the default for Svelte files for a
            // moment and run "Format Document" (mapper mode only; TS7 serves no Svelte files in TS6)
            if (expectMapper) {
                const editorConfig = vscode.workspace.getConfiguration('editor', {
                    languageId: 'svelte'
                });
                const target = vscode.ConfigurationTarget.Workspace;
                await editorConfig.update(
                    'defaultFormatter',
                    'TypeScriptTeam.native-preview',
                    target,
                    true
                );
                try {
                    await vscode.window.showTextDocument(probe, { preview: false });
                    const before = probe.getText();
                    const rawBefore = ts.raw.length;
                    const askedSince = () =>
                        ts.raw
                            .slice(rawBefore)
                            .filter((r) => r.method === 'textDocument/formatting');
                    // the new default isn't always in effect for the first run: retry until VS Code
                    // picks TS7's formatter
                    for (let attempt = 0; attempt < 3 && !askedSince().length; attempt++) {
                        await sleep(500);
                        await vscode.commands.executeCommand('editor.action.formatDocument');
                        await sleep(500);
                    }
                    const asked = askedSince();
                    const edits = asked.flatMap((r) => r.result || []);
                    check(
                        'formatting: TS7 as the chosen formatter returns no edits',
                        asked.length > 0 && edits.length === 0 && probe.getText() === before,
                        `TS7 asked ${asked.length}x, ${edits.length} edits, document ${probe.getText() === before ? 'unchanged' : 'changed'}`
                    );
                    if (probe.getText() !== before) {
                        await vscode.commands.executeCommand('undo');
                    }
                } finally {
                    await editorConfig.update('defaultFormatter', undefined, target, true);
                }
            }
        }

        // --- folding ---------------------------------------------------------------------------
        if (enabled('folding')) {
            const doc = docs['Probe.svelte'];
            const ranges = await vscode.commands.executeCommand(
                'vscode.executeFoldingRangeProvider',
                doc.uri
            );
            out.raw.folding = {
                final: (ranges || []).map((r) => [r.start, r.end, r.kind]),
                ts7: rawLast('textDocument/foldingRange', 'Probe.svelte')
            };
            const starts = (ranges || []).map((r) => r.start);
            const dupes = starts.filter((s, i) => starts.indexOf(s) !== i);
            check(
                'folding: one range per start line',
                dupes.length === 0,
                JSON.stringify(out.raw.folding.final)
            );
            check(
                'folding: script and template ranges present',
                starts.includes(at(doc, '<script').line) &&
                    starts.includes(at(doc, '{#if').line) &&
                    starts.includes(at(doc, 'function').line),
                JSON.stringify(out.raw.folding.final)
            );
        }

        // --- completion dedupe -----------------------------------------------------------------
        if (enabled('completion')) {
            const doc = docs['Attr.svelte'];
            await vscode.window.showTextDocument(doc, { preview: false });
            for (const [name, needle, delta, expected] of [
                ['event attribute', '<input on', 9, ['onintrostart', 'on:introstart', 'onclick']],
                ['aria attribute', '<div aria', 9, ['aria-label']],
                // Svelte 5 event attributes stay next to the legacy directive
                ['next to a modern handler', '<div onclick={handler} on', 25, ['onintrostart']],
                // props on whitespace in an empty component start tag (`<Child | />`)
                ['component props on whitespace', '<Child  />', 7, ['value', 'req']],
                // props after a one-letter prefix (from the mapper stream; was a known gap)
                ['component props', '<Child v', 8, ['value', 'req']]
            ]) {
                const list = await vscode.commands.executeCommand(
                    'vscode.executeCompletionItemProvider',
                    doc.uri,
                    at(doc, needle, delta)
                );
                const labels = list.items.map(labelOf);
                const counts = new Map();
                labels.forEach((l) => counts.set(l, (counts.get(l) || 0) + 1));
                const dupes = [...counts].filter(([, c]) => c > 1).map(([l]) => l);
                out.raw[`completion/${name}`] = { total: labels.length, dupes: dupes.length };
                check(
                    `completion/${name}: no duplicate labels`,
                    dupes.length === 0,
                    `${dupes.length} of ${labels.length} duplicated, e.g. ${dupes.slice(0, 8).join(', ')}`
                );
                const missing = expected.filter((label) => !labels.includes(label));
                check(
                    `completion/${name}: offers ${expected.join(', ')}`,
                    missing.length === 0,
                    `missing ${missing.join(', ')} of ${labels.length}`
                );
            }
        }

        // --- code actions ----------------------------------------------------------------------
        if (enabled('codeActions')) {
            const doc = docs['Fix.svelte'];
            await vscode.window.showTextDocument(doc, { preview: false });
            const diagnostic = await waitFor(
                () =>
                    vscode.languages
                        .getDiagnostics(doc.uri)
                        .find((d) => d.message.includes("'onMount'")),
                20000
            );
            const actions = diagnostic
                ? await vscode.commands.executeCommand(
                      'vscode.executeCodeActionProvider',
                      doc.uri,
                      diagnostic.range,
                      vscode.CodeActionKind.QuickFix.value
                  )
                : [];
            const importFix = (actions || []).find((a) => /import/i.test(a.title));
            out.raw.codeActions = (actions || []).map((a) => a.title);
            const edits = importFix?.edit?.get(doc.uri) ?? [];
            const result = applyEdits(doc.getText(), edits, doc);
            out.raw.codeActionResult = result;
            check(
                'codeActions: import quick fix for a template identifier',
                !!importFix,
                JSON.stringify(out.raw.codeActions)
            );
            check(
                'codeActions: import goes into the script, indented like it',
                // TS puts a blank line after a new import block
                /<script lang="ts">\n\timport \{ onMount \} from ['"]svelte['"];?\n\n?\tlet n/.test(
                    result
                ),
                JSON.stringify(result.split('</script>')[0])
            );
        }

        // --- unresolved Svelte import (TS2307 from the mapper stream's middleware) --------------
        if (enabled('unresolvedImport')) {
            const doc = docs['Unresolved.svelte'];
            await vscode.window.showTextDocument(doc, { preview: false });
            const missing = await waitFor(
                () =>
                    vscode.languages
                        .getDiagnostics(doc.uri)
                        .find(
                            (d) =>
                                Number(typeof d.code === 'object' ? d.code.value : d.code) === 2307
                        ),
                20000
            );
            out.raw.unresolvedImport = vscode.languages
                .getDiagnostics(doc.uri)
                .map((d) => [
                    d.source,
                    typeof d.code === 'object' ? d.code.value : d.code,
                    d.message,
                    serializeRange(d.range)
                ]);
            const line = missing && doc.lineAt(missing.range.start.line).text;
            check(
                'unresolvedImport: TS2307 on the import of a missing .svelte file',
                !!missing && line.includes('./Missing.svelte'),
                JSON.stringify(out.raw.unresolvedImport)
            );
        }

        // --- add lang="ts" (TS7 diagnostic, action from the Svelte LS) ---------------------------
        if (enabled('addLangTs')) {
            const doc = docs['AddLang.svelte'];
            await vscode.window.showTextDocument(doc, { preview: false });
            const diagnostic = await waitFor(
                () =>
                    vscode.languages
                        .getDiagnostics(doc.uri)
                        .find(
                            (d) =>
                                Number(typeof d.code === 'object' ? d.code.value : d.code) === 8010
                        ),
                20000
            );
            out.raw.addLangDiagnostics = vscode.languages
                .getDiagnostics(doc.uri)
                .map((d) => [d.source, d.code, d.message]);
            const actions = diagnostic
                ? await vscode.commands.executeCommand(
                      'vscode.executeCodeActionProvider',
                      doc.uri,
                      diagnostic.range,
                      vscode.CodeActionKind.QuickFix.value
                  )
                : [];
            out.raw.addLangActions = (actions || []).map((a) => a.title);
            const action = (actions || []).find((a) => a.title === 'Add lang="ts" to <script> tag');
            const result = applyEdits(doc.getText(), action?.edit?.get(doc.uri) ?? [], doc);
            check(
                'addLangTs: offered for a type annotation in a JS script (TS8010)',
                !!action,
                JSON.stringify({
                    diagnostics: out.raw.addLangDiagnostics,
                    actions: out.raw.addLangActions
                })
            );
            check(
                'addLangTs: adds lang="ts"',
                result.startsWith('<script lang="ts">\n\tlet n: number = 1;'),
                JSON.stringify(result)
            );
        }

        // --- file references -------------------------------------------------------------------
        if (enabled('fileReferences')) {
            const refs = await client
                .sendRequest('$/getFileReferences', vscode.Uri.file(src('Child.svelte')).toString())
                .catch((e) => String(e));
            const files = Array.isArray(refs)
                ? refs.map((r) => path.relative(ws, vscode.Uri.parse(r.uri).fsPath)).sort()
                : refs;
            out.raw.fileReferences = files;
            check(
                'fileReferences: importers of Child.svelte',
                Array.isArray(files) &&
                    files.includes(path.join('src', 'lib', 'Renamed.svelte')) &&
                    files.includes(path.join('src', 'Probe.svelte')),
                JSON.stringify(files)
            );
        }

        // --- rename file -----------------------------------------------------------------------
        if (enabled('renameFile')) {
            const edit = new vscode.WorkspaceEdit();
            edit.renameFile(
                vscode.Uri.file(src('lib/Renamed.svelte')),
                vscode.Uri.file(src('Moved.svelte'))
            );
            const applied = await vscode.workspace.applyEdit(edit);
            const importer = docs['RenameImporter.svelte'];
            const tsImporter = docs['renameImporter.ts'];
            const updated = await waitFor(
                () =>
                    importer.getText().includes("'./Moved.svelte'") &&
                    tsImporter.getText().includes("'./Moved.svelte'"),
                10000
            );
            out.raw.renameFile = {
                applied,
                svelteImporter: importer.getText().split('\n')[1],
                tsImporter: tsImporter.getText().split('\n')[0]
            };
            check(
                'renameFile: imports in .svelte and .ts importers updated',
                !!updated,
                JSON.stringify(out.raw.renameFile)
            );
            const moved = vscode.workspace.textDocuments.find((d) =>
                d.uri.fsPath.endsWith('Moved.svelte')
            );
            const movedText = moved
                ? moved.getText()
                : fs.readFileSync(src('Moved.svelte'), 'utf8');
            check(
                "renameFile: the moved file's own relative imports updated",
                movedText.includes("'./Child.svelte'"),
                movedText.split('\n')[1]
            );

            // a TS file with importers in a Svelte and a TS file: TS7 and we must not both edit
            const tsEdit = new vscode.WorkspaceEdit();
            tsEdit.renameFile(
                vscode.Uri.file(src('shared.ts')),
                vscode.Uri.file(src('lib/shared.ts'))
            );
            await vscode.workspace.applyEdit(tsEdit);
            const sharedImporter = docs['sharedImporter.ts'];
            await waitFor(
                () =>
                    importer.getText().includes("'./lib/shared'") &&
                    sharedImporter.getText().includes("'./lib/shared'"),
                10000
            );
            const svelteLine = importer.getText().split('\n')[2];
            const tsLine = sharedImporter.getText().split('\n')[0];
            check(
                'renameFile: TS file renamed -> Svelte and TS importers updated once',
                svelteLine === "\timport { shared } from './lib/shared';" &&
                    tsLine === "import { shared } from './lib/shared';",
                JSON.stringify([svelteLine, tsLine])
            );
        }
    } catch (error) {
        out.error = String(error && error.stack);
        log('error', out.error);
    } finally {
        await vscode.commands.executeCommand('workbench.action.files.revertAll').then(
            () => {},
            () => {}
        );
        restoreDir(ws, original);
        if (!hadVscodeDir) fs.rmSync(path.join(ws, '.vscode'), { recursive: true, force: true });
        fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
    }
};
