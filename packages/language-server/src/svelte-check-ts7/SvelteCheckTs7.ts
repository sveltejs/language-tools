import { readFileSync } from 'fs';
import { fdir } from 'fdir';
import { dirname, isAbsolute, resolve, sep } from 'path';
import { Diagnostic } from 'vscode-languageserver';
import { WorkspaceFolder } from 'vscode-languageserver-protocol';
import { Document, DocumentManager } from '../lib/documents';
import { configLoader, SvelteConfig } from '../lib/documents/configLoader';
import { FileSystemProvider } from '../lib/FileSystemProvider';
import { Logger } from '../logger';
import { LSConfigManager } from '../ls-config';
import { CSSPlugin } from '../plugins/css/CSSPlugin';
import { createLanguageServices } from '../plugins/css/service';
import { PluginHost } from '../plugins/PluginHost';
import { SveltePlugin } from '../plugins/svelte/SveltePlugin';
import type { tsApiAsync } from '../plugins/typescript-go/types';
import type { SvelteCheckDiagnosticSource } from '../svelte-check';
import { normalizePath, pathToUrl } from '../utils';
import { ApiDiagnostic, getSvelteFileSource, toFileDiagnostic } from './convert';
import { addCliProjectReferenceHint, postProcessCliSvelteDiagnostics } from './cli';
import type { SvelteCheckTs7CliBackend, SvelteCheckTs7CliDiagnostic } from './cli';
import { isSvelteFile, shouldCheckFile } from './files';
import {
    hasContentMappers,
    isContentMapperFailure,
    missingContentMapperError,
    throwIfContentMapperFailed
} from './infrastructure';
import { postProcessSvelteDiagnostics, withUnresolvedSvelteImports } from './postprocess';
import type { SvelteCheckTs7ApiAccess } from './resolvedImports';
import { SpeculativeDiagnosticsBudget } from './speculation';
import {
    FileNotifications,
    ProjectFileDiagnostics,
    ProgramFile,
    Ts7Project,
    TypeScript7Modules
} from './project';

export interface SvelteCheckTs7DiagnosticCacheContext {
    /** Initial project, isolated even when several projects use the same workspace cache. */
    project: string;
    /** Directory whose Svelte config is used for this group. */
    configDirectory: string;
    configPath?: string;
    diagnosticSources: readonly SvelteCheckDiagnosticSource[];
    compilerWarnings?: Record<string, 'ignore' | 'error'>;
}

/** Optional persistent Svelte/CSS cache. TypeScript diagnostics never pass through it. */
export interface SvelteCheckTs7DiagnosticCache {
    /** Start a new check/watch pass; invalidate memoized filesystem fingerprints. */
    beginRun?(): void;
    get(filePath: string, context: SvelteCheckTs7DiagnosticCacheContext): Diagnostic[] | undefined;
    set(
        filePath: string,
        context: SvelteCheckTs7DiagnosticCacheContext,
        diagnostics: Diagnostic[]
    ): void;
    flush(): void;
}

export interface SvelteCheckTs7Options {
    /** Absolute path of the tsconfig/jsconfig. It must map `.svelte` files with the content mapper */
    tsconfig: string;
    /** The API modules of the project's TypeScript 7 (7.1 or newer), required without `cli` */
    typescript?: TypeScript7Modules;
    /** Compiler CLI transport. When provided, no TypeScript API session is opened. */
    cli?: SvelteCheckTs7CliBackend;
    /** Absolute path of a svelte.config or vite.config file: the Svelte config of all projects */
    configPath?: string;
    compilerWarnings?: Record<string, 'ignore' | 'error'>;
    diagnosticSources?: SvelteCheckDiagnosticSource[];
    /** Supplied by incremental CLI callers; omitted checks retain their in-memory-only behavior. */
    diagnosticCache?: SvelteCheckTs7DiagnosticCache;
}

export interface SvelteCheckFileDiagnostics {
    filePath: string;
    text: string;
    diagnostics: Diagnostic[];
}

export type FileChange = 'created' | 'changed' | 'deleted';

/** State of one `getDiagnostics` call */
interface CheckRun {
    speculativeBudget: SpeculativeDiagnosticsBudget;
    /**
     * Once the program is known: the Svelte files that are worth checking (normalized paths), each
     * with the Svelte configs of the projects that contain it
     */
    svelteFilesToCheck?: Map<string, Set<SvelteConfigGroup>>;
}

