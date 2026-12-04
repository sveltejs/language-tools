import fs from 'node:fs';
import { dirname } from 'node:path';
import path from 'path';
import { internalHelpers } from 'svelte2tsx';
import ts from 'typescript';
import {
    CancellationToken,
    Diagnostic,
    DiagnosticSeverity,
    DiagnosticTag,
    DocumentDiagnosticReport,
    Range
} from 'vscode-languageserver';
import { getPackageInfo, importSvelte } from '../../../importPackage';
import {
    Document,
    getLineOffsets,
    getNodeIfIsInStartTag,
    getTextInRange,
    isRangeInTag,
    mapRangeToOriginal,
    positionAt
} from '../../../lib/documents';
import { configLoader } from '../../../lib/documents/configLoader';
import { FileMap, FileSet } from '../../../lib/documents/fileCollection';
import { Logger } from '../../../logger';
import {
    clamp,
    isPositionEqual,
    memoize,
    normalizePath,
    passMap,
    swapRangeStartEndIfNecessary,
    urlToPath
} from '../../../utils';
import { DiagnosticsProvider } from '../../interfaces';
import {
    DocumentSnapshot,
    JSOrTSDocumentSnapshot,
    SvelteDocumentSnapshot,
    SvelteSnapshotOptions
} from '../../typescript/DocumentSnapshot';
import { DiagnosticCode } from '../../typescript/features/DiagnosticsProvider';
import {
    get$storeOffsetOf$storeDeclaration,
    isAfterSvelte2TsxPropsReturn,
    isInGeneratedCode,
    isStoreVariableIn$storeDeclaration
} from '../../typescript/features/utils';
import { isAttributeName, isEventHandler } from '../../typescript/svelte-ast-utils';
import { hasNonZeroRange, isSvelteFilePath, mapSeverity } from '../../typescript/utils';
import { tsApiSync, tsAst, tsFs } from '../types';
import {
    gatherIdentifiers,
    getStartOfNode,
    isInReactiveStatement,
    isReactiveStatement
} from './utils';
import { getAttributeContextAtPosition } from '../../../lib/documents/parseHtml';

const VIRTUAL_SUFFIX = '_virtual__';
const SVELTE_EXT_LENGTH = '.svelte'.length;
const D_SVELTE_TS_EXTENSION = '.d.svelte.ts';
const D_SVELTE_TS_LENGTH = D_SVELTE_TS_EXTENSION.length;
const SVELTE_DTS_EXTENSION = '.svelte.d.ts';

export interface TSModules {
    apiModule: typeof tsApiSync;
    astModule: typeof tsAst;
    fsModule: typeof tsFs;
    tsVersion: string;
}

export class SvelteCheckTSGoDiagnosticsProvider implements DiagnosticsProvider {
    private readonly api: tsApiSync.API;
    private readonly tsApiModule: typeof tsApiSync;

    private readonly tsFsModule: typeof tsFs;
    private readonly files: FileMap<DocumentSnapshot> = new FileMap();
    private readonly virtualFiles: FileMap<string> = new FileMap();
    private readonly tsAstModule: typeof tsAst;
    private readonly virtualTsconfigPath: string;
    private readonly ambientTypesSource: string;
    private readonly snapshotOptions: SvelteSnapshotOptions;
    private readonly tsconfigPath: string;
    private readonly svelteTsxFiles: string[];
    /**
     * files is currently empty
     */
    private projectConfig: ts.ParsedCommandLine;
    private pendingConfigLoading: Promise<void> | undefined;
    private readonly useStableApi: boolean;

    private createDocument: (filePath: string, content: string) => Document;
    private snapshot: tsApiSync.Snapshot | undefined;

    private pendingChanges = {
        created: new Set<string>(),
        changed: new Set<string>(),
        deleted: new Set<string>()
    };

    constructor(
        modules: TSModules,
        tsconfigPath: string,
        ambientTypesSource: string,
        createDocument: (filePath: string, content: string) => Document
    ) {
        this.tsApiModule = modules.apiModule;
        this.tsAstModule = modules.astModule;
        this.tsFsModule = modules.fsModule;
        this.tsconfigPath = tsconfigPath;
        this.virtualTsconfigPath = path.join(
            path.dirname(tsconfigPath),
            `tsconfig_virtual_config.json`
        );
        this.createDocument = createDocument;
        this.ambientTypesSource = ambientTypesSource;
        const sveltePackage = importSvelte(tsconfigPath);
        this.snapshotOptions = {
            parse: sveltePackage.parse,
            transformOnTemplateError: false,
            typingsNamespace: 'svelteHTML',
            version: sveltePackage.VERSION,
            emitJsDoc: true
        };

        const [major, minor] = (modules.tsVersion || '7.0').split('.').map(Number);
        this.useStableApi = major > 7 || (major === 7 && minor >= 1);
        this.api = new this.tsApiModule.API({
            fs: this.createFsProxy()
        });
        this.projectConfig = this.parseConfig();
        if (this.projectConfig?.raw.svelteOptions?.namespace) {
            this.snapshotOptions.typingsNamespace = this.projectConfig.raw.svelteOptions.namespace;
        }
        this.pendingConfigLoading = configLoader.loadConfigs(path.dirname(tsconfigPath));
        this.svelteTsxFiles = this.loadSvelteTsxFiles();
        this.writeVirtualTsconfig();
    }

    async getDiagnostics(
        document: Document,
        cancellationToken?: CancellationToken
    ): Promise<Diagnostic[]> {
        const filePath = document.getFilePath();
        if (!filePath) {
            return [];
        }
        const project = await this.getProject();
        if (!project) {
            return [];
        }

        const tsDoc = this.files.get(normalizePath(filePath));

        if (!tsDoc || !(tsDoc instanceof SvelteDocumentSnapshot)) {
            return [];
        }

        if (
            ['coffee', 'coffeescript'].includes(document.getLanguageAttribute('script')) ||
            cancellationToken?.isCancellationRequested
        ) {
            return [];
        }

        // Document preprocessing failed, show parser error instead
        const parserErrorDiag = getParserErrorDiagnostic(tsDoc);
        if (parserErrorDiag) {
            return [parserErrorDiag];
        }

        const path = toVirtualPath(tsDoc);
        const diagnostics: tsApiSync.Diagnostic[] = [];
        const program = project.program;
        if (this.useStableApi) {
            this.api
                .batch(
                    program.getSyntacticDiagnostics.gen(path),
                    program.getSuggestionDiagnostics.gen(path),
                    program.getSemanticDiagnostics.gen(path)
                )
                .forEach((diag) => diagnostics.push(...diag));
        } else {
            diagnostics.push(...(program.getSyntacticDiagnostics(path) || []));
            diagnostics.push(...(program.getSuggestionDiagnostics(path) || []));
            diagnostics.push(...(program.getSemanticDiagnostics(path) || []));
        }

        return mapAndFilterDiagnostics(
            this.tsAstModule,
            this.tsApiModule,
            project,
            diagnostics,
            document,
            tsDoc
        );
    }

