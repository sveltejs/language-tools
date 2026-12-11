import { Location } from 'vscode-languageserver-types';
import { filterAsync, pathToUrl, urlToPath } from '../../../utils';
import { FileReferencesProvider } from '../../interfaces';
import { TsApiLocationMapper } from '../TsApiLocationMapper';
import { TsApiService } from '../TsApiService';
import { resolveModuleSpecifiers } from '../utils';

/**
 * "Find File References" in content mapper mode: the import specifiers that resolve to the file,
 * like TS's `getFileReferences` (which the TS7 API doesn't offer). Goes through the source files of
 * the file's default project (without libraries; local declaration files count), resolves their imports
 * with TS7 and maps the specifiers back (`References` feature, so svelte2tsx's own imports, e.g. of
 * the shims, are not reported).
 */
export class TsGoFileReferencesProvider implements FileReferencesProvider {
    constructor(private readonly tsApiService: TsApiService) {}

    async fileReferences(uri: string): Promise<Location[] | null> {
        const targetPath = urlToPath(uri);
        if (!targetPath) {
            return null;
        }
        const ast = this.tsApiService.astModule;
        const result = await this.tsApiService.withProject(uri, async (project) => {
            const program = project.program;
            const target = normalize(targetPath);
            const mapper = new TsApiLocationMapper(ast);
            const locations: Location[] = [];

            const fileNames = await filterAsync(
                (await program.getSourceFileNames()).filter(
                    (fileName) => !fileName.includes('/node_modules/')
                ),
                async (fileName) => {
                    if (!/\.d\.([cm]?|[^/]+\.)ts$/.test(fileName)) {
                        return true;
                    }
                    const metadata = await program
                        .getSourceFileMetadata(fileName)
                        .catch(() => undefined);
                    return (
                        !!metadata && !metadata.isDefaultLibrary && !metadata.isFromExternalLibrary
                    );
                }
            );
            await Promise.all(
                fileNames.map(async (fileName) => {
                    if (normalize(fileName) === target) {
                        return;
                    }
                    const sourceFile = await program.getSourceFile(fileName);
                    if (!sourceFile) {
                        return;
                    }
                    for (const { specifier, resolvedFileName } of await resolveModuleSpecifiers(
                        ast,
                        program,
                        sourceFile
                    )) {
                        if (normalize(resolvedFileName) !== target) {
                            continue;
                        }
                        // the specifier's text without the quotes, like TS
                        const range = mapper.toOriginalRange(
                            sourceFile,
                            specifier.getStart(sourceFile) + 1,
                            specifier.end - 1,
                            ast.SpanMapFeature.References
                        );
                        if (range) {
                            locations.push({ uri: pathToUrl(sourceFile.fileName), range });
                        }
                    }
                })
            );
            return locations.sort(
                (a, b) =>
                    a.uri.localeCompare(b.uri) ||
                    a.range.start.line - b.range.start.line ||
                    a.range.start.character - b.range.start.character
            );
        });
        return result ?? null;
    }
}

function normalize(fileName: string) {
    const forward = fileName.replace(/\\/g, '/');
    return process.platform === 'win32' ? forward.toLowerCase() : forward;
}
