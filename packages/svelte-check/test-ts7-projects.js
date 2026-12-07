// @ts-check
/** Focused CLI project discovery tests. Run: node --test test-ts7-projects.js */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Transpile the isolated source module, without a build or any TypeScript checker/config API.
require('ts-node').register({
    transpileOnly: true,
    skipProject: true,
    compilerOptions: {
        module: 'CommonJS',
        moduleResolution: 'node',
        ignoreDeprecations: '6.0'
    }
});
const { createTypeScript7CliBackend } = require('./src/ts7/projects');
const nativePackageJson = require.resolve('@typescript/native/package.json');
const nativePackage = {
    moduleName: '@typescript/native',
    version: require(nativePackageJson).version,
    packageJsonPath: nativePackageJson
};

/** @param {import('node:test').TestContext} t */
function workspace(t) {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ts7-projects-test-')));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

/** @param {string} directory @param {string} name @param {string | object} content */
function write(directory, name, content) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
}

/** @param {string} directory */
function linkPackages(directory) {
    for (const name of ['svelte', '@sveltejs/ts-content-mapper']) {
        const target = path.dirname(require.resolve(`${name}/package.json`));
        const link = path.join(directory, 'node_modules', name);
        fs.mkdirSync(path.dirname(link), { recursive: true });
        fs.symlinkSync(target, link, 'junction');
    }
}

/** @param {import('node:test').TestContext} t @param {string} config @param {{incremental?: boolean, workspacePath?: string}} [options] */
function backend(t, config, options = {}) {
    const result = createTypeScript7CliBackend(nativePackage, config, options);
    t.after(() => result.dispose());
    return result;
}

const mapper = [{ package: '@sveltejs/ts-content-mapper', extensions: ['.svelte'] }];
const compilerOptions = {
    strict: true,
    skipLibCheck: true,
    target: 'es2022',
    module: 'esnext',
    moduleResolution: 'bundler',
    allowImportingTsExtensions: true
};

test('empty solution discovers transitive projects and their separate program membership', async (t) => {
    const dir = workspace(t);
    linkPackages(dir);
    const root = write(dir, 'tsconfig.json', {
        files: [],
        references: [{ path: './app' }, { path: './node/tsconfig.node.json' }]
    });
    write(dir, 'base.json', '// JSONC base\n' + JSON.stringify({ contentMappers: mapper }));
    const app = write(dir, 'app/tsconfig.json', {
        extends: '../base.json',
        compilerOptions,
        files: ['main.ts'],
        references: [{ path: '../leaf' }]
    });
    const node = write(dir, 'node/tsconfig.node.json', {
        compilerOptions,
        files: ['main.ts']
    });
    const leaf = write(dir, 'leaf/tsconfig.json', {
        compilerOptions: { ...compilerOptions, composite: true },
        files: ['main.ts']
    });
    write(dir, 'app/main.ts', 'import Component from "../shared/Component.svelte"; Component;');
    write(dir, 'node/main.ts', 'export const nodeValue: number = "wrong";');
    write(dir, 'leaf/main.ts', 'export const leafValue: number = "wrong";');
    const component = write(
        dir,
        'shared/Component.svelte',
        '<script lang="ts">import Nested from "./Nested.svelte";</script><Nested />'
    );
    const nested = write(dir, 'shared/Nested.svelte', '<p>Nested</p>');
    const unrelated = write(dir, 'unrelated/Unrelated.svelte', '<p>Not in the program</p>');
    const projects = await backend(t, root).getDiagnostics();
    assert.deepEqual(
        projects.map((project) => project.tsconfig),
        [root, app, node, leaf]
    );
    assert.equal(projects[0].files.length, 0);
    assert.ok(projects[1].files.includes(component));
    assert.ok(projects[1].files.includes(nested));
    assert.ok(!projects[2].files.includes(component));
    assert.ok(!projects.some((project) => project.files.includes(unrelated)));
    assert.deepEqual(projects[1].rawConfig.contentMappers, mapper);
    assert.ok(projects[2].diagnostics.some((entry) => entry.diagnostic.code === 2322));
    assert.ok(projects[3].diagnostics.some((entry) => entry.diagnostic.code === 2322));
    // --noEmit applies even when the referenced composite project is configured to emit.
    assert.ok(!fs.existsSync(path.join(dir, 'leaf/main.js')));
    assert.ok(!fs.existsSync(path.join(dir, 'leaf/main.d.ts')));
    assert.ok(!fs.existsSync(path.join(dir, 'leaf/tsconfig.tsbuildinfo')));
});

