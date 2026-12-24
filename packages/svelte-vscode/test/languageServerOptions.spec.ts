import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { getLanguageServerLaunchConfig } from '../src/languageServerOptions';

describe('getLanguageServerLaunchConfig', () => {
    const absolutePath = require.resolve('svelte-language-server/bin/server.js');
    const root = path.dirname(path.dirname(absolutePath));
    const relativePath = 'bin/server.js';

    it('warns and falls back for a relative path without a workspace folder', () => {
        const config = getLanguageServerLaunchConfig(
            { 'ls-path': relativePath },
            true,
            undefined,
            false
        );
        expect(config.lsPath).toBeUndefined();
        expect(config.lsPathWarning).toContain('workspace folder');
        expect(config.lsPathWarning).toContain('bundled');
    });

    it.each([
        ['missing/server.js', root],
        [path.join(root, 'missing/server.js'), undefined]
    ])('warns and falls back for a missing server at %s', (lsPath, rootPath) => {
        const config = getLanguageServerLaunchConfig({ 'ls-path': lsPath }, true, rootPath, false);
        expect(config.lsPath).toBeUndefined();
        expect(config.lsPathWarning).toContain('svelte.language-server.ls-path');
        expect(config.lsPathWarning).toContain(path.join(root, 'missing/server.js'));
        expect(config.lsPathWarning).toContain('bundled');
    });

    it.each([
        [relativePath, root],
        ['bin/server', root],
        [absolutePath, undefined]
    ])('uses the existing server at %s without warning', (lsPath, rootPath) => {
        const config = getLanguageServerLaunchConfig({ 'ls-path': lsPath }, true, rootPath, false);
        expect(config.lsPath).toBe(absolutePath);
        expect(config.lsPathWarning).toBeUndefined();
    });

    it.each([relativePath, 'missing/server.js'])(
        'silently ignores %s in an untrusted workspace',
        (lsPath) => {
            const config = getLanguageServerLaunchConfig({ 'ls-path': lsPath }, false, root, false);
            expect(config.lsPath).toBeUndefined();
            expect(config.lsPathWarning).toBeUndefined();
        }
    );

    it.each([undefined, '   '])('silently ignores an unset or blank path (%s)', (lsPath) => {
        const config = getLanguageServerLaunchConfig({ 'ls-path': lsPath }, true, undefined, false);
        expect(config.lsPath).toBeUndefined();
        expect(config.lsPathWarning).toBeUndefined();
    });
});