    async getProject() {
        if (this.pendingConfigLoading) {
            await this.pendingConfigLoading;
            this.pendingConfigLoading = undefined;
        }

        const changes = {
            created: Array.from(this.pendingChanges.created),
            changed: Array.from(this.pendingChanges.changed),
            deleted: Array.from(this.pendingChanges.deleted)
        };

        let snapshot: tsApiSync.Snapshot;
        if (this.useStableApi) {
            if (!this.snapshot) {
                this.snapshot = this.api.createSnapshot({
                    openProjects: [this.virtualTsconfigPath],
                    fileNotifications: changes
                });
            } else if (
                changes.created.length !== 0 ||
                changes.changed.length !== 0 ||
                changes.deleted.length !== 0
            ) {
                this.snapshot = this.snapshot.update({
                    fileNotifications: changes
                });
            }
            snapshot = this.snapshot;
        } else {
            // @ts-expect-error typescript < 7.1
            snapshot = this.api.updateSnapshot({
                openProject: this.virtualTsconfigPath,
                fileChanges: {
                    created: Array.from(this.pendingChanges.created),
                    changed: Array.from(this.pendingChanges.changed),
                    deleted: Array.from(this.pendingChanges.deleted)
                }
            });
        }

        this.pendingChanges.created.clear();
        this.pendingChanges.changed.clear();
        this.pendingChanges.deleted.clear();
        if (this.useStableApi) {
            const project = snapshot.getConfiguredProject(this.virtualTsconfigPath);
            return project;
        }
        // @ts-expect-error typescript < 7.1
        const project = snapshot.getProject(this.virtualTsconfigPath);
        return project;
    }

    checkInputFiles(project: tsApiSync.Project): tsApiSync.Diagnostic[] {
        const projectFiles =
            project.parsedCommandLine?.fileNames ??
            // typescript 7.0
            (project as any).rootFiles;

        if (projectFiles.length > this.svelteTsxFiles.length) {
            return [];
        }

        const normalizedSvelteTsxFiles = new FileSet();
        for (const file of this.svelteTsxFiles) {
            normalizedSvelteTsxFiles.add(normalizePath(file));
        }
        for (const file of projectFiles) {
            if (!normalizedSvelteTsxFiles.has(normalizePath(file))) {
                return [];
            }
        }

        const code = 18003;
        // We override readDirectory to skip fs reading while parsing the config. So it should always have this error.
        const existError = this.projectConfig.errors.find((v) => v.code == code);

        return [
            {
                fileName: this.tsconfigPath as tsAst.RootedFilePath,
                category: this.tsApiModule.DiagnosticCategory.Error,
                code: code,
                pos: existError?.start ?? 0,
                end: (existError?.start ?? 0) + (existError?.length ?? 0),
                text: existError
                    ? typeof existError.messageText === 'string'
                        ? existError.messageText
                        : existError.messageText.messageText
                    : 'No inputs were found in config file ' + this.tsconfigPath
            }
        ];
    }

    getAllSvelteFiles(): string[] {
        return Array.from(this.files.keys()).filter(isSvelteFilePath);
    }

    mapAndFilterDiagnostics(
        project: tsApiSync.Project,
        diagnostics: tsApiSync.Diagnostic[]
    ): { filePath: string; text: string; diagnostics: Diagnostic[] }[] {
        const byFile = new Map<string, tsApiSync.Diagnostic[]>();
        for (const diag of diagnostics) {
            const key = toRealPath(diag.fileName ?? this.tsconfigPath);
            let bucket = byFile.get(key);
            if (!bucket) {
                bucket = [];
                byFile.set(key, bucket);
            }
            bucket.push(diag);
        }

        const result: { filePath: string; diagnostics: Diagnostic[]; text: string }[] = [];
        const virtualConfigPath = normalizePath(this.virtualTsconfigPath);
        for (const [fileName, diags] of byFile) {
            const tsDoc = this.files.get(normalizePath(fileName));
            if (!tsDoc) {
                if (fileName === virtualConfigPath) {
                    result.push(this.reportVirtualConfigError(diags));
                } else {
                    result.push(this.covertDiagnosticsForUnopenedFile(fileName, diags));
                }

                continue;
            }

            if (tsDoc instanceof SvelteDocumentSnapshot) {
                const mappedDiags = mapAndFilterDiagnostics(
                    this.tsAstModule,
                    this.tsApiModule,
                    project,
                    diags,
                    tsDoc.parent,
                    tsDoc
                );
                result.push({
                    filePath: fileName,
                    text: tsDoc.parent.getText(),
                    diagnostics: mappedDiags
                });
            } else if (tsDoc instanceof JSOrTSDocumentSnapshot) {
                const text = tsDoc.getFullText();
                const reportedDiags = diags.filter(
                    (diag) =>
                        KIT_GENERATED_CODE_DIAGNOSTICS.has(diag.code) ||
                        !isInGeneratedCode(text, diag.pos, diag.end)
                );
                const mappedDiags = reportedDiags.map((diag): Diagnostic => {
                    return {
                        range: {
                            start: tsDoc.getOriginalPosition(tsDoc.positionAt(diag.pos)),
                            end: tsDoc.getOriginalPosition(tsDoc.positionAt(diag.end))
                        },
                        message: flattenDiagnosticMessage(diag),
                        severity: mapSeverity(diag.category),
                        source: diag.fileName?.endsWith('js') ? 'js' : 'ts',
                        tags: getDiagnosticTag(diag),
                        code: diag.code
                    };
                });
                result.push({
                    filePath: fileName,
                    text: tsDoc.originalText,
                    diagnostics: mappedDiags
                });
            } else {
                result.push(this.covertDiagnosticsForUnopenedFile(fileName, diags));
            }
        }

        return result;
    }

