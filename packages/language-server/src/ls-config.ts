import type { CompilerWarningsSettings } from '@sveltejs/diagnostics/svelte';
import type ts from 'typescript';
import { VSCodeEmmetConfig } from '@vscode/emmet-helper';
import { importPrettier } from './importPackage';
import { Document } from './lib/documents';
import { returnObjectIfHasKeys } from './utils';
import path from 'path';
import { EOL } from 'os';
import { FileMap } from './lib/documents/fileCollection';
import { ClientCapabilities } from 'vscode-languageserver-protocol';
import { defu } from 'defu';
import { TsLocals, tsLocals } from './plugins/typescript-go/localization';

// Values of TypeScript enums, inlined so that loading the config doesn't load TypeScript
// (the TypeScript 7 path of svelte-check uses the config, too)
const IndentStyleSmart = 2 as ts.IndentStyle.Smart;
const SemicolonPreferenceIgnore = 'ignore' as ts.SemicolonPreference.Ignore;
const SemicolonPreferenceInsert = 'insert' as ts.SemicolonPreference.Insert;
const SemicolonPreferenceRemove = 'remove' as ts.SemicolonPreference.Remove;
const ScriptKindTS = 3 as ts.ScriptKind.TS;
const ScriptKindTSX = 4 as ts.ScriptKind.TSX;

/**
 * Default config for the language server.
 */
const defaultLSConfig: LSConfig = {
    typescript: {
        enable: true,
        diagnostics: { enable: true },
        hover: { enable: true },
        completions: { enable: true },
        documentSymbols: { enable: true },
        codeActions: { enable: true },
        selectionRange: { enable: true },
        signatureHelp: { enable: true },
        semanticTokens: { enable: true },
        workspaceSymbols: { enable: true }
    },
    css: {
        enable: true,
        globals: '',
        diagnostics: { enable: true },
        hover: { enable: true },
        completions: { enable: true, emmet: true },
        documentColors: { enable: true },
        colorPresentations: { enable: true },
        documentSymbols: { enable: true },
        selectionRange: { enable: true }
    },
    html: {
        enable: true,
        hover: { enable: true },
        completions: { enable: true, emmet: true },
        tagComplete: { enable: true },
        documentSymbols: { enable: true },
        linkedEditing: { enable: true }
    },
    svelte: {
        enable: true,
        compilerWarnings: {},
        diagnostics: { enable: true },
        rename: { enable: true },
        format: {
            enable: true,
            config: {
                svelteSortOrder: 'options-scripts-markup-styles',
                svelteStrictMode: false,
                svelteAllowShorthand: true,
                svelteBracketNewLine: true,
                svelteIndentScriptAndStyle: true,
                printWidth: 80,
                singleQuote: false
            }
        },
        completions: { enable: true },
        hover: { enable: true },
        codeActions: { enable: true },
        selectionRange: { enable: true },
        runesLegacyModeCodeLens: { enable: true },
        defaultScriptLanguage: 'none'
    }
};

/**
 * Representation of the language server config.
 * Should be kept in sync with infos in `packages/svelte-vscode/package.json`.
 */
export interface LSConfig {
    typescript: LSTypescriptConfig;
    css: LSCSSConfig;
    html: LSHTMLConfig;
    svelte: LSSvelteConfig;
}

export interface LSTypescriptConfig {
    enable: boolean;
    diagnostics: {
        enable: boolean;
    };
    hover: {
        enable: boolean;
    };
    documentSymbols: {
        enable: boolean;
    };
    completions: {
        enable: boolean;
    };
    codeActions: {
        enable: boolean;
    };
    selectionRange: {
        enable: boolean;
    };
    signatureHelp: {
        enable: boolean;
    };
    semanticTokens: {
        enable: boolean;
    };
    workspaceSymbols: {
        enable: boolean;
    };
}

