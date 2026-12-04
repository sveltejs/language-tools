import type { TsApiAccess } from '../plugins/typescript-go/TsApiService';
import type { tsApiAsync } from '../plugins/typescript-go/types';
import { urlToPath } from '../utils';
import { extractSvelteImportSpecifiers } from './importSpecifiers';

/** CLI-only, positive proof that supplemental missing-import diagnostics cannot add anything. */
export interface SvelteCheckTs7ApiAccess extends TsApiAccess {
    canSkipUnresolvedSvelteImports?: (uri: string, text: string) => Promise<boolean>;
}

/**
 * A check scoped to one program of one snapshot. Never infer resolution from existence on disk:
 * aliases, moduleSuffixes, mapper includes, etc. can keep an existing file from resolving.
 *
 * This first fast path supports ESM-format files in bundler projects emitting/preserving ESM.
 * Their static imports use ESNext resolution, unless a type import overrides it with an attribute.
 * Other modes and overrides retain the full semantic check. References can supply files with
 * different compiler options, so those programs also keep the full check.
 */
export function createSvelteImportCheck(
    project: tsApiAsync.Project,
    files: readonly string[],
    api: typeof tsApiAsync
): NonNullable<SvelteCheckTs7ApiAccess['canSkipUnresolvedSvelteImports']> {
    const options = project.program.getCompilerOptions();
    const supported =
        options.moduleResolution === api.ModuleResolutionKind.Bundler &&
        (options.module === api.ModuleKind.ESNext || options.module === api.ModuleKind.Preserve) &&
        !(
            options.resolvePackageJsonExports === false &&
            options.resolvePackageJsonImports === false
        ) &&
        !project.parsedCommandLine.projectReferences?.length;
    // These are program members, not the speculative disk scan. Exact TS paths deliberately
    // avoid conflating distinct files on case-sensitive hosts; a mismatch just takes the fallback.
    const knownSvelteFiles = new Set(files.filter((file) => file.endsWith('.svelte')));
    const resolutions = new Map<string, Promise<boolean>>();

    return async (uri, text) => {
        if (!supported || text.includes('resolution-mode')) {
            return false;
        }
        const specifiers = extractSvelteImportSpecifiers(text);
        if (!specifiers) {
            return false;
        }
        if (!specifiers.length) {
            return true;
        }
        const fileName = urlToPath(uri);
        if (!fileName || !/\.(?:svelte|[jt]sx?|m[jt]s)$/.test(fileName)) {
            return false;
        }
        // Explicit .cts/.cjs extensions (excluded above), or a recorded CommonJS package scope,
        // can override the project's ESM emit format. A default implied CommonJS format alone
        // does not: TS falls back to `module` outside Node16/NodeNext in that case.
        // Metadata is tiny and cached by the API; it does not fetch the source-file AST.
        const metadata = await project.program
            .getSourceFileMetadata({ uri })
            .catch(() => undefined);
        if (
            !metadata ||
            metadata.packageJsonType === 'commonjs' ||
            (metadata.impliedNodeFormat !== api.ModuleKind.ESNext &&
                metadata.impliedNodeFormat !== api.ModuleKind.CommonJS)
        ) {
            return false;
        }
        return (
            await Promise.all(
                specifiers.map((specifier) => {
                    const key = JSON.stringify([uri, specifier]);
                    let resolved = resolutions.get(key);
                    if (!resolved) {
                        resolved = project.program
                            .getResolvedModule({ uri }, specifier, api.ModuleKind.ESNext)
                            .then(
                                (result) =>
                                    !!result && knownSvelteFiles.has(result.resolvedFileName),
                                // An unavailable cache/query is not proof of a missing or valid import.
                                () => false
                            );
                        resolutions.set(key, resolved);
                    }
                    return resolved;
                })
            )
        ).every(Boolean);
    };
}
