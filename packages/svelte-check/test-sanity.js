// @ts-check
/**
 * Sanity tests for svelte-check.
 * Runs the CLI against test fixtures and verifies expected diagnostics.
 *
 * Usage: node test-sanity.js
 */

const { execFileSync } = require('child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, 'dist', 'src', 'index.js');

let passed = 0;
let failed = 0;
let legacyNativeDirectory;

// These two --tsgo fixtures exercise the TS7.0 generated-source path, not whichever native
// version is installed for the content-mapper tests. Delegate compilation to the installed bin.
function legacyNativeHook() {
    if (legacyNativeDirectory) return path.join(legacyNativeDirectory, 'hook.cjs');
    legacyNativeDirectory = mkdtempSync(path.join(os.tmpdir(), 'svelte-check-legacy-native-'));
    const actual = require.resolve('@typescript/native/package.json');
    const compiler = path.resolve(path.dirname(actual), require(actual).bin.tsc);
    mkdirSync(path.join(legacyNativeDirectory, 'bin'));
    writeFileSync(
        path.join(legacyNativeDirectory, 'bin', 'tsc'),
        `#!/usr/bin/env node\nimport(${JSON.stringify(require('url').pathToFileURL(compiler).href)}).catch(error => { console.error(error); process.exitCode = 1; });\n`
    );
    const packageJson = path.join(legacyNativeDirectory, 'package.json');
    writeFileSync(
        packageJson,
        JSON.stringify({ name: 'typescript', version: '7.0.2', bin: { tsc: './bin/tsc' } })
    );
    const hook = path.join(legacyNativeDirectory, 'hook.cjs');
    writeFileSync(
        hook,
        `const Module = require('module');\nconst resolve = Module._resolveFilename;\nModule._resolveFilename = function(request, ...args) {\n    if (request === '@typescript/native/package.json') return ${JSON.stringify(packageJson)};\n    return resolve.call(this, request, ...args);\n};\n`
    );
    return hook;
}

process.on('exit', () => {
    if (legacyNativeDirectory) rmSync(legacyNativeDirectory, { recursive: true, force: true });
});

/**
 * @typedef {object} ExpectedError
 * @property {string} file
 * @property {number} line
 * @property {number} column
 * @property {number} code
 */

/**
 * @param {string} name
 * @param {object} opts
 * @param {string} opts.workspace
 * @param {string} opts.tsconfig
 * @param {boolean} [opts.incremental]
 * @param {boolean} [opts.tsgoExp]
 * @param {boolean} [opts.tsgo]
 * @param {ExpectedError[]} [opts.errors]
 */
function test(name, opts) {
    const args = [
        CLI,
        '--workspace',
        opts.workspace,
        '--tsconfig',
        opts.tsconfig,
        '--output',
        'machine-verbose'
    ];
    if (opts.incremental) {
        args.push('--incremental');
    }
    if (opts.tsgoExp) {
        args.push('--tsgo-experimental-api');
    }
    if (opts.tsgo) {
        args.unshift('--require', legacyNativeHook());
        args.push('--tsgo');
    }

    let stdout;
    try {
        stdout = execFileSync('node', args, {
            cwd: __dirname,
            encoding: 'utf-8',
            timeout: 60_000
        });
    } catch (err) {
        // svelte-check exits with code 1 when errors are found; that's expected
        stdout = /** @type {any} */ (err).stdout || '';
    }

    const errors = [];
    for (const line of stdout.split('\n')) {
        // Machine-verbose output is JSON after the timestamp
        const jsonStart = line.indexOf('{');
        if (jsonStart === -1) continue;
        try {
            const entry = JSON.parse(line.slice(jsonStart));
            if (entry.type === 'ERROR') {
                errors.push({
                    file: entry.filename.replace(/\\/g, '/'),
                    line: entry.start.line,
                    column: entry.start.character,
                    code: entry.code
                });
            }
        } catch {
            // not a JSON line
        }
    }

    const issues = [];
    const expectedErrors = opts.errors || [];

    if (errors.length !== expectedErrors.length) {
        issues.push(`expected ${expectedErrors.length} errors, got ${errors.length}`);
    }

    if (expectedErrors.length > 0) {
        /** @param {any} a @param {any} b */
        const sortErrors = (a, b) => {
            if (a.file !== b.file) return a.file.localeCompare(b.file);
            if (a.line !== b.line) return a.line - b.line;
            if (a.column !== b.column) return a.column - b.column;
            return a.code - b.code;
        };

        const sortedExpected = [...expectedErrors].sort(sortErrors);
        const sortedActual = [...errors].sort(sortErrors);

        if (JSON.stringify(sortedActual) !== JSON.stringify(sortedExpected)) {
            issues.push(
                `expected errors:\n${JSON.stringify(sortedExpected, null, 2)}\n` +
                    `got errors:\n${JSON.stringify(sortedActual, null, 2)}`
            );
        }
    }

    if (issues.length) {
        failed++;
        console.log(`  FAIL: ${name}`);
        for (const issue of issues) {
            console.log(`        ${issue}`);
        }
    } else {
        passed++;
        console.log(`  PASS: ${name}`);
    }
}

function testSvelteKitIncrementalRouteTypes() {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'svelte-check-kit-types-'));
    const routes = path.join(workspace, 'src', 'routes');
    const types = path.join(workspace, '.svelte-kit', 'types', 'src', 'routes');
    mkdirSync(routes, { recursive: true });
    mkdirSync(types, { recursive: true });
    writeFileSync(
        path.join(workspace, 'tsconfig.json'),
        JSON.stringify({
            compilerOptions: {
                target: 'ESNext',
                moduleResolution: 'bundler',
                strict: true,
                allowJs: true,
                checkJs: true,
                skipLibCheck: true
            },
            include: ['.svelte-kit/types/**/*.d.ts', 'src/**/*']
        })
    );
    writeFileSync(
        path.join(routes, '+page.server.ts'),
        'export const load = ({ url }: { url: URL }) => ({ path: url.pathname });\n'
    );
    writeFileSync(
        path.join(routes, '+page.svelte'),
        '<script lang="ts">\n  let { data } = $props();\n  const n: number = data.path;\n</script>\n\n<p>{n}</p>\n'
    );
    writeFileSync(
        path.join(types, '$types.d.ts'),
        "export type PageData = Awaited<ReturnType<typeof import('../../../../src/routes/+page.server.js').load>>;\n"
    );

    let output = '';
    let exitCode = 0;
    try {
        output = execFileSync(
            'node',
            [
                CLI,
                '--workspace',
                workspace,
                '--tsconfig',
                path.join(workspace, 'tsconfig.json'),
                '--incremental'
            ],
            { cwd: __dirname, encoding: 'utf-8' }
        );
    } catch (err) {
        output = `${err.stdout || ''}${err.stderr || ''}`;
        exitCode = err.status || 1;
    } finally {
        rmSync(workspace, { recursive: true, force: true });
    }

    const ok =
        exitCode === 1 && output.includes("Type 'string' is not assignable to type 'number'");
    if (ok) {
        passed++;
        console.log('  PASS: SvelteKit route types stay typed in incremental mode');
    } else {
        failed++;
        console.log('  FAIL: SvelteKit route types stay typed in incremental mode');
        console.log(output);
    }
}

