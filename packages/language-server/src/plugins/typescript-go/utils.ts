import type { tsApiAsync, tsAst } from './types';

export function dedupeBy<T>(items: readonly T[], key: (item: T) => unknown): T[] {
    const seen = new Set<string>();
    return items.filter((item) => {
        const k = JSON.stringify(key(item));
        if (seen.has(k)) {
            return false;
        }
        seen.add(k);
        return true;
    });
}

export async function resolveModuleSpecifiers(
    ast: typeof tsAst,
    program: tsApiAsync.Program,
    sourceFile: tsAst.SourceFile,
    predicate?: (specifier: tsAst.StringLiteralLikeNode) => boolean
): Promise<Array<{ specifier: tsAst.StringLiteralLikeNode; resolvedFileName: string }>> {
    const specifiers = sourceFile.imports.filter(
        (node): node is tsAst.StringLiteralLikeNode =>
            ast.isStringLiteralLikeNode(node) && (!predicate || predicate(node))
    );
    const resolved = await Promise.all(
        specifiers.map((specifier) =>
            program
                .getResolvedModuleFromModuleSpecifier(specifier, sourceFile.fileName)
                .catch(() => undefined)
        )
    );
    return specifiers.flatMap((specifier, i) =>
        resolved[i]?.resolvedFileName
            ? [{ specifier, resolvedFileName: resolved[i]!.resolvedFileName }]
            : []
    );
}

export function trackNewInSet<T>(seen: Set<T>, id: T): boolean {
    const sizeBefore = seen.size;
    seen.add(id);
    return seen.size > sizeBefore;
}

export async function crossProjectResults<T>(
    defaultProject: tsApiAsync.Project,
    otherProjects: tsApiAsync.Project[],
    loadProjectResult: (project: tsApiAsync.Project, seen?: Set<string>) => Promise<T[] | null>
) {
    if (!otherProjects.length) {
        return await loadProjectResult(defaultProject);
    }
    const seen = new Set<string>();
    const results = (await loadProjectResult(defaultProject, seen)) ?? [];

    for (const proj of otherProjects) {
        const projectResult = await loadProjectResult(proj, seen);
        if (projectResult) {
            results.push(...projectResult);
        }
    }
    return results.length ? results : undefined;
}
