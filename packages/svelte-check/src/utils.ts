import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { Minimatch } from 'minimatch';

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

/** Share input selection and directory pruning between the scanner and chokidar. */
export function selectFiles(cwd: string, inputs: string[], patterns: string[]) {
    const files = new Set<string>();
    const directories = new Map<string, Minimatch[]>();
    const project = repositoryRoot(cwd);
    const matches = patterns.map((pattern) => {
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
        const glob = new Minimatch(localPath(base, path), {
            magicalBraces: true,
            nonegate: true,
            nocomment: true
        });
        if (!glob.hasMagic()) throw new Error(`Path not found: ${input}`);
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

    function selected(file: string, directory: boolean) {
        if (!directory && !file.endsWith('.svelte')) return false;
        if (files.has(file)) return true;
        for (const [root, globs] of directories) {
            const relative = localPath(root, file);
            if (
                !relative ||
                (inside(relative) &&
                    (!globs.length || globs.some((glob) => glob.match(relative, directory))))
            )
                return true;
        }
        return false;
    }

    function ignored(file: string, directory: boolean) {
        if (!selected(file, directory)) return true;
        if (
            directory &&
            file !== cwd &&
            (basename(file) === 'node_modules' || basename(file).startsWith('.'))
        )
            return true;
        const path = localPath(cwd, file) + (directory ? '/' : '');
        return matches.some((match) => match(path)) || excluded(file, directory);
    }

    const visited = new Set<string>();
    function* scan(path: string): Generator<string> {
        if (visited.has(path)) return;
        visited.add(path);
        for (const entry of readdirSync(path, { withFileTypes: true })) {
            const file = join(path, entry.name);
            if (ignored(file, entry.isDirectory())) continue;
            if (entry.isDirectory()) yield* scan(file);
            else if (entry.isFile()) yield file;
        }
    }
    function* findFiles() {
        for (const root of roots) {
            if (ignored(root, directories.has(root))) continue;
            if (files.has(root)) yield root;
            else yield* scan(root);
        }
    }
    // Watch parents so removing and recreating an input doesn't stop the watcher.
    const watchRoots = new Set(roots.map((root) => (root === cwd ? root : dirname(root))));
    return { watchRoots, ignored, findFiles };
}
