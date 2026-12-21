// Drives the TypeScript 7 LSP server (with content mappers enabled) directly, without VS Code,
// and prints the raw responses as JSON. Useful to see what TS7 returns before any middleware.
//
// usage: node scripts/lsp-dump.mjs <workspace> <requests.json>
//   requests.json: [{ "file": "src/A.svelte", "method": "textDocument/hover", "line": 1, "character": 2, "extra": {} }]
//   `line`/`character` become `params.position`, `extra` is merged into the params.
//   `{ "method": "$sleep", "ms": 2000 }` waits (e.g. for TS7's auto-import registry to be built).
//   `{ "method": "$resolve", "label": "x", "patch": {} }` resolves item `x` of the previous
//   completion result (with `patch` merged into the item, e.g. to simulate middleware changes).
// env: TSDK (TypeScript 7 package dir, default: the typescript-next devDependency),
//   LOG_SERVER=1 (server stderr and log messages), LOG_CONFIG=1 (workspace/configuration requests)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getTscExecutable, linkFixtures } from './paths.mjs';

const require = createRequire(import.meta.url);
const rpc = require('vscode-jsonrpc/node');

const [, , workspaceArg, reqFile] = process.argv;
if (!workspaceArg || !reqFile) {
    console.error('usage: node scripts/lsp-dump.mjs <workspace> <requests.json>');
    process.exit(1);
}
const workspace = path.resolve(workspaceArg);
linkFixtures();
const exe = await getTscExecutable();
const requests = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
const proc = spawn(exe, ['--lsp', '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
proc.stderr.on('data', (d) => process.env.LOG_SERVER && process.stderr.write(d));
const conn = rpc.createMessageConnection(
    new rpc.StreamMessageReader(proc.stdout),
    new rpc.StreamMessageWriter(proc.stdin)
);
const pushed = {};
conn.onRequest('client/registerCapability', () => null);
const inlay = {
    parameterNames: { enabled: 'all', suppressWhenArgumentMatchesName: false },
    parameterTypes: { enabled: true },
    variableTypes: { enabled: true, suppressWhenTypeMatchesName: false },
    propertyDeclarationTypes: { enabled: true },
    functionLikeReturnTypes: { enabled: true },
    enumMemberValues: { enabled: true }
};
conn.onRequest('workspace/configuration', (p) => {
    if (process.env.LOG_CONFIG) console.error('config', JSON.stringify(p.items));
    return p.items.map(() => ({
        inlayHints: inlay,
        preferences: {},
        format: {},
        suggest: { autoImports: true, enabled: true, includeCompletionsForImportStatements: true }
    }));
});
conn.onRequest(() => null);
conn.onNotification('textDocument/publishDiagnostics', (p) => {
    pushed[p.uri] = p.diagnostics;
});
conn.onNotification('window/logMessage', (p) => {
    if (process.env.LOG_SERVER) console.error('[server]', p.message);
});
conn.onNotification(() => {});
conn.listen();

const caps = Object.fromEntries(
    [
        'synchronization',
        'hover',
        'completion',
        'signatureHelp',
        'definition',
        'typeDefinition',
        'implementation',
        'references',
        'documentHighlight',
        'documentSymbol',
        'codeAction',
        'codeLens',
        'formatting',
        'rangeFormatting',
        'onTypeFormatting',
        'rename',
        'foldingRange',
        'selectionRange',
        'linkedEditingRange',
        'callHierarchy',
        'inlayHint',
        'diagnostic'
    ].map((k) => [k, { dynamicRegistration: true }])
);
caps.publishDiagnostics = {
    relatedInformation: true,
    tagSupport: { valueSet: [1, 2] },
    codeDescriptionSupport: true,
    dataSupport: true
};
caps.completion.completionItem = {
    snippetSupport: true,
    labelDetailsSupport: true,
    resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] }
};
caps.diagnostic = {
    dynamicRegistration: true,
    relatedDocumentSupport: true,
    relatedInformation: true,
    tagSupport: { valueSet: [1, 2] },
    codeDescriptionSupport: true,
    dataSupport: true
};
caps.hover.contentFormat = ['markdown', 'plaintext'];
await conn.sendRequest('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(workspace).toString(),
    workspaceFolders: [{ uri: pathToFileURL(workspace).toString(), name: 'ws' }],
    capabilities: {
        workspace: {
            didChangeWatchedFiles: { dynamicRegistration: true },
            configuration: true,
            diagnostics: { refreshSupport: true }
        },
        textDocument: caps
    },
    initializationOptions: { runExternalCode: true }
});
await conn.sendNotification('initialized', {});
const files = [
    ...new Set(requests.filter((r) => r.file).map((r) => path.resolve(workspace, r.file)))
];
await conn.sendRequest('custom/setContentMapperContributions', {
    contributions: [{ contributorId: 'svelte.svelte-vscode', extensions: ['.svelte'] }],
    openDocuments: files.map((f) => ({ uri: pathToFileURL(f).toString() }))
});
for (const f of files) {
    await conn.sendNotification('textDocument/didOpen', {
        textDocument: {
            uri: pathToFileURL(f).toString(),
            languageId: f.endsWith('.svelte') ? 'svelte' : 'typescript',
            version: 1,
            text: fs.readFileSync(f, 'utf8')
        }
    });
}
await new Promise((r) => setTimeout(r, 1500));
const out = [];
for (const r of requests) {
    if (r.method === '$sleep') {
        await new Promise((resolve) => setTimeout(resolve, r.ms ?? 1000));
        continue;
    }
    if (r.method === '$resolve') {
        // resolves the item with `label` of the last completion result
        const last = [...out].reverse().find((o) => o.method === 'textDocument/completion');
        const items = Array.isArray(last?.result) ? last.result : (last?.result?.items ?? []);
        const item = items.find((i) => i.label === r.label);
        out.push({
            ...r,
            result: item
                ? await conn.sendRequest('completionItem/resolve', { ...item, ...r.patch })
                : 'not found'
        });
        continue;
    }
    const uri = pathToFileURL(path.resolve(workspace, r.file)).toString();
    const params = {
        textDocument: { uri },
        ...(r.line !== undefined ? { position: { line: r.line, character: r.character } } : {}),
        ...(r.extra ?? {})
    };
    let result;
    try {
        result = await conn.sendRequest(r.method, params);
    } catch (e) {
        result = { error: e.code, message: e.message };
    }
    out.push({ ...r, result });
}
out.push({ pushed });
console.log(JSON.stringify(out, null, 1));
proc.kill();
process.exit(0);
