import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';

interface SveltePackage {
    directory: string;
    json: Record<string, unknown>;
}

/**
 * TypeScript 7 reads declarations from disk, unlike the TS6 language service whose snapshots
 * mask Svelte's catch-all module. Remove that fallback only from Svelte's own declarations, so
 * missing component imports are errors while a project's custom ambient modules keep working.
 *
 * Resolve each config independently (including referenced projects with another Svelte version).
 * Program files can identify further installs, such as a dependency's private copy of Svelte.
 * Returned paths are canonical, deduplicated paths actually replaced by this invocation.
 *
 * This intentionally patches installed files. Atomic replacement breaks pnpm/store hardlinks
 * instead of truncating their shared inode, and leaves symlinks pointing at the patched file.
 * No TypeScript compiler API is loaded.
 */
export async function removeSvelteAmbientDeclarations(
    tsconfigPaths: readonly string[],
    programFiles: readonly string[] = []
): Promise<string[]> {
    const packages = new Map<string, SveltePackage>();
    const candidates = new Set<string>();
    const owners = new Map<string, Promise<SveltePackage | undefined>>();

    async function findOwner(directory: string): Promise<SveltePackage | undefined> {
        let owner = owners.get(directory);
        if (!owner) {
            owner = (async () => {
                let json: Record<string, unknown>;
                try {
                    json = JSON.parse(
                        await fs.readFile(path.join(directory, 'package.json'), 'utf8')
                    );
                } catch (error) {
                    if (!isMissing(error)) {
                        throw failure(`read package metadata in ${directory}`, error);
                    }
                    const parent = path.dirname(directory);
                    return parent === directory ? undefined : findOwner(parent);
                }
                // Stop at the nearest package, not a containing Svelte package.
                return json.name === 'svelte' ? { directory, json } : undefined;
            })();
            owners.set(directory, owner);
        }
        return owner;
    }

    function addPackage(pkg: SveltePackage) {
        if (packages.has(pkg.directory)) return;
        packages.set(pkg.directory, pkg);
        const typePaths = new Set<string>();
        for (const field of [pkg.json.types, pkg.json.typings]) {
            if (typeof field === 'string') typePaths.add(field);
        }
        collectExportTypes(pkg.json.exports, typePaths);
        for (const typePath of typePaths) {
            const filename = path.resolve(pkg.directory, typePath);
            if (isDeclaration(filename) && isWithin(pkg.directory, filename)) {
                candidates.add(filename);
            }
        }
    }

    for (const config of tsconfigPaths) {
        let packageJson: string;
        try {
            packageJson = require.resolve('svelte/package.json', {
                paths: [path.dirname(path.resolve(config))]
            });
        } catch (error) {
            if (errorCode(error) === 'MODULE_NOT_FOUND') continue;
            if (errorCode(error) !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
                throw failure(`resolve Svelte from ${config}`, error);
            }
            // Some package layouts do not export package.json. Resolve their runtime entry,
            // then verify the owner rather than guessing a node_modules path.
            let entry: string;
            try {
                entry = require.resolve('svelte', { paths: [path.dirname(path.resolve(config))] });
            } catch (error) {
                throw failure(`resolve Svelte from ${config}`, error);
            }
            const owner = await findOwner(path.dirname(await fs.realpath(entry)));
            if (owner) addPackage(owner);
            continue;
        }
        const owner = await findOwner(path.dirname(await fs.realpath(packageJson)));
        if (owner) addPackage(owner);
    }

    for (const filename of programFiles) {
        if (!isDeclaration(filename)) continue;
        let real: string;
        try {
            real = await fs.realpath(filename);
        } catch (error) {
            // Program closures may include generated declarations which no longer exist.
            if (isMissing(error)) continue;
            throw failure(`resolve declaration ${filename}`, error);
        }
        const owner = await findOwner(path.dirname(real));
        if (owner) {
            addPackage(owner);
            candidates.add(real);
        }
    }

    const patched: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
        let filename: string;
        try {
            filename = await fs.realpath(candidate);
            if (seen.has(filename)) continue;
            seen.add(filename);
            // Do not follow a declaration symlink out of the owning Svelte package.
            const owner = await findOwner(path.dirname(filename));
            if (!owner || !packages.has(owner.directory)) continue;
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

function isDeclaration(filename: string) {
    return /\.d\.[cm]?ts$/i.test(filename);
}

function isWithin(directory: string, filename: string) {
    const relative = path.relative(directory, filename);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** All explicit type entry points; wildcard exports are discovered via programFiles instead. */
function collectExportTypes(value: unknown, paths: Set<string>, isTypes = false) {
    if (typeof value === 'string') {
        if (isTypes && !value.includes('*')) paths.add(value);
    } else if (Array.isArray(value)) {
        for (const item of value) collectExportTypes(item, paths, isTypes);
    } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            collectExportTypes(item, paths, isTypes || key === 'types' || key.startsWith('types@'));
        }
    }
}

interface Token {
    start: number;
    end: number;
    text: string;
}

function blankAmbientDeclarations(text: string): string {
    let cursor = 0;
    let depth = 0;
    let previousEnd = 0;
    let result = '';
    let token: Token | undefined;
    while ((token = nextToken(text, cursor))) {
        cursor = token.end;
        if (token.text === '{') depth++;
        if (token.text === '}') depth--;
        if (depth !== 0 || token.text !== 'declare') continue;
        const module = nextToken(text, cursor);
        if (module?.text !== 'module') continue;
        const name = nextToken(text, module.end);
        if (name?.text !== "'*.svelte'" && name?.text !== '"*.svelte"') continue;
        const opening = nextToken(text, name.end);
        if (opening?.text !== '{') {
            throw new Error("Expected a block after declare module '*.svelte'");
        }
        const declarationStart = token.start;
        let braces = 1;
        cursor = opening.end;
        while ((token = nextToken(text, cursor))) {
            cursor = token.end;
            if (token.text === '{') braces++;
            if (token.text === '}') braces--;
            if (braces === 0) break;
        }
        if (!token || braces !== 0) {
            throw new Error("Unterminated declare module '*.svelte' block");
        }
        // Include the declaration header, not just the body. Preserve UTF-16 offsets and every
        // kind of line separator, including CRLF, for diagnostics in the remaining declarations.
        result += text.slice(previousEnd, declarationStart);
        result += text.slice(declarationStart, cursor).replace(/[^\r\n\u2028\u2029]/g, ' ');
        previousEnd = cursor;
    }
    return previousEnd ? result + text.slice(previousEnd) : text;
}

/** A small lexer, not a TypeScript parser: ignore comments, strings and template literal braces. */
function nextToken(text: string, start: number): Token | undefined {
    let i = start;
    while (i < text.length) {
        if (/\s/.test(text[i])) {
            i++;
        } else if (text[i] === '/' && text[i + 1] === '/') {
            i += 2;
            while (i < text.length && !/[\r\n\u2028\u2029]/.test(text[i])) i++;
        } else if (text[i] === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end < 0 ? text.length : end + 2;
        } else {
            break;
        }
    }
    if (i >= text.length) return undefined;
    start = i;
    const char = text[i++];
    if (char === '"' || char === "'") {
        while (i < text.length) {
            if (text[i] === '\\') i += 2;
            else if (text[i++] === char) break;
        }
    } else if (char === '`') {
        while (i < text.length) {
            if (text[i] === '\\') {
                i += 2;
            } else if (text[i] === '`') {
                i++;
                break;
            } else if (text[i] === '$' && text[i + 1] === '{') {
                i += 2;
                let braces = 1;
                let token: Token | undefined;
                while (braces && (token = nextToken(text, i))) {
                    i = token.end;
                    if (token.text === '{') braces++;
                    if (token.text === '}') braces--;
                }
                if (braces) i = text.length;
            } else {
                i++;
            }
        }
    } else if (/[\w$\u0080-\uffff]/.test(char)) {
        while (i < text.length && /[\w$\u0080-\uffff]/.test(text[i])) i++;
    }
    return { start, end: i, text: text.slice(start, i) };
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