/** Documents and Svelte compiler and CSS diagnostics with one Svelte config */
interface SvelteConfigGroup {
    cacheContext?: SvelteCheckTs7DiagnosticCacheContext;
    docManager: DocumentManager;
    pluginHost: PluginHost;
    /** Svelte compiler and CSS diagnostics per (normalized) file path */
    diagnostics: Map<string, Promise<Diagnostic[]>>;
}

/**
 * Set for the API session, which passes it on to the content mapper: the Svelte config file it
 * uses for all projects (`--config`). Also in the content mapper's `svelte-config.ts`.
 */
const CONTENT_MAPPER_CONFIG_ENV = 'SVELTE_TS_CONTENT_MAPPER_CONFIG';

/**
 * svelte-check on TypeScript 7: TypeScript diagnostics come from an injected CLI backend or API, with
 * `.svelte` files transformed by the content mapper (`@sveltejs/ts-content-mapper`) configured in
 * the tsconfig. Svelte compiler and CSS diagnostics come from the Svelte and CSS plugins, like in
 * `SvelteCheck`.
 *
 * The Svelte config belongs to a TypeScript project, like its compiler options: the one inside or
 * above the directory of its tsconfig (or `--config`), which the content mapper uses for the
 * project, too. A Svelte file in several projects with different Svelte configs is checked with
 * each of them, identical diagnostics are reported once.
 *
 * Reports the same files as `SvelteCheck` with a tsconfig (the program's files, see `files.ts`),
 * in the same shape. Nothing in here loads TypeScript, neither 6 nor the `typescript` package of 7:
 * the caller supplies a CLI backend or API modules. svelte2tsx is only loaded on demand, through
 * its TypeScript-free `svelte2tsx/tsgo` entry point, see `postprocess.ts`.
 *
 * With API modules, one session (`tsc --api`, with the content mapper process and its transforms)
 * is kept for all `getDiagnostics` calls, until `dispose`. In watch mode, `fileChanged` invalidates
 * the Svelte/CSS documents and diagnostics for both backends. The API also receives those changes
 * to derive its next snapshot; the CLI backend rediscovers the program on each check.
 */
export class SvelteCheckTs7 {
    private readonly configManager = new LSConfigManager();
    private readonly sources: ReadonlySet<SvelteCheckDiagnosticSource>;
    private readonly tsconfigDirectory: string;
    private readonly workspaceFolders: WorkspaceFolder[];
    private readonly cssServices: ReturnType<typeof createLanguageServices> | undefined;
    /** Per Svelte config (the same object for all projects with the same config file) */
    private readonly configGroups = new Map<SvelteConfig, SvelteConfigGroup>();
    /** Per directory whose Svelte config was looked up (normalized path) */
    private readonly configGroupsByDirectory = new Map<string, Promise<SvelteConfigGroup>>();
    private api: tsApiAsync.API | undefined;
    private project: Ts7Project | undefined;
    /** Changes since the current snapshot */
    private pendingChanges = createFileChanges();
    /** The program's files as of the last check */
    private programFiles: readonly string[] = [];
    /** The CLI projects as of the last check, including referenced configs without files */
    private cliTsconfigPaths: readonly string[] | undefined;

    constructor(
        workspacePath: string,
        private readonly options: SvelteCheckTs7Options
    ) {
        Logger.setLogErrorsOnly(true);
        if (!isAbsolute(options.tsconfig)) {
            throw new Error('tsconfigPath needs to be absolute, got ' + options.tsconfig);
        }
        if (options.configPath && !isAbsolute(options.configPath)) {
            throw new Error('configPath needs to be absolute, got ' + options.configPath);
        }
        if (!options.cli && !options.typescript) {
            throw new Error('Either typescript API modules or a cli backend must be provided');
        }
        this.sources = new Set(options.diagnosticSources ?? ['js', 'svelte', 'css']);
        this.tsconfigDirectory = dirname(options.tsconfig);

        // Without a Svelte config, don't preprocess with TypeScript: TypeScript 7 has no JS API (and
        // the `typescript` package may be TypeScript 7), and Svelte 5 parses TypeScript itself.
        // This applies to the whole process (the shared config loader).
        configLoader.setFallbackWithoutTypeScript(true);
        configLoader.setExplicitConfigScope(
            options.configPath
                ? { configPath: options.configPath, rootDirectory: this.tsconfigDirectory }
                : undefined
        );
        this.configManager.update({ svelte: { compilerWarnings: options.compilerWarnings } });
        this.workspaceFolders = [{ name: '', uri: pathToUrl(workspacePath) }];
        this.cssServices = this.sources.has('css')
            ? createLanguageServices({ fileSystemProvider: new FileSystemProvider() })
            : undefined;
    }

