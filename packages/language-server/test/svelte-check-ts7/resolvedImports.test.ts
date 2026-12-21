import assert from 'assert';
import { Diagnostic, DiagnosticSeverity, Range } from 'vscode-languageserver';
import type { tsApiAsync, tsAst } from '../../src/plugins/typescript-go/types';
import { withUnresolvedSvelteImports } from '../../src/svelte-check-ts7/postprocess';
import {
    createSvelteImportCheck,
    type SvelteCheckTs7ApiAccess
} from '../../src/svelte-check-ts7/resolvedImports';

// Only enum identity matters to these mocks; no TS6 parser or native process is loaded.
const ModuleKind = { CommonJS: 1, ES2015: 5, ESNext: 99, NodeNext: 199, Preserve: 200 };
const ModuleResolutionKind = { Classic: 1, Node10: 2, Node16: 3, NodeNext: 99, Bundler: 100 };
const native = { ModuleKind, ModuleResolutionKind } as unknown as typeof tsApiAsync;
const uri = 'file:///project/main.ts';
const child = '/project/Child.svelte';
const text = `import Child from './Child.svelte';`;

type Resolution = { resolvedFileName: string } | undefined;

function setup(
    options: {
        module?: number;
        moduleResolution?: number;
        resolvePackageJsonExports?: boolean;
        resolvePackageJsonImports?: boolean;
        references?: { path: string }[];
        files?: string[];
        metadata?: (
            uri: string
        ) => Promise<{ impliedNodeFormat?: number; packageJsonType?: string } | undefined>;
        resolve?: (uri: string, specifier: string) => Promise<Resolution>;
    } = {}
) {
    const calls: { uri: string; specifier: string; mode: number }[] = [];
    const project = {
        parsedCommandLine: { projectReferences: options.references },
        program: {
            getCompilerOptions: () => ({
                module: options.module ?? ModuleKind.ESNext,
                moduleResolution: options.moduleResolution ?? ModuleResolutionKind.Bundler,
                resolvePackageJsonExports: options.resolvePackageJsonExports,
                resolvePackageJsonImports: options.resolvePackageJsonImports
            }),
            getSourceFileMetadata: async (file: { uri: string }) =>
                options.metadata
                    ? options.metadata(file.uri)
                    : { impliedNodeFormat: ModuleKind.CommonJS, packageJsonType: '' },
            getResolvedModule: async (
                file: { uri: string },
                specifier: string,
                mode: number
            ): Promise<Resolution> => {
                calls.push({ uri: file.uri, specifier, mode });
                return options.resolve
                    ? options.resolve(file.uri, specifier)
                    : { resolvedFileName: child };
            }
        }
    } as unknown as tsApiAsync.Project;
    return {
        check: createSvelteImportCheck(project, options.files ?? [child], native),
        calls
    };
}

