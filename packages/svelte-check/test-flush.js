// @ts-check
/**
 * Regression tests for truncated output (#3013, #3179) and hangs after completion (#3286).
 *
 * Usage: node test-flush.js (or bun test-flush.js)
 */

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Resolve the package's TypeScript even when Bun can auto-install a different version in /tmp.
const FIXTURE_DIR = fs.mkdtempSync(path.join(__dirname, 'svelte-check-flush-'));
const CLI = path.join(__dirname, 'dist', 'src', 'index.js');
const N_DIAGS = 1500;
const STDERR_SIZE = 2_000_000;

/** @param {number} nDiags */
function setupFixture(nDiags) {
    const refs = [];
    for (let i = 0; i < nDiags; i++) {
        refs.push(`undeclaredIdentifierNumber${i};`);
    }
    const svelte = `<script lang="ts">\n${refs.join('\n')}\n</script>\n`;
    fs.writeFileSync(path.join(FIXTURE_DIR, 'Index.svelte'), svelte);

    const tsconfig = {
        compilerOptions: {
            target: 'ESNext',
            module: 'ESNext',
            moduleResolution: 'bundler',
            strict: true,
            skipLibCheck: true
        },
        include: ['Index.svelte']
    };
    fs.writeFileSync(path.join(FIXTURE_DIR, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2));
}

/**
 * @param {number} stderrSize
 * @returns {Promise<{ code: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>}
 */
function runOnce(stderrSize) {
    return new Promise((resolve, reject) => {
        // With 2>&1 the two streams can share a socket. Ending stderr must not cut off stdout.
        const [command, ...args] =
            !stderrSize && process.platform !== 'win32'
                ? ['sh', '-c', 'exec "$@" 2>&1', 'sh', process.execPath]
                : [process.execPath];
        const child = spawn(
            command,
            [
                ...args,
                '--eval',
                `
                    // Simulate a preprocessor keeping the event loop alive after diagnostics.
                    setInterval(() => {}, 1_000);
                    if (${stderrSize}) process.stderr.write('x'.repeat(${stderrSize}));
                    require(process.argv[1]);
                `,
                CLI,
                '--workspace',
                FIXTURE_DIR,
                '--tsconfig',
                path.join(FIXTURE_DIR, 'tsconfig.json'),
                '--output',
                'machine-verbose',
                '--threshold',
                'error'
            ],
            { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }
        );

        let stdout = '';
        let stderr = '';

        // Briefly pause between chunks to keep output queued in the child.
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            child.stdout.pause();
            setTimeout(() => child.stdout.resume(), 5);
        });

        // Keep stderr backed up until diagnostics start. Windows pipe writes are synchronous,
        // so there we must read stderr immediately for the CLI to get as far as stdout.
        if (stderrSize && process.platform !== 'win32') {
            child.stderr.pause();
            child.stdout.once('data', () => setTimeout(() => child.stderr.resume(), 100));
        }
        child.stderr.on('data', (d) => {
            stderr += d.toString();
        });

        child.on('error', reject);
        child.on('close', (code, signal) => {
            resolve({ code, signal, stdout, stderr });
        });
    });
}

function testFatalExit() {
    const workspace = path.join(__dirname, 'test-success');
    const result = spawnSync(
        process.execPath,
        [
            '--eval',
            `
                setInterval(() => {}, 1_000);
                const error = console.error;
                console.error = (...args) => {
                    error(...args);
                    if (args[0] === 'svelte-check failed') {
                        // A forced exit must happen before the next event-loop turn.
                        setImmediate(() => process.exit(2));
                    }
                };
                require(process.argv[1]);
            `,
            CLI,
            '--workspace',
            workspace,
            '--tsconfig',
            path.join(workspace, 'tsconfig.json'),
            '--tsgo-experimental-api',
            '--incremental'
        ],
        { encoding: 'utf-8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, 'fatal errors must exit before the next event-loop turn');
    assert.match(result.stderr, /svelte-check failed/);
    console.log('PASS: fatal errors force exit with active handles');
}

(async () => {
    const cases = [
        { name: 'stdout drains despite active handles', expectedErrors: N_DIAGS, stderrSize: 0 },
        { name: 'stderr drains despite active handles', expectedErrors: 0, stderrSize: STDERR_SIZE }
    ];
    let failures = 0;
    try {
        for (const { name, expectedErrors, stderrSize } of cases) {
            setupFixture(expectedErrors);
            const expectedCode = expectedErrors > 0 ? 1 : 0;
            const expectedSummary = new RegExp(
                `^\\d+ COMPLETED \\d+ FILES ${expectedErrors} ERRORS \\d+ WARNINGS \\d+ FILES_WITH_PROBLEMS$`
            );
            const { code, signal, stdout, stderr } = await runOnce(stderrSize);
            const lines = stdout.split('\n').filter((l) => l.length > 0);
            const last = lines[lines.length - 1] || '';
            const errors = lines.filter((l) => /^\d+ \{"type":"ERROR",/.test(l)).length;
            const ok =
                code === expectedCode &&
                signal === null &&
                errors === expectedErrors &&
                expectedSummary.test(last) &&
                stderr.includes('x'.repeat(stderrSize));
            if (ok) {
                console.log(`PASS: ${name} (${errors} errors, exit ${code}, complete summary)`);
            } else {
                failures++;
                console.log(
                    `FAIL: ${name} — exit=${code}, signal=${signal}, errors=${errors}, stderrLength=${stderr.length}, last=${JSON.stringify(
                        last.slice(0, 120)
                    )}`
                );
                if (process.env.DEBUG_FLUSH_TEST) {
                    console.log('stderr tail:', stderr.slice(-300));
                }
            }
        }
        testFatalExit();
    } finally {
        fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
    }
    process.exitCode = failures > 0 ? 1 : 0;
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