test('explainFiles config cannot replace native program membership with formatted explanations', async (t) => {
    const dir = workspace(t);
    linkPackages(dir);
    const root = write(dir, 'tsconfig.json', {
        compilerOptions: { ...compilerOptions, explainFiles: true },
        contentMappers: mapper,
        files: ['src/main.ts']
    });
    const main = write(
        dir,
        'src/main.ts',
        'import Component from "../shared/Component.svelte"; export { Component };'
    );
    const component = write(dir, 'shared/Component.svelte', '<p>Imported outside roots</p>');
    const projects = await backend(t, root).getDiagnostics();
    assert.ok(projects[0].files.includes(main));
    assert.ok(projects[0].files.includes(component));
    assert.equal(projects[0].rawConfig.compilerOptions.explainFiles, true);
    assert.deepEqual(projects[0].diagnostics, []);
});

test('effective mapper metadata follows JSONC extends arrays and package tsconfig fields', async (t) => {
    const dir = workspace(t);
    linkPackages(dir);
    const customMapper = [{ ...mapper[0], include: ['src/**/*'], exclude: ['**/ignored/**'] }];
    write(dir, 'first.json', { contentMappers: mapper });
    write(dir, 'node_modules/project-config/package.json', {
        name: 'project-config',
        tsconfig: './configs/shared.json'
    });
    // The package's explicit tsconfig field takes precedence over its conventional default.
    write(dir, 'node_modules/project-config/tsconfig.json', { contentMappers: mapper });
    write(
        dir,
        'node_modules/project-config/configs/shared.json',
        '{ /* preserved include/exclude */ "contentMappers": ' +
            JSON.stringify(customMapper) +
            ', }'
    );
    const root = write(dir, 'tsconfig.json', {
        extends: ['./first.json', 'project-config'],
        compilerOptions,
        files: ['src/main.ts']
    });
    write(dir, 'src/main.ts', 'export {};');
    const projects = await backend(t, root).getDiagnostics();
    assert.deepEqual(projects[0].rawConfig.contentMappers, customMapper);
});

test('a file shared by projects keeps each project membership and diagnostic options', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', {
        files: [],
        references: [{ path: './strict.json' }, { path: './loose.json' }]
    });
    const shared = write(dir, 'shared.ts', 'export function shared(value) { return value; }');
    write(dir, 'strict.json', { compilerOptions, files: ['shared.ts'] });
    write(dir, 'loose.json', {
        compilerOptions: { ...compilerOptions, noImplicitAny: false },
        files: ['shared.ts']
    });
    const projects = await backend(t, root).getDiagnostics();
    assert.ok(projects[1].files.includes(shared));
    assert.ok(projects[2].files.includes(shared));
    assert.ok(projects[1].diagnostics.some((entry) => entry.diagnostic.code === 7006));
    assert.ok(!projects[2].diagnostics.some((entry) => entry.diagnostic.code === 7006));
    assert.ok(!fs.existsSync(path.join(dir, '.svelte-check')));
});

