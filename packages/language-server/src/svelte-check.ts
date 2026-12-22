import { isAbsolute, dirname } from 'path';
import ts from 'typescript';
import { Diagnostic, Position, Range } from 'vscode-languageserver';
import { WorkspaceFolder } from 'vscode-languageserver-protocol';
import { Document, DocumentManager } from './lib/documents';
import { configLoader } from './lib/documents/configLoader';
import { Logger } from './logger';
import { LSConfigManager } from './ls-config';
import {
    CSSPlugin,
    LSAndTSDocResolver,
    PluginHost,
    SveltePlugin,
    TypeScriptPlugin
} from './plugins';
import { FileSystemProvider } from './lib/FileSystemProvider';
import { createLanguageServices } from '@sveltejs/diagnostics/css';
import {
    DocumentSnapshot,
    JSOrTSDocumentSnapshot,
    SvelteDocumentSnapshot,
    SvelteSnapshotOptions
} from './plugins/typescript/DocumentSnapshot';
import { isInGeneratedCode } from './plugins/typescript/features/utils';
import { mapAndFilterDiagnostics } from './plugins/typescript/features/DiagnosticsProvider';
import { convertRange, getDiagnosticTag, mapSeverity } from './plugins/typescript/utils';
import { groupBy, normalizePath, pathToUrl, urlToPath } from './utils';
import { tsApiSync, tsAst, tsFs } from './plugins/typescript-go/types';
import { SvelteCheckTSGoDiagnosticsProvider } from './plugins/typescript-go/features/DiagnosticsProvider';

export function mapSvelteCheckDiagnostics(
    sourcePath: string,
    sourceText: string,
    tsDiagnostics: ts.Diagnostic[],
    options?: {
        rewriteExternalImports?: {
            workspacePath: string;
            generatedPath: string;
        };
    }
): Diagnostic[] {
    Logger.setLogErrorsOnly(true);
    const document = new Document(pathToUrl(sourcePath), sourceText, /* skipConfigLoading */ true);
    const snapshot = DocumentSnapshot.fromDocument(document, {
        parse: document.compiler?.parse,
        version: document.compiler?.VERSION,
        transformOnTemplateError: false,
        typingsNamespace: 'svelteHTML',
        emitJsDoc: true,
        rewriteExternalImports: options?.rewriteExternalImports
    } satisfies SvelteSnapshotOptions) as SvelteDocumentSnapshot;

    return mapAndFilterDiagnostics(tsDiagnostics, document, snapshot);
}

export type SvelteCheckDiagnosticSource = 'js' | 'css' | 'svelte';

export interface SvelteCheckOptions {
    compilerWarnings?: Record<string, 'ignore' | 'error'>;
    diagnosticSources?: SvelteCheckDiagnosticSource[];
    /**
     * Path has to be absolute
     */
    tsconfig?: string;
    /**
     * Path to a svelte.config or vite.config file. Path has to be absolute.
     */
    configPath?: string;
    onProjectReload?: () => void;
    watch?: boolean;
    /**
     * Optional callback invoked when a new snapshot is created.
     * Provides the absolute file path of the snapshot.
     */
    onFileSnapshotCreated?: (filePath: string) => void;

    experimental?: {
        tsgo: {
            apiModule: unknown;
            astModule: unknown;
            fsModule: unknown;
            tsVersion: string;
        };
    };
}

/**
 * Small wrapper around PluginHost's Diagnostic Capabilities
 * for svelte-check, without the overhead of the lsp.
 */
export class SvelteCheck {
    private docManager = new DocumentManager(
        (textDocument) => new Document(textDocument.uri, textDocument.text)
    );
    private configManager = new LSConfigManager();
    private pluginHost = new PluginHost(this.docManager);
    private lsAndTSDocResolver?: LSAndTSDocResolver;
    private tsGoDiagnosticsProvider?: SvelteCheckTSGoDiagnosticsProvider;

    constructor(
        workspacePath: string,
        private options: SvelteCheckOptions = {}
    ) {
        Logger.setLogErrorsOnly(true);
        this.initialize(workspacePath, options);
    }