    /**
     * Diagnostics of all files of the tsconfig's program.
     * Throws a `SvelteCheckTs7Error` if the results can't be trusted (configuration, content mapper).
     */
    async getDiagnostics(): Promise<SvelteCheckFileDiagnostics[]> {
        this.options.diagnosticCache?.beginRun?.();
        const run: CheckRun = { speculativeBudget: new SpeculativeDiagnosticsBudget() };
        // Building the first program takes a while (the content mapper transforms every Svelte
        // file). Meanwhile, give Svelte diagnostics a bounded head start below the root tsconfig.
        // Once the program is known, all its Svelte files are checked with their actual configs.
        // Later programs reuse the Svelte diagnostics of unchanged files.
        const early =
            this.project || this.cliTsconfigPaths
                ? Promise.resolve()
                : Promise.all([
                      findSvelteFiles(this.tsconfigDirectory),
                      this.getConfigGroup(this.options.tsconfig)
                  ])
                      .then(([files, group]) =>
                          this.runSvelteDiagnostics(
                              files.map((file) => ({ file, group })),
                              run
                          )
                      )
                      .catch(() => {});
        try {
            return this.options.cli
                ? await this.checkCli(this.options.cli, run)
                : await this.check(await this.getProject(), run);
        } finally {
            run.svelteFilesToCheck = new Map();
            await early;
            this.options.diagnosticCache?.flush();
        }
    }

    /**
     * Watch mode: a file was created, changed or deleted on disk. TS7 gets to know on the next
     * `getDiagnostics`. It also reevaluates the tsconfig's `include` for created files, and
     * reloads the project if the tsconfig (or a config it extends) changed.
     */
    fileChanged(filePath: string, change: FileChange): void {
        // TS7 also handles `created` for files it knows (replaced) and `changed` for ones it doesn't
        if (!this.options.cli) {
            const changes = this.pendingChanges;
            if (change === 'deleted') {
                changes.created.delete(filePath);
                changes.changed.delete(filePath);
            } else {
                changes.deleted.delete(filePath);
            }
            changes[change].add(filePath);
        }

        const key = normalizePath(filePath);
        const uri = pathToUrl(filePath);
        for (const group of this.configGroups.values()) {
            group.diagnostics.delete(key);
            if (group.docManager.get(uri)) {
                // read again when it's needed
                group.docManager.closeDocument(uri);
            }
        }
    }

    /**
     * Watch mode: the directories to watch for changes. The directories of the tsconfig and the
     * ones it references, and the directories of the programs' files outside `node_modules`
     * (like the TypeScript 6 path).
     */
    getWatchDirectories(): string[] {
        const directories = [
            this.tsconfigDirectory,
            ...(this.options.cli?.getWatchDirectories?.() ?? []),
            ...(this.cliTsconfigPaths ?? this.project?.tsconfigPaths ?? []).map((tsconfig) =>
                dirname(tsconfig)
            ),
            ...this.programFiles
                .filter(
                    (fileName) =>
                        shouldCheckFile(fileName) && !/[\\/]node_modules[\\/]/.test(fileName)
                )
                .map((fileName) => dirname(fileName))
        ];
        return outermostDirectories(directories);
    }

    /** Ends the compiler backend, including its content mapper processes */
    async dispose(): Promise<void> {
        const { api, project } = this;
        this.api = undefined;
        this.project = undefined;
        await project?.dispose();
        await api?.close().catch(() => {});
        await this.options.cli?.dispose?.();
    }

    /** The project with the pending file changes applied */
    private async getProject(): Promise<Ts7Project> {
        const typescript = this.options.typescript!;
        try {
            if (!this.project) {
                // The first snapshot reads everything. Changes from now on are for the next one.
                this.pendingChanges = createFileChanges();
                if (!this.api) {
                    // The API process and the content mapper it starts inherit the environment.
                    // The API spawns its process asynchronously: this assumes one instance per
                    // process (svelte-check), not several started at once with different configs.
                    if (this.options.configPath) {
                        process.env[CONTENT_MAPPER_CONFIG_ENV] = this.options.configPath;
                    } else {
                        delete process.env[CONTENT_MAPPER_CONFIG_ENV];
                    }
                    this.api = new typescript.api.API({
                        cwd: this.tsconfigDirectory,
                        runExternalCode: true
                    });
                }
                this.project = await Ts7Project.open(this.api, typescript, this.options.tsconfig);
            } else {
                const changes = this.takePendingChanges();
                if (changes) {
                    await this.project.update(changes);
                }
            }
            return this.project;
        } catch (error) {
            // e.g. the API process is gone: start from scratch next time
            await this.dispose();
            throw error;
        }
    }

