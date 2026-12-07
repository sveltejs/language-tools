import assert from 'assert';
import { SvelteCheckTs7 } from '../../src/svelte-check-ts7/SvelteCheckTs7';
import {
    MAX_SPECULATIVE_FILES,
    MAX_SPECULATIVE_MS,
    SpeculativeDiagnosticsBudget
} from '../../src/svelte-check-ts7/speculation';

interface RunState {
    speculativeBudget: SpeculativeDiagnosticsBudget;
    svelteFilesToCheck?: Map<string, Set<unknown>>;
}

function setup(onCheck?: (file: string) => void | Promise<void>, sources = ['svelte']) {
    const checked: string[] = [];
    const opened: string[] = [];
    const group = {
        diagnostics: new Map<string, Promise<never[]>>(),
        pluginHost: {
            async getDiagnostics({ uri }: { uri: string }) {
                checked.push(uri);
                await onCheck?.(uri);
                return [];
            }
        }
    };
    // Exercise the real scheduling loop without starting TS7, loading configs, or compiling files.
    const checker = Object.create(SvelteCheckTs7.prototype);
    checker.options = {};
    checker.sources = new Set(sources);
    checker.getDocument = (_group: unknown, file: string) => {
        opened.push(file);
        return { uri: file };
    };
    const run = (files: string[], state: RunState) =>
        checker.runSvelteDiagnostics(
            files.map((file) => ({ file, group })),
            state
        ) as Promise<void>;
    return { group, checked, opened, run };
}

const files = (count: number) =>
    Array.from({ length: count }, (_, i) => `/project/File${i}.svelte`);

describe('TS7 speculative Svelte diagnostics', () => {
    it('caps the number of speculative files independently of their speed', () => {
        const budget = new SpeculativeDiagnosticsBudget(() => 0);
        for (let i = 0; i < MAX_SPECULATIVE_FILES; i++) {
            assert.strictEqual(budget.tryStartFile(), true);
        }
        assert.strictEqual(budget.tryStartFile(), false);
        assert.strictEqual(budget.tryStartFile(), false);
    });

    it('stops at the elapsed-time budget between files', () => {
        let now = 0;
        const budget = new SpeculativeDiagnosticsBudget(() => now);
        assert.strictEqual(budget.tryStartFile(), true);
        now = MAX_SPECULATIVE_MS - 1;
        assert.strictEqual(budget.tryStartFile(), true);
        now = MAX_SPECULATIVE_MS;
        assert.strictEqual(budget.tryStartFile(), false);
    });

    it('starts its clock on the first file, not while discovery/config loading is pending', () => {
        let now = 0;
        const budget = new SpeculativeDiagnosticsBudget(() => now);
        now += MAX_SPECULATIVE_MS * 10;
        assert.strictEqual(budget.tryStartFile(), true);
    });

    it('does not spend the file budget on cached diagnostics or open their documents again', async () => {
        const fixture = setup();
        const cached = ['/project/Cached.svelte'];
        fixture.group.diagnostics.set(cached[0], Promise.resolve([]));
        const state = { speculativeBudget: new SpeculativeDiagnosticsBudget(() => 0) };
        await fixture.run([...cached, ...files(MAX_SPECULATIVE_FILES + 2)], state);
        assert.strictEqual(fixture.checked.length, MAX_SPECULATIVE_FILES);
        assert.deepStrictEqual(fixture.opened, fixture.checked);
        assert.ok(!fixture.checked.includes(cached[0]));
    });

    it('resumes every actual program file after the speculative budget is exhausted', async () => {
        const fixture = setup();
        const required = [...files(MAX_SPECULATIVE_FILES * 2), '/outside/Imported.svelte'];
        const state: RunState = {
            speculativeBudget: new SpeculativeDiagnosticsBudget(() => 0)
        };
        await fixture.run(required, state);
        assert.strictEqual(fixture.checked.length, MAX_SPECULATIVE_FILES);

        state.svelteFilesToCheck = new Map(
            required.map((file) => [file, new Set([fixture.group])])
        );
        await fixture.run([...required, '/project/Excluded.svelte'], state);
        assert.deepStrictEqual(fixture.checked, required);
        assert.strictEqual(new Set(fixture.checked).size, required.length);
        assert.ok(fixture.group.diagnostics.has('/outside/Imported.svelte'));
    });

    it('stops only speculative work after a slow in-flight file, then checks all required files', async () => {
        let now = 0;
        const fixture = setup(() => {
            now += MAX_SPECULATIVE_MS;
        });
        const state: RunState = {
            speculativeBudget: new SpeculativeDiagnosticsBudget(() => now)
        };
        const required = files(3);
        await fixture.run(required, state);
        assert.deepStrictEqual(fixture.checked, required.slice(0, 1));
        state.svelteFilesToCheck = new Map(
            required.map((file) => [file, new Set([fixture.group])])
        );
        await fixture.run(required, state);
        assert.deepStrictEqual(fixture.checked, required);
    });

    it('uses actual membership/config groups as soon as discovery finishes during the early loop', async () => {
        let now = 0;
        const required = files(3);
        const otherGroup = {};
        let state: RunState;
        const fixture = setup(() => {
            now += MAX_SPECULATIVE_MS;
            state.svelteFilesToCheck = new Map([
                [required[0], new Set([fixture.group])],
                [required[1], new Set([otherGroup])],
                [required[2], new Set([fixture.group])]
            ]);
        });
        state = { speculativeBudget: new SpeculativeDiagnosticsBudget(() => now) };
        await fixture.run(required, state);
        assert.deepStrictEqual(fixture.checked, [required[0], required[2]]);
    });

    it('reuses in-flight early diagnostics during the program handoff without starting excluded files', async () => {
        const required = ['/project/Included.svelte', '/outside/Imported.svelte'];
        let finishEarly!: () => void;
        const pending = new Promise<void>((resolve) => (finishEarly = resolve));
        const fixture = setup((file) => (file === required[0] ? pending : undefined));
        const state: RunState = {
            speculativeBudget: new SpeculativeDiagnosticsBudget(() => 0)
        };
        const early = fixture.run([required[0], '/project/Excluded.svelte'], state);
        const inFlight = fixture.group.diagnostics.get(required[0]);
        try {
            assert.ok(inFlight);
            state.svelteFilesToCheck = new Map(
                required.map((file) => [file, new Set([fixture.group])])
            );
            const actual = fixture.run(required, state);
            // The actual pass can start the imported file while the first file is still pending.
            assert.deepStrictEqual(fixture.checked, required);
            assert.strictEqual(fixture.group.diagnostics.get(required[0]), inFlight);
            finishEarly();
            await Promise.all([early, actual]);
            assert.deepStrictEqual(fixture.checked, required);
        } finally {
            finishEarly();
            await early;
        }
    });

    it('does not start speculative work for a JS-only diagnostic request', async () => {
        const fixture = setup(undefined, ['js']);
        await fixture.run(files(3), {
            speculativeBudget: new SpeculativeDiagnosticsBudget(() => assert.fail('used budget'))
        });
        assert.deepStrictEqual(fixture.checked, []);
        assert.deepStrictEqual(fixture.opened, []);
    });
});
