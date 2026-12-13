import { Diagnostic, DiagnosticSeverity } from 'vscode-languageserver';
import { Document } from '../../../lib/documents';
import { memoize } from '../../../utils';
import { TemplateAstWalker } from '../../svelte/TemplateASTLoader';
import { TsApiLocationMapper } from '../TsApiLocationMapper';
import type { TsApiAccess } from '../TsApiService';
import type { tsApiAsync, tsAst } from '../types';
import { nonBindableMessage, TsgoDiagnosticCode } from './diagnostics';
import { findSubscriptionUsages, subscriptionOfArgument } from './stores';

/**
 * Problems inside unmapped virtual code, placed in the original file.
 *
 * TS7's LSP bundles them into one diagnostic (18080) at the start of the file, with no codes or
 * positions. The TS7 API reports them individually, with code and virtual position, so we can tell
 * from the svelte2tsx output what they are about, and where they belong (or that they are false
 * positives and can be dropped).
 */
export interface VirtualCodeRelocation {
    /** The relocated problems, in original positions */
    diagnostics: Diagnostic[];
    /** Messages of the relocated and dropped problems, to remove them from the related information of 18080 */
    handledMessages: string[];
    /** Every problem in unmapped virtual code was relocated or dropped, 18080 can go */
    complete: boolean;
}

const ensureComponentName = '__sveltets_2_ensureComponent';
const IGNORE_START_COMMENT = '/*Ωignore_startΩ*/';
const IGNORE_END_COMMENT = '/*Ωignore_endΩ*/';

type ApiDiagnostic = tsApiAsync.Diagnostic;

interface RelocationContext {
    api: TsApiAccess;
    project: tsApiAsync.Project;
    sourceFile: tsAst.SourceFile;
    document: Document;
    getTemplateAst: () => Promise<TemplateAstWalker | undefined>;
    mapper: TsApiLocationMapper;
}

/** Reuse CLI diagnostics when supplied; otherwise fetch them from the editor's API snapshot. */
export async function relocateVirtualCodeDiagnostics(
    api: TsApiAccess,
    document: Document,
    ast:
        | TemplateAstWalker
        | undefined
        | (() => TemplateAstWalker | undefined | Promise<TemplateAstWalker | undefined>),
    suppliedDiagnostics?: readonly ApiDiagnostic[]
): Promise<VirtualCodeRelocation | undefined> {
    return api.withSourceFile(document.uri, async (project, sourceFile) => {
        if (sourceFile.originalText !== document.getText()) {
            // TS7's snapshot doesn't match the document the report was computed for
            return undefined;
        }
        const file = { uri: document.uri };
        const all =
            suppliedDiagnostics ??
            (
                await Promise.all([
                    project.program.getSyntacticDiagnostics(file),
                    project.program.getSemanticDiagnostics(file),
                    project.program.getSuggestionDiagnostics(file)
                ])
            ).flat();
        const unmapped = all.filter(
            (d) => d.fileName === sourceFile.fileName && d.pos >= 0 && isInVirtualCode(d)
        );

        const context: RelocationContext = {
            api,
            project,
            sourceFile,
            document,
            getTemplateAst: memoize(async () => (typeof ast === 'function' ? ast() : ast)),
            mapper: new TsApiLocationMapper(api.astModule)
        };
        const diagnostics: Diagnostic[] = [];
        const handledMessages: string[] = [];
        for (const diagnostic of unmapped) {
            // Unmapped virtual code is generated, so deprecations there are about what svelte2tsx uses
            // (e.g. Svelte 5 class component constructor / `$on`), never about user code.
            if (
                diagnostic.code === TsgoDiagnosticCode.DEPRECATED ||
                diagnostic.code === TsgoDiagnosticCode.DEPRECATED_SIGNATURE
            ) {
                handledMessages.push(diagnostic.text);
                continue;
            }
            const relocated =
                (await relocateStoreMisuse(context, diagnostic)) ??
                (await relocateNonBindableError(context, diagnostic));
            if (relocated) {
                diagnostics.push(...relocated);
                handledMessages.push(diagnostic.text);
            } else if (isInIgnoreRegion(sourceFile.text, diagnostic.pos)) {
                handledMessages.push(diagnostic.text);
            }
        }
        return {
            diagnostics,
            handledMessages,
            complete: handledMessages.length === unmapped.length
        };
    });
}

/** In unmapped virtual code: TS7 adds an 18074 note to the message chain, and its position is virtual */
export function isInVirtualCode(diagnostic: ApiDiagnostic): boolean {
    return (
        diagnostic.code === TsgoDiagnosticCode.IN_VIRTUAL_CODE ||
        !!diagnostic.messageChain?.some(isInVirtualCode)
    );
}

/**
 * Inside a `/*Ωignore_startΩ*\/…/*Ωignore_endΩ*\/` region of svelte2tsx (purely generated code), like
 * TS6's `isInGeneratedCode`. svelte2tsx puts an `Ignore` directive over these regions, so only
 * diagnostics the directives don't cover arrive here: syntactic ones, suggestions, and the ones at
 * the argument of `__sveltets_2_store_get(x)`, which svelte2tsx leaves to the store misuse rule.
 */
function isInIgnoreRegion(text: string, position: number): boolean {
    // regions can be nested
    let depth = 0;
    let nextStart = text.indexOf(IGNORE_START_COMMENT);
    let nextEnd = text.indexOf(IGNORE_END_COMMENT);
    while (
        nextEnd !== -1 &&
        Math.min(nextEnd, nextStart === -1 ? nextEnd : nextStart) <= position
    ) {
        if (nextStart !== -1 && nextStart < nextEnd) {
            depth++;
            nextStart = text.indexOf(IGNORE_START_COMMENT, nextStart + 1);
        } else {
            depth = Math.max(0, depth - 1);
            nextEnd = text.indexOf(IGNORE_END_COMMENT, nextEnd + 1);
        }
    }
    return depth > 0 && nextEnd !== -1;
}

