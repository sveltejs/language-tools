// Types only: at runtime, the modules are loaded from the project's TypeScript 7,
// from `/unstable/*` with TypeScript 7.0 (see below)
import type * as syncApi from '@typescript/native/sync';
import type * as syncAst from '@typescript/native/ast';
import type * as syncFs from '@typescript/native/fs';
import { pathToFileURL } from 'url';
import { dirname } from 'path';
import { getTsgoTypeScript } from './typescriptVersions';

interface PkgInfo {
    pkgJsonName: string;
    moduleName: string;
    major: number;
    minor: number;
    patch: number;
    preRelease: string | null;
    path: string;
    bin: Record<string, string>;
}

/**
 * package.json `name` of each accepted TypeScript 7 package, mapped to its compiler bin.
 * `typescript` also covers the `@typescript/native` alias. tsrs is a Rust port of TypeScript 7.
 */
export const TS7_BINS: Record<string, string> = {
    typescript: 'tsc',
    '@typescript/native-preview': 'tsgo',
    tsrs: 'tsrs'
};

export function tryParseTs7Version(tsconfigPath: string): PkgInfo | null {
    const selected = getTsgoTypeScript(dirname(tsconfigPath));
    const pkg = selected ? tryParsePkg(tsconfigPath, selected.moduleName) : null;

    if (pkg && pkg.pkgJsonName in TS7_BINS && pkg.major >= 7) {
        return pkg;
    }

    return null;
}

export function formatTsGoNotFoundError(flagName: string) {
    return (
        `svelte-check ${flagName} requires TypeScript 7 installed as \`@typescript/native\` (or \`@typescript/native-preview\`, or \`tsrs\`) ` +
        'for the native checker. You can install it alongside TypeScript 6 with an npm alias:\n' +
        'npm install --save-dev typescript@~6 @typescript/native@npm:typescript@7\n' +
        'TypeScript 7.1+ uses content mappers; TypeScript 7.0 still requires TypeScript 5 or 6 as `typescript`.\n'
    );
}

function tryParsePkg(tsconfigPath: string, name: string): PkgInfo | null {
    try {
        const pkgPath = require.resolve(name + '/package.json', {
            paths: [tsconfigPath, __dirname]
        });
        const pkg = require(pkgPath);
        const version: string = pkg.version || '';

        const parts = version.split('.');
        if (parts.length < 3) {
            return null;
        }
        const [major, minor] = parts.slice(0, 2).map((part) => parseInt(part, 10));
        const patch = parseInt(parts[2].split('-')[0], 10);
        const preRelease = version.includes('-') ? version.split('-')[1] : null;
        return {
            major,
            minor,
            patch,
            preRelease,
            pkgJsonName: pkg.name,
            moduleName: name,
            path: pkgPath,
            bin: pkg.bin || {}
        };
    } catch (e) {
        return null;
    }
}

export async function tryLoadApi(
    tsconfigPath: string,
    info: PkgInfo
): Promise<typeof syncApi | null> {
    if (shouldLoadStableApi(info)) {
        return await tryImport(info.moduleName + '/sync', tsconfigPath);
    }

    return await tryImport(info.moduleName + '/unstable/sync', tsconfigPath);
}

export async function tryLoadAst(
    tsconfigPath: string,
    info: PkgInfo
): Promise<typeof syncAst | null> {
    if (shouldLoadStableApi(info)) {
        return await tryImport(info.moduleName + '/ast', tsconfigPath);
    }

    return await tryImport(info.moduleName + '/unstable/ast', tsconfigPath);
}

export async function tryLoadFs(
    tsconfigPath: string,
    info: PkgInfo
): Promise<typeof syncFs | null> {
    if (shouldLoadStableApi(info)) {
        return await tryImport(info.moduleName + '/fs', tsconfigPath);
    }

    return await tryImport(info.moduleName + '/unstable/fs', tsconfigPath);
}

async function tryImport(moduleName: string, tsconfigPath: string): Promise<any | null> {
    try {
        const modulePath = require.resolve(moduleName, {
            paths: [tsconfigPath, __dirname]
        });
        return await import(pathToFileURL(modulePath).href);
    } catch (e) {
        return null;
    }
}

function shouldLoadStableApi(pkg: PkgInfo) {
    return pkg.major > 7 || (pkg.major === 7 && pkg.minor >= 1);
}
