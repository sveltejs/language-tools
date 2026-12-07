// @ts-check
// Focused persistence tests: node test-diagnostic-cache.js (build language-server first).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');

function loadSource(name) {
    const filename = path.join(__dirname, 'src', name + '.ts');
    const loaded = new Module(filename, module);
    loaded.filename = filename;
    loaded.paths = module.paths;
    const originalRequire = loaded.require.bind(loaded);
    loaded.require = (request) => {
        if (request === './incrementalManifest') return loadSource('incrementalManifest');
        if (request === './diagnosticCache') return loadSource('diagnosticCache');
        // The legacy module also exports the whole CLI. Only exercise its cache function here;
        // routing/output/emit dependencies are not involved in Svelte/CSS diagnostic computation.
        if (name === 'incremental' && request === './utils') return loadSource('utils');
        if ((name === 'ts6' || name === 'incremental') && request.startsWith('./')) return {};
        return originalRequire(request);
    };
    const source =
        fs.readFileSync(filename, 'utf8') +
        (name === 'ts6' ? '\nexport { getSvelteDiagnosticsForIncremental as cacheForTest };' : '');
    loaded._compile(
        ts.transpileModule(source, {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 }
        }).outputText,
        filename
    );
    return loaded.exports;
}

async function child(options) {
    const { createDiagnosticsCache } = loadSource('diagnosticCache');
    const originalLoad = Module._load;
    Module._load = function (request, ...args) {
        if (request === 'typescript' && options.backend !== 'legacy')
            throw new Error('TS7 diagnostic cache loaded TypeScript 6');
        return originalLoad.call(this, request, ...args);
    };
    const {
        SvelteCheckTs7
    } = require('../language-server/dist/src/svelte-check-ts7/SvelteCheckTs7');
    const { SveltePlugin } = require('../language-server/dist/src/plugins/svelte/SveltePlugin');
    const { CSSPlugin } = require('../language-server/dist/src/plugins/css/CSSPlugin');
    const calls = { svelte: 0, css: 0 };
    for (const [name, plugin] of [
        ['svelte', SveltePlugin],
        ['css', CSSPlugin]
    ]) {
        const getDiagnostics = plugin.prototype.getDiagnostics;
        plugin.prototype.getDiagnostics = function (...args) {
            calls[name]++;
            return getDiagnostics.apply(this, args);
        };
    }
    if (options.backend === 'legacy') {
        const { cacheForTest } = loadSource('ts6');
        const { emitSvelteFiles, updateDiagnosticsCache } = loadSource('incremental');
        const emitResult = await emitSvelteFiles(
            options.root,
            [],
            options.incremental !== false,
            options.configPath
        );
        if (options.changedFiles) emitResult.changedFiles = options.changedFiles;
        const cached = await cacheForTest(
            {
                workspaceUri: { fsPath: options.root },
                tsconfig: path.join(options.root, 'tsconfig.json'),
                diagnosticSources: options.sources ?? ['svelte', 'css'],
                compilerWarnings: options.compilerWarnings,
                config: options.configPath,
                incremental: options.incremental !== false
            },
            emitResult
        );
        updateDiagnosticsCache(emitResult, cached);
        console.log(JSON.stringify({ calls, result: cached.diagnostics }));
        return;
    }
    const check = new SvelteCheckTs7(options.root, {
        tsconfig: path.join(options.root, 'tsconfig.json'),
        diagnosticSources: options.sources ?? ['svelte', 'css', 'js'],
        compilerWarnings: options.compilerWarnings,
        configPath: options.configPath,
        diagnosticCache:
            options.incremental === false ? undefined : createDiagnosticsCache(options.root),
        cli: {
            async getDiagnostics() {
                return (
                    options.projects ?? [
                        { tsconfig: path.join(options.root, 'tsconfig.json'), files: options.files }
                    ]
                ).map((project) => ({
                    ...project,
                    rawConfig: { contentMappers: [{ package: '@sveltejs/ts-content-mapper' }] },
                    diagnostics: options.jsCode
                        ? [
                              {
                                  filePath: options.files[0],
                                  diagnostic: {
                                      range: {
                                          start: { line: 0, character: 0 },
                                          end: { line: 0, character: 1 }
                                      },
                                      severity: 1,
                                      source: 'ts',
                                      code: options.jsCode,
                                      message: 'Fresh JS diagnostic'
                                  }
                              }
                          ]
                        : []
                }));
            }
        }
    });
    try {
        const result = await check.getDiagnostics();
        console.log(JSON.stringify({ calls, result }));
    } finally {
        await check.dispose();
    }
}

