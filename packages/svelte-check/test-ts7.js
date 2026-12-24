// @ts-check
/**
 * Tests for svelte-check's automatic TypeScript 7 path: TypeScript 7.1 with the Svelte
 * content mapper (`@sveltejs/ts-content-mapper`).
 *
 * The fixtures are copied to temporary directories with their own node_modules (TypeScript 7.1 as
 * `typescript`, the content mapper, Svelte 5) and a tsconfig with the `contentMappers` entry. The
 * results are compared with today's TypeScript 6 svelte-check on the original fixtures; the
 * differences we know about are listed below, each with its reason.
 *
 * Needs the built content mapper (`pnpm build` at the repo root) and Svelte 5.
 *
 * Usage: node test-ts7.js [--verbose]
 *   --verbose  also prints the failure messages of the failure-mode tests
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The svelte-check processes started here inherit this environment. A `NODE_PATH` from the caller
// (pnpm's `.bin` shims set one with the hoisted `node_modules/.pnpm/node_modules`) would let them
// find packages that the test workspaces deliberately don't have, such as TypeScript 7.1.
delete process.env.NODE_PATH;

const CLI = path.join(__dirname, 'dist', 'src', 'index.js');
const CONTENT_MAPPER = '@sveltejs/ts-content-mapper';
const verbose = process.argv.includes('--verbose');

/** @param {string} packageName */
function packageDir(packageName) {
    return fs.realpathSync(path.dirname(require.resolve(`${packageName}/package.json`)));
}

const packages = {
    typescript71: packageDir('@typescript/native'),
    typescript6: packageDir('typescript'),
    contentMapper: packageDir(CONTENT_MAPPER),
    svelte: packageDir('svelte')
};

/**
 * Differences from TypeScript 6 svelte-check that are expected. `ts6Only`: TS6 reports it, the TS7
 * path doesn't. `ts7Only`: the other way round.
 *
 * @typedef {{ file: string, line: number, column: number, code: number | string, type: 'ERROR' | 'WARNING', reason: string }} KnownDifference
 */

const KIT_IMPLICIT_TYPING =
    "SvelteKit's implicit typing of route/hooks files isn't supported in the TS7 path yet (the content mapper only handles .svelte)";

/** @type {Record<string, { ts6Only?: KnownDifference[], ts7Only?: KnownDifference[] }>} */
const knownDifferences = {
    'test-error': {
        ts6Only: [
            {
                file: 'src/routes/+page.ts',
                line: 0,
                column: 13,
                code: 2322,
                type: 'ERROR',
                reason: KIT_IMPLICIT_TYPING
            }
        ]
    },
    'test-success': {
        ts7Only: [
            {
                file: 'src/hooks.server.ts',
                line: 0,
                column: 25,
                code: 7031,
                type: 'ERROR',
                reason: KIT_IMPLICIT_TYPING
            },
            {
                file: 'src/hooks.server.ts',
                line: 0,
                column: 32,
                code: 7031,
                type: 'ERROR',
                reason: KIT_IMPLICIT_TYPING
            },
            {
                file: 'src/routes/+server.ts',
                line: 0,
                column: 28,
                code: 7031,
                type: 'ERROR',
                reason: KIT_IMPLICIT_TYPING
            },
            {
                file: 'src/routes/+server.ts',
                line: 4,
                column: 29,
                code: 7031,
                type: 'ERROR',
                reason: KIT_IMPLICIT_TYPING
            }
        ]
    }
};

let passed = 0;
let failed = 0;
const temporaryDirectories = [];

/**
 * A TypeScript package with only a package.json. Enough for the version checks, which reject it
 * before loading anything.
 *
 * @param {string} version
 */
function createFakeTypeScript(version) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-typescript-'));
    temporaryDirectories.push(dir);
    fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'typescript', version, bin: { tsc: './bin/tsc' } })
    );
    return dir;
}

/** A 7.0 alias with a working CLI, so the legacy route checks actual generated sources. */
function createLegacyTypeScriptAlias() {
    const dir = createFakeTypeScript('7.0.2');
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(
        path.join(dir, 'bin', 'tsc'),
        `#!/usr/bin/env node\nimport(${JSON.stringify(
            require('url').pathToFileURL(path.join(packages.typescript71, 'bin', 'tsc')).href
        )}).catch(error => { console.error(error); process.exitCode = 1; });\n`
    );
    return dir;
}

/**
 * A `tsrs` package (a Rust port of TypeScript 7 with TypeScript 7's API under the same subpaths)
 * whose API modules are the ones of the TypeScript 7.1 used here. Tests that svelte-check, the
 * content mapper and svelte2tsx find and load it under its own name.
 */
function createFakeTsrs(version = '7.1.0-beta.tsrs7') {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-tsrs-')));
    temporaryDirectories.push(dir);
    const exports = { './package.json': './package.json' };
    for (const subpath of ['async', 'ast', 'sync']) {
        const target = require('url').pathToFileURL(
            require.resolve(`@typescript/native/${subpath}`)
        ).href;
        fs.writeFileSync(
            path.join(dir, `${subpath}.mjs`),
            `export * from ${JSON.stringify(target)};\n`
        );
        exports[`./${subpath}`] = `./${subpath}.mjs`;
    }
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(
        path.join(dir, 'bin', 'tsrs'),
        `#!/usr/bin/env node\nimport(${JSON.stringify(
            require('url').pathToFileURL(path.join(packages.typescript71, 'bin', 'tsc')).href
        )}).catch(error => { console.error(error); process.exitCode = 1; });\n`
    );
    fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'tsrs', version, bin: { tsrs: './bin/tsrs' }, exports })
    );
    return dir;
}

/**
 * @param {string} name
 * @param {() => string[]} check returns the problems
 */
function test(name, check) {
    let issues;
    try {
        issues = check();
    } catch (error) {
        issues = [String(/** @type {any} */ (error)?.stack ?? error)];
    }
    report(name, issues);
}

/**
 * @param {string} name
 * @param {() => Promise<string[]>} check returns the problems
 */
async function testAsync(name, check) {
    let issues;
    try {
        issues = await check();
    } catch (error) {
        issues = [String(/** @type {any} */ (error)?.stack ?? error)];
    }
    report(name, issues);
}

/**
 * @param {string} name
 * @param {string[]} issues
 */
function report(name, issues) {
    if (issues.length) {
        failed++;
        console.log(`  FAIL: ${name}`);
        for (const issue of issues) {
            console.log(`        ${issue.replace(/\n/g, '\n        ')}`);
        }
    } else {
        passed++;
        console.log(`  PASS: ${name}`);
    }
}

/**
 * A temporary workspace with node_modules links and a tsconfig.
 *
 * @param {object} options
 * @param {string} [options.fixture] directory to copy
 * @param {Record<string, any>} [options.tsconfig] defaults to the fixture's tsconfig
 * @param {boolean} [options.contentMappers] add the `contentMappers` entry for the content mapper
 * @param {string | null} [options.typescript] linked as `typescript`
 * @param {Record<string, string | null>} [options.links] more node_modules links
 * @param {Record<string, string>} [options.files] more files
 */
function createWorkspace({
    fixture,
    tsconfig,
    contentMappers = true,
    typescript = packages.typescript71,
    links = {},
    files = {}
}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-'));
    temporaryDirectories.push(dir);
    if (fixture) {
        fs.cpSync(fixture, dir, {
            recursive: true,
            filter: (source) => !/[\\/](\.svelte-check|node_modules)$/.test(source)
        });
        tsconfig ??= readJsonc(path.join(fixture, 'tsconfig.json'));
    }
    const config = { ...tsconfig };
    if (contentMappers) {
        config.contentMappers = [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }];
    }
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify(config, null, 4));

    const allLinks = {
        typescript,
        svelte: packages.svelte,
        [CONTENT_MAPPER]: packages.contentMapper,
        ...links
    };
    for (const [name, target] of Object.entries(allLinks)) {
        if (target) {
            const link = path.join(dir, 'node_modules', name);
            fs.mkdirSync(path.dirname(link), { recursive: true });
            fs.symlinkSync(target, link, 'junction');
        }
    }
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
}

/**
 * tsconfig files are JSON with comments and trailing commas
 *
 * @param {string} file
 */
function readJsonc(file) {
    const text = fs.readFileSync(file, 'utf-8');
    let json = '';
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '"') {
            const end = findStringEnd(text, i);
            json += text.slice(i, end + 1);
            i = end;
        } else if (char === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') i++;
            json += '\n';
        } else if (char === '/' && text[i + 1] === '*') {
            i = text.indexOf('*/', i + 2) + 1;
        } else {
            json += char;
        }
    }
    return JSON.parse(json.replace(/,(\s*[}\]])/g, '$1'));
}

/** @param {string} text @param {number} start index of the opening quote */
function findStringEnd(text, start) {
    for (let i = start + 1; i < text.length; i++) {
        if (text[i] === '\\') {
            i++;
        } else if (text[i] === '"') {
            return i;
        }
    }
    return text.length;
}

/**
 * @param {string} workspace
 * @param {object} [options]
 * @param {string[]} [options.args]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string[]} [options.nodeArgs]
 */
function runSvelteCheck(workspace, { args = [], env = process.env, nodeArgs = [] } = {}) {
    const result = spawnSync(
        process.execPath,
        [
            ...nodeArgs,
            CLI,
            '--workspace',
            workspace,
            '--tsconfig',
            './tsconfig.json',
            '--output',
            'machine-verbose',
            ...args
        ],
        { cwd: __dirname, encoding: 'utf-8', timeout: 120_000, env }
    );
    const entries = [];
    let failure;
    for (const line of result.stdout.split('\n')) {
        const parsed = parseOutputLine(line);
        if (parsed?.kind === 'failure') {
            failure = parsed.message;
        } else if (parsed?.kind === 'entry') {
            entries.push(parsed.entry);
        }
    }
    return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        entries,
        failure
    };
}

