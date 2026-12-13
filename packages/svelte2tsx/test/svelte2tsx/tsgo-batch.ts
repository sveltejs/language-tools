import assert from 'assert';
import { spawn } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { svelte2tsx as svelte2tsxSync } from '../../src/svelte2tsx';
import type { Ts7Api } from '../../src/tsgo-facade';
import { tsFacade } from '../../src/ts-facade';
import { VERSION } from 'svelte/compiler';

const isSvelte5Plus = Number(VERSION.split('.')[0]) >= 5;

// Load the built `svelte2tsx/tsgo` entry and its `dist/tsgo-facade` chunk so they share the same
// internal parser WeakMap (just like consumers of the published package).
const tsgoEntryPath = require.resolve('../../tsgo.js');
const { svelte2tsx: tsgoSvelte2tsx, createTsgoFacade: createTsgoFacadeFromPackage } = require(
    tsgoEntryPath
) as typeof import('../../src/tsgo');
const { createTsgoFacade } =
    require('../../dist/tsgo-facade.js') as typeof import('../../src/tsgo-facade');

const fromHere = createRequire(__filename);
const ts7Dir = path.dirname(fromHere.resolve('@typescript/native/package.json'));
const realAst = require('@typescript/native/ast');
const realSync = require('@typescript/native/sync');

function isPidAliveInProc(pid: number): boolean {
    try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const state = stat.charAt(stat.lastIndexOf(')') + 2);
        return state !== 'Z' && state !== 'X';
    } catch (error: any) {
        return error?.code !== 'ENOENT';
    }
}

async function waitForPidGoneInProc(pid: number, deadlineMs = 5000): Promise<boolean> {
    const end = Date.now() + deadlineMs;
    while (isPidAliveInProc(pid)) {
        if (Date.now() >= end) {
            return false;
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    return true;
}

function runSubprocess(script: string, timeoutMs = 15_000) {
    return new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        stdout: string;
        stderr: string;
    }>((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', script], {
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(
                new Error(
                    `Subprocess did not exit within ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`
                )
            );
        }, timeoutMs);
        child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, stdout, stderr });
        });
    });
}

/** Creates a `Ts7Api` class that delegates to a shared `realSyncApi` while recording call counts. */
function createDelegatingSpyApi(realSyncApi: any) {
    const stats = {
        spawns: 0,
        closes: 0,
        directCalls: 0,
        batchParseSizes: [] as number[]
    };
    class DelegatingSpyApi implements Ts7Api {
        createSourceFile: Ts7Api['createSourceFile'];
        constructor() {
            stats.spawns++;
            this.createSourceFile = Object.assign(
                (fileName: string, sourceText: string, options?: { scriptKind?: number }) => {
                    stats.directCalls++;
                    return realSyncApi.createSourceFile(fileName, sourceText, options);
                },
                {
                    gen: (
                        fileName: string,
                        sourceText: string,
                        options?: { scriptKind?: number }
                    ) => {
                        const gen = realSyncApi.createSourceFile.gen(fileName, sourceText, options);
                        (gen as any).__isParse = true;
                        return gen;
                    }
                }
            );
        }
        batch(...gens: unknown[]) {
            const parses = gens.filter((g: any) => g?.__isParse).length;
            if (parses > 0) {
                stats.batchParseSizes.push(parses);
            }
            return realSyncApi.batch(...gens);
        }
        close() {
            stats.closes++;
        }
    }
    return { API: DelegatingSpyApi, stats };
}

/**
 * Creates a `Ts7Api` class with per-instance lease tracking and configurable failure injection on
 * direct parses or mid-batch parses (after earlier generators already retained leases).
 */