    private takePendingChanges(): FileNotifications | undefined {
        const { created, changed, deleted } = this.pendingChanges;
        if (!created.size && !changed.size && !deleted.size) {
            return undefined;
        }
        this.pendingChanges = createFileChanges();
        return { created: [...created], changed: [...changed], deleted: [...deleted] };
    }

    /** Terminal diagnostics are already mapped to authored files by the content mapper. */
    private async checkCli(
        cli: SvelteCheckTs7CliBackend,
        run: CheckRun
    ): Promise<SvelteCheckFileDiagnostics[]> {
        // Like the API subprocess, the CLI and its content mapper inherit this environment.
        if (this.options.configPath) {
            process.env[CONTENT_MAPPER_CONFIG_ENV] = this.options.configPath;
        } else {
            delete process.env[CONTENT_MAPPER_CONFIG_ENV];
        }
        const projects = await cli.getDiagnostics();
        this.cliTsconfigPaths = projects.map((project) => project.tsconfig);
        const files = new Map<string, ProgramFile>();
        for (const project of projects) {
            for (const fileName of project.files) {
                const key = normalizePath(fileName);
                let file = files.get(key);
                if (!file) {
                    file = { fileName, tsconfigs: [] };
                    files.set(key, file);
                }
                if (!file.tsconfigs.includes(project.tsconfig)) {
                    file.tsconfigs.push(project.tsconfig);
                }
            }
        }
        this.programFiles = [...files.values()].map((file) => file.fileName);
        // Infrastructure problems must surface even when JS diagnostics have been disabled.
        const problems = projects.flatMap((project) =>
            project.diagnostics.map(toCliInfrastructureDiagnostic)
        );
        throwIfContentMapperFailed(problems, this.tsconfigDirectory);
        if (
            !this.programFiles.some(isSvelteFile) &&
            !hasContentMappers(projects.map((project) => project.rawConfig))
        ) {
            throw missingContentMapperError(
                this.cliTsconfigPaths.length ? this.cliTsconfigPaths : [this.options.tsconfig],
                problems,
                this.tsconfigDirectory
            );
        }

        const svelteFiles = [...files.values()].filter(
            (file) => isSvelteFile(file.fileName) && shouldCheckFile(file.fileName)
        );
        const groupsByTsconfig = await this.checkSvelteFiles(svelteFiles, run);
        const diagnosticsByFile = new Map<string, Map<string, SvelteCheckTs7CliDiagnostic[]>>();
        const projectDiagnostics = new Map<string, Diagnostic[]>();
        const configPaths = new Set(this.cliTsconfigPaths.map(normalizePath));
        for (const project of projects) {
            for (const rawEntry of project.diagnostics) {
                const hintedDiagnostic = addCliProjectReferenceHint(rawEntry.diagnostic);
                const entry =
                    hintedDiagnostic === rawEntry.diagnostic
                        ? rawEntry
                        : { ...rawEntry, diagnostic: hintedDiagnostic };
                const filePath = entry.filePath ?? project.tsconfig;
                const key = normalizePath(filePath);
                if (entry.filePath && files.has(key)) {
                    // A config imported as a JSON module is still a config diagnostic.
                    if (
                        (!this.sources.has('js') && !configPaths.has(key)) ||
                        !shouldCheckFile(filePath)
                    ) {
                        continue;
                    }
                    let byProject = diagnosticsByFile.get(key);
                    if (!byProject) {
                        diagnosticsByFile.set(key, (byProject = new Map()));
                    }
                    const diagnostics = byProject.get(project.tsconfig) ?? [];
                    diagnostics.push(entry);
                    byProject.set(project.tsconfig, diagnostics);
                } else if (shouldCheckFile(filePath)) {
                    // Global errors belong to the project that emitted them, not the root config.
                    const diagnostic = entry.filePath
                        ? entry.diagnostic
                        : {
                              ...entry.diagnostic,
                              data: { ...entry.diagnostic.data, positionUnknown: true }
                          };
                    const diagnostics = projectDiagnostics.get(filePath) ?? [];
                    diagnostics.push(diagnostic);
                    projectDiagnostics.set(filePath, diagnostics);
                }
            }
        }

        const result = await Promise.all(
            [...files].map(async ([key, { fileName, tsconfigs }]) => {
                if (!shouldCheckFile(fileName)) {
                    return { filePath: fileName, text: '', diagnostics: [] };
                }
                const byProject = diagnosticsByFile.get(key);
                if (!isSvelteFile(fileName)) {
                    const diagnostics = dedupeLspDiagnostics(
                        [...(byProject?.values() ?? [])].flat().map((entry) => entry.diagnostic)
                    );
                    return {
                        filePath: fileName,
                        text: diagnostics.length ? readFileSync(fileName, 'utf-8') : '',
                        diagnostics
                    };
                }
                const groups = [
                    ...new Set(tsconfigs.map((tsconfig) => groupsByTsconfig.get(tsconfig)!))
                ];
                const svelteDiagnostics = await Promise.all(
                    groups.map(async (group) => (await group.diagnostics.get(key)) ?? [])
                );
                const diagnostics = (
                    await Promise.all(
                        tsconfigs.map((tsconfig) =>
                            postProcessCliSvelteDiagnostics(
                                this.getDocument(groupsByTsconfig.get(tsconfig)!, fileName),
                                byProject?.get(tsconfig) ?? [],
                                { keepMapperDiagnostics: !this.sources.has('svelte') }
                            )
                        )
                    )
                ).flat();
                return {
                    filePath: fileName,
                    text: this.getDocument(groups[0], fileName).getText(),
                    diagnostics: dedupeLspDiagnostics([...svelteDiagnostics.flat(), ...diagnostics])
                };
            })
        );
        for (const [filePath, diagnostics] of projectDiagnostics) {
            result.push({
                filePath,
                text: diagnostics.some((diagnostic) => !diagnostic.data?.positionUnknown)
                    ? readFileSync(filePath, 'utf-8')
                    : '',
                diagnostics: dedupeLspDiagnostics(diagnostics)
            });
        }
        return result;
    }

