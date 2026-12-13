// The Svelte config of a project and what the mapper tells TS about it (`src/svelte-config.ts`)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getWatchedFiles, loadProjectSvelteConfig } from '../dist/svelte-config.js';
import { createProject, writeFile } from './utils.mjs';

const pkg = JSON.stringify({ type: 'module' });

describe('loadProjectSvelteConfig', () => {
    it('without a Svelte config: no options, and the candidates up to the root are watched', async () => {
        const dir = createProject({}, { 'package.json': pkg });
        const config = await loadProjectSvelteConfig(dir);
        assert.deepEqual(config.compilerOptions, {});
        assert.equal(config.configFilePath, undefined);
        assert.ok(config.watchedFiles.includes(path.join(dir, 'svelte.config.js')));
        assert.ok(config.watchedFiles.includes(path.join(dir, 'vite.config.ts')));
        assert.ok(
            config.watchedFiles.includes(path.join(path.parse(dir).root, 'svelte.config.js'))
        );
    });

    it('reads the config as it is on disk now, also after it changed', async () => {
        const dir = createProject({}, { 'package.json': pkg });
        const configFile = path.join(dir, 'svelte.config.js');
        writeFile(configFile, "export default { compilerOptions: { namespace: 'foreign' } };");
        const first = await loadProjectSvelteConfig(dir);
        assert.equal(first.compilerOptions.namespace, 'foreign');
        assert.equal(first.configFilePath, configFile);

        // Node caches ES modules: the config must be imported again under another URL
        writeFile(configFile, 'export default { compilerOptions: { accessors: true } };');
        fs.utimesSync(configFile, new Date(), new Date(Date.now() + 5000));
        const second = await loadProjectSvelteConfig(dir);
        assert.deepEqual(second.compilerOptions, { accessors: true });
        assert.notEqual(second.identity, first.identity);

        // unchanged: same identity, so TS keeps its transforms
        const third = await loadProjectSvelteConfig(dir);
        assert.equal(third.identity, second.identity);
    });

    it('finds the config in a parent directory, and watches the ones that would take precedence', async () => {
        const dir = createProject({}, { 'package.json': pkg, 'app/tsconfig.json': '{}' });
        writeFile(path.join(dir, 'svelte.config.js'), 'export default { compilerOptions: {} };');
        const config = await loadProjectSvelteConfig(path.join(dir, 'app'));
        assert.equal(config.configFilePath, path.join(dir, 'svelte.config.js'));
        assert.ok(config.watchedFiles.includes(path.join(dir, 'app', 'svelte.config.js')));
        assert.ok(config.watchedFiles.includes(path.join(dir, 'svelte.config.js')));
        assert.ok(!config.watchedFiles.includes(path.join(path.dirname(dir), 'svelte.config.js')));
    });

    it('uses the explicit config of svelte-check --config instead, and only watches that', async () => {
        const dir = createProject({}, { 'package.json': pkg, 'app/tsconfig.json': '{}' });
        writeFile(
            path.join(dir, 'app', 'svelte.config.js'),
            "export default { compilerOptions: { namespace: 'foreign' } };"
        );
        const explicit = path.join(dir, 'custom.config.js');
        writeFile(explicit, 'export default { compilerOptions: { accessors: true } };');
        const config = await loadProjectSvelteConfig(path.join(dir, 'app'), {
            SVELTE_TS_CONTENT_MAPPER_CONFIG: explicit
        });
        assert.deepEqual(config.compilerOptions, { accessors: true });
        assert.equal(config.configFilePath, explicit);
        assert.deepEqual(config.watchedFiles, [explicit]);
    });
});