export interface LSCSSConfig {
    enable: boolean;
    globals: string;
    diagnostics: {
        enable: boolean;
    };
    hover: {
        enable: boolean;
    };
    completions: {
        enable: boolean;
        emmet: boolean;
    };
    documentColors: {
        enable: boolean;
    };
    colorPresentations: {
        enable: boolean;
    };
    documentSymbols: {
        enable: boolean;
    };
    selectionRange: {
        enable: boolean;
    };
}

export interface LSHTMLConfig {
    enable: boolean;
    hover: {
        enable: boolean;
    };
    completions: {
        enable: boolean;
        emmet: boolean;
    };
    tagComplete: {
        enable: boolean;
    };
    documentSymbols: {
        enable: boolean;
    };
    linkedEditing: {
        enable: boolean;
    };
}

export type { CompilerWarningsSettings } from '@sveltejs/diagnostics/svelte';

export interface LSSvelteConfig {
    enable: boolean;
    compilerWarnings: CompilerWarningsSettings;
    diagnostics: {
        enable: boolean;
    };
    format: {
        enable: boolean;
        config: {
            svelteSortOrder: string;
            svelteStrictMode: boolean;
            svelteAllowShorthand: boolean;
            svelteBracketNewLine: boolean;
            svelteIndentScriptAndStyle: boolean;
            printWidth: number;
            singleQuote: boolean;
        };
    };
    rename: {
        enable: boolean;
    };
    completions: {
        enable: boolean;
    };
    hover: {
        enable: boolean;
    };
    codeActions: {
        enable: boolean;
    };
    selectionRange: {
        enable: boolean;
    };
    runesLegacyModeCodeLens: { enable: boolean };
    defaultScriptLanguage: 'none' | 'ts';
}

/**
 * A subset of the JS/TS VS Code settings which
 * are transformed to ts.UserPreferences.
 * It may not be available in other IDEs, that's why the keys are optional.
 */
export interface TSUserConfig {
    preferences?: TsUserPreferencesConfig;
    suggest?: TSSuggestConfig;
    format?: TsFormatConfig;
    inlayHints?: TsInlayHintsConfig;
    referencesCodeLens?: TsReferenceCodeLensConfig;
    implementationsCodeLens?: TsImplementationCodeLensConfig;
    workspaceSymbols?: TsWorkspaceSymbolsConfig;
}

interface TsJsSharedConfig {
    hover?: { maximumLength?: number };
    locale?: string | undefined;
}

/**
 * A subset of the JS/TS VS Code settings which
 * are transformed to ts.UserPreferences.
 */
export interface TsUserPreferencesConfig {
    importModuleSpecifier: ts.UserPreferences['importModuleSpecifierPreference'];
    importModuleSpecifierEnding: ts.UserPreferences['importModuleSpecifierEnding'];
    quoteStyle: ts.UserPreferences['quotePreference'];
    autoImportFileExcludePatterns: ts.UserPreferences['autoImportFileExcludePatterns'];

    /**
     * only in typescript config
     */
    includePackageJsonAutoImports?: ts.UserPreferences['includePackageJsonAutoImports'];

    preferTypeOnlyAutoImports?: ts.UserPreferences['preferTypeOnlyAutoImports'];

    autoImportSpecifierExcludeRegexes?: string[];

    organizeImports?: TsOrganizeImportPreferencesConfig;
}

interface TsOrganizeImportPreferencesConfig {
    accentCollation: ts.UserPreferences['organizeImportsAccentCollation'];
    caseFirst: ts.UserPreferences['organizeImportsCaseFirst'] | 'default';
    caseSensitivity: ts.UserPreferences['organizeImportsIgnoreCase'];
    collation: ts.UserPreferences['organizeImportsCollation'];
    locale: ts.UserPreferences['organizeImportsLocale'];
    numericCollation: ts.UserPreferences['organizeImportsNumericCollation'];
    typeOrder: ts.UserPreferences['organizeImportsTypeOrder'] | 'auto';
}

