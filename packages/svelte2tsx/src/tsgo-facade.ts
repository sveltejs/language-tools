import type ts from 'typescript';
import { facadeMembers, type TsFacade } from './facade';
import type { ScriptParseRequest } from './svelte2tsx';

/**
 * The modules of TypeScript 7 (>= 7.1) the facade is built on.
 * They're passed in so that this module doesn't depend on where (and whether) TypeScript 7 is installed.
 */
export interface Ts7Modules {
    /** `typescript/ast` */
    ast: any;
    /** `typescript/sync` (only its `API` class is used) */
    sync: { API: new (options?: object) => Ts7Api };
}

/** The part of the `API` class of `typescript/sync` the facade uses */
export interface Ts7Api {
    createSourceFile: ((
        fileName: string,
        sourceText: string,
        options?: { scriptKind?: number }
    ) => { readonly sourceFile: any; dispose: (() => void) & { gen?: () => unknown } }) & {
        gen?: (fileName: string, sourceText: string, options?: { scriptKind?: number }) => unknown;
    };
    batch?(...requestGenerators: unknown[]): unknown[];
    close(): void;
}

export interface TsgoFacade extends TsFacade {
    /**
     * Cancels any queued or waiting batched transforms (rejecting their promises), flushes
     * pending remote source-file releases, and closes the `tsc --api` process the facade
     * spawned, if any. After `dispose()`, none of the previous work runs and no timer or child
     * process keeps Node alive. Using the facade afterwards spawns a fresh process.
     */
    dispose(): void;
}

/** Internal hook used by `svelte2tsx/tsgo` to batch script parses across concurrent transforms. */
export interface BatchSlot {
    /** Throws if the facade was disposed since this slot was acquired. */
    assertActive(): void;
    release(): void;
}

export interface BatchScriptParser {
    acquire(): BatchSlot | Promise<BatchSlot>;
    parse(requests: ScriptParseRequest[]): Promise<TsFacade>;
}

const batchParsers = new WeakMap<TsFacade, () => BatchScriptParser | undefined>();

export function getBatchParser(ts: TsFacade): BatchScriptParser | undefined {
    return batchParsers.get(ts)?.();
}

/**
 * Creates the TypeScript 7 implementation of the facade.
 *
 * TypeScript 7 has no JavaScript parser. Parsing goes through the `typescript/sync` API to a
 * `tsc --api` child process, which sends back the AST in a binary format. `typescript/ast` decodes
 * it lazily on the JavaScript side, with nodes that have (mostly) the same API as TypeScript 6's
 * and its own `SyntaxKind` numbers. The facade spawns that process on the first parse.
 */
