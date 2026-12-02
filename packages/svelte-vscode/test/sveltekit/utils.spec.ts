import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GenerateConfig } from '../../src/sveltekit/generateFiles/types';
import fs from 'fs';
import os from 'os';
import path from 'path';

type MockConfig = {
    tsconfig?: boolean;
    jsconfig?: boolean;
    svelteVersion?: string;
    svelteKitVersion?: string;
    tsVersion?: string;
};

function setupMocks(directory: string, config: MockConfig = {}) {
    vi.resetModules(); // Reset modules before setting up new mocks

    const { tsconfig, jsconfig, svelteVersion, svelteKitVersion, tsVersion } = config;

    // Default package.json with versions
    const defaultPackageJson = {
        dependencies: {
            svelte: svelteVersion,
            '@sveltejs/kit': svelteKitVersion
        }
    };

    if (tsVersion) {
        const packageDirectory = path.join(directory, 'node_modules', 'typescript');
        fs.mkdirSync(packageDirectory, { recursive: true });
        fs.writeFileSync(
            path.join(packageDirectory, 'package.json'),
            JSON.stringify({ name: 'typescript', version: tsVersion })
        );
    }

    vi.doMock('vscode', () => ({
        Uri: { file: vi.fn((path) => ({ path })) },
        workspace: {
            fs: {
                stat: vi.fn().mockImplementation((uri) => {
                    const path = uri.path || uri.toString();

                    // Mock config file existence based on configuration
                    if (path.endsWith('tsconfig.json') && tsconfig) {
                        return Promise.resolve({ type: 1 }); // File exists
                    }
                    if (path.endsWith('jsconfig.json') && jsconfig) {
                        return Promise.resolve({ type: 1 }); // File exists
                    }
                    return Promise.reject(new Error('File not found'));
                }),
                readFile: vi
                    .fn()
                    .mockResolvedValue(new TextEncoder().encode(JSON.stringify(defaultPackageJson)))
            },
            findFiles: vi.fn().mockReturnValue([{ path: '/fake/package.json' }])
        }
    }));
}

describe('checkProjectKind', () => {
    let directory: string;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.resetModules();
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sveltekit-version-'));
    });

    afterEach(() => {
        vi.doUnmock('vscode');
        vi.resetModules();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('does not execute a package.json export redirected to JavaScript and uses the version fallback', async () => {
        setupMocks(directory, { tsconfig: true, tsVersion: '3.0.0' });
        const packageDirectory = path.join(directory, 'node_modules', 'typescript');
        const marker = path.join(directory, 'executed');
        fs.writeFileSync(
            path.join(packageDirectory, 'package.json'),
            JSON.stringify({
                name: 'typescript',
                version: '3.0.0',
                exports: { './package.json': './manifest.js' }
            })
        );
        fs.writeFileSync(
            path.join(packageDirectory, 'manifest.js'),
            `require('fs').writeFileSync(${JSON.stringify(marker)}, 'executed');\n` +
                'module.exports = { version: "3.0.0" };'
        );

        const { checkProjectKind } = await import('../../src/sveltekit/utils.js');
        const result = await checkProjectKind(directory);
        expect(result.withTs).toBe(true);
        expect(result.withSatisfies).toBe(true);
        expect(fs.existsSync(marker)).toBe(false);
    });

    it('rejects exports to data files not literally named package.json', async () => {
        setupMocks(directory, { tsconfig: true, tsVersion: '3.0.0' });
        const packageDirectory = path.join(directory, 'node_modules', 'typescript');
        fs.writeFileSync(
            path.join(packageDirectory, 'package.json'),
            JSON.stringify({
                name: 'typescript',
                exports: { './package.json': './other.json' }
            })
        );
        fs.writeFileSync(path.join(packageDirectory, 'other.json'), '{"version":"3.0.0"}');

        const { checkProjectKind } = await import('../../src/sveltekit/utils.js');
        expect((await checkProjectKind(directory)).withSatisfies).toBe(true);
    });

    it('reads a normal, explicitly exported package.json as data', async () => {
        setupMocks(directory, { tsconfig: true, tsVersion: '3.0.0' });
        fs.writeFileSync(
            path.join(directory, 'node_modules', 'typescript', 'package.json'),
            JSON.stringify({
                name: 'typescript',
                version: '3.0.0',
                exports: { './package.json': './package.json' }
            })
        );

        const { checkProjectKind } = await import('../../src/sveltekit/utils.js');
        expect((await checkProjectKind(directory)).withSatisfies).toBe(false);
    });

    const combinations: [string, MockConfig, keyof GenerateConfig['kind'], boolean][] = [
        // by default
        ['default to js', {}, 'withTs', false],
        ['default to runes', {}, 'withRunes', true],
        ['default to not satisfies', {}, 'withSatisfies', false],
        ['default to withProps', {}, 'withProps', true],

        ['js', { jsconfig: true }, 'withTs', false],

        ['ts', { tsconfig: true }, 'withTs', true],
        ['ts satisfies (default)', { tsconfig: true }, 'withSatisfies', true],
        ['ts not satisfies', { tsconfig: true, tsVersion: '3.0' }, 'withSatisfies', false],
        ['ts satisfies', { tsconfig: true, tsVersion: '4.9' }, 'withSatisfies', true],
        ['ts not satisfies major', { tsconfig: true, tsVersion: '4' }, 'withSatisfies', false],
        ['ts not satisfies minor', { tsconfig: true, tsVersion: '4.8' }, 'withSatisfies', false],

        ['no runes 1', { svelteVersion: '1' }, 'withRunes', false],
        ['no runes 4', { svelteVersion: '4.99' }, 'withRunes', false],
        ['runes 12', { svelteVersion: '12' }, 'withRunes', true],
        ['runes 12', { svelteVersion: '5.0' }, 'withRunes', true],

        ['no sveltekit', { svelteKitVersion: '1' }, 'withProps', false],
        ['no sveltekit', { svelteKitVersion: '2' }, 'withProps', false],
        ['sveltekit', { svelteKitVersion: '2.15' }, 'withProps', false],
        ['sveltekit', { svelteKitVersion: '2.16' }, 'withProps', true],
        ['sveltekit', { svelteKitVersion: '3' }, 'withProps', true]
    ];

    for (const [name, config, ex, toBe] of combinations) {
        it(name, async () => {
            setupMocks(directory, config);

            const utils = await import('../../src/sveltekit/utils.js');
            const result = await utils.checkProjectKind(directory);

            expect(result[ex]).toBe(toBe);
        });
    }
});