/**
 * A subset of the JS/TS VS Code settings which
 * are transformed to ts.UserPreferences.
 */
export interface TSSuggestConfig {
    autoImports: ts.UserPreferences['includeCompletionsForModuleExports'];
    includeAutomaticOptionalChainCompletions: boolean | undefined;
    includeCompletionsForImportStatements: boolean | undefined;
    classMemberSnippets: { enabled: boolean } | undefined;
    objectLiteralMethodSnippets: { enabled: boolean } | undefined;
    includeCompletionsWithSnippetText: boolean | undefined;
}

export type TsFormatConfig = Omit<
    ts.FormatCodeSettings,
    'indentMultiLineObjectLiteralBeginningOnBlankLine' | keyof ts.EditorSettings
>;
export interface TsInlayHintsConfig {
    enumMemberValues: { enabled: boolean } | undefined;
    functionLikeReturnTypes: { enabled: boolean } | undefined;
    parameterNames:
        | {
              enabled: ts.UserPreferences['includeInlayParameterNameHints'];
              suppressWhenArgumentMatchesName: boolean;
          }
        | undefined;
    parameterTypes: { enabled: boolean } | undefined;
    propertyDeclarationTypes: { enabled: boolean } | undefined;
    variableTypes: { enabled: boolean; suppressWhenTypeMatchesName: boolean } | undefined;
}

export interface TsReferenceCodeLensConfig {
    showOnAllFunctions?: boolean | undefined;
    enabled: boolean;
}

export interface TsImplementationCodeLensConfig {
    enabled: boolean;
    showOnInterfaceMethods?: boolean | undefined;
}

export interface TsWorkspaceSymbolsConfig {
    excludeLibrarySymbols?: boolean;
}

export type TsUserConfigLang = 'typescript' | 'javascript';

interface TsUserConfigLangMap {
    typescript?: TSUserConfig;
    javascript?: TSUserConfig;
    'js/ts'?: TsJsSharedConfig;
}

/**
 * The config as the vscode-css-languageservice understands it
 */
export interface CssConfig {
    validate?: boolean;
    lint?: any;
    completion?: any;
    hover?: any;
}

/**
 * The config as the vscode-html-languageservice understands it
 */
export interface HTMLConfig {
    customData?: string[];
}

type DeepPartial<T> = T extends CompilerWarningsSettings
    ? T
    : {
          [P in keyof T]?: DeepPartial<T[P]>;
      };

export class LSConfigManager {
    private config: LSConfig = defaultLSConfig;
    private listeners: Array<(config: LSConfigManager) => void> = [];
    private tsUserPreferences: Record<TsUserConfigLang, ts.UserPreferences> = {
        // populate default with _updateTsUserPreferences
        typescript: {},
        javascript: {}
    };
    private rawTsUserConfig: Record<TsUserConfigLang, TSUserConfig> = {
        typescript: {},
        javascript: {}
    };

    private resolvedAutoImportExcludeCache = new FileMap<string[]>();
    private tsFormatCodeOptions: Record<TsUserConfigLang, ts.FormatCodeSettings> = {
        typescript: this.getDefaultFormatCodeOptions(),
        javascript: this.getDefaultFormatCodeOptions()
    };
    private prettierConfig: any = {};
    private emmetConfig: VSCodeEmmetConfig = {};
    private cssConfig: CssConfig | undefined;
    private scssConfig: CssConfig | undefined;
    private lessConfig: CssConfig | undefined;
    private htmlConfig: HTMLConfig | undefined;
    private isTrusted = true;
    private clientCapabilities: ClientCapabilities | undefined;
    private clientLocale: string | undefined;
    private tsLocale: TsLocals = '';

    constructor() {
        this._updateTsUserPreferences('javascript', {});
        this._updateTsUserPreferences('typescript', {});
    }