    private initialize(workspacePath: string, options: SvelteCheckOptions) {
        if (options.tsconfig && !isAbsolute(options.tsconfig)) {
            throw new Error('tsconfigPath needs to be absolute, got ' + options.tsconfig);
        }
        if (options.configPath && !isAbsolute(options.configPath)) {
            throw new Error('configPath needs to be absolute, got ' + options.configPath);
        }

        configLoader.setExplicitConfigScope(
            options.configPath
                ? {
                      configPath: options.configPath,
                      rootDirectory: options.tsconfig ? dirname(options.tsconfig) : workspacePath
                  }
                : undefined
        );

        this.configManager.update({
            svelte: {
                compilerWarnings: options.compilerWarnings
            }
        });
        // No HTMLPlugin, it does not provide diagnostics
        if (shouldRegister('svelte')) {
            this.pluginHost.register(new SveltePlugin(this.configManager, undefined));
        }
        if (shouldRegister('css')) {
            const services = createLanguageServices({
                fileSystemProvider: new FileSystemProvider()
            });
            const workspaceFolders: WorkspaceFolder[] = [
                {
                    name: '',
                    uri: pathToUrl(workspacePath)
                }
            ];
            this.pluginHost.register(
                new CSSPlugin(this.docManager, this.configManager, workspaceFolders, services)
            );
        }
        if (shouldRegister('js') || options.tsconfig) {
            const workspaceUris = [pathToUrl(workspacePath)];
            if (options.experimental?.tsgo && options.tsconfig) {
                const modules = options.experimental.tsgo as {
                    apiModule: typeof tsApiSync;
                    astModule: typeof tsAst;
                    fsModule: typeof tsFs;
                    tsVersion: string;
                };
                if (!modules.apiModule.API || !('ScriptKind' in modules.astModule)) {
                    throw new Error('Unsupported typescript-go version');
                }
                this.tsGoDiagnosticsProvider = new SvelteCheckTSGoDiagnosticsProvider(
                    modules,
                    options.tsconfig,
                    'svelte-check',
                    (filePath: string, text: string) =>
                        this.docManager.openDocument(
                            {
                                text: text,
                                uri: pathToUrl(filePath)
                            },
                            /* openedByClient */ true
                        )
                );
            } else {
                this.lsAndTSDocResolver = new LSAndTSDocResolver(
                    this.docManager,
                    workspaceUris,
                    this.configManager,
                    {
                        tsconfigPath: options.tsconfig,
                        isSvelteCheck: true,
                        onProjectReloaded: options.onProjectReload,
                        watch: options.watch,
                        onFileSnapshotCreated: options.onFileSnapshotCreated
                    }
                );
                this.pluginHost.register(
                    new TypeScriptPlugin(
                        this.configManager,
                        this.lsAndTSDocResolver,
                        workspaceUris,
                        this.docManager
                    )
                );
            }
        }

        function shouldRegister(source: SvelteCheckDiagnosticSource) {
            return !options.diagnosticSources || options.diagnosticSources.includes(source);
        }
    }

    /**
     * Creates/updates given document
     *
     * @param doc Text and Uri of the document
     * @param isNew Whether or not this is the creation of the document
     */
    async upsertDocument(doc: { text: string; uri: string }, isNew: boolean): Promise<void> {
        const filePath = urlToPath(doc.uri) || '';
        // in tsgo mode, let typescript check whether the file belongs to the project
        if (this.tsGoDiagnosticsProvider) {
            this.tsGoDiagnosticsProvider.watchUpdate(doc, isNew ? 'created' : 'changed');
            return;
        }

        if (this.options.tsconfig) {
            const lsContainer = await this.getLSContainer(this.options.tsconfig);
            if (!lsContainer.fileBelongsToProject(filePath, isNew)) {
                return;
            }
        }

        if (
            doc.uri.endsWith('.ts') ||
            doc.uri.endsWith('.js') ||
            doc.uri.endsWith('.tsx') ||
            doc.uri.endsWith('.jsx') ||
            doc.uri.endsWith('.mjs') ||
            doc.uri.endsWith('.cjs') ||
            doc.uri.endsWith('.mts') ||
            doc.uri.endsWith('.cts')
        ) {
            this.pluginHost.updateTsOrJsFile(filePath, [
                {
                    range: Range.create(
                        Position.create(0, 0),
                        Position.create(Number.MAX_VALUE, Number.MAX_VALUE)
                    ),
                    text: doc.text
                }
            ]);
        } else {
            this.docManager.openClientDocument({
                text: doc.text,
                uri: doc.uri
            });
        }
    }

