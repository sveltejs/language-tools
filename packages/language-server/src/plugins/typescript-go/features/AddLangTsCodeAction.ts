import type { Node } from 'vscode-html-languageservice';
import {
    CodeAction,
    CodeActionContext,
    CodeActionKind,
    OptionalVersionedTextDocumentIdentifier,
    Position,
    TextEdit
} from 'vscode-languageserver-types';
import { Document } from '../../../lib/documents';
import { isNotNullOrUndefined } from '../../../utils';

/**
 * "Add lang="ts" to <script> tag" for TS7's "can only be used in TypeScript files" diagnostics
 * (8004–8017), in content mapper mode. Needs no type information: a port of
 * `CodeActionsProviderImpl.getAddLangTSCodeAction` (TS6 mode), which TS7 doesn't offer.
 */
export function getAddLangTsCodeAction(
    document: Document,
    context: CodeActionContext,
    newLine = document.getText().includes('\r\n') ? '\r\n' : '\n'
): CodeAction | undefined {
    const scripts = [document.scriptInfo, document.moduleScriptInfo].filter(isNotNullOrUndefined);
    if (
        scripts.some((s) => s.attributes.lang === 'ts' || s.attributes.lang === 'typescript') ||
        !context.diagnostics.some((d) => Number(d.code) >= 8004 && Number(d.code) <= 8017)
    ) {
        return;
    }

    const create = (title: string, edits: TextEdit[]) =>
        CodeAction.create(
            title,
            {
                documentChanges: [
                    {
                        textDocument: OptionalVersionedTextDocumentIdentifier.create(
                            document.uri,
                            null
                        ),
                        edits
                    }
                ]
            },
            CodeActionKind.QuickFix
        );

    if (!scripts.length) {
        // might be an issue with parsing the script tag, so don't suggest adding a new one
        if (document.html.roots.some(hasLangTsScriptTag)) {
            return;
        }
        return create('Add <script lang="ts"> tag', [
            TextEdit.insert(Position.create(0, 0), '<script lang="ts"></script>' + newLine)
        ]);
    }

    const edits = scripts.flatMap((info) => {
        const startTagNameEnd = document.positionAt(info.container.start + '<script'.length);
        const attributes = document.getText({
            start: startTagNameEnd,
            end: document.positionAt(info.start)
        });
        return attributes.includes('lang=') ? [] : [TextEdit.insert(startTagNameEnd, ' lang="ts"')];
    });
    return edits.length ? create('Add lang="ts" to <script> tag', edits) : undefined;
}

function hasLangTsScriptTag(node: Node): boolean {
    return (
        (node.tag === 'script' &&
            (node.attributes?.lang === '"ts"' || node.attributes?.lang === "'ts'") &&
            !!node.parent) ||
        node.children.some(hasLangTsScriptTag)
    );
}