    private async check(project: Ts7Project, run: CheckRun): Promise<SvelteCheckFileDiagnostics[]> {
        const programFiles = await project.getProgramFiles();
        this.programFiles = programFiles.map((file) => file.fileName);
        // TypeScript only adds Svelte files to a program when a content mapper maps `.svelte`, and
        // otherwise silently doesn't check them
        if (
            !programFiles.some((file) => isSvelteFile(file.fileName)) &&
            !hasContentMappers(project.rawConfigs)
        ) {
            const problems = await project.getProjectProblems().catch(() => []);
            // e.g. the content mapper isn't installed
            throwIfContentMapperFailed(problems, this.tsconfigDirectory);
            throw missingContentMapperError(
                project.tsconfigPaths,
                problems,
                this.tsconfigDirectory
            );
        }

        const filesToCheck = programFiles.filter((file) => shouldCheckFile(file.fileName));
        const svelteFiles = filesToCheck.filter((file) => isSvelteFile(file.fileName));

        const typeScriptDiagnostics = project.getDiagnostics(filesToCheck, this.sources.has('js'));
        // awaited below, after the Svelte files
        typeScriptDiagnostics.catch(() => {});

        const groupsByTsconfig = await this.checkSvelteFiles(svelteFiles, run);
        const {
            config,
            program,
            files: diagnosticsByFile,
            semanticallyChecked
        } = await typeScriptDiagnostics;

        const fileDiagnostics = [...diagnosticsByFile.values()]
            .flat()
            .flatMap((entry) => entry.diagnostics);
        if ([...config, ...program, ...fileDiagnostics].some(isContentMapperFailure)) {
            // TS7 reports failed transforms per file, as syntax errors. The failure message names them.
            const failedTransforms = this.sources.has('js')
                ? fileDiagnostics
                : await project.getSyntacticDiagnostics(svelteFiles).catch(() => []);
            throwIfContentMapperFailed(
                [...config, ...program, ...failedTransforms],
                this.tsconfigDirectory
            );
        }

        const checked = new Set(filesToCheck.map((file) => file.fileName));
        // Concurrently: post-processing and the unresolved-import lookup wait for the TS7 API
        const result: SvelteCheckFileDiagnostics[] = await Promise.all(
            programFiles.map(async ({ fileName, tsconfigs }) => {
                if (!checked.has(fileName)) {
                    return { filePath: fileName, text: '', diagnostics: [] };
                }
                const byProgram = withSemanticallyCheckedPrograms(
                    diagnosticsByFile.get(fileName) ?? [],
                    tsconfigs,
                    semanticallyChecked
                );
                return isSvelteFile(fileName)
                    ? this.getSvelteFileDiagnostics(
                          fileName,
                          tsconfigs,
                          byProgram,
                          groupsByTsconfig
                      )
                    : getScriptFileDiagnostics(fileName, byProgram);
            })
        );

        // Like tsc, program-wide and global problems keep their category (TS6 svelte-check
        // reports the errors among them as warnings)
        result.push(...this.reportProjectDiagnostics([...config, ...program]));
        return result;
    }

