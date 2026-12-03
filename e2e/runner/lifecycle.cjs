// Runner for the startup / mode selection suites (see `suites` in scripts/run.mjs). Writes
// `{ checks: [{ id, ok, detail }] }`; run.mjs prints them.
//
// Scenarios (E2E_SCENARIO):
// - runtime-enable (fixtures/lifecycle, useTsgo initially off): the TS7 extension is already active
//   (as when a .ts file is open), `useTsgo` is turned on at runtime, then the tsconfig loses and
//   regains its `contentMappers` entry
// - hoisted (fixtures/hoisted/packages/app opened, the mapper only in the monorepo's root
//   node_modules): the tsconfig mentions the mapper, so content mapper mode is on, but TS7 refuses
//   to load the mapper (TS18124): what a user gets there, and the README's remedy
// - old-server (fixtures/lifecycle with the TS7 extension's bundled 7.0.x server)
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
    createLogger,
    sleep,
    waitFor,
    setupTsExtension,
    waitForSvelteLanguageServer,
    waitForStableDiagnostics
} = require('./utils.cjs');

const OUT = process.env.E2E_OUT;
const SCENARIO = process.env.E2E_SCENARIO;

// vscode-languageclient's State
const STARTING = 3;

exports.run = async function run() {
    const log = createLogger(OUT + '.log');
    const out = { scenario: SCENARIO, checks: [] };
    const check = (id, ok, detail) => {
        out.checks.push({
            id,
            ok: !!ok,
            detail: detail === undefined ? undefined : String(detail)
        });
        log(ok ? 'PASS' : 'FAIL', id, detail ?? '');
    };
    const restoreFiles = [];
    let ts;
    try {
        const ws = vscode.workspace.workspaceFolders[0].uri.fsPath;
        // Activates the TS7 extension before the Svelte extension asks for it
        ts = await setupTsExtension([], log);

        for (const file of ['src/main.ts', 'src/App.svelte']) {
            const doc = await vscode.workspace.openTextDocument(path.join(ws, file));
            await vscode.window.showTextDocument(doc, { preview: false });
        }
        const client = await waitForSvelteLanguageServer();
        if (!client) {
            throw new Error('Svelte language server did not start');
        }
        let starts = 0;
        client.onDidChangeState(({ newState }) => {
            if (newState === STARTING) {
                starts++;
                log('Svelte LS starting');
            }
        });
        const status = () => client.initializeResult?.customServerStatus?.experimental ?? {};
        const isMapperMode = () => client.isRunning() && !!status().contentMapperModeEnabled;
        const waitForMode = async (expected, timeout) => {
            const start = Date.now();
            const ok = await waitFor(
                () => client.isRunning() && isMapperMode() === expected,
                timeout
            );
            return { ok: !!ok, ms: Date.now() - start };
        };

        if (SCENARIO === 'runtime-enable') {
            check('start: useTsgo off -> TS6 mode', !isMapperMode());

            await vscode.workspace
                .getConfiguration('js/ts')
                .update('experimental.useTsgo', true, vscode.ConfigurationTarget.Global);
            const enabled = await waitForMode(true, 30000);
            check(
                'useTsgo turned on at runtime -> content mapper mode',
                enabled.ok,
                `${enabled.ok ? 'after' : 'still TS6 mode after'} ${enabled.ms}ms, TS server ${ts.serverVersion}`
            );

            const tsconfig = path.join(ws, 'tsconfig.json');
            const original = fs.readFileSync(tsconfig, 'utf8');
            restoreFiles.push([tsconfig, original]);
            const withoutMapper = JSON.parse(original);
            delete withoutMapper.contentMappers;

            let startsBefore = starts;
            fs.writeFileSync(tsconfig, original.replace('"strict": true', '"strict": true '));
            await sleep(3000);
            check(
                'unrelated tsconfig change in content mapper mode -> no restart',
                starts === startsBefore && isMapperMode(),
                `${starts - startsBefore} restarts`
            );

            fs.writeFileSync(tsconfig, JSON.stringify(withoutMapper, null, 4));
            const disabled = await waitForMode(false, 20000);
            check(
                'tsconfig loses contentMappers -> TS6 mode',
                disabled.ok,
                `after ${disabled.ms}ms`
            );
            check(
                'missing config is reported to the client (hint)',
                !!status().contentMapperConfig && !status().contentMapperConfig.configFile,
                JSON.stringify(status().contentMapperConfig)
            );

            startsBefore = starts;
            fs.writeFileSync(
                tsconfig,
                JSON.stringify({ ...withoutMapper, exclude: ['dist'] }, null, 4)
            );
            await sleep(3000);
            check(
                'unrelated tsconfig change in TS6 mode -> no restart',
                starts === startsBefore && !isMapperMode(),
                `${starts - startsBefore} restarts`
            );

            fs.writeFileSync(tsconfig, original);
            const reenabled = await waitForMode(true, 20000);
            check(
                'tsconfig regains contentMappers -> content mapper mode',
                reenabled.ok,
                `after ${reenabled.ms}ms`
            );

            // the registration in an extended tsconfig.base.json (a candidate itself)
            const mappers = JSON.parse(original).contentMappers;
            const base = path.join(ws, 'tsconfig.base.json');
            restoreFiles.push([base, undefined]);
            fs.writeFileSync(base, JSON.stringify({ contentMappers: mappers }, null, 4));
            fs.writeFileSync(
                tsconfig,
                JSON.stringify({ ...withoutMapper, extends: './tsconfig.base.json' }, null, 4)
            );
            await sleep(3000);
            check(
                'registration moved to an extended tsconfig.base.json -> stays content mapper mode',
                isMapperMode()
            );
            fs.writeFileSync(base, JSON.stringify({ contentMappers: [] }, null, 4));
            const baseOff = await waitForMode(false, 20000);
            check(
                'extended tsconfig.base.json loses contentMappers -> TS6 mode',
                baseOff.ok,
                `after ${baseOff.ms}ms`
            );
            fs.writeFileSync(base, JSON.stringify({ contentMappers: mappers }, null, 4));
            const baseOn = await waitForMode(true, 20000);
            check(
                'extended tsconfig.base.json regains contentMappers -> content mapper mode',
                baseOn.ok,
                `after ${baseOn.ms}ms`
            );

            // `extends` is followed for files with any name, too
            fs.rmSync(base);
            const other = path.join(ws, 'shared.json');
            restoreFiles.push([other, undefined]);
            fs.writeFileSync(other, JSON.stringify({ contentMappers: mappers }, null, 4));
            fs.writeFileSync(
                tsconfig,
                JSON.stringify({ ...withoutMapper, extends: './shared.json' }, null, 4)
            );
            await sleep(3000);
            check(
                'registration only in an extended shared.json -> stays content mapper mode',
                isMapperMode(),
                JSON.stringify(status().contentMapperConfig)
            );

            fs.writeFileSync(tsconfig, original);
            const back = await waitForMode(true, 20000);
            check('tsconfig.json registers it again -> content mapper mode', back.ok);

            // a crashed Svelte LS gets a new API pipe on its restart
            const serverProcess = client._serverProcess;
            if (serverProcess && typeof serverProcess.kill === 'function') {
                const startsBefore = starts;
                serverProcess.kill('SIGKILL');
                await waitFor(() => starts > startsBefore && client.isRunning(), 20000);
                const afterCrash = await waitForMode(true, 20000);
                // the instance script's outline symbols come from the TS7 API (TS7 alone drops them)
                const appUri = vscode.Uri.file(path.join(ws, 'src', 'App.svelte'));
                const symbols = await waitFor(async () => {
                    const result = await vscode.commands.executeCommand(
                        'vscode.executeDocumentSymbolProvider',
                        appUri
                    );
                    return (result || []).some((s) => s.name === 'count') && result;
                }, 20000);
                check(
                    'Svelte LS crash -> restarted in content mapper mode, with the TS7 API',
                    afterCrash.ok && !!symbols,
                    `${starts - startsBefore} restarts; outline ${JSON.stringify((symbols || []).map((s) => s.name))}`
                );
            } else {
                check(
                    'Svelte LS crash (server process not accessible)',
                    false,
                    'no _serverProcess'
                );
            }
        } else if (SCENARIO === 'hoisted') {
            await sleep(2000);
            const codeOf = (d) => (typeof d.code === 'object' ? d.code.value : d.code);
            // decided by text: the tsconfig mentions the mapper
            check(
                'mapper outside the workspace -> content mapper mode (the tsconfig mentions it)',
                isMapperMode(),
                JSON.stringify(status().contentMapperConfig)
            );

            const tsconfigUri = vscode.Uri.file(path.join(ws, 'tsconfig.json'));
            const ts18124 = await waitFor(
                () => vscode.languages.getDiagnostics(tsconfigUri).find((d) => codeOf(d) === 18124),
                20000
            );
            out.ts18124 = ts18124 ? { message: ts18124.message, source: ts18124.source } : null;
            check(
                'TS7 reports TS18124 on tsconfig.json (Problems panel, a .ts file is open)',
                !!ts18124,
                ts18124?.message ?? 'not reported'
            );

            const appUri = vscode.Uri.file(path.join(ws, 'src', 'App.svelte'));
            const diagnostics = await waitForStableDiagnostics(appUri);
            out.appDiagnostics = diagnostics;
            check(
                'Svelte file gets no TS diagnostics (TS7 cannot load the mapper, TS6 is off)',
                !diagnostics.some((d) => d.code === 2322),
                JSON.stringify(diagnostics.map((d) => `${d.source} ${d.code}`))
            );

            // the README's remedy: open the folder with the node_modules, restart TS7. (In this
            // harness, adding a folder to a single-folder window doesn't fire
            // onDidChangeWorkspaceFolders, so the extension's restart on it isn't exercised here.)
            const monorepoRoot = path.resolve(ws, '..', '..');
            vscode.workspace.updateWorkspaceFolders(1, 0, { uri: vscode.Uri.file(monorepoRoot) });
            await sleep(3000);
            // TS7 reads workspace folders when its server starts
            await vscode.commands.executeCommand('typescript.native-preview.restart');
            const served = await waitFor(
                () =>
                    vscode.languages.getDiagnostics(appUri).some((d) => codeOf(d) === 2322) &&
                    !vscode.languages.getDiagnostics(tsconfigUri).some((d) => codeOf(d) === 18124),
                30000
            );
            check(
                'monorepo root added + TS7 restarted -> TS7 serves the Svelte file (TS2322), no TS18124',
                !!served,
                JSON.stringify(
                    vscode.languages.getDiagnostics(appUri).map((d) => `${d.source} ${codeOf(d)}`)
                )
            );
            vscode.workspace.updateWorkspaceFolders(1, 1);
            await sleep(3000);
        } else if (SCENARIO === 'old-server') {
            await sleep(2000);
            check(
                'TS7 server is older than 7.1',
                /^7\.0\./.test(ts.serverVersion ?? ''),
                ts.serverVersion
            );
            check('TS7 server < 7.1 -> TS6 mode', !isMapperMode());
            const appUri = vscode.Uri.file(path.join(ws, 'src', 'App.svelte'));
            const diagnostics = await waitForStableDiagnostics(appUri);
            check(
                'Svelte file keeps TS diagnostics (Svelte LS, TS6)',
                diagnostics.some((d) => d.code === 2322),
                JSON.stringify(diagnostics.map((d) => `${d.source} ${d.code}`))
            );
        } else {
            throw new Error(`Unknown scenario ${SCENARIO}`);
        }
    } catch (error) {
        out.error = String(error && error.stack);
        log('error', out.error);
    } finally {
        for (const [file, content] of restoreFiles) {
            if (content === undefined) {
                fs.rmSync(file, { force: true });
            } else {
                fs.writeFileSync(file, content);
            }
        }
        out.tsServerVersion = ts?.serverVersion;
        fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
    }
};