/**
 * Port of TS6's store check: `$x` of something that isn't a store fails inside the hidden
 * `let $x = __sveltets_2_store_get(x)`. Report it at every `$x` usage instead.
 */
async function relocateStoreMisuse(
    context: RelocationContext,
    diagnostic: ApiDiagnostic
): Promise<Diagnostic[] | undefined> {
    if (
        diagnostic.code !== TsgoDiagnosticCode.NO_OVERLOAD_MATCHES_CALL &&
        diagnostic.code !== TsgoDiagnosticCode.ARG_TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y
    ) {
        return undefined;
    }
    const ast = context.api.astModule;
    // the error sits on the store argument of the hidden declaration
    const token = ast.getTouchingToken(context.sourceFile, diagnostic.pos);
    const subscription = token && subscriptionOfArgument(ast, token);
    // without a span feature: diagnostics have none, any mapping counts
    const usages = subscription && (await findSubscriptionUsages(context, subscription));
    if (!usages?.length) {
        return undefined;
    }
    const storeName = subscription!.store.text;
    const message =
        `Cannot use '${storeName}' as a store. '${storeName}' needs to be an object with a subscribe method on it.\n\n` +
        flattenMessage(diagnostic);
    return usages.map((usage) => toDiagnostic(diagnostic, usage.range, message));
}

/**
 * Port of TS6's `moveBindingErrorMessage`: `bind:x` on a component prop that isn't `$bindable()`
 * fails at `$$_child.$$bindings = 'x'` in the generated code. The component of that block is the
 * argument of its `__sveltets_2_ensureComponent(Child)`, which is mapped to the tag name.
 */
async function relocateNonBindableError(
    { api, sourceFile, document, getTemplateAst, mapper }: RelocationContext,
    diagnostic: ApiDiagnostic
): Promise<Diagnostic[] | undefined> {
    const text = sourceFile.text;
    if (
        diagnostic.code !== TsgoDiagnosticCode.TYPE_X_NOT_ASSIGNABLE_TO_TYPE_Y ||
        !text.slice(diagnostic.pos, diagnostic.end).endsWith('.$$bindings')
    ) {
        return undefined;
    }
    const name = /^\s*=\s*(['"])([^'"]*)\1/.exec(text.slice(diagnostic.end))?.[2];
    if (!name) {
        return undefined;
    }

    const ast = api.astModule;
    let block: tsAst.Node | undefined = ast.getTouchingToken(sourceFile, diagnostic.pos);
    while (block && !ast.isBlock(block)) {
        block = block.parent;
    }
    const componentName = block && findEnsureComponentArgument(ast, block);
    const tagName =
        componentName &&
        mapper.toOriginalSpan(sourceFile, componentName.getStart(), componentName.end);
    if (!tagName) {
        return undefined;
    }

    const templateAst = await getTemplateAst();
    if (!templateAst || templateAst.parserError) {
        return undefined;
    }
    let component: any;
    templateAst.walkSvelteAst({
        enter(node) {
            if (
                node.type === 'InlineComponent' &&
                node.start < tagName.start &&
                tagName.start < node.end
            ) {
                // innermost wins: nested components are visited after their parents
                component = node;
            }
        }
    });
    const binding = component?.attributes?.find(
        (attribute: any) => attribute.type === 'Binding' && attribute.name === name
    );
    if (!binding) {
        return undefined;
    }

    return [
        toDiagnostic(
            diagnostic,
            {
                start: document.positionAt(binding.start),
                end: document.positionAt(binding.end)
            },
            nonBindableMessage(name)
        )
    ];
}

/** `X` of `const $$_xC = __sveltets_2_ensureComponent(X);` in `block` */
function findEnsureComponentArgument(ast: typeof tsAst, block: tsAst.Block) {
    for (const statement of block.statements) {
        if (!ast.isVariableStatement(statement)) {
            continue;
        }
        for (const declaration of statement.declarationList.declarations) {
            const call = declaration.initializer;
            if (
                call &&
                ast.isCallExpression(call) &&
                ast.isIdentifier(call.expression) &&
                call.expression.text === ensureComponentName &&
                call.arguments[0]
            ) {
                return call.arguments[0];
            }
        }
    }
    return undefined;
}

/** TS `DiagnosticCategory`: Warning (0), Error (1), Suggestion (2), Message (3) */
const severities = [
    DiagnosticSeverity.Warning,
    DiagnosticSeverity.Error,
    DiagnosticSeverity.Hint,
    DiagnosticSeverity.Information
];

export function toSeverity(category: number): DiagnosticSeverity {
    return severities[category] ?? DiagnosticSeverity.Error;
}

function toDiagnostic(
    diagnostic: ApiDiagnostic,
    range: Diagnostic['range'],
    message: string
): Diagnostic {
    return {
        range,
        severity: toSeverity(diagnostic.category),
        source: 'ts',
        code: diagnostic.code,
        message
    };
}

/** The message chain, without TS7's "this location is in virtual code" notes */
export function flattenMessage(diagnostic: ApiDiagnostic, level = 0): string {
    const lines = [diagnostic.text];
    for (const chained of diagnostic.messageChain ?? []) {
        if (chained.code !== TsgoDiagnosticCode.IN_VIRTUAL_CODE) {
            lines.push('  '.repeat(level + 1) + flattenMessage(chained, level + 1));
        }
    }
    return lines.join('\n');
}
