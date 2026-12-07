// @ts-check
/** Focused CLI project discovery tests. Run: node --test test-ts7-projects.js */
if (Number(require('svelte/package.json').version.split('.')[0]) < 5) {
    console.log('svelte-check TS7 project discovery tests: SKIPPED (needs Svelte 5)');
    process.exit(0);
}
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

test('incremental buildinfo prefers .svelte-kit, then node_modules/.svelte-check, over root .svelte-check', async (t) => {
    const dir = workspace(t);
    fs.mkdirSync(path.join(dir, 'node_modules'));
    const root = write(dir, 'app/tsconfig.json', { compilerOptions, files: ['main.ts'] });
    write(dir, 'app/main.ts', 'export const n = 1;');
    await backend(t, root, { incremental: true, workspacePath: dir }).getDiagnostics();
    assert.ok(
        fs
            .readdirSync(path.join(dir, 'node_modules/.svelte-check/ts7'))
            .some((file) => file.endsWith('.tsbuildinfo'))
    );
    assert.equal(fs.existsSync(path.join(dir, '.svelte-check')), false);
    assert.equal(fs.existsSync(path.join(dir, 'app/.svelte-check')), false);

    fs.mkdirSync(path.join(dir, '.svelte-kit'));
    await backend(t, root, { incremental: true, workspacePath: dir }).getDiagnostics();
    assert.ok(
        fs
            .readdirSync(path.join(dir, '.svelte-kit/.svelte-check/ts7'))
            .some((file) => file.endsWith('.tsbuildinfo'))
    );
    assert.equal(fs.existsSync(path.join(dir, '.svelte-check')), false);
});

test('missing reference configs fail closed, keep external dirs watchable, and recover when restored', async (t) => {
    const dir = workspace(t);
    const root = write(dir, 'project/tsconfig.json', {
        files: [],
        references: [{ path: '../external' }]
    });
    const rootDirectory = path.dirname(root);
    const externalDirectory = path.join(dir, 'external');
    const referenced = path.join(externalDirectory, 'tsconfig.json');
    const check = backend(t, root);
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory]);

    await assert.rejects(check.getDiagnostics(), (error) => {
        assert.match(error.message, /TypeScript could not load/);
        assert.ok(error.message.includes(referenced));
        assert.ok(error.message.includes(`which ${root} references`));
        return true;
    });
    assert.deepEqual(check.getWatchDirectories(), [rootDirectory, externalDirectory]);

    const referenceConfig = { compilerOptions, files: ['main.ts'] };
    write(dir, 'external/tsconfig.json', referenceConfig);
    write(dir, 'external/main.ts', 'export {};');
    assert.equal((await check.getDiagnostics()).length, 2);

    fs.unlinkSync(referenced);
    await assert.rejects(check.getDiagnostics(), /TypeScript could not load/);
    write(dir, 'external/tsconfig.json', referenceConfig);
    assert.equal((await check.getDiagnostics()).length, 2);

    fs.unlinkSync(root);
    await assert.rejects(check.getDiagnostics(), {
        message: `TypeScript could not load ${root}`
    });
    write(dir, 'project/tsconfig.json', { files: [], references: [{ path: '../external' }] });
    assert.equal((await check.getDiagnostics()).length, 2);
});

/** @param {string} directory @param {string} script */
function fakePackage(directory, script) {
    const packageJsonPath = write(directory, 'compiler/package.json', {
        name: 'typescript',
        version: '7.1.1-rc',
        bin: { tsc: './chosen-bin.cjs' }
    });
    write(directory, 'compiler/chosen-bin.cjs', script);
    return { moduleName: 'typescript', version: '7.1.1-rc', packageJsonPath };
}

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