test('incremental checking isolates buildinfo and returns current errors on repeat', async (t) => {
    const dir = workspace(t);
    const userBuildinfo = write(dir, 'user.tsbuildinfo', 'do not touch');
    const root = write(dir, 'tsconfig.json', {
        compilerOptions: { ...compilerOptions, incremental: true, tsBuildInfoFile: userBuildinfo },
        files: ['main.ts']
    });
    const source = write(dir, 'main.ts', 'export const value: number = "wrong";');
    const check = backend(t, root, { incremental: true });
    const first = await check.getDiagnostics();
    assert.ok(first[0].diagnostics.some((entry) => entry.diagnostic.code === 2322));
    const cache = path.join(dir, '.svelte-check/ts7');
    const cacheFiles = fs.readdirSync(cache);
    assert.equal(cacheFiles.length, 1);
    assert.ok(cacheFiles[0].endsWith('.tsbuildinfo'));
    await check.dispose();
    assert.deepEqual(fs.readdirSync(cache), cacheFiles);
    const restarted = backend(t, root, { incremental: true });
    const repeated = await restarted.getDiagnostics();
    assert.ok(repeated[0].diagnostics.some((entry) => entry.diagnostic.code === 2322));
    assert.deepEqual(fs.readdirSync(cache), cacheFiles);
    fs.writeFileSync(source, 'export const value: number = 1;');
    const corrected = await restarted.getDiagnostics();
    assert.deepEqual(corrected[0].diagnostics, []);
    assert.equal(fs.readFileSync(userBuildinfo, 'utf8'), 'do not touch');
    assert.ok(!fs.existsSync(path.join(dir, 'main.js')));
});

test('incremental buildinfo shares the workspace cache root, preferring .svelte-kit', async (t) => {
    const dir = workspace(t);
    fs.mkdirSync(path.join(dir, '.svelte-kit'));
    const root = write(dir, 'app/tsconfig.json', { compilerOptions, files: ['main.ts'] });
    write(dir, 'app/main.ts', 'export const n = 1;');
    const projects = await backend(t, root, {
        incremental: true,
        workspacePath: dir
    }).getDiagnostics();
    assert.deepEqual(projects[0].diagnostics, []);
    const cache = path.join(dir, '.svelte-kit/.svelte-check/ts7');
    assert.ok(fs.readdirSync(cache).some((file) => file.endsWith('.tsbuildinfo')));
    assert.equal(fs.existsSync(path.join(dir, 'app/.svelte-check')), false);
    assert.equal(fs.existsSync(path.join(dir, '.svelte-check')), false);
});

test('missing reference configs fail closed, and deletion/restoration can be retried', async (t) => {
    const dir = workspace(t);
    const config = { files: [], references: [{ path: './referenced' }] };
    const root = write(dir, 'tsconfig.json', config);
    const referenced = path.join(dir, 'referenced/tsconfig.json');
    const check = backend(t, root);
    await assert.rejects(check.getDiagnostics(), (error) => {
        assert.match(error.message, /TypeScript could not load/);
        assert.ok(error.message.includes(referenced));
        assert.ok(error.message.includes(`which ${root} references`));
        assert.match(error.message, /Its files would not be checked/);
        return true;
    });
    const referenceConfig = { compilerOptions, files: ['main.ts'] };
    write(dir, 'referenced/tsconfig.json', referenceConfig);
    write(dir, 'referenced/main.ts', 'export {};');
    assert.equal((await check.getDiagnostics()).length, 2);
    fs.unlinkSync(referenced);
    await assert.rejects(check.getDiagnostics(), /TypeScript could not load/);
    write(dir, 'referenced/tsconfig.json', referenceConfig);
    assert.equal((await check.getDiagnostics()).length, 2);
    fs.unlinkSync(root);
    await assert.rejects(check.getDiagnostics(), {
        message: `TypeScript could not load ${root}`
    });
    write(dir, 'tsconfig.json', config);
    assert.equal((await check.getDiagnostics()).length, 2);
});