    /**
     * Updates config.
     */
    update(config: DeepPartial<LSConfig> | undefined): void {
        // Ideally we shouldn't need the merge here because all updates should be valid and complete configs.
        // But since those configs come from the client they might be out of sync with the valid config:
        // We might at some point in the future forget to sync config settings in all packages after updating the config.
        this.config = defu(config, this.config, defaultLSConfig);
        // Merge will keep arrays/objects if the new one is empty/has less entries,
        // therefore we need some extra checks if there are new settings
        if (config?.svelte?.compilerWarnings) {
            this.config.svelte.compilerWarnings = config.svelte.compilerWarnings;
        }

        this.notifyListeners();
    }

    /**
     * Whether or not specified config is enabled
     * @param key a string which is a path. Example: 'svelte.diagnostics.enable'.
     */
    enabled(key: string): boolean {
        return !!this.get(key);
    }

    /**
     * Get specific config
     * @param key a string which is a path. Example: 'svelte.diagnostics.enable'.
     */
    get<T>(key: string): T {
        // @ts-expect-error we know it works within expectations
        return key.split('.').reduce((acc, s) => (acc ? acc[s] : undefined), this.config);
    }

    /**
     * Get the whole config
     */
    getConfig(): Readonly<LSConfig> {
        return this.config;
    }

    /**
     * Register a listener which is invoked when the config changed.
     */
    onChange(callback: (config: LSConfigManager) => void): void {
        this.listeners.push(callback);
    }

    updateEmmetConfig(config: VSCodeEmmetConfig): void {
        this.emmetConfig = config || {};
        this.notifyListeners();
    }

    getEmmetConfig(): VSCodeEmmetConfig & {
        extensionsPath?: string[];
    } {
        return this.emmetConfig;
    }

    updatePrettierConfig(config: any): void {
        this.prettierConfig = config || {};
        this.notifyListeners();
    }

    getPrettierConfig(): any {
        return this.prettierConfig;
    }

    getPrettierConfigLoadingOptions() {
        return {
            editorconfig: this.prettierConfig?.useEditorConfig ?? true
        };
    }

    /**
     * Returns a merged Prettier config following these rules:
     * - If `prettierFromFileConfig` exists, that one is returned
     * - Else the Svelte extension's Prettier config is used as a starting point,
     *   and overridden by a possible Prettier config from the Prettier extension,
     *   or, if that doesn't exist, a possible fallback override.
     */
    getMergedPrettierConfig(
        prettierFromFileConfig: any,
        overridesWhenNoPrettierConfig: any = {}
    ): any {
        return (
            returnObjectIfHasKeys(prettierFromFileConfig) ||
            defu(
                returnObjectIfHasKeys(this.getPrettierConfig()) ||
                    overridesWhenNoPrettierConfig ||
                    {},
                this.get('svelte.format.config') as any
            )
        );
    }

    updateTsJsUserPreferences(config: TsUserConfigLangMap): void {
        const shared = config['js/ts'];
        (['typescript', 'javascript'] as const).forEach((lang) => {
            if (config[lang]) {
                this._updateTsUserPreferences(lang, config[lang], shared);
                this.rawTsUserConfig[lang] = config[lang];
            }
        });
        this.updateTsLocale(config['js/ts']?.locale);
        this.notifyListeners();
        this.resolvedAutoImportExcludeCache.clear();
    }

    private updateTsLocale(localeConfig: string | undefined): void {
        let locale =
            localeConfig === 'auto' ? this.clientLocale : localeConfig || this.clientLocale;

        if (!locale || locale === 'en') {
            this.tsLocale = '';
            return;
        }
        const parsed = new Intl.Locale(locale);
        // ignore script subtag
        const normalized = parsed.language + '-' + parsed.region;
        if (tsLocals.includes(normalized as TsLocals)) {
            this.tsLocale = normalized as TsLocals;
            return;
        }

        const withoutRegion = parsed.language + '-';
        const fallback = tsLocals.find((loc) => loc.startsWith(withoutRegion));
        if (fallback) {
            this.tsLocale = fallback as TsLocals;
            return;
        }

        this.tsLocale = '';
    }

