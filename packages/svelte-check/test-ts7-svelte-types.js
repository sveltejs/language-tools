// @ts-check
/**
 * Focused disk-patching tests. Compile just the helper into a disposable directory, independently
 * of the CLI bundle and its TS7 dependencies. All package fixtures, including real Svelte types,
 * are disposable copies; no installed dependency is patched by this test.
 *
 * Usage: node packages/svelte-check/test-ts7-svelte-types.js
 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

// Do not let pnpm's NODE_PATH resolve the tool's Svelte from an otherwise isolated fixture.
delete process.env.NODE_PATH;

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'svelte-check-ambient-types-'));
after(() => fs.rmSync(temporary, { recursive: true, force: true }));
const build = path.join(temporary, 'build');
const compile = spawnSync(
    process.execPath,
    [
        require.resolve('typescript/bin/tsc'),
        '--module',
        'Node16',
        '--moduleResolution',
        'Node16',
        '--target',
        'ES2021',
        '--strict',
        '--skipLibCheck',
        '--types',
        'node',
        '--typeRoots',
        path.dirname(
            path.dirname(
                require.resolve('@types/node/package.json', {
                    paths: [path.dirname(require.resolve('svelte-language-server/package.json'))]
                })
            )
        ),
        '--outDir',
        build,
        path.join(__dirname, 'src/ts7/svelteTypes.ts')
    ],
    { cwd: temporary, encoding: 'utf8' }
);
assert.equal(
    compile.status,
    0,
    `Could not compile svelteTypes.ts:\n${compile.stdout}${compile.stderr}`
);
const { removeSvelteAmbientDeclarations } = require(path.join(build, 'svelteTypes.js'));
const ambient =
    "declare module '*.svelte' {\n    const component: unknown;\n    export default component;\n}";
let fixtureNumber = 0;

function workspace() {
    const directory = path.join(temporary, `workspace-${++fixtureNumber}`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(directory, 'package.json'), '{"name":"test-project"}');
    return directory;
}

/** @param {string} directory @param {string} content */
function write(directory, content) {
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    fs.writeFileSync(directory, content);
}

/**
 * @param {string} directory
 * @param {string} [content]
 * @param {{ typePath?: string, json?: Record<string, unknown> }} [options]
 */
function installSvelte(
    directory,
    content = ambient,
    { typePath = 'types/index.d.ts', json = {} } = {}
) {
    const packageDirectory = path.join(directory, 'node_modules/svelte');
    const filename = path.join(packageDirectory, typePath);
    write(
        path.join(packageDirectory, 'package.json'),
        JSON.stringify({
            name: 'svelte',
            version: '5.0.0',
            types: `./${typePath}`,
            exports: {
                '.': { types: `./${typePath}`, default: './runtime.cjs' },
                './package.json': './package.json'
            },
            ...json
        })
    );
    write(path.join(packageDirectory, 'runtime.cjs'), 'module.exports = {};');
    write(filename, content);
    return filename;
}

/** @param {string} directory */
function config(directory) {
    return path.join(directory, 'tsconfig.json');
}

/** @param {string} content */
function blank(content) {
    return content.replace(/[^\r\n\u2028\u2029]/g, ' ');
}

/** @param {string} filename */
function read(filename) {
    return fs.readFileSync(filename, 'utf8');
}

/** @param {string} filename */
function assertNoTemporaryFiles(filename) {
    assert.deepEqual(fs.readdirSync(path.dirname(filename)), [path.basename(filename)]);
}

test('patches a disposable copy of the installed Svelte declarations, never the original', async () => {
    const directory = workspace();
    const installedPackage = path.dirname(require.resolve('svelte/package.json'));
    const installedTypes = path.join(installedPackage, 'types/index.d.ts');
    const installedOriginal = read(installedTypes);
    const installedStat = fs.statSync(installedTypes, { bigint: true });
    const copy = path.join(directory, 'node_modules/svelte');
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.cpSync(installedPackage, copy, { recursive: true });
    const filename = path.join(copy, 'types/index.d.ts');
    // The installed package may already have been patched by an approved CLI run, or a future
    // Svelte may omit this fallback. Add it only to our disposable copy in that case.
    const original = installedOriginal.includes("declare module '*.svelte' {")
        ? installedOriginal
        : installedOriginal + '\n' + ambient + '\n';
    fs.writeFileSync(filename, original);
    const start = original.indexOf("declare module '*.svelte' {");
    const end = original.indexOf('\n}', start) + 2;
    assert.ok(end > start);
    const expected =
        original.slice(0, start) + blank(original.slice(start, end)) + original.slice(end);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
    assert.equal(read(filename), expected);
    assert.equal(read(installedTypes), installedOriginal);
    assert.equal(fs.statSync(installedTypes, { bigint: true }).ino, installedStat.ino);
    assert.equal(fs.statSync(installedTypes, { bigint: true }).mtimeNs, installedStat.mtimeNs);
});

