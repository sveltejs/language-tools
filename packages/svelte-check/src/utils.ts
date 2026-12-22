import { readdirSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

/** Match the same workspace-relative paths for the initial scan and watch events. */
export function createIgnored(workspace: string, patterns: string[]) {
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
    return (file: string, directory: boolean) => {
        if (file === workspace) return false;
        if (directory) {
            const name = basename(file);
            if (name === 'node_modules' || name.startsWith('.')) return true;
        } else if (!file.endsWith('.svelte')) return true;
        const path = relative(workspace, file).split(sep).join('/') + (directory ? '/' : '');
        return matches.some((match) => match(path));
    };
}

export function* findFiles(
    directory: string,
    ignored: ReturnType<typeof createIgnored>
): Generator<string> {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const file = join(directory, entry.name);
        if (ignored(file, entry.isDirectory())) continue;
        if (entry.isDirectory()) yield* findFiles(file, ignored);
        else if (entry.isFile()) yield file;
    }
}
