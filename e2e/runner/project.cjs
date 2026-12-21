// Runner for the `project` suite: opens files of a real project (E2E_FILES, relative to the
// workspace) and records raw TS7 vs final diagnostics and the completion counts at the end of the
// instance script. Meant as a smoke test against real-world code, no expectations.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
    createLogger,
    sleep,
    setupTsExtension,
    waitForSvelteLanguageServer,
    waitForStableDiagnostics,
    serializeLspDiagnostic
} = require('./utils.cjs');

const OUT = process.env.E2E_OUT;
const FILES = (process.env.E2E_FILES || '').split(',').filter(Boolean);
const isGenerated = (label) =>
    /^(__sveltets|\$\$_|\$\$render|\$\$ComponentProps|svelteHTML|svelteNative)|__SvelteComponent_$/.test(
        label
    );

exports.run = async function run() {
    const log = createLogger(OUT + '.log');
    const out = { files: {} };
    try {
        const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
        const ts = await setupTsExtension(
            ['textDocument/diagnostic', 'textDocument/completion'],
            log
        );
        const docs = [];
        for (const file of FILES) {
            const doc = await vscode.workspace.openTextDocument(path.join(ws, file));
            await vscode.window.showTextDocument(doc, { preview: false });
            docs.push(doc);
        }
        const client = await waitForSvelteLanguageServer();
        out.contentMapperMode =
            !!client?.initializeResult?.customServerStatus?.experimental?.contentMapperModeEnabled;
        await sleep(5000);

        for (const doc of docs) {
            await vscode.window.showTextDocument(doc, { preview: false });
            const file = path.relative(ws, doc.uri.fsPath);
            const final = await waitForStableDiagnostics(doc.uri, { quietMs: 3000 });
            // LSP URIs are percent-encoded (`%2Bpage.svelte`), compare decoded
            const raw = ts.raw
                .filter(
                    (r) =>
                        r.method === 'textDocument/diagnostic' &&
                        decodeURIComponent(r.uri) === doc.uri.toString(true) &&
                        r.result?.kind === 'full'
                )
                .pop();

            const scriptEnd = doc.getText().indexOf('</script>');
            const position = scriptEnd > 0 ? doc.positionAt(scriptEnd) : new vscode.Position(0, 0);
            const before = ts.raw.length;
            const list = await vscode.commands.executeCommand(
                'vscode.executeCompletionItemProvider',
                doc.uri,
                position
            );
            const rawCompletion = ts.rawSince(before, 'textDocument/completion').pop();
            const rawItems = rawCompletion
                ? Array.isArray(rawCompletion.result)
                    ? rawCompletion.result
                    : rawCompletion.result?.items || []
                : [];
            const labels = list.items.map((i) =>
                typeof i.label === 'string' ? i.label : i.label.label
            );

            out.files[file] = {
                rawDiagnostics: raw ? raw.result.items.map(serializeLspDiagnostic) : 'not captured',
                finalDiagnostics: final,
                completion: {
                    total: labels.length,
                    generated: labels.filter(isGenerated).length,
                    rawTotal: rawItems.length,
                    rawGenerated: rawItems.filter((i) => isGenerated(i.label)).length
                }
            };
            log('checked', file);
        }
    } catch (error) {
        out.error = String((error && error.stack) || error);
        log('ERROR', out.error);
    }
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
};
