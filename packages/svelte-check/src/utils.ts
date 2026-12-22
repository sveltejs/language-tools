import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import {
    basename,
    dirname,
    isAbsolute,
    join,
    matchesGlob,
    relative,
    resolve,
    sep
} from 'node:path';
import ignore, { type Ignore } from 'ignore';

function localPath(root: string, file: string) {
    return relative(root, file).split(sep).join('/');
}

function inside(path: string) {
    return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

/** Start at the repository root in a monorepo, but don't inherit unrelated parent ignores. */
function repositoryRoot(cwd: string) {
    for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) return dir;
    }
    return cwd;
}

// Anchor nested rules to the repository root so negations and their parent
// exclusions are evaluated together. Slashless patterns match at any depth.
function scopedRule(base: string, line: string) {
    if (!line.trim() || line.startsWith('#')) return '';
    const negate = line.startsWith('!');
    const pattern = negate ? line.slice(1) : line;
    const prefix = pattern.replace(/\/$/, '').includes('/') ? '' : '**/';
    return `${negate ? '!' : ''}/${base}/${prefix}${pattern.replace(/^\//, '')}`;
}

function gitIgnored(roots: Set<string>) {
    type Rules = { root: string; matcher: Ignore };
    const cache = new Map<string, Rules>();
    const options = { ignoreCase: process.platform === 'win32' || process.platform === 'darwin' };

    function rulesFor(dir: string): Rules {
        const cached = cache.get(dir);
        if (cached) return cached;
        let rules =
            roots.has(dir) || dir === dirname(dir)
                ? { root: dir, matcher: ignore(options) }
                : rulesFor(dirname(dir));
        const path = join(dir, '.gitignore');
        if (existsSync(path)) {
            const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
            const base = localPath(rules.root, dir).replace(/[\\*?\[\]]/g, '\\$&');
            const patterns = base
                ? text.split(/\r?\n/).map((line) => scopedRule(base, line))
                : text;
            rules = { root: rules.root, matcher: ignore(options).add(rules.matcher).add(patterns) };
        }
        cache.set(dir, rules);
        return rules;
    }

    return (file: string, directory: boolean) => {
        if (roots.has(file)) return false;
        const { root, matcher } = rulesFor(dirname(file));
        return matcher.ignores(localPath(root, file) + (directory ? '/' : ''));
    };
}

// matchesGlob only matches complete paths. For directories, match the prefix
// up to this depth. A globstar can absorb any number of remaining directories.
function matches(path: string, glob: string, directory: boolean) {
    if (!directory) return matchesGlob(path, glob);
    // Brace expansion can introduce a globstar or change the number of segments.
    if (glob.includes('{') && (glob.includes('**') || /\{[^}]*\//.test(glob))) return true;
    const depth = path.split('/').length;
    const parts = glob.split('/');
    const prefix = parts.slice(0, depth);
    return prefix.includes('**') || (depth < parts.length && matchesGlob(path, prefix.join('/')));
}

/** Resolve literal paths once so watch mode can rediscover them after deletion. */
export function selectFiles(cwd: string, inputs: string[], patterns: string[]) {
    const files = new Set<string>();
    const directories = new Map<string, string[]>();
    const project = repositoryRoot(cwd);
    const excludes = patterns.map((pattern) => {
        const anywhere = pattern.startsWith('**');
        const part = pattern.replace(/^\*\*|\*\*$/g, '');
        if (part.includes('*')) {
            throw new Error(
                'Invalid svelte-check --ignore pattern: Only ** at the start or end is supported'
            );
        }
        return (path: string) => (anywhere ? path.includes(part) : path.startsWith(part));
    });

    for (const input of inputs) {
        const path = resolve(cwd, input);
        // Prefer literal SvelteKit paths like src/routes/[id]/+page.svelte over globs.
        const stat = statSync(path, { throwIfNoEntry: false });
        if (stat) {
            const real = realpathSync.native(path);
            if (stat.isDirectory()) directories.set(real, []);
            else if (stat.isFile() && real.endsWith('.svelte')) files.add(real);
            else throw new Error(`Expected a .svelte file or directory: ${input}`);
            continue;
        }
        let base = dirname(path);
        while (!existsSync(base) && dirname(base) !== base) base = dirname(base);
        const glob = localPath(base, path);
        if (!/[*?]|\[.+?\]|\{.+?\}|[+@!]\(/.test(glob)) throw new Error(`Path not found: ${input}`);
        const root = realpathSync.native(base);
        const globs = directories.get(root);
        if (!globs) directories.set(root, [glob]);
        else if (globs.length) globs.push(glob);
    }

    const roots = [...directories.keys(), ...files];
    const boundaries = new Set([project]);
    for (const root of roots) {
        if (!inside(localPath(project, root))) {
            boundaries.add(repositoryRoot(files.has(root) ? dirname(root) : root));
        }
    }
    const excluded = gitIgnored(boundaries);

    function ignored(file: string, directory: boolean) {
        if (
            directory &&
            file !== cwd &&
            (basename(file) === 'node_modules' || basename(file).startsWith('.'))
        )
            return true;
        const path = localPath(cwd, file) + (directory ? '/' : '');
        return excludes.some((match) => match(path)) || excluded(file, directory);
    }

    // A literal file can disappear along with its containing directory. Watch
    // the path back to the working directory so we see it being recreated.
    const parents = new Set<string>();
    for (const root of roots) {
        if (root === cwd || ignored(root, directories.has(root))) continue;
        let dir = dirname(root);
        parents.add(dir);
        while (dir !== cwd && inside(localPath(cwd, dir))) {
            dir = dirname(dir);
            parents.add(dir);
        }
    }

    function selected(file: string, directory: boolean) {
        if (!directory && !file.endsWith('.svelte')) return false;
        if (files.has(file)) return !ignored(file, directory);
        for (const [root, globs] of directories) {
            const path = localPath(root, file);
            if (!inside(path)) continue;
            if (!path || !globs.length || globs.some((glob) => matches(path, glob, directory))) {
                return !ignored(file, directory);
            }
        }
        return false;
    }

    function findFiles(watchDirectory?: (path: string) => void) {
        const found = new Set<string>();
        const visited = new Set<string>();
        function scan(dir: string) {
            if (visited.has(dir)) return;
            visited.add(dir);
            watchDirectory?.(dir);
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const file = join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (selected(file, true)) scan(file);
                } else if (entry.isFile() && selected(file, false)) {
                    found.add(file);
                }
            }
        }

        if (watchDirectory) parents.forEach(watchDirectory);
        for (const root of roots) {
            if (ignored(root, directories.has(root))) continue;
            const stat = lstatSync(root, { throwIfNoEntry: false });
            if (files.has(root)) {
                if (stat?.isFile()) found.add(root);
            } else if (stat?.isDirectory()) {
                scan(root);
            }
        }
        return found;
    }
    return {
        findFiles,
        selected: (file: string, directory: boolean) =>
            (directory && parents.has(file)) || selected(file, directory)
    };
}