    getTsLocale(): TsLocals {
        return this.tsLocale;
    }

    /**
     * Whether or not the current workspace can be trusted.
     * If not, certain operations should be disabled.
     */
    getIsTrusted(): boolean {
        return this.isTrusted;
    }

    updateIsTrusted(isTrusted: boolean): void {
        this.isTrusted = isTrusted;
        this.notifyListeners();
    }

    private _updateTsUserPreferences(
        lang: TsUserConfigLang,
        config: TSUserConfig,
        shared?: TsJsSharedConfig
    ) {
        const { inlayHints } = config;

        this.tsUserPreferences[lang] = {
            ...this.tsUserPreferences[lang],
            importModuleSpecifierPreference: config.preferences?.importModuleSpecifier,
            importModuleSpecifierEnding: config.preferences?.importModuleSpecifierEnding,
            includePackageJsonAutoImports: config.preferences?.includePackageJsonAutoImports,
            quotePreference: config.preferences?.quoteStyle,
            includeCompletionsForModuleExports: config.suggest?.autoImports ?? true,
            includeCompletionsForImportStatements:
                config.suggest?.includeCompletionsForImportStatements ?? true,
            includeAutomaticOptionalChainCompletions:
                config.suggest?.includeAutomaticOptionalChainCompletions ?? true,
            includeCompletionsWithInsertText: true,
            autoImportFileExcludePatterns: config.preferences?.autoImportFileExcludePatterns,
            useLabelDetailsInCompletionEntries: true,
            includeCompletionsWithSnippetText:
                config.suggest?.includeCompletionsWithSnippetText ?? true,
            includeCompletionsWithClassMemberSnippets:
                config.suggest?.classMemberSnippets?.enabled ?? true,
            includeCompletionsWithObjectLiteralMethodSnippets:
                config.suggest?.objectLiteralMethodSnippets?.enabled ?? true,
            preferTypeOnlyAutoImports: config.preferences?.preferTypeOnlyAutoImports,
            maximumHoverLength: shared?.hover?.maximumLength,

            // Although we don't support incompletion cache.
            // But this will make ts resolve the module specifier more aggressively
            // Which also makes the completion label detail show up in more cases
            allowIncompleteCompletions: true,

            includeInlayEnumMemberValueHints: inlayHints?.enumMemberValues?.enabled,
            includeInlayFunctionLikeReturnTypeHints: inlayHints?.functionLikeReturnTypes?.enabled,
            includeInlayParameterNameHints: inlayHints?.parameterNames?.enabled,
            includeInlayParameterNameHintsWhenArgumentMatchesName:
                inlayHints?.parameterNames?.suppressWhenArgumentMatchesName === false,
            includeInlayFunctionParameterTypeHints: inlayHints?.parameterTypes?.enabled,
            includeInlayVariableTypeHints: inlayHints?.variableTypes?.enabled,
            includeInlayPropertyDeclarationTypeHints: inlayHints?.propertyDeclarationTypes?.enabled,
            includeInlayVariableTypeHintsWhenTypeMatchesName:
                inlayHints?.variableTypes?.suppressWhenTypeMatchesName === false,
            interactiveInlayHints: true,

            autoImportSpecifierExcludeRegexes:
                config.preferences?.autoImportSpecifierExcludeRegexes,

            organizeImportsAccentCollation: config.preferences?.organizeImports?.accentCollation,
            organizeImportsCollation: config.preferences?.organizeImports?.collation,
            organizeImportsCaseFirst: this.withDefaultAsUndefined(
                config.preferences?.organizeImports?.caseFirst,
                'default'
            ),
            organizeImportsIgnoreCase: this.withDefaultAsUndefined(
                config.preferences?.organizeImports?.caseSensitivity,
                'auto'
            ),
            organizeImportsLocale: config.preferences?.organizeImports?.locale,
            organizeImportsNumericCollation: config.preferences?.organizeImports?.numericCollation,
            organizeImportsTypeOrder: this.withDefaultAsUndefined(
                config.preferences?.organizeImports?.typeOrder,
                'auto'
            ),

            excludeLibrarySymbolsInNavTo: config.workspaceSymbols?.excludeLibrarySymbols ?? true
        };
    }