    /** Shared Svelte/CSS scheduling and cache invalidation for both compiler transports. */
    private async checkSvelteFiles(
        svelteFiles: readonly ProgramFile[],
        run: CheckRun
    ): Promise<Map<string, SvelteConfigGroup>> {
        // Each Svelte file with the Svelte configs of its projects
        const groupsByTsconfig = new Map(
            await Promise.all(
                [...new Set(svelteFiles.flatMap((file) => file.tsconfigs))].map(
                    async (tsconfig) => [tsconfig, await this.getConfigGroup(tsconfig)] as const
                )
            )
        );
        const svelteFilesToCheck = new Map(
            svelteFiles.map((file) => [
                normalizePath(file.fileName),
                new Set(file.tsconfigs.map((tsconfig) => groupsByTsconfig.get(tsconfig)!))
            ])
        );
        run.svelteFilesToCheck = svelteFilesToCheck;
        for (const group of this.configGroups.values()) {
            for (const file of group.diagnostics.keys()) {
                if (!svelteFilesToCheck.get(file)?.has(group)) {
                    // e.g. checked early with the root tsconfig's Svelte config, but in a project
                    // with another one, or not in a program at all
                    group.diagnostics.delete(file);
                    const uri = pathToUrl(file);
                    if (group.docManager.get(uri)) {
                        group.docManager.closeDocument(uri);
                    }
                }
            }
        }
        // the Svelte files that weren't checked yet, while TypeScript checks
        await this.runSvelteDiagnostics(
            svelteFiles.flatMap((file) =>
                [...svelteFilesToCheck.get(normalizePath(file.fileName))!].map((group) => ({
                    file: file.fileName,
                    group
                }))
            ),
            run
        );
        return groupsByTsconfig;
    }

    /**
     * The Svelte compiler and CSS diagnostics with the Svelte config of each project that contains
     * the file, and the TypeScript diagnostics, post-processed in each project. Identical
     * diagnostics once.
     */
    private async getSvelteFileDiagnostics(
        filePath: string,
        tsconfigs: readonly string[],
        typeScriptDiagnostics: FileDiagnosticsByProgram[],
        groupsByTsconfig: ReadonlyMap<string, SvelteConfigGroup>
    ): Promise<SvelteCheckFileDiagnostics> {
        const groups = [...new Set(tsconfigs.map((tsconfig) => groupsByTsconfig.get(tsconfig)!))];
        const key = normalizePath(filePath);
        const svelteDiagnostics = await Promise.all(
            groups.map(async (group) => (await group.diagnostics.get(key)) ?? [])
        );
        const diagnostics: Diagnostic[] = [];
        for (const {
            program,
            tsconfig,
            diagnostics: projectDiagnostics,
            semanticallyChecked
        } of typeScriptDiagnostics) {
            if (projectDiagnostics.length || semanticallyChecked) {
                const document = this.getDocument(groupsByTsconfig.get(tsconfig)!, filePath);
                diagnostics.push(
                    ...(await postProcessSvelteDiagnostics(document, projectDiagnostics, program, {
                        source: getSvelteFileSource(document),
                        keepMapperDiagnostics: !this.sources.has('svelte'),
                        unresolvedSvelteImports: semanticallyChecked
                    }))
                );
            }
        }
        return {
            filePath,
            text: this.getDocument(groups[0], filePath).getText(),
            diagnostics: [
                ...dedupeLspDiagnostics(svelteDiagnostics.flat()),
                ...dedupeLspDiagnostics(diagnostics)
            ]
        };
    }