describe('loadProjectSvelteConfig: --config directory scope', () => {
    function setup(files = {}) {
        const dir = createProject(
            {},
            {
                'package.json': pkg,
                'scope/tsconfig.json': '{}',
                ...files
            }
        );
        const explicit = path.join(dir, 'scope/custom.config.js');
        writeFile(explicit, 'export default { compilerOptions: { accessors: true } };');
        return { dir, explicit, env: { SVELTE_TS_CONTENT_MAPPER_CONFIG: explicit } };
    }

    it('uses only the explicit config in its directory and descendants, ignoring nearer configs', async () => {
        const { dir, explicit, env } = setup({
            'svelte.config.js': 'export default { compilerOptions: { accessors: false } };',
            'scope/svelte.config.js': 'export default { compilerOptions: { accessors: false } };',
            'scope/app/svelte.config.js':
                'export default { compilerOptions: { accessors: false } };',
            'scope/app/vite.config.js': "throw new Error('discovery must not run');"
        });
        for (const subdir of ['scope', 'scope/app', 'scope/app/nested']) {
            const project = path.join(dir, subdir);
            fs.mkdirSync(project, { recursive: true });
            const config = await loadProjectSvelteConfig(project, env);
            assert.deepEqual(config.compilerOptions, { accessors: true }, subdir);
            assert.equal(config.configFilePath, explicit, subdir);
            assert.deepEqual(config.watchedFiles, [explicit], subdir);
        }
    });

    it('outside the subtree discovers its own or ancestor config, or uses defaults without a fallback', async () => {
        for (const [subdir, discovered] of [
            ['outside/app', 'outside/app/svelte.config.js'],
            ['outside/app', 'outside/svelte.config.js'],
            ['outside/app', undefined],
            ['.', 'svelte.config.js'],
            ['.', undefined]
        ]) {
            const { dir, explicit, env } = setup(
                discovered
                    ? { [discovered]: 'export default { compilerOptions: { accessors: false } };' }
                    : {}
            );
            const project = path.join(dir, subdir);
            fs.mkdirSync(project, { recursive: true });
            const config = await loadProjectSvelteConfig(project, env);
            assert.deepEqual(config, await loadProjectSvelteConfig(project, {}));
            assert.deepEqual(config.compilerOptions, discovered ? { accessors: false } : {});
            assert.equal(
                config.configFilePath,
                discovered ? path.join(dir, discovered) : undefined
            );
            assert.ok(!config.watchedFiles.includes(explicit));
            assert.ok(config.watchedFiles.includes(path.join(project, 'svelte.config.js')));
            if (!discovered) {
                assert.ok(
                    config.watchedFiles.includes(
                        path.join(path.parse(project).root, 'svelte.config.js')
                    )
                );
            }
        }
    });

    it('does not confuse a sibling directory sharing the scope prefix with a descendant', async () => {
        const { dir, explicit, env } = setup({
            'scope-sibling/svelte.config.js':
                'export default { compilerOptions: { accessors: false } };'
        });
        const project = path.join(dir, 'scope-sibling');
        const config = await loadProjectSvelteConfig(project, env);
        assert.deepEqual(config.compilerOptions, { accessors: false });
        assert.equal(config.configFilePath, path.join(project, 'svelte.config.js'));
        assert.deepEqual(config, await loadProjectSvelteConfig(project, {}));
        assert.ok(!config.watchedFiles.includes(explicit));
    });

    it('normalizes relative paths and dot segments before checking the subtree boundary', async () => {
        const { dir, explicit } = setup({
            'outside/svelte.config.js': 'export default { compilerOptions: { accessors: false } };'
        });
        const env = {
            SVELTE_TS_CONTENT_MAPPER_CONFIG:
                path.relative(process.cwd(), path.dirname(explicit)) +
                '/unused/.././custom.config.js'
        };
        const config = await loadProjectSvelteConfig(
            path.relative(process.cwd(), dir) + '/scope/../scope/./app/..',
            env
        );
        assert.deepEqual(config.compilerOptions, { accessors: true });
        assert.equal(config.configFilePath, explicit);
        assert.deepEqual(config.watchedFiles, [explicit]);

        const outside = await loadProjectSvelteConfig(dir + '/scope/../outside', env);
        assert.deepEqual(outside, await loadProjectSvelteConfig(path.join(dir, 'outside'), {}));
        assert.ok(!outside.watchedFiles.includes(explicit));
    });

    it('reloads edits to the explicit config and changes identity even when options stay the same', async () => {
        const { dir, explicit, env } = setup();
        const load = () => loadProjectSvelteConfig(path.join(dir, 'scope'), env);
        const first = await load();
        writeFile(explicit, 'export default { compilerOptions: { accessors: false } };');
        const second = await load();
        assert.deepEqual(second.compilerOptions, { accessors: false });
        assert.notEqual(second.identity, first.identity);
        assert.deepEqual(second.watchedFiles, [explicit]);

        writeFile(
            explicit,
            '// changed comment\nexport default { compilerOptions: { accessors: false } };'
        );
        const third = await load();
        assert.deepEqual(third.compilerOptions, second.compilerOptions);
        assert.notEqual(third.identity, second.identity);
        assert.equal((await load()).identity, third.identity);
    });

    it('ignores creation, edits and removal of nearer configs inside the scope', async () => {
        const { dir, env } = setup({ 'scope/app/tsconfig.json': '{}' });
        const project = path.join(dir, 'scope/app');
        const nearer = path.join(project, 'svelte.config.js');
        const first = await loadProjectSvelteConfig(project, env);
        for (const contents of [
            'export default { compilerOptions: { accessors: false } };',
            'export default { compilerOptions: { namespace: "foreign" } };',
            undefined
        ]) {
            if (contents) {
                writeFile(nearer, contents);
            } else {
                fs.rmSync(nearer);
            }
            assert.deepEqual(await loadProjectSvelteConfig(project, env), first);
        }
    });

    it('outside the scope tracks normal discovery overrides and removal', async () => {
        const { dir, explicit, env } = setup({
            'outside/app/tsconfig.json': '{}',
            'outside/svelte.config.js': 'export default { compilerOptions: { accessors: false } };'
        });
        const project = path.join(dir, 'outside/app');
        const nearer = path.join(project, 'svelte.config.js');
        const load = () => loadProjectSvelteConfig(project, env);
        const first = await load();
        assert.equal(first.configFilePath, path.join(dir, 'outside/svelte.config.js'));
        assert.ok(first.watchedFiles.includes(nearer));
        assert.ok(!first.watchedFiles.includes(explicit));

        writeFile(nearer, 'export default { compilerOptions: { namespace: "nearer" } };');
        const second = await load();
        assert.equal(second.configFilePath, nearer);
        assert.deepEqual(second.compilerOptions, { namespace: 'nearer' });
        assert.notEqual(second.identity, first.identity);
        assert.ok(!second.watchedFiles.includes(first.configFilePath));
        assert.ok(!second.watchedFiles.includes(explicit));

        fs.rmSync(nearer);
        assert.deepEqual(await load(), first);
    });

    it('includes a selected nonstandard config path in watched files exactly once', () => {
        const { dir, explicit } = setup();
        const watched = getWatchedFiles(path.join(dir, 'scope/app'), explicit);
        assert.equal(watched.filter((file) => file === explicit).length, 1);
        assert.ok(watched.includes(path.join(dir, 'scope/app/svelte.config.js')));
        assert.ok(!watched.includes(path.join(dir, 'svelte.config.js')));
    });
});

