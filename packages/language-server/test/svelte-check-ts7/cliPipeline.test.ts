import assert from 'assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { Diagnostic } from 'vscode-languageserver';
import { configLoader } from '../../src/lib/documents/configLoader';
import { SvelteCheckTs7 } from '../../src/svelte-check-ts7/SvelteCheckTs7';
import type {
    SvelteCheckTs7CliDiagnostic,
    SvelteCheckTs7CliProject
} from '../../src/svelte-check-ts7/cli';
import { SvelteCheckTs7Error } from '../../src/svelte-check-ts7/infrastructure';
import type { TypeScript7Modules } from '../../src/svelte-check-ts7/project';
import { isSvelte5Plus } from '../plugins/typescript-go/test-utils';

function diagnostic(code: number, message = 'Type error'): Diagnostic {
    return {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        code,
        message
    };
}

const contentMappers = [{ package: '@sveltejs/ts-content-mapper' }];

(isSvelte5Plus ? describe : describe.skip)('TS7 CLI diagnostics pipeline', () => {
    let root: string;
    let tsconfig: string;
    let check: SvelteCheckTs7 | undefined;
    let oldConfigEnv: string | undefined;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'svelte-check-ts7-cli-'));
        tsconfig = file('app/tsconfig.json', '{}');
        oldConfigEnv = process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG;
    });

    afterEach(async () => {
        await check?.dispose();
        check = undefined;
        configLoader.setFallbackWithoutTypeScript(false);
        configLoader.setExplicitConfigScope(undefined);
        if (oldConfigEnv === undefined) {
            delete process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG;
        } else {
            process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG = oldConfigEnv;
        }
        rmSync(root, { recursive: true, force: true });
    });

    function file(name: string, text: string) {
        const path = join(root, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        return path;
    }

    function project(
        files: string[],
        diagnostics: SvelteCheckTs7CliDiagnostic[] = [],
        config = tsconfig
    ): SvelteCheckTs7CliProject {
        return { tsconfig: config, files, diagnostics, rawConfig: { contentMappers } };
    }

    it('requires a backend, while retaining the API-only constructor', () => {
        assert.throws(
            () => new SvelteCheckTs7(root, { tsconfig }),
            /Either typescript API modules or a cli backend/
        );
        check = new SvelteCheckTs7(root, {
            tsconfig,
            typescript: {} as TypeScript7Modules,
            diagnosticSources: []
        });
    });

    it('never opens the API with a CLI backend, deduplicates files and tracks watch directories', async () => {
        const script = file('outside/src/main.ts', 'const value: string = 1;');
        const otherConfig = file('reference/tsconfig.json', '{}');
        const discoveredDirectory = join(root, 'discovered');
        const typeError = { filePath: script, diagnostic: diagnostic(2322) };
        let calls = 0;
        let disposed = false;
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            // Accessing API modules would fail. CLI wins even if both backends are supplied.
            typescript: {} as TypeScript7Modules,
            cli: {
                async getDiagnostics() {
                    calls++;
                    return [
                        project([script], [typeError]),
                        project([script], [typeError], otherConfig)
                    ];
                },
                getWatchDirectories() {
                    return [discoveredDirectory];
                },
                async dispose() {
                    disposed = true;
                }
            },
            diagnosticSources: ['js']
        });
        assert.deepStrictEqual(
            check.getWatchDirectories().sort(),
            [dirname(tsconfig), discoveredDirectory].sort()
        );
        const result = await check.getDiagnostics();
        assert.strictEqual(calls, 1);
        assert.deepStrictEqual(result, [
            {
                filePath: script,
                text: 'const value: string = 1;',
                diagnostics: [typeError.diagnostic]
            }
        ]);
        assert.deepStrictEqual(
            check.getWatchDirectories().sort(),
            [dirname(tsconfig), dirname(otherConfig), dirname(script), discoveredDirectory].sort()
        );
        check.fileChanged(script, 'changed');
        await check.getDiagnostics();
        assert.strictEqual(calls, 2);
        await check.dispose();
        assert.strictEqual(disposed, true);
        check = undefined;
    });

    it('keeps backend-discovered watch directories when checking a missing external project fails', async () => {
        const externalDirectory = join(root, 'external');
        let discoveredDirectories: readonly string[] = [];
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    discoveredDirectories = [externalDirectory];
                    throw new SvelteCheckTs7Error('Missing external referenced config');
                },
                getWatchDirectories() {
                    return discoveredDirectories;
                }
            },
            diagnosticSources: []
        });
        assert.deepStrictEqual(check.getWatchDirectories(), [dirname(tsconfig)]);
        await assert.rejects(() => check!.getDiagnostics(), /Missing external referenced config/);
        assert.deepStrictEqual(
            check.getWatchDirectories().sort(),
            [dirname(tsconfig), externalDirectory].sort()
        );
    });

    it('retains config errors when the config is imported as JSON and JS diagnostics are disabled', async () => {
        const configError = diagnostic(5023, 'Unknown compiler option');
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [project([tsconfig], [{ filePath: tsconfig, diagnostic: configError }])];
                }
            },
            diagnosticSources: []
        });
        assert.deepStrictEqual(await check.getDiagnostics(), [
            { filePath: tsconfig, text: '{}', diagnostics: [configError] }
        ]);
    });

    it('attaches native global/config diagnostics to the emitting config with unknown positions intact', async () => {
        const otherConfig = file('reference/tsconfig.json', '{}');
        const configError = diagnostic(5023, 'Unknown compiler option');
        const globalError = diagnostic(2318, 'Cannot find global type');
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [
                        project(
                            [],
                            [
                                { filePath: otherConfig, diagnostic: configError },
                                { filePath: otherConfig, diagnostic: configError },
                                { filePath: null, diagnostic: globalError }
                            ],
                            otherConfig
                        )
                    ];
                }
            },
            diagnosticSources: []
        });
        const result = await check.getDiagnostics();
        assert.strictEqual(result.length, 1);
        assert.strictEqual(result[0].filePath, otherConfig);
        assert.strictEqual(result[0].text, '{}');
        assert.deepStrictEqual(result[0].diagnostics, [
            configError,
            { ...globalError, data: { positionUnknown: true } }
        ]);
    });

    it('reuses Svelte diagnostics and documents until a watched file changes, independently of JS', async () => {
        const component = file('app/App.svelte', '<img src="test.png">');
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [
                        project(
                            [component],
                            [{ filePath: component, diagnostic: diagnostic(2322) }]
                        )
                    ];
                }
            },
            diagnosticSources: ['svelte']
        });
        const initial = await check.getDiagnostics();
        assert.ok(initial[0].diagnostics.some((entry) => entry.code === 'a11y_missing_attribute'));
        assert.ok(initial[0].diagnostics.every((entry) => entry.code !== 2322));
        writeFileSync(component, '<p>Updated</p>');
        assert.deepStrictEqual(await check.getDiagnostics(), initial);
        check.fileChanged(component, 'changed');
        const updated = await check.getDiagnostics();
        assert.strictEqual(updated[0].text, '<p>Updated</p>');
        assert.deepStrictEqual(updated[0].diagnostics, []);
    });

    it('uses each containing project’s Svelte config for shared files', async () => {
        const component = file('shared/App.svelte', '<script>export let value;</script>{value}');
        file('app/svelte.config.js', 'module.exports = { compilerOptions: { runes: false } };');
        const otherConfig = file('reference/tsconfig.json', '{}');
        file(
            'reference/svelte.config.js',
            'module.exports = { compilerOptions: { runes: true } };'
        );
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [project([component]), project([component], [], otherConfig)];
                }
            },
            diagnosticSources: ['svelte']
        });
        const result = await check.getDiagnostics();
        assert.strictEqual(result.length, 1);
        assert.ok(result[0].diagnostics.some((entry) => entry.code === 'legacy_export_invalid'));
    });

    it('post-processes CLI Svelte errors without API access and fails closed for virtual positions', async () => {
        const component = file(
            'app/App.svelte',
            '<script lang="ts">let value: string = 1;</script>{value}'
        );
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [
                        project(
                            [component],
                            [
                                { filePath: component, diagnostic: diagnostic(2322) },
                                {
                                    filePath: component,
                                    diagnostic: diagnostic(2345, 'Virtual type error'),
                                    inVirtualCode: true
                                }
                            ]
                        )
                    ];
                }
            },
            diagnosticSources: ['js']
        });
        const result = await check.getDiagnostics();
        assert.strictEqual(result.length, 1);
        assert.ok(result[0].diagnostics.every((entry) => entry.source === 'ts'));
        assert.ok(result[0].diagnostics.some((entry) => entry.code === 2322));
        const virtual = result[0].diagnostics.find((entry) => entry.code === 2345)!;
        assert.strictEqual(virtual.data?.positionUnknown, true);
        assert.deepStrictEqual(virtual.range, {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 0 }
        });
    });

    it('runs CSS diagnostics independently of compiler and JS sources', async () => {
        const component = file(
            'app/App.svelte',
            '<style>p { unknown-property: red; }</style><p>Text</p>'
        );
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [
                        project(
                            [component],
                            [{ filePath: component, diagnostic: diagnostic(2322) }]
                        )
                    ];
                }
            },
            diagnosticSources: ['css']
        });
        const result = await check.getDiagnostics();
        assert.ok(result[0].diagnostics.some((entry) => entry.code === 'unknownProperties'));
        assert.ok(result[0].diagnostics.every((entry) => entry.source === 'css'));
    });

    it('retains excluded program files without reporting their CLI diagnostics', async () => {
        const dependency = file('app/node_modules/library/App.svelte', '<p>Library</p>');
        const shim = file('app/node_modules/svelte2tsx/svelte-shims.d.ts', '');
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [
                        project(
                            [dependency, shim],
                            [
                                { filePath: dependency, diagnostic: diagnostic(2322) },
                                { filePath: shim, diagnostic: diagnostic(2322) }
                            ]
                        )
                    ];
                }
            }
        });
        assert.deepStrictEqual(await check.getDiagnostics(), [
            { filePath: dependency, text: '', diagnostics: [] },
            { filePath: shim, text: '', diagnostics: [] }
        ]);
    });

    it('fails closed for mapper failures even with all diagnostic sources disabled', async () => {
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [project([], [{ filePath: null, diagnostic: diagnostic(18075) }])];
                }
            },
            diagnosticSources: []
        });
        await assert.rejects(
            () => check!.getDiagnostics(),
            (error: Error) => {
                assert.ok(error instanceof SvelteCheckTs7Error);
                assert.match(error.message, /Install the content mapper/);
                return true;
            }
        );
    });

    it('rejects programs with no Svelte files or content mapper configuration', async () => {
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [{ ...project([]), rawConfig: {} }];
                }
            },
            diagnosticSources: []
        });
        await assert.rejects(() => check!.getDiagnostics(), /No Svelte file is part/);
    });

    it('sets the explicit Svelte config environment before the backend starts', async () => {
        const configPath = file('app/custom.config.js', 'module.exports = {};');
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            configPath,
            cli: {
                async getDiagnostics() {
                    assert.strictEqual(process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG, configPath);
                    return [project([])];
                }
            },
            diagnosticSources: []
        });
        assert.deepStrictEqual(await check.getDiagnostics(), []);
    });

    it('appends project-reference hints for TS6305 and TS6310 across source and config files without mutating backend diagnostics', async () => {
        const script = file('app/src/main.ts', 'export {};');
        const component = file('app/src/App.svelte', '<script lang="ts"></script>');
        const ts6305Script = {
            filePath: script,
            diagnostic: diagnostic(
                6305,
                "Output file '/lib/dist/index.d.ts' has not been built from source file '/lib/src/index.ts'."
            )
        };
        const ts6305Svelte = {
            filePath: component,
            diagnostic: diagnostic(
                6305,
                "Output file '/lib/dist/Button.d.svelte.ts' has not been built from source file '/lib/src/Button.svelte'."
            )
        };
        const ts6310Config = {
            filePath: tsconfig,
            diagnostic: diagnostic(6310, "Referenced project '/lib' may not disable emit.")
        };
        const cached = [project([script, component], [ts6305Script, ts6305Svelte, ts6310Config])];
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return cached;
                }
            },
            diagnosticSources: ['js']
        });

        const first = await check.getDiagnostics();
        const second = await check.getDiagnostics();
        for (const run of [first, second]) {
            const byFile = new Map(run.map((entry) => [entry.filePath, entry.diagnostics]));
            assert.match(byFile.get(script)![0].message, /Hint:.*tsc -b --emitDeclarationOnly/);
            assert.match(byFile.get(component)![0].message, /Hint:.*tsc -b --emitDeclarationOnly/);
            assert.match(byFile.get(tsconfig)![0].message, /Hint:.*emitDeclarationOnly/);
        }
        assert.ok(!ts6305Script.diagnostic.message.includes('Hint:'));
        assert.ok(!ts6310Config.diagnostic.message.includes('Hint:'));
    });
});