/**
 * Asserts that a compiler process which dies is reported as a failure rather than as a
 * clean or partial run.
 *
 * @param {string} name
 * @param {string} compilerBody Source of the fake `tsgo` executable written into the workspace.
 */
function testCrashedCompiler(
    name,
    compilerBody,
    pkgJson = { name: 'typescript', version: '7.0.0', bin: { tsc: './fake-tsgo.js' } }
) {
    // The compiler binary is resolved from the overlay tsconfig that svelte-check writes
    // inside the workspace, so a fake `@typescript/native-preview` in the workspace's
    // node_modules is picked up instead of the real one.
    const crashWorkspace = mkdtempSync(path.join(os.tmpdir(), 'svelte-check-crash-'));
    const tsgoPkg = path.join(crashWorkspace, 'node_modules', '@typescript/native');
    mkdirSync(tsgoPkg, { recursive: true });
    mkdirSync(path.join(crashWorkspace, 'src'));
    writeFileSync(
        path.join(crashWorkspace, 'tsconfig.json'),
        JSON.stringify({
            compilerOptions: { target: 'ESNext', moduleResolution: 'bundler', strict: true },
            include: ['src/**/*']
        })
    );
    writeFileSync(
        path.join(crashWorkspace, 'src', 'Test.svelte'),
        '<script lang="ts">\n\tlet { label }: { label: string } = $props();\n</script>\n\n<button>{label}</button>\n'
    );
    writeFileSync(path.join(tsgoPkg, 'package.json'), JSON.stringify(pkgJson));
    writeFileSync(path.join(tsgoPkg, 'fake-tsgo.js'), compilerBody);

    let exitCode = 0;
    let stderr = '';
    let stdout = '';
    try {
        execFileSync(
            'node',
            [
                CLI,
                '--workspace',
                crashWorkspace,
                '--tsconfig',
                path.join(crashWorkspace, 'tsconfig.json'),
                '--tsgo',
                '--output',
                'machine-verbose'
            ],
            {
                cwd: __dirname,
                encoding: 'utf-8',
                timeout: 60_000,
                // stderr lands in `err.stderr` either way. Without this it is also forwarded
                // to this process, which prints the crash while the test passes.
                stdio: ['ignore', 'pipe', 'pipe']
            }
        );
    } catch (err) {
        const { status, stderr: errStderr, signal } = /** @type {any} */ (err);
        exitCode = status ?? 0;
        stderr = errStderr || '';
        stdout = /** @type {any} */ (err).stdout || '';
        // Without this a signal-killed svelte-check reports "got exit 0", which sends the
        // next person looking in the wrong place.
        if (signal) {
            stderr += ` (svelte-check itself was killed by signal ${signal})`;
        }
    }

    // The message differs by platform: a kill arrives as a signal on POSIX and as an exit
    // code on Windows, so accept either way of reporting the failed compiler process.
    if (
        exitCode !== 0 &&
        /The TypeScript compiler process (was killed by signal|exited with code)|TypeScript CLI (failed|terminated)/.test(
            `${stderr}\n${stdout}`
        )
    ) {
        passed++;
        console.log(`  PASS: ${name}`);
    } else {
        failed++;
        console.log(`  FAIL: ${name}`);
        console.log(
            `        expected a non-zero exit and a compiler process error, got exit ${exitCode} and stderr ${JSON.stringify(
                stderr
            )}`
        );
    }

    rmSync(crashWorkspace, { recursive: true, force: true });
}

