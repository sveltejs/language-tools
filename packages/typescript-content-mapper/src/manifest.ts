import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The path of svelte-check's incremental manifest (`manifest.json` in its cache directory), set by
 * svelte-check on `--incremental` runs. TypeScript parses every file of a program on every run, so it asks
 * for every Svelte file again even when nothing changed: the manifest's `contentMapper` section
 * points to the last result of each file, so that an unchanged one is read back instead.
 */
export const MANIFEST_ENV = 'SVELTE_TS_CONTENT_MAPPER_MANIFEST';

/** The results, next to the manifest, one file per fingerprint */
const RESULTS_DIR = 'content-mapper';

interface ManifestEntry {
    /** Hash of everything the result was made from */
    fingerprint: string;
    /** The result, relative to the manifest's directory */
    outPath: string;
}

/** tsconfig (empty for the inferred project) → file → entry */
type Section = Record<string, Record<string, ManifestEntry>>;

export interface ResultCache {
    /** The entry of `file` in `project` for a result made from `inputs` */
    entry(project: string, file: string, inputs: string): CacheEntry;
    /**
     * Points the manifest to the results stored since the last flush. TypeScript kills the
     * process once it has all results, so call it before handing the last one out.
     */
    flush(): void;
}

export interface CacheEntry {
    /** The stored result, if it was made from the same inputs */
    get<T>(): T | undefined;
    /** Stores the result, in place of the file's old one once the manifest is flushed */
    set(result: unknown): void;
}

/**
 * svelte-check creates the manifest and owns its other sections: without a readable manifest,
 * there is no cache. A flush rereads the manifest and replaces only the sections of the projects
 * with new results, so that it keeps what svelte-check or another mapper process (one per project
 * in watch mode) wrote meanwhile. Nothing here throws: the cache is optional.
 */
export function createResultCache(manifestPath: string): ResultCache | undefined {
    const manifest = readManifest(manifestPath);
    if (!manifest) {
        return undefined;
    }
    const dir = path.dirname(manifestPath);
    const section = readSection(manifest.contentMapper);
    /** Projects with new results */
    const changed = new Set<string>();
    /** Results the manifest no longer points to after the next flush */
    const replaced = new Set<string>();
    /** Projects whose entries of deleted files were removed */
    const pruned = new Set<string>();

    return {
        entry(project, file, inputs) {
            const fingerprint = crypto
                .createHash('sha256')
                .update(JSON.stringify([project, file, inputs]))
                .digest('hex');
            return {
                get() {
                    const entry = section[project]?.[file];
                    if (entry?.fingerprint !== fingerprint) {
                        return undefined;
                    }
                    try {
                        return JSON.parse(fs.readFileSync(path.join(dir, entry.outPath), 'utf-8'));
                    } catch {
                        return undefined;
                    }
                },
                set(result) {
                    const outPath = resultPath(fingerprint);
                    try {
                        fs.mkdirSync(path.join(dir, RESULTS_DIR), { recursive: true });
                        fs.writeFileSync(path.join(dir, outPath), JSON.stringify(result));
                    } catch {
                        return;
                    }
                    const entries = (section[project] ??= {});
                    const old = entries[file];
                    if (old && old.outPath !== outPath) {
                        replaced.add(old.outPath);
                    }
                    entries[file] = { fingerprint, outPath };
                    changed.add(project);
                }
            };
        },
        flush() {
            const manifest = changed.size ? readManifest(manifestPath) : undefined;
            if (!manifest) {
                return;
            }
            const stored = isObject(manifest.contentMapper) ? manifest.contentMapper : {};
            for (const project of changed) {
                const entries = section[project];
                if (!pruned.has(project)) {
                    pruned.add(project);
                    for (const [file, entry] of Object.entries(entries)) {
                        if (!fs.existsSync(file)) {
                            delete entries[file];
                            replaced.add(entry.outPath);
                        }
                    }
                }
                stored[project] = entries;
            }
            manifest.contentMapper = stored;
            // Renamed into place, so that svelte-check or another mapper never reads half of it
            const temp = `${manifestPath}.${process.pid}.tmp`;
            try {
                fs.writeFileSync(temp, JSON.stringify(manifest, null, 2));
                fs.renameSync(temp, manifestPath);
            } catch {
                remove(temp);
                return;
            }
            changed.clear();
            const current = new Set(
                Object.values(section).flatMap((entries) =>
                    Object.values(entries).map((entry) => entry.outPath)
                )
            );
            for (const outPath of replaced) {
                if (!current.has(outPath)) {
                    remove(path.join(dir, outPath));
                }
            }
            replaced.clear();
        }
    };
}

function remove(file: string) {
    try {
        fs.rmSync(file, { force: true });
    } catch {
        // A result no entry points to is never read, only left on disk
    }
}

function resultPath(fingerprint: string): string {
    return `${RESULTS_DIR}/${fingerprint}.json`;
}

function readManifest(manifestPath: string): Record<string, any> | undefined {
    try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        return isObject(manifest) ? manifest : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The entries in the shape this mapper writes. Others are dropped: their `outPath` is never read or
 * removed, it only ever names a result of ours.
 */
function readSection(value: unknown): Section {
    const section: Section = {};
    for (const [project, entries] of Object.entries(isObject(value) ? value : {})) {
        if (!isObject(entries)) {
            continue;
        }
        section[project] = {};
        for (const [file, entry] of Object.entries<any>(entries)) {
            if (
                typeof entry?.fingerprint === 'string' &&
                /^[0-9a-f]{64}$/.test(entry.fingerprint) &&
                entry.outPath === resultPath(entry.fingerprint)
            ) {
                section[project][file] = { fingerprint: entry.fingerprint, outPath: entry.outPath };
            }
        }
    }
    return section;
}

function isObject(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