test('resolves every config independently, including nested installs, and deduplicates paths', async () => {
    const directory = workspace();
    const outer = installSvelte(directory);
    const nested = path.join(directory, 'packages/nested');
    write(config(nested), '{}');
    const inner = installSvelte(nested, ambient.replace('unknown', 'string'));
    const alias = path.join(temporary, `config-alias-${++fixtureNumber}`);
    fs.symlinkSync(directory, alias, 'junction');
    const patched = await removeSvelteAmbientDeclarations([
        config(directory),
        config(nested),
        config(alias),
        config(directory)
    ]);
    assert.deepEqual(patched, [outer, inner]);
    assert.equal(read(outer), blank(ambient));
    assert.equal(read(inner), blank(ambient.replace('unknown', 'string')));
});

test('finds additional Svelte installs from declaration files in the program closure', async () => {
    const directory = workspace();
    const direct = installSvelte(directory);
    const dependency = path.join(directory, 'node_modules/dependency');
    write(path.join(dependency, 'package.json'), '{"name":"dependency"}');
    const transitive = installSvelte(dependency);
    const transitiveExtra = path.join(path.dirname(transitive), 'extra.d.ts');
    write(transitiveExtra, ambient.replaceAll("'*.svelte'", '"*.svelte"'));
    const projectAmbient = path.join(directory, 'custom.d.ts');
    write(projectAmbient, ambient);
    const missing = path.join(directory, 'generated/missing.d.ts');
    assert.deepEqual(
        await removeSvelteAmbientDeclarations(
            [config(directory)],
            [projectAmbient, transitive, transitiveExtra, transitive, missing]
        ),
        [direct, transitive, transitiveExtra]
    );
    assert.equal(read(projectAmbient), ambient);
    assert.equal(read(transitive), blank(ambient));
    assert.equal(read(transitiveExtra), blank(ambient.replaceAll("'*.svelte'", '"*.svelte"')));
});

test('can identify a linked Svelte checkout from program files without any config', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const alias = path.join(directory, 'linked-types.d.ts');
    fs.symlinkSync(filename, alias);
    assert.deepEqual(await removeSvelteAmbientDeclarations([], [alias, filename]), [filename]);
    assert.ok(fs.lstatSync(alias).isSymbolicLink());
    assert.equal(read(alias), blank(ambient));
});

test('preserves custom ambient declarations, including lookalike paths and nested packages', async () => {
    const directory = workspace();
    const owned = installSvelte(directory);
    const custom = [
        path.join(directory, 'app.d.ts'),
        path.join(directory, 'node_modules/svelte2tsx/svelte-shims.d.ts'),
        path.join(directory, 'node_modules/custom/types/index.d.ts'),
        path.join(directory, 'node_modules/svelte/vendor/types/index.d.ts')
    ];
    write(path.join(directory, 'node_modules/svelte2tsx/package.json'), '{"name":"svelte2tsx"}');
    write(path.join(directory, 'node_modules/custom/package.json'), '{"name":"custom"}');
    write(path.join(directory, 'node_modules/svelte/vendor/package.json'), '{"name":"custom"}');
    for (const filename of custom) write(filename, ambient);
    const lookalike = installSvelte(path.join(directory, 'lookalike'), ambient, {
        json: { name: 'not-svelte' }
    });
    assert.deepEqual(
        await removeSvelteAmbientDeclarations([config(directory)], [...custom, lookalike]),
        [owned]
    );
    for (const filename of [...custom, lookalike]) assert.equal(read(filename), ambient);
});