/**
 * One line of `--output machine-verbose`
 *
 * @param {string} line
 */
function parseOutputLine(line) {
    const content = line.replace(/^\d+ /, '');
    if (content.startsWith('START ')) {
        return /** @type {const} */ ({ kind: 'start' });
    }
    if (content.startsWith('COMPLETED ')) {
        return /** @type {const} */ ({ kind: 'completed', summary: content });
    }
    if (content.startsWith('FAILURE ')) {
        return /** @type {const} */ ({
            kind: 'failure',
            message: /** @type {string} */ (JSON.parse(content.slice('FAILURE '.length)))
        });
    }
    if (content.startsWith('{')) {
        const entry = JSON.parse(content);
        return /** @type {const} */ ({
            kind: 'entry',
            entry: {
                file: /** @type {string} */ (entry.filename).replace(/\\/g, '/'),
                line: /** @type {number} */ (entry.start.line),
                column: /** @type {number} */ (entry.start.character),
                end: entry.end,
                source: entry.source,
                code: /** @type {number | string} */ (entry.code),
                type: /** @type {'ERROR' | 'WARNING'} */ (entry.type),
                message: /** @type {string} */ (entry.message)
            }
        });
    }
    return undefined;
}

/**
 * svelte-check --watch, run in the background. `nextRun` waits for the next check to finish.
 *
 * @typedef {{ entries: ReturnType<typeof runSvelteCheck>['entries'], failure?: string }} WatchRun
 */
class WatchedSvelteCheck {
    /** @param {string} workspace @param {string[]} [args] @param {NodeJS.ProcessEnv} [env] */
    constructor(workspace, args = [], env = process.env) {
        this.child = spawn(
            process.execPath,
            [
                CLI,
                '--workspace',
                workspace,
                '--tsconfig',
                './tsconfig.json',
                '--output',
                'machine-verbose',
                '--watch',
                ...args
            ],
            { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], env }
        );
        /** @type {WatchRun[]} */
        this.runs = [];
        /** @type {WatchRun['entries']} */
        this.entries = [];
        this.stderr = '';
        /** @type {(() => void) | undefined} */
        this.notify = undefined;
        this.returnedRuns = 0;
        let buffer = '';
        this.child.stdout.setEncoding('utf-8').on('data', (/** @type {string} */ chunk) => {
            buffer += chunk;
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                this.handleLine(line);
            }
        });
        this.child.stderr.setEncoding('utf-8').on('data', (chunk) => (this.stderr += chunk));
        this.child.on('exit', () => this.notify?.());
    }

    /** @param {string} line */
    handleLine(line) {
        const parsed = parseOutputLine(line);
        if (parsed?.kind === 'start') {
            this.entries = [];
        } else if (parsed?.kind === 'entry') {
            this.entries.push(parsed.entry);
        } else if (parsed?.kind === 'completed' || parsed?.kind === 'failure') {
            this.runs.push({
                entries: this.entries,
                failure: parsed.kind === 'failure' ? parsed.message : undefined
            });
            this.entries = [];
            this.notify?.();
        }
    }

    /**
     * The result of the next check (after the ones already returned)
     *
     * @param {number} [timeout]
     * @returns {Promise<WatchRun>}
     */
    async nextRun(timeout = 60_000) {
        const index = this.returnedRuns + 1;
        const deadline = Date.now() + timeout;
        while (this.runs.length < index) {
            if (this.child.exitCode !== null || this.child.signalCode !== null) {
                throw new Error(`svelte-check exited (${this.child.exitCode}):\n${this.stderr}`);
            }
            if (Date.now() > deadline) {
                throw new Error(`no check within ${timeout} ms:\n${this.stderr}`);
            }
            await new Promise((resolve) => {
                this.notify = () => resolve(undefined);
                setTimeout(resolve, 200);
            });
        }
        this.returnedRuns = index;
        return this.runs[index - 1];
    }

    stop() {
        this.child.kill();
    }
}

/** @param {{ file: string, line: number, column: number, code: number | string, type: string }} entry */
function key(entry) {
    return `${entry.file}:${entry.line}:${entry.column} ${entry.code} ${entry.type}`;
}

/**
 * Runs TS6 svelte-check on the fixture and the TS7 path on a copy, and compares
 * (file, line, column, code, severity) of all errors and warnings.
 *
 * @param {string} name fixture directory next to this file
 */
function compareWithTypeScript6(name) {
    const fixture = path.join(__dirname, name);
    const ts6 = runSvelteCheck(fixture);
    const ts7 = runSvelteCheck(createWorkspace({ fixture }));
    if (ts7.failure || ts7.status === null) {
        return [`TS7 run failed: ${ts7.failure ?? ts7.stderr}`];
    }

    const known = knownDifferences[name] ?? {};
    const ts6Keys = new Set(ts6.entries.map(key));
    const ts7Keys = new Set(ts7.entries.map(key));
    const issues = [];
    for (const difference of known.ts6Only ?? []) {
        if (!ts6Keys.has(key(difference)) || ts7Keys.has(key(difference))) {
            issues.push(`known difference no longer applies, remove it: ${key(difference)}`);
        }
    }
    for (const difference of known.ts7Only ?? []) {
        if (ts6Keys.has(key(difference)) || !ts7Keys.has(key(difference))) {
            issues.push(`known difference no longer applies, remove it: ${key(difference)}`);
        }
    }
    const knownKeys = new Set([...(known.ts6Only ?? []), ...(known.ts7Only ?? [])].map(key));
    for (const entry of ts6.entries) {
        if (!ts7Keys.has(key(entry)) && !knownKeys.has(key(entry))) {
            issues.push(`only TS6: ${key(entry)} ${entry.message}`);
        }
    }
    for (const entry of ts7.entries) {
        if (!ts6Keys.has(key(entry)) && !knownKeys.has(key(entry))) {
            issues.push(`only TS7: ${key(entry)} ${entry.message}`);
        }
    }
    const expectedExit = ts7.entries.some((entry) => entry.type === 'ERROR') ? 1 : 0;
    if (ts7.status !== expectedExit) {
        issues.push(`expected exit code ${expectedExit}, got ${ts7.status}`);
    }
    return issues;
}

/**
 * The run must fail (exit code 1) with a failure message matching all patterns.
 *
 * @param {ReturnType<typeof runSvelteCheck>} result
 * @param {RegExp[]} patterns
 */
function expectFailure(result, patterns) {
    if (verbose && result.failure) {
        console.log(`        ${result.failure.replace(/\n/g, '\n        ')}`);
    }
    const issues = [];
    if (result.status !== 1) {
        issues.push(`expected exit code 1, got ${result.status}`);
    }
    if (!result.failure) {
        issues.push(`expected a FAILURE line, got:\n${result.stdout}\n${result.stderr}`);
        return issues;
    }
    for (const pattern of patterns) {
        if (!pattern.test(result.failure)) {
            issues.push(`failure message doesn't match ${pattern}:\n${result.failure}`);
        }
    }
    return issues;
}

/**
 * A content mapper package that speaks the protocol just enough to start, and then fails every
 * transform (or can't be started at all, with `exec` pointing to a missing command).
 *
 * @param {string[]} exec
 */
function fakeContentMapper(exec) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-mapper-'));
    temporaryDirectories.push(dir);
    fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
            name: 'fake-content-mapper',
            version: '1.0.0',
            typescript: { contentMapper: { exec } }
        })
    );
    fs.writeFileSync(
        path.join(dir, 'server.js'),
        `let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const headerEnd = buffer.indexOf('\\r\\n\\r\\n');
        if (headerEnd === -1) return;
        const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
        if (buffer.length < headerEnd + 4 + length) return;
        const message = JSON.parse(buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString());
        buffer = buffer.subarray(headerEnd + 4 + length);
        if (message.id === undefined) continue;
        const response = message.method === 'initialize'
            ? { result: { positionEncoding: 'utf-16', diagnosticSource: 'svelte' } }
            : message.method === 'transform'
              ? { error: { code: -32603, message: 'fake content mapper failure' } }
              : { result: {} };
        const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, ...response });
        process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
    }
});
`
    );
    return dir;
}

const simpleTsconfig = {
    compilerOptions: {
        strict: true,
        moduleResolution: 'bundler',
        target: 'esnext',
        skipLibCheck: true
    },
    include: ['**/*']
};

/** A `bind:` on a prop that isn't `$bindable()`: the error starts in generated code */
const bindToNonBindableProp = {
    'Child.svelte':
        '<script lang="ts">\n\tlet { value }: { value: string } = $props();\n</script>\n\n<p>{value}</p>\n',
    'Parent.svelte':
        '<script lang="ts">\n\timport Child from "./Child.svelte";\n\tlet text = $state("a");\n</script>\n\n<Child bind:value={text} />\n'
};

/**
 * Runs the TS7 path and records whether svelte-check's process loaded the `typescript` package
 * itself: TypeScript 6's `lib/typescript.js`, or the main entry of any `typescript` (TypeScript 7's
 * is only a version stub). Its API modules (`typescript/async`, `typescript/ast`) are fine.
 *
 * @param {string} workspace
 * @param {string[]} [args]
 * @returns {{ result: ReturnType<typeof runSvelteCheck>, loaded: string[] | undefined }}
 */