if (process.argv[2] === '--child') {
    child(JSON.parse(process.argv[3])).catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
} else {
    const { test } = require('node:test');
    const { createDiagnosticsCache } = loadSource('diagnosticCache');
    const { getCacheDir, loadManifest, writeManifest } = loadSource('incrementalManifest');
    function fixture(t) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-diagnostic-cache-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const file = (name, text) => {
            const target = path.join(root, name);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, text);
            return target;
        };
        file('tsconfig.json', '{}');
        return { root, file };
    }
    function run(root, files, options = {}) {
        const result = spawnSync(
            process.execPath,
            [__filename, '--child', JSON.stringify({ root, files, ...options })],
            {
                encoding: 'utf8',
                timeout: 30000
            }
        );
        assert.equal(result.status, 0, result.stderr + result.stdout);
        return JSON.parse(result.stdout.trim().split('\n').at(-1));
    }
    const codes = (result) => result.result.flatMap((file) => file.diagnostics.map((d) => d.code));
    const context = (root, overrides = {}) => ({
        project: path.join(root, 'tsconfig.json'),
        configDirectory: root,
        diagnosticSources: ['svelte', 'css'],
        ...overrides
    });
    const warning = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 2,
        source: 'svelte',
        code: 'example',
        message: 'Warning'
    };

    test('separate processes skip real Svelte/CSS plugins for cached empty, warning, error and CSS results; JS stays fresh', (t) => {
        const { root, file } = fixture(t);
        const files = [
            file('Empty.svelte', '<p>Good</p>'),
            file('Warning.svelte', '<img src="x">'),
            file('Error.svelte', '<p>{</p>'),
            file('Css.svelte', '<style>p { unknown-property: red; }</style><p>Text</p>')
        ];
        const first = run(root, files, { jsCode: 2322 });
        assert.deepEqual(first.calls, { svelte: 4, css: 4 });
        assert.ok(codes(first).includes('a11y_missing_attribute'));
        assert.ok(codes(first).includes('unknownProperties'));
        assert.ok(
            first.result.some((f) =>
                f.diagnostics.some((d) => d.source === 'svelte' && d.severity === 1)
            )
        );
        const second = run(root, files, { jsCode: 2345 });
        assert.deepEqual(second.calls, { svelte: 0, css: 0 });
        assert.ok(codes(second).includes(2345));
        assert.ok(!codes(second).includes(2322));
        assert.deepEqual(
            second.result.map((f) =>
                f.diagnostics.filter((d) => d.source === 'svelte' || d.source === 'css')
            ),
            first.result.map((f) =>
                f.diagnostics.filter((d) => d.source === 'svelte' || d.source === 'css')
            )
        );
        const manifest = JSON.parse(
            fs.readFileSync(path.join(getCacheDir(root), 'manifest.json'), 'utf8')
        );
        assert.deepEqual(manifest.entries, {});
        assert.ok(
            Object.values(manifest.diagnosticContexts).every((entries) =>
                Object.values(entries).every((entry) =>
                    entry.diagnostics.every((d) => d.source !== 'ts')
                )
            )
        );
    });

    test('content changes invalidate even with restored size/mtime; deleted files are pruned', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<p>one</p>');
        run(root, [component]);
        const stat = fs.statSync(component);
        file('App.svelte', '<p>two</p>');
        fs.utimesSync(component, stat.atime, stat.mtime);
        assert.deepEqual(run(root, [component]).calls, { svelte: 1, css: 1 });
        fs.unlinkSync(component);
        run(root, []);
        const manifest = JSON.parse(
            fs.readFileSync(path.join(getCacheDir(root), 'manifest.json'), 'utf8')
        );
        assert.ok(
            Object.values(manifest.diagnosticContexts).every((entries) => !entries['App.svelte'])
        );
        assert.equal(fs.existsSync(component), false);
    });

    test('warning policy and diagnostic sources invalidate, including cached empty ignored warnings', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<img src="x">');
        const ignored = run(root, [component], {
            compilerWarnings: { a11y_missing_attribute: 'ignore' }
        });
        assert.ok(!codes(ignored).includes('a11y_missing_attribute'));
        assert.deepEqual(
            run(root, [component], { compilerWarnings: { a11y_missing_attribute: 'ignore' } })
                .calls,
            { svelte: 0, css: 0 }
        );
        const errors = run(root, [component], {
            compilerWarnings: { a11y_missing_attribute: 'error' }
        });
        assert.deepEqual(errors.calls, { svelte: 1, css: 1 });
        assert.equal(
            errors.result[0].diagnostics.find((d) => d.code === 'a11y_missing_attribute').severity,
            1
        );
        assert.deepEqual(run(root, [component], { sources: ['css'] }).calls, { svelte: 0, css: 1 });
        assert.deepEqual(run(root, [component], { sources: ['css'] }).calls, { svelte: 0, css: 0 });
    });

    test('config creation, content changes, deletion and explicit config overrides invalidate', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<script>export let value;</script>{value}');
        run(root, [component]);
        const config = file(
            'svelte.config.js',
            'module.exports = { compilerOptions: { runes: true } };'
        );
        const changed = run(root, [component]);
        assert.deepEqual(changed.calls, { svelte: 1, css: 1 });
        assert.ok(codes(changed).includes('legacy_export_invalid'));
        assert.deepEqual(run(root, [component]).calls, { svelte: 0, css: 0 });
        file('svelte.config.js', 'module.exports = { compilerOptions: { runes: false } };');
        assert.deepEqual(run(root, [component]).calls, { svelte: 1, css: 1 });
        fs.unlinkSync(config);
        assert.ok(!codes(run(root, [component])).includes('legacy_export_invalid'));
        const configPath = file(
            'custom.config.js',
            'module.exports = { compilerOptions: { runes: true } };'
        );
        assert.ok(codes(run(root, [component], { configPath })).includes('legacy_export_invalid'));
        file('custom.config.js', 'module.exports = { compilerOptions: { runes: false } };');
        assert.deepEqual(run(root, [component], { configPath }).calls, { svelte: 1, css: 1 });
    });

    test('shared files retain independent results for multiple project configs', (t) => {
        const { root, file } = fixture(t);
        const component = file('shared/App.svelte', '<script>export let value;</script>{value}');
        const a = file('a/tsconfig.json', '{}');
        const b = file('b/tsconfig.json', '{}');
        file('a/svelte.config.js', 'module.exports = { compilerOptions: { runes: false } };');
        file('b/svelte.config.js', 'module.exports = { compilerOptions: { runes: true } };');
        const projects = [
            { tsconfig: a, files: [component] },
            { tsconfig: b, files: [component] }
        ];
        assert.ok(codes(run(root, [component], { projects })).includes('legacy_export_invalid'));
        const cached = run(root, [component], { projects });
        assert.deepEqual(cached.calls, { svelte: 0, css: 0 });
        assert.ok(codes(cached).includes('legacy_export_invalid'));
        const aOnly = run(root, [component], { projects: [projects[0]] });
        assert.ok(!codes(aOnly).includes('legacy_export_invalid'));
    });

    test('nonincremental checks neither read nor write persistent plugin results', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<img src="x">');
        assert.deepEqual(run(root, [component], { incremental: false }).calls, {
            svelte: 1,
            css: 1
        });
        assert.equal(fs.existsSync(getCacheDir(root)), false);
        run(root, [component]);
        const manifestPath = path.join(getCacheDir(root), 'manifest.json');
        const before = fs.readFileSync(manifestPath, 'utf8');
        assert.deepEqual(run(root, [component], { incremental: false }).calls, {
            svelte: 1,
            css: 1
        });
        assert.equal(fs.readFileSync(manifestPath, 'utf8'), before);
    });

    test('legacy storage roundtrips keep context diagnostics and transform fields without creating fake outputs', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<p>Good</p>');
        fs.mkdirSync(path.join(root, '.svelte-kit'));
        const manifestPath = path.join(getCacheDir(root), 'manifest.json');
        fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
        const outPath = file('.svelte-kit/.svelte-check/svelte/App.svelte.ts', 'generated');
        const dtsPath = file('.svelte-kit/.svelte-check/svelte/App.svelte.d.ts', 'declarations');
        writeManifest(
            manifestPath,
            {
                version: 3,
                entries: {
                    [component]: {
                        sourcePath: component,
                        outPath,
                        dtsPath,
                        mtimeMs: 1,
                        size: 2,
                        compilerWarnings: [warning],
                        isTsFile: true
                    }
                }
            },
            root
        );
        const cache = createDiagnosticsCache(root, 'legacy');
        cache.get(component, context(root));
        cache.set(component, context(root), [warning, { ...warning, source: 'ts' }]);
        cache.flush();
        const loaded = loadManifest(manifestPath, root);
        assert.equal(loaded.entries[component].outPath, outPath);
        assert.equal(loaded.entries[component].dtsPath, dtsPath);
        assert.deepEqual(loaded.entries[component].compilerWarnings, [warning]);
        writeManifest(manifestPath, loaded, root);
        assert.deepEqual(createDiagnosticsCache(root, 'legacy').get(component, context(root)), [
            warning
        ]);
        assert.equal(createDiagnosticsCache(root).get(component, context(root)), undefined);
        assert.equal(
            createDiagnosticsCache(root, 'legacy').get(
                component,
                context(root, { project: file('other.json', '{}') })
            ),
            undefined
        );
        assert.equal(fs.readFileSync(component, 'utf8'), '<p>Good</p>');
        assert.equal(fs.readFileSync(outPath, 'utf8'), 'generated');
    });

    test('legacy incremental caller uses the shared context cache and does not reuse TS7 results', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<img src="x">');
        run(root, [component]);
        const legacy = { backend: 'legacy' };
        assert.deepEqual(run(root, [component], legacy).calls, { svelte: 1, css: 1 });
        assert.deepEqual(run(root, [component], legacy).calls, { svelte: 0, css: 0 });
        assert.deepEqual(run(root, [component], { ...legacy, changedFiles: [component] }).calls, {
            svelte: 1,
            css: 1
        });
        const errors = run(root, [component], {
            ...legacy,
            compilerWarnings: { a11y_missing_attribute: 'error' }
        });
        assert.equal(
            errors.result[0].diagnostics.find((d) => d.code === 'a11y_missing_attribute').severity,
            1
        );
        assert.deepEqual(errors.calls, { svelte: 1, css: 1 });
        assert.deepEqual(run(root, [component]).calls, { svelte: 0, css: 0 });
    });

    test('changes in locally imported config settings invalidate results', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<script>export let value;</script>{value}');
        file(
            'svelte.config.js',
            'module.exports = { compilerOptions: require("./compiler-options") };'
        );
        file('compiler-options/index.js', 'module.exports = require("./settings.cjs");');
        file('compiler-options/settings.cjs', 'module.exports = { runes: false };');
        run(root, [component]);
        assert.deepEqual(run(root, [component]).calls, { svelte: 0, css: 0 });
        file('compiler-options/settings.cjs', 'module.exports = { runes: true };');
        const changed = run(root, [component]);
        assert.deepEqual(changed.calls, { svelte: 1, css: 1 });
        assert.ok(codes(changed).includes('legacy_export_invalid'));
    });

    test('real legacy emit/update manifest cycle skips preprocessing on a warm process', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<img src="x">');
        const counter = path.join(root, 'preprocess-calls.txt');
        file(
            'svelte.config.js',
            `module.exports = { preprocess: { markup({ content }) {
            require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x');
            return { code: content };
        } } };`
        );
        const first = run(root, [component], { backend: 'legacy' });
        assert.ok(codes(first).includes('a11y_missing_attribute'));
        const count = fs.readFileSync(counter, 'utf8');
        assert.ok(count.length > 0);
        assert.deepEqual(run(root, [component], { backend: 'legacy' }).calls, {
            svelte: 0,
            css: 0
        });
        assert.equal(fs.readFileSync(counter, 'utf8'), count);
        file('App.svelte', '<p>Updated</p>');
        assert.deepEqual(run(root, [component], { backend: 'legacy' }).calls, {
            svelte: 1,
            css: 1
        });
        assert.ok(fs.readFileSync(counter, 'utf8').length > count.length);
    });

    test('does not cache results if source changes while asynchronous diagnostics are running', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<p>old</p>');
        const cache = createDiagnosticsCache(root);
        const ctx = context(root);
        assert.equal(cache.get(component, ctx), undefined);
        file('App.svelte', '<p>new</p>');
        cache.set(component, ctx, [warning]);
        cache.flush();
        assert.equal(createDiagnosticsCache(root).get(component, ctx), undefined);
        cache.get(component, ctx);
        cache.set(component, ctx, []);
        cache.flush();
        assert.deepEqual(createDiagnosticsCache(root).get(component, ctx), []);
    });

    test('watch passes refresh context fingerprints without persisting results from a stale loaded config', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<p>Good</p>');
        file('svelte.config.js', 'module.exports = {};');
        const cache = createDiagnosticsCache(root);
        const ctx = context(root);
        cache.beginRun();
        cache.get(component, ctx);
        cache.set(component, ctx, [warning]);
        cache.flush();
        file('svelte.config.js', 'module.exports = { compilerOptions: { runes: true } };');
        cache.beginRun();
        assert.equal(cache.get(component, ctx), undefined);
        cache.set(component, ctx, [warning]);
        cache.flush();
        assert.equal(createDiagnosticsCache(root).get(component, ctx), undefined);
    });

    test('transient config loading errors are not persisted as successful empty results', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<p>Good</p>');
        file('svelte.config.js', 'throw new Error("Config unavailable");');
        assert.deepEqual(run(root, [component]).calls, { svelte: 1, css: 1 });
        assert.deepEqual(run(root, [component]).calls, { svelte: 1, css: 1 });
        assert.equal(fs.existsSync(path.join(getCacheDir(root), 'manifest.json')), false);
        file('svelte.config.js', 'module.exports = {};');
        run(root, [component]);
        assert.deepEqual(run(root, [component]).calls, { svelte: 0, css: 0 });
    });

    test('corrupt or incompatible manifest is a safe miss', (t) => {
        const { root, file } = fixture(t);
        const component = file('App.svelte', '<p>Good</p>');
        file('.svelte-check/manifest.json', '{invalid');
        assert.equal(createDiagnosticsCache(root).get(component, context(root)), undefined);
        file('.svelte-check/manifest.json', JSON.stringify({ version: -1, entries: {} }));
        assert.equal(createDiagnosticsCache(root).get(component, context(root)), undefined);
        for (const diagnosticContexts of [
            'invalid',
            { invalid: null },
            { invalid: 'text' },
            { invalid: { 'App.svelte': { diagnostics: [null] } } }
        ]) {
            file(
                '.svelte-check/manifest.json',
                JSON.stringify({ version: 3, entries: {}, diagnosticContexts })
            );
            assert.equal(createDiagnosticsCache(root).get(component, context(root)), undefined);
        }
    });
}
