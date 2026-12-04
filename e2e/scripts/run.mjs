// Launches a real VS Code with the Svelte extension (packages/svelte-vscode, as development
// extension) and the TypeScript 7 extension (pinned marketplace release, see `tsExtension` in
// paths.mjs), runs a runner inside the extension host and evaluates the results.
// See README.md for setup and the suites.
//
// usage:
//   node scripts/run.mjs [suite] [options]   # suites: see `suites` below, default `fixtures`
//   node scripts/run.mjs project --workspace <dir> --files src/routes/+page.svelte,src/lib/A.svelte
// options:
//   --vscode <version>   VS Code version to download (default: stable, env VSCODE_VERSION)
//   --timeout <seconds>  kill VS Code after this long (default 240)
//   --only <groups>      fixtures/features suites: only run these probe groups (comma separated)
//   --workspace <dir>    open this folder instead of the suite's fixture
// env: TSDK (TypeScript 7 package dir, see paths.mjs), VSCODE_EXECUTABLE_PATH (an installed VS Code
//   instead of a download)
import {
    downloadAndUnzipVSCode,
    resolveCliArgsFromVSCodeExecutablePath,
    runTests
} from '@vscode/test-electron';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { evaluate } from './expectations.mjs';
import { getTsdkPath, linkFixtures, paths, tsExtension } from './paths.mjs';

const args = process.argv.slice(2);
const suite = args[0] && !args[0].startsWith('--') ? args[0] : 'fixtures';
const option = (name, fallback) =>
    args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback;

const suites = {
    fixtures: {
        runner: path.join(paths.runners, 'fixtures.cjs'),
        workspace: path.join(paths.fixtures, 'basic')
    },
    project: {
        runner: path.join(paths.runners, 'project.cjs'),
        workspace: option('workspace')
    },
    // content mapper mode feature gaps (runner/features.cjs), `--only symbols,formatting,...`
    features: {
        runner: path.join(paths.runners, 'features.cjs'),
        workspace: path.join(paths.fixtures, 'features')
    },
    // TS6 mode: what must not change there (the formatter selection); the other probes are for
    // comparison only (`--only` them)
    'features-ts6': {
        runner: path.join(paths.runners, 'features.cjs'),
        workspace: path.join(paths.fixtures, 'features'),
        settings: { 'js/ts.experimental.useTsgo': false },
        expectMapper: false,
        only: 'formatting'
    },
    // startup / mode selection (runner/lifecycle.cjs)
    lifecycle: {
        runner: path.join(paths.runners, 'lifecycle.cjs'),
        workspace: path.join(paths.fixtures, 'lifecycle'),
        scenario: 'runtime-enable',
        // turned on by the runner, after the TS7 extension is active
        settings: { 'js/ts.experimental.useTsgo': false }
    },
    hoisted: {
        runner: path.join(paths.runners, 'lifecycle.cjs'),
        workspace: path.join(paths.fixtures, 'hoisted', 'packages', 'app'),
        scenario: 'hoisted'
    },
    'old-server': {
        runner: path.join(paths.runners, 'lifecycle.cjs'),
        workspace: path.join(paths.fixtures, 'lifecycle'),
        scenario: 'old-server',
        // the TS7 extension's bundled server (7.0.x, no content mappers)
        settings: { 'js/ts.tsdk.path': undefined }
    }
};
const config = suites[suite];
if (!config) {
    fail(`Unknown suite "${suite}". Available: ${Object.keys(suites).join(', ')}`);
}
if (!config.workspace) {
    fail('--workspace is required for this suite');
}
const workspace = path.resolve(option('workspace', config.workspace));

// --- prerequisites -------------------------------------------------------------------------
const requiredFiles = [
    path.join(paths.svelteExtension, 'dist', 'src', 'extension.js'),
    path.join(paths.repoRoot, 'packages', 'language-server', 'dist', 'src', 'server.js'),
    path.join(paths.contentMapper, 'dist', 'server.js')
];
for (const file of requiredFiles) {
    if (!fs.existsSync(file)) {
        fail(`Missing ${file}\n  -> run \`pnpm build\` in the repo root`);
    }
}
const tsdk = getTsdkPath();
linkFixtures();

