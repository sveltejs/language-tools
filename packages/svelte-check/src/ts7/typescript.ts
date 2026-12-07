import * as path from 'path';
import { pathToFileURL } from 'url';
import type { TypeScript7Modules } from 'svelte-language-server/svelte-check-ts7';
import { SvelteCheckTs7Error } from 'svelte-language-server/svelte-check-ts7';
import {
    findPackage as findPackageVersion,
    INSTALL_TYPESCRIPT_7,
    isSupportedTypeScript7,
    ParsedVersion,
    parseVersion,
    TS7_ALIAS,
    TSRS
} from '../typescriptVersions';

export interface TypeScript7Package {
    /** How it's imported: `typescript`, the alias or `tsrs` */
    moduleName: string;
    version: string;
    packageJsonPath: string;
}

interface FoundPackage extends TypeScript7Package {
    parsed: ParsedVersion;
}

/**
 * The project's TypeScript 7, resolved from the tsconfig directory: `typescript`,
 * `@typescript/native`, or tsrs (a Rust port of TypeScript 7 with the same API), in this order.
 *
 * Requires 7.1, the first version with content mappers. 7.0 ignores the tsconfig's
 * `contentMappers` and the API's `runExternalCode` without any error, so Svelte files would
 * silently not be checked.
 */
export function resolveTypeScript7(tsconfigPath: string): TypeScript7Package {
    const moduleNames = ['typescript', TS7_ALIAS, '@typescript/native-preview', TSRS];
    const found = [...new Set([path.dirname(tsconfigPath), __dirname])].flatMap((directory) =>
        moduleNames.map((moduleName) => findPackage(moduleName, directory))
    );
    const supported = found.find((pkg) => pkg && isSupportedTypeScript7(pkg.parsed));
    if (supported) {
        const { parsed, ...pkg } = supported;
        return pkg;
    }

    const typescript7 = found.find((pkg) => pkg && pkg.parsed.major >= 7);
    const requirement = "svelte-check's content-mapper backend requires TypeScript 7.1 or higher";
    throw new SvelteCheckTs7Error(
        (typescript7
            ? `${requirement}, found ${typescript7.version} (${typescript7.packageJsonPath}). ` +
              'TypeScript 7.0 has no content mappers, so it would silently skip Svelte files.'
            : `${requirement} in the project, as \`typescript\`, as \`${TS7_ALIAS}\` or as \`${TSRS}\` (found ${
                  found
                      .filter((pkg): pkg is FoundPackage => !!pkg)
                      .map((pkg) => `${pkg.moduleName} ${pkg.version}`)
                      .join(', ') || 'none'
              }).`) +
            '\n' +
            INSTALL_TYPESCRIPT_7
    );
}

/** `typescript/async` and `typescript/ast` of the resolved package, so that they match its `tsc` */
export async function loadTypeScript7(
    pkg: TypeScript7Package,
    tsconfigPath: string
): Promise<TypeScript7Modules> {
    const [api, ast] = await Promise.all([
        importFromProject(`${pkg.moduleName}/async`, tsconfigPath),
        importFromProject(`${pkg.moduleName}/ast`, tsconfigPath)
    ]);
    if (typeof api?.API !== 'function' || !ast) {
        throw new SvelteCheckTs7Error(
            `Unsupported TypeScript version ${pkg.version} (${pkg.packageJsonPath}): it has no \`async\` API.`
        );
    }
    return { api, ast };
}

function findPackage(moduleName: string, directory: string): FoundPackage | undefined {
    const found = findPackageVersion(moduleName, directory);
    return found && { moduleName, ...found, parsed: parseVersion(found.version) };
}

async function importFromProject(moduleName: string, tsconfigPath: string): Promise<any> {
    const modulePath = require.resolve(moduleName, { paths: [path.dirname(tsconfigPath)] });
    return import(pathToFileURL(modulePath).href);
}