    private reportVirtualConfigError(diags: tsApiSync.Diagnostic[]): {
        filePath: string;
        diagnostics: Diagnostic[];
        text: string;
    } {
        return {
            filePath: this.tsconfigPath,
            diagnostics: diags.map(
                (diag): Diagnostic => ({
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                    message: flattenDiagnosticMessage(diag),
                    severity: mapSeverity(diag.category),
                    source: 'ts',
                    tags: getDiagnosticTag(diag),
                    code: diag.code,
                    data: {
                        positionUnknown: true
                    }
                })
            ),
            text: ''
        };
    }

    async getDiagnosticsForPullMode(document: Document): Promise<DocumentDiagnosticReport> {
        return {
            items: await this.getDiagnostics(document),
            kind: 'full'
        };
    }

    watchUpdate(doc: { text: string; uri: string }, kind: 'created' | 'changed' | 'deleted') {
        const filePath = urlToPath(doc.uri) || '';
        const normalizedPath = normalizePath(filePath);
        if (kind === 'created') {
            if (isSvelteFilePath(normalizedPath)) {
                // trigger project files invalidation should be enough
                this.pendingChanges.created.add(
                    changeExtension(normalizedPath, D_SVELTE_TS_EXTENSION)
                );
            } else {
                this.pendingChanges.created.add(normalizedPath);
            }
        } else if (kind === 'deleted') {
            this.pendingChanges.deleted.add(normalizedPath);
        } else if (kind === 'changed') {
            let changedPath = normalizedPath;
            if (this.files.has(normalizedPath)) {
                const newSnapshot = DocumentSnapshot.fromFilePath(
                    filePath,
                    this.createDocument,
                    this.snapshotOptions,
                    ts.sys
                );
                if (newSnapshot instanceof SvelteDocumentSnapshot) {
                    changedPath = toVirtualPath(newSnapshot);
                }
                this.virtualFiles.set(changedPath, newSnapshot.getFullText());
                this.files.set(normalizedPath, newSnapshot);
            }
            this.pendingChanges.changed.add(changedPath);
        }
    }

    getProjectConfig() {
        return this.projectConfig;
    }

    private createFsProxy(): tsFs.FileSystemCallbacks {
        // optional chaining for supporting older version.
        // For older version, undefined means using the default system callbacks. So this setup is type safe and also compatible with both older and newer versions.

        const serverFS = this.tsFsModule?.serverFS;
        const defaultSys: tsFs.FileSystemCallbacks = {
            fileExists: serverFS?.useOS,
            directoryExists: serverFS?.useOS,
            getAccessibleEntries: serverFS?.useOS,
            stat: serverFS?.useOS,
            realpath: serverFS?.useOS,
            writeFile: serverFS?.useOS,
            removeFile: serverFS?.useOS,
            readFile: serverFS?.useOS
        };

        const service = this;
        const kitFiles: Parameters<typeof internalHelpers.isKitFile>[1] = {
            serverHooksPath: 'src/hooks.server',
            clientHooksPath: 'src/hooks.client',
            universalHooksPath: 'src/hooks',
            paramsPath: 'src/params'
        };

        return {
            directoryExists: serverFS?.useOS,
            stat: serverFS?.useOS,
            realpath: serverFS?.useOS,
            writeFile: serverFS?.useOS,
            removeFile: serverFS?.useOS,
            getAccessibleEntries(directory: string) {
                const realFiles: string[] = [];
                const directories: string[] = [];
                const resultFiles: string[] = [];
                /**Names from `files` or `directories` that are symbolic links. */
                const symlinks: string[] = [];
                try {
                    const entries = fs.readdirSync(directory, { withFileTypes: true });
                    for (const entry of entries) {
                        if (entry.isFile()) {
                            realFiles.push(entry.name);
                        } else if (entry.isDirectory()) {
                            directories.push(entry.name);
                        } else if (entry.isSymbolicLink()) {
                            const fullPath = path.join(directory, entry.name);
                            const stats = fs.statSync(fs.realpathSync(fullPath));
                            if (stats.isFile()) {
                                realFiles.push(entry.name);
                            } else if (stats.isDirectory()) {
                                directories.push(entry.name);
                            }
                            symlinks.push(entry.name);
                        }
                    }
                    for (const file of realFiles) {
                        addFileEntry(path.join(directory, file), realFiles, resultFiles);
                    }
                    return {
                        files: resultFiles,
                        directories,
                        symlinks
                    };
                } catch (error) {
                    Logger.error(`Error reading directory ${directory}:`, error);
                    return serverFS?.error;
                }
            },
            readFile(path: string) {
                const normalizedPath = normalizePath(path);
                const virtualEntry = service.virtualFiles.get(normalizedPath);
                if (virtualEntry !== undefined) {
                    return virtualEntry;
                }

                if (normalizedPath.endsWith('node_modules/svelte/types/ambient.d.ts')) {
                    return '';
                }

                if (
                    normalizedPath.endsWith('node_modules/svelte/types/index.d.ts') ||
                    internalHelpers.isKitFile(normalizedPath, kitFiles)
                ) {
                    const snapshot = DocumentSnapshot.fromFilePath(
                        normalizedPath,
                        service.createDocument,
                        service.snapshotOptions,
                        ts.sys
                    );
                    service.files.set(normalizedPath, snapshot);
                    return snapshot.getFullText();
                }

                return serverFS?.useOS;
            },
            fileExists(filePath: string) {
                const virtualFiles = service.virtualFiles;

                if (
                    filePath.includes(VIRTUAL_SUFFIX) &&
                    virtualFiles.has(normalizePath(filePath))
                ) {
                    return true;
                }

                if (filePath.endsWith(D_SVELTE_TS_EXTENSION)) {
                    if (virtualFiles.has(normalizePath(filePath)) || fs.existsSync(filePath)) {
                        return true;
                    }

                    const withoutExtension = filePath.slice(0, -D_SVELTE_TS_LENGTH);
                    const svelteDtsPath = withoutExtension + SVELTE_DTS_EXTENSION;
                    if (fs.existsSync(svelteDtsPath)) {
                        service.addDtsRedirect(filePath, path.basename(svelteDtsPath));
                        return true;
                    }
                    const targetSvelteFile = withoutExtension + '.svelte';
                    if (fs.existsSync(targetSvelteFile)) {
                        const virtualBaseName = service.addVirtualSvelteFile(targetSvelteFile);
                        service.addDtsRedirect(filePath, virtualBaseName);
                        return true;
                    }
                }

                return serverFS?.useOS;
            }
        };

        function addFileEntry(fullPath: string, realFiles: string[], resultFiles: string[]) {
            const name = path.basename(fullPath);
            if (!fullPath.endsWith('.svelte')) {
                resultFiles.push(name);
                return;
            }

            const virtualBaseName = service.addVirtualSvelteFile(fullPath);
            resultFiles.push(virtualBaseName);
            const dSvelteTsPath = changeExtension(fullPath, D_SVELTE_TS_EXTENSION);
            const dSvelteTsName = path.basename(dSvelteTsPath);
            if (realFiles.includes(dSvelteTsName)) {
                return;
            }
            const svelteDtsName = changeExtension(name, SVELTE_DTS_EXTENSION);
            const dSvelteTsTarget = realFiles.includes(svelteDtsName)
                ? svelteDtsName
                : virtualBaseName;
            service.addDtsRedirect(dSvelteTsPath, dSvelteTsTarget);
            resultFiles.push(dSvelteTsName);
        }
    }