// --- VS Code profile -------------------------------------------------------------------------
const userDataDir = path.join(paths.cache, `user-data-${suite}`);
const extensionsDir = path.join(paths.cache, 'extensions');
fs.rmSync(userDataDir, { recursive: true, force: true });
fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
fs.mkdirSync(extensionsDir, { recursive: true });
fs.writeFileSync(
    path.join(userDataDir, 'User', 'settings.json'),
    JSON.stringify(
        {
            'js/ts.experimental.useTsgo': true,
            'js/ts.tsdk.path': tsdk,
            'js/ts.contentMappers.enabled': true,
            'js/ts.inlayHints.parameterNames.enabled': 'all',
            'js/ts.inlayHints.parameterNames.suppressWhenArgumentMatchesName': false,
            'js/ts.inlayHints.variableTypes.enabled': true,
            'js/ts.inlayHints.functionLikeReturnTypes.enabled': true,
            'security.workspace.trust.enabled': false,
            'extensions.autoUpdate': false,
            'telemetry.telemetryLevel': 'off',
            'workbench.startupEditor': 'none',
            'update.mode': 'none',
            ...config.settings
        },
        null,
        4
    )
);

fs.mkdirSync(paths.results, { recursive: true });
const out = path.join(paths.results, `${suite}.json`);
fs.rmSync(out, { force: true });

const tsExtensionSpec = `${tsExtension.id}@${tsExtension.version}`;
console.log(`suite:        ${suite}`);
console.log(`workspace:    ${workspace}`);
console.log(`TS extension: ${tsExtensionSpec}`);
console.log(`tsdk:         ${tsdk}`);

// An installed VS Code (VSCODE_EXECUTABLE_PATH) runs with the same separate profile and extensions
// dir as a downloaded one, so it doesn't touch your settings and extensions, and it can run while
// that VS Code is open (instances are told apart by their user data dir).
const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH
    ? path.resolve(process.env.VSCODE_EXECUTABLE_PATH)
    : await downloadVSCode(option('vscode', process.env.VSCODE_VERSION || 'stable'));
if (!fs.existsSync(vscodeExecutablePath)) {
    fail(`VS Code executable not found: ${vscodeExecutablePath}`);
}
console.log(`VS Code:      ${vscodeExecutablePath}`);
installTsExtension();

const timeout = Number(option('timeout', 240)) * 1000;
const timer = setTimeout(() => fail(`Timed out after ${timeout / 1000}s`), timeout);
try {
    await runTests({
        vscodeExecutablePath,
        extensionDevelopmentPath: paths.svelteExtension,
        extensionTestsPath: config.runner,
        extensionTestsEnv: {
            E2E_OUT: out,
            E2E_FILES: option('files', ''),
            E2E_ONLY: option('only', config.only ?? ''),
            E2E_EXPECT_MAPPER: config.expectMapper === false ? '0' : '1',
            E2E_SCENARIO: config.scenario ?? ''
        },
        launchArgs: [
            workspace,
            `--user-data-dir=${userDataDir}`,
            `--extensions-dir=${extensionsDir}`,
            '--disable-gpu',
            '--disable-workspace-trust',
            '--skip-welcome',
            '--skip-release-notes'
        ]
    });
} catch (error) {
    console.error('VS Code run failed:', error);
}
clearTimeout(timer);

if (!fs.existsSync(out)) {
    fail(`No results written (see ${out}.log)`);
}
const results = JSON.parse(fs.readFileSync(out, 'utf8'));
console.log(`\nresults:      ${out}\nlog:          ${out}.log`);
if (results.error) {
    fail(`Runner error: ${results.error}`);
}

