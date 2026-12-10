import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { Diagnostic } from 'vscode-languageserver-protocol';
import type {
    SvelteCheckTs7DiagnosticCache,
    SvelteCheckTs7DiagnosticCacheContext
} from 'svelte-language-server/svelte-check-ts7';
import { getCacheDir, loadManifest, writeManifest } from './incrementalManifest';

const configNames = [
    'svelte.config.js',
    'svelte.config.cjs',
    'svelte.config.mjs',
    'svelte.config.ts',
    'svelte.config.mts',
    'svelte.config.cts',
    'vite.config.js',
    'vite.config.cjs',
    'vite.config.mjs',
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.cts',
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lock'
];

/**
 * The existing incremental manifest, with diagnostic-only entries kept separate from generated
 * files: in particular, a source file must never become an entry's deletable `outPath`.
 */
export function createDiagnosticsCache(
    workspacePath: string,
    backend: 'ts7' | 'legacy' = 'ts7'
): SvelteCheckTs7DiagnosticCache {
    const manifestPath = path.join(
        getCacheDir(workspacePath, { useNodeModules: backend === 'ts7' }),
        'manifest.json'
    );
    const manifest = loadManifest(manifestPath, workspacePath);
    const contexts = (manifest.diagnosticContexts ??= {});
    const dirty = new Set<string>();
    const contextKeys = new Map<string, string>();
    const initialContextKeys = new Map<string, string>();
    const blockedContexts = new Set<string>();
    const sourceSnapshots = new Map<string, string | undefined>();
    const relative = (file: string) => path.relative(workspacePath, file).replace(/\\/g, '/');
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const read = (file: string) => {
        try {
            return fs.readFileSync(file, 'utf8');
        } catch {
            return '<missing>';
        }
    };
    const contextKey = (file: string, context: SvelteCheckTs7DiagnosticCacheContext) => {
        // Legacy SvelteCheck resolves the config closest to the file, TS7 uses the project's config.
        const directory = backend === 'legacy' ? path.dirname(file) : context.configDirectory;
        const identity = JSON.stringify([
            context.project,
            directory,
            context.configPath,
            [...context.diagnosticSources].filter((source) => source !== 'js').sort(),
            Object.entries(context.compilerWarnings ?? {}).sort(([a], [b]) => a.localeCompare(b))
        ]);
        if (blockedContexts.has(identity)) return undefined;
        let key = contextKeys.get(identity);
        if (!key) {
            const inputs = new Set<string>([context.project]);
            if (context.configPath) inputs.add(context.configPath);
            // Invalidate after checker/compiler upgrades, not just application source changes.
            for (const name of ['svelte-language-server/package.json', 'svelte/package.json']) {
                try {
                    inputs.add(require.resolve(name, { paths: [directory, __dirname] }));
                } catch {
                    // A missing optional package is also represented by the lock/package files.
                }
            }
            // Include missing candidate paths, too: adding/removing a config must invalidate.
            for (let dir = directory; ; dir = path.dirname(dir)) {
                for (const name of configNames) inputs.add(path.join(dir, name));
                if (path.dirname(dir) === dir) break;
            }
            // The helper can be bundled into dist/src or run from src. Find its own package
            // instead of importing package.json at runtime from a build-layout-dependent path.
            for (let dir = __dirname; ; dir = path.dirname(dir)) {
                const pkg = path.join(dir, 'package.json');
                try {
                    if (JSON.parse(read(pkg)).name === 'svelte-check') {
                        inputs.add(pkg);
                        break;
                    }
                } catch {
                    // Keep walking toward the package root.
                }
                if (path.dirname(dir) === dir) break;
            }
            // Configs often import local preprocessor/compiler settings. Track those modules too.
            const pending = [...inputs].filter(
                (input) => input === context.configPath || /(?:svelte|vite)\.config\./.test(input)
            );
            const scanned = new Set<string>();
            for (const input of pending) {
                if (scanned.has(input)) continue;
                scanned.add(input);
                const imports = read(input).matchAll(
                    /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g
                );
                for (const match of imports) {
                    const base = path.resolve(path.dirname(input), match[1]);
                    const extensions = ['.js', '.cjs', '.mjs', '.ts', '.mts', '.cts', '.json'];
                    for (const candidate of [
                        base,
                        ...extensions.map((ext) => base + ext),
                        ...extensions.map((ext) => path.join(base, 'index' + ext))
                    ]) {
                        inputs.add(candidate);
                        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
                            pending.push(candidate);
                    }
                }
            }
            key = hash(
                JSON.stringify([
                    'svelte-check-diagnostics-v1',
                    backend,
                    identity,
                    [...inputs].sort().map((input) => [input, hash(read(input))])
                ])
            );
            const initial = initialContextKeys.get(identity);
            if (initial && initial !== key) {
                // The language server retains loaded Svelte configs/documents within a watch
                // session. Don't label results made with an old config using a new config hash.
                // A fresh CLI instance can safely cache the newly loaded configuration again.
                blockedContexts.add(identity);
                return undefined;
            }
            initialContextKeys.set(identity, key);
            contextKeys.set(identity, key);
        }
        return key;
    };
    const fingerprint = (file: string) => {
        try {
            return hash(fs.readFileSync(file, 'utf8'));
        } catch {
            return undefined;
        }
    };
    const clone = (diagnostics: Diagnostic[]): Diagnostic[] =>
        JSON.parse(JSON.stringify(diagnostics));

    // Remove deleted files even when no plugin needs to run this time.
    const prune = () => {
        for (const [key, entries] of Object.entries(contexts)) {
            for (const file of Object.keys(entries)) {
                if (!fs.existsSync(path.resolve(workspacePath, file))) {
                    delete entries[file];
                    dirty.add(key);
                }
            }
        }
    };
    prune();

    return {
        beginRun() {
            contextKeys.clear();
            sourceSnapshots.clear();
            prune();
        },
        get(file, context) {
            const key = contextKey(file, context);
            if (!key) return undefined;
            const value = fingerprint(file);
            sourceSnapshots.set(key + ':' + relative(file), value);
            const entry = contexts[key]?.[relative(file)];
            return entry && entry.fingerprint === value && Array.isArray(entry.diagnostics)
                ? clone(entry.diagnostics)
                : undefined;
        },
        set(file, context, diagnostics) {
            const key = contextKey(file, context);
            if (!key) return;
            // Preprocessing did not complete, so the filtered Svelte/CSS result is incomplete.
            // Retry on the next run instead of turning a dropped error into a cached success.
            if (diagnostics.some((diagnostic) => diagnostic.source?.startsWith('svelte('))) {
                if (contexts[key]?.[relative(file)]) {
                    delete contexts[key][relative(file)];
                    dirty.add(key);
                }
                return;
            }
            const value = fingerprint(file);
            // Diagnostics describe the source observed at lookup, not whatever happens to be
            // on disk after an asynchronous preprocessor completes. Missing lookups are unsafe.
            if (!value || sourceSnapshots.get(key + ':' + relative(file)) !== value) return;
            (contexts[key] ??= {})[relative(file)] = {
                fingerprint: value,
                // Never persist JS/TypeScript diagnostics, even if a caller passes mixed output.
                diagnostics: clone(
                    diagnostics.filter(
                        (diagnostic) =>
                            diagnostic.source === 'svelte' || diagnostic.source === 'css'
                    )
                )
            };
            dirty.add(key);
        },
        flush() {
            if (!dirty.size) return;
            try {
                // Reload before writing: legacy transforms may have updated the same manifest.
                const current = loadManifest(manifestPath, workspacePath);
                current.diagnosticContexts ??= {};
                for (const key of dirty) current.diagnosticContexts[key] = contexts[key];
                fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
                writeManifest(manifestPath, current, workspacePath);
                dirty.clear();
            } catch {
                // An unwritable optional cache must not change the check result.
            }
        }
    };
}