    /**
     * Removes/closes document
     *
     * @param uri Uri of the document
     */
    async removeDocument(uri: string): Promise<void> {
        if (!this.docManager.get(uri)) {
            return;
        }

        this.docManager.closeDocument(uri);
        this.docManager.releaseDocument(uri);
        if (this.options.tsconfig) {
            if (this.tsGoDiagnosticsProvider) {
                this.tsGoDiagnosticsProvider.watchUpdate({ text: '', uri }, 'deleted');
            } else {
                const lsContainer = await this.getLSContainer(this.options.tsconfig);
                lsContainer.deleteSnapshot(urlToPath(uri) || '');
            }
        }
    }

    /**
     * Gets the diagnostics for all currently open files.
     */
    async getDiagnostics(): Promise<
        Array<{ filePath: string; text: string; diagnostics: Diagnostic[] }>
    > {
        if (this.options.tsconfig) {
            if (this.tsGoDiagnosticsProvider) {
                return this.getDiagnosticsForTsconfigTsGo();
            }
            return this.getDiagnosticsForTsconfig(this.options.tsconfig);
        }
        return await Promise.all(
            this.docManager.getAllOpenedByClient().map(async (doc) => {
                const uri = doc[1].uri;
                return await this.getDiagnosticsForFile(uri);
            })
        );
    }