describe('TS7 CLI resolved Svelte import prefilter', () => {
    it('uses ESNext resolution in Bundler projects emitting or preserving ESM', async () => {
        for (const module of [ModuleKind.ESNext, ModuleKind.Preserve]) {
            const { check, calls } = setup({ module });
            assert.strictEqual(await check(uri, text), true);
            assert.deepStrictEqual(calls, [
                { uri, specifier: './Child.svelte', mode: ModuleKind.ESNext }
            ]);
        }
    });

    it('keeps unsupported module and resolution modes on the semantic path', async () => {
        for (const options of [
            { module: ModuleKind.CommonJS },
            { module: ModuleKind.ES2015 },
            { module: ModuleKind.NodeNext },
            { moduleResolution: ModuleResolutionKind.Classic },
            { moduleResolution: ModuleResolutionKind.Node10 },
            { moduleResolution: ModuleResolutionKind.Node16 },
            { moduleResolution: ModuleResolutionKind.NodeNext }
        ]) {
            const { check, calls } = setup(options);
            assert.strictEqual(await check(uri, text), false, JSON.stringify(options));
            assert.deepStrictEqual(calls, []);
        }
    });

    it('allows default implied CommonJS metadata when ESM emit still controls static imports', async () => {
        for (const metadata of [
            { impliedNodeFormat: ModuleKind.CommonJS, packageJsonType: '' },
            { impliedNodeFormat: ModuleKind.ESNext, packageJsonType: 'module' }
        ]) {
            const { check } = setup({ metadata: async () => metadata });
            assert.strictEqual(await check(uri, text), true);
        }
    });

    it('rejects explicit CommonJS package scopes and unavailable or unknown source metadata', async () => {
        for (const metadata of [
            async () => ({ impliedNodeFormat: ModuleKind.CommonJS, packageJsonType: 'commonjs' }),
            async () => ({}),
            async () => ({ impliedNodeFormat: 0 }),
            async () => undefined,
            async () => {
                throw new Error('metadata unavailable');
            }
        ]) {
            const { check, calls } = setup({ metadata });
            assert.strictEqual(await check(uri, text), false);
            assert.deepStrictEqual(calls, []);
        }
    });

    it('accepts only supported ESM-compatible source extensions after decoding the URI', async () => {
        for (const extension of ['svelte', 'ts', 'tsx', 'mts', 'js', 'jsx', 'mjs']) {
            assert.strictEqual(
                await setup().check(uri.replace('.ts', `.${extension}`), text),
                true
            );
        }
        for (const unsupportedUri of [
            uri.replace('.ts', '.cts'),
            uri.replace('.ts', '.cjs'),
            uri.replace('.ts', '%2Ects'),
            uri.replace('.ts', '.json'),
            uri.replace('.ts', '.unknown')
        ]) {
            const { check, calls } = setup();
            assert.strictEqual(await check(unsupportedUri, text), false, unsupportedUri);
            assert.deepStrictEqual(calls, []);
        }
    });

    it('requires import syntax to affect module resolution', async () => {
        const { check, calls } = setup({
            resolvePackageJsonExports: false,
            resolvePackageJsonImports: false
        });
        assert.strictEqual(await check(uri, text), false);
        assert.deepStrictEqual(calls, []);
        for (const options of [
            { resolvePackageJsonExports: false },
            { resolvePackageJsonImports: false },
            { resolvePackageJsonExports: true, resolvePackageJsonImports: false },
            { resolvePackageJsonExports: false, resolvePackageJsonImports: true }
        ]) {
            assert.strictEqual(await setup(options).check(uri, text), true);
        }
    });

    it('does not infer referenced programs use the same resolution settings', async () => {
        const referenced = setup({ references: [{ path: '../other' }] });
        assert.strictEqual(await referenced.check(uri, text), false);
        assert.deepStrictEqual(referenced.calls, []);
        assert.strictEqual(await setup({ references: [] }).check(uri, text), true);
    });

    it('requires exact membership in this project, not merely an existing or differently cased file', async () => {
        for (const files of [[], ['/project/child.svelte'], ['/other/Child.svelte']]) {
            const { check } = setup({ files });
            assert.strictEqual(await check(uri, text), false, JSON.stringify(files));
        }
        assert.strictEqual(await setup({ files: [child] }).check(uri, text), true);
    });

    it('rejects unresolved modules and declaration-only resolutions, even known declaration files', async () => {
        for (const resolvedFileName of [
            undefined,
            '/project/Child.svelte.d.ts',
            '/project/Child.d.svelte.ts',
            '/node_modules/svelte/types/index.d.ts'
        ]) {
            const { check } = setup({
                files: [child, ...(resolvedFileName ? [resolvedFileName] : [])],
                resolve: async () => (resolvedFileName ? { resolvedFileName } : undefined)
            });
            assert.strictEqual(await check(uri, text), false, resolvedFileName);
        }
    });

    it('does not reuse another project or snapshot membership and resolution cache', async () => {
        assert.strictEqual(await setup().check(uri, text), true);
        assert.strictEqual(await setup({ files: [] }).check(uri, text), false);
        assert.strictEqual(await setup({ resolve: async () => undefined }).check(uri, text), false);
    });

    it('shares in-flight queries per URI and specifier, but not across distinct keys', async () => {
        let finish!: (value: Resolution) => void;
        const resolution = new Promise<Resolution>((resolve) => (finish = resolve));
        const { check, calls } = setup({ resolve: () => resolution });
        const first = check(uri, text);
        const second = check(uri, `${text}\nexport { default } from './Child.svelte';`);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.strictEqual(calls.length, 1);
        finish({ resolvedFileName: child });
        assert.deepStrictEqual(await Promise.all([first, second]), [true, true]);
        assert.strictEqual(await check('file:///project/other.ts', text), true);
        assert.strictEqual(await check(uri, `import Alias from './Alias.svelte';`), true);
        assert.deepStrictEqual(calls, [
            { uri, specifier: './Child.svelte', mode: ModuleKind.ESNext },
            {
                uri: 'file:///project/other.ts',
                specifier: './Child.svelte',
                mode: ModuleKind.ESNext
            },
            { uri, specifier: './Alias.svelte', mode: ModuleKind.ESNext }
        ]);
    });

    it('treats a rejected cache query as a cached reason to fall back', async () => {
        const { check, calls } = setup({
            resolve: async () => {
                throw new Error('resolution unavailable');
            }
        });
        assert.strictEqual(await check(uri, text), false);
        assert.strictEqual(await check(uri, text), false);
        assert.strictEqual(calls.length, 1);
    });

    it('falls back before querying on resolution attributes, escapes, and uncovered markers', async () => {
        for (const source of [
            `import type Child from './Child.svelte' with { 'resolution-mode': 'require' };`,
            `${text} // resolution-mode`,
            String.raw`import Child from './\u0043hild.svelte';`,
            String.raw`import Hidden from './Hidden\u002esvelte'; const label = './Child.svelte';`,
            `${text} // stray.svelte`
        ]) {
            const { check, calls } = setup();
            assert.strictEqual(await check(uri, source), false, source);
            assert.deepStrictEqual(calls, []);
        }
    });

    it('requires every overapproximated candidate to resolve, including unrelated strings', async () => {
        const source = `${text}\nconst label = './Extra.svelte';`;
        const resolve = async (_uri: string, specifier: string) =>
            specifier === './Child.svelte' ? { resolvedFileName: child } : undefined;
        const { check, calls } = setup({ resolve });
        assert.strictEqual(await check(uri, source), false);
        assert.deepStrictEqual(
            calls.map((call) => call.specifier),
            ['./Child.svelte', './Extra.svelte']
        );
        assert.strictEqual(await setup().check(uri, source), true);
    });

    it('proves files with no raw marker need no supplemental check or module query', async () => {
        const { check, calls } = setup();
        assert.strictEqual(await check(uri, 'export const value = 1;'), true);
        assert.deepStrictEqual(calls, []);
    });
});

