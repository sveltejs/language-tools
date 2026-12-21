import { TextDecoder } from 'util';
import * as path from 'path';
import { readFileSync } from 'fs';
import { Uri, workspace } from 'vscode';
import type { GenerateConfig } from './generateFiles/types';
import { atLeast } from '../version';

export async function fileExists(file: string) {
    try {
        await workspace.fs.stat(Uri.file(file));
        return true;
    } catch (err) {
        return false;
    }
}

export async function findFile(searchPath: string, fileName: string) {
    for (;;) {
        const filePath = path.join(searchPath, fileName);
        if (await fileExists(filePath)) {
            return filePath;
        }
        const parentPath = path.dirname(searchPath);
        if (parentPath === searchPath) {
            return;
        }
        searchPath = parentPath;
    }
}

export async function checkProjectKind(searchPath: string): Promise<GenerateConfig['kind']> {
    const tsconfig = await findFile(searchPath, 'tsconfig.json');
    const jsconfig = await findFile(searchPath, 'jsconfig.json');

    const svelteVersion = await getVersionFromPackageJson('svelte');
    const withRunes = atLeast({
        packageName: 'svelte',
        versionMin: '5',
        versionToCheck: svelteVersion ?? '',
        fallback: true
    });

    const svelteKitVersion = await getVersionFromPackageJson('@sveltejs/kit');
    let withProps = atLeast({
        packageName: '@sveltejs/kit',
        versionMin: '2.16',
        versionToCheck: svelteKitVersion ?? '',
        fallback: true
    });

    let withAppState = atLeast({
        packageName: '@sveltejs/kit',
        versionMin: '2.12',
        versionToCheck: svelteKitVersion ?? '',
        fallback: true
    });

    const withTs = !!tsconfig && (!jsconfig || tsconfig.length >= jsconfig.length);
    let withSatisfies = false;
    if (withTs) {
        try {
            const packageJSONPath = require.resolve('typescript/package.json', {
                paths: [tsconfig]
            });
            // Package exports can redirect this subpath to code or a different data file.
            if (path.basename(packageJSONPath) !== 'package.json') {
                throw new Error('Expected a TypeScript package.json file');
            }
            const { version } = JSON.parse(readFileSync(packageJSONPath, 'utf-8'));
            withSatisfies = atLeast({
                packageName: 'typescript',
                versionMin: '4.9',
                versionToCheck: version,
                fallback: true
            });
        } catch (e) {
            withSatisfies = true;
        }
    }

    return {
        withTs,
        withSatisfies,
        withRunes,
        withProps,
        withAppState
    };
}

export async function getVersionFromPackageJson(packageName: string): Promise<string | undefined> {
    const packageJsonList = await workspace.findFiles('**/package.json', '**/node_modules/**');

    if (packageJsonList.length === 0) {
        return undefined;
    }

    for (const fileUri of packageJsonList) {
        try {
            const text = new TextDecoder().decode(await workspace.fs.readFile(fileUri));
            const pkg = JSON.parse(text);
            const svelteVersion =
                pkg.devDependencies?.[packageName] ?? pkg.dependencies?.[packageName];

            if (svelteVersion !== undefined) {
                return svelteVersion;
            }
        } catch (error) {
            console.error(error);
        }
    }

    return undefined;
}
