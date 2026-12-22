import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { loadConfig } from '../dist/src/index.js';

function project(t) {
    const root = mkdtempSync(join(tmpdir(), 'load-config-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const a = join(root, 'a');
    const b = join(root, 'b');
    mkdirSync(a);
    mkdirSync(b);
    // Unlike module imports, Vite evaluates the config on each resolveConfig call.
    const vite = join(root, 'node_modules/vite');
    mkdirSync(vite, { recursive: true });
    writeFileSync(join(vite, 'package.json'), '{"type":"module","main":"index.js"}');
    writeFileSync(
        join(vite, 'index.js'),
        `
        let count = 0;
        export function resolveConfig() {
            return { plugins: [{ name: 'vite-plugin-svelte:config', api: { options: { count: ++count } } }] };
        }
    `
    );
    writeFileSync(join(root, 'vite.config.js'), '');
    return { root, a, b };
}

it('does not reuse an ancestor or a local miss across traversal modes', async (t) => {
    const { root, a, b } = project(t);
    const config = join(root, 'vite.config.js');
    assert.equal((await loadConfig(a)).configFilePath, config);
    assert.equal(await loadConfig(a, { traverse: false }), undefined);
    assert.equal(await loadConfig(b, { traverse: false }), undefined);
    assert.equal((await loadConfig(b)).configFilePath, config);
});

it('shares an in-flight lookup across siblings, unless bypassed or cleared', async (t) => {
    const { root, a, b } = project(t);
    const [first, second] = await Promise.all([loadConfig(a), loadConfig(b)]);
    assert.equal(first.config.count, 1);
    assert.equal(second.config.count, 1);
    assert.equal((await loadConfig(root, { version: 'changed' })).config.count, 2);
    assert.equal((await loadConfig(b)).config.count, 1);
    assert.equal((await loadConfig(a, { clearCache: true })).config.count, 3);
});