    private parseConfig() {
        const commandLine = ts.parseJsonSourceFileConfigFileContent(
            ts.parseJsonText(this.tsconfigPath, ts.sys.readFile(this.tsconfigPath) || ''),
            {
                ...ts.sys,
                readDirectory() {
                    // skip project file searching
                    return [];
                }
            },
            path.dirname(this.tsconfigPath)
        );
        return commandLine;
    }

    private loadSvelteTsxFiles() {
        const sveltePackageInfo = getPackageInfo('svelte', this.virtualTsconfigPath);

        let svelteTsPath: string;
        try {
            // For when svelte2tsx/svelte-check is part of node_modules, for example VS Code extension
            svelteTsPath = dirname(require.resolve(this.ambientTypesSource));
        } catch (e) {
            // Fall back to dirname
            svelteTsPath = __dirname;
        }

        return internalHelpers.get_global_types(
            ts.sys,
            sveltePackageInfo.version.major === 3,
            sveltePackageInfo.path,
            svelteTsPath,
            undefined
        );
    }

    private writeVirtualTsconfig() {
        const commandLine = this.projectConfig;
        const tsconfigPath = this.tsconfigPath;

        const filesConfig = commandLine.raw.files;
        const rebasedFiles: string[] = [];
        if (filesConfig) {
            for (const file of filesConfig) {
                if (file.endsWith('.svelte')) {
                    const virtualBaseName = this.addVirtualSvelteFile(
                        path.join(path.dirname(tsconfigPath), file)
                    );
                    rebasedFiles.push(virtualBaseName);
                    // let fileExists handle the .d.svelte.ts redirection
                } else {
                    rebasedFiles.push(file);
                }
            }
        }
        const virtualTsConfigContent = JSON.stringify({
            extends: './' + path.basename(tsconfigPath),
            compilerOptions: { allowArbitraryExtensions: true, noEmit: true },
            files: rebasedFiles.concat(this.svelteTsxFiles),
            // otherwise only "files" will be included and not the default "everything"
            include: commandLine.raw.include ? undefined : ['**/*']
        });
        this.virtualFiles.set(normalizePath(this.virtualTsconfigPath), virtualTsConfigContent);
    }

    private addDtsRedirect(dSvelteTsPath: string, targetFileName: string) {
        const specifierFileName = targetFileName.endsWith(SVELTE_DTS_EXTENSION)
            ? targetFileName.replace(SVELTE_DTS_EXTENSION, '.svelte.js')
            : changeExtension(targetFileName, '.js');
        const dtsImportPath = './' + specifierFileName;
        const dtsContent = `export { default } from "${dtsImportPath}";\nexport * from "${dtsImportPath}";\n`;
        this.virtualFiles.set(normalizePath(dSvelteTsPath), dtsContent);
    }

    private addVirtualSvelteFile(filePath: string) {
        const svelteFile = DocumentSnapshot.fromFilePath(
            filePath,
            this.createDocument,
            this.snapshotOptions,
            ts.sys
        );
        const normalizedPath = normalizePath(filePath);
        this.files.set(normalizedPath, svelteFile);

        const virtualPath = toVirtualPath(svelteFile);
        this.virtualFiles.set(virtualPath, svelteFile.getFullText());
        const virtualBasename = path.basename(virtualPath);

        return virtualBasename;
    }

    private covertDiagnosticsForUnopenedFile(
        filePath: string,
        diagnostics: tsApiSync.Diagnostic[]
    ): { filePath: string; diagnostics: Diagnostic[]; text: string } {
        const text = ts.sys.readFile(filePath) ?? '';
        const result: Diagnostic[] = [];
        const lineOffsets = getLineOffsets(text);
        for (const diag of diagnostics) {
            result.push({
                range: {
                    start: positionAt(diag.pos, text, lineOffsets),
                    end: positionAt(diag.end, text, lineOffsets)
                },
                severity: mapSeverity(diag.category),
                message: flattenDiagnosticMessage(diag),
                code: diag.code,
                source: diag.fileName?.endsWith('js') ? 'js' : 'ts',
                tags: getDiagnosticTag(diag)
            });
        }
        return { filePath, diagnostics: result, text };
    }

    deduplicateDiagnostics(diagnostics: tsApiSync.Diagnostic[]): tsApiSync.Diagnostic[] {
        return diagnostics.filter(dedupDiagnostics());
    }

    dispose() {
        this.api.close();
    }
}

function changeExtension(path: string, newExtension: string) {
    return path.slice(0, path.lastIndexOf('.')) + newExtension;
}

function getParserErrorDiagnostic(tsDoc: SvelteDocumentSnapshot): Diagnostic | undefined {
    if (!tsDoc.parserError) {
        return;
    }

    return {
        range: tsDoc.parserError.range,
        severity: DiagnosticSeverity.Error,
        source:
            tsDoc.scriptKind === ts.ScriptKind.TSX || tsDoc.scriptKind === ts.ScriptKind.TS
                ? 'ts'
                : 'js',
        message: tsDoc.parserError.message,
        code: tsDoc.parserError.code
    };
}