describe('loadProjectSvelteConfig: reloading', () => {
    /** Writes `file` and moves its mtime on, so that a rewrite within the same tick is a change, too */
    let tick = 0;
    function rewrite(file, content) {
        writeFile(file, content);
        const time = new Date(Date.now() + ++tick * 1000);
        fs.utimesSync(file, time, time);
    }

    it('reloads CommonJS configs', async () => {
        const dir = createProject({}, { 'package.json': '{}' });
        const configFile = path.join(dir, 'svelte.config.cjs');
        rewrite(configFile, 'module.exports = { compilerOptions: { accessors: false } };');
        const first = await loadProjectSvelteConfig(dir);
        rewrite(configFile, 'module.exports = { compilerOptions: { accessors: true } };');
        const second = await loadProjectSvelteConfig(dir);
        assert.deepEqual(first.compilerOptions, { accessors: false });
        assert.deepEqual(second.compilerOptions, { accessors: true });
        assert.notEqual(second.identity, first.identity);
    });

    it('recovers from a config that failed to load (default options meanwhile)', async () => {
        const dir = createProject({}, { 'package.json': pkg });
        const configFile = path.join(dir, 'svelte.config.js');
        rewrite(configFile, "throw new Error('not ready');\nexport default {};");
        assert.deepEqual((await loadProjectSvelteConfig(dir)).compilerOptions, {});

        rewrite(configFile, 'export default { compilerOptions: { accessors: true } };');
        assert.deepEqual((await loadProjectSvelteConfig(dir)).compilerOptions, { accessors: true });

        rewrite(configFile, "throw new Error('broken again');\nexport default {};");
        assert.deepEqual((await loadProjectSvelteConfig(dir)).compilerOptions, {});
    });

    it('changes the identity with any edit of a config file, also one the options come out the same of', async () => {
        const dir = createProject({}, { 'package.json': pkg });
        const configFile = path.join(dir, 'svelte.config.js');
        rewrite(
            configFile,
            'const enabled = false;\nexport default { compilerOptions: { accessors: enabled } };'
        );
        const first = await loadProjectSvelteConfig(dir);
        rewrite(
            configFile,
            '// a comment\nconst enabled = false;\nexport default { compilerOptions: { accessors: enabled } };'
        );
        const second = await loadProjectSvelteConfig(dir);
        assert.deepEqual(second.compilerOptions, first.compilerOptions);
        assert.notEqual(second.identity, first.identity);
        // and unchanged files: same identity
        assert.equal((await loadProjectSvelteConfig(dir)).identity, second.identity);
    });

    it('evaluates an unchanged config only once (ES module and CommonJS)', async () => {
        for (const [name, pkgJson, exportDefault] of [
            ['svelte.config.js', pkg, 'export default'],
            ['svelte.config.cjs', '{}', 'module.exports =']
        ]) {
            const dir = createProject({}, { 'package.json': pkgJson });
            const counter = path.join(dir, 'evaluations.txt');
            rewrite(
                path.join(dir, name),
                `require_or_import;\n${exportDefault} { compilerOptions: { accessors: true } };`.replace(
                    'require_or_import',
                    name.endsWith('.cjs')
                        ? `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x')`
                        : `(await import('node:fs')).appendFileSync(${JSON.stringify(counter)}, 'x')`
                )
            );
            const first = await loadProjectSvelteConfig(dir);
            const second = await loadProjectSvelteConfig(dir);
            assert.deepEqual(second.compilerOptions, { accessors: true }, name);
            assert.equal(second.identity, first.identity, name);
            assert.equal(fs.readFileSync(counter, 'utf-8'), 'x', name);
        }
    });
});
