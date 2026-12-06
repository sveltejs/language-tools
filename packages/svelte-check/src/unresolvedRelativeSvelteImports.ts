import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import type { DiagnosticSeverity } from 'vscode-languageserver-protocol';
import type { EmitResult, ManifestEntry, ParsedDiagnostic } from './incremental';

const CANNOT_FIND_MODULE = 2307;
const UNUSED_TS_EXPECT_ERROR = 2578;
const ERROR_SEVERITY: DiagnosticSeverity = 1;
const IGNORE_START_COMMENT = '/*Ωignore_startΩ*/';
const IGNORE_END_COMMENT = '/*Ωignore_endΩ*/';

/**
 * Ambient `declare module '*.svelte'` shims shipped by Svelte and svelte2tsx.
 * Default `svelte-check` blanks these out in `DocumentSnapshot.ts`, while standalone
 * `tsc` / `tsgo` reads `node_modules` directly from disk.
 */
const BUILTIN_SVELTE_AMBIENT_PATTERN =
    /(?:^|[\\/])(?:node_modules[\\/]svelte[\\/]types[\\/](?:index|ambient)\.d\.ts|(?:svelte2tsx|svelte-check[\\/]dist[\\/]src)[\\/]svelte-shims\.d\.ts)$/;

const SVELTE_EXTRA_EXTENSION: ts.FileExtensionInfo = {
    extension: 'svelte',
    isMixedContent: true,
    scriptKind: ts.ScriptKind.Deferred
};

type ParsedProject = {
    tsconfigPath: string;
    parsed: ts.ParsedCommandLine;
};

/**
 * Adds TS2307 diagnostics for unresolved relative `.svelte` module specifiers that
 * standalone `tsc` / `tsgo` silently resolves against `declare module '*.svelte'` in
 * `svelte/types/index.d.ts` (or `svelte-shims.d.ts`), and removes false TS2578
 * (`Unused '@ts-expect-error'`) diagnostics covered by those missing imports.
 */