export function createTsgoFacade(modules: Ts7Modules): TsgoFacade {
    const { ast } = modules;
    const SK = ast.SyntaxKind;

    const MAX_PENDING_RELEASES = 64;
    const MAX_BATCH_TRANSFORMS = 64;
    let api: Ts7Api | undefined;
    let batchDisabled = false;
    const pendingReleases: ReturnType<Ts7Api['createSourceFile']>[] = [];
    const getApi = (): Ts7Api => (api ??= new modules.sync.API({}));
    const closeApi = () => {
        const current = api;
        api = undefined;
        batchDisabled = false;
        pendingReleases.length = 0;
        current?.close();
    };
    const closeApiQuietly = () => {
        try {
            closeApi();
        } catch {
            // Preserve the original parse/batch error.
        }
    };
    const flushReleases = () => {
        const toRelease = pendingReleases.splice(0);
        if (!toRelease.length || !api?.batch) {
            return;
        }
        try {
            api.batch(...toRelease.map((r) => r.dispose.gen!()));
        } catch (error) {
            // TypeScript 7 marks each handle disposed before sending the batch, so a failed send
            // cannot be retried per handle and leaves leases retained remotely. Close and drop the
            // owning API so leaked leases die with it and the next parse spawns a fresh process.
            closeApiQuietly();
            throw error;
        }
    };
    const trackRelease = (
        currentApi: Ts7Api,
        retained: ReturnType<Ts7Api['createSourceFile']>,
        limit = MAX_PENDING_RELEASES
    ) => {
        if (currentApi.batch && retained.dispose.gen) {
            pendingReleases.push(retained);
            if (pendingReleases.length >= limit) {
                flushReleases();
            }
        } else {
            batchDisabled = true;
            retained.dispose();
        }
    };
    const parseDirect = (fileName: string, sourceText: string, scriptKind?: number) => {
        const currentApi = getApi();
        let retained: ReturnType<Ts7Api['createSourceFile']>;
        try {
            retained = currentApi.createSourceFile(fileName, sourceText, {
                scriptKind: scriptKind ?? getScriptKindFromFileName(ast.ScriptKind, fileName)
            });
        } catch (error) {
            closeApiQuietly();
            throw error;
        }
        // The AST is decoded on the JS side from the response and doesn't need the remote copy
        // (svelte2tsx only reads it, it never asks the checker). Batch releases to avoid a second
        // synchronous IPC round-trip on every parse while keeping remote memory bounded.
        trackRelease(currentApi, retained);
        return retained.sourceFile;
    };

    // TypeScript 6's isFunctionLikeKind (without JSDocFunctionType, which TypeScript 7 doesn't have)
    const functionLikeKinds = new Set<number>(
        [
            'MethodSignature',
            'CallSignature',
            'JSDocSignature',
            'ConstructSignature',
            'IndexSignature',
            'FunctionType',
            'ConstructorType',
            'FunctionDeclaration',
            'MethodDeclaration',
            'Constructor',
            'GetAccessor',
            'SetAccessor',
            'FunctionExpression',
            'ArrowFunction'
        ]
            .map((name) => SK[name])
            .filter((kind) => kind !== undefined)
    );

    const getJSDocParameterTags = (param: any): any[] => {
        if (!param.name) {
            return [];
        }
        const tags = ast.getJSDocTags(param.parent).filter(ast.isJSDocParameterTag);
        if (ast.isIdentifier(param.name)) {
            const name = param.name.text;
            return tags.filter((tag: any) => ast.isIdentifier(tag.name) && tag.name.text === name);
        }
        const index = param.parent.parameters.indexOf(param);
        return index < tags.length ? [tags[index]] : [];
    };

    /** Members that TypeScript 7 doesn't have, or has under a different name or with a different signature */
    const adapted: Partial<Record<(typeof facadeMembers)[number], unknown>> = {
        isParameter: ast.isParameterDeclaration,
        isPropertySignature: ast.isPropertySignatureDeclaration,
        isTypeAssertionExpression: ast.isTypeAssertion,
        // not ast.isFunctionLikeDeclaration: TypeScript 6's isFunctionLike includes signatures
        isFunctionLike: (node: any) => !!node && functionLikeKinds.has(node.kind),
        isStringLiteralLike: (node: any) =>
            node.kind === SK.StringLiteral || node.kind === SK.NoSubstitutionTemplateLiteral,
        // Holes in array binding patterns (`[a, , b]`) are OmittedExpressions in TypeScript 6,
        // but BindingElements without a name in TypeScript 7
        isBindingElement: (node: any) => ast.isBindingElement(node) && !!node.name,
        isOmittedExpression: (node: any) =>
            ast.isOmittedExpression(node) || (ast.isBindingElement(node) && !node.name),
        forEachChild: (node: any, cbNode: any, cbNodes?: any) => node.forEachChild(cbNode, cbNodes),
        // TypeScript 7's RemoteNode.modifiers returns undefined on nodes that can't have modifiers,
        // and svelte2tsx only checks canHaveModifiers before calling getModifiers.
        canHaveModifiers: (node: any) => Boolean(node.modifiers),
        getModifiers: (node: any) => {
            const modifiers = node.modifiers?.filter(ast.isModifier);
            return modifiers?.length ? modifiers : undefined;
        },
        getJSDocParameterTags,
        getJSDocType: (node: any) => {
            let tag = ast.getJSDocTags(node).find(ast.isJSDocTypeTag);
            if (!tag && ast.isParameterDeclaration(node)) {
                tag = getJSDocParameterTags(node).find((tag) => !!tag.typeExpression);
            }
            return tag?.typeExpression?.type;
        },
        createSourceFile: (
            fileName: string,
            sourceText: string,
            _languageVersionOrOptions?: unknown,
            _setParentNodes?: boolean,
            scriptKind?: number
        ) => parseDirect(fileName, sourceText, scriptKind),
        // TypeScript 7 has no language version and no error callback
        createScanner: (
            _languageVersion: unknown,
            skipTrivia: boolean,
            languageVariant?: number,
            textInitial?: string,
            _onError?: unknown,
            start?: number,
            length?: number
        ) => {
            const scanner = ast.createScanner(
                skipTrivia,
                languageVariant,
                textInitial,
                start,
                length
            );
            // deprecated alias that TypeScript 7 doesn't have anymore
            scanner.getTokenPos ??= () => scanner.getTokenStart();
            return scanner;
        }
    };

    const facade: Record<string, unknown> = {};
    const missing: string[] = [];
    for (const name of facadeMembers) {
        const member = name in adapted ? adapted[name] : ast[name];
        facade[name] = member;
        if (member === undefined) {
            missing.push(name);
        } else if (name.startsWith('is') && typeof member !== 'function') {
            throw new Error(`svelte2tsx: ${name} of this TypeScript version is not a function`);
        }
    }
    if (missing.length) {
        throw new Error(
            `svelte2tsx: this TypeScript version lacks ${missing.join(', ')}. TypeScript 7.1 or newer is required.`
        );
    }

    const typedFacade = facade as unknown as TsgoFacade;

    type NormalizedRequest = Required<ScriptParseRequest>;
    interface BatchEntry {
        requests: NormalizedRequest[];
        resolve: (overlay: TsFacade) => void;
        reject: (error: unknown) => void;
    }

    // One shared limit (MAX_BATCH_TRANSFORMS) bounds both batch size and simultaneously suspended
    // transforms (MagicStrings + HTMLx ASTs) during a large same-turn burst.
    let inFlight = 0;
    let generation = 0;
    const waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
    const batchQueue: BatchEntry[] = [];
    let batchFlushHandle: ReturnType<typeof setImmediate> | undefined;
    let batchGrew = false;

    const releaseSlot = () => {
        const next = waiters.shift();
        if (next) {
            next.resolve();
        } else {
            inFlight--;
        }
    };

    const clearFlushHandle = () => {
        if (batchFlushHandle) {
            clearImmediate(batchFlushHandle);
            batchFlushHandle = undefined;
        }
        batchGrew = false;
    };

    const createOverlayFacade = (
        normalized: NormalizedRequest[],
        sourceFiles: unknown[]
    ): TsFacade => {
        const overlay: TsFacade = Object.create(typedFacade);
        overlay.createSourceFile = (fileName, sourceText, langVer, setParentNodes, scriptKind) => {
            const resolvedKind = scriptKind ?? getScriptKindFromFileName(ast.ScriptKind, fileName);
            for (let i = 0; i < normalized.length; i++) {
                const req = normalized[i];
                if (
                    sourceFiles[i] &&
                    req.fileName === fileName &&
                    req.sourceText === sourceText &&
                    req.scriptKind === resolvedKind
                ) {
                    const sourceFile = sourceFiles[i];
                    sourceFiles[i] = undefined;
                    return sourceFile as any;
                }
            }
            return typedFacade.createSourceFile(
                fileName,
                sourceText,
                langVer,
                setParentNodes,
                scriptKind
            );
        };
        return overlay;
    };

    const flushBatchQueue = () => {
        clearFlushHandle();
        const entries = batchQueue.splice(0);
        if (!entries.length) {
            return;
        }
        const isSingle = entries.length === 1 && entries[0].requests.length === 1;
        try {
            const currentApi = getApi();
            const supportsBatch =
                typeof currentApi.batch === 'function' &&
                typeof currentApi.createSourceFile.gen === 'function';
            if (!supportsBatch) {
                batchDisabled = true;
            }
            let sourceFiles: unknown[];
            if (isSingle || !supportsBatch) {
                // Single queued script uses the direct binary MessagePack call so sequential
                // transforms pay no JSON/base64 batch overhead; APIs without batch fall back here
                // and bypass the batcher on subsequent transforms.
                sourceFiles = [];
                for (const entry of entries) {
                    for (const req of entry.requests) {
                        sourceFiles.push(parseDirect(req.fileName, req.sourceText, req.scriptKind));
                    }
                }
            } else {
                // Piggyback pending releases into the same batch RPC (zero extra round trips).
                const releases = pendingReleases.splice(0);
                const gens: unknown[] = releases.map((r) => r.dispose.gen!());
                for (const entry of entries) {
                    for (const req of entry.requests) {
                        gens.push(
                            currentApi.createSourceFile.gen!(req.fileName, req.sourceText, {
                                scriptKind: req.scriptKind
                            })
                        );
                    }
                }
                const retainedList = currentApi.batch!(...gens).slice(
                    releases.length
                ) as ReturnType<Ts7Api['createSourceFile']>[];
                sourceFiles = retainedList.map((r) => r.sourceFile);
                // Keep up to 2x MAX_PENDING_RELEASES buffered so a full 64-transform batch can
                // piggyback its releases on the next batch, while bounding remote memory on
                // multi-script batches.
                for (const retained of retainedList) {
                    trackRelease(currentApi, retained, MAX_PENDING_RELEASES * 2);
                }
            }

            let offset = 0;
            for (const entry of entries) {
                const slice = sourceFiles.slice(offset, offset + entry.requests.length);
                offset += entry.requests.length;
                entry.resolve(createOverlayFacade(entry.requests, slice));
            }
        } catch (error) {
            // A failed batch (or parse) can leave leases orphaned from earlier completed
            // generators or indicate a dead child. Drop the API and its buffered releases so
            // later transforms spawn a fresh process.
            closeApiQuietly();
            for (const entry of entries) {
                entry.reject(error);
            }
        }
    };

    const scheduleBatchFlush = () => {
        if (batchFlushHandle) {
            batchGrew = true;
            return;
        }
        batchGrew = false;
        // TypeScript 7 sends all `transform` requests of a project in one burst, and
        // vscode-jsonrpc dispatches one message per `setImmediate` turn (queuing the next turn
        // before our handler resumes). Resetting `batchGrew` in a microtask means:
        // - an in-process Promise.all burst finishes queuing this turn and flushes on the first
        //   setImmediate;
        // - pipelined JSON-RPC requests arrive on subsequent turns, set `batchGrew = true` before
        //   our setImmediate callback runs, and keep accumulating until a turn passes with no new
        //   request or `MAX_BATCH_TRANSFORMS` is reached.
        queueMicrotask(() => {
            batchGrew = false;
        });
        batchFlushHandle = setImmediate(() => {
            batchFlushHandle = undefined;
            if (batchGrew && batchQueue.length > 0 && batchQueue.length < MAX_BATCH_TRANSFORMS) {
                scheduleBatchFlush();
                return;
            }
            flushBatchQueue();
        });
    };

    facade.dispose = () => {
        const disposed = new Error('TsgoFacade was disposed');
        generation++;
        clearFlushHandle();
        for (const waiter of waiters.splice(0)) {
            waiter.reject(disposed);
        }
        for (const entry of batchQueue.splice(0)) {
            entry.reject(disposed);
        }
        try {
            flushReleases();
        } finally {
            closeApi();
        }
    };

    const createSlot = (myGen: number): BatchSlot => {
        let released = false;
        return {
            assertActive: () => {
                if (generation !== myGen) {
                    throw new Error('TsgoFacade was disposed');
                }
            },
            release: () => {
                if (!released) {
                    released = true;
                    releaseSlot();
                }
            }
        };
    };

    const batchParser: BatchScriptParser = {
        acquire: () => {
            const myGen = generation;
            if (inFlight < MAX_BATCH_TRANSFORMS) {
                inFlight++;
                return createSlot(myGen);
            }
            return new Promise<BatchSlot>((resolve, reject) => {
                waiters.push({ resolve: () => resolve(createSlot(myGen)), reject });
            });
        },
        parse: (requests) => {
            const normalized = requests.map((req) => ({
                fileName: req.fileName,
                sourceText: req.sourceText,
                scriptKind:
                    req.scriptKind ?? getScriptKindFromFileName(ast.ScriptKind, req.fileName)
            }));
            const promise = new Promise<TsFacade>((resolve, reject) => {
                batchQueue.push({ requests: normalized, resolve, reject });
            });
            scheduleBatchFlush();
            return promise;
        }
    };

    batchParsers.set(typedFacade, () => (batchDisabled ? undefined : batchParser));

    return typedFacade;
}

function getScriptKindFromFileName(ScriptKind: typeof ts.ScriptKind, fileName: string): number {
    const ext = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();
    return (
        {
            '.js': ScriptKind.JS,
            '.cjs': ScriptKind.JS,
            '.mjs': ScriptKind.JS,
            '.jsx': ScriptKind.JSX,
            '.tsx': ScriptKind.TSX,
            '.json': ScriptKind.JSON
        }[ext] ?? ScriptKind.TS
    );
}