    private async getDiagnosticsForTsconfig(tsconfigPath: string) {
        const lsContainer = await this.getLSContainer(tsconfigPath);
        const normalizedTsconfigPath = normalizePath(tsconfigPath);
        const map = (diagnostic: ts.Diagnostic, range?: Range): Diagnostic => {
            const file = diagnostic.file;
            range ??= file
                ? convertRange(
                      { positionAt: file.getLineAndCharacterOfPosition.bind(file) },
                      diagnostic
                  )
                : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

            return {
                range: range,
                severity: mapSeverity(diagnostic.category),
                source: diagnostic.source,
                message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
                code: diagnostic.code,
                tags: getDiagnosticTag(diagnostic),
                data: {
                    positionUnknown: !diagnostic.start || !diagnostic.length
                }
            };
        };

        const isErrorCategory = (diagnostic: ts.Diagnostic) =>
            diagnostic.category === ts.DiagnosticCategory.Error;

        if (lsContainer.configErrors.some(isErrorCategory)) {
            return reportConfigError(lsContainer.configErrors);
        }

        const lang = lsContainer.getService();
        if (lsContainer.configErrors.some(isErrorCategory)) {
            return reportConfigError(lsContainer.configErrors);
        }

        const program = lang.getProgram();
        const globalOrConfigFileDiagnostics = program
            ? [...program.getGlobalDiagnostics(), ...program.getOptionsDiagnostics()]
            : [];
        // TODO: enable this in svelte-check v5. For now, we report these as warnings along with other diagnostics.
        // if (globalOrConfigFileDiagnostics.some(isErrorCategory)) {
        //     return reportConfigError(globalOrConfigFileDiagnostics);
        // }

        const files = lang.getProgram()?.getSourceFiles() || [];
        const options = lang.getProgram()?.getCompilerOptions() || {};

        const diagnostics = await Promise.all(
            files.map((file) => {
                const uri = pathToUrl(file.fileName);
                const doc = this.docManager.get(uri);
                if (doc) {
                    this.docManager.markAsOpenedInClient(uri);
                    return this.getDiagnosticsForFile(uri);
                } else {
                    // This check is done inside TS mostly, too, but for some diagnostics like suggestions it
                    // doesn't apply to all code paths. That's why we do it here, too.
                    const skipDiagnosticsForFile =
                        (options.skipLibCheck && file.isDeclarationFile) ||
                        (options.skipDefaultLibCheck && file.hasNoDefaultLib) ||
                        lsContainer.isShimFiles(file.fileName) ||
                        // ignore JS files in node_modules
                        /\/node_modules\/.+\.(c|m)?js$/.test(file.fileName);
                    const snapshot = lsContainer.snapshotManager.get(file.fileName) as
                        | JSOrTSDocumentSnapshot
                        | undefined;
                    const isKitFile = snapshot?.kitFile ?? false;
                    const diagnostics: Diagnostic[] = [];
                    if (!skipDiagnosticsForFile) {
                        const diagnosticSources = [
                            'getSyntacticDiagnostics',
                            'getSuggestionDiagnostics',
                            'getSemanticDiagnostics'
                        ] as const;
                        for (const diagnosticSource of diagnosticSources) {
                            for (let diagnostic of lang[diagnosticSource](file.fileName)) {
                                if (!diagnostic.start || !diagnostic.length || !isKitFile) {
                                    diagnostics.push(map(diagnostic));
                                    continue;
                                }

                                let range: Range | undefined = undefined;
                                const inGenerated = isInGeneratedCode(
                                    file.text,
                                    diagnostic.start,
                                    diagnostic.start + diagnostic.length
                                );
                                if (inGenerated && snapshot) {
                                    const pos = snapshot.getOriginalPosition(
                                        snapshot.positionAt(diagnostic.start)
                                    );
                                    range = {
                                        start: pos,
                                        end: {
                                            line: pos.line,
                                            // adjust length so it doesn't spill over to the next line
                                            character: pos.character + 1
                                        }
                                    };
                                    // If not one of the specific error messages then filter out
                                    if (diagnostic.code === 2307) {
                                        diagnostic = {
                                            ...diagnostic,
                                            messageText:
                                                typeof diagnostic.messageText === 'string' &&
                                                diagnostic.messageText.includes('./$types')
                                                    ? diagnostic.messageText +
                                                      ` (this likely means that SvelteKit's type generation didn't run yet - try running it by executing 'npm run dev' or 'npm run build')`
                                                    : diagnostic.messageText
                                        };
                                    } else if (diagnostic.code === 2694) {
                                        diagnostic = {
                                            ...diagnostic,
                                            messageText:
                                                typeof diagnostic.messageText === 'string' &&
                                                diagnostic.messageText.includes('/$types')
                                                    ? diagnostic.messageText +
                                                      ` (this likely means that SvelteKit's generated types are out of date - try rerunning it by executing 'npm run dev' or 'npm run build')`
                                                    : diagnostic.messageText
                                        };
                                    } else if (
                                        diagnostic.code !==
                                        2355 /*  A function whose declared type is neither 'void' nor 'any' must return a value */
                                    ) {
                                        continue;
                                    }
                                }

                                diagnostics.push(map(diagnostic, range));
                            }
                        }
                    }

                    return {
                        filePath: file.fileName,
                        text: snapshot?.originalText ?? file.text,
                        diagnostics
                    };
                }
            })
        );

        const configErrors = lsContainer.configErrors
            // TODO: remove this in svelte-check v5.
            .concat(
                globalOrConfigFileDiagnostics.map((diagnostic) => ({
                    ...diagnostic,
                    category:
                        diagnostic.category === ts.DiagnosticCategory.Error
                            ? ts.DiagnosticCategory.Warning
                            : diagnostic.category
                }))
            );
        if (configErrors.length) {
            diagnostics.push(...reportConfigError(configErrors));
        }

        return diagnostics;

        function reportConfigError(errors: readonly ts.Diagnostic[]) {
            const grouped = groupBy(
                errors,
                (error) => error.file?.fileName ?? normalizedTsconfigPath
            );
            const lspDiagnostics = errors.map((diagnostic) => map(diagnostic));

            return Object.entries(grouped).map(([filePath, errors]) => ({
                filePath,
                text: lspDiagnostics.some((diagnostic) => !diagnostic.data?.positionUnknown)
                    ? (ts.sys?.readFile(filePath) ?? '')
                    : '',
                diagnostics: lspDiagnostics
            }));
        }
    }