test('uses package metadata rather than assuming types/index.d.ts', async () => {
    const directory = workspace();
    const filename = installSvelte(directory, ambient, {
        typePath: 'declarations/public.d.mts',
        json: {
            types: undefined,
            exports: {
                '.': {
                    types: { default: './declarations/public.d.mts' },
                    default: './runtime.cjs'
                },
                './package.json': './package.json'
            }
        }
    });
    const unrelated = path.join(directory, 'node_modules/svelte/types/index.d.ts');
    write(unrelated, ambient);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
    assert.equal(read(filename), blank(ambient));
    assert.equal(read(unrelated), ambient);
});

test('resolves a Svelte package which does not export its package.json', async () => {
    const directory = workspace();
    const filename = installSvelte(directory, ambient, {
        json: { exports: { '.': { types: './types/index.d.ts', default: './runtime.cjs' } } }
    });
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
    assert.equal(read(filename), blank(ambient));
});

test('lexically matches whole declarations and preserves comments, other modules and offsets', async () => {
    const directory = workspace();
    const block = [
        'declare /* declare */ module /* trivia */ "*.svelte" /* declare */ {',
        '    // } unmatched braces and "quotes" in comments',
        '    /* } { */',
        '    type Nested = { props: { id: string }; on(event: "}"): void };',
        '    type Template<T extends string> = `raw { } ${T | `nested${"{"}`} }`;',
        String.raw`    type Quoted = "escaped \" }";`,
        '    type Unicode = "😀";',
        '    export default function Component(props: Nested): { value: string };',
        '}'
    ].join('\r\n');
    const prefix = [
        "\ufeff// declare module '*.svelte' { do not touch this comment }",
        '/* declare module "*.svelte" { do not touch this comment either } */',
        'declare module "svelte" { type Sample = "declare module \'*.svelte\' { }"; }'
    ].join('\r\n');
    const suffix = [
        '\u2028declare namespace Example {',
        "    declare module '*.svelte' { const nested: true; }",
        '}',
        'declare module "*.other" { const untouched: true; }',
        'declare const after: "😀";\u2029'
    ].join('\r\n');
    // The real Svelte package also concatenates two declarations without a newline.
    const original = prefix + block + '\r\n' + ambient + suffix;
    const filename = installSvelte(directory, original);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
    const updated = read(filename);
    assert.equal(updated, prefix + blank(block) + '\r\n' + blank(ambient) + suffix);
    assert.equal(updated.length, original.length);
    assert.deepEqual(
        [...updated.matchAll(/[\r\n\u2028\u2029]/g)].map((match) => match.index),
        [...original.matchAll(/[\r\n\u2028\u2029]/g)].map((match) => match.index)
    );
    assert.equal(updated.indexOf('declare const after'), original.indexOf('declare const after'));
});

test('does not rewrite files when absent or on subsequent invocations', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
    fs.utimesSync(filename, 0, 0);
    const before = fs.statSync(filename, { bigint: true });
    const originalOpen = fs.promises.open;
    let opens = 0;
    fs.promises.open = async (...args) => {
        opens++;
        return originalOpen(...args);
    };
    try {
        assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), []);
        const noDeclaration = '/* empty types */\r\ndeclare module "svelte" {}\r\n';
        fs.writeFileSync(filename, noDeclaration);
        fs.utimesSync(filename, 0, 0);
        const absentBefore = fs.statSync(filename, { bigint: true });
        assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), []);
        assert.equal(read(filename), noDeclaration);
        assert.equal(fs.statSync(filename, { bigint: true }).mtimeNs, absentBefore.mtimeNs);
        assert.equal(fs.statSync(filename, { bigint: true }).ino, before.ino);
        assert.equal(opens, 0);
    } finally {
        fs.promises.open = originalOpen;
    }
});

test('returns no patches when Svelte is not installed; custom ambient modules stay untouched', async () => {
    const directory = workspace();
    const filename = path.join(directory, 'ambient.d.ts');
    write(filename, ambient);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)], [filename]), []);
    assert.equal(read(filename), ambient);
});

test('atomically replaces the file, preserves permissions and does not truncate hardlinks', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    fs.chmodSync(filename, 0o640);
    const hardlink = path.join(directory, 'store-copy.d.ts');
    fs.linkSync(filename, hardlink);
    const originalStat = fs.statSync(filename);
    assert.equal(originalStat.ino, fs.statSync(hardlink).ino);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
    assert.equal(read(filename), blank(ambient));
    assert.equal(read(hardlink), ambient);
    assert.notEqual(fs.statSync(filename).ino, originalStat.ino);
    assert.equal(fs.statSync(filename).mode & 0o777, 0o640);
    assertNoTemporaryFiles(filename);
});

