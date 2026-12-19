import assert from 'assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { Diagnostic } from 'vscode-languageserver';
import { configLoader } from '../../src/lib/documents/configLoader';
import {
    SvelteCheckTs7,
    type SvelteCheckTs7DiagnosticCacheContext
} from '../../src/svelte-check-ts7/SvelteCheckTs7';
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
        delete process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG;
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
                async dispose() {
                    disposed = true;
                }
            },
            diagnosticSources: ['js']
        });
        assert.deepStrictEqual(check.getWatchDirectories(), [dirname(tsconfig)]);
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
            [dirname(tsconfig), dirname(otherConfig), dirname(script)].sort()
        );
        check.fileChanged(script, 'changed');
        await check.getDiagnostics();
        assert.strictEqual(calls, 2);
        await check.dispose();
        assert.strictEqual(disposed, true);
        check = undefined;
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
        writeFileSync(component, '<p>Updated</p><img src="updated.png">');
        assert.deepStrictEqual(await check.getDiagnostics(), initial);
        check.fileChanged(component, 'changed');
        const updated = await check.getDiagnostics();
        assert.strictEqual(updated[0].text, '<p>Updated</p><img src="updated.png">');
        assert.deepStrictEqual(
            updated[0].diagnostics.map((entry) => entry.range.start.character),
            [14]
        );
        writeFileSync(component, '<p>Updated</p>');
        check.fileChanged(component, 'changed');
        // Without diagnostics, no text: like TS/JS files, the document isn't even parsed for it
        assert.deepStrictEqual(await check.getDiagnostics(), [
            { filePath: component, text: '', diagnostics: [] }
        ]);
    });

    for (const diagnosticSources of [undefined, ['js'] as const]) {
        for (const content of ['<p>valid</p>', '<img src="test.png">', '<svelte:element />']) {
            it(`retains unmatched mapper source errors with sources ${diagnosticSources ?? 'default'} and ${content}`, async () => {
                const component = file('app/App.svelte', content);
                const mapperError = {
                    ...diagnostic(-1, 'Mapper-only source error'),
                    source: 'svelte'
                };
                check = new SvelteCheckTs7(dirname(tsconfig), {
                    tsconfig,
                    cli: {
                        async getDiagnostics() {
                            return [
                                project(
                                    [component],
                                    [{ filePath: component, diagnostic: mapperError }]
                                )
                            ];
                        }
                    },
                    diagnosticSources: diagnosticSources ? [...diagnosticSources] : undefined
                });
                const result = await check.getDiagnostics();
                assert.ok(
                    result[0].diagnostics.some(
                        (entry) =>
                            entry.code === -1 &&
                            entry.message === mapperError.message &&
                            entry.severity === 1
                    )
                );
            });
        }
    }

    it('only reports a mapper error on files for which the mapper emitted it', async () => {
        const first = file('app/First.svelte', '<p>First</p>');
        const second = file('app/Second.svelte', '<p>Second</p>');
        const affected = [first];
        const mapperError = { ...diagnostic(-1, 'Mapper-only source error'), source: 'svelte' };
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [
                        project(
                            [first, second],
                            affected.map((filePath) => ({
                                filePath,
                                diagnostic: mapperError
                            }))
                        )
                    ];
                }
            }
        });
        const initial = await check.getDiagnostics();
        assert.deepStrictEqual(
            initial.map(({ diagnostics }) => diagnostics.map((entry) => entry.message)),
            [[mapperError.message], []]
        );
        affected.push(second);
        const updated = await check.getDiagnostics();
        assert.deepStrictEqual(
            updated.map(({ diagnostics }) => diagnostics.map((entry) => entry.message)),
            [[mapperError.message], [mapperError.message]]
        );
    });

    it('suppresses only a matching local Svelte error, not a different mapper error', async () => {
        const component = file('app/App.svelte', '<svelte:element />');
        let mapperDiagnostics: SvelteCheckTs7CliDiagnostic[] = [];
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            cli: {
                async getDiagnostics() {
                    return [project([component], mapperDiagnostics)];
                }
            }
        });
        const [initial] = await check.getDiagnostics();
        const localError = initial.diagnostics.find((entry) => entry.severity === 1)!;
        assert.ok(localError);
        const unmatched = { ...diagnostic(-1, 'Unexpected mapper exception'), source: 'svelte' };
        mapperDiagnostics = [
            { filePath: component, diagnostic: { ...localError, code: -1 } },
            { filePath: component, diagnostic: unmatched }
        ];
        const [result] = await check.getDiagnostics();
        assert.deepStrictEqual(result.diagnostics, [
            ...initial.diagnostics,
            { ...unmatched, source: 'js' }
        ]);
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

    it('uses the explicit config for every project in its directory tree, ignoring nearer and ancestor configs', async () => {
        const components = [
            file('app/App.svelte', '<script>export let value;</script>{value}'),
            file('app/reference/App.svelte', '<script>export let value;</script>{value}'),
            file('app/packages/own/nested/App.svelte', '<script>export let value;</script>{value}')
        ];
        const configs = [
            tsconfig,
            file('app/reference/tsconfig.json', '{}'),
            file('app/packages/own/nested/tsconfig.json', '{}')
        ];
        const configPath = file(
            'app/custom.config.js',
            'module.exports = { compilerOptions: { runes: true } };'
        );
        for (const directory of ['', 'app/', 'app/reference/', 'app/packages/own/']) {
            file(
                `${directory}svelte.config.js`,
                'module.exports = { compilerOptions: { runes: false } };'
            );
        }
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            configPath,
            cli: {
                async getDiagnostics() {
                    return components.map((component, index) =>
                        project([component], [], configs[index])
                    );
                }
            },
            diagnosticSources: ['svelte']
        });
        const result = await check.getDiagnostics();
        assert.strictEqual(result.length, components.length);
        for (const component of components) {
            assert.deepStrictEqual(
                result
                    .find((entry) => entry.filePath === component)!
                    .diagnostics.map((entry) => entry.code),
                ['legacy_export_invalid']
            );
        }
    });

    for (const entryHasDotSegments of [true, false]) {
        it(`resolves scoped absolute paths when ${entryHasDotSegments ? 'the caller' : 'the backend'} supplies dot segments`, async () => {
            const component = file('app/App.svelte', '<script>export let value;</script>{value}');
            const equivalentTsconfig = `${dirname(tsconfig)}/../app/tsconfig.json`;
            const explicitConfig = file(
                'app/custom.config.js',
                'module.exports = { compilerOptions: { runes: true } };'
            );
            const configPath = `${dirname(explicitConfig)}/../app/custom.config.js`;
            file('app/svelte.config.js', 'module.exports = { compilerOptions: { runes: false } };');
            check = new SvelteCheckTs7(dirname(tsconfig), {
                tsconfig: entryHasDotSegments ? equivalentTsconfig : tsconfig,
                configPath,
                cli: {
                    async getDiagnostics() {
                        return [
                            project(
                                [component],
                                [],
                                entryHasDotSegments ? tsconfig : equivalentTsconfig
                            )
                        ];
                    }
                },
                diagnosticSources: ['svelte']
            });
            const result = await check.getDiagnostics();
            assert.deepStrictEqual(
                result[0].diagnostics.map((entry) => entry.code),
                ['legacy_export_invalid']
            );
        });
    }

    for (const resolution of ['own', 'ancestor', 'none'] as const) {
        for (const entryProject of [true, false]) {
            it(`resolves an outside ${entryProject ? 'entry' : 'referenced'} project's ${resolution} config normally`, async () => {
                const component = file(
                    'app/App.svelte',
                    '<script>export let value;</script>{value}'
                );
                const configPath = file(
                    'scope/custom.config.js',
                    `module.exports = { compilerOptions: { runes: ${resolution === 'none'} } };`
                );
                if (resolution !== 'none') {
                    file(
                        resolution === 'own' ? 'app/svelte.config.js' : 'svelte.config.js',
                        'module.exports = { compilerOptions: { runes: true } };'
                    );
                }
                const entryConfig = entryProject ? tsconfig : file('entry/tsconfig.json', '{}');
                check = new SvelteCheckTs7(dirname(entryConfig), {
                    tsconfig: entryConfig,
                    configPath,
                    cli: {
                        async getDiagnostics() {
                            return entryProject
                                ? [project([component])]
                                : [project([], [], entryConfig), project([component])];
                        }
                    },
                    compilerWarnings: { legacy_mode_deprecated: 'ignore' },
                    diagnosticSources: ['svelte']
                });
                const result = await check.getDiagnostics();
                assert.deepStrictEqual(
                    result
                        .find((entry) => entry.filePath === component)!
                        .diagnostics.map((entry) => entry.code),
                    resolution === 'none' ? [] : ['legacy_export_invalid']
                );
            });
        }
    }

    it('does not include a sibling with the same directory prefix in the explicit scope', async () => {
        const scoped = file('app/App.svelte', '<script>export let value;</script>{value}');
        const sibling = file('app-other/App.svelte', '<script>export let value;</script>{value}');
        const siblingConfig = file('app-other/tsconfig.json', '{}');
        const configPath = file(
            'app/custom.config.js',
            'module.exports = { compilerOptions: { runes: true } };'
        );
        check = new SvelteCheckTs7(dirname(tsconfig), {
            tsconfig,
            configPath,
            cli: {
                async getDiagnostics() {
                    return [project([scoped]), project([sibling], [], siblingConfig)];
                }
            },
            compilerWarnings: { legacy_mode_deprecated: 'ignore' },
            diagnosticSources: ['svelte']
        });
        const result = await check.getDiagnostics();
        assert.deepStrictEqual(
            result
                .find((entry) => entry.filePath === scoped)!
                .diagnostics.map((entry) => entry.code),
            ['legacy_export_invalid']
        );
        assert.deepStrictEqual(result.find((entry) => entry.filePath === sibling)!.diagnostics, []);
    });

    for (const selection of ['scoped explicit', 'normally discovered', 'missing'] as const) {
        it(`uses the same ${selection} config for same-directory tsconfigs and caches its actual path`, async () => {
            const inScope = selection === 'scoped explicit';
            const component = file('app/App.svelte', '<script>export let value;</script>{value}');
            const otherConfig = file('app/tsconfig.other.json', '{}');
            const configPath = file(
                `${inScope ? 'app' : 'configuration'}/custom.config.js`,
                `module.exports = { compilerOptions: { runes: ${selection !== 'normally discovered'} } };`
            );
            const discoveredConfigPath =
                selection === 'missing'
                    ? undefined
                    : file(
                          'app/svelte.config.js',
                          `module.exports = { compilerOptions: { runes: ${!inScope} } };`
                      );
            const contexts: SvelteCheckTs7DiagnosticCacheContext[] = [];
            check = new SvelteCheckTs7(dirname(tsconfig), {
                tsconfig,
                configPath,
                cli: {
                    async getDiagnostics() {
                        return [project([component]), project([component], [], otherConfig)];
                    }
                },
                compilerWarnings: { legacy_mode_deprecated: 'ignore' },
                diagnosticSources: ['svelte'],
                diagnosticCache: {
                    get() {
                        return undefined;
                    },
                    set(filePath, context) {
                        assert.strictEqual(filePath, component);
                        contexts.push(context);
                    },
                    flush() {}
                }
            });
            const result = await check.getDiagnostics();
            assert.strictEqual(result.length, 1);
            assert.deepStrictEqual(
                result[0].diagnostics.map((entry) => entry.code),
                selection === 'missing' ? [] : ['legacy_export_invalid']
            );
            assert.deepStrictEqual(
                contexts.map((context) => context.configPath),
                [inScope ? configPath : discoveredConfigPath]
            );
            assert.ok(contexts.every((context) => context.configDirectory === dirname(tsconfig)));
        });
    }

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
});