function semanticAccess(
    source: string,
    options: {
        directive?: 'ignore' | 'expect-error';
        declaration?: string;
        originalText?: string;
    } = {}
) {
    const quoted = "'./Missing.svelte'";
    const start = source.indexOf(quoted);
    const specifier = {
        text: './Missing.svelte',
        end: start + quoted.length,
        getStart: () => start
    };
    const statement = { moduleSpecifier: specifier, pos: 0 };
    const sourceFile = {
        fileName: '/project/main.ts',
        originalText: options.originalText ?? source,
        text: source,
        scriptKind: 3,
        statements: [statement],
        getLineAndCharacterOfPosition: (position: number) => ({
            line: source.slice(0, position).split('\n').length - 1,
            character: position - source.lastIndexOf('\n', position - 1) - 1
        })
    };
    const project = {
        program: { getCompilerOptions: () => ({}) },
        checker: {
            getSymbolAtLocation: async () => [
                {
                    declarations: [
                        {
                            path: options.declaration ?? '/node_modules/svelte/types/index.d.ts'
                        }
                    ]
                }
            ]
        }
    };
    const astModule = {
        ScriptKind: { JS: 1, JSX: 2, TS: 3 },
        isImportDeclaration: (node: unknown) => node === statement,
        isExportDeclaration: () => false,
        isStringLiteral: (node: unknown) => node === specifier,
        getLeadingCommentRanges: () =>
            options.directive ? [{ pos: 0, end: source.indexOf('\n') }] : []
    } as unknown as typeof tsAst;
    let reads = 0;
    const api: SvelteCheckTs7ApiAccess = {
        astModule,
        async withSourceFile(requestedUri, callback) {
            assert.strictEqual(requestedUri, uri);
            reads++;
            return callback(
                project as unknown as tsApiAsync.Project,
                sourceFile as unknown as tsAst.SourceFile
            );
        }
    };
    return { api, reads: () => reads };
}