    private withDefaultAsUndefined<T, O extends T>(value: T, def: O): Exclude<T, O> | undefined {
        return value === def ? undefined : (value as Exclude<T, O>);
    }

    getTsUserPreferences(
        lang: TsUserConfigLang,
        normalizedWorkspacePath: string | null
    ): ts.UserPreferences {
        const userPreferences = this.tsUserPreferences[lang];

        if (!normalizedWorkspacePath || !userPreferences.autoImportFileExcludePatterns) {
            return userPreferences;
        }

        let autoImportFileExcludePatterns =
            this.resolvedAutoImportExcludeCache.get(normalizedWorkspacePath);

        if (!autoImportFileExcludePatterns) {
            // Only used by the TypeScript 6 language service, which has TypeScript loaded already.
            // A lazy require, so that loading the config doesn't load TypeScript.
            const { version: tsVersion }: typeof ts = require('typescript');
            const version = tsVersion.split('.');
            const major = parseInt(version[0]);
            const minor = parseInt(version[1]);

            const gte5_4 = major > 5 || (major === 5 && minor >= 4);
            autoImportFileExcludePatterns = userPreferences.autoImportFileExcludePatterns.map(
                (p) => {
                    // Normalization rules: https://github.com/microsoft/TypeScript/pull/49578
                    const slashNormalized = p.replace(/\\/g, '/');
                    const isRelative = /^\.\.?($|\/)/.test(slashNormalized);
                    if (path.isAbsolute(p)) {
                        return p;
                    }

                    // https://github.com/microsoft/vscode/pull/202762
                    // ts 5.4+ supports leading wildcards
                    const wildcardPrefix = gte5_4 ? '' : path.parse(normalizedWorkspacePath).root;
                    return p.startsWith('*')
                        ? wildcardPrefix + slashNormalized
                        : isRelative
                          ? path.join(normalizedWorkspacePath, p)
                          : wildcardPrefix + '**/' + slashNormalized;
                }
            );
            this.resolvedAutoImportExcludeCache.set(
                normalizedWorkspacePath,
                autoImportFileExcludePatterns
            );
        }

        return {
            ...userPreferences,
            autoImportFileExcludePatterns
        };
    }

    getClientTsUserConfig(lang: TsUserConfigLang): TSUserConfig {
        return this.rawTsUserConfig[lang];
    }

    updateCssConfig(config: CssConfig | undefined): void {
        this.cssConfig = config;
        this.notifyListeners();
    }

    getCssConfig(): CssConfig | undefined {
        return this.cssConfig;
    }

    updateScssConfig(config: CssConfig | undefined): void {
        this.scssConfig = config;
        this.notifyListeners();
    }

    getScssConfig(): CssConfig | undefined {
        return this.scssConfig;
    }

    updateLessConfig(config: CssConfig | undefined): void {
        this.lessConfig = config;
        this.notifyListeners();
    }

    getLessConfig(): CssConfig | undefined {
        return this.lessConfig;
    }

    updateHTMLConfig(config: HTMLConfig | undefined): void {
        this.htmlConfig = config;
        this.notifyListeners();
    }

    getHTMLConfig(): HTMLConfig | undefined {
        return this.htmlConfig;
    }

    updateTsJsFormateConfig(config: TsUserConfigLangMap): void {
        (['typescript', 'javascript'] as const).forEach((lang) => {
            if (config[lang]) {
                this._updateTsFormatConfig(lang, config[lang]);
            }
        });
        this.notifyListeners();
    }