export function applyUnresolvedRelativeSvelteImports(
    diagnostics: ParsedDiagnostic[],
    emitResult: EmitResult,
    tsconfigPath: string
): ParsedDiagnostic[] {
    if (!tsconfigPath || !fs.existsSync(tsconfigPath) || hasBlockingDiagnostics(diagnostics)) {
        return diagnostics;
    }

    const projects = collectParsedProjects(tsconfigPath, new Set());
    if (!projects.length) {
        return diagnostics;
    }

    const entryBySourcePath = new Map<string, ManifestEntry>();
    for (const entry of emitResult.entries) {
        entryBySourcePath.set(path.normalize(entry.sourcePath), entry);
    }
    const emittedSourcePaths = new Set(
        emitResult.entries.filter((e) => !e.isKitFile).map((e) => path.normalize(e.sourcePath))
    );

    const addedByKey = new Map<string, ParsedDiagnostic>();
    const usedExpectErrorKeys = new Set<string>();

    for (const { tsconfigPath: projectConfigPath, parsed } of projects) {
        if (projectDeclaresWildcardSvelteModule(parsed.fileNames)) {
            continue;
        }

        const tsconfigDir = path.dirname(projectConfigPath);
        const rawRootDirs = parsed.options.rootDirs ?? ['.'];
        const rootDirsAbs = Array.from(
            new Set(rawRootDirs.map((dir) => path.resolve(tsconfigDir, dir)))
        );

        const queue: string[] = [];
        const visitedFiles = new Set<string>();
        const enqueue = (candidatePath: string) => {
            const normalized = path.normalize(candidatePath);
            if (
                visitedFiles.has(normalized) ||
                isDeclarationFileName(normalized) ||
                isInsideNodeModules(normalized) ||
                isWithinCacheDirectories(emitResult.workspacePath, normalized)
            ) {
                return;
            }
            visitedFiles.add(normalized);
            queue.push(normalized);
        };

        for (const fileName of parsed.fileNames) {
            enqueue(fileName);
        }

        while (queue.length > 0) {
            const currentSourcePath = queue.shift()!;
            const entry = entryBySourcePath.get(currentSourcePath);
            const inspectPath = entry ? entry.outPath : currentSourcePath;
            if (!fs.existsSync(inspectPath)) {
                continue;
            }

            const text = fs.readFileSync(inspectPath, 'utf-8');
            const isTs = entry
                ? entry.isKitFile
                    ? isTypescriptFileName(entry.sourcePath)
                    : Boolean(entry.isTsFile)
                : isTypescriptFileName(currentSourcePath);

            const hasSvelteMention = text.includes('.svelte');
            const hasRelativeMention = text.includes('./') || text.includes('../');
            if (!hasSvelteMention && !hasRelativeMention) {
                continue;
            }

            const sourceFile = ts.createSourceFile(
                inspectPath,
                text,
                ts.ScriptTarget.Latest,
                true,
                isTs ? ts.ScriptKind.TS : ts.ScriptKind.JS
            );
            const checked = isFileSemanticallyChecked(sourceFile, isTs, parsed.options.checkJs);
            const sourceDir = path.dirname(entry ? entry.sourcePath : currentSourcePath);
            const outDir = entry ? path.dirname(entry.outPath) : undefined;
            const isSvelteVirtual = Boolean(entry && !entry.isKitFile);

            forEachModuleSpecifier(sourceFile, ({ literal, anchor }) => {
                const rawSpecifier = literal.text;
                if (!rawSpecifier.startsWith('./') && !rawSpecifier.startsWith('../')) {
                    return;
                }

                if (isRelativeSvelteModuleSpecifier(rawSpecifier)) {
                    const { targetPath, displaySpecifier } = resolveRelativeSvelteTarget(
                        rawSpecifier,
                        sourceDir,
                        outDir,
                        emitResult.workspacePath
                    );

                    if (doesSvelteModuleExist(targetPath, rootDirsAbs, emittedSourcePaths)) {
                        if (fs.existsSync(targetPath)) {
                            enqueue(targetPath);
                        }
                        return;
                    }

                    if (!checked) {
                        return;
                    }

                    const literalStart = literal.getStart(sourceFile);
                    if (isSvelteVirtual && isInGeneratedIgnoreSection(text, literalStart)) {
                        return;
                    }

                    const startPos = sourceFile.getLineAndCharacterOfPosition(literalStart);
                    const directive = findSuppressionDirective(
                        sourceFile,
                        anchor,
                        literal,
                        startPos.line
                    );
                    if (directive) {
                        if (directive.expectError) {
                            usedExpectErrorKeys.add(
                                `${path.normalize(inspectPath)}:${directive.line}`
                            );
                        }
                        return;
                    }

                    const diag: ParsedDiagnostic = {
                        filePath: inspectPath,
                        line: startPos.line,
                        character: startPos.character,
                        length: literal.getWidth(sourceFile),
                        severity: ERROR_SEVERITY,
                        code: CANNOT_FIND_MODULE,
                        message: `Cannot find module '${displaySpecifier}' or its corresponding type declarations.`
                    };
                    const key = `${path.normalize(inspectPath)}:${diag.line}:${diag.character}:${diag.code}`;
                    if (!addedByKey.has(key)) {
                        addedByKey.set(key, diag);
                    }
                } else {
                    const resolvedCodeFile = resolveRelativeCodeFile(sourceDir, rawSpecifier);
                    if (resolvedCodeFile) {
                        enqueue(resolvedCodeFile);
                    }
                }
            });
        }
    }

    if (addedByKey.size === 0 && usedExpectErrorKeys.size === 0) {
        return diagnostics;
    }

    const filtered = usedExpectErrorKeys.size
        ? diagnostics.filter(
              (diag) =>
                  !(
                      diag.code === UNUSED_TS_EXPECT_ERROR &&
                      diag.filePath &&
                      usedExpectErrorKeys.has(`${path.normalize(diag.filePath)}:${diag.line}`)
                  )
          )
        : diagnostics;

    return [...filtered, ...addedByKey.values()];
}