    /**
     * Svelte compiler and CSS diagnostics, one file after the other. Yields to the event loop in
     * between, so that responses of the TS7 API are handled while this runs.
     */
    private async runSvelteDiagnostics(
        files: ReadonlyArray<{ file: string; group: SvelteConfigGroup }>,
        run: CheckRun
    ): Promise<void> {
        if (!this.sources.has('svelte') && !this.sources.has('css')) {
            return;
        }
        for (const { file, group } of files) {
            const key = normalizePath(file);
            if (
                group.diagnostics.has(key) ||
                (run.svelteFilesToCheck && !run.svelteFilesToCheck.get(key)?.has(group))
            ) {
                continue;
            }
            if (!run.svelteFilesToCheck && !run.speculativeBudget.tryStartFile()) {
                // Program discovery will resume the required files, without a speculative limit.
                break;
            }
            const cache = this.options.diagnosticCache;
            const context = group.cacheContext;
            const cached = context ? cache?.get(file, context) : undefined;
            const diagnostics =
                cached !== undefined
                    ? Promise.resolve(cached)
                    : group.pluginHost
                          .getDiagnostics({
                              uri: this.getDocument(group, file).uri
                          })
                          .then((diagnostics) => {
                              if (context) cache?.set(file, context, diagnostics);
                              return diagnostics;
                          });
            group.diagnostics.set(key, diagnostics);
            // errors surface when the results are collected
            await diagnostics.catch(() => {});
            await new Promise((resolve) => setImmediate(resolve));
        }
    }

    private getDocument(group: SvelteConfigGroup, filePath: string): Document {
        const uri = pathToUrl(filePath);
        return (
            group.docManager.get(uri) ??
            group.docManager.openClientDocument({ uri, text: readFileSync(filePath, 'utf-8') })
        );
    }

    /**
     * The Svelte config of a project: the one inside or above the directory of its tsconfig, which
     * the content mapper uses for the project, or `--config`
     */
    private getConfigGroup(tsconfig: string): Promise<SvelteConfigGroup> {
        const directory = this.options.configPath ? this.tsconfigDirectory : dirname(tsconfig);
        const directoryKey = normalizePath(directory);
        let group = this.configGroupsByDirectory.get(directoryKey);
        if (!group) {
            group = configLoader.loadConfigForDirectory(directory).then((config) => {
                let existing = this.configGroups.get(config);
                if (!existing) {
                    existing = this.createConfigGroup(config);
                    if (!config.loadConfigError) {
                        existing.cacheContext = {
                            project: this.options.tsconfig,
                            configDirectory: directory,
                            configPath: this.options.configPath,
                            diagnosticSources: [...this.sources],
                            compilerWarnings: this.options.compilerWarnings
                        };
                    }
                    this.configGroups.set(config, existing);
                }
                return existing;
            });
            this.configGroupsByDirectory.set(directoryKey, group);
        }
        return group;
    }

    private createConfigGroup(config: SvelteConfig): SvelteConfigGroup {
        const docManager = new DocumentManager(
            (textDocument) => new Document(textDocument.uri, textDocument.text, false, config)
        );
        const pluginHost = new PluginHost(docManager);
        // No HTMLPlugin, it does not provide diagnostics
        if (this.sources.has('svelte')) {
            pluginHost.register(new SveltePlugin(this.configManager, undefined));
        }
        if (this.cssServices) {
            pluginHost.register(
                new CSSPlugin(
                    docManager,
                    this.configManager,
                    this.workspaceFolders,
                    this.cssServices
                )
            );
        }
        return { docManager, pluginHost, diagnostics: new Map() };
    }

    /** Diagnostics without a file are reported for the tsconfig */
    private reportProjectDiagnostics(diagnostics: ApiDiagnostic[]): SvelteCheckFileDiagnostics[] {
        const byFile = new Map<string, ApiDiagnostic[]>();
        for (const diagnostic of diagnostics) {
            const filePath = diagnostic.fileName ?? this.options.tsconfig;
            byFile.set(filePath, [...(byFile.get(filePath) ?? []), diagnostic]);
        }
        return [...byFile].map(([filePath, fileDiagnostics]) => {
            const lspDiagnostics = fileDiagnostics.map(toFileDiagnostic);
            return {
                filePath,
                text: lspDiagnostics.some((diagnostic) => !diagnostic.data?.positionUnknown)
                    ? readFileSync(filePath, 'utf-8')
                    : '',
                diagnostics: lspDiagnostics
            };
        });
    }
}

