import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { getLanguageServerLaunchConfig } from '../src/languageServerOptions';

describe('language server path', () => {
    it('falls back to the bundled server for a relative path without a workspace root', () => {
        const config = getLanguageServerLaunchConfig(
            { 'ls-path': 'bin/server.js' },
            true,
            undefined,
            false
        );
        expect(config.lsPath).toBeUndefined();
    });

    it('keeps an absolute path without a workspace root', () => {
        const absolute = path.resolve('bin/server.js');
        const config = getLanguageServerLaunchConfig(
            { 'ls-path': absolute },
            true,
            undefined,
            false
        );
        expect(config.lsPath).toBe(absolute);
    });
});