test('missing external reference directories stay watchable on failure and refresh with the graph', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'project/tsconfig.json', {
        files: [],
        references: [{ path: '../external' }]
    });
    const rootDirectory = path.dirname(root);
    const externalDirectory = path.join(dir, 'external');
    const check = backend(t, root);
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory]);

    await assert.rejects(check.getDiagnostics(), /TypeScript could not load/);
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory, externalDirectory]);
    const referenceConfig = { compilerOptions, files: ['main.ts'] };
    write(dir, 'external/tsconfig.json', referenceConfig);
    write(dir, 'external/main.ts', 'export {};');
    // Only repair the external project: no edit to the root is needed to retry successfully.
    assert.equal((await check.getDiagnostics()).length, 2);
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory, externalDirectory]);

    write(dir, 'project/tsconfig.json', {
        files: [],
        references: [{ path: '../replacement' }]
    });
    const replacementDirectory = path.join(dir, 'replacement');
    await assert.rejects(check.getDiagnostics(), /TypeScript could not load/);
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory, replacementDirectory]);
    write(dir, 'replacement/tsconfig.json', referenceConfig);
    write(dir, 'replacement/main.ts', 'export {};');
    assert.equal((await check.getDiagnostics()).length, 2);
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory, replacementDirectory]);
});

test('malformed references retain native errors rather than failing discovery', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', {
        compilerOptions,
        files: ['main.ts'],
        references: 42
    });
    write(dir, 'main.ts', 'export {};');
    const projects = await backend(t, root).getDiagnostics();
    assert.ok(projects[0].diagnostics.length > 0);
});

test('native config and project-reference errors remain diagnostics, not success', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', {
        compilerOptions: { ...compilerOptions, unknownCompilerOption: true },
        files: ['main.ts'],
        references: [{ path: './dependency' }]
    });
    write(dir, 'main.ts', 'import { value } from "./dependency/main"; export { value };');
    write(dir, 'dependency/tsconfig.json', {
        compilerOptions: { ...compilerOptions, composite: true, noEmit: true },
        files: ['main.ts']
    });
    write(dir, 'dependency/main.ts', 'export const value = 1;');
    const projects = await backend(t, root).getDiagnostics();
    const codes = projects[0].diagnostics.map((entry) => entry.diagnostic.code);
    assert.ok(codes.includes(5023), JSON.stringify(codes));
    assert.ok(codes.includes(6310) || codes.includes(6305), JSON.stringify(codes));
    assert.equal(projects.length, 2);
    assert.ok(!fs.existsSync(path.join(dir, 'dependency/main.d.ts')));
});

/** @param {string} directory @param {string} script @param {string} [name] */
function fakePackage(directory, script, name = 'typescript') {
    const packageJsonPath = write(directory, 'compiler/package.json', {
        name,
        version: '7.1.1-rc',
        bin: {
            [name === 'tsrs' ? 'tsrs' : name === '@typescript/native-preview' ? 'tsgo' : 'tsc']:
                './chosen-bin.cjs'
        }
    });
    write(directory, 'compiler/chosen-bin.cjs', script);
    return { moduleName: name, version: '7.1.1-rc', packageJsonPath };
}

test("uses a native-preview package's tsgo bin for content-mapper checking", async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', { files: ['main.ts'] });
    const source = write(dir, 'main.ts', 'export {};');
    const pkg = fakePackage(
        dir,
        `console.log(process.argv.includes('--showConfig') ? JSON.stringify({files:['./main.ts']}) : ${JSON.stringify(source)});`,
        '@typescript/native-preview'
    );
    const check = createTypeScript7CliBackend(pkg, root, {});
    t.after(() => check.dispose());
    assert.deepEqual((await check.getDiagnostics())[0].files, [source]);
});

