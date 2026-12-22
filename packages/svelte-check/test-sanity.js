const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const workspace = mkdtempSync(path.join(__dirname, 'svelte-check-test-'));
function run(status, ...args) {
    const result = spawnSync(
        process.execPath,
        [path.join(__dirname, 'bin/svelte-check'), ...args],
        { cwd: workspace, encoding: 'utf8', env: { ...process.env, CLAUDECODE: '0' } }
    );
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr + result.stdout);
    return result.stdout;
}

function check(status, ...args) {
    return run(status, '--output', 'machine-verbose', ...args);
}

try {
    const component = path.join(workspace, 'App.svelte');
    writeFileSync(component, `<script lang="ts">let x: number = 'wrong';</script>{x}`);
    writeFileSync(path.join(workspace, 'tsconfig.json'), 'not JSON');
    writeFileSync(path.join(workspace, 'index.ts'), 'invalid typescript');
    assert.match(check(0), /COMPLETED 1 FILES 0 ERRORS 0 WARNINGS/);
    // Vite reads tsconfig.json when bundling the custom config tested below.
    rmSync(path.join(workspace, 'tsconfig.json'));

    writeFileSync(component, '<img src="photo.png"><style>img { coloor: red }</style>');
    const output = check(1, '--fail-on-warnings');
    assert.match(output, /a11y_missing_attribute/);
    assert.match(output, /unknownProperties/);
    assert.match(check(0, '--diagnostic-sources', 'css'), /0 ERRORS 1 WARNINGS/);
    assert.match(
        check(1, '--compiler-warnings', 'a11y_missing_attribute:error'),
        /1 ERRORS 1 WARNINGS/
    );

    // Identical warnings share one explanation, not one location. Errors come first.
    const other = path.join(workspace, 'Other.svelte');
    writeFileSync(other, '<img src="one">\n<img src="two">');
    const human = run(1, '--no-color', '--compiler-warnings', 'a11y_missing_attribute:error');
    assert.match(human, /^3 errors  https:\/\/svelte.dev\/e\/a11y_missing_attribute\n/);
    assert.equal(human.match(/alt attribute/g)?.length, 1);
    assert.match(human, /\n  App.svelte:1:1\n    <img src="photo.png">/);
    assert.match(human, /\n  Other.svelte:1:1\n/);
    assert.match(human, /\n  Other.svelte:2:1\n/);
    assert.match(human, /1 warning  css\/unknownProperties/);
    assert.match(human, /3 errors, 1 warning in 2 files/);
    const compact = run(0, '--no-color', 'Other.svelte');
    assert.match(compact, /\n  Other.svelte:1:1\n  Other.svelte:2:1\n/);
    assert.doesNotMatch(compact, /src="one"/);
    assert.match(run(0, '--output', 'human-verbose', 'Other.svelte'), /src="one"/);
    rmSync(other);

    writeFileSync(component, '<script lang="ts">let a: number = 1;</script>{#if true}<div>{/if}');
    assert.match(check(1), /block_unexpected_close/);
    writeFileSync(component, '<style lang="css">.unused { color:red }</style>');
    assert.match(check(0), /css_unused_selector/);

    const nested = path.join(workspace, 'nested');
    mkdirSync(nested);
    writeFileSync(
        path.join(nested, 'svelte.config.cjs'),
        'module.exports = { compilerOptions: { runes: true } }'
    );
    writeFileSync(path.join(nested, 'Child.svelte'), '<script>export let prop;</script>{prop}');
    assert.match(check(1), /legacy_export_invalid/);
    assert.match(check(0, workspace + path.sep, '--ignore', 'nested,'), /COMPLETED 1 FILES/);

    const route = path.join(workspace, 'src', '[id]');
    mkdirSync(route, { recursive: true });
    const page = path.join(route, '+page.svelte');
    writeFileSync(page, '<p>OK</p>');
    writeFileSync(path.join(route, 'Generated.svelte'), '<p>{</p>');
    writeFileSync(path.join(workspace, '.gitignore'), 'nested/\nsrc/**/*.svelte\n');
    writeFileSync(path.join(route, '.gitignore'), '\uFEFF!+page.svelte\n');
    assert.match(check(0), /COMPLETED 2 FILES/);
    assert.match(check(0, page), /COMPLETED 1 FILES/);
    assert.match(check(0, 'src/**/*.svelte'), /COMPLETED 1 FILES/);
    assert.match(check(0, 'src/**'), /COMPLETED 1 FILES/);
    assert.match(check(0, '{,**}/+page.svelte'), /COMPLETED 1 FILES/);
    assert.match(check(0, 'src', page, '*.svelte'), /COMPLETED 2 FILES/);

    // A nested negation can re-include a directory, but not a file under an excluded parent.
    rmSync(path.join(route, '.gitignore'));
    writeFileSync(path.join(workspace, '.gitignore'), 'nested/\nsrc/*\n');
    writeFileSync(path.join(nested, '.gitignore'), '!Child.svelte\n');
    writeFileSync(path.join(workspace, 'src', '.gitignore'), '!*/\nGenerated.svelte\n');
    assert.match(check(0, 'src', 'nested/Child.svelte'), /COMPLETED 1 FILES/);

    writeFileSync(
        path.join(workspace, 'custom.mjs'),
        `export default { preprocess: { markup() { throw '\\x1b[31mMarkup failed\\x1b[0m' } } }`
    );
    assert.match(check(1, '--config', 'custom.mjs', '--threshold', 'error'), /Markup failed/);
    const failure = run(1, '--no-color', '--config', 'custom.mjs', 'App.svelte');
    assert.match(failure, /\nMarkup failed\n  App.svelte\n/);
} finally {
    rmSync(workspace, { recursive: true, force: true });
}