function toVirtualPath(snapshot: DocumentSnapshot) {
    const ext = snapshot.scriptKind === ts.ScriptKind.TS ? '.ts' : '.js';
    return normalizePath(snapshot.filePath.slice(0, -SVELTE_EXT_LENGTH) + VIRTUAL_SUFFIX + ext);
}

function toRealPath(path: string) {
    if (!path.includes(VIRTUAL_SUFFIX)) {
        return path;
    }
    return path.slice(0, -3).replace(VIRTUAL_SUFFIX, '') + '.svelte';
}

function mapAndFilterDiagnostics(
    tsAstModule: typeof tsAst,
    tsApiModule: typeof tsApiSync,
    tsApiProject: tsApiSync.Project,
    diagnostics: tsApiSync.Diagnostic[],
    document: Document,
    tsDoc: SvelteDocumentSnapshot
): Diagnostic[] {
    // For svelte-check tsgo, we called api to get all diagnostics instead of calling getDiagnostics for each file separately. So we also need to check parser error or coffeescript files here.
    if (['coffee', 'coffeescript'].includes(document.getLanguageAttribute('script'))) {
        return [];
    }

    // Document preprocessing failed, show parser error instead
    const parserErrorDiag = getParserErrorDiagnostic(tsDoc);
    if (parserErrorDiag) {
        return [parserErrorDiag];
    }

    const notGenerated = isNotGenerated(tsDoc.getFullText());

    const additionalStoreDiagnostics: tsApiSync.Diagnostic[] = [];
    for (const diagnostic of diagnostics) {
        if (
            (diagnostic.code === DiagnosticCode.NO_OVERLOAD_MATCHES_CALL ||
                diagnostic.code === DiagnosticCode.ARG_TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y) &&
            !notGenerated(diagnostic) &&
            diagnostic.fileName
        ) {
            if (isStoreVariableIn$storeDeclaration(tsDoc.getFullText(), diagnostic.pos)) {
                const storeName = tsDoc.getFullText().substring(diagnostic.pos, diagnostic.end);
                const symbol = tsApiProject.checker.getSymbolAtPosition(
                    diagnostic.fileName,
                    get$storeOffsetOf$storeDeclaration(tsDoc.getFullText(), diagnostic.pos)
                );
                if (!symbol) {
                    continue;
                }
                const sourceFile = tsApiProject.program.getSourceFile(diagnostic.fileName);
                if (!sourceFile) {
                    continue;
                }
                const storeUsages = tsApiProject.checker.getReferencesToSymbolInFile(
                    diagnostic.fileName,
                    symbol
                );
                for (const storeUsage of storeUsages) {
                    const node = storeUsage.resolve(tsApiProject);
                    if (node) {
                        additionalStoreDiagnostics.push({
                            ...diagnostic,
                            text:
                                `Cannot use '${storeName}' as a store. '${storeName}' needs to be an object with a subscribe method on it.\n\n` +
                                diagnostic.text,
                            pos: getStartOfNode(tsAstModule, node, sourceFile),
                            end: node.end
                        });
                    }
                }
            }
        }
    }
    diagnostics.push(...additionalStoreDiagnostics);

    diagnostics = diagnostics
        .filter(notGenerated)
        .filter(
            (diagnostic) => !isUnusedReactiveStatementLabel(tsAstModule, tsApiProject, diagnostic)
        )
        .filter(
            (diagnostic) =>
                !expectedTransitionThirdArgument(tsAstModule, diagnostic, tsDoc, tsApiProject)
        );

    diagnostics = resolveNoopsInReactiveStatements(tsAstModule, tsApiProject, diagnostics);

    const source =
        tsDoc.scriptKind === ts.ScriptKind.TSX || tsDoc.scriptKind === ts.ScriptKind.TS
            ? 'ts'
            : 'js';
    const mapRange = rangeMapper(tsAstModule, tsApiModule, tsApiProject, tsDoc, document);
    const noFalsePositive = isNoFalsePositive(document, tsDoc);
    const converted: Diagnostic[] = [];

    for (const tsDiag of diagnostics) {
        let diagnostic: Diagnostic = {
            range: { start: tsDoc.positionAt(tsDiag.pos), end: tsDoc.positionAt(tsDiag.end) },
            severity: mapSeverity(tsDiag.category),
            source,
            message: flattenDiagnosticMessage(tsDiag),
            code: tsDiag.code,
            tags: getDiagnosticTag(tsDiag)
        };
        diagnostic = mapRange(diagnostic);

        moveBindingErrorMessage(tsDiag, tsDoc, diagnostic, document);

        if (!hasNoNegativeLines(diagnostic) || !noFalsePositive(diagnostic)) {
            continue;
        }
        if (isPositionEqual(diagnostic.range.start, diagnostic.range.end)) {
            adjustDirectiveRange(diagnostic, document);
        }

        diagnostic = adjustIfNecessary(diagnostic, tsDoc.isSvelte5Plus);
        diagnostic = swapDiagRangeStartEndIfNecessary(diagnostic);
        converted.push(diagnostic);
    }

    return converted;
}

function adjustDirectiveRange(diagnostic: Diagnostic, document: Document) {
    const attributeContext = getAttributeContextAtPosition(document, diagnostic.range.start);
    if (!attributeContext || attributeContext.inValue) {
        return;
    }

    const colonIndex = attributeContext.name.indexOf(':');
    if (colonIndex === -1) {
        return;
    }

    const attributeStart = document
        .getText()
        .lastIndexOf(attributeContext.name, document.offsetAt(diagnostic.range.start));
    const end = attributeStart + attributeContext.name.length;
    const start = attributeContext.name.startsWith('bind:')
        ? attributeStart
        : attributeStart + colonIndex + 1;

    diagnostic.range.start = document.positionAt(start);
    diagnostic.range.end = document.positionAt(end);
}

function flattenDiagnosticMessage(diag: tsApiSync.Diagnostic, level = 0): string {
    if (!diag.messageChain) {
        return diag.text;
    }

    let messages = [diag.text];
    for (let i = 0; i < diag.messageChain.length; i++) {
        const chainedDiag = diag.messageChain[i];
        const indent = '  '.repeat(level + 1);
        messages.push(indent + flattenDiagnosticMessage(chainedDiag, level + 1));
    }
    return messages.join('\n');
}