const existing: Diagnostic = {
    range: Range.create(0, 0, 0, 1),
    severity: DiagnosticSeverity.Warning,
    code: 9999,
    message: 'existing diagnostic',
    source: 'ts'
};

describe('TS7 CLI unresolved-import prefilter integration', () => {
    it('preserves existing diagnostics and avoids withSourceFile when resolution is proven', async () => {
        const { check, calls } = setup();
        const diagnostics = [existing];
        const api = {
            canSkipUnresolvedSvelteImports: check,
            withSourceFile: () => assert.fail('loaded the AST after proving resolution')
        } as unknown as SvelteCheckTs7ApiAccess;
        assert.strictEqual(
            await withUnresolvedSvelteImports(diagnostics, api, uri, text, 'ts'),
            diagnostics
        );
        assert.strictEqual(calls.length, 1);
    });

    it('normalizes a disk BOM before invoking the prefilter', async () => {
        const api = {
            async canSkipUnresolvedSvelteImports(requestedUri: string, source: string) {
                assert.strictEqual(requestedUri, uri);
                assert.strictEqual(source, text);
                return true;
            },
            withSourceFile: () => assert.fail('loaded the AST')
        } as unknown as SvelteCheckTs7ApiAccess;
        assert.deepStrictEqual(
            await withUnresolvedSvelteImports([], api, uri, `\uFEFF${text}`, 'ts'),
            []
        );
    });

    it('keeps the semantic missing-import diagnostic byte-for-byte unchanged on fallback', async () => {
        const source = `import Missing from './Missing.svelte';`;
        const { api, reads } = semanticAccess(source);
        const baseline = await withUnresolvedSvelteImports([existing], api, uri, source, 'js');
        api.canSkipUnresolvedSvelteImports = setup({ resolve: async () => undefined }).check;
        const result = await withUnresolvedSvelteImports([existing], api, uri, source, 'js');
        assert.deepStrictEqual(result, baseline);
        assert.deepStrictEqual(result, [
            existing,
            {
                range: Range.create(0, 20, 0, 38),
                severity: DiagnosticSeverity.Error,
                source: 'js',
                message:
                    "Cannot find module './Missing.svelte' or its corresponding type declarations.",
                code: 2307,
                tags: []
            }
        ]);
        assert.strictEqual(reads(), 2);
    });

    it('retains @ts-ignore and @ts-expect-error behavior on fallback', async () => {
        for (const directive of ['ignore', 'expect-error'] as const) {
            const source = `// @ts-${directive}\nimport Missing from './Missing.svelte';`;
            const { api, reads } = semanticAccess(source, { directive });
            api.canSkipUnresolvedSvelteImports = setup({ resolve: async () => undefined }).check;
            const diagnostics = [
                existing,
                ...(directive === 'expect-error'
                    ? [
                          {
                              ...existing,
                              code: 2578,
                              range: Range.create(0, 0, 0, 19),
                              message: 'Unused ts-expect-error directive'
                          }
                      ]
                    : [])
            ];
            assert.deepStrictEqual(
                await withUnresolvedSvelteImports(diagnostics, api, uri, source, 'ts'),
                [existing]
            );
            assert.strictEqual(reads(), 1);
        }
    });

    it('retains custom ambient declarations and stale-snapshot safeguards on fallback', async () => {
        const source = `import Missing from './Missing.svelte';`;
        for (const options of [
            { declaration: '/project/ambient.d.ts' },
            { originalText: `${source}\n// newer snapshot` }
        ]) {
            const { api, reads } = semanticAccess(source, options);
            api.canSkipUnresolvedSvelteImports = setup({ resolve: async () => undefined }).check;
            const diagnostics = [existing];
            assert.strictEqual(
                await withUnresolvedSvelteImports(diagnostics, api, uri, source, 'ts'),
                diagnostics
            );
            assert.strictEqual(reads(), 1);
        }
    });

    it('keeps the old semantic path when no CLI prefilter is provided', async () => {
        const source = `import Missing from './Missing.svelte';`;
        const { api, reads } = semanticAccess(source);
        const result = await withUnresolvedSvelteImports([], api, uri, source, 'ts');
        assert.strictEqual(result[0].code, 2307);
        assert.strictEqual(reads(), 1);
    });
});