function runRecordingTypeScriptLoads(workspace, args = []) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-hook-'));
    temporaryDirectories.push(directory);
    const marker = path.join(directory, 'modules.json');
    const hook = path.join(directory, 'hook.cjs');
    fs.writeFileSync(
        hook,
        `const Module = require('module');
const loaded = new Set();
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    const resolved = resolveFilename.call(this, request, ...rest);
    if (request === 'typescript') loaded.add(resolved);
    return resolved;
};
process.on('exit', () => {
    for (const file of Object.keys(require.cache)) {
        if (/[\\\\/]typescript[\\\\/]lib[\\\\/]typescript\\.js$/.test(file)) loaded.add(file);
    }
    require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify([...loaded]));
});
`
    );
    const result = runSvelteCheck(workspace, {
        args,
        nodeArgs: ['--require', hook]
    });
    return {
        result,
        loaded: fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf-8')) : undefined
    };
}

/**
 * A content mapper package that records the environment the real content mapper is started
 * with, and then runs it. Its manifest is the real one (`extensions`, `dynamicConfig`, ...), only
 * `exec` starts the recording wrapper.
 *
 * @returns {{ dir: string, recorded: () => { typescript: string | null, config: string | null } | undefined }}
 */
function recordingContentMapper() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-mapper-'));
    temporaryDirectories.push(dir);
    const record = path.join(dir, 'environment.json');
    fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
            name: 'recording-content-mapper',
            version: '1.0.0',
            type: 'module',
            typescript: {
                contentMapper: {
                    ...require(path.join(packages.contentMapper, 'package.json')).typescript
                        .contentMapper,
                    exec: ['node', 'server.js']
                }
            }
        })
    );
    fs.writeFileSync(
        path.join(dir, 'server.js'),
        `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    typescript: process.env.SVELTE_CONTENT_MAPPER_TYPESCRIPT ?? null,
    config: process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG ?? null
}));
await import(${JSON.stringify(require('url').pathToFileURL(path.join(packages.contentMapper, 'dist', 'server.js')).href)});
`
    );
    return {
        dir,
        recorded: () =>
            fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, 'utf-8')) : undefined
    };
}

/**
 * `--watch`: one long-running svelte-check, files changed step by step. Each step checks the
 * (file, code, severity) of all errors and warnings of the next run.
 */
async function testWatchMode() {
    const workspace = createWorkspace({
        tsconfig: simpleTsconfig,
        files: {
            'Counter.svelte':
                '<script lang="ts">\n\timport { initial } from "./values";\n\tconst count: number = initial;\n</script>\n\n<p>{count}</p>\n',
            // 7006 with `strict`
            'values.ts':
                'export const initial: number = 0;\nexport function double(x) { return x * 2; }\n'
        }
    });
    /** @param {string} name @param {string} content */
    const write = (name, content) => fs.writeFileSync(path.join(workspace, name), content);
    /** @param {WatchRun} run */
    const keys = (run) =>
        run.failure
            ? [`FAILURE ${run.failure}`]
            : run.entries.map((entry) => `${entry.file} ${entry.code} ${entry.type}`).sort();

    /** @type {Array<{ name: string, change?: () => void, expected: (string | RegExp)[] }>} */
    const steps = [
        { name: 'first check', expected: ['values.ts 7006 ERROR'] },
        {
            name: 'a changed .ts file affects the Svelte file importing it',
            change: () =>
                write(
                    'values.ts',
                    'export const initial: string = "0";\nexport function double(x) { return x * 2; }\n'
                ),
            expected: ['Counter.svelte 2322 ERROR', 'values.ts 7006 ERROR']
        },
        {
            name: 'a new Svelte file is part of the program (include), with Svelte diagnostics',
            change: () =>
                write(
                    'Broken.svelte',
                    '<script lang="ts">\n\tconst n: number = "x";\n</script>\n\n<img src="x.png" />{n}\n'
                ),
            expected: [
                'Broken.svelte 2322 ERROR',
                'Broken.svelte a11y_missing_attribute WARNING',
                'Counter.svelte 2322 ERROR',
                'values.ts 7006 ERROR'
            ]
        },
        {
            name: 'a changed Svelte file is transformed and compiled again',
            change: () =>
                write(
                    'Counter.svelte',
                    '<script lang="ts">\n\timport { initial } from "./values";\n\tconst count: number = Number(initial);\n</script>\n\n<img src="y.png" />\n<p>{count}</p>\n'
                ),
            expected: [
                'Broken.svelte 2322 ERROR',
                'Broken.svelte a11y_missing_attribute WARNING',
                'Counter.svelte a11y_missing_attribute WARNING',
                'values.ts 7006 ERROR'
            ]
        },
        {
            name: 'a deleted Svelte file is gone',
            change: () => fs.rmSync(path.join(workspace, 'Broken.svelte')),
            expected: ['Counter.svelte a11y_missing_attribute WARNING', 'values.ts 7006 ERROR']
        },
        {
            name: 'a changed tsconfig reloads the project',
            change: () =>
                write(
                    'tsconfig.json',
                    JSON.stringify({
                        ...simpleTsconfig,
                        compilerOptions: { ...simpleTsconfig.compilerOptions, strict: false },
                        contentMappers: [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }]
                    })
                ),
            expected: ['Counter.svelte a11y_missing_attribute WARNING']
        },
        {
            name: 'a deleted tsconfig is a failure',
            change: () => fs.rmSync(path.join(workspace, 'tsconfig.json')),
            expected: [/^FAILURE TypeScript could not load .*tsconfig\.json$/]
        },
        {
            name: 'the tsconfig is back',
            change: () =>
                write(
                    'tsconfig.json',
                    JSON.stringify({
                        ...simpleTsconfig,
                        contentMappers: [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }]
                    })
                ),
            expected: ['Counter.svelte a11y_missing_attribute WARNING', 'values.ts 7006 ERROR']
        }
    ];

    const svelteCheck = new WatchedSvelteCheck(workspace);
    try {
        for (const [index, step] of steps.entries()) {
            if (step.change) {
                step.change();
            }
            await testAsync(`--watch: ${step.name}`, async () => {
                const actual = keys(await svelteCheck.nextRun());
                const matches =
                    actual.length === step.expected.length &&
                    step.expected.every((expected, i) =>
                        typeof expected === 'string'
                            ? actual[i] === expected
                            : expected.test(actual[i])
                    );
                return matches
                    ? []
                    : [
                          `expected:\n  ${step.expected.join('\n  ')}\ngot:\n  ${actual.join('\n  ')}`
                      ];
            });
            if (index === 0) {
                // let the file watcher finish its initial scan
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
    } finally {
        svelteCheck.stop();
    }
}

/**
 * `--watch` with project references: a referenced tsconfig deleted and created again, next to a
 * second referenced project, and a reference removed.
 */
async function testWatchModeReferences() {
    const project = {
        ...simpleTsconfig,
        include: ['src/**/*'],
        contentMappers: [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }]
    };
    const workspace = createWorkspace({
        tsconfig: { files: [], references: [{ path: './app' }, { path: './good' }] },
        contentMappers: false,
        files: {
            'app/tsconfig.json': JSON.stringify(project),
            'app/src/App.svelte': '<p>app</p>\n',
            // 7006 with `strict`
            'app/src/file.ts': 'export function f(x) { return x; }\n',
            'good/tsconfig.json': JSON.stringify(project),
            'good/src/Good.svelte':
                '<script lang="ts">\n\tconst n: number = "x";\n</script>\n\n<p>{n}</p>\n'
        }
    });
    /** @param {string} name @param {string} content */
    const write = (name, content) => fs.writeFileSync(path.join(workspace, name), content);
    /** @param {WatchRun} run */
    const keys = (run) =>
        run.failure
            ? [`FAILURE ${run.failure}`]
            : run.entries.map((entry) => `${entry.file} ${entry.code} ${entry.type}`).sort();
    const both = ['app/src/file.ts 7006 ERROR', 'good/src/Good.svelte 2322 ERROR'];

    /** @type {Array<{ name: string, change?: () => void, expected: (string | RegExp)[] }>} */
    const steps = [
        { name: 'first check, both referenced projects', expected: both },
        {
            name: 'a deleted referenced tsconfig is a failure',
            change: () => fs.rmSync(path.join(workspace, 'app', 'tsconfig.json')),
            expected: [/^FAILURE TypeScript could not load .*app[\\/]tsconfig\.json, which/]
        },
        {
            name: 'the referenced tsconfig is back',
            change: () => write('app/tsconfig.json', JSON.stringify(project)),
            expected: both
        },
        {
            name: 'a changed file of the restored project',
            change: () =>
                write(
                    'app/src/file.ts',
                    'export function f(x) { return x; }\nexport const s: string = 1;\n'
                ),
            expected: ['app/src/file.ts 2322 ERROR', ...both].sort()
        },
        {
            name: 'a reference removed from the root tsconfig',
            change: () =>
                write(
                    'tsconfig.json',
                    JSON.stringify({ files: [], references: [{ path: './good' }] })
                ),
            // app/src/App.svelte isn't included by any tsconfig now
            expected: ['good/src/Good.svelte 2322 ERROR']
        }
    ];

    const svelteCheck = new WatchedSvelteCheck(workspace);
    try {
        for (const [index, step] of steps.entries()) {
            if (step.change) {
                step.change();
            }
            await testAsync(`--watch with references: ${step.name}`, async () => {
                const actual = keys(await svelteCheck.nextRun());
                const matches =
                    actual.length === step.expected.length &&
                    step.expected.every((expected, i) =>
                        typeof expected === 'string'
                            ? actual[i] === expected
                            : expected.test(actual[i])
                    );
                return matches
                    ? []
                    : [
                          `expected:\n  ${step.expected.join('\n  ')}\ngot:\n  ${actual.join('\n  ')}`
                      ];
            });
            if (index === 0) {
                // let the file watcher finish its initial scan
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
    } finally {
        svelteCheck.stop();
    }
}

/** @param {string} workspace */
function mapperResults(workspace) {
    const dir = path.join(workspace, 'node_modules', '.svelte-check', 'content-mapper');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).flatMap((project) => {
        const subdir = path.join(dir, project);
        return fs.readdirSync(subdir).map((file) => path.join(subdir, file));
    });
}

/** Incremental cache writes are metadata, never source changes that schedule another check. */
async function testWatchModeIncrementalCache() {
    const workspace = createWorkspace({
        tsconfig: simpleTsconfig,
        files: { 'App.svelte': '<p>before</p>\n', 'Other.svelte': '<p>Other</p>' }
    });
    const check = new WatchedSvelteCheck(workspace, ['--incremental']);
    try {
        const first = await check.nextRun();
        const issues =
            first.failure || first.entries.length
                ? [`expected a clean first check: ${JSON.stringify(first)}`]
                : [];
        await new Promise((resolve) => setTimeout(resolve, 2500));
        if (check.runs.length !== 1)
            issues.push(`cache persistence scheduled ${check.runs.length - 1} extra checks`);
        const manifest = path.join(workspace, 'node_modules', '.svelte-check', 'manifest.json');
        if (!fs.existsSync(manifest))
            issues.push(
                'the incremental Svelte diagnostics manifest was not written to node_modules/.svelte-check'
            );
        if (fs.existsSync(path.join(workspace, '.svelte-check')))
            issues.push(
                'created .svelte-check at workspace root instead of node_modules/.svelte-check'
            );
        for (const cache of [
            '.svelte-check',
            '.svelte-kit/.svelte-check',
            'node_modules/.svelte-check'
        ]) {
            const directory = path.join(workspace, cache);
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, 'watch-probe.json'), '{}');
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (check.runs.length !== 1) issues.push('writing cache JSON files scheduled a check');
        fs.writeFileSync(path.join(workspace, 'App.svelte'), '<p>after!</p>\n');
        const next = await check.nextRun();
        if (next.failure || next.entries.length)
            issues.push(`expected a clean source recheck: ${JSON.stringify(next)}`);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        if (check.runs.length !== 2)
            issues.push(`expected exactly two source checks, got ${check.runs.length}`);
        if (mapperResults(workspace).length !== 2) issues.push('expected two cached transforms');
        fs.rmSync(path.join(workspace, 'Other.svelte'));
        await check.nextRun();
        if (mapperResults(workspace).length !== 1)
            issues.push('expected deletion to prune the cached transform');
        return issues;
    } finally {
        check.stop();
    }
}

