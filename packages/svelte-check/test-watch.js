const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');

async function testWatch() {
    const cwd = mkdtempSync(path.join(__dirname, 'svelte-check-watch-'));
    writeFileSync(path.join(cwd, '.gitignore'), 'ignored.svelte');
    writeFileSync(path.join(cwd, 'ignored.svelte'), '<p>{</p>');
    writeFileSync(path.join(cwd, 'not-selected.svelte'), '<p>{</p>');
    const child = spawn(
        process.execPath,
        [
            path.join(__dirname, 'bin/svelte-check'),
            '--watch',
            '--output',
            'machine',
            '{ignored,[0-9]}.svelte',
            'src/**/*.svelte'
        ],
        {
            cwd,
            stdio: ['ignore', 'pipe', 'inherit'],
            timeout: 20000
        }
    );
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function report(expected) {
        for (;;) {
            const { value, done } = await lines.next();
            assert.ok(!done, `Watch ended before ${expected}`);
            if (value.includes(' COMPLETED ')) {
                assert.ok(value.includes(` COMPLETED ${expected} `), value);
                return;
            }
        }
    }
    try {
        await report('0 FILES');
        for (let i = 0; i < 10; i++) {
            writeFileSync(path.join(cwd, `${i}.svelte`), '<img src="x">');
        }
        await report('10 FILES 0 ERRORS 10 WARNINGS');
        writeFileSync(path.join(cwd, '0.tmp'), '<p>ok</p>');
        renameSync(path.join(cwd, '0.tmp'), path.join(cwd, '0.svelte'));
        await report('10 FILES 0 ERRORS 9 WARNINGS');
        // The first report for a batch must not retain the deleted file's diagnostics.
        rmSync(path.join(cwd, '1.svelte'));
        writeFileSync(path.join(cwd, '0.svelte'), '<p>updated</p>');
        await report('9 FILES 0 ERRORS 8 WARNINGS');

        // Moving a directory need not produce events for the files inside it.
        const dir = path.join(cwd, 'src');
        const other = path.join(cwd, 'other');
        mkdirSync(other);
        writeFileSync(path.join(other, 'Child.svelte'), '<p>{</p>');
        renameSync(other, dir);
        await report('10 FILES 1 ERRORS 8 WARNINGS');
        renameSync(dir, other);
        await report('9 FILES 0 ERRORS 8 WARNINGS');
    } finally {
        child.kill();
        rmSync(cwd, { recursive: true, force: true });
    }
}

testWatch().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
