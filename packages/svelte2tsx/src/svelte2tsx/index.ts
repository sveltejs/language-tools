import MagicString from 'magic-string';
import type { Node } from 'estree-walker';
import { convertHtmlxToJsx, TemplateProcessResult } from '../htmlxtojsx_v2';
import { getTopLevelScriptTags, parseHtmlx } from '../utils/htmlxparser';
import { SpanMapGenerator } from '../utils/spanMap';
import { addComponentExport } from './addComponentExport';
import { createRenderFunction } from './createRenderFunction';
import { ExportedNames } from './nodes/ExportedNames';
import { Generics } from './nodes/Generics';
import { ImplicitStoreValues } from './nodes/ImplicitStoreValues';
import { processInstanceScriptContent } from './processInstanceScriptContent';
import { createModuleAst, ModuleAst, processModuleScriptTag } from './processModuleScriptTag';
import path from 'path';
import { parse, VERSION } from 'svelte/compiler';
import {
    createGenericsParseRequest,
    createScriptParseRequest,
    getGenericsAttr,
    getTopLevelImports,
    type ScriptParseRequest
} from './utils/tsAst';
import { RewriteExternalImportsOptions } from '../helpers/rewriteExternalImports';
import { extractTsCheckComment } from './nodes/directiveComment';
import type { TsFacade } from '../facade';

export type { ScriptParseRequest };

function processSvelteTemplate(
    ts: TsFacade,
    str: MagicString,
    parse: typeof import('svelte/compiler').parse,
    options: {
        emitOnTemplateError?: boolean;
        namespace?: string;
        accessors?: boolean;
        mode?: 'ts' | 'dts';
        typingsNamespace?: string;
        svelte5Plus: boolean;
        emitJsDoc?: boolean;
        isTsFile?: boolean | 'infer';
        rewriteExternalImports?: RewriteExternalImportsOptions;
        spanMapGenerator?: SpanMapGenerator | undefined;
        isolatedDeclarations?: boolean;
    }
): TemplateProcessResult & { isTsFile: boolean } {
    const { htmlxAst, tags } = parseHtmlx(str.original, parse, options);
    const topLevelScripts = getTopLevelScriptTags(htmlxAst, tags);
    const isTsFile =
        options.isTsFile === 'infer'
            ? topLevelScripts.length === 0
                ? Boolean(options.isolatedDeclarations)
                : topLevelScripts.some((tag) =>
                      tag.attributes?.some(
                          (attribute: Node) =>
                              attribute.name === 'lang' &&
                              (attribute.value?.[0]?.raw === 'ts' ||
                                  attribute.value?.[0]?.raw === 'typescript')
                      )
                  )
            : (options.isTsFile ?? false);
    return {
        ...convertHtmlxToJsx(ts, str, htmlxAst, tags, { ...options, isTsFile }),
        isTsFile
    };
}

function collectScriptParseRequests(
    ts: TsFacade,
    htmlx: string,
    moduleScriptTag: Node | undefined,
    scriptTag: Node | undefined
): ScriptParseRequest[] {
    const requests: ScriptParseRequest[] = [];
    const addTag = (tag: Node, isModule: boolean) => {
        requests.push(createScriptParseRequest(ts, htmlx, tag, isModule));
        const generics = getGenericsAttr(tag)?.value?.[0]?.raw as string | undefined;
        if (generics) {
            requests.push(createGenericsParseRequest(generics));
        }
    };
    if (moduleScriptTag) {
        addTag(moduleScriptTag, true);
    }
    if (scriptTag) {
        addTag(scriptTag, false);
    }
    return requests;
}

export interface Svelte2TsxOptions {
    /**
     * The TypeScript API svelte2tsx parses the scripts with.
     * Required here; the entry points (`svelte2tsx`, `svelte2tsx/tsgo`) provide a default.
     */
    typescript?: TsFacade;
    parse?: typeof import('svelte/compiler').parse;
    version?: string;
    filename?: string;
    /** Infer from top-level script lang attributes with 'infer'; otherwise defaults to false. */
    isTsFile?: boolean | 'infer';
    emitOnTemplateError?: boolean;
    namespace?: string;
    mode?: 'ts' | 'dts';
    accessors?: boolean;
    typingsNamespace?: string;
    noSvelteComponentTyped?: boolean;
    /**
     * If true, emits JSDoc annotations for types in JS files instead of TypeScript syntax.
     * This is useful for svelte-check's incremental mode where the output needs to be
     * valid JS that tsc can process without errors.
     */
    emitJsDoc?: boolean;
    rewriteExternalImports?: {
        workspacePath: string;
        generatedPath: string;
    };
    shimPaths?: string[];
    generateSpanMapping?: boolean;
    isolatedDeclarations?: boolean;
}