async function main() {
    const svelteMajor = Number(
        require(path.join(packages.svelte, 'package.json')).version.split('.')[0]
    );
    if (svelteMajor < 5) {
        console.log('svelte-check TypeScript 7 tests: SKIPPED (needs Svelte 5)');
        return;
    }
    if (!fs.existsSync(path.join(packages.contentMapper, 'dist', 'server.js'))) {
        console.log(`  FAIL: ${CONTENT_MAPPER} isn't built, run \`pnpm build\` at the repo root`);
        process.exitCode = 1;
        return;
    }

    console.log('svelte-check TypeScript 7 tests\n');

    test('test-error: same diagnostics as TypeScript 6, except known differences', () =>
        compareWithTypeScript6('test-error'));
    test('test-success: same diagnostics as TypeScript 6, except known differences', () =>
        compareWithTypeScript6('test-success'));

    const testError = path.join(__dirname, 'test-error');
    const ts7TestError = runSvelteCheck(createWorkspace({ fixture: testError }));

    test('works without `node` on PATH (the content mapper is started with the running Node.js)', () => {
        const emptyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-path-'));
        temporaryDirectories.push(emptyDirectory);
        const result = runSvelteCheck(createWorkspace({ fixture: testError }), {
            env: { ...process.env, PATH: emptyDirectory }
        });
        const issues = [];
        if (result.failure) {
            issues.push(`failed: ${result.failure}`);
        }
        if (
            JSON.stringify(result.entries.map(key)) !==
            JSON.stringify(ts7TestError.entries.map(key))
        ) {
            issues.push(
                `different results than with node on PATH:\n${result.entries.map(key).join('\n')}`
            );
        }
        return issues;
    });

    test('TypeScript is not loaded (with svelte.config and generated-code diagnostics)', () => {
        const { result, loaded } = runRecordingTypeScriptLoads(
            createWorkspace({
                tsconfig: simpleTsconfig,
                files: { ...bindToNonBindableProp, 'svelte.config.js': 'export default {};\n' }
            })
        );
        if (result.failure || !loaded) {
            return [`run failed: ${result.failure ?? result.stderr}`];
        }
        const issues = loaded.length ? [`TypeScript was loaded: ${loaded.join(', ')}`] : [];
        // the diagnostic that needs svelte2tsx's template AST (relocated from generated code)
        if (!result.entries.some((entry) => /Cannot use 'bind:'/.test(entry.message))) {
            issues.push(`expected the bind: error, got:\n${result.entries.map(key).join('\n')}`);
        }
        return issues;
    });

    /**
     * @param {ReturnType<typeof runSvelteCheck>} result
     * @param {string[]} expected `file code type`, sorted
     */
    const expectEntries = (result, expected) => {
        if (result.failure || result.status === null) {
            return [`run failed: ${result.failure ?? result.stderr}`];
        }
        const actual = result.entries
            .map((entry) => `${entry.file} ${entry.code} ${entry.type}`)
            .sort();
        return JSON.stringify(actual) === JSON.stringify(expected)
            ? []
            : [`expected:\n  ${expected.join('\n  ')}\ngot:\n  ${actual.join('\n  ')}`];
    };

    const appWithError = {
        'App.svelte': '<script lang="ts">\n\tconst n: number = "x";\n</script>\n\n<p>{n}</p>\n'
    };
    const envWithoutOverride = { ...process.env };
    delete envWithoutOverride.SVELTE_CONTENT_MAPPER_TYPESCRIPT;
    test('the content mapper parses with the TypeScript 7 that checks (TS7 as @typescript/native, TS6 as typescript)', () => {
        const mapper = recordingContentMapper();
        const result = runSvelteCheck(
            createWorkspace({
                tsconfig: {
                    ...simpleTsconfig,
                    contentMappers: [
                        { package: 'recording-content-mapper', extensions: ['.svelte'] }
                    ]
                },
                contentMappers: false,
                typescript: packages.typescript6,
                links: {
                    'recording-content-mapper': mapper.dir,
                    '@typescript/native': packages.typescript71
                },
                files: appWithError
            }),
            { args: ['--tsgo'], env: envWithoutOverride }
        );
        const issues = expectEntries(result, ['App.svelte 2322 ERROR']);
        const recorded = mapper.recorded();
        if (!recorded?.typescript) {
            issues.push(`SVELTE_CONTENT_MAPPER_TYPESCRIPT not set: ${JSON.stringify(recorded)}`);
        } else if (fs.realpathSync(recorded.typescript) !== packages.typescript71) {
            issues.push(`SVELTE_CONTENT_MAPPER_TYPESCRIPT is ${recorded.typescript}`);
        }
        return issues;
    });

    console.log('\nwhat the tsconfig can look like\n');

    test("without a content mapper, TypeScript's own config errors are in the failure", () =>
        expectFailure(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: { ...simpleTsconfig, include: ['src/**'] },
                    contentMappers: false,
                    files: { 'src/App.svelte': appWithError['App.svelte'] }
                })
            ),
            [
                /No Svelte file is part of the TypeScript program/,
                /error TS5010: File specification cannot end in a recursive directory wildcard/
            ]
        ));
    const viteFixture = path.join(__dirname, 'test-ts7-vite');
    test('Vite-style tsconfig: the referenced projects are checked', () =>
        expectEntries(
            runSvelteCheck(createWorkspace({ fixture: viteFixture, contentMappers: false })),
            ['node.config.ts 6133 ERROR', 'src/App.svelte 2322 ERROR', 'src/shared.ts 2322 ERROR']
        ));
    test('Vite-style tsconfig without a content mapper', () =>
        expectFailure(
            runSvelteCheck(
                createWorkspace({
                    fixture: viteFixture,
                    contentMappers: false,
                    files: {
                        'tsconfig.app.json': JSON.stringify({
                            ...readJsonc(path.join(viteFixture, 'tsconfig.app.json')),
                            contentMappers: undefined
                        })
                    }
                })
            ),
            [
                /No Svelte file is part of the TypeScript program of .*tsconfig\.json and the tsconfigs it references \(.*tsconfig\.app\.json, .*tsconfig\.node\.json\), and none of them has a "contentMappers" entry/,
                /add this to the tsconfig that includes your Svelte files/
            ]
        ));
    test('a file in two referenced projects is checked in both, identical diagnostics once', () => {
        const strict = {
            ...simpleTsconfig,
            include: ['src/**/*'],
            contentMappers: [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }]
        };
        const loose = { ...strict, compilerOptions: { ...strict.compilerOptions, strict: false } };
        return expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: {
                        files: [],
                        // the loose one first: it must not hide the strict one's errors
                        references: [
                            { path: './tsconfig.loose.json' },
                            { path: './tsconfig.strict.json' }
                        ]
                    },
                    contentMappers: false,
                    files: {
                        'tsconfig.loose.json': JSON.stringify(loose),
                        'tsconfig.strict.json': JSON.stringify(strict),
                        // 2322 in both projects, 7006 only with strict
                        'src/App.svelte':
                            '<script lang="ts">\n\tconst n: number = "x";\n\tfunction f(x) { return x; }\n</script>\n\n<p>{n}{f(1)}</p>\n',
                        'src/shared.ts':
                            'export function shared(x) { return x; }\nexport const s: string = 1;\n'
                    }
                })
            ),
            [
                'src/App.svelte 2322 ERROR',
                'src/App.svelte 7006 ERROR',
                'src/shared.ts 2322 ERROR',
                'src/shared.ts 7006 ERROR'
            ]
        );
    });

    console.log('\nthe Svelte config: the one of each TypeScript project\n');

    // `export let` is an error in runes mode only
    const legacyComponent = '<script>\n\texport let name = "";\n</script>\n\n<p>{name}</p>\n';
    /** @param {boolean} enabled */
    const runesConfig = (enabled) => `export default { compilerOptions: { runes: ${enabled} } };\n`;
    test("the tsconfig's Svelte config, not the one nearest to a file (like compiler options)", () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: simpleTsconfig,
                    files: {
                        'svelte.config.js': runesConfig(true),
                        'packages/a/Legacy.svelte': legacyComponent,
                        // next to no tsconfig: not the config of a TypeScript project
                        'packages/b/svelte.config.js': runesConfig(false),
                        'packages/b/Legacy.svelte': legacyComponent
                    }
                })
            ),
            [
                'packages/a/Legacy.svelte legacy_export_invalid ERROR',
                'packages/b/Legacy.svelte legacy_export_invalid ERROR'
            ]
        ));
    test('each referenced project with its Svelte config, a file in several projects with each of them', () => {
        const project = JSON.stringify({
            ...simpleTsconfig,
            include: ['**/*', '../shared/**/*'],
            contentMappers: [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }]
        });
        return expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: { files: [], references: [{ path: './b' }, { path: './c' }] },
                    contentMappers: false,
                    files: {
                        'svelte.config.js': runesConfig(true),
                        'b/tsconfig.json': project,
                        'b/svelte.config.js': runesConfig(false),
                        'b/Legacy.svelte': legacyComponent,
                        // the config above
                        'c/tsconfig.json': project,
                        'c/Legacy.svelte': legacyComponent,
                        // b reports the warnings, c the runes mode error that ends the compilation
                        'shared/Shared.svelte': legacyComponent + '<img src="x.png" />\n',
                        // the same warning in both: reported once
                        'shared/Image.svelte': '<img src="x.png" />\n'
                    }
                })
            ),
            [
                'b/Legacy.svelte legacy_mode_deprecated WARNING',
                'c/Legacy.svelte legacy_export_invalid ERROR',
                'shared/Image.svelte a11y_missing_attribute WARNING',
                'shared/Image.svelte legacy_mode_deprecated WARNING',
                'shared/Shared.svelte a11y_missing_attribute WARNING',
                'shared/Shared.svelte legacy_export_invalid ERROR',
                'shared/Shared.svelte legacy_mode_deprecated WARNING'
            ]
        );
    });
    test('--config: overrides projects in its directory tree, also for TypeScript (the content mapper)', () => {
        const files = {
            'svelte.config.js': 'export default {};\n',
            'custom.config.js':
                "export default {\n\tcompilerOptions: {\n\t\taccessors: true,\n\t\twarningFilter: (warning) =>\n\t\t\t!['a11y_missing_attribute', 'legacy_mode_deprecated', 'options_deprecated_accessors'].includes(warning.code)\n\t}\n};\n",
            // with `accessors`, `foo` is a `number` property of the component instance, else `any`
            'Child.svelte':
                '<script lang="ts">\n\texport let foo: number = 1;\n</script>\n\n<img src="x.png" />\n<p>{foo}</p>\n',
            'read.ts':
                "import type Child from './Child.svelte';\n\nexport const read = (child: Child): string => child.foo;\n"
        };
        return [
            ...expectEntries(runSvelteCheck(createWorkspace({ tsconfig: simpleTsconfig, files })), [
                'Child.svelte a11y_missing_attribute WARNING',
                'Child.svelte legacy_mode_deprecated WARNING'
            ]),
            ...expectEntries(
                runSvelteCheck(createWorkspace({ tsconfig: simpleTsconfig, files }), {
                    args: ['--config', './custom.config.js']
                }),
                ['read.ts 2322 ERROR']
            )
        ];
    });

    // Accessor types exercise the content mapper; runes and warningFilter exercise Svelte diagnostics.
    const accessorsConfig =
        "export default { compilerOptions: { runes: false, accessors: true, warningFilter: (warning) => !['a11y_missing_attribute', 'legacy_mode_deprecated', 'options_deprecated_accessors'].includes(warning.code) } };\n";
    const accessorFiles = {
        'Child.svelte':
            '<script lang="ts">\n\texport let foo: number = 1;\n</script>\n\n<img src="x.png" />\n<p>{foo}</p>\n',
        'read.ts':
            "import type Child from './Child.svelte';\nexport const read = (child: Child): string => child.foo;\n"
    };
    /** @param {string} directory */
    const accessorProjectFiles = (directory) =>
        Object.fromEntries(
            Object.entries(accessorFiles).map(([name, content]) => [
                `${directory}/${name}`,
                content
            ])
        );
    const referencedConfig = {
        ...simpleTsconfig,
        compilerOptions: { ...simpleTsconfig.compilerOptions, composite: true },
        contentMappers: [{ package: CONTENT_MAPPER, extensions: ['.svelte'] }]
    };
    test('--config: all projects in scope use it for accessors, runes and warningFilter, ignoring local configs', () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: {
                        ...simpleTsconfig,
                        include: ['entry/**/*'],
                        references: [{ path: './lib' }]
                    },
                    files: {
                        'svelte.config.js': runesConfig(true),
                        'explicit.config.js': accessorsConfig,
                        ...accessorProjectFiles('entry'),
                        'lib/tsconfig.json': JSON.stringify(referencedConfig),
                        'lib/svelte.config.js': runesConfig(true),
                        ...accessorProjectFiles('lib')
                    }
                }),
                { args: ['--config', './explicit.config.js'] }
            ),
            ['entry/read.ts 2322 ERROR', 'lib/read.ts 2322 ERROR']
        ));
    for (const nearer of ['own', 'ancestor', 'none']) {
        test(`--config: scoped projects ignore ${nearer} nearer config and configs at or above the scope root`, () =>
            expectEntries(
                runSvelteCheck(
                    createWorkspace({
                        tsconfig: { files: [], references: [{ path: './config/group/lib' }] },
                        contentMappers: false,
                        files: {
                            'svelte.config.js': runesConfig(true),
                            'config/svelte.config.js': runesConfig(true),
                            'config/explicit.config.js': accessorsConfig,
                            ...(nearer === 'none'
                                ? {}
                                : {
                                      [`config/group/${nearer === 'own' ? 'lib/' : ''}svelte.config.js`]:
                                          runesConfig(true)
                                  }),
                            'config/group/lib/tsconfig.json': JSON.stringify(referencedConfig),
                            ...accessorProjectFiles('config/group/lib')
                        }
                    }),
                    { args: ['--config', './config/../config/explicit.config.js'] }
                ),
                ['config/group/lib/read.ts 2322 ERROR']
            ));
    }
    for (const resolution of ['own', 'ancestor', 'none']) {
        test(`--config: an outside referenced project uses its ${resolution} config normally`, () =>
            expectEntries(
                runSvelteCheck(
                    createWorkspace({
                        tsconfig: { files: [], references: [{ path: './external/lib' }] },
                        contentMappers: false,
                        files: {
                            'config/explicit.config.js':
                                resolution === 'none' ? accessorsConfig : runesConfig(true),
                            ...(resolution === 'none'
                                ? {}
                                : {
                                      [`external/${resolution === 'own' ? 'lib/' : ''}svelte.config.js`]:
                                          accessorsConfig
                                  }),
                            'external/lib/tsconfig.json': JSON.stringify(referencedConfig),
                            ...accessorProjectFiles('external/lib')
                        }
                    }),
                    { args: ['--config', './config/explicit.config.js'] }
                ),
                resolution === 'none'
                    ? [
                          'external/lib/Child.svelte a11y_missing_attribute WARNING',
                          'external/lib/Child.svelte legacy_mode_deprecated WARNING'
                      ]
                    : ['external/lib/read.ts 2322 ERROR']
            ));
    }
    for (const ownConfig of [true, false]) {
        test(`--config: the entry project outside scope is not forced to use it (${ownConfig ? 'own config' : 'no config'})`, () =>
            expectEntries(
                runSvelteCheck(
                    createWorkspace({
                        tsconfig: simpleTsconfig,
                        files: {
                            'config/explicit.config.js': ownConfig
                                ? runesConfig(true)
                                : accessorsConfig,
                            ...(ownConfig ? { 'svelte.config.js': accessorsConfig } : {}),
                            ...accessorFiles
                        }
                    }),
                    { args: ['--config', './config/explicit.config.js'] }
                ),
                ownConfig
                    ? ['read.ts 2322 ERROR']
                    : [
                          'Child.svelte a11y_missing_attribute WARNING',
                          'Child.svelte legacy_mode_deprecated WARNING'
                      ]
            ));
    }
    for (const inScope of [true, false]) {
        test(`--config: same-directory entry and referenced tsconfigs select the same ${inScope ? 'scoped' : 'own'} config`, () =>
            expectEntries(
                runSvelteCheck(
                    createWorkspace({
                        tsconfig: {
                            ...simpleTsconfig,
                            include: ['entry/**/*'],
                            references: [{ path: './tsconfig.lib.json' }]
                        },
                        files: {
                            'svelte.config.js': inScope ? runesConfig(true) : accessorsConfig,
                            [inScope ? 'explicit.config.js' : 'config/explicit.config.js']: inScope
                                ? accessorsConfig
                                : runesConfig(true),
                            ...accessorProjectFiles('entry'),
                            'tsconfig.lib.json': JSON.stringify({
                                ...referencedConfig,
                                include: ['lib/**/*']
                            }),
                            ...accessorProjectFiles('lib')
                        }
                    }),
                    {
                        args: [
                            '--config',
                            inScope ? './explicit.config.js' : './config/explicit.config.js'
                        ]
                    }
                ),
                ['entry/read.ts 2322 ERROR', 'lib/read.ts 2322 ERROR']
            ));
    }
    test('--config: a sibling sharing the scope directory prefix is outside the scope', () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: {
                        files: [],
                        references: [{ path: './app' }, { path: './app-other' }]
                    },
                    contentMappers: false,
                    files: {
                        'app/explicit.config.js': accessorsConfig,
                        'app/tsconfig.json': JSON.stringify(referencedConfig),
                        'app-other/tsconfig.json': JSON.stringify(referencedConfig),
                        ...accessorProjectFiles('app'),
                        ...accessorProjectFiles('app-other')
                    }
                }),
                { args: ['--config', './app/explicit.config.js'] }
            ),
            [
                'app-other/Child.svelte a11y_missing_attribute WARNING',
                'app-other/Child.svelte legacy_mode_deprecated WARNING',
                'app/read.ts 2322 ERROR'
            ]
        ));

    for (const explicit of [true, false]) {
        await testAsync(
            `--watch: ${explicit ? 'sets the explicit config' : 'clears the inherited config'} before starting the content mapper`,
            async () => {
                const mapper = recordingContentMapper();
                const workspace = createWorkspace({
                    tsconfig: {
                        ...simpleTsconfig,
                        contentMappers: [
                            { package: 'recording-content-mapper', extensions: ['.svelte'] }
                        ]
                    },
                    contentMappers: false,
                    links: { 'recording-content-mapper': mapper.dir },
                    files: {
                        ...accessorFiles,
                        'svelte.config.js': 'export default {};\n',
                        'explicit.config.js': accessorsConfig
                    }
                });
                const config = path.join(workspace, 'explicit.config.js');
                const check = new WatchedSvelteCheck(
                    workspace,
                    explicit ? ['--config', './explicit.config.js'] : [],
                    {
                        ...process.env,
                        SVELTE_TS_CONTENT_MAPPER_CONFIG: path.join(workspace, 'stale.config.js')
                    }
                );
                try {
                    const run = await check.nextRun();
                    const issues = expectEntries(
                        { ...run, status: 0, stdout: '', stderr: check.stderr },
                        explicit
                            ? ['read.ts 2322 ERROR']
                            : [
                                  'Child.svelte a11y_missing_attribute WARNING',
                                  'Child.svelte legacy_mode_deprecated WARNING'
                              ]
                    );
                    const recorded = mapper.recorded();
                    if (!recorded || recorded.config !== (explicit ? config : null)) {
                        issues.push(
                            `unexpected content mapper environment: ${JSON.stringify(recorded)}`
                        );
                    }
                    return issues;
                } finally {
                    check.stop();
                }
            }
        );
    }

    console.log('\nlike tsc\n');

    test('program-wide errors are errors, e.g. a referenced project without `composite`', () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: { ...simpleTsconfig, references: [{ path: './lib' }] },
                    files: {
                        ...appWithError,
                        'lib/tsconfig.json': JSON.stringify(simpleTsconfig),
                        'lib/index.ts': 'export const x = 1;\n'
                    }
                })
            ),
            // and like tsc, it ends the check of the project
            ['tsconfig.json 6306 ERROR']
        ));
    test('node_modules: TypeScript errors of .ts files are reported, of .svelte files not (like TS6)', () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: simpleTsconfig,
                    files: {
                        'App.svelte':
                            '<script lang="ts">\n\timport Comp from "lib/Comp.svelte";\n\timport { value } from "lib/util";\n</script>\n\n<Comp />{value}\n',
                        'node_modules/lib/package.json': '{ "name": "lib", "version": "1.0.0" }\n',
                        'node_modules/lib/Comp.svelte':
                            '<script lang="ts">\n\tlet n: number = "x";\n</script>\n\n<img src="x.png" />{n}\n',
                        'node_modules/lib/util.ts': 'export const value: number = "x";\n'
                    }
                })
            ),
            ['node_modules/lib/util.ts 2322 ERROR']
        ));

    // Svelte's types declare `*.svelte` modules, which hides missing ones from TS7
    const missingSvelteImports = {
        'Exists.svelte': '<p>exists</p>\n',
        'App.svelte':
            '<script lang="ts">\n\timport Exists from "./Exists.svelte";\n\timport Missing from "./Missing.svelte";\n\timport Button from "missing-lib/Button.svelte";\n</script>\n\n<Exists /><Missing /><Button />\n',
        'index.ts':
            'import Exists from "./Exists.svelte";\nimport Missing from "./Missing.svelte";\nexport { default as Button } from "missing-lib/Button.svelte";\nexport const lazy = import("./MissingDynamic.svelte");\nexport type MissingType = typeof import("./MissingType.svelte");\nexport { Exists, Missing };\n'
    };
    test('imports of .svelte files that do not exist (relative, package, dynamic, type), in .svelte and .ts files', () => {
        const result = runSvelteCheck(
            createWorkspace({ tsconfig: simpleTsconfig, files: missingSvelteImports })
        );
        const issues = expectEntries(result, [
            'App.svelte 2307 ERROR',
            'App.svelte 2307 ERROR',
            'index.ts 2307 ERROR',
            'index.ts 2307 ERROR',
            'index.ts 2307 ERROR',
            'index.ts 2307 ERROR'
        ]);
        const located = result.entries
            .map((entry) => `${entry.file}:${entry.line} ${entry.message}`)
            .sort();
        const expected = [
            "App.svelte:2 Cannot find module './Missing.svelte' or its corresponding type declarations.",
            "App.svelte:3 Cannot find module 'missing-lib/Button.svelte' or its corresponding type declarations.",
            "index.ts:1 Cannot find module './Missing.svelte' or its corresponding type declarations.",
            "index.ts:2 Cannot find module 'missing-lib/Button.svelte' or its corresponding type declarations.",
            "index.ts:3 Cannot find module './MissingDynamic.svelte' or its corresponding type declarations.",
            "index.ts:4 Cannot find module './MissingType.svelte' or its corresponding type declarations."
        ];
        if (JSON.stringify(located) !== JSON.stringify(expected)) {
            issues.push(`expected:\n  ${expected.join('\n  ')}\ngot:\n  ${located.join('\n  ')}`);
        }
        return issues;
    });
    test("a project's own declare module '*.svelte' keeps imports of missing .svelte files silent", () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: simpleTsconfig,
                    files: {
                        ...missingSvelteImports,
                        'ambient.d.ts':
                            "declare module '*.svelte' {\n\tconst component: any;\n\texport default component;\n}\n"
                    }
                })
            ),
            []
        ));

    console.log('\nnative compiler backend\n');

    test('--incremental: cold and warm errors, then a clean result after editing', () => {
        const workspace = createWorkspace({ tsconfig: simpleTsconfig, files: appWithError });
        const args = ['--incremental'];
        const cache = path.join(workspace, 'node_modules', '.svelte-check');
        const mapperResult = () => {
            const [file] = mapperResults(workspace);
            if (!file) return undefined;
            return {
                file,
                mtimeMs: fs.statSync(file).mtimeMs,
                fingerprint: JSON.parse(fs.readFileSync(file, 'utf8')).fingerprint
            };
        };
        const cold = runSvelteCheck(workspace, { args });
        const coldResult = mapperResult();
        const warm = runSvelteCheck(workspace, { args });
        const issues = [
            ...expectEntries(cold, ['App.svelte 2322 ERROR']),
            ...expectEntries(warm, ['App.svelte 2322 ERROR'])
        ];
        if (!fs.existsSync(path.join(cache, 'manifest.json'))) {
            issues.push('expected cache in node_modules/.svelte-check');
        }
        if (!coldResult) {
            issues.push('expected a cached content mapper result for App.svelte');
        } else if (JSON.stringify(mapperResult()) !== JSON.stringify(coldResult)) {
            issues.push('expected the warm run to reuse the content mapper result of App.svelte');
        }
        if (fs.existsSync(path.join(workspace, '.svelte-check'))) {
            issues.push(
                'created .svelte-check at workspace root instead of node_modules/.svelte-check'
            );
        }
        fs.writeFileSync(
            path.join(workspace, 'App.svelte'),
            '<script lang="ts">const n: number = 1;</script>\n<p>{n}</p>\n'
        );
        const clean = runSvelteCheck(workspace, { args });
        issues.push(...expectEntries(clean, []));
        const edited = mapperResult();
        if (
            !edited ||
            edited.file !== coldResult?.file ||
            edited.fingerprint === coldResult?.fingerprint ||
            mapperResults(workspace).length !== 1
        ) {
            issues.push('expected the edit to update the same cache file for App.svelte');
        }
        if (cold.status !== 1 || warm.status !== 1 || clean.status !== 0)
            issues.push(`expected exits 1,1,0; got ${cold.status},${warm.status},${clean.status}`);
        return issues;
    });
    test('--incremental: a deletion-only JS check prunes results without a diagnostics manifest', () => {
        const workspace = createWorkspace({
            tsconfig: simpleTsconfig,
            files: {
                'App.svelte': '<p>App</p>',
                'main.ts': 'export const n = 1;'
            }
        });
        const args = ['--incremental', '--diagnostic-sources', 'js'];
        const issues = expectEntries(runSvelteCheck(workspace, { args }), []);
        if (mapperResults(workspace).length !== 1) issues.push('expected a cached transform');
        if (fs.existsSync(path.join(workspace, 'node_modules', '.svelte-check', 'manifest.json'))) {
            issues.push('the mapper should not create a manifest');
        }
        fs.rmSync(path.join(workspace, 'App.svelte'));
        issues.push(...expectEntries(runSvelteCheck(workspace, { args }), []));
        if (mapperResults(workspace).length)
            issues.push('expected the last transform to be pruned');
        return issues;
    });
    test('program membership includes imported components for Svelte and CSS diagnostics, not unrelated files', () => {
        const result = runSvelteCheck(
            createWorkspace({
                tsconfig: { ...simpleTsconfig, include: ['src/main.ts'] },
                files: {
                    'src/main.ts':
                        'import External from "../shared/External.svelte"; export { External };\n',
                    'shared/External.svelte':
                        '<img src="x.png" /><p class="a">hello</p>\n<style>.a { colr: red; }</style>\n',
                    'Ignored.svelte': '<img src="ignored.png" />\n'
                }
            }),
            { args: ['--diagnostic-sources', 'svelte,css'] }
        );
        const issues = [];
        if (result.failure) issues.push(result.failure);
        if (
            !result.entries.some(
                (entry) => entry.file === 'shared/External.svelte' && entry.source === 'svelte'
            )
        )
            issues.push(`missing imported Svelte diagnostics: ${JSON.stringify(result.entries)}`);
        if (
            !result.entries.some(
                (entry) => entry.file === 'shared/External.svelte' && entry.source === 'css'
            )
        )
            issues.push(`missing imported CSS diagnostics: ${JSON.stringify(result.entries)}`);
        if (result.entries.some((entry) => entry.file !== 'shared/External.svelte'))
            issues.push(`diagnosed an unrelated file: ${JSON.stringify(result.entries)}`);
        return issues;
    });
    test('excluded dependency sources resolve to declarations without losing consumer type checks', () =>
        expectEntries(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: {
                        ...simpleTsconfig,
                        include: ['src/**/*'],
                        contentMappers: [{ package: CONTENT_MAPPER, include: ['src/**/*'] }]
                    },
                    contentMappers: false,
                    files: {
                        'src/main.ts':
                            'import { Widget } from "my-lib";\nimport type { ComponentProps } from "svelte";\nconst props: ComponentProps<typeof Widget> = { name: 123 };\n',
                        'node_modules/my-lib/package.json': JSON.stringify({
                            name: 'my-lib',
                            version: '1.0.0',
                            types: 'index.d.ts'
                        }),
                        'node_modules/my-lib/index.d.ts':
                            'export { default as Widget } from "./Widget.svelte";\n',
                        'node_modules/my-lib/Widget.svelte':
                            '<script lang="ts">export let name: number; let broken = ;</script>\n{name}\n',
                        'node_modules/my-lib/Widget.d.svelte.ts':
                            'import type { Component } from "svelte"; declare const Widget: Component<{ name: string }>; export default Widget;\n'
                    }
                })
            ),
            ['src/main.ts 2322 ERROR']
        ));
    test('invalid stores are relocated to authored usages without checker access', () => {
        const result = runSvelteCheck(
            createWorkspace({
                tsconfig: simpleTsconfig,
                files: {
                    'App.svelte':
                        '<script lang="ts">let store = 1;</script>\n<p>{$store} {$store}</p>\n'
                }
            }),
            { args: ['--diagnostic-sources', 'js'] }
        );
        const stores = result.entries.filter((entry) => /subscribe method/.test(entry.message));
        const issues = [];
        if (result.failure) issues.push(result.failure);
        if (
            stores.length !== 2 ||
            stores.some((entry) => entry.line !== 1 || entry.end?.line !== 1)
        )
            issues.push(
                `expected both authored store usages, got ${JSON.stringify(result.entries)}`
            );
        return issues;
    });

    console.log('\nfailure modes\n');

    /**
     * A hook that makes svelte-check's own `typescript` (the one its default mode would load) the
     * given package (`null`: not installed), and fails if the default mode loads it. The default
     * mode resolves `typescript` from svelte-check, not from the workspace.
     *
     * @param {string | null} typescriptDir
     */
    const typescriptHook = (typescriptDir) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ts7-hook-'));
        temporaryDirectories.push(directory);
        const hook = path.join(directory, 'hook.cjs');
        const packageJson = typescriptDir
            ? `return ${JSON.stringify(path.join(typescriptDir, 'package.json'))};`
            : `throw Object.assign(new Error("Cannot find module 'typescript/package.json'"), { code: 'MODULE_NOT_FOUND' });`;
        fs.writeFileSync(
            hook,
            `const Module = require('module');
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'typescript/package.json') ${packageJson}
    if (request === 'typescript') throw new Error('TypeScript was loaded');
    return resolveFilename.call(this, request, ...rest);
};
`
        );
        return ['--require', hook];
    };
    console.log('\nversion-based routing\n');

    test('TypeScript 7.1 as typescript: native CLI with --tsgo', () => {
        const workspace = createWorkspace({ tsconfig: simpleTsconfig, files: appWithError });
        const result = runSvelteCheck(workspace, {
            args: ['--tsgo'],
            nodeArgs: typescriptHook(packages.typescript71)
        });
        const issues = expectEntries(result, ['App.svelte 2322 ERROR']);
        if (!/with TypeScript 7\.1\.\S+ \(typescript\)/.test(result.stderr)) {
            issues.push(`expected the TypeScript 7 note on stderr, got:\n${result.stderr}`);
        }
        if (
            fs.existsSync(path.join(workspace, 'node_modules', '.svelte-check', 'svelte')) ||
            fs.existsSync(path.join(workspace, '.svelte-check', 'svelte'))
        ) {
            issues.push('the native route wrote legacy generated Svelte sources');
        }
        return issues;
    });
    test('TypeScript 6 plus a 7.1 alias: default stays TS6, --tsgo uses native checking without loading TS6', () => {
        const workspace = createWorkspace({
            tsconfig: simpleTsconfig,
            typescript: packages.typescript6,
            links: { '@typescript/native': packages.typescript71 },
            files: appWithError
        });
        const defaultMode = runSvelteCheck(workspace);
        const issues = expectEntries(defaultMode, ['App.svelte 2322 ERROR']);
        if (/experimental TypeScript 7 support/.test(defaultMode.stderr)) {
            issues.push(`switched to native checking without --tsgo:\n${defaultMode.stderr}`);
        }
        const { result, loaded } = runRecordingTypeScriptLoads(workspace, ['--tsgo']);
        issues.push(...expectEntries(result, ['App.svelte 2322 ERROR']));
        if (!/with TypeScript 7\.1\.\S+ \(@typescript\/native\)/.test(result.stderr)) {
            issues.push(`expected the 7.1 alias native route, got:\n${result.stderr}`);
        }
        if (!loaded || loaded.length) issues.push(`TypeScript 6 loads: ${JSON.stringify(loaded)}`);
        if (result.status !== 1) issues.push(`expected exit 1, got ${result.status}`);
        if (
            fs.existsSync(path.join(workspace, 'node_modules', '.svelte-check', 'svelte')) ||
            fs.existsSync(path.join(workspace, '.svelte-check', 'svelte'))
        ) {
            issues.push('the native route wrote legacy generated Svelte sources');
        }
        return issues;
    });
    test('a 7.1 alias without TypeScript 5/6: --tsgo works without loading the legacy checker', () => {
        const workspace = createWorkspace({
            tsconfig: simpleTsconfig,
            typescript: null,
            links: { '@typescript/native': packages.typescript71 },
            files: appWithError
        });
        const result = runSvelteCheck(workspace, {
            args: ['--tsgo'],
            nodeArgs: typescriptHook(null)
        });
        const issues = expectEntries(result, ['App.svelte 2322 ERROR']);
        if (!/with TypeScript 7\.1\.\S+ \(@typescript\/native\)/.test(result.stderr)) {
            issues.push(`expected the 7.1 alias native route, got:\n${result.stderr}`);
        }
        if (
            fs.existsSync(path.join(workspace, 'node_modules', '.svelte-check', 'svelte')) ||
            fs.existsSync(path.join(workspace, '.svelte-check', 'svelte'))
        ) {
            issues.push('the native route wrote legacy generated Svelte sources');
        }
        return issues;
    });
    const legacyAlias = createLegacyTypeScriptAlias();
    test('TypeScript 6 plus a 7.0 alias: --tsgo keeps the generated-source legacy route in .svelte-check', () => {
        const workspace = createWorkspace({
            tsconfig: simpleTsconfig,
            contentMappers: false,
            typescript: packages.typescript6,
            links: { '@typescript/native': legacyAlias },
            files: appWithError
        });
        const result = runSvelteCheck(workspace, { args: ['--tsgo'] });
        const issues = expectEntries(result, ['App.svelte 2322 ERROR']);
        const generated = path.join(workspace, '.svelte-check', 'svelte');
        if (!fs.existsSync(generated) || !fs.readdirSync(generated, { recursive: true }).length) {
            issues.push('the legacy route did not write .svelte-check/svelte generated sources');
        }
        if (fs.existsSync(path.join(workspace, 'node_modules', '.svelte-check'))) {
            issues.push('legacy --tsgo wrote cache inside node_modules/.svelte-check');
        }
        if (/experimental TypeScript 7 support/.test(result.stderr)) {
            issues.push(
                `the 7.0 alias incorrectly selected native content mapping:\n${result.stderr}`
            );
        }
        if (result.status !== 1) issues.push(`expected exit 1, got ${result.status}`);
        return issues;
    });
    test('a 7.0 alias with --tsgo still requires TypeScript 5/6 as typescript', () =>
        expectFailure(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: simpleTsconfig,
                    contentMappers: false,
                    typescript: null,
                    links: { '@typescript/native': legacyAlias },
                    files: appWithError
                }),
                { args: ['--tsgo'], nodeArgs: typescriptHook(null) }
            ),
            [/svelte-check requires TypeScript, but it could not find the `typescript` package/]
        ));
    test('--tsgo cannot be combined with the separate legacy --tsgo-experimental-api flag', () => {
        const result = runSvelteCheck(
            createWorkspace({
                tsconfig: simpleTsconfig,
                typescript: packages.typescript6,
                links: { '@typescript/native': packages.typescript71 },
                files: appWithError
            }),
            { args: ['--tsgo', '--tsgo-experimental-api'] }
        );
        return result.status !== 0 && /cannot be used with/.test(result.stderr)
            ? []
            : [`expected a conflict, got ${result.status}:\n${result.stdout}\n${result.stderr}`];
    });
    test('TypeScript 7.1 as `typescript` without a tsconfig is an error', () => {
        const workspace = createWorkspace({ tsconfig: {}, files: appWithError });
        fs.rmSync(path.join(workspace, 'tsconfig.json'));
        const result = spawnSync(
            process.execPath,
            [...typescriptHook(packages.typescript71), CLI, '--workspace', workspace],
            { cwd: __dirname, encoding: 'utf-8', timeout: 120_000 }
        );
        return result.status !== 0 &&
            /TypeScript 7 content-mapper backend, which requires a tsconfig\/jsconfig file/.test(
                result.stderr
            )
            ? []
            : [`expected an error, got exit ${result.status}:\n${result.stdout}\n${result.stderr}`];
    });
    test('TypeScript 7.0 as `typescript` cannot run the default checker', () =>
        expectFailure(
            runSvelteCheck(createWorkspace({ fixture: testError }), {
                nodeArgs: typescriptHook(createFakeTypeScript('7.0.2'))
            }),
            [
                /found TypeScript 7\.0\.2 as `typescript` .*, which it doesn't support: its default mode needs TypeScript 5 or 6/,
                /its experimental TypeScript 7 support needs TypeScript 7\.1 or higher/,
                /Install a TypeScript 7\.1 or higher\n/,
                /npm install --save-dev typescript@\^6/
            ]
        ));

    test('tsconfig without a content mapper for .svelte', () =>
        expectFailure(
            runSvelteCheck(createWorkspace({ fixture: testError, contentMappers: false })),
            [
                /No Svelte file is part of the TypeScript program of .*tsconfig\.json, and it doesn't have a "contentMappers" entry/,
                /"contentMappers": \[\{ "package": "@sveltejs\/ts-content-mapper"/
            ]
        ));
    test('content mapper package not installed', () =>
        expectFailure(
            runSvelteCheck(
                createWorkspace({ fixture: testError, links: { [CONTENT_MAPPER]: null } })
            ),
            [
                /error TS18075: The content mapper package '@sveltejs\/ts-content-mapper' could not be resolved/,
                /npm install --save-dev @sveltejs\/ts-content-mapper/
            ]
        ));
    test('content mapper process cannot be started', () =>
        expectFailure(
            runSvelteCheck(
                createWorkspace({
                    fixture: testError,
                    tsconfig: {
                        ...readJsonc(path.join(testError, 'tsconfig.json')),
                        contentMappers: [
                            { package: 'fake-content-mapper', extensions: ['.svelte'] }
                        ]
                    },
                    contentMappers: false,
                    links: {
                        'fake-content-mapper': fakeContentMapper([
                            'svelte-check-ts7-missing-command'
                        ])
                    }
                })
            ),
            [
                /error TS18099: The content mapper 'fake-content-mapper' could not be initialized/,
                /svelte-check-ts7-missing-command/
            ]
        ));

    for (const sources of [undefined, 'js', 'svelte', 'css']) {
        test(`content mapper runtime failure is fatal with diagnostic sources ${sources ?? 'default'}`, () =>
            expectFailure(
                runSvelteCheck(
                    createWorkspace({
                        tsconfig: simpleTsconfig,
                        typescript: packages.typescript6,
                        links: { '@typescript/native': packages.typescript71 },
                        files: {
                            'App.svelte':
                                '<script lang="ts">let n: number = "oops";</script><p>{n}</p>',
                            'test.ts': 'export const n: number = "oops";'
                        }
                    }),
                    {
                        args: ['--tsgo', ...(sources ? ['--diagnostic-sources', sources] : [])],
                        // Fail inside the real mapper's transform handler, as Bun's unsupported
                        // sync API does, without requiring Bun in CI.
                        env: {
                            ...process.env,
                            SVELTE_CONTENT_MAPPER_TYPESCRIPT: packages.typescript6
                        }
                    }
                ),
                [/TypeScript could not use the Svelte content mapper/, /error TS18069:/]
            ));
    }

    test('content mapper disabled after failed transforms', () => {
        /** @type {Record<string, string>} */
        const files = {};
        for (let i = 0; i < 6; i++) {
            files[`Component${i}.svelte`] =
                `<script lang="ts">let n: number = ${i};</script>\n<p>{n}</p>\n`;
        }
        return expectFailure(
            runSvelteCheck(
                createWorkspace({
                    tsconfig: {
                        ...simpleTsconfig,
                        contentMappers: [
                            { package: 'fake-content-mapper', extensions: ['.svelte'] }
                        ]
                    },
                    contentMappers: false,
                    links: { 'fake-content-mapper': fakeContentMapper(['node', 'server.js']) },
                    files
                })
            ),
            [
                /error TS18070: The content mapper 'fake-content-mapper' failed 5 times and will not be used/,
                /error TS18069: The content mapper .fake-content-mapper. failed to transform this file/,
                /please report it/i
            ]
        );
    });
    for (const conflicting of ['--tsgo-experimental-api', '--no-tsconfig']) {
        test(`${conflicting} conflicts with automatic TypeScript 7.1 mode`, () => {
            const result = runSvelteCheck(createWorkspace({ fixture: testError }), {
                args: [conflicting]
            });
            return result.status !== 0 && /cannot be used with/.test(result.stderr)
                ? []
                : [
                      `expected an error, got exit ${result.status}:\n${result.stdout}\n${result.stderr}`
                  ];
        });
    }

    console.log('\ntsrs\n');

    const tsrs = createFakeTsrs();
    const tsrsNote =
        /svelte-check: experimental TypeScript 7 support, with TypeScript 7\.1\.0-beta\.tsrs7 \(tsrs\)/;
    test('tsrs without TypeScript 5 or 6: automatic TypeScript 7 support', () => {
        const mapper = recordingContentMapper();
        const result = runSvelteCheck(
            createWorkspace({
                tsconfig: {
                    ...simpleTsconfig,
                    contentMappers: [
                        { package: 'recording-content-mapper', extensions: ['.svelte'] }
                    ]
                },
                contentMappers: false,
                typescript: null,
                links: { tsrs, 'recording-content-mapper': mapper.dir },
                files: appWithError
            }),
            { env: envWithoutOverride, nodeArgs: typescriptHook(null) }
        );
        const issues = expectEntries(result, ['App.svelte 2322 ERROR']);
        if (!tsrsNote.test(result.stderr)) {
            issues.push(
                `expected the TypeScript 7 note for tsrs on stderr, got:\n${result.stderr}`
            );
        }
        // the content mapper parses with tsrs (found under its own name, loaded as `tsrs/sync`)
        const recorded = mapper.recorded();
        if (!recorded?.typescript || fs.realpathSync(recorded.typescript) !== tsrs) {
            issues.push(`SVELTE_CONTENT_MAPPER_TYPESCRIPT is ${recorded?.typescript}`);
        }
        return issues;
    });
    test('tsrs next to TypeScript 6: the default mode, and native TypeScript 7 support with --tsgo', () => {
        const workspace = createWorkspace({
            tsconfig: simpleTsconfig,
            typescript: packages.typescript6,
            links: { tsrs },
            files: appWithError
        });
        const issues = [];
        const defaultMode = runSvelteCheck(workspace);
        issues.push(...expectEntries(defaultMode, ['App.svelte 2322 ERROR']));
        if (/experimental TypeScript 7 support/.test(defaultMode.stderr)) {
            issues.push(
                `switched to the TypeScript 7 support without the flag:\n${defaultMode.stderr}`
            );
        }
        const withFlag = runSvelteCheck(workspace, { args: ['--tsgo'] });
        issues.push(...expectEntries(withFlag, ['App.svelte 2322 ERROR']));
        if (!tsrsNote.test(withFlag.stderr)) {
            issues.push(
                `expected the TypeScript 7 note for tsrs on stderr, got:\n${withFlag.stderr}`
            );
        }
        return issues;
    });
    test('TypeScript 7.1 as `typescript` is used before tsrs', () => {
        const result = runSvelteCheck(
            createWorkspace({ tsconfig: simpleTsconfig, links: { tsrs }, files: appWithError }),
            { nodeArgs: typescriptHook(packages.typescript71) }
        );
        const issues = expectEntries(result, ['App.svelte 2322 ERROR']);
        if (!/with TypeScript 7\.1\.\S+ \(typescript\)/.test(result.stderr)) {
            issues.push(`expected TypeScript 7.1 as \`typescript\`, got:\n${result.stderr}`);
        }
        return issues;
    });
    test('tsrs that ports TypeScript 7.0 does not switch', () =>
        expectFailure(
            runSvelteCheck(
                createWorkspace({
                    fixture: testError,
                    typescript: null,
                    links: { tsrs: createFakeTsrs('7.0.0-tsrs1') }
                }),
                { nodeArgs: typescriptHook(null) }
            ),
            [/svelte-check requires TypeScript, but it could not find the `typescript` package/]
        ));

    console.log('\nwatch mode\n');

    await testWatchMode();
    await testWatchModeReferences();
    await testAsync(
        '--watch --incremental ignores diagnostic cache writes',
        testWatchModeIncrementalCache
    );
}

main()
    .catch((error) => {
        console.log(error);
        failed++;
    })
    .finally(() => {
        for (const dir of temporaryDirectories) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        if (failed || passed) {
            console.log(`\n${passed} passed, ${failed} failed`);
        }
        if (failed) {
            process.exitCode = 1;
        }
    });
