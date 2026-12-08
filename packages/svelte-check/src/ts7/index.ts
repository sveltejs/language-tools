import * as fs from 'fs';
import * as path from 'path';
import { SvelteCheckTs7, SvelteCheckTs7Error } from 'svelte-language-server/svelte-check-ts7';
import { SvelteCheckCliOptions } from '../options';
import { createDiagnosticsCache } from '../diagnosticCache';
import {
    exitAfterFlush,
    getExitCode,
    instantiateWriter,
    Result,
    writeDiagnostics
} from '../output';
import { createTypeScript7CliBackend } from './projects';
import { resolveTypeScript7, TypeScript7Package } from './typescript';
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
        assertSvelte5(tsconfig);
        const typescriptPackage = resolveTypeScript7(tsconfig);
        // which path runs, also when it's implied by TypeScript 7.1 as `typescript` or by tsrs (stderr keeps
        // the machine-readable output as it is)
        console.error(
            `svelte-check: experimental TypeScript 7 support, with TypeScript ${typescriptPackage.version} (${typescriptPackage.moduleName})`
        );
        ensureNodeOnPath();
        setContentMapperTypeScript(typescriptPackage);
        // The CLI backend captures its subprocess environment when it is created.
        if (opts.config) {
            process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG = opts.config;
        } else {
            delete process.env.SVELTE_TS_CONTENT_MAPPER_CONFIG;
        }
        const backendOptions = {
            incremental: opts.incremental,
            workspacePath: opts.workspaceUri.fsPath
        };
        const cli = opts.watch
            ? (watchBackend = createTypeScript7WatchBackend(
                  typescriptPackage,
                  tsconfig,
                  backendOptions
              ))
            : createTypeScript7CliBackend(typescriptPackage, tsconfig, backendOptions);

        svelteCheck = new SvelteCheckTs7(opts.workspaceUri.fsPath, {
            tsconfig,
            cli,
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

    if (opts.watch && watchBackend) {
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

/** The TypeScript 7 path targets Svelte 5 for now */
function assertSvelte5(tsconfigPath: string) {
    let version: string | undefined;
    try {
        const packageJsonPath = require.resolve('svelte/package.json', {
            paths: [path.dirname(tsconfigPath)]
        });
        version = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')).version;
    } catch {
        // not resolvable from the project: the content mapper and the Svelte plugin use their own
    }
    if (version && parseInt(version, 10) < 5) {
        throw new SvelteCheckTs7Error(
            `svelte-check's TypeScript 7.1 content-mapper backend supports Svelte 5 only, found Svelte ${version}`
        );
    }
}

/**
 * The content mapper parses the scripts of Svelte files with the TypeScript named by this variable
 * (default: the first TypeScript 7.1+ it resolves from the project, as `typescript` or as the
 * alias). Make that the exact TypeScript 7 that checks them. TypeScript starts the
 * mapper with svelte-check's environment (svelte-check → native compiler → mapper process).
 * A value the user set is kept.
 */
function setContentMapperTypeScript(pkg: TypeScript7Package) {
    process.env[CONTENT_MAPPER_TYPESCRIPT_ENV] ??= path.dirname(pkg.packageJsonPath);
}

const CONTENT_MAPPER_TYPESCRIPT_ENV = 'SVELTE_CONTENT_MAPPER_TYPESCRIPT';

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