type Svelte2TsxResult =
    ReturnType<typeof svelte2tsxSteps> extends Generator<any, infer R, any> ? R : never;

export function svelte2tsx(svelte: string, options: Svelte2TsxOptions): Svelte2TsxResult {
    const steps = svelte2tsxSteps(svelte, options);
    let step = steps.next();
    while (!step.done) {
        step = steps.next();
    }
    return step.value as Svelte2TsxResult;
}

/**
 * Generator version of `svelte2tsx` with a single pause right before script processing (only when
 * the component has a `<script>` tag): yields a thunk returning the script parse requests and
 * accepts an optional replacement `TsFacade` (serving pre-parsed ASTs from a batch).
 */
export function* svelte2tsxSteps(svelte: string, options: Svelte2TsxOptions) {
    let ts = options.typescript;
    if (!ts) {
        throw new Error('svelte2tsx: no TypeScript implementation (`typescript` option) given');
    }
    options.mode = options.mode || 'ts';
    options.version = options.version || VERSION;

    const str = new MagicString(svelte);
    const spanMapGenerator = options.generateSpanMapping
        ? new SpanMapGenerator(svelte, { declarationMode: options.mode === 'dts' })
        : undefined;

    const rewriteExternalImportsOptions: RewriteExternalImportsOptions | undefined =
        options.rewriteExternalImports && options.filename
            ? {
                  sourcePath: options.filename,
                  generatedPath: options.rewriteExternalImports.generatedPath,
                  workspacePath: options.rewriteExternalImports.workspacePath
              }
            : undefined;
    const basename = path.basename(options.filename || '');
    const svelte5Plus = Number(options.version![0]) > 4;
    const emitJsDoc = options?.emitJsDoc ?? false;

    // process the htmlx as a svelte template
    let {
        isTsFile,
        htmlAst,
        moduleScriptTag,
        scriptTag,
        rootSnippets,
        slots,
        uses$$props,
        uses$$slots,
        uses$$restProps,
        events,
        componentDocumentation,
        resolvedStores,
        usesAccessors,
        isRunes
    } = processSvelteTemplate(ts, str, options.parse || parse, {
        ...options,
        svelte5Plus,
        rewriteExternalImports: rewriteExternalImportsOptions,
        spanMapGenerator
    });

    if (moduleScriptTag || scriptTag) {
        const scriptTs = (yield () =>
            collectScriptParseRequests(ts, str.original, moduleScriptTag, scriptTag)) as
            | TsFacade
            | undefined;
        if (scriptTs) {
            ts = scriptTs;
        }
    }

    /* Rearrange the script tags so that module is first, and instance second followed finally by the template
     * This is a bit convoluted due to some trouble I had with magic string. A simple str.move(start,end,0) for each script wasn't enough
     * since if the module script was already at 0, it wouldn't move (which is fine) but would mean the order would be swapped when the script tag tried to move to 0
     * In this case we instead have to move it to moduleScriptTag.end. We track the location for the script move in the MoveInstanceScriptTarget var
     */
    let instanceScriptTarget = 0;

    let moduleAst: ModuleAst | undefined;
    let moduleStoreValues: ImplicitStoreValues | undefined;

    if (moduleScriptTag) {
        moduleAst = createModuleAst(ts, str, moduleScriptTag);

        if (moduleScriptTag.start != 0) {
            //move our module tag to the top
            str.move(moduleScriptTag.start, moduleScriptTag.end, 0);
        } else {
            //since our module script was already at position 0, we need to move our instance script tag to the end of it.
            instanceScriptTarget = moduleScriptTag.end;
        }

        moduleStoreValues = new ImplicitStoreValues(
            ts,
            resolvedStores,
            scriptTag?.content.start ?? instanceScriptTarget,
            svelte5Plus,
            /* isModuleScope */ true,
            spanMapGenerator
        );
    }

    const renderFunctionStart = scriptTag
        ? str.original.lastIndexOf('>', scriptTag.content.start) + 1
        : instanceScriptTarget;
    const implicitStoreValues = new ImplicitStoreValues(
        ts,
        resolvedStores,
        renderFunctionStart,
        svelte5Plus,
        /* isModuleScope */ false,
        spanMapGenerator
    );
    //move the instance script and process the content
    let exportedNames = new ExportedNames(
        ts,
        str,
        0,
        basename,
        isTsFile,
        svelte5Plus,
        isRunes,
        emitJsDoc
    );
    let generics = new Generics(ts, str, 0, { attributes: [] } as any);
    let uses$$SlotsInterface = false;
    let hasTopLevelAwait = false;
    if (scriptTag) {
        //ensure it is between the module script and the rest of the template (the variables need to be declared before the jsx template)
        if (scriptTag.start != instanceScriptTarget) {
            str.move(scriptTag.start, scriptTag.end, instanceScriptTarget);
        }
        const res = processInstanceScriptContent(
            ts,
            str,
            scriptTag,
            events,
            implicitStoreValues,
            options.mode,
            moduleAst,
            isTsFile,
            basename,
            svelte5Plus,
            isRunes,
            emitJsDoc,
            moduleStoreValues,
            rewriteExternalImportsOptions,
            spanMapGenerator
        );
        uses$$props = uses$$props || res.uses$$props;
        uses$$restProps = uses$$restProps || res.uses$$restProps;
        uses$$slots = uses$$slots || res.uses$$slots;

        ({ exportedNames, events, generics, uses$$SlotsInterface, hasTopLevelAwait } = res);
    }

    exportedNames.usesAccessors = usesAccessors;
    if (svelte5Plus) {
        exportedNames.checkGlobalsForRunes(implicitStoreValues.getGlobals());
        if (hasTopLevelAwait) {
            exportedNames.enterRunesMode();
        }
    }

    //wrap the script tag and template content in a function returning the slot and exports
    createRenderFunction({
        str,
        scriptTag,
        scriptDestination: instanceScriptTarget,
        slots,
        events,
        exportedNames,
        uses$$props,
        uses$$restProps,
        uses$$slots,
        uses$$SlotsInterface,
        generics,
        hasTopLevelAwait,
        svelte5Plus,
        isTsFile,
        mode: options.mode,
        emitJsDoc
    });

    // we need to process the module script after the instance script has moved otherwise we get warnings about moving edited items
    if (moduleScriptTag) {
        if (!scriptTag) {
            moduleAst.tsAst.forEachChild((node) =>
                moduleStoreValues?.analyzeModuleScriptNode(node)
            );
            moduleStoreValues?.modifyCode(moduleAst.astOffset, str);
        }
        processModuleScriptTag(ts, str, moduleScriptTag, moduleAst, rewriteExternalImportsOptions);
        if (!scriptTag) {
            moduleAst.tsAst.forEachChild((node) =>
                exportedNames.hoistableInterfaces.analyzeModuleScriptNode(node)
            );
        }

        if (rootSnippets.length > 0) {
            // Only emitted store subscriptions constrain snippet hoisting. A rune such as
            // $derived can otherwise appear to be a store access during template analysis.
            exportedNames.hoistableInterfaces.addDisallowed(
                Array.from(moduleStoreValues.getDeclaredStores(), (name) => '$' + name)
            );
            exportedNames.hoistableInterfaces.analyzeSnippets(rootSnippets);
        }
    }

    if (moduleScriptTag || scriptTag) {
        let snippetHoistTargetForModule = 0;
        if (rootSnippets.length) {
            if (scriptTag) {
                snippetHoistTargetForModule = scriptTag.start + 1; // +1 because imports are also moved at that position, and we want to move interfaces after imports
            } else {
                const imports = getTopLevelImports(ts, moduleAst.tsAst);
                const lastImport = imports[imports.length - 1];
                snippetHoistTargetForModule = lastImport
                    ? lastImport.end + moduleAst.astOffset
                    : moduleAst.astOffset;
                str.appendLeft(snippetHoistTargetForModule, '\n');
            }
        }

        let instanceHoistTarget = renderFunctionStart;
        if (!scriptTag) {
            const firstHtmlNode = (htmlAst.children as Node[]).find(
                (v) => v.start > renderFunctionStart
            );
            if (firstHtmlNode) {
                instanceHoistTarget =
                    firstHtmlNode.type === 'SnippetBlock' ? firstHtmlNode.end : firstHtmlNode.start;
            }
        }
        for (const [start, end, globals] of rootSnippets) {
            const hoist_to_module =
                moduleScriptTag &&
                (globals.size === 0 ||
                    [...globals.keys()].every((id) =>
                        exportedNames.hoistableInterfaces.isAllowedReference(id)
                    ));

            if (hoist_to_module) {
                str.move(start, end, snippetHoistTargetForModule);
            } else if (instanceHoistTarget < start || instanceHoistTarget > end) {
                str.move(start, end, instanceHoistTarget);
            }
        }
    }

    addComponentExport({
        ts,
        str,
        canHaveAnyProp: !exportedNames.uses$$Props && (uses$$props || uses$$restProps),
        events,
        isTsFile,
        exportedNames,
        usesAccessors,
        usesSlots: slots.size > 0,
        slots,
        uses$$SlotsInterface,
        fileName: options?.filename,
        componentDocumentation,
        mode: options.mode,
        generics,
        isSvelte5: svelte5Plus,
        hasTopLevelAwait,
        noSvelteComponentTyped: options.noSvelteComponentTyped,
        emitJsDoc,
        spanMapGenerator,
        isolatedDeclarations: options.isolatedDeclarations
    });

    if (options.mode === 'dts') {
        // Prepend the import which is used for TS files
        // TODO replace with SvelteComponent for Svelte 5, keep old for backwards compatibility with Svelte 3
        if (options.noSvelteComponentTyped) {
            str.prepend('import { SvelteComponent } from "svelte"\n' + '\n');
        } else {
            str.prepend('import { SvelteComponentTyped } from "svelte"\n' + '\n');
        }
    }

    if (options.shimPaths) {
        // a copy: callers like the content mapper pass the same array to every call
        for (const shimPath of [...options.shimPaths].reverse()) {
            const normalizedPath = shimPath.replace(/\\/g, '/');
            str.prepend(`///<reference path="${normalizedPath}" />\n`);
        }
    }

    if (options.mode === 'dts') {
        // All edits went through `str`, so that the span map describes the returned code. (The
        // string replacements that once removed the TSX template from the output are gone along with
        // that template: the template code is the unchecked `async () => {..}` in the render function.)
        if (spanMapGenerator) {
            const spanMap = spanMapGenerator.generate(str);
            return {
                code: spanMap.code,
                isTsFile,
                spanMappings: spanMap.mappings,
                diagnosticDirectives: spanMap.diagnosticDirectives,
                // not part of the public API
                spanMapIssues: spanMap.issues
            };
        }

        return {
            code: str.toString(),
            isTsFile
        };
    } else {
        str.prepend('///<reference types="svelte" />\n');

        const scriptOrModule = scriptTag || moduleScriptTag;
        if (scriptOrModule) {
            const tsCheckComments = extractTsCheckComment(ts, scriptOrModule.content.raw);
            if (tsCheckComments.length > 0) {
                str.prepend(tsCheckComments.join('\n') + '\n');
            }
        }

        if (spanMapGenerator) {
            const spanMap = spanMapGenerator.generate(str);
            return {
                code: spanMap.code,
                isTsFile,
                get map() {
                    return spanMap.generateMap({ hires: true, source: options?.filename });
                },
                exportedNames: exportedNames.getExportsMap(),
                events: events.createAPI(),
                spanMappings: spanMap.mappings,
                diagnosticDirectives: spanMap.diagnosticDirectives,
                // not part of the public API
                spanMapIssues: spanMap.issues,
                htmlAst
            };
        }

        return {
            code: str.toString(),
            isTsFile,
            get map() {
                return str.generateMap({ hires: true, source: options?.filename });
            },
            exportedNames: exportedNames.getExportsMap(),
            events: events.createAPI(),
            spanMappings: undefined,
            diagnosticDirectives: undefined,
            spanMapIssues: undefined,
            // not part of the public API so people don't start using it
            htmlAst
        };
    }
}
