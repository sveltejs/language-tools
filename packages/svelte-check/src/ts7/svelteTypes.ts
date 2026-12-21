import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';

export const SVELTE_TYPES_PATTERN = /[\\/]node_modules[\\/]svelte[\\/]types[\\/]index\.d\.ts$/;

/**
 * TypeScript 7 reads declarations from disk, unlike the TS6 language service whose snapshots
 * mask Svelte's catch-all module. Remove that fallback only from Svelte's own declarations, so
 * missing component imports are errors while a project's custom ambient modules keep working.
 *
 * Resolve each config's Svelte upfront (to avoid a second compiler run on a fresh install) and
 * also match any `node_modules/svelte/types/index.d.ts` reported by `tsc --listFiles` (such as a
 * dependency's private copy). Returned paths are canonical, deduplicated paths actually replaced
 * by this invocation.
 *
 * This intentionally patches installed files. Atomic replacement breaks pnpm/store hardlinks
 * instead of truncating their shared inode, and leaves symlinks pointing at the patched file.
 * No TypeScript compiler API is loaded.
 */
export async function removeSvelteAmbientDeclarations(
    tsconfigPaths: readonly string[],
    programFiles: readonly string[] = []
): Promise<string[]> {
    const candidates = new Set<string>();

    for (const config of tsconfigPaths) {
        try {
            const pkg = require.resolve('svelte/package.json', {
                paths: [path.dirname(path.resolve(config))]
            });
            candidates.add(path.join(path.dirname(pkg), 'types', 'index.d.ts'));
        } catch (error) {
            if (errorCode(error) !== 'MODULE_NOT_FOUND') {
                throw failure(`resolve Svelte from ${config}`, error);
            }
        }
    }

    for (const filename of programFiles) {
        if (SVELTE_TYPES_PATTERN.test(filename)) {
            candidates.add(filename);
        }
    }

    const patched: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
        let filename: string;
        try {
            filename = await fs.realpath(candidate);
        } catch (error) {
            if (isMissing(error)) continue;
            throw failure(`resolve declaration ${candidate}`, error);
        }
        if (seen.has(filename)) continue;
        seen.add(filename);
        try {
            const original = await fs.readFile(filename, 'utf8');
            const updated = blankAmbientDeclarations(original);
            if (updated !== original && (await replaceAtomically(filename, original, updated))) {
                patched.push(filename);
            }
        } catch (error) {
            throw failure(
                `remove Svelte's ambient '*.svelte' declaration from ${candidate}`,
                error
            );
        }
    }
    return patched;
}

function blankAmbientDeclarations(text: string): string {
    return text.replace(/declare module (['"])\*\.svelte\1 \{[\s\S]*?\n\}/g, (match) =>
        match.replace(/[^\r\n]/g, ' ')
    );
}

async function replaceAtomically(filename: string, original: string, updated: string) {
    const temporary = path.join(path.dirname(filename), `.svelte-check-${randomUUID()}.tmp`);
    let created = false;
    try {
        const { mode } = await fs.stat(filename);
        const handle = await fs.open(temporary, 'wx', mode);
        created = true;
        try {
            await handle.writeFile(updated, 'utf8');
            await handle.chmod(mode);
            await handle.sync();
        } finally {
            await handle.close();
        }
        const current = await fs.readFile(filename, 'utf8');
        if (current !== original) {
            if (current === updated) return false; // Another checker already did the same work.
            throw new Error('The file changed while preparing its replacement; retry the check');
        }
        await fs.rename(temporary, filename);
        return true;
    } finally {
        if (created) {
            await fs.unlink(temporary).catch((error) => {
                if (!isMissing(error)) throw error;
            });
        }
    }
}

function errorCode(error: unknown): unknown {
    return (error as NodeJS.ErrnoException)?.code;
}

function isMissing(error: unknown) {
    return errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR';
}

function failure(action: string, error: unknown): Error {
    return new Error(
        `Could not ${action}: ${error instanceof Error ? error.message : String(error)}`
    );
}