function createLeaseFakeApi(
    realSyncApi: any,
    hooks: {
        onDirectParse?: () => void;
        onBatchParse?: (parseIndex: number) => void;
    } = {}
) {
    let apiIdCounter = 0;
    const apiStats: Array<{ id: number; closed: number; orphanedLeases: number }> = [];

    class PerInstanceLeaseApi implements Ts7Api {
        readonly id = ++apiIdCounter;
        private nextLease = 1;
        private readonly leases = new Set<number>();
        readonly stat = { id: this.id, closed: 0, orphanedLeases: 0 };
        createSourceFile: Ts7Api['createSourceFile'];

        constructor() {
            apiStats.push(this.stat);
            const parse = (
                fileName: string,
                sourceText: string,
                options?: { scriptKind?: number }
            ) => {
                const real = realSyncApi.createSourceFile(fileName, sourceText, options);
                const sourceFile = real.sourceFile;
                real.dispose();
                const leaseId = this.nextLease++;
                this.leases.add(leaseId);
                const ownerId = this.id;
                const dispose = Object.assign(
                    () => {
                        this.leases.delete(leaseId);
                    },
                    { gen: () => ({ kind: 'release' as const, ownerId, leaseId }) }
                );
                return { sourceFile, dispose };
            };

            this.createSourceFile = Object.assign(
                (fileName: string, sourceText: string, options?: { scriptKind?: number }) => {
                    hooks.onDirectParse?.();
                    return parse(fileName, sourceText, options);
                },
                {
                    gen: (
                        fileName: string,
                        sourceText: string,
                        options?: { scriptKind?: number }
                    ) => ({ kind: 'parse' as const, fileName, sourceText, options })
                }
            );
        }

        batch(...ops: any[]) {
            const results: unknown[] = [];
            let parseIndex = 0;
            for (const op of ops) {
                if (op.kind === 'release') {
                    if (op.ownerId !== this.id || !this.leases.delete(op.leaseId)) {
                        throw new Error(
                            `api: client error: source file lease ${op.leaseId} not found`
                        );
                    }
                    results.push(undefined);
                    continue;
                }
                hooks.onBatchParse?.(parseIndex);
                parseIndex++;
                results.push(this.createSourceFile(op.fileName, op.sourceText, op.options));
            }
            return results;
        }

        close() {
            this.stat.closed++;
            this.stat.orphanedLeases = this.leases.size;
            this.leases.clear();
        }
    }

    return { API: PerInstanceLeaseApi, apiStats };
}

