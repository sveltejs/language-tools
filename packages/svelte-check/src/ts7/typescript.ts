import * as path from 'path';
import { SvelteCheckTs7Error } from 'svelte-language-server/svelte-check-ts7';
import {
    findPackage,
    INSTALL_TYPESCRIPT_7,
    isSupportedTypeScript7,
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
    const found: TypeScript7Package[] = [];
    for (const directory of new Set([path.dirname(tsconfigPath), __dirname])) {
        for (const moduleName of moduleNames) {
            const pkg = findPackage(moduleName, directory);
            if (pkg) {
                found.push({
                    moduleName,
                    version: pkg.version,
                    packageJsonPath: pkg.packageJsonPath
                });
            }
        }
    }
    const supported = found.find((pkg) => isSupportedTypeScript7(parseVersion(pkg.version)));
    if (supported) {
        return supported;
    }

    const typescript7 = found.find((pkg) => parseVersion(pkg.version).major >= 7);
    const requirement = "svelte-check's content-mapper backend requires TypeScript 7.1 or higher";
    throw new SvelteCheckTs7Error(
        (typescript7
            ? `${requirement}, found ${typescript7.version} (${typescript7.packageJsonPath}). ` +
              'TypeScript 7.0 has no content mappers, so it would silently skip Svelte files.'
            : `${requirement} in the project, as \`typescript\`, as \`${TS7_ALIAS}\` or as \`${TSRS}\` (found ${
                  found.map((pkg) => `${pkg.moduleName} ${pkg.version}`).join(', ') || 'none'
              }).`) +
            '\n' +
            INSTALL_TYPESCRIPT_7
    );
}
