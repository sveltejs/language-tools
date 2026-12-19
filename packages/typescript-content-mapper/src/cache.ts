import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TransformResult } from './server.js';

function hash(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * One stable file per project and component. Only the fingerprint changes on edits or upgrades.
 * Keep the filename in sync with svelte-check's withMapperCacheCleanup (ts7/index.ts).
 */
export function cacheEntry(dir: string, project: string, file: string, inputs: unknown) {
    const key = hash([path.normalize(project), path.normalize(file)]);
    const filename = path.join(dir, `${key}.json`);
    const fingerprint = hash(inputs);
    return {
        get(): TransformResult | undefined {
            try {
                const entry = JSON.parse(fs.readFileSync(filename, 'utf8'));
                const result = entry?.result;
                if (
                    entry?.fingerprint === fingerprint &&
                    typeof result?.text === 'string' &&
                    (result.extension === '.ts' || result.extension === '.js') &&
                    Array.isArray(result.mappings)
                ) {
                    return result;
                }
            } catch {
                // A missing or corrupt result is a cache miss.
            }
        },
        set(result: TransformResult) {
            // Writing directly would truncate the previous result. Rename a per-process temp
            // file so concurrent checks see either the old or the new result, never partial JSON.
            const temp = `${filename}.${process.pid}.tmp`;
            try {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(temp, JSON.stringify({ fingerprint, result }));
                fs.renameSync(temp, filename);
            } catch {
                try {
                    fs.unlinkSync(temp);
                } catch {
                    // An unwritable cache must not affect the transform.
                }
            }
        }
    };
}