    private async getDiagnosticsForTsconfigTsGo() {
        if (!this.tsGoDiagnosticsProvider) {
            throw new Error(
                'Cannot get diagnostics for tsconfig without TSGo diagnostics provider'
            );
        }

        const project = await this.tsGoDiagnosticsProvider.getProject();
        if (!project) {
            throw new Error('Expected to have api project');
        }
        let allTsDiagnostics = Array.from(project.program.getConfigFileParsingDiagnostics());
        const configFileParsingDiagnosticsLength = allTsDiagnostics?.length ?? 0;

        allTsDiagnostics = allTsDiagnostics.concat(project.program.getSyntacticDiagnostics());
        const contentMapperDiagnostic = allTsDiagnostics.find((v) => v.code === 18068);
        if (contentMapperDiagnostic) {
            contentMapperDiagnostic.text = 'Content mappers are not yet supported';
            return this.tsGoDiagnosticsProvider.mapAndFilterDiagnostics(project, [
                contentMapperDiagnostic
            ]);
        }

        if (allTsDiagnostics.length == configFileParsingDiagnosticsLength) {
            if (
                'getProgramDiagnostics' in project.program &&
                'getGlobalDiagnostics' in project.program
            ) {
                const programOrGlobal = project.program
                    .getProgramDiagnostics()
                    .concat(project.program.getGlobalDiagnostics());
                allTsDiagnostics = allTsDiagnostics.concat(
                    this.tsGoDiagnosticsProvider.deduplicateDiagnostics(programOrGlobal)
                );

                allTsDiagnostics = allTsDiagnostics.concat(
                    this.tsGoDiagnosticsProvider.checkInputFiles(project)
                );
            }

            if (allTsDiagnostics.length == configFileParsingDiagnosticsLength) {
                allTsDiagnostics = allTsDiagnostics.concat(
                    project.program.getSemanticDiagnostics()
                );
            }
        }

        const result = this.tsGoDiagnosticsProvider.mapAndFilterDiagnostics(
            project,
            allTsDiagnostics
        );
        const map = new Map<
            string,
            { filePath: string; text: string; diagnostics: Diagnostic[] }
        >();
        for (const diag of result) {
            map.set(diag.filePath, diag);
        }

        for (const filePath of this.tsGoDiagnosticsProvider.getAllSvelteFiles()) {
            const uri = pathToUrl(filePath);
            if (!uri) {
                continue;
            }
            const doc = this.docManager.get(uri);
            if (!doc) {
                continue;
            }

            const nonTsDiagnostics = await this.getDiagnosticsForFile(uri);
            let existing = map.get(filePath);
            if (existing) {
                existing.diagnostics = existing.diagnostics.concat(nonTsDiagnostics.diagnostics);
            } else {
                map.set(filePath, nonTsDiagnostics);
            }
        }

        return Array.from(map.values());
    }

    private async getDiagnosticsForFile(uri: string) {
        const diagnostics = await this.pluginHost.getDiagnostics({ uri });
        return {
            filePath: urlToPath(uri) || '',
            text: this.docManager.get(uri)?.getText() || '',
            diagnostics
        };
    }

    private getLSContainer(tsconfigPath: string) {
        if (!this.lsAndTSDocResolver) {
            throw new Error('Cannot run with tsconfig path without LS/TSdoc resolver');
        }
        return this.lsAndTSDocResolver.getTSService(tsconfigPath);
    }

    /**
     * Gets the watch directories based on the tsconfig include patterns.
     * Returns null if no tsconfig is specified.
     */
    async getWatchDirectories(): Promise<{ path: string; recursive: boolean }[] | null> {
        if (!this.options.tsconfig) {
            return null;
        }

        let projectConfig: { wildcardDirectories?: Record<string, ts.WatchDirectoryFlags> };
        if (this.tsGoDiagnosticsProvider) {
            projectConfig = this.tsGoDiagnosticsProvider.getProjectConfig();
        } else {
            const lsContainer = await this.getLSContainer(this.options.tsconfig);
            projectConfig = lsContainer.getProjectConfig();
        }

        if (!projectConfig.wildcardDirectories) {
            return null;
        }

        return Object.entries(projectConfig.wildcardDirectories).map(([dir, flags]) => ({
            path: dir,
            recursive: !!(flags & ts.WatchDirectoryFlags.Recursive)
        }));
    }
}