function moveBindingErrorMessage(
    tsDiag: tsApiSync.Diagnostic,
    tsDoc: SvelteDocumentSnapshot,
    diagnostic: Diagnostic,
    document: Document
) {
    if (
        tsDiag.code === DiagnosticCode.TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y &&
        tsDiag.pos &&
        tsDoc.getText(tsDiag.pos, tsDiag.end).endsWith('.$$bindings')
    ) {
        let node = tsDoc.svelteNodeAt(diagnostic.range.start);
        while (node && node.type !== 'InlineComponent') {
            node = node.parent!;
        }
        if (node) {
            let name = tsDoc.getText(tsDiag.end, tsDiag.end + 100);
            const quoteIdx = name.indexOf("'");
            name = name.substring(quoteIdx + 1, name.indexOf("'", quoteIdx + 1));
            const binding: any = node.attributes.find(
                (attr: any) => attr.type === 'Binding' && attr.name === name
            );
            if (binding) {
                // try to make the error more readable for english users
                if (
                    diagnostic.message.startsWith("Type '") &&
                    diagnostic.message.includes("is not assignable to type '")
                ) {
                    const idx = diagnostic.message.indexOf(`Type '"`) + `Type '"`.length;
                    const propName = diagnostic.message.substring(
                        idx,
                        diagnostic.message.indexOf('"', idx)
                    );
                    diagnostic.message =
                        "Cannot use 'bind:' with this property. It is declared as non-bindable inside the component.\n" +
                        `To mark a property as bindable: 'let { ${propName} = $bindable() } = $props()'`;
                } else {
                    diagnostic.message =
                        "Cannot use 'bind:' with this property. It is declared as non-bindable inside the component.\n" +
                        `To mark a property as bindable: 'let { prop = $bindable() } = $props()'\n\n` +
                        diagnostic.message;
                }
                diagnostic.range = {
                    start: document.positionAt(binding.start),
                    end: document.positionAt(binding.end)
                };
            }
        }
    }
}

function rangeMapper(
    tsAstModule: typeof tsAst,
    tsApiModule: typeof tsApiSync,
    project: tsApiSync.Project,
    snapshot: SvelteDocumentSnapshot,
    document: Document
): (value: Diagnostic) => Diagnostic {
    const get$$PropsDefWithCache = memoize(() => get$$PropsDef(tsAstModule, project, snapshot));
    const get$$PropsAliasInfoWithCache = memoize(() =>
        get$$PropsAliasForInfo(tsAstModule, tsApiModule, project, get$$PropsDefWithCache, document)
    );

    return (diagnostic) => {
        let range = mapRangeToOriginal(snapshot, diagnostic.range);
        if (range.start.line < 0) {
            range =
                movePropsErrorRangeBackIfNecessary(
                    tsAstModule,
                    diagnostic,
                    snapshot,
                    get$$PropsDefWithCache,
                    get$$PropsAliasInfoWithCache
                ) ?? range;
        }

        if (
            ([DiagnosticCode.MISSING_PROP, DiagnosticCode.MISSING_PROPS].includes(
                diagnostic.code as number
            ) ||
                (DiagnosticCode.TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y &&
                    diagnostic.message.includes("'Properties<"))) &&
            !hasNonZeroRange({ range })
        ) {
            const node = getNodeIfIsInStartTag(document.html, document.offsetAt(range.start));
            if (node) {
                // This is a "some prop missing" error on a component -> remap
                range.start = document.positionAt(node.start + 1);
                range.end = document.positionAt(node.start + 1 + (node.tag?.length || 1));
            }
        }

        return { ...diagnostic, range };
    };
}

function findDiagnosticNode(
    tsAstModule: typeof tsAst,
    diagnostic: tsApiSync.Diagnostic,
    sourceFile: tsAst.SourceFile
) {
    const touchingNode = tsAstModule.getTouchingToken(sourceFile, diagnostic.pos);
    if (touchingNode.end === diagnostic.end) {
        return touchingNode;
    }
    let current: tsAst.Node | undefined = touchingNode.parent;
    while (current.pos === touchingNode.pos) {
        if (current.end === diagnostic.end) {
            return current;
        }
        current = current.parent;
    }
}

function copyDiagnosticAndChangeNode(
    tsAstModule: typeof tsAst,
    diagnostic: tsApiSync.Diagnostic,
    sourceFile: tsAst.SourceFile
) {
    return (node: tsAst.Node): tsApiSync.Diagnostic => {
        const start = getStartOfNode(tsAstModule, node, sourceFile);
        return {
            ...diagnostic,
            pos: start,
            end: node.end
        };
    };
}

/**
 * In some rare cases mapping of diagnostics does not work and produces negative lines.
 * We filter out these diagnostics with negative lines because else the LSP
 * apparently has a hickup and does not show any diagnostics at all.
 */
function hasNoNegativeLines(diagnostic: Diagnostic): boolean {
    return diagnostic.range.start.line >= 0 && diagnostic.range.end.line >= 0;
}

const generatedVarRegex = /'\$\$_\w+(\.\$on)?'/;

function isNoFalsePositive(document: Document, tsDoc: SvelteDocumentSnapshot) {
    const text = document.getText();
    const usesPug = document.getLanguageAttribute('template') === 'pug';

    return (diagnostic: Diagnostic) => {
        if (
            [DiagnosticCode.MULTIPLE_PROPS_SAME_NAME, DiagnosticCode.DUPLICATE_IDENTIFIER].includes(
                diagnostic.code as number
            )
        ) {
            const node = tsDoc.svelteNodeAt(diagnostic.range.start);
            if (isAttributeName(node, 'Element') || isEventHandler(node, 'Element')) {
                return false;
            }
        }

        if (
            diagnostic.code === DiagnosticCode.DEPRECATED_SIGNATURE &&
            generatedVarRegex.test(diagnostic.message)
        ) {
            // Svelte 5: $on and constructor is deprecated, but we don't want to show this warning for generated code
            return false;
        }

        return (
            isNoUsedBeforeAssigned(diagnostic, text, tsDoc) &&
            (!usesPug || isNoPugFalsePositive(diagnostic, document))
        );
    };
}