function hasBlockingDiagnostics(diagnostics: ParsedDiagnostic[]): boolean {
    return diagnostics.some(
        (diag) =>
            diag.filePath === null ||
            (diag.code >= 1000 && diag.code < 2000) ||
            (diag.code >= 5000 && diag.code < 6000) ||
            diag.code === 6306 ||
            diag.code === 18003
    );
}

function collectParsedProjects(configPath: string, visited: Set<string>): ParsedProject[] {
    const normalizedPath = toPosixPath(path.normalize(configPath));
    if (visited.has(normalizedPath) || !fs.existsSync(configPath)) {
        return [];
    }
    visited.add(normalizedPath);

    const configFile = ts.readConfigFile(normalizedPath, ts.sys.readFile);
    if (configFile.error) {
        return [];
    }

    const parsed = ts.parseJsonConfigFileContent(
        configFile.config,
        ts.sys,
        path.dirname(configPath),
        undefined,
        normalizedPath,
        undefined,
        [SVELTE_EXTRA_EXTENSION]
    );

    const projects: ParsedProject[] = [{ tsconfigPath: configPath, parsed }];
    for (const ref of parsed.projectReferences ?? []) {
        const refConfigPath = ts.resolveProjectReferencePath(ref);
        projects.push(...collectParsedProjects(refConfigPath, visited));
    }
    return projects;
}

function projectDeclaresWildcardSvelteModule(fileNames: string[]): boolean {
    for (const filePath of fileNames) {
        if (BUILTIN_SVELTE_AMBIENT_PATTERN.test(filePath) || !fs.existsSync(filePath)) {
            continue;
        }
        const text = fs.readFileSync(filePath, 'utf-8');
        if (!text.includes('*.svelte')) {
            continue;
        }
        const sourceFile = ts.createSourceFile(
            filePath,
            text,
            ts.ScriptTarget.Latest,
            false,
            ts.ScriptKind.TS
        );
        if (ts.isExternalModule(sourceFile)) {
            continue;
        }
        for (const statement of sourceFile.statements) {
            if (
                ts.isModuleDeclaration(statement) &&
                ts.isStringLiteral(statement.name) &&
                statement.name.text === '*.svelte'
            ) {
                return true;
            }
        }
    }
    return false;
}