/** Adapt only for the shared infrastructure checks; no compiler API is used here. */
function toCliInfrastructureDiagnostic(entry: SvelteCheckTs7CliDiagnostic): ApiDiagnostic {
    const { diagnostic, filePath } = entry;
    return {
        code: Number(diagnostic.code),
        category:
            diagnostic.severity === 2
                ? 0
                : diagnostic.severity === 3
                  ? 3
                  : diagnostic.severity === 4
                    ? 2
                    : 1,
        text: diagnostic.message,
        fileName: (filePath ?? undefined) as ApiDiagnostic['fileName'],
        pos: 0,
        end: 0,
        startPosition:
            filePath && !diagnostic.data?.positionUnknown ? diagnostic.range.start : undefined
    };
}

function createFileChanges(): Record<FileChange, Set<string>> {
    return { created: new Set(), changed: new Set(), deleted: new Set() };
}

/** Like svelte-check's `findFiles`: no node_modules and no hidden directories */
function findSvelteFiles(directory: string): Promise<string[]> {
    return new fdir()
        .filter((filePath) => isSvelteFile(filePath))
        .exclude((dirName) => dirName === 'node_modules' || dirName.startsWith('.'))
        .withPathSeparator('/')
        .withFullPaths()
        .crawl(directory)
        .withPromise();
}

/** The TypeScript diagnostics of a file in one of the programs that contain it */
interface FileDiagnosticsByProgram extends ProjectFileDiagnostics {
    /** The program got to the semantic check (see `ProjectDiagnostics.semanticallyChecked`) */
    semanticallyChecked: boolean;
}

/**
 * Per program that contains the file: its diagnostics, also for the programs without any that
 * got to the semantic check (svelte-check adds semantic diagnostics of its own there)
 */
function withSemanticallyCheckedPrograms(
    diagnostics: ProjectFileDiagnostics[],
    tsconfigs: readonly string[],
    semanticallyChecked: ReadonlyMap<string, SvelteCheckTs7ApiAccess>
): FileDiagnosticsByProgram[] {
    const result: FileDiagnosticsByProgram[] = diagnostics.map((entry) => ({
        ...entry,
        semanticallyChecked: semanticallyChecked.has(entry.tsconfig)
    }));
    for (const tsconfig of tsconfigs) {
        const program = semanticallyChecked.get(tsconfig);
        if (program && !diagnostics.some((entry) => entry.tsconfig === tsconfig)) {
            result.push({ program, tsconfig, diagnostics: [], semanticallyChecked: true });
        }
    }
    return result;
}

/** Declaration files, also of arbitrary extensions (`.d.svelte.ts`) */
const DECLARATION_FILE = /\.d(\.[^/.]+)?\.[cm]?ts$/;

/** TS/JS files: like TypeScript, plus unresolved `.svelte` imports (see `withUnresolvedSvelteImports`) */
async function getScriptFileDiagnostics(
    fileName: string,
    typeScriptDiagnostics: FileDiagnosticsByProgram[]
): Promise<SvelteCheckFileDiagnostics> {
    let text: string | undefined;
    const diagnostics: Diagnostic[] = [];
    for (const {
        program,
        diagnostics: projectDiagnostics,
        semanticallyChecked
    } of typeScriptDiagnostics) {
        let converted = projectDiagnostics.map(toFileDiagnostic);
        if (semanticallyChecked && !DECLARATION_FILE.test(fileName)) {
            text ??= readFileSync(fileName, 'utf-8');
            // the `source` of the file's other TypeScript diagnostics
            converted = await withUnresolvedSvelteImports(
                converted,
                program,
                pathToUrl(fileName),
                text,
                undefined
            );
        }
        diagnostics.push(...converted);
    }
    const deduped = dedupeLspDiagnostics(diagnostics);
    return {
        filePath: fileName,
        text: deduped.length ? (text ?? readFileSync(fileName, 'utf-8')) : '',
        diagnostics: deduped
    };
}

/** The same diagnostic from several projects is reported once */
function dedupeLspDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
    const seen = new Set<string>();
    return diagnostics.filter((diagnostic) => {
        const key = JSON.stringify([
            diagnostic.range,
            diagnostic.severity,
            diagnostic.code,
            diagnostic.source,
            diagnostic.message
        ]);
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

/** Without the ones inside others */
function outermostDirectories(directories: string[]): string[] {
    const sorted = [...new Set(directories.map((directory) => resolve(directory)))].sort();
    const result: string[] = [];
    for (const directory of sorted) {
        // sorted, so a parent comes right before its subdirectories
        const parent = result[result.length - 1];
        if (!parent || !(directory === parent || directory.startsWith(parent + sep))) {
            result.push(directory);
        }
    }
    return result;
}
