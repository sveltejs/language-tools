import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { getLanguageServerLaunchConfig } from '../src/languageServerOptions';

describe('getLanguageServerLaunchConfig', () => {
    const settings = { 'ls-path': 'relative/path/server.js' };
    const root = path.resolve('workspace');
    const absolutePath = path.join(root, settings['ls-path']);

    it('falls back to the bundled server for a relative path without a workspace folder', () => {
        expect(
            getLanguageServerLaunchConfig(settings, true, undefined, false).lsPath
        ).toBeUndefined();
    });

    it('resolves a relative path against the workspace folder', () => {
        expect(getLanguageServerLaunchConfig(settings, true, root, false).lsPath).toBe(
            absolutePath
        );
    });

    it('ignores the configured path in an untrusted workspace', () => {
        expect(getLanguageServerLaunchConfig(settings, false, root, false).lsPath).toBeUndefined();
    });

    it('uses an absolute path even without a workspace folder', () => {
        const config = getLanguageServerLaunchConfig(
            { 'ls-path': absolutePath },
            true,
            undefined,
            false
        );
        expect(config.lsPath).toBe(absolutePath);
    });
});
