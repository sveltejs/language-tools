import * as fs from 'fs';

/**
 * TypeScript version facts shared by the TypeScript 6 path (`ts6.ts`) and the TypeScript 7 path
 * (`ts7/`). Nothing in here loads TypeScript.
 */

/** The npm alias for TypeScript 7 while TypeScript 6 is installed as `typescript` */
export const TS7_ALIAS = '@typescript/native';

/**
 * tsrs, a Rust port of TypeScript 7, installed under its own name. Its package has TypeScript 7's
 * API under the same subpaths (`tsrs/async`, `tsrs/ast`, ...) and versions that start with the
 * TypeScript version it ports (`7.1.0-beta.tsrs7`).
 */
export const TSRS = 'tsrs';

export interface ParsedVersion {
    major: number;
    minor: number;
}

export function parseVersion(version: string): ParsedVersion {
    const [major, minor] = version.split('.').map((part) => parseInt(part, 10));
    return { major, minor };
}

/** 7.1 or newer, the first version with content mappers */
export function isSupportedTypeScript7(version: ParsedVersion): boolean {
    return version.major > 7 || (version.major === 7 && version.minor >= 1);
}

/** How to install TypeScript 7.1 or higher: as `typescript`, or next to TypeScript 6 as the alias */
export const INSTALL_TYPESCRIPT_7 =
    'Install a TypeScript 7.1 or higher\n' +
    `or, to keep TypeScript 6 as \`typescript\`, next to it: npm install --save-dev ${TS7_ALIAS}@npm:typescript@^7.1`;

/** The version of a package resolved from `directory` (or from svelte-check if omitted), if installed */
export function findPackage(
    moduleName: string,
    directory?: string
): { name: string; version: string; packageJsonPath: string } | undefined {
    try {
        const packageJsonPath = require.resolve(
            `${moduleName}/package.json`,
            directory ? { paths: [directory] } : undefined
        );
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
        return { name: pkg.name ?? '', version: pkg.version ?? '', packageJsonPath };
    } catch {
        return undefined;
    }
}

export interface ImpliedTypeScript7 {
    /** `typescript`, the native alias, native-preview, or `tsrs` */
    moduleName: string;
    version: string;
}

/**
 * The project's primary TypeScript selects the content-mapper backend automatically from 7.1.
 * With TypeScript 5/6 as `typescript`, a native alias remains opt-in through --tsgo. tsrs can
 * select the backend automatically when no TypeScript 5/6 is installed alongside it.
 */
export function getImpliedTypeScript7(projectDirectory: string): ImpliedTypeScript7 | undefined {
    // The legacy chunk resolves its compiler from svelte-check. If that is TS7, loading it
    // would fail even when another TypeScript is visible from the project.
    const ownTypeScript = findPackage('typescript');
    const typescript = findPackage('typescript', projectDirectory) ?? ownTypeScript;
    for (const candidate of [typescript, ownTypeScript]) {
        if (candidate && isSupportedTypeScript7(parseVersion(candidate.version))) {
            return { moduleName: 'typescript', version: candidate.version };
        }
    }
    if (typescript && parseVersion(typescript.version).major < 7) {
        return undefined;
    }
    const tsrs = findPackage(TSRS, projectDirectory);
    return tsrs && isSupportedTypeScript7(parseVersion(tsrs.version))
        ? { moduleName: TSRS, version: tsrs.version }
        : undefined;
}

/** The actual native installation selected by --tsgo, including legacy TypeScript 7.0. */
export function getTsgoTypeScript(
    projectDirectory: string
): (ImpliedTypeScript7 & { packageJsonPath: string }) | undefined {
    // Prefer all project-local choices over svelte-check's own fallback installation. This
    // also keeps an explicitly installed project tsrs from being shadowed by our dev alias.
    for (const directory of new Set([projectDirectory, __dirname])) {
        for (const moduleName of [TS7_ALIAS, '@typescript/native-preview', TSRS]) {
            const found = findPackage(moduleName, directory);
            if (
                found &&
                parseVersion(found.version).major >= 7 &&
                ['typescript', '@typescript/native-preview', TSRS].includes(found.name)
            ) {
                return {
                    moduleName,
                    version: found.version,
                    packageJsonPath: found.packageJsonPath
                };
            }
        }
    }
    return undefined;
}

/**
 * Why the legacy TypeScript 5/6 path cannot run: it needs that compiler's JS API. TS7.0
 * --tsgo and --tsgo-experimental-api still use it, whereas the content-mapper backend does not.
 * TypeScript 7.1 or newer (or tsrs without TypeScript 5/6) doesn't get here (see
 * `getImpliedTypeScript7`), but TypeScript 7.0 does.
 */
export function getTypeScript6Problem(): string | undefined {
    const typescript = findPackage('typescript');
    if (!typescript) {
        return (
            'svelte-check requires TypeScript, but it could not find the `typescript` package. ' +
            // not `typescript@latest`, that's TypeScript 7.0, which works in neither mode
            'Install TypeScript 6 with: npm install --save-dev typescript@^6\n' +
            'For the experimental TypeScript 7 support, see https://github.com/sveltejs/language-tools/tree/master/packages/svelte-check#typescript-7-experimental'
        );
    }
    if (parseVersion(typescript.version).major < 7) {
        return undefined;
    }
    return (
        `svelte-check found TypeScript ${typescript.version} as \`typescript\` (${typescript.packageJsonPath}), which it doesn't support: ` +
        `its default mode needs TypeScript 5 or 6, its experimental TypeScript 7 support needs TypeScript 7.1 or higher.\n` +
        INSTALL_TYPESCRIPT_7 +
        '\nor install TypeScript 6: npm install --save-dev typescript@^6'
    );
}