(isSvelte5Plus ? describe : describe.skip)('tsgo batch parsing', function () {
    this.timeout(20_000);

    it('matches synchronous baseline output across ts/dts modes, generics, identical scripts, template-only files, errors, and >64 bursts', async () => {
        const baselineFacade = await createTsgoFacadeFromPackage({ typescript: ts7Dir });
        const batchFacade = await createTsgoFacadeFromPackage({ typescript: ts7Dir });
        try {
            const sharedScript = `<script module lang="ts">
    export interface SharedItem { id: string; count: number; }
    export const PREFIX = 'item';
</script>
<script lang="ts" generics="T extends SharedItem">
    import { writable } from 'svelte/store';
    /** Shared doc comment */
    export let item: T;
    const store = writable(0);
    $: doubled = item.count * 2 + $store;
</script>`;
            const cases = [
                {
                    svelte: `${sharedScript}\n<div>{PREFIX}:{item.id}:{doubled}</div>`,
                    options: {
                        filename: 'SameA.svelte',
                        isTsFile: 'infer' as const,
                        generateSpanMapping: true
                    }
                },
                {
                    // Identical module + instance + generics script text, different filename & template
                    svelte: `${sharedScript}\n<section>{item.count}</section>`,
                    options: {
                        filename: 'SameB.svelte',
                        isTsFile: 'infer' as const,
                        generateSpanMapping: true
                    }
                },
                {
                    // Identical script again in declaration mode
                    svelte: `${sharedScript}\n<span>{doubled}</span>`,
                    options: {
                        filename: 'SameC.svelte',
                        isTsFile: 'infer' as const,
                        mode: 'dts' as const,
                        generateSpanMapping: true
                    }
                },
                {
                    svelte: `<p>template only {1 + 2}</p>`,
                    options: {
                        filename: 'NoScript.svelte',
                        isTsFile: 'infer' as const,
                        generateSpanMapping: true
                    }
                },
                {
                    svelte: `<script lang="ts" generics="const K extends string">export let key: K;</script>{key}`,
                    options: {
                        filename: 'Generics.svelte',
                        isTsFile: 'infer' as const,
                        generateSpanMapping: true
                    }
                }
            ];

            const pick = (res: any) => ({
                code: res.code,
                isTsFile: res.isTsFile,
                spanMappings: res.spanMappings
            });
            const expected = cases.map((c) =>
                pick(svelte2tsxSync(c.svelte, { ...c.options, typescript: baselineFacade }))
            );

            const sequential = [];
            for (const c of cases) {
                sequential.push(
                    pick(await tsgoSvelte2tsx(c.svelte, { ...c.options, typescript: batchFacade }))
                );
            }
            assert.deepStrictEqual(sequential, expected);

            const concurrent = (
                await Promise.all(
                    cases.map((c) =>
                        tsgoSvelte2tsx(c.svelte, { ...c.options, typescript: batchFacade })
                    )
                )
            ).map(pick);
            assert.deepStrictEqual(concurrent, expected);

            // Error cases match synchronous baseline errors
            const errorCases = [
                `<script lang="ts">type T = $$Generic<string, number>;</script>`,
                `<script module lang="ts" generics="T">export const a = 1;</script>`,
                `<script lang="ts">let x = 1;</script><svelte:element />`
            ];
            for (const bad of errorCases) {
                let syncErr: Error | undefined;
                try {
                    svelte2tsxSync(bad, { typescript: baselineFacade, isTsFile: 'infer' });
                } catch (err: any) {
                    syncErr = err;
                }
                assert.ok(syncErr, `expected sync error for: ${bad}`);
                await assert.rejects(
                    tsgoSvelte2tsx(bad, { typescript: batchFacade, isTsFile: 'infer' }),
                    (err: any) => err?.message === syncErr!.message
                );
            }

            // Burst > 64 matches synchronous baseline
            const burstInputs = Array.from({ length: 80 }, (_, i) => ({
                svelte: `<script lang="ts">export let n${i}: number = ${i};</script>{n${i}}`,
                options: { filename: `Burst${i}.svelte`, isTsFile: 'infer' as const }
            }));
            const burstExpected = burstInputs.map(
                (b) => svelte2tsxSync(b.svelte, { ...b.options, typescript: baselineFacade }).code
            );
            const burstActual = (
                await Promise.all(
                    burstInputs.map((b) =>
                        tsgoSvelte2tsx(b.svelte, { ...b.options, typescript: batchFacade })
                    )
                )
            ).map((r) => r.code);
            assert.deepStrictEqual(burstActual, burstExpected);
        } finally {
            baselineFacade.dispose();
            batchFacade.dispose();
        }
    });

    it('uses direct call for a lone request, batches across event-loop turns, and flushes at the 64 limit', async () => {
        const realSyncApi = new realSync.API({});
        const { API, stats } = createDelegatingSpyApi(realSyncApi);
        const facade = createTsgoFacade({ ast: realAst, sync: { API } });
        try {
            // 0. Template-only file never spawns the sync API
            await tsgoSvelte2tsx(`<p>no script</p>`, { typescript: facade, isTsFile: 'infer' });
            assert.strictEqual(stats.spawns, 0);

            // 1. Lone single-script request uses the direct binary call (no batch)
            await tsgoSvelte2tsx(`<script lang="ts">export let lone = 1;</script>{lone}`, {
                typescript: facade,
                isTsFile: 'infer'
            });
            assert.strictEqual(stats.directCalls, 1);
            assert.deepStrictEqual(stats.batchParseSizes, []);

            // 2. Requests arriving one per setImmediate turn (like vscode-jsonrpc's messageQueue,
            // which schedules the next turn before dispatching) accumulate into one batch.
            const multiTurnPromises: Promise<any>[] = [];
            await new Promise<void>((resolve) => {
                let remaining = 5;
                const dispatchNext = () => {
                    const idx = 5 - remaining;
                    remaining--;
                    if (remaining > 0) {
                        setImmediate(dispatchNext);
                    }
                    multiTurnPromises.push(
                        tsgoSvelte2tsx(`<script lang="ts">export let t${idx} = ${idx};</script>`, {
                            typescript: facade,
                            isTsFile: 'infer'
                        })
                    );
                    if (remaining === 0) {
                        resolve();
                    }
                };
                dispatchNext();
            });
            await Promise.all(multiTurnPromises);
            assert.strictEqual(stats.directCalls, 1);
            assert.deepStrictEqual(stats.batchParseSizes, [5]);

            // 3. The 64-transform limit forces a flush during a 70-request multi-turn burst
            stats.batchParseSizes.length = 0;
            const limitPromises: Promise<any>[] = [];
            await new Promise<void>((resolve) => {
                let i = 0;
                const dispatchNext = () => {
                    const idx = i++;
                    if (i < 70) {
                        setImmediate(dispatchNext);
                    }
                    limitPromises.push(
                        tsgoSvelte2tsx(`<script lang="ts">export let b${idx} = ${idx};</script>`, {
                            typescript: facade,
                            isTsFile: 'infer'
                        })
                    );
                    if (i === 70) {
                        resolve();
                    }
                };
                dispatchNext();
            });
            await Promise.all(limitPromises);
            assert.deepStrictEqual(stats.batchParseSizes, [64, 6]);
            assert.strictEqual(stats.spawns, 1);

            // 4. Same-turn Promise.all burst > 64 bounds simultaneously suspended transforms to 64.
            // Increment in `parse` (before suspend) and decrement via `shimPaths` iteration (at
            // the end of `svelte2tsxSteps`, right before `finally` releases the slot for a waiter).
            stats.batchParseSizes.length = 0;
            let activeHtmlx = 0;
            let maxActiveHtmlx = 0;
            const { parse: svelteParse } = require('svelte/compiler');
            const sameTurn = Array.from({ length: 80 }, (_, i) =>
                tsgoSvelte2tsx(`<script lang="ts">export let s${i} = ${i};</script>{s${i}}`, {
                    typescript: facade,
                    isTsFile: 'infer',
                    parse: (src, opts) => {
                        activeHtmlx++;
                        if (activeHtmlx > maxActiveHtmlx) maxActiveHtmlx = activeHtmlx;
                        return svelteParse(src, opts);
                    },
                    shimPaths: {
                        *[Symbol.iterator]() {
                            activeHtmlx--;
                        }
                    } as unknown as string[]
                })
            );
            await Promise.all(sameTurn);
            assert.strictEqual(maxActiveHtmlx, 64);
            assert.strictEqual(activeHtmlx, 0);
            assert.deepStrictEqual(stats.batchParseSizes, [64, 16]);
        } finally {
            facade.dispose();
            realSyncApi.close();
        }
    });

    it('isolates sibling transforms when one throws while resuming', async () => {
        const realSyncApi = new realSync.API({});
        const { API, stats } = createDelegatingSpyApi(realSyncApi);
        const facade = createTsgoFacade({ ast: realAst, sync: { API } });
        try {
            const results = await Promise.allSettled([
                tsgoSvelte2tsx(`<script lang="ts">export let ok1 = 1;</script>{ok1}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                }),
                tsgoSvelte2tsx(`<script lang="ts">type T = $$Generic<string, number>;</script>`, {
                    typescript: facade,
                    isTsFile: 'infer'
                }),
                tsgoSvelte2tsx(
                    `<script module lang="ts" generics="T">export const bad = 1;</script>`,
                    { typescript: facade, isTsFile: 'infer' }
                ),
                tsgoSvelte2tsx(`<script lang="ts">export let ok2 = 2;</script>{ok2}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                })
            ]);

            assert.strictEqual(results[0].status, 'fulfilled');
            assert.ok((results[0] as PromiseFulfilledResult<any>).value.code.includes('ok1 = 1'));
            assert.strictEqual(results[1].status, 'rejected');
            assert.match(
                String((results[1] as PromiseRejectedResult).reason),
                /Only one type argument allowed/
            );
            assert.strictEqual(results[2].status, 'rejected');
            assert.match(
                String((results[2] as PromiseRejectedResult).reason),
                /generics attribute is only allowed on the instance script/
            );
            assert.strictEqual(results[3].status, 'fulfilled');
            assert.ok((results[3] as PromiseFulfilledResult<any>).value.code.includes('ok2 = 2'));
            // Transform-level errors must not tear down the healthy API
            assert.strictEqual(stats.spawns, 1);
            assert.strictEqual(stats.closes, 0);
        } finally {
            facade.dispose();
            realSyncApi.close();
        }
    });

    it('drops API on batch failure (including partial generator completion) and recovers with a fresh API', async () => {
        const realSyncApi = new realSync.API({});
        let failSecondParseInBatch = true;
        const { API, apiStats } = createLeaseFakeApi(realSyncApi, {
            onBatchParse(parseIndex) {
                // Simulate TS7's executeRequestGenerators: generator 0 already retained a lease
                // before generator 1 failed, leaving generator 0's lease orphaned.
                if (failSecondParseInBatch && parseIndex === 1) {
                    failSecondParseInBatch = false;
                    throw new Error('simulated mid-batch failure');
                }
            }
        });

        const facade = createTsgoFacade({ ast: realAst, sync: { API } });
        try {
            // Submit 66 transforms: first 64 fail mid-batch (after generator 0 retained a lease);
            // the remaining 2 wait for slots and must NOT be rejected by the first flush's error.
            const transforms = Array.from({ length: 66 }, (_, i) =>
                tsgoSvelte2tsx(`<script lang="ts">export let v${i} = ${i};</script>{v${i}}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                })
            );
            const settled = await Promise.allSettled(transforms);

            for (let i = 0; i < 64; i++) {
                assert.strictEqual(settled[i].status, 'rejected', `transform ${i} should reject`);
                assert.match(
                    String((settled[i] as PromiseRejectedResult).reason),
                    /simulated mid-batch failure/
                );
            }
            for (let i = 64; i < 66; i++) {
                assert.strictEqual(
                    settled[i].status,
                    'fulfilled',
                    `waiting transform ${i} should recover on fresh API`
                );
                assert.ok(
                    (settled[i] as PromiseFulfilledResult<any>).value.code.includes(`v${i} = ${i}`)
                );
            }

            assert.strictEqual(apiStats.length, 2);
            assert.strictEqual(apiStats[0].closed, 1);
            assert.strictEqual(apiStats[0].orphanedLeases, 1);
            assert.strictEqual(apiStats[1].closed, 0);
        } finally {
            facade.dispose();
            realSyncApi.close();
        }
    });

    it('discards buffered releases from a dead sync API so replacement API batches do not fail with unknown leases', async () => {
        const realSyncApi = new realSync.API({});
        let failNextDirect = false;
        const { API, apiStats } = createLeaseFakeApi(realSyncApi, {
            onDirectParse() {
                if (failNextDirect) {
                    failNextDirect = false;
                    throw new Error('EBADF: sync child died');
                }
            }
        });

        const facade = createTsgoFacade({ ast: realAst, sync: { API } });
        try {
            for (let i = 0; i < 3; i++) {
                await tsgoSvelte2tsx(`<script lang="ts">export let a${i} = ${i};</script>`, {
                    typescript: facade,
                    isTsFile: 'infer'
                });
            }
            assert.strictEqual(apiStats.length, 1);

            failNextDirect = true;
            await assert.rejects(
                tsgoSvelte2tsx(`<script lang="ts">export let dead = 1;</script>`, {
                    typescript: facade,
                    isTsFile: 'infer'
                }),
                /EBADF: sync child died/
            );

            const [r1, r2] = await Promise.all([
                tsgoSvelte2tsx(`<script lang="ts">export let first = 1;</script>{first}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                }),
                tsgoSvelte2tsx(`<script lang="ts">export let second = 2;</script>{second}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                })
            ]);
            assert.strictEqual(apiStats.length, 2);
            assert.ok(r1.code.includes('first = 1'));
            assert.ok(r2.code.includes('second = 2'));
        } finally {
            facade.dispose();
            realSyncApi.close();
        }
    });

    it('falls back to plain synchronous parsing for custom facades and APIs lacking batch or .gen methods', async () => {
        const realSyncApi = new realSync.API({});
        let noBatchDisposes = 0;
        let noCreateGenBatchCalls = 0;
        let noDisposeGenDisposes = 0;

        class NoBatchApi implements Ts7Api {
            createSourceFile(f: string, s: string, o?: { scriptKind?: number }) {
                const real = realSyncApi.createSourceFile(f, s, o);
                const sourceFile = real.sourceFile;
                real.dispose();
                return {
                    sourceFile,
                    dispose: () => {
                        noBatchDisposes++;
                    }
                };
            }
            close() {}
        }

        class NoCreateGenApi implements Ts7Api {
            createSourceFile(f: string, s: string, o?: { scriptKind?: number }) {
                return realSyncApi.createSourceFile(f, s, o);
            }
            batch(...gens: unknown[]) {
                noCreateGenBatchCalls++;
                return realSyncApi.batch(...gens);
            }
            close() {}
        }

        class NoDisposeGenApi implements Ts7Api {
            createSourceFile: Ts7Api['createSourceFile'];
            constructor() {
                const parse = (f: string, s: string, o?: { scriptKind?: number }) => {
                    const real = realSyncApi.createSourceFile(f, s, o);
                    const sourceFile = real.sourceFile;
                    real.dispose();
                    return {
                        sourceFile,
                        dispose: () => {
                            noDisposeGenDisposes++;
                        }
                    };
                };
                this.createSourceFile = Object.assign(parse, {
                    gen: (f: string, s: string, o?: { scriptKind?: number }) => ({ f, s, o })
                });
            }
            batch(...ops: any[]) {
                return ops.map((op) => this.createSourceFile(op.f, op.s, op.o));
            }
            close() {}
        }

        const noBatchFacade = createTsgoFacade({ ast: realAst, sync: { API: NoBatchApi } });
        const noCreateGenFacade = createTsgoFacade({ ast: realAst, sync: { API: NoCreateGenApi } });
        const noDisposeGenFacade = createTsgoFacade({
            ast: realAst,
            sync: { API: NoDisposeGenApi }
        });
        try {
            const input = `<script module lang="ts">export const m = 1;</script><script lang="ts" generics="T">export let x: T;</script>{m}{x}`;
            const baseline = svelte2tsxSync(input, {
                typescript: tsFacade,
                isTsFile: 'infer'
            }).code;

            // Custom facade (TS6 facade)
            const customRes = await tsgoSvelte2tsx(input, {
                typescript: tsFacade,
                isTsFile: 'infer'
            });
            assert.strictEqual(customRes.code, baseline);

            // API without `batch` (concurrent + subsequent call)
            const [nb1, nb2] = await Promise.all([
                tsgoSvelte2tsx(input, { typescript: noBatchFacade, isTsFile: 'infer' }),
                tsgoSvelte2tsx(input, { typescript: noBatchFacade, isTsFile: 'infer' })
            ]);
            const nb3 = await tsgoSvelte2tsx(input, {
                typescript: noBatchFacade,
                isTsFile: 'infer'
            });
            assert.strictEqual(nb1.code, baseline);
            assert.strictEqual(nb2.code, baseline);
            assert.strictEqual(nb3.code, baseline);
            assert.strictEqual(noBatchDisposes, 9);

            // API with `batch` but without `createSourceFile.gen`
            const [ncg1, ncg2] = await Promise.all([
                tsgoSvelte2tsx(input, { typescript: noCreateGenFacade, isTsFile: 'infer' }),
                tsgoSvelte2tsx(input, { typescript: noCreateGenFacade, isTsFile: 'infer' })
            ]);
            const ncg3 = await tsgoSvelte2tsx(input, {
                typescript: noCreateGenFacade,
                isTsFile: 'infer'
            });
            assert.strictEqual(ncg1.code, baseline);
            assert.strictEqual(ncg2.code, baseline);
            assert.strictEqual(ncg3.code, baseline);
            assert.strictEqual(noCreateGenBatchCalls, 0);

            // API without `dispose.gen`
            const [ndg1, ndg2] = await Promise.all([
                tsgoSvelte2tsx(input, { typescript: noDisposeGenFacade, isTsFile: 'infer' }),
                tsgoSvelte2tsx(input, { typescript: noDisposeGenFacade, isTsFile: 'infer' })
            ]);
            const ndg3 = await tsgoSvelte2tsx(input, {
                typescript: noDisposeGenFacade,
                isTsFile: 'infer'
            });
            assert.strictEqual(ndg1.code, baseline);
            assert.strictEqual(ndg2.code, baseline);
            assert.strictEqual(ndg3.code, baseline);
            assert.strictEqual(noDisposeGenDisposes, 9);
        } finally {
            noBatchFacade.dispose();
            noCreateGenFacade.dispose();
            noDisposeGenFacade.dispose();
            realSyncApi.close();
        }
    });

    it('dispose() rejects all >64 queued and waiting transforms without spawning a new API, and later calls recover', async () => {
        const realSyncApi = new realSync.API({});
        const { API, stats } = createDelegatingSpyApi(realSyncApi);
        const facade = createTsgoFacade({ ast: realAst, sync: { API } });
        try {
            // Queue 80 transforms (64 in batchQueue + 16 waiting for slots) and dispose immediately.
            const pending = Array.from({ length: 80 }, (_, i) =>
                tsgoSvelte2tsx(`<script lang="ts">export let x${i} = ${i};</script>{x${i}}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                })
            );
            facade.dispose();
            const settled = await Promise.allSettled(pending);
            assert.strictEqual(settled.length, 80);
            for (const item of settled) {
                assert.strictEqual(item.status, 'rejected');
                assert.match(String((item as PromiseRejectedResult).reason), /disposed/);
            }
            // Wait a turn to be sure no old work ran or spawned an API after dispose()
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(stats.spawns, 0);

            // New calls after dispose() still work and spawn a fresh API
            const after = await tsgoSvelte2tsx(
                `<script lang="ts">export let fresh = 42;</script>{fresh}`,
                { typescript: facade, isTsFile: 'infer' }
            );
            assert.ok(after.code.includes('fresh = 42'));
            assert.strictEqual(stats.spawns, 1);
        } finally {
            facade.dispose();
            realSyncApi.close();
        }
    });

    it('dispose() triggered from a completing transform rejects a waiting 65th transform without spawning a new API', async () => {
        const realSyncApi = new realSync.API({});
        const { API, stats } = createDelegatingSpyApi(realSyncApi);
        const facade = createTsgoFacade({ ast: realAst, sync: { API } });
        try {
            const promises = Array.from({ length: 65 }, (_, i) =>
                tsgoSvelte2tsx(`<script lang="ts">export let w${i} = ${i};</script>{w${i}}`, {
                    typescript: facade,
                    isTsFile: 'infer'
                })
            );
            promises[0].then(() => facade.dispose());
            const settled = await Promise.allSettled(promises);

            // Wait a turn to verify nothing runs or spawns a replacement API after dispose()
            await new Promise((r) => setImmediate(r));
            assert.strictEqual(settled[0].status, 'fulfilled');
            assert.strictEqual(settled[64].status, 'rejected');
            assert.match(String((settled[64] as PromiseRejectedResult).reason), /disposed/);
            assert.strictEqual(stats.spawns, 1);
            assert.strictEqual(stats.directCalls, 0);
            assert.deepStrictEqual(stats.batchParseSizes, [64]);

            // Subsequent call still works and spawns a fresh API (slots were not leaked)
            const fresh = await tsgoSvelte2tsx(
                `<script lang="ts">export let recovered = 1;</script>{recovered}`,
                { typescript: facade, isTsFile: 'infer' }
            );
            assert.ok(fresh.code.includes('recovered = 1'));
            assert.strictEqual(stats.spawns, 2);
        } finally {
            facade.dispose();
            realSyncApi.close();
        }
    });

    it('subprocess: standalone script awaiting one svelte2tsx() exits by itself without dispose()', async () => {
        const script = `
            const { createTsgoFacade, svelte2tsx } = require(${JSON.stringify(tsgoEntryPath)});
            (async () => {
                const facade = await createTsgoFacade({ typescript: ${JSON.stringify(ts7Dir)} });
                const res = await svelte2tsx('<script lang="ts">export let n: number = 1;</script>{n}', {
                    typescript: facade,
                    isTsFile: 'infer'
                });
                if (!res.code.includes('n: number = 1')) throw new Error('unexpected output');
                process.stdout.write('OK\\n');
            })().catch((err) => {
                console.error(err);
                process.exitCode = 1;
            });
        `;
        const res = await runSubprocess(script);
        assert.strictEqual(res.code, 0, `stderr:\n${res.stderr}`);
        assert.strictEqual(res.signal, null);
        assert.strictEqual(res.stdout.trim(), 'OK');
    });

    it('subprocess: dispose() with >64 outstanding transforms rejects all of them and exits with no tsc --api child left', async () => {
        const script = `
            const fs = require('fs');
            const { createTsgoFacade, svelte2tsx } = require(${JSON.stringify(tsgoEntryPath)});
            function getDirectChildrenFromProc(parentPid) {
                const pids = [];
                for (const entry of fs.readdirSync('/proc')) {
                    if (!/^\\d+$/.test(entry)) continue;
                    try {
                        const stat = fs.readFileSync('/proc/' + entry + '/stat', 'utf8');
                        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                        if (Number(fields[1]) === parentPid && fields[0] !== 'Z' && fields[0] !== 'X') {
                            pids.push(Number(entry));
                        }
                    } catch {}
                }
                return pids;
            }
            (async () => {
                const facade = await createTsgoFacade({ typescript: ${JSON.stringify(ts7Dir)} });
                // Warm up so a real tsc --api child process is spawned
                await svelte2tsx('<script lang="ts">export let w = 1;</script>{w}', {
                    typescript: facade,
                    isTsFile: 'infer'
                });
                if (fs.existsSync('/proc')) {
                    process.stdout.write('CHILDREN=' + getDirectChildrenFromProc(process.pid).join(' ') + '\\n');
                }
                const pending = Array.from({ length: 80 }, (_, i) =>
                    svelte2tsx('<script lang="ts">export let v' + i + ' = ' + i + ';</script>{v' + i + '}', {
                        typescript: facade,
                        isTsFile: 'infer'
                    })
                );
                facade.dispose();
                const settled = await Promise.allSettled(pending);
                const rejected = settled.filter(
                    (r) => r.status === 'rejected' && /disposed/.test(String(r.reason))
                ).length;
                process.stdout.write('REJECTED=' + rejected + '\\n');
            })().catch((err) => {
                console.error(err);
                process.exitCode = 1;
            });
        `;
        const res = await runSubprocess(script);
        assert.strictEqual(res.code, 0, `stderr:\n${res.stderr}`);
        assert.strictEqual(res.signal, null);
        assert.match(res.stdout, /REJECTED=80/);

        if (fs.existsSync('/proc')) {
            const match = /CHILDREN=(.+)/.exec(res.stdout);
            assert.ok(match, `expected CHILDREN line in stdout:\n${res.stdout}`);
            const childPids = match[1].trim().split(/\s+/).map(Number).filter(Boolean);
            assert.strictEqual(childPids.length, 1, `expected 1 tsc --api child, got ${childPids}`);
            assert.ok(
                await waitForPidGoneInProc(childPids[0]),
                `tsc --api child ${childPids[0]} still alive after dispose() and exit`
            );
        }
    });
});
