import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * A directory for an on-disk cache of transform results, for runs of short-lived TypeScript
 * processes (svelte-check sets it for `--incremental`). TypeScript has no cache of its own for
 * mapped files: it parses every file of a program on every run, so it asks for every Svelte file
 * again even when nothing changed.
 */
export const CACHE_ENV = 'SVELTE_TS_CONTENT_MAPPER_CACHE';

/** Bump when the stored format or the meaning of a key part changes */
const FORMAT = 'svelte-ts-content-mapper-cache-1';

export interface TransformCache {
    /** The stored result for `key`, if it was stored for the content with this `hash` */
    get<T>(key: string, contentHash: string): T | undefined;
    /** Stores `result` for `key` and the content with this `hash` (asynchronously) */
    set(key: string, contentHash: string, result: unknown): void;
}

/**
 * One file per key (everything a transform depends on except the content: the code of the mapper
 * and svelte2tsx, the Svelte and TypeScript versions, the options and the file name), holding the
 * hash of the content it was made for and the result. An edit of a file replaces its entry, so the
 * cache doesn't grow with edits; entries of deleted files stay until the directory is removed.
 *
 * Writes go to a temporary file that is renamed, so a reader (another process, or this one after
 * TS killed it mid-write) sees a whole entry or none. Anything unreadable is a miss.
 */
export function createTransformCache(dir: string, codeFingerprint: string): TransformCache {
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch {
        // a miss on every read, failed writes are ignored
    }
    const entryFile = (key: string) => path.join(dir, hash(codeFingerprint, key) + '.json');
    return {
        get(key, contentHash) {
            let text: string;
            try {
                text = fs.readFileSync(entryFile(key), 'utf-8');
            } catch {
                return undefined;
            }
            const newline = text.indexOf('\n');
            if (newline < 0 || text.slice(0, newline) !== contentHash) {
                return undefined;
            }
            try {
                return JSON.parse(text.slice(newline + 1));
            } catch {
                return undefined;
            }
        },
        set(key, contentHash, result) {
            const file = entryFile(key);
            const text = contentHash + '\n' + JSON.stringify(result);
            const temp = `${file}.${process.pid}.${++tempCounter}.tmp`;
            fs.writeFile(temp, text, (error) => {
                if (error) {
                    return;
                }
                fs.rename(temp, file, (renameError) => {
                    if (renameError) {
                        fs.rm(temp, { force: true }, () => {});
                    }
                });
            });
        }
    };
}

let tempCounter = 0;

/** Hashes the parts, unambiguously (each one is length-prefixed) */
export function hash(...parts: string[]): string {
    const hasher = crypto.createHash('sha256');
    for (const part of parts) {
        hasher.update(`${part.length}:`);
        hasher.update(part);
    }
    return hasher.digest('hex');
}

/**
 * Identifies the code that makes the results: the contents of the JavaScript files of the given
 * package directories (top level and `dist/`), so that a rebuilt svelte2tsx or mapper (also an
 * unreleased one, whose version doesn't change) doesn't reuse old results.
 */
export function fingerprintCode(packageDirs: string[]): string {
    const hasher = crypto.createHash('sha256');
    hasher.update(FORMAT);
    for (const dir of packageDirs) {
        for (const sub of ['', 'dist']) {
            let names: string[];
            try {
                names = fs.readdirSync(path.join(dir, sub)).sort();
            } catch {
                continue;
            }
            for (const name of names) {
                if (!/\.(c|m)?js$/.test(name) && name !== 'package.json') {
                    continue;
                }
                const file = path.join(dir, sub, name);
                try {
                    hasher.update(`\0${file}\0`);
                    hasher.update(fs.readFileSync(file) as Uint8Array);
                } catch {
                    // not a file
                }
            }
        }
    }
    return hasher.digest('hex');
}
