import { Logger } from '../../logger';
import { LSConfigManager, TSUserConfig } from '../../ls-config';
import { getFormatTemplate, MessageKey } from './localization';
import type { tsApiAsync, tsAst } from './types';

/**
 * What the virtual-code diagnostics need from the TS7 API: the language server's connection
 * (`TsApiService`) or svelte-check's own API session (`svelte-check-ts7`).
 */
export type TsApiAccess = Pick<TsApiService, 'astModule' | 'withSourceFile'>;

/**
 * Connection to the TS7 language server's own project state (`API.fromLSPConnection`), for the
 * Svelte-specific features that LSP requests and the middleware can't cover.
 *
 * Positions in the API are offsets of the code TS7 sees: the virtual code (svelte2tsx output) for
 * `.svelte` files. `TsApiLocationMapper` maps them to the original file.
 */
export class TsApiService {
    private constructor(
        readonly apiModule: typeof tsApiAsync,
        readonly astModule: typeof tsAst,
        private readonly configManager: LSConfigManager,
        private readonly tsApi: tsApiAsync.API<true>
    ) {}

    static async create(
        options: { apiPipe?: string; typescriptPackageJsonPath?: string | undefined },
        configManager: LSConfigManager
    ): Promise<TsApiService | null> {
        if (!options?.apiPipe) {
            return null;
        }

        try {
            let apiMod: typeof tsApiAsync;
            let astMod: typeof tsAst;
            if (options.typescriptPackageJsonPath) {
                const tsVsCode = await import('@typescript/native/vscode');
                const loader = tsVsCode.createTypeScriptModuleLoader(
                    options.typescriptPackageJsonPath
                );
                [apiMod, astMod] = await Promise.all([
                    loader.importModule('typescript/async'),
                    loader.importModule('typescript/ast')
                ]);
            } else {
                [apiMod, astMod] = await Promise.all([
                    import('@typescript/native/async'),
                    import('@typescript/native/ast')
                ]);
            }

            const api = await apiMod.API.fromLSPConnection({ pipe: options.apiPipe });
            return new TsApiService(apiMod, astMod, configManager, api);
        } catch (error) {
            Logger.error('Failed to create TsApiService', error);
            return null;
        }
    }

    /**
     * Runs `fn` against the language server's current snapshot and releases it when `fn` settles.
     * Nodes, symbols and handles obtained in `fn` belong to that snapshot and must not be used afterwards.
     */
    private async withSnapshot<T>(fn: (snapshot: tsApiAsync.Snapshot) => Promise<T>): Promise<T> {
        const snapshot = await this.tsApi.getCurrentLanguageServerSnapshot();
        try {
            return await fn(snapshot);
        } finally {
            this.disposeSnapshot(snapshot);
        }
    }

    private disposeSnapshot(snapshot: tsApiAsync.Snapshot) {
        snapshot
            .dispose()
            .catch((error) => Logger.error('Failed to release TypeScript snapshot', error));
    }

    /** Runs `fn` against the default project of `uri` in the language server's current snapshot. */
    async withProject<T>(
        uri: string,
        fn: (project: tsApiAsync.Project) => Promise<T>
    ): Promise<T | undefined> {
        return this.withSnapshot(async (snapshot) => {
            const project = await snapshot.getDefaultProjectForFile({ uri });
            return project ? fn(project) : undefined;
        });
    }

    async withAllProjectsForFile<T>(
        uri: string,
        fn: (defaultProject: tsApiAsync.Project, otherProjects: tsApiAsync.Project[]) => Promise<T>
    ): Promise<T | undefined> {
        return this.withSnapshot(async (snapshot) => {
            const identifier = { uri };
            const defaultProject = await snapshot.getDefaultProjectForFile(identifier);
            if (!defaultProject) {
                return undefined;
            }

            const allProjects = snapshot.getProjects().filter((p) => p !== defaultProject);
            const fileExistentChecks = await Promise.all(
                allProjects.map((p) =>
                    p.program.getSourceFileMetadata(identifier).then((meta) => [!!meta, p] as const)
                )
            );
            const projectsWithFile = fileExistentChecks
                .filter(([hasFile]) => hasFile)
                .map(([, p]) => p);

            return fn(defaultProject, projectsWithFile);
        });
    }

    /**
     * The tsconfig of the file's default project, `undefined` if no tsconfig contains the file.
     * Like `didOpen`, the API session opens the file first, which finds and loads its project even
     * if the client hasn't opened the file in TS7 yet, and releases it again (TS7 counts the opens
     * per client, the client's own stays).
     */
    async getTsconfigOfFile(uri: string): Promise<string | undefined> {
        let snapshot;
        try {
            snapshot = await this.tsApi.getCurrentLanguageServerSnapshot({ openFiles: [{ uri }] });
        } catch (error) {
            // TS7 fails the request for a file it can't load into any project: a Svelte file in
            // no tsconfig (the inferred project has no content mapper)
            if (String(error).includes('no project found')) {
                return undefined;
            }
            throw error;
        }
        try {
            return snapshot.operation.openedFiles[0].project.configFileName;
        } finally {
            this.disposeSnapshot(snapshot);
            this.tsApi
                .getCurrentLanguageServerSnapshot({ closeFiles: [{ uri }] })
                .then((released) => released.dispose())
                .catch((error) => Logger.error('Failed to close a file in TypeScript', error));
        }
    }

    /** Runs `fn` against all projects loaded in the language server's current snapshot */
    async withLoadedProjects<T>(
        fn: (projects: readonly tsApiAsync.Project[]) => Promise<T>
    ): Promise<T> {
        return this.withSnapshot((snapshot) => fn(snapshot.getProjects()));
    }

    /** Like `withProject`, with the source file of `uri` (virtual code for Svelte files) */
    async withSourceFile<T>(
        uri: string,
        fn: (project: tsApiAsync.Project, sourceFile: tsAst.SourceFile) => Promise<T>
    ): Promise<T | undefined> {
        return this.withProject(uri, async (project) => {
            const sourceFile = await project.program.getSourceFile({ uri });
            return sourceFile ? fn(project, sourceFile) : undefined;
        });
    }

    async dispose(): Promise<void> {
        await this.tsApi.close();
    }

    localeMessage(key: MessageKey, ...args: Array<string | number>): string {
        return args.reduce<string>(
            (result, arg, i) => result.replace(`{${i}}`, String(arg)),
            getFormatTemplate(this.configManager.getTsLocale(), key)
        );
    }

    getUserPreferences(sourceFile: tsAst.SourceFile): TSUserConfig {
        return this.configManager.getClientTsUserConfig(
            sourceFile.scriptKind == this.astModule.ScriptKind.TS ? 'typescript' : 'javascript'
        );
    }

    getCanonicalFileName(fileName: string): string {
        return this.tsApi.getCanonicalFileName(fileName);
    }
}