function isRelativeSvelteModuleSpecifier(specifier: string): boolean {
    return (
        (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.svelte')
    );
}

function resolveRelativeSvelteTarget(
    specifier: string,
    sourceDir: string,
    outDir: string | undefined,
    workspacePath: string
): { targetPath: string; displaySpecifier: string } {
    if (outDir) {
        const resolvedFromOut = path.resolve(outDir, specifier);
        if (!isWithinDirectory(resolvedFromOut, workspacePath)) {
            const originalRel = toPosixPath(path.relative(sourceDir, resolvedFromOut));
            return {
                targetPath: resolvedFromOut,
                displaySpecifier: originalRel.startsWith('.') ? originalRel : `./${originalRel}`
            };
        }
    }
    return {
        targetPath: path.resolve(sourceDir, specifier),
        displaySpecifier: specifier
    };
}

function doesSvelteModuleExist(
    targetPath: string,
    rootDirsAbs: string[],
    emittedSourcePaths: Set<string>
): boolean {
    if (hasSvelteFileOrDeclaration(targetPath, emittedSourcePaths)) {
        return true;
    }

    if (rootDirsAbs.length > 1) {
        for (const fromRoot of rootDirsAbs) {
            if (!isWithinDirectory(targetPath, fromRoot)) {
                continue;
            }
            const relToRoot = path.relative(fromRoot, targetPath);
            for (const toRoot of rootDirsAbs) {
                if (toRoot === fromRoot) {
                    continue;
                }
                if (
                    hasSvelteFileOrDeclaration(path.resolve(toRoot, relToRoot), emittedSourcePaths)
                ) {
                    return true;
                }
            }
        }
    }

    return false;
}

function hasSvelteFileOrDeclaration(sveltePath: string, emittedSourcePaths: Set<string>): boolean {
    const normalized = path.normalize(sveltePath);
    if (emittedSourcePaths.has(normalized) || isExistingFile(sveltePath)) {
        return true;
    }
    const dSvelteTs = sveltePath.slice(0, -'.svelte'.length) + '.d.svelte.ts';
    if (isExistingFile(dSvelteTs)) {
        return true;
    }
    const svelteDts = sveltePath + '.d.ts';
    return isExistingFile(svelteDts);
}

function resolveRelativeCodeFile(sourceDir: string, specifier: string): string | undefined {
    const baseTarget = path.resolve(sourceDir, specifier);
    const candidates: string[] = [];

    if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(specifier)) {
        candidates.push(baseTarget);
        if (specifier.endsWith('.js')) {
            const stem = baseTarget.slice(0, -3);
            candidates.push(`${stem}.ts`, `${stem}.tsx`);
        } else if (specifier.endsWith('.jsx')) {
            candidates.push(`${baseTarget.slice(0, -4)}.tsx`);
        } else if (specifier.endsWith('.mjs')) {
            candidates.push(`${baseTarget.slice(0, -4)}.mts`);
        } else if (specifier.endsWith('.cjs')) {
            candidates.push(`${baseTarget.slice(0, -4)}.cts`);
        }
    } else if (!path.extname(specifier)) {
        candidates.push(
            `${baseTarget}.ts`,
            `${baseTarget}.tsx`,
            `${baseTarget}.js`,
            `${baseTarget}.jsx`,
            path.join(baseTarget, 'index.ts'),
            path.join(baseTarget, 'index.tsx'),
            path.join(baseTarget, 'index.js'),
            path.join(baseTarget, 'index.jsx')
        );
    }

    return candidates.find(
        (candidate) => !isDeclarationFileName(candidate) && isExistingFile(candidate)
    );
}

function forEachModuleSpecifier(
    sourceFile: ts.SourceFile,
    callback: (item: { literal: ts.StringLiteralLike; anchor: ts.Node }) => void
) {
    const visitImportType = (node: ts.Node) => {
        if (
            ts.isImportTypeNode(node) &&
            ts.isLiteralTypeNode(node.argument) &&
            ts.isStringLiteralLike(node.argument.literal)
        ) {
            callback({ literal: node.argument.literal, anchor: node });
        }
        ts.forEachChild(node, visitImportType);
    };

    const visit = (node: ts.Node) => {
        if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            callback({ literal: node.moduleSpecifier, anchor: node });
        } else if (
            ts.isImportEqualsDeclaration(node) &&
            ts.isExternalModuleReference(node.moduleReference) &&
            node.moduleReference.expression &&
            ts.isStringLiteral(node.moduleReference.expression)
        ) {
            callback({ literal: node.moduleReference.expression, anchor: node });
        } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length >= 1 &&
            ts.isStringLiteralLike(node.arguments[0])
        ) {
            callback({ literal: node.arguments[0], anchor: node });
        } else if (
            ts.isImportTypeNode(node) &&
            ts.isLiteralTypeNode(node.argument) &&
            ts.isStringLiteralLike(node.argument.literal)
        ) {
            callback({ literal: node.argument.literal, anchor: node });
        }

        const jsDoc = (node as ts.Node & { jsDoc?: ts.NodeArray<ts.JSDoc> }).jsDoc;
        if (jsDoc) {
            for (const doc of jsDoc) {
                ts.forEachChild(doc, visitImportType);
            }
        }

        ts.forEachChild(node, visit);
    };

    ts.forEachChild(sourceFile, visit);
}