    private getDefaultFormatCodeOptions(): ts.FormatCodeSettings {
        // https://github.com/microsoft/TypeScript/blob/394f51aeed80788dca72c6f6a90d1d27886b6972/src/services/types.ts#L1014
        return {
            indentSize: 4,
            tabSize: 4,
            convertTabsToSpaces: true,
            indentStyle: IndentStyleSmart,
            insertSpaceAfterConstructor: false,
            insertSpaceAfterCommaDelimiter: true,
            insertSpaceAfterSemicolonInForStatements: true,
            insertSpaceBeforeAndAfterBinaryOperators: true,
            insertSpaceAfterKeywordsInControlFlowStatements: true,
            insertSpaceAfterOpeningAndBeforeClosingNonemptyParenthesis: false,
            insertSpaceAfterOpeningAndBeforeClosingNonemptyBrackets: false,
            insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
            insertSpaceAfterOpeningAndBeforeClosingTemplateStringBraces: false,
            insertSpaceAfterOpeningAndBeforeClosingJsxExpressionBraces: false,
            insertSpaceBeforeFunctionParenthesis: false,
            placeOpenBraceOnNewLineForFunctions: false,
            placeOpenBraceOnNewLineForControlBlocks: false,
            trimTrailingWhitespace: true,
            semicolons: SemicolonPreferenceIgnore,

            // Override TypeScript's default because VSCode default to true
            // Also this matches the style of prettier
            insertSpaceAfterFunctionKeywordForAnonymousFunctions: true
        };
    }

    private _updateTsFormatConfig(lang: TsUserConfigLang, config: TSUserConfig) {
        this.tsFormatCodeOptions[lang] = {
            ...this.tsFormatCodeOptions[lang],
            ...(config.format ?? {})
        };
    }

    async getFormatCodeSettingsForFile(
        document: Document,
        scriptKind: ts.ScriptKind
    ): Promise<ts.FormatCodeSettings> {
        const filePath = document.getFilePath();
        const configLang =
            scriptKind === ScriptKindTS || scriptKind === ScriptKindTSX
                ? 'typescript'
                : 'javascript';

        const tsFormatCodeOptions = this.tsFormatCodeOptions[configLang];

        if (!filePath) {
            return tsFormatCodeOptions;
        }

        const prettierConfig = this.getMergedPrettierConfig(
            // Resolving even a JSON config can load workspace code through shared configs.
            this.getIsTrusted()
                ? await importPrettier(filePath).resolveConfig(
                      filePath,
                      this.getPrettierConfigLoadingOptions()
                  )
                : null
        );
        const useSemicolons = prettierConfig.semi ?? true;
        const documentUseLf =
            document.getText().includes('\n') && !document.getText().includes('\r\n');

        const indentSize =
            (typeof prettierConfig.tabWidth === 'number' ? prettierConfig.tabWidth : null) ??
            tsFormatCodeOptions.tabSize;

        return {
            ...tsFormatCodeOptions,

            newLineCharacter: documentUseLf ? '\n' : EOL,
            baseIndentSize: prettierConfig.svelteIndentScriptAndStyle === false ? 0 : indentSize,
            indentSize,
            convertTabsToSpaces: !prettierConfig.useTabs,
            semicolons: useSemicolons ? SemicolonPreferenceInsert : SemicolonPreferenceRemove,
            tabSize: indentSize
        };
    }

    private scheduledUpdate: NodeJS.Timeout | undefined;
    private notifyListeners() {
        if (this.scheduledUpdate) {
            clearTimeout(this.scheduledUpdate);
        }
        this.scheduledUpdate = setTimeout(() => {
            this.scheduledUpdate = undefined;
            this.listeners.forEach((listener) => listener(this));
        });
    }

    updateClientCapabilities(clientCapabilities: ClientCapabilities) {
        this.clientCapabilities = clientCapabilities;
        this.notifyListeners();
    }

    setClientLocale(clientLocale: string | undefined) {
        this.clientLocale = clientLocale;
    }

    getClientCapabilities() {
        return this.clientCapabilities;
    }
}
