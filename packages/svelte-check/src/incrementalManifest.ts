import * as fs from 'fs';
import * as path from 'path';
import type { InternalHelpers } from 'svelte2tsx';
import type { Diagnostic } from 'vscode-languageserver-protocol';

// Shared by generated-file builds and diagnostic-only TS7 builds. No compiler runtime imports.
export type ManifestEntry = {
    sourcePath: string;
    outPath: string;
    mtimeMs: number;
    size: number;
    // Svelte file specific fields
    dtsPath?: string;
    isTsFile?: boolean;
    compilerWarnings?: Diagnostic[];
    cssDiagnostics?: Diagnostic[];
    // Kit file specific fields
    isKitFile?: boolean;
    addedCode?: InternalHelpers.AddedCode[];
};

export type Manifest = {
    version: number;
    entries: Record<string, ManifestEntry>;
    diagnosticContexts?: Record<
        string,
        Record<string, { fingerprint: string; diagnostics: Diagnostic[] }>
    >;
    /**
     * Written by the content mapper (`@sveltejs/ts-content-mapper`) on TS7 runs, which svelte-check
     * only carries over: per tsconfig and Svelte file, its last result and what it was made from
     */
    contentMapper?: Record<string, Record<string, { fingerprint: string; outPath: string }>>;
};

export const MANIFEST_VERSION = 3;
const SVELTE_KIT_DIR = '.svelte-kit';
const NODE_MODULES_DIR = 'node_modules';
const CACHE_DIR_NAME = '.svelte-check';

function toPosixPath(value: string) {
    return value.replace(/\\/g, '/');
}

function toRelativePosix(baseDir: string, targetPath: string) {
    return toPosixPath(path.relative(baseDir, targetPath) || '.');
}

export function getCacheDir(workspacePath: string, { useNodeModules = true } = {}): string {
    const svelteKitDir = path.join(workspacePath, SVELTE_KIT_DIR);
    if (fs.existsSync(svelteKitDir) && fs.statSync(svelteKitDir).isDirectory()) {
        return path.join(svelteKitDir, CACHE_DIR_NAME);
    }
    if (useNodeModules) {
        const nodeModulesDir = path.join(workspacePath, NODE_MODULES_DIR);
        if (fs.existsSync(nodeModulesDir) && fs.statSync(nodeModulesDir).isDirectory()) {
            return path.join(nodeModulesDir, CACHE_DIR_NAME);
        }
    }
    return path.join(workspacePath, CACHE_DIR_NAME);
}

/** All cache locations are ignored even if .svelte-kit or node_modules is created during a watch session. */
export function isInCacheDir(workspacePath: string, filePath: string): boolean {
    return [
        path.join(workspacePath, CACHE_DIR_NAME),
        path.join(workspacePath, SVELTE_KIT_DIR, CACHE_DIR_NAME),
        path.join(workspacePath, NODE_MODULES_DIR, CACHE_DIR_NAME)
    ].some((directory) => filePath === directory || filePath.startsWith(directory + path.sep));
}

export function loadManifest(manifestPath: string, workspacePath: string): Manifest {
    if (!fs.existsSync(manifestPath)) {
        return { version: MANIFEST_VERSION, entries: {} };
    }
    try {
        const data = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Manifest;
        if (data.version !== MANIFEST_VERSION) {
            return { version: MANIFEST_VERSION, entries: {} };
        }
        // Resolve relative paths to absolute
        const resolvedEntries: Record<string, ManifestEntry> = {};
        for (const [relKey, entry] of Object.entries(data.entries)) {
            const absKey = toPosixPath(path.resolve(workspacePath, relKey));
            resolvedEntries[absKey] = {
                ...entry,
                sourcePath: toPosixPath(path.resolve(workspacePath, entry.sourcePath)),
                outPath: toPosixPath(path.resolve(workspacePath, entry.outPath)),
                dtsPath: entry.dtsPath
                    ? toPosixPath(path.resolve(workspacePath, entry.dtsPath))
                    : undefined
            };
        }
        const diagnosticContexts: NonNullable<Manifest['diagnosticContexts']> = {};
        if (data.diagnosticContexts && typeof data.diagnosticContexts === 'object') {
            for (const [key, entries] of Object.entries(data.diagnosticContexts)) {
                if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
                const valid: (typeof diagnosticContexts)[string] = {};
                for (const [file, entry] of Object.entries(entries)) {
                    if (
                        entry &&
                        typeof entry.fingerprint === 'string' &&
                        Array.isArray(entry.diagnostics) &&
                        entry.diagnostics.every(
                            (diagnostic) =>
                                diagnostic &&
                                typeof diagnostic.message === 'string' &&
                                diagnostic.range?.start &&
                                diagnostic.range?.end &&
                                (diagnostic.source === 'svelte' || diagnostic.source === 'css')
                        )
                    ) {
                        valid[file] = entry;
                    }
                }
                diagnosticContexts[key] = valid;
            }
        }
        return { ...data, version: data.version, entries: resolvedEntries, diagnosticContexts };
    } catch {
        return { version: MANIFEST_VERSION, entries: {} };
    }
}

/**
 * Persists the incremental build manifest to disk.
 * Converts all absolute paths to relative paths before writing to ensure
 * the manifest remains portable across different machines/environments.
 *
 * @param manifestPath - Path where the manifest.json should be written
 * @param manifest - The manifest data with absolute paths
 * @param workspacePath - Workspace root for computing relative paths
 */
export function writeManifest(manifestPath: string, manifest: Manifest, workspacePath: string) {
    // Convert absolute paths to relative for storage
    const relativeEntries: Record<string, ManifestEntry> = {};
    for (const [absKey, entry] of Object.entries(manifest.entries)) {
        const relKey = toRelativePosix(workspacePath, absKey);
        relativeEntries[relKey] = {
            ...entry,
            sourcePath: toRelativePosix(workspacePath, entry.sourcePath),
            outPath: toRelativePosix(workspacePath, entry.outPath),
            dtsPath: entry.dtsPath ? toRelativePosix(workspacePath, entry.dtsPath) : undefined
        };
    }
    const data: Manifest = {
        ...manifest,
        version: MANIFEST_VERSION,
        entries: relativeEntries
    };
    // Renamed into place: the content mapper reads and writes the manifest during TS7 runs
    const temp = `${manifestPath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(temp, manifestPath);
}

/**
 * The manifest of TS7 runs, created if missing: the content mapper only writes into an existing
 * one, so that its format stays svelte-check's.
 */
export function createTs7Manifest(workspacePath: string): string | undefined {
    const manifestPath = path.join(getCacheDir(workspacePath), 'manifest.json');
    try {
        if (!fs.existsSync(manifestPath)) {
            fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
            writeManifest(manifestPath, { version: MANIFEST_VERSION, entries: {} }, workspacePath);
        }
        return manifestPath;
    } catch {
        // An unwritable optional cache must not change the check result.
        return undefined;
    }
}