function isFileSemanticallyChecked(
    sourceFile: ts.SourceFile,
    isTs: boolean,
    checkJs: boolean | undefined
): boolean {
    const text = sourceFile.text;
    let offset = text.startsWith('\uFEFF') ? 1 : 0;
    if (text.startsWith('#!', offset)) {
        const newline = text.indexOf('\n', offset);
        offset = newline === -1 ? text.length : newline + 1;
    }

    const pragma = (ts.getLeadingCommentRanges(text, offset) ?? [])
        .map((comment) =>
            /^(?:\/\/|\/\*+)\s*@ts-(nocheck|check)\b/.exec(text.slice(comment.pos, comment.end))
        )
        .filter((match): match is RegExpExecArray => match !== null)
        .pop();
    if (pragma) {
        return pragma[1] === 'check';
    }

    return isTs || Boolean(checkJs);
}

function findSuppressionDirective(
    sourceFile: ts.SourceFile,
    anchor: ts.Node,
    literal: ts.StringLiteralLike,
    specifierLine: number
): { expectError: boolean; line: number } | undefined {
    if (specifierLine <= 0) {
        return undefined;
    }

    const prevLine = specifierLine - 1;
    const text = sourceFile.text;
    const lineStarts = sourceFile.getLineStarts();
    const prevLineStart = lineStarts[prevLine];
    const candidateRanges = [
        ...(ts.getLeadingCommentRanges(text, anchor.pos) ?? []),
        ...(ts.getLeadingCommentRanges(text, literal.pos) ?? []),
        ...(ts.getLeadingCommentRanges(text, prevLineStart) ?? [])
    ];

    for (const range of candidateRanges) {
        const endLine = sourceFile.getLineAndCharacterOfPosition(range.end).line;
        if (endLine !== prevLine) {
            continue;
        }
        const match = /^(?:\/\/|\/\*+)\s*@ts-(ignore|expect-error)\b/.exec(
            text.slice(range.pos, range.end)
        );
        if (match) {
            return {
                expectError: match[1] === 'expect-error',
                line: sourceFile.getLineAndCharacterOfPosition(range.pos).line
            };
        }
    }

    return undefined;
}

function isInGeneratedIgnoreSection(text: string, offset: number): boolean {
    const lastStart = text.lastIndexOf(IGNORE_START_COMMENT, offset);
    if (lastStart === -1) {
        return false;
    }
    const lastEnd = text.lastIndexOf(IGNORE_END_COMMENT, offset);
    const nextEnd = text.indexOf(IGNORE_END_COMMENT, offset);
    return nextEnd !== -1 && (lastStart > lastEnd || lastEnd === nextEnd) && lastStart < nextEnd;
}

function isExistingFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function isDeclarationFileName(filePath: string): boolean {
    return /\.(?:d\.ts|d\.mts|d\.cts|d\.svelte\.ts)$/.test(filePath);
}

function isTypescriptFileName(filePath: string): boolean {
    return !isDeclarationFileName(filePath) && /\.(?:ts|tsx|mts|cts)$/.test(filePath);
}

function isInsideNodeModules(filePath: string): boolean {
    return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(filePath);
}

function isWithinCacheDirectories(workspacePath: string, filePath: string): boolean {
    return [
        path.join(workspacePath, '.svelte-check'),
        path.join(workspacePath, '.svelte-kit', '.svelte-check')
    ].some((cacheDir) => filePath === cacheDir || filePath.startsWith(cacheDir + path.sep));
}

function isWithinDirectory(filePath: string, directoryPath: string): boolean {
    const relative = path.relative(path.resolve(directoryPath), path.resolve(filePath));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function toPosixPath(value: string): string {
    return value.replace(/\\/g, '/');
}
