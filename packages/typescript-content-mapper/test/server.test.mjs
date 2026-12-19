// The mapper process (`dist/server.js`), spoken to like TS does: JSON-RPC over stdio
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, it, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMessageConnection } from 'vscode-jsonrpc';
import { StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';
import { createProject, writeFile } from './utils.mjs';

const server = fileURLToPath(new URL('../dist/server.js', import.meta.url));
// The repo's TypeScript 7 and Svelte 5 (dev dependencies of svelte2tsx)
const fromSvelte2tsx = createRequire(
    createRequire(import.meta.url).resolve('svelte2tsx/package.json')
);
const typescript7 = fs.realpathSync(
    path.dirname(fromSvelte2tsx.resolve('@typescript/native/package.json'))
);
const svelte = fs.realpathSync(path.dirname(fromSvelte2tsx.resolve('svelte/package.json')));

/** A project whose only TypeScript is TypeScript 7 (as `typescript`), with Svelte 5 */
function createTs7Project(files) {
    const dir = createProject({}, { 'package.json': JSON.stringify({ type: 'module' }), ...files });
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.symlinkSync(typescript7, path.join(dir, 'node_modules', 'typescript'));
    fs.symlinkSync(svelte, path.join(dir, 'node_modules', 'svelte'));
    return dir;
}

// TypeScript 6, as svelte2tsx's dev dependency
const typescript6 = fs.realpathSync(
    path.dirname(fromSvelte2tsx.resolve('typescript/package.json'))
);

/**
 * A module hook for the mapper process: logs every file it loads from a package named
 * `typescript`, with the version of that package, to `$TS_LOAD_LOG` (one JSON line per file)
 */
const loadHook = path.join(createProject({}), 'ts-load-hook.mjs');
writeFile(
    loadHook,
    `import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
const versions = new Map();
function typescriptVersion(file) {
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
        if (versions.has(dir)) return versions.get(dir);
        const pj = path.join(dir, 'package.json');
        if (fs.existsSync(pj)) {
            const { name, version } = JSON.parse(fs.readFileSync(pj, 'utf8'));
            if (name) {
                versions.set(dir, name === 'typescript' ? version : null);
                return versions.get(dir);
            }
        }
    }
    return null;
}
registerHooks({
    load(url, context, nextLoad) {
        if (url.startsWith('file:')) {
            const version = typescriptVersion(fileURLToPath(url));
            if (version) fs.appendFileSync(process.env.TS_LOAD_LOG, JSON.stringify({ version, url }) + '\\n');
        }
        return nextLoad(url, context);
    }
});
`
);

function startMapper(env = {}) {
    const loadLog = path.join(createProject({}), 'ts-load.log');
    fs.writeFileSync(loadLog, '');
    const childEnv = { ...process.env, TS_LOAD_LOG: loadLog };
    delete childEnv.SVELTE_CONTENT_MAPPER_TYPESCRIPT;
    delete childEnv.SVELTE_TS_CONTENT_MAPPER_EMIT_ON_TEMPLATE_ERROR;
    Object.assign(childEnv, env);
    const child = spawn(process.execPath, ['--import', loadHook, server], {
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (data) => (stderr += data));
    const stdoutChunks = [];
    child.stdout.on('data', (data) => stdoutChunks.push(data));
    const connection = createMessageConnection(
        new StreamMessageReader(child.stdout),
        new StreamMessageWriter(child.stdin)
    );
    connection.listen();
    return {
        child,
        request: (method, params) => connection.sendRequest(method, params),
        get stderr() {
            return stderr;
        },
        /** Everything the process wrote to stdout (the protocol channel) */
        get rawStdout() {
            return Buffer.concat(stdoutChunks);
        },
        /** The versions of the TypeScript packages the process loaded files from */
        loadedTypeScripts() {
            const lines = fs.readFileSync(loadLog, 'utf-8').trim().split('\n').filter(Boolean);
            return [...new Set(lines.map((line) => JSON.parse(line).version))].sort();
        },
        dispose() {
            connection.dispose();
            child.kill();
        }
    };
}

/** Starts a mapper, opens `dir/tsconfig.json`, transforms `content` as `dir/A.svelte` */
async function transformIn(dir, content, env = {}) {
    const mapper = startMapper(env);
    try {
        await mapper.request('initialize', { protocolVersion: 1, positionEncodings: ['utf-16'] });
        await mapper.request('openProject', {
            configFileName: path.join(dir, 'tsconfig.json'),
            projectHandle: 'p',
            compilerOptions: {}
        });
        const request = { projectHandle: 'p', fileName: path.join(dir, 'A.svelte'), content };
        const results = [
            await mapper.request('transform', request),
            await mapper.request('transform', request)
        ];
        return {
            results,
            stderr: mapper.stderr,
            loadedTypeScripts: mapper.loadedTypeScripts()
        };
    } finally {
        mapper.dispose();
    }
}

/** A project with `typescript` linked to `typescriptDir` (if given) and Svelte 5 */
function createProjectWith(typescriptDir, packages = {}) {
    const dir = createProject(packages, {
        'package.json': JSON.stringify({ type: 'module' }),
        'tsconfig.json': '{}'
    });
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    if (typescriptDir) {
        fs.symlinkSync(typescriptDir, path.join(dir, 'node_modules', 'typescript'));
    }
    fs.symlinkSync(svelte, path.join(dir, 'node_modules', 'svelte'));
    return dir;
}

describe('mapper process', () => {
    let mapper;
    let project;
    let tsconfig;

    before(async () => {
        project = createTs7Project({ 'tsconfig.json': '{}' });
        tsconfig = path.join(project, 'tsconfig.json');
        mapper = startMapper();
        await mapper.request('initialize', { protocolVersion: 1, positionEncodings: ['utf-16'] });
    });
    after(() => mapper.dispose());

    async function open(handle, configFileName = tsconfig, options) {
        return mapper.request('openProject', {
            configFileName,
            projectHandle: handle,
            compilerOptions: {},
            options
        });
    }
    function transform(handle, fileName, content) {
        return mapper.request('transform', { projectHandle: handle, fileName, content });
    }

    it('declares its Svelte config: configIdentity and watchedFiles (dynamicConfig)', async () => {
        const result = await open('p1');
        assert.equal(typeof result.configIdentity, 'string');
        assert.ok(result.configIdentity.length > 0);
        assert.ok(result.watchedFiles.includes(path.join(project, 'svelte.config.js')));
        assert.ok(result.watchedFiles.includes(path.join(project, 'vite.config.ts')));
    });

    it('gives the inferred project an identity, without watched files', async () => {
        const result = await open('inferred', '');
        assert.ok(result.configIdentity);
        assert.equal(result.watchedFiles, undefined);
    });

    it('reports a changed Svelte config as a new configIdentity', async () => {
        const before = (await open('p2')).configIdentity;
        writeFile(
            path.join(project, 'svelte.config.js'),
            "export default { compilerOptions: { namespace: 'foreign' } };"
        );
        try {
            const changed = (await open('p3')).configIdentity;
            assert.notEqual(changed, before);
        } finally {
            fs.rmSync(path.join(project, 'svelte.config.js'));
        }
        assert.equal((await open('p4')).configIdentity, before);
    });

    it('produces the same output for the same input (shim references keep their order)', async () => {
        await open('p6');
        const file = path.join(project, 'Same.svelte');
        const content = '<script lang="ts">let { a }: { a: string } = $props();</script>{a}';
        const first = await transform('p6', file, content);
        const second = await transform('p6', file, content);
        const third = await transform('p6', file, content);
        assert.ok(first.text.includes('///<reference path='));
        assert.equal(second.text, first.text);
        assert.equal(third.text, first.text);
    });

    it('uses declaration mode only for projects that request it', async () => {
        await open('declarations', tsconfig, { mode: 'dts' });
        await open('checking');
        await open('explicit-checking', tsconfig, { mode: 'ts' });

        for (const [name, content, extension] of [
            ['Typed', '<script lang="ts">export let name: string;</script>{name}', '.ts'],
            ['JavaScript', '<script>export let name = "world";</script>{name}', '.js'],
            ['NoScript', '<p>Hello</p>', '.js']
        ]) {
            const file = path.join(project, `${name}.svelte`);
            const declaration = await transform('declarations', file, content);
            const checking = await transform('checking', file, content);
            const explicitChecking = await transform('explicit-checking', file, content);

            assert.deepEqual(declaration.diagnostics, []);
            assert.equal(declaration.extension, extension);
            assert.match(declaration.text, /interface \$\$__sveltets_2_IsomorphicComponent/);
            assert.doesNotMatch(checking.text, /interface \$\$__sveltets_2_IsomorphicComponent/);
            assert.ok(checking.mappings.length > 0);
            assert.equal(explicitChecking.text, checking.text);
            assert.equal((await transform('declarations', file, content)).text, declaration.text);
        }
    });

    it('reports a template error in declaration mode, while editors recover what they can', async () => {
        await open('broken-declarations', tsconfig, { mode: 'dts' });
        await open('broken-checking');
        const file = path.join(project, 'Broken.svelte');
        const content = '<script lang="ts">export let open = false;</script>{#if open}<div>{/if}';

        const declaration = await transform('broken-declarations', file, content);
        assert.deepEqual(
            declaration.diagnostics.map((d) => d.messageText.split('\n')[0]),
            ['Unexpected block closing tag']
        );
        assert.deepEqual((await transform('broken-checking', file, content)).diagnostics, []);
    });

    it('reports template errors in every mode when svelte-check disables recovery', async () => {
        const mapper = startMapper({ SVELTE_TS_CONTENT_MAPPER_EMIT_ON_TEMPLATE_ERROR: 'false' });
        const script = 'export let open = false;';
        const content = `<script lang="ts">${script}</script>{#if open}<div>{/if}`;
        try {
            await mapper.request('initialize', {
                protocolVersion: 1,
                positionEncodings: ['utf-16']
            });
            for (const mode of [undefined, 'ts', 'dts']) {
                await mapper.request('openProject', {
                    configFileName: tsconfig,
                    projectHandle: 'svelte-check',
                    compilerOptions: {},
                    options: mode ? { mode } : undefined
                });
                const result = await mapper.request('transform', {
                    projectHandle: 'svelte-check',
                    fileName: path.join(project, 'Broken.svelte'),
                    content
                });
                assert.deepEqual(
                    result.diagnostics.map((d) => d.messageText.split('\n')[0]),
                    ['Unexpected block closing tag']
                );
                assert.equal(result.text, script);
                assert.equal(result.extension, '.ts');
                assert.ok(result.diagnosticDirectives.directives.length > 0);
            }
        } finally {
            mapper.dispose();
        }
    });

    it('updates declaration mode when a project is reopened', async () => {
        const file = path.join(project, 'Reopened.svelte');
        const content = '<script lang="ts">export let name: string;</script>{name}';
        await open('reopened-mode');
        const checking = await transform('reopened-mode', file, content);
        await open('reopened-mode', tsconfig, { mode: 'dts' });
        const declaration = await transform('reopened-mode', file, content);
        assert.match(declaration.text, /interface \$\$__sveltets_2_IsomorphicComponent/);
        assert.notEqual(declaration.text, checking.text);
        await open('reopened-mode');
        assert.equal((await transform('reopened-mode', file, content)).text, checking.text);
    });
});

describe('mapper process: --config directory scope', () => {
    it('scopes configured projects and inferred or unopened per-file defaults independently', async () => {
        const project = createTs7Project({
            'tsconfig.json': '{}',
            'scope/tsconfig.json': '{}',
            'scope/tsconfig.other.json': '{}',
            'scope/svelte.config.js': 'export default { compilerOptions: { accessors: false } };',
            'scope/custom.config.js': 'export default { compilerOptions: { accessors: true } };',
            'scope/nested/tsconfig.json': '{}',
            'scope/nested/svelte.config.js':
                'export default { compilerOptions: { accessors: false } };',
            'outside/own/tsconfig.json': '{}',
            'outside/own/svelte.config.js':
                'export default { compilerOptions: { accessors: false } };',
            'outside/ancestor/app/tsconfig.json': '{}',
            'outside/ancestor/svelte.config.js':
                'export default { compilerOptions: { accessors: false } };',
            'outside/defaults/tsconfig.json': '{}',
            'scope-sibling/tsconfig.json': '{}'
        });
        const explicit = path.join(project, 'scope/custom.config.js');
        const mapper = startMapper({ SVELTE_TS_CONTENT_MAPPER_CONFIG: explicit });
        const projects = [
            ['outside-entry', 'tsconfig.json', false],
            ['scoped', 'scope/tsconfig.json', true],
            ['same-directory', 'scope/tsconfig.other.json', true],
            ['nested', 'scope/nested/tsconfig.json', true],
            ['outside-own', 'outside/own/tsconfig.json', false],
            ['outside-ancestor', 'outside/ancestor/app/tsconfig.json', false],
            ['outside-defaults', 'outside/defaults/tsconfig.json', false],
            ['prefix-sibling', 'scope-sibling/tsconfig.json', false]
        ];
        async function assertAccessors(projectHandle, relativeFile, accessors) {
            const result = await mapper.request('transform', {
                projectHandle,
                fileName: path.join(project, relativeFile),
                content: '<script>export let value = 1;</script>'
            });
            const label = `${projectHandle}: ${relativeFile}`;
            assert.deepEqual(result.diagnostics, [], label);
            assert.match(result.text, accessors ? /exports: \/\*\* @type/ : /exports: \{\}/, label);
        }
        try {
            await mapper.request('initialize', {
                protocolVersion: 1,
                positionEncodings: ['utf-16']
            });
            let scopedIdentity;
            for (const [projectHandle, relativeConfig, accessors] of projects) {
                const configFileName = path.join(project, relativeConfig);
                const opened = await mapper.request('openProject', {
                    projectHandle,
                    configFileName,
                    compilerOptions: {}
                });
                if (accessors) {
                    assert.deepEqual(opened.watchedFiles, [explicit], projectHandle);
                    scopedIdentity ??= opened.configIdentity;
                    assert.equal(opened.configIdentity, scopedIdentity, projectHandle);
                } else {
                    assert.ok(
                        opened.watchedFiles.includes(
                            path.join(path.dirname(configFileName), 'svelte.config.js')
                        ),
                        projectHandle
                    );
                    assert.ok(!opened.watchedFiles.includes(explicit), projectHandle);
                }
                await assertAccessors(
                    projectHandle,
                    path.join(path.dirname(relativeConfig), 'A.svelte'),
                    accessors
                );
            }

            // Configured projects use their tsconfig's scope, not the transformed file's directory.
            await assertAccessors('scoped', 'outside/defaults/A.svelte', true);
            await assertAccessors('outside-entry', 'scope/A.svelte', false);

            const inferred = await mapper.request('openProject', {
                projectHandle: 'inferred',
                configFileName: '',
                compilerOptions: {}
            });
            assert.equal(inferred.watchedFiles, undefined);
            for (const projectHandle of ['inferred', 'unopened']) {
                // Reuse the handle across directories: the first file's config must not leak.
                for (const [relativeFile, accessors] of [
                    ['scope/A.svelte', true],
                    ['outside/own/A.svelte', false],
                    ['scope/nested/A.svelte', true],
                    ['outside/ancestor/app/A.svelte', false],
                    ['outside/defaults/A.svelte', false],
                    ['scope-sibling/A.svelte', false],
                    ['scope/A.svelte', true]
                ]) {
                    await assertAccessors(projectHandle, relativeFile, accessors);
                }
            }

            writeFile(explicit, 'export default { compilerOptions: { accessors: false } };');
            const reopened = await mapper.request('openProject', {
                projectHandle: 'scoped',
                configFileName: path.join(project, 'scope/tsconfig.json'),
                compilerOptions: {}
            });
            assert.notEqual(reopened.configIdentity, scopedIdentity);
            assert.deepEqual(reopened.watchedFiles, [explicit]);
            await assertAccessors('scoped', 'scope/A.svelte', false);
        } finally {
            mapper.dispose();
        }
    });
});

describe('results in the svelte-check manifest (SVELTE_TS_CONTENT_MAPPER_MANIFEST)', () => {
    const content = '<script lang="ts">let { a }: { a: string } = $props();</script>{a}';

    /** A manifest as svelte-check creates it, with a section of svelte-check's */
    function createManifest() {
        const manifest = path.join(createProject({}), 'cache', 'manifest.json');
        writeFile(
            manifest,
            JSON.stringify({ version: 3, entries: {}, diagnosticContexts: { key: {} } })
        );
        return manifest;
    }

    const readManifest = (manifest) => JSON.parse(fs.readFileSync(manifest, 'utf-8'));

    /** The stored results */
    function resultFiles(manifest) {
        const dir = path.join(path.dirname(manifest), 'content-mapper');
        return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    }

    /** A mapper process: opens the project with each request's options and transforms */
    function start(project, env = {}) {
        const mapper = startMapper(env);
        const initialized = mapper.request('initialize', {
            protocolVersion: 1,
            positionEncodings: ['utf-16']
        });
        return {
            mapper,
            async transform({ options, compilerOptions = {}, name = 'A.svelte', text = content }) {
                await initialized;
                await mapper.request('openProject', {
                    configFileName: path.join(project, 'tsconfig.json'),
                    projectHandle: 'p',
                    compilerOptions,
                    options
                });
                // TypeScript only transforms files it read
                writeFile(path.join(project, name), text);
                return mapper.request('transform', {
                    projectHandle: 'p',
                    fileName: path.join(project, name),
                    content: text
                });
            },
            /** Like TypeScript once it has its results: no exit handler runs */
            kill() {
                mapper.child.kill('SIGKILL');
                mapper.dispose();
            }
        };
    }

    /** One mapper process for the requests, killed after the last result */
    async function run(project, requests, env = {}) {
        const process = start(project, env);
        try {
            const results = [];
            for (const request of requests) {
                results.push(await process.transform(request));
            }
            return { results, loadedTypeScripts: process.mapper.loadedTypeScripts() };
        } finally {
            process.kill();
        }
    }

    it(
        'gives a later process the same results, without parsing, for the same input only',
        { timeout: 60_000 },
        async () => {
            const project = createTs7Project({ 'tsconfig.json': '{}' });
            const manifest = createManifest();
            const env = { SVELTE_TS_CONTENT_MAPPER_MANIFEST: manifest };
            const variants = [
                {},
                { text: content.replace('{a}', '<b>{a}</b>') },
                { name: 'B.svelte' },
                { options: { mode: 'dts' } },
                { compilerOptions: { isolatedDeclarations: true }, options: { mode: 'dts' } }
            ];
            const uncached = await run(project, variants);
            assert.deepEqual(resultFiles(manifest), []);

            const first = await run(project, [variants[0]], env);
            assert.deepEqual(first.results, uncached.results.slice(0, 1));
            assert.ok(first.loadedTypeScripts.length > 0);
            const written = readManifest(manifest);
            // svelte-check's sections are kept
            assert.deepEqual(written.version, 3);
            assert.deepEqual(written.diagnosticContexts, { key: {} });
            const files = written.contentMapper[path.join(project, 'tsconfig.json')];
            assert.deepEqual(Object.keys(files), [path.join(project, 'A.svelte')]);
            assert.deepEqual(resultFiles(manifest), [
                path.basename(Object.values(files)[0].outPath)
            ]);

            // A hit doesn't load TypeScript (no `tsc --api` process)
            const hit = await run(project, [variants[0]], env);
            assert.deepEqual(hit.results, first.results);
            assert.deepEqual(hit.loadedTypeScripts, []);

            // Another content, file name, mode or compiler option is a miss, with the uncached
            // result, and then a hit
            for (let i = 1; i < variants.length; i++) {
                const variant = variants[i];
                const miss = await run(project, [variant], env);
                assert.deepEqual(miss.results, [uncached.results[i]]);
                assert.ok(miss.loadedTypeScripts.length > 0);
                const again = await run(project, [variant], env);
                assert.deepEqual(again.results, [uncached.results[i]]);
                assert.deepEqual(again.loadedTypeScripts, []);
            }
            // A new result replaces the one of its file
            assert.equal(resultFiles(manifest).length, 2);

            // An unreadable result is a miss
            for (const name of resultFiles(manifest)) {
                fs.writeFileSync(path.join(path.dirname(manifest), 'content-mapper', name), 'x');
            }
            const corrupted = await run(project, [variants[2]], env);
            assert.deepEqual(corrupted.results, [uncached.results[2]]);
            assert.ok(corrupted.loadedTypeScripts.length > 0);
        }
    );

    it('keeps what others write to the manifest meanwhile', { timeout: 60_000 }, async () => {
        const project = createTs7Project({ 'tsconfig.json': '{}' });
        const manifest = createManifest();
        const process = start(project, { SVELTE_TS_CONTENT_MAPPER_MANIFEST: manifest });
        try {
            await process.transform({});
            // svelte-check, or the mapper of another project in watch mode
            const other = readManifest(manifest);
            other.diagnosticContexts.later = {};
            other.contentMapper.other = {};
            fs.writeFileSync(manifest, JSON.stringify(other));
            await process.transform({ name: 'B.svelte' });
        } finally {
            process.kill();
        }
        const written = readManifest(manifest);
        assert.deepEqual(written.diagnosticContexts, { key: {}, later: {} });
        assert.deepEqual(Object.keys(written.contentMapper).sort(), [
            path.join(project, 'tsconfig.json'),
            'other'
        ]);
        assert.deepEqual(
            Object.keys(written.contentMapper[path.join(project, 'tsconfig.json')]).sort(),
            [path.join(project, 'A.svelte'), path.join(project, 'B.svelte')]
        );
    });

    it('removes the results of deleted files', { timeout: 60_000 }, async () => {
        const project = createTs7Project({ 'tsconfig.json': '{}' });
        const manifest = createManifest();
        const env = { SVELTE_TS_CONTENT_MAPPER_MANIFEST: manifest };
        await run(project, [{}, { name: 'B.svelte' }], env);
        assert.equal(resultFiles(manifest).length, 2);
        fs.rmSync(path.join(project, 'B.svelte'));
        await run(project, [{ text: content.replace('{a}', '<b>{a}</b>') }], env);
        const files = readManifest(manifest).contentMapper[path.join(project, 'tsconfig.json')];
        assert.deepEqual(Object.keys(files), [path.join(project, 'A.svelte')]);
        assert.deepEqual(resultFiles(manifest), [path.basename(Object.values(files)[0].outPath)]);
    });

    it(
        'stores nothing without a manifest, or outside its own results',
        { timeout: 60_000 },
        async () => {
            const project = createTs7Project({ 'tsconfig.json': '{}' });
            const missing = path.join(createProject({}), 'cache', 'manifest.json');
            await run(project, [{}], { SVELTE_TS_CONTENT_MAPPER_MANIFEST: missing });
            assert.equal(fs.existsSync(path.dirname(missing)), false);

            // An entry that points elsewhere is neither read nor removed
            const manifest = createManifest();
            const victim = path.join(path.dirname(manifest), 'victim.json');
            writeFile(victim, '{}');
            const written = readManifest(manifest);
            written.contentMapper = {
                [path.join(project, 'tsconfig.json')]: {
                    [path.join(project, 'A.svelte')]: { fingerprint: 'f', outPath: 'victim.json' }
                }
            };
            fs.writeFileSync(manifest, JSON.stringify(written));
            const { loadedTypeScripts } = await run(project, [{}], {
                SVELTE_TS_CONTENT_MAPPER_MANIFEST: manifest
            });
            assert.ok(loadedTypeScripts.length > 0);
            assert.ok(fs.existsSync(victim));
        }
    );

    it('misses when the Svelte config changes the options', { timeout: 60_000 }, async () => {
        const project = createTs7Project({ 'tsconfig.json': '{}' });
        const env = { SVELTE_TS_CONTENT_MAPPER_MANIFEST: createManifest() };
        // accessors only change the output of legacy components
        const legacy = [{ text: '<script lang="ts">export let name: string;</script>{name}' }];
        const before = await run(project, legacy, env);
        writeFile(
            path.join(project, 'svelte.config.js'),
            'export default { compilerOptions: { accessors: true } };'
        );
        const uncached = await run(project, legacy);
        const after = await run(project, legacy, env);
        assert.deepEqual(after.results, uncached.results);
        assert.notDeepEqual(after.results, before.results);
        assert.ok(after.loadedTypeScripts.length > 0);
    });
});

describe('which TypeScript parses the scripts', () => {
    it('TypeScript 7.1 in the project: only TypeScript 7 is loaded', async () => {
        const { results, stderr, loadedTypeScripts } = await transformIn(
            createProjectWith(typescript7),
            '<script lang="ts" generics="const T extends readonly string[]">let { items }: { items: T } = $props(); const x = 1 satisfies number;</script>{items}{x}'
        );
        assert.deepEqual(results[0].diagnostics, []);
        assert.equal(results[0].extension, '.ts');
        assert.match(stderr, /Parsing with TypeScript 7\.1/);
        assert.ok(loadedTypeScripts.length > 0);
        assert.ok(
            loadedTypeScripts.every((version) => version.startsWith('7.')),
            loadedTypeScripts.join(', ')
        );
    });

    it('rejects transforms when no usable TypeScript can be loaded instead of reporting a parse error', async () => {
        for (const packages of [{}, { typescript: '6.0.3' }, { typescript: '7.0.2' }]) {
            const dir = createProjectWith(undefined, packages);
            await assert.rejects(
                transformIn(dir, '<script lang="ts">let a = 1;</script>'),
                /needs TypeScript 7\.1 or newer/
            );
        }
    });

    it('takes SVELTE_CONTENT_MAPPER_TYPESCRIPT, which TS passes on to the mapper process', async () => {
        const { results, loadedTypeScripts } = await transformIn(
            createProjectWith(typescript6),
            '<script lang="ts">let a: number = 1;</script>',
            { SVELTE_CONTENT_MAPPER_TYPESCRIPT: typescript7 }
        );
        assert.deepEqual(results[0].diagnostics, []);
        assert.ok(
            loadedTypeScripts.every((version) => version.startsWith('7.')),
            loadedTypeScripts.join(', ')
        );
    });
});

/** Splits `buffer` into JSON-RPC frames, throws if anything else is in it */
function parseFrames(buffer) {
    const frames = [];
    let offset = 0;
    while (offset < buffer.length) {
        const headerEnd = buffer.indexOf('\r\n\r\n', offset);
        const header = buffer.subarray(offset, headerEnd).toString();
        const match = /^Content-Length: (\d+)$/.exec(header);
        assert.ok(
            headerEnd !== -1 && match,
            `not a frame header at ${offset}: ${JSON.stringify(header.slice(0, 80))}`
        );
        const start = headerEnd + 4;
        frames.push(JSON.parse(buffer.subarray(start, start + Number(match[1])).toString()));
        offset = start + Number(match[1]);
    }
    return frames;
}

describe('Svelte config output', () => {
    let mapper;
    afterEach(() => mapper?.dispose());

    // a corrupted channel shows as a request that's never answered
    it(
        'keeps the protocol channel clean when the config writes to stdout',
        { timeout: 20_000 },
        async () => {
            const project = createTs7Project({
                'tsconfig.json': '{}',
                'svelte.config.js':
                    "console.log('CONFIG_CONSOLE_LOG');\nprocess.stdout.write('CONFIG_STDOUT_WRITE\\n');\nexport default { compilerOptions: { accessors: true } };"
            });
            mapper = startMapper();
            await mapper.request('initialize', {
                protocolVersion: 1,
                positionEncodings: ['utf-16']
            });
            const opened = await mapper.request('openProject', {
                configFileName: path.join(project, 'tsconfig.json'),
                projectHandle: 'p',
                compilerOptions: {}
            });
            assert.ok(opened.configIdentity);
            const result = await mapper.request('transform', {
                projectHandle: 'p',
                fileName: path.join(project, 'A.svelte'),
                content: '<script lang="ts">export let a = 1;</script>'
            });
            assert.deepEqual(result.diagnostics, []);
            const frames = parseFrames(mapper.rawStdout);
            assert.equal(frames.length, 3);
            assert.match(mapper.stderr, /CONFIG_CONSOLE_LOG/);
            assert.match(mapper.stderr, /CONFIG_STDOUT_WRITE/);
        }
    );
});

describe('concurrent pipelined transforms', () => {
    let mapper;
    afterEach(() => mapper?.dispose());

    it(
        'matches sequential output across pipelined transforms with identical scripts, generics, modes, and errors',
        { timeout: 20_000 },
        async () => {
            const tsProject = createTs7Project({ 'tsconfig.json': '{}' });
            const dtsProject = createTs7Project({ 'tsconfig.json': '{}' });
            mapper = startMapper();
            let requests = 0;
            const request = (method, params) => {
                requests++;
                return mapper.request(method, params);
            };
            await request('initialize', { protocolVersion: 1, positionEncodings: ['utf-16'] });
            await Promise.all([
                request('openProject', {
                    configFileName: path.join(tsProject, 'tsconfig.json'),
                    projectHandle: 'ts-mode',
                    compilerOptions: {}
                }),
                request('openProject', {
                    configFileName: path.join(dtsProject, 'tsconfig.json'),
                    projectHandle: 'dts-mode',
                    compilerOptions: {},
                    options: { mode: 'dts' }
                })
            ]);

            const sharedScript =
                '<script module lang="ts">export type Entry = { id: string };</script><script lang="ts" generics="const T extends Entry">let { value }: { value: T } = $props();</script>';
            const sources = [
                { name: 'SharedA.svelte', content: `${sharedScript}<div>{value.id}</div>` },
                { name: 'SharedB.svelte', content: `${sharedScript}<span>{value.id}</span>` },
                { name: 'TemplateOnly.svelte', content: '<p>{1 + 2}</p>' },
                {
                    name: 'InvalidTemplate.svelte',
                    content: '<script lang="ts">\nlet x = 1;\n</script><svelte:element />'
                },
                {
                    name: 'InvalidGeneric.svelte',
                    content: '<script lang="ts">type T = $$Generic<string, number>;</script>'
                }
            ];
            const inputs = sources.flatMap((s) => [
                {
                    projectHandle: 'ts-mode',
                    fileName: path.join(tsProject, s.name),
                    content: s.content
                },
                {
                    projectHandle: 'dts-mode',
                    fileName: path.join(dtsProject, s.name),
                    content: s.content
                }
            ]);

            const expected = [];
            for (const input of inputs) {
                expected.push(...(await Promise.allSettled([request('transform', input)])));
            }
            const actual = await Promise.allSettled(
                inputs.map((input) => request('transform', input))
            );
            const rejected = actual.filter((result) => result.status === 'rejected');
            assert.equal(rejected.length, 2);
            for (const result of rejected) {
                assert.match(result.reason.message, /Invalid \$\$Generic declaration/);
            }
            assert.deepEqual(actual, expected);
            assert.equal(parseFrames(mapper.rawStdout).length, requests);
        }
    );

    it(
        'disposes facades and exits promptly with no tsc --api child left when stdin closes mid-burst',
        { timeout: 20_000 },
        async () => {
            const project = createTs7Project({ 'tsconfig.json': '{}' });
            mapper = startMapper();
            await mapper.request('initialize', {
                protocolVersion: 1,
                positionEncodings: ['utf-16']
            });
            await mapper.request('openProject', {
                configFileName: path.join(project, 'tsconfig.json'),
                projectHandle: 'p',
                compilerOptions: {}
            });
            // Warm up so the real `tsc --api` child process is spawned
            const warm = await mapper.request('transform', {
                projectHandle: 'p',
                fileName: path.join(project, 'Warm.svelte'),
                content: '<script lang="ts">export let warm = 1;</script>{warm}'
            });
            assert.deepEqual(warm.diagnostics, []);

            const hasProc = fs.existsSync('/proc');
            let apiChildPids = [];
            if (hasProc) {
                for (const entry of fs.readdirSync('/proc')) {
                    if (!/^\d+$/.test(entry)) continue;
                    try {
                        const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
                        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                        if (
                            Number(fields[1]) === mapper.child.pid &&
                            fields[0] !== 'Z' &&
                            fields[0] !== 'X'
                        ) {
                            apiChildPids.push(Number(entry));
                        }
                    } catch {
                        // process exited or unreadable
                    }
                }
                assert.equal(
                    apiChildPids.length,
                    1,
                    `expected 1 tsc --api child, got ${apiChildPids}`
                );
            }

            // Write a burst of 80 transform requests directly to stdin, then close stdin
            const frames = Array.from({ length: 80 }, (_, i) => {
                const body = JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1000 + i,
                    method: 'transform',
                    params: {
                        projectHandle: 'p',
                        fileName: path.join(project, `Burst${i}.svelte`),
                        content: `<script lang="ts">export let x${i}: number = ${i};</script>{x${i}}`
                    }
                });
                return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
            }).join('');

            const exited = new Promise((resolve) =>
                mapper.child.once('close', (code, signal) => resolve({ code, signal }))
            );
            mapper.child.stdin.end(frames);

            const { code, signal } = await exited;
            assert.equal(code, 0, `expected exit code 0, stderr:\n${mapper.stderr}`);
            assert.equal(signal, null);
            assert.doesNotMatch(mapper.stderr, /Unhandled|Error:/i);

            if (hasProc) {
                const isAlive = (pid) => {
                    try {
                        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
                        const state = stat.charAt(stat.lastIndexOf(')') + 2);
                        return state !== 'Z' && state !== 'X';
                    } catch (error) {
                        return error?.code !== 'ENOENT';
                    }
                };
                const deadline = Date.now() + 5000;
                for (const pid of apiChildPids) {
                    while (isAlive(pid) && Date.now() < deadline) {
                        await new Promise((r) => setTimeout(r, 20));
                    }
                    assert.equal(
                        isAlive(pid),
                        false,
                        `tsc --api child ${pid} still alive after mapper exit`
                    );
                }
            }
        }
    );
});