/**
 * All diagnostics inside the template tag and the unused import/variable diagnostics
 * are marked as false positive.
 */
function isNoPugFalsePositive(diagnostic: Diagnostic, document: Document): boolean {
    return (
        !isRangeInTag(diagnostic.range, document.templateInfo) &&
        diagnostic.code !== DiagnosticCode.NEVER_READ &&
        diagnostic.code !== DiagnosticCode.ALL_IMPORTS_UNUSED
    );
}

/**
 * Variable used before being assigned, can happen when  you do `export let x`
 * without assigning a value in strict mode. Should not throw an error here
 * but on the component-user-side ("you did not set a required prop").
 */
function isNoUsedBeforeAssigned(
    diagnostic: Diagnostic,
    text: string,
    tsDoc: SvelteDocumentSnapshot
): boolean {
    if (diagnostic.code !== DiagnosticCode.USED_BEFORE_ASSIGNED) {
        return true;
    }

    return !tsDoc.hasProp(getTextInRange(diagnostic.range, text));
}

/**
 * Some diagnostics have JSX-specific or confusing nomenclature. Enhance/adjust them for more clarity.
 */
function adjustIfNecessary(diagnostic: Diagnostic, isSvelte5Plus: boolean): Diagnostic {
    if (
        diagnostic.code === DiagnosticCode.ARG_TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y &&
        diagnostic.message.includes('ConstructorOfATypedSvelteComponent')
    ) {
        return {
            ...diagnostic,
            message:
                diagnostic.message +
                '\n\nPossible causes:\n' +
                '- You use the instance type of a component where you should use the constructor type\n' +
                '- Type definitions are missing for this Svelte Component. ' +
                (isSvelte5Plus
                    ? ''
                    : 'If you are using Svelte 3.31+, use SvelteComponentTyped to add a definition:\n' +
                      '  import type { SvelteComponentTyped } from "svelte";\n' +
                      '  class ComponentName extends SvelteComponentTyped<{propertyName: string;}> {}')
        };
    }

    if (diagnostic.code === DiagnosticCode.MODIFIERS_CANNOT_APPEAR_HERE) {
        return {
            ...diagnostic,
            message:
                diagnostic.message +
                '\nIf this is a declare statement, move it into <script context="module">..</script>'
        };
    }

    return diagnostic;
}

/**
 * Due to source mapping, some ranges may be swapped: Start is end. Swap back in this case.
 */
function swapDiagRangeStartEndIfNecessary(diag: Diagnostic): Diagnostic {
    diag.range = swapRangeStartEndIfNecessary(diag.range);
    return diag;
}

const KIT_GENERATED_CODE_DIAGNOSTICS = new Set([2307, 2694, 2355]);

/**
 * Checks if diagnostic is not within a section that should be completely ignored
 * because it's purely generated.
 */
function isNotGenerated(text: string) {
    return (diagnostic: tsApiSync.Diagnostic) => {
        return !isInGeneratedCode(text, diagnostic.pos, diagnostic.end);
    };
}

function isUnusedReactiveStatementLabel(
    tsApiModule: typeof tsAst,
    project: tsApiSync.Project,
    diagnostic: tsApiSync.Diagnostic
) {
    if (diagnostic.code !== DiagnosticCode.UNUSED_LABEL) {
        return false;
    }

    const sourceFile = diagnostic.fileName && project.program.getSourceFile(diagnostic.fileName);
    if (!sourceFile) {
        return false;
    }
    const diagNode = findDiagnosticNode(tsApiModule, diagnostic, sourceFile);
    if (!diagNode) {
        return false;
    }

    // TS warning targets the identifier
    if (!tsApiModule.isIdentifier(diagNode)) {
        return false;
    }

    if (!diagNode.parent) {
        return false;
    }
    return isReactiveStatement(tsApiModule, diagNode.parent);
}

/**
 * Checks if diagnostics should be ignored because they report an unused expression* in
 * a reactive statement, and those actually have side effects in Svelte (hinting deps).
 *
 *     $: x, update()
 *
 * Only `let` (i.e. reactive) variables are ignored. For the others, new diagnostics are
 * emitted, centered on the (non reactive) identifiers in the initial warning.
 */
function resolveNoopsInReactiveStatements(
    tsAstModule: typeof tsAst,
    project: tsApiSync.Project,
    diagnostics: tsApiSync.Diagnostic[]
) {
    const notLet = (node: tsAst.Node) => {
        const declaration = project.checker.getSymbolAtLocation(node)?.valueDeclaration;
        if (!declaration || declaration.kind !== tsAstModule.SyntaxKind.VariableDeclaration) {
            return true;
        }

        const declarationNode = declaration.resolve(project);
        if (!declarationNode || !tsAstModule.isVariableDeclarationList(declarationNode.parent)) {
            return true;
        }
        return (declarationNode.parent.flags & tsAstModule.NodeFlags.Let) === 0;
    };

    const expandRemainingNoopWarnings = (
        diagnostic: tsApiSync.Diagnostic
    ): void | tsApiSync.Diagnostic[] => {
        const { code, fileName } = diagnostic;

        // guard: not target error
        const isNoopDiag = code === DiagnosticCode.NOOP_IN_COMMAS;
        if (!isNoopDiag) {
            return;
        }

        const sourceFile = fileName && project.program.getSourceFile(fileName);
        if (!sourceFile) {
            return;
        }
        const diagNode = findDiagnosticNode(tsAstModule, diagnostic, sourceFile);
        if (!diagNode) {
            return;
        }

        if (!isInReactiveStatement(tsAstModule, diagNode)) {
            return;
        }

        const copyWorker = copyDiagnosticAndChangeNode(tsAstModule, diagnostic, sourceFile);
        return (
            // for all identifiers in diagnostic node
            gatherIdentifiers(tsAstModule, diagNode)
                // ignore `let` (i.e. reactive) variables
                .filter(notLet)
                // and create targeted diagnostics just for the remaining ids
                .map(copyWorker)
        );
    };

    const expandedDiagnostics = passMap(diagnostics, expandRemainingNoopWarnings).flat();
    return expandedDiagnostics.length === diagnostics.length
        ? expandedDiagnostics
        : // This can generate duplicate diagnostics
          expandedDiagnostics.filter(dedupDiagnostics());
}