test('keeps declaration symlinks and patches only their canonical Svelte-owned target', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const target = path.join(path.dirname(filename), 'actual.d.ts');
    fs.renameSync(filename, target);
    fs.symlinkSync(target, filename);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)], [filename]), [
        target
    ]);
    assert.ok(fs.lstatSync(filename).isSymbolicLink());
    assert.equal(read(filename), blank(ambient));
});

test('never follows a Svelte declaration symlink into a custom project declaration', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const custom = path.join(directory, 'custom.d.ts');
    write(custom, ambient);
    fs.unlinkSync(filename);
    fs.symlinkSync(custom, filename);
    assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)], [filename]), []);
    assert.equal(read(custom), ambient);
    assert.ok(fs.lstatSync(filename).isSymbolicLink());
});

test('reports malformed matching declarations without touching the original', async () => {
    const directory = workspace();
    const original = "declare module '*.svelte' {\n    type Props = { id: string };\n";
    const filename = installSvelte(directory, original);
    await assert.rejects(removeSvelteAmbientDeclarations([config(directory)]), (error) => {
        assert.match(String(error), /Unterminated declare module/);
        assert.ok(String(error).includes(filename));
        return true;
    });
    assert.equal(read(filename), original);
    assertNoTemporaryFiles(filename);
});

test('reports rename failures, keeps the original intact and cleans up the temporary file', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const originalRename = fs.promises.rename;
    fs.promises.rename = async () => {
        throw Object.assign(new Error('simulated permission denied'), { code: 'EACCES' });
    };
    try {
        await assert.rejects(removeSvelteAmbientDeclarations([config(directory)]), (error) => {
            assert.ok(String(error).includes(filename));
            assert.match(String(error), /simulated permission denied/);
            return true;
        });
        assert.equal(read(filename), ambient);
        assertNoTemporaryFiles(filename);
    } finally {
        fs.promises.rename = originalRename;
    }
});

test('reports inability to create the replacement without attempting to truncate the original', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const originalOpen = fs.promises.open;
    fs.promises.open = async (file, flags) => {
        assert.equal(flags, 'wx');
        assert.notEqual(file, filename);
        throw Object.assign(new Error('read-only package directory'), { code: 'EACCES' });
    };
    try {
        await assert.rejects(removeSvelteAmbientDeclarations([config(directory)]), (error) => {
            assert.ok(String(error).includes(filename));
            assert.match(String(error), /read-only package directory/);
            return true;
        });
        assert.equal(read(filename), ambient);
        assertNoTemporaryFiles(filename);
    } finally {
        fs.promises.open = originalOpen;
    }
});

test('does not overwrite an intervening edit while preparing the atomic replacement', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const originalRead = fs.promises.readFile;
    let reads = 0;
    const edited = '/* another writer changed this file */\n' + ambient;
    fs.promises.readFile = async (...args) => {
        if (args[0] === filename && ++reads === 2) fs.writeFileSync(filename, edited);
        return originalRead(...args);
    };
    try {
        await assert.rejects(
            removeSvelteAmbientDeclarations([config(directory)]),
            /file changed while preparing its replacement/
        );
        assert.equal(read(filename), edited);
        assertNoTemporaryFiles(filename);
    } finally {
        fs.promises.readFile = originalRead;
    }
});

test('recognizes another checker completing the same replacement', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const originalRead = fs.promises.readFile;
    let reads = 0;
    fs.promises.readFile = async (...args) => {
        if (args[0] === filename && ++reads === 2) fs.writeFileSync(filename, blank(ambient));
        return originalRead(...args);
    };
    try {
        assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), []);
        assert.equal(read(filename), blank(ambient));
        assertNoTemporaryFiles(filename);
    } finally {
        fs.promises.readFile = originalRead;
    }
});

test('does not load a TypeScript compiler API or Svelte compiler', async () => {
    const directory = workspace();
    const filename = installSvelte(directory);
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function (name, ...args) {
        assert.doesNotMatch(name, /^(?:typescript|@typescript\/native|svelte\/compiler)(?:\/|$)/);
        return originalLoad.call(this, name, ...args);
    };
    try {
        assert.deepEqual(await removeSvelteAmbientDeclarations([config(directory)]), [filename]);
        assert.equal(read(filename), blank(ambient));
    } finally {
        Module._load = originalLoad;
    }
});