test('uses the selected tsrs package bin even under an npm alias, current Node and safe diagnostic flags', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', { files: ['main.ts'] });
    const source = write(dir, 'main.ts', 'export {};');
    const log = path.join(dir, 'invocations.jsonl');
    const synthetic = path.join(dir, 'dependency/Widget.d.svelte.ts');
    const pkg = fakePackage(
        dir,
        `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2),exec:process.execPath,env:process.env.SVELTE_CONTENT_MAPPER_TYPESCRIPT,path:process.env.PATH,fresh:process.env.TS7_PROJECT_ENV_TEST})+'\\n');
         console.error('warning: harmless user config message');
         console.log(process.argv.includes('--showConfig') ? JSON.stringify({files:['./main.ts']}) : ${JSON.stringify(source + '\n' + synthetic)});`,
        'tsrs'
    );
    pkg.moduleName = '@typescript/native';
    const check = createTypeScript7CliBackend(pkg, root, {});
    t.after(() => check.dispose());
    const originalEnv = process.env.TS7_PROJECT_ENV_TEST;
    process.env.TS7_PROJECT_ENV_TEST = 'set after backend construction';
    t.after(() => {
        if (originalEnv === undefined) delete process.env.TS7_PROJECT_ENV_TEST;
        else process.env.TS7_PROJECT_ENV_TEST = originalEnv;
    });
    const projects = await check.getDiagnostics();
    assert.deepEqual(projects[0].files, [source, synthetic]);
    const invocations = fs
        .readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    assert.equal(invocations.length, 2);
    for (const invocation of invocations) {
        assert.equal(invocation.exec, process.execPath);
        assert.equal(invocation.fresh, 'set after backend construction');
        for (const flag of ['--runExternalCode', '--noEmit', '--noErrorTruncation']) {
            assert.ok(invocation.args.includes(flag));
        }
        assert.equal(invocation.args[invocation.args.indexOf('--pretty') + 1], 'true');
        assert.equal(invocation.args[invocation.args.indexOf('--locale') + 1], 'en');
        assert.equal(invocation.path.split(path.delimiter)[0], path.dirname(process.execPath));
    }
});

test('absolute Svelte paths logged on stderr are not program members', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', { files: ['main.ts'] });
    const source = write(dir, 'main.ts', 'export {};');
    const pkg = fakePackage(
        dir,
        `console.log(process.argv.includes('--showConfig') ? JSON.stringify({files:['./main.ts']}) : ${JSON.stringify(source)});
         console.error('/not-a-program.svelte');`
    );
    const check = createTypeScript7CliBackend(pkg, root, {});
    t.after(() => check.dispose());
    const projects = await check.getDiagnostics();
    assert.deepEqual(projects[0].files, [source]);
    assert.ok(!projects[0].files.includes('/not-a-program.svelte'));
    assert.deepEqual(projects[0].diagnostics, []);
});

test('ambient declaration preparation errors use the CLI infrastructure failure type', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', { files: ['main.ts'] });
    write(dir, 'main.ts', 'export {};');
    const ambient = require('./src/ts7/svelteTypes');
    const { SvelteCheckTs7Error } = require('svelte-language-server/svelte-check-ts7');
    const original = ambient.removeSvelteAmbientDeclarations;
    ambient.removeSvelteAmbientDeclarations = async () => {
        throw new Error('declaration file is read-only');
    };
    try {
        await assert.rejects(backend(t, root).getDiagnostics(), (error) => {
            assert.ok(error instanceof SvelteCheckTs7Error);
            assert.match(error.message, /declaration file is read-only/);
            return true;
        });
    } finally {
        ambient.removeSvelteAmbientDeclarations = original;
    }
});

test('compiler crashes and non-diagnostic failures never become an empty successful result', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'tsconfig.json', { files: ['main.ts'] });
    write(dir, 'main.ts', 'export {};');
    for (const [name, script] of [
        ['exit', 'console.error("backend could not start"); process.exit(1);'],
        ['panic', 'console.log("panic: compiler crash"); process.exit(2);'],
        ['zero-exit-crash', 'console.error("Error: compiler crash"); process.exit(0);'],
        ['signal', 'process.kill(process.pid, "SIGTERM");']
    ]) {
        const pkg = fakePackage(dir, script);
        const check = createTypeScript7CliBackend(pkg, root, {});
        await assert.rejects(check.getDiagnostics(), /TypeScript CLI (failed|terminated)/, name);
        await check.dispose();
    }
});