console.log('svelte-check sanity tests\n');

test('clean project', {
    workspace: './test-success',
    tsconfig: './tsconfig.json'
});

test('clean project --tsgo-experimental-api', {
    workspace: './test-success',
    tsconfig: './tsconfig.json',
    tsgoExp: true
});

rmSync('./test-success/.svelte-check', { recursive: true, force: true });
test('clean project (incremental, cold cache)', {
    workspace: './test-success',
    tsconfig: './tsconfig.json',
    incremental: true
});

test('clean project (incremental, warm cache)', {
    workspace: './test-success',
    tsconfig: './tsconfig.json',
    incremental: true
});

test('clean project --tsgo', {
    workspace: './test-success',
    tsconfig: './tsconfig.json',
    tsgo: true
});

const errors = [
    {
        file: 'Index.svelte',
        line: 3,
        column: 21,
        code: 2307
    },
    {
        file: 'Index.svelte',
        line: 5,
        column: 8,
        code: 2322
    },
    {
        file: 'Index.svelte',
        line: 8,
        column: 4,
        code: 2367
    },
    {
        file: 'Index.svelte',
        line: 11,
        column: 4,
        code: 2367
    },
    {
        file: 'Index.svelte',
        line: 15,
        column: 1,
        code: 2741
    },
    {
        file: 'Jsdoc.svelte',
        line: 9,
        column: 23,
        code: 2322
    },
    {
        file: 'src/CustomElement.svelte',
        line: 0,
        column: 16,
        code: 2322
    },
    {
        file: 'src/PackageImport.svelte',
        line: 4,
        column: 9,
        code: 2322
    },
    {
        file: 'src/package-import.ts',
        line: 2,
        column: 13,
        code: 2322
    },
    {
        file: 'src/routes/+page.ts',
        line: 0,
        column: 13,
        code: 2322
    }
];

test('project with errors', {
    workspace: './test-error',
    tsconfig: './tsconfig.json',
    errors
});

test('project with errors --tsgo-experimental-api', {
    workspace: './test-error',
    tsconfig: './tsconfig.json',
    tsgoExp: true,
    errors
});

rmSync('./test-error/.svelte-check', { recursive: true, force: true });
test('project with errors (incremental, cold cache)', {
    workspace: './test-error',
    tsconfig: './tsconfig.json',
    incremental: true,
    errors
});

test('project with errors (incremental, warm cache)', {
    workspace: './test-error',
    tsconfig: './tsconfig.json',
    incremental: true,
    errors
});

test('project with errors --tsgo', {
    workspace: './test-error',
    tsconfig: './tsconfig.json',
    tsgo: true,
    errors
});

// A compiler that dies must not look like a clean run, and one that dies after reporting
// some diagnostics must not look like a completed one.
testCrashedCompiler(
    'crashed compiler is reported as a failure',
    "process.kill(process.pid, 'SIGKILL');\n"
);

// The same failure without a signal, which is how Windows reports every kill.
testCrashedCompiler(
    'compiler exiting without output is reported as a failure',
    'process.exit(1);\n'
);

// tsrs, a Rust port of TypeScript 7, is accepted under its own name and runs its `tsrs` bin
testCrashedCompiler('tsrs runs as TypeScript 7 through its tsrs bin', 'process.exit(1);\n', {
    name: 'tsrs',
    version: '7.0.0-tsrs5',
    bin: { tsrs: './fake-tsgo.js' }
});

// Windows reports a kill as an exit code and never as a signal, so the signal branch is
// unreachable there and this case would resolve with its partial diagnostic instead.
if (process.platform !== 'win32') {
    testCrashedCompiler(
        'crash after reporting a diagnostic is still a failure',
        "process.stdout.write('src/Test.svelte:1:1 - error TS2322: Type mismatch.\\n');\nprocess.kill(process.pid, 'SIGKILL');\n"
    );
}

testSvelteKitIncrementalRouteTypes();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