function dedupDiagnostics() {
    const hashDiagnostic = (diag: tsApiSync.Diagnostic) =>
        [diag.pos, diag.end, diag.category, diag.fileName, diag.code]
            .map((x) => JSON.stringify(x))
            .join(':');

    const known = new Set();

    return (diag: tsApiSync.Diagnostic) => {
        const key = hashDiagnostic(diag);
        if (known.has(key)) {
            return false;
        } else {
            known.add(key);
            return true;
        }
    };
}

function get$$PropsAliasForInfo(
    tsAstModule: typeof tsAst,
    tsApiModule: typeof tsApiSync,
    project: tsApiSync.Project,
    get$$PropsDefWithCache: () => ReturnType<typeof get$$PropsDef>,
    document: Document
) {
    if (!/type\s+\$\$Props[\s\n]+=/.test(document.getText())) {
        return;
    }

    const propsDef = get$$PropsDefWithCache();
    if (!propsDef || !tsAstModule.isTypeAliasDeclaration(propsDef)) {
        return;
    }

    const type = project.checker.getTypeAtLocation(propsDef.name);
    if (!type) {
        return;
    }

    // TS says symbol is always defined but it's not
    // TODO no API for getting the aliased symbol?
    // const rootSymbolName = (type.aliasSymbol ?? type.symbol)?.name;
    const rootSymbol = type.getSymbol();
    if (!rootSymbol) {
        return;
    }
    if (rootSymbol.flags & tsApiModule.SymbolFlags.TypeLiteral) {
        const node = rootSymbol.declarations?.[0]?.resolve(project);
        if (!node || !tsAstModule.isTypeAliasDeclaration(node.parent) || !node.parent.name) {
            return;
        }
        return [node.parent.name.text, propsDef] as const;
    }
    const rootSymbolName = type.getSymbol()?.name;
    if (!rootSymbolName) {
        return;
    }

    return [rootSymbolName, propsDef] as const;
}

function get$$PropsDef(
    tsAstModule: typeof tsAst,
    project: tsApiSync.Project,
    snapshot: SvelteDocumentSnapshot
) {
    const program = project.program;
    const sourceFile = program.getSourceFile(toVirtualPath(snapshot));
    if (!program || !sourceFile) {
        return undefined;
    }

    const renderFunction = sourceFile.statements.find(
        (statement): statement is tsAst.FunctionDeclaration =>
            tsAstModule.isFunctionDeclaration(statement) &&
            statement.name?.text === internalHelpers.renderName
    );
    return renderFunction?.body?.statements.find(
        (node): node is tsAst.TypeAliasDeclaration | tsAst.InterfaceDeclaration =>
            (tsAstModule.isTypeAliasDeclaration(node) ||
                tsAstModule.isInterfaceDeclaration(node)) &&
            node.name.text === '$$Props'
    );
}

function movePropsErrorRangeBackIfNecessary(
    tsAstModule: typeof tsAst,
    diagnostic: Diagnostic,
    snapshot: SvelteDocumentSnapshot,
    get$$PropsDefWithCache: () => ReturnType<typeof get$$PropsDef>,
    get$$PropsAliasForWithCache: () => ReturnType<typeof get$$PropsAliasForInfo>
): Range | undefined {
    const possibly$$PropsError = isAfterSvelte2TsxPropsReturn(
        snapshot.getFullText(),
        snapshot.offsetAt(diagnostic.range.start)
    );
    if (!possibly$$PropsError) {
        return;
    }

    if (diagnostic.message.includes('$$Props')) {
        const propsDef = get$$PropsDefWithCache();
        if (!propsDef) {
            return;
        }
        const generatedPropsStart = getStartOfNode(
            tsAstModule,
            propsDef.name,
            propsDef.getSourceFile()
        );
        const propsStart = snapshot.getOriginalPosition(snapshot.positionAt(generatedPropsStart));

        if (propsStart) {
            return {
                start: propsStart,
                end: { ...propsStart, character: propsStart.character + '$$Props'.length }
            };
        }

        return;
    }

    const aliasForInfo = get$$PropsAliasForWithCache();
    if (!aliasForInfo) {
        return;
    }

    const [aliasFor, propsDef] = aliasForInfo;
    if (diagnostic.message.includes(aliasFor)) {
        return mapRangeToOriginal(snapshot, {
            start: snapshot.positionAt(
                getStartOfNode(tsAstModule, propsDef.name, propsDef.getSourceFile())
            ),
            end: snapshot.positionAt(propsDef.name.end)
        });
    }
}

function expectedTransitionThirdArgument(
    tsAstModule: typeof tsAst,
    diagnostic: tsApiSync.Diagnostic,
    tsDoc: SvelteDocumentSnapshot,
    project: tsApiSync.Project
) {
    if (
        diagnostic.code !== DiagnosticCode.EXPECTED_N_ARGUMENTS ||
        !tsDoc.getText(0, diagnostic.pos).endsWith('__sveltets_2_ensureTransition(')
    ) {
        return false;
    }

    const sourceFile = diagnostic.fileName && project.program.getSourceFile(diagnostic.fileName);
    if (!sourceFile) {
        return false;
    }
    const node = findDiagnosticNode(tsAstModule, diagnostic, sourceFile);
    if (!node || !tsAstModule.isIdentifier(node)) {
        return false;
    }
    if (!node.parent || !tsAstModule.isCallExpression(node.parent)) {
        return false;
    }
    const callExpression = node.parent;
    const signature = callExpression && project.checker.getResolvedSignature(callExpression);

    if (!signature) {
        return false;
    }

    // TypeScript 7 rc and older nightly have parameters field instead of getParameters method
    const parameters: tsApiSync.Symbol[] =
        'getParameters' in signature ? signature.getParameters() : (signature as any).parameters;

    return (
        parameters?.filter((parameter) => !(parameter.flags & ts.SymbolFlags.Optional)).length === 3
    );
}
function getDiagnosticTag(tsDiag: tsApiSync.Diagnostic): DiagnosticTag[] | undefined {
    const tags: DiagnosticTag[] = [];
    if (tsDiag.reportsUnnecessary) {
        tags.push(DiagnosticTag.Unnecessary);
    }
    if (tsDiag.reportsDeprecated) {
        tags.push(DiagnosticTag.Deprecated);
    }
    return tags;
}
