import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    SvelteCheckTs7,
    type SvelteCheckTs7CliBackend,
    SvelteCheckTs7Error
} from 'svelte-language-server/svelte-check-ts7';
import { SvelteCheckCliOptions } from '../options';
import { createDiagnosticsCache } from '../diagnosticCache';
import { getCacheDir } from '../incrementalManifest';
import {
    exitAfterFlush,
    getExitCode,
    instantiateWriter,
    Result,
    writeDiagnostics
} from '../output';
import { findPackage } from '../typescriptVersions';
import { createTypeScript7CliBackend } from './projects';
import { resolveTypeScript7 } from './typescript';
import { createTypeScript7WatchBackend, TypeScript7WatchBackend, watch } from './watch';

/**
 * svelte-check on TypeScript 7.1+: automatic with a primary TypeScript 7.1 installation, or
 * selected through --tsgo when the native compiler is installed alongside TypeScript 5/6.
 * Diagnostics come from the compiler CLI; the language-server still supports its API backend
 * for programmatic callers. Svelte files use the content mapper configured in the tsconfig.
 */
export async function run(opts: SvelteCheckCliOptions) {
    const writer = instantiateWriter(opts);
    // validated in options.ts
    const tsconfig = opts.tsconfig!;

    let svelteCheck: SvelteCheckTs7;
    let watchBackend: TypeScript7WatchBackend | undefined;
    try {
        // The TypeScript 7 path targets Svelte 5 for now.
        const svelte = findPackage('svelte', path.dirname(tsconfig));
        if (svelte && parseInt(svelte.version, 10) < 5) {
            throw new SvelteCheckTs7Error(
                `svelte-check's TypeScript 7.1 content-mapper backend supports Svelte 5 only, found Svelte ${svelte.version}`
            );
        }
        const typescriptPackage = resolveTypeScript7(tsconfig);
        // which path runs, also when it's implied by TypeScript 7.1 as `typescript` or by tsrs (stderr keeps
        // the machine-readable output as it is)
        console.error(
            `svelte-check: experimental TypeScript 7 support, with TypeScript ${typescriptPackage.version} (${typescriptPackage.moduleName})`
        );
        ensureNodeOnPath();
        // Make the content mapper parse Svelte scripts with the exact TypeScript 7 checking them.
        // A value the user set is kept.
        process.env.SVELTE_CONTENT_MAPPER_TYPESCRIPT ??= path.dirname(
            typescriptPackage.packageJsonPath
        );
        // Older content mappers read --config from the environment when the CLI spawns tsc.
        if (opts.config) {
            process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG = opts.config;
        } else {
            delete process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG;
        }
        // Scope cleanup to this entry config's graph: another --tsconfig can share the workspace.
        const cacheDir = opts.incremental
            ? path.join(
                  getCacheDir(opts.workspaceUri.fsPath),
                  'content-mapper',
                  createHash('sha256').update(tsconfig).digest('hex')
              )
            : undefined;
        if (cacheDir) {
            process.env.SVELTE_TS_CONTENT_MAPPER_CACHE = cacheDir;
        } else {
            delete process.env.SVELTE_TS_CONTENT_MAPPER_CACHE;
        }
        const backendOptions = {
            incremental: opts.incremental,
            workspacePath: opts.workspaceUri.fsPath
        };
        watchBackend = opts.watch
            ? createTypeScript7WatchBackend(typescriptPackage, tsconfig, backendOptions)
            : undefined;
        const cli =
            watchBackend ??
            createTypeScript7CliBackend(typescriptPackage, tsconfig, backendOptions);

        svelteCheck = new SvelteCheckTs7(opts.workspaceUri.fsPath, {
            tsconfig,
            cli: cacheDir ? withMapperCacheCleanup(cli, cacheDir) : cli,
            configPath: opts.config,
            compilerWarnings: opts.compilerWarnings,
            diagnosticSources: opts.diagnosticSources,
            diagnosticCache: opts.incremental
                ? createDiagnosticsCache(opts.workspaceUri.fsPath)
                : undefined
        });
    } catch (error) {
        if (!(error instanceof SvelteCheckTs7Error)) {
            throw error;
        }
        writer.failure(error);
        process.exit(1);
    }

    if (watchBackend) {
        await watch(opts, writer, svelteCheck, watchBackend);
        return;
    }

    let result: Result | null = null;
    try {
        result = writeDiagnostics(opts.workspaceUri, writer, await svelteCheck.getDiagnostics());
    } catch (error) {
        if (!(error instanceof SvelteCheckTs7Error)) {
            throw error;
        }
        writer.failure(error);
    } finally {
        await svelteCheck.dispose();
    }
    if (!result) {
        process.exit(1);
    }
    exitAfterFlush(getExitCode(result, opts));
}

/** Only the checker sees the complete program, including deletions with no new transforms. */
function withMapperCacheCleanup(
    cli: SvelteCheckTs7CliBackend,
    dir: string
): SvelteCheckTs7CliBackend {
    return {
        async getDiagnostics() {
            const projects = await cli.getDiagnostics();
            try {
                const stale = new Set(
                    fs.readdirSync(dir).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
                );
                for (const { tsconfig, files } of projects) {
                    for (const file of files) {
                        if (!/\.svelte$/i.test(file)) continue;
                        // Same key as @sveltejs/ts-content-mapper's cacheEntry.
                        const key = createHash('sha256')
                            .update(
                                JSON.stringify([path.normalize(tsconfig), path.normalize(file)])
                            )
                            .digest('hex');
                        stale.delete(`${key}.json`);
                    }
                }
                for (const name of stale) fs.rmSync(path.join(dir, name), { force: true });
            } catch {
                // The optional cache may be absent or read-only.
            }
            return projects;
        },
        dispose: cli.dispose?.bind(cli)
    };
}

/**
 * TypeScript starts the content mapper with the command in its package.json, `node …`. Make that
 * the Node.js that runs svelte-check, which also works when `node` isn't on PATH (version
 * managers like nvm, GUI apps).
 */
function ensureNodeOnPath() {
    if (!path.basename(process.execPath).toLowerCase().startsWith('node')) {
        return;
    }
    const nodeDirectory = path.dirname(process.execPath);
    const currentPath = process.env.PATH ?? '';
    if (currentPath.split(path.delimiter)[0] !== nodeDirectory) {
        process.env.PATH = nodeDirectory + path.delimiter + currentPath;
    }
}