if (suite === 'fixtures') {
    const evaluated = evaluate(results);
    console.log(`TS server:    ${results.tsServerVersion}\n`);
    for (const { id, ok, info, detail } of evaluated) {
        const mark = ok ? 'PASS' : info ? 'INFO' : 'FAIL';
        console.log(`${mark}  ${id}${detail && !ok ? `\n      ${detail}` : ''}`);
    }
    const failed = evaluated.filter((e) => !e.ok && !e.info);
    console.log(`\n${evaluated.length - failed.length}/${evaluated.length} ok`);
    process.exit(failed.length ? 1 : 0);
} else if (results.checks) {
    console.log(`TS server:    ${results.tsServerVersion}\n`);
    for (const { id, ok, detail } of results.checks) {
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${detail ? `\n      ${detail}` : ''}`);
    }
    const failed = results.checks.filter((c) => !c.ok);
    console.log(`\n${results.checks.length - failed.length}/${results.checks.length} ok`);
    process.exit(failed.length ? 1 : 0);
} else {
    console.log(`content mapper mode: ${results.contentMapperMode}\n`);
    for (const [file, r] of Object.entries(results.files)) {
        const raw = Array.isArray(r.rawDiagnostics) ? r.rawDiagnostics.length : r.rawDiagnostics;
        console.log(
            `${file}\n  diagnostics: ${raw} from TS7, ${r.finalDiagnostics.length} shown` +
                `\n  completions: ${r.completion.rawTotal} from TS7 (${r.completion.rawGenerated} generated), ` +
                `${r.completion.total} shown (${r.completion.generated} generated)`
        );
        for (const d of r.finalDiagnostics) {
            console.log(
                `    ${d.range.join(',')} [${d.source} ${d.code}] ${d.message.split('\n')[0]}`
            );
        }
    }
}

/**
 * Downloads VS Code into .vscode-test (no-op if this version is there) and removes the other
 * versions there: every stable release adds another ~700 MB install otherwise.
 */
async function downloadVSCode(version) {
    const cachePath = path.join(paths.e2eRoot, '.vscode-test');
    const executable = await downloadAndUnzipVSCode({ version, cachePath });
    // e.g. vscode-linux-x64-1.149.0
    const current = path.relative(cachePath, executable).split(path.sep)[0];
    for (const entry of fs.readdirSync(cachePath)) {
        if (entry.startsWith('vscode-') && entry !== current) {
            console.log(`Removing old VS Code download ${entry}`);
            fs.rmSync(path.join(cachePath, entry), { recursive: true, force: true });
        }
    }
    return executable;
}

/** Installs the pinned TS7 extension into the harness's extensions dir (no-op if it's there) */
function installTsExtension() {
    const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath, {
        // only to leave out its default profile args, ours follow
        reuseMachineInstall: true
    });
    const args = [
        ...cliArgs,
        `--extensions-dir=${extensionsDir}`,
        `--user-data-dir=${userDataDir}`,
        '--install-extension',
        tsExtensionSpec
    ];
    // `bin/code.cmd` on Windows needs a shell (CVE-2024-27980)
    const shell = process.platform === 'win32';
    const quote = (arg) => (shell ? `"${arg}"` : arg);
    const result = spawnSync(quote(cli), args.map(quote), {
        shell,
        encoding: 'utf8',
        env: {
            ...process.env,
            // In a VS Code (remote) terminal, `bin/code` would hand the command to that VS Code
            // instead of installing into our extensions dir
            VSCODE_IPC_HOOK_CLI: undefined,
            // `bin/code` asks for confirmation when it runs inside WSL
            DONT_PROMPT_WSL_INSTALL: '1'
        }
    });
    if (result.status !== 0) {
        fail(
            `Installing ${tsExtensionSpec} failed:\n${result.stderr || result.error?.message || ''}`
        );
    }
    console.log(result.stdout.trim());
}

function fail(message) {
    console.error(message);
    process.exit(1);
}
