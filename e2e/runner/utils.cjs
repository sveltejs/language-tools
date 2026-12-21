// Shared helpers for the VS Code-side runners (loaded via --extensionTestsPath, CommonJS)
const vscode = require('vscode');
const fs = require('fs');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createLogger(file) {
    fs.writeFileSync(file, '');
    return (...args) =>
        fs.appendFileSync(file, `[${new Date().toISOString().slice(11, 23)}] ${args.join(' ')}\n`);
}

async function waitFor(fn, timeout, interval = 250) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const value = await fn();
        if (value) {
            return value;
        }
        await sleep(interval);
    }
    return undefined;
}

/**
 * Activates the TS7 extension and registers a "spy" middleware for the given methods.
 * Middleware callbacks run in registration order, so as long as this runs before the Svelte
 * extension activates, the spy sees TS7's raw responses (before the Svelte middleware).
 */
async function setupTsExtension(methods, log) {
    const tsExt = vscode.extensions.getExtension('TypeScriptTeam.native-preview');
    if (!tsExt) {
        throw new Error('TypeScriptTeam.native-preview is not loaded');
    }
    const api = await tsExt.activate();
    log('TS7 extension', tsExt.packageJSON.version, tsExt.extensionPath);
    const raw = [];
    if (typeof api.registerLspMiddleware === 'function') {
        for (const method of methods) {
            api.registerLspMiddleware(method, (result, { params }) => {
                const uri = params.textDocument?.uri;
                if (uri && uri.endsWith('.svelte')) {
                    raw.push({
                        method,
                        uri,
                        position: params.position,
                        context: params.context,
                        result
                    });
                }
                return result;
            });
        }
    }
    let serverVersion;
    api.onLanguageServerInitialized((sdk) => {
        serverVersion = sdk && sdk.version;
        log('TS7 server initialized', serverVersion);
    });
    return {
        api,
        raw,
        get serverVersion() {
            return serverVersion;
        },
        /** Raw results recorded after `index` */
        rawSince(index, method) {
            return raw.slice(index).filter((entry) => entry.method === method);
        }
    };
}

async function waitForSvelteLanguageServer(timeout = 60000) {
    const svelteExt = vscode.extensions.getExtension('svelte.svelte-vscode');
    await waitFor(() => svelteExt.isActive, timeout);
    return waitFor(() => {
        try {
            const ls = svelteExt.exports.getLanguageServer();
            return ls && ls.isRunning() && ls.initializeResult ? ls : undefined;
        } catch {
            return undefined;
        }
    }, timeout);
}

/** Waits until the diagnostics of `uri` didn't change for `quietMs` */
async function waitForStableDiagnostics(uri, { quietMs = 4000, timeout = 30000 } = {}) {
    let last = '';
    let stableSince = Date.now();
    await waitFor(
        () => {
            const current = JSON.stringify(
                vscode.languages.getDiagnostics(uri).map(serializeDiagnostic)
            );
            if (current !== last) {
                last = current;
                stableSince = Date.now();
            }
            return Date.now() - stableSince > quietMs;
        },
        timeout,
        500
    );
    return vscode.languages.getDiagnostics(uri).map(serializeDiagnostic);
}

function serializeRange(range) {
    return [range.start.line, range.start.character, range.end.line, range.end.character];
}

function serializeDiagnostic(d) {
    return {
        range: serializeRange(d.range),
        code: typeof d.code === 'object' && d.code ? d.code.value : d.code,
        source: d.source,
        severity: d.severity,
        message: d.message,
        related: (d.relatedInformation || []).map((r) => r.message)
    };
}

/** LSP (raw) diagnostic -> same shape as serializeDiagnostic */
function serializeLspDiagnostic(d) {
    return {
        range: serializeRange(d.range),
        code: d.code,
        source: d.source,
        severity: d.severity,
        message: d.message,
        related: (d.relatedInformation || []).map((r) => r.message)
    };
}

/**
 * Position of `needle` in the document, plus `delta` characters.
 * Using text markers instead of line/column keeps the probes readable and robust to fixture edits.
 */
function positionOf(doc, needle, delta = 0) {
    const index = doc.getText().indexOf(needle);
    if (index === -1) {
        throw new Error(`"${needle}" not found in ${doc.uri.fsPath}`);
    }
    return doc.positionAt(index + delta);
}

module.exports = {
    sleep,
    createLogger,
    waitFor,
    setupTsExtension,
    waitForSvelteLanguageServer,
    waitForStableDiagnostics,
    serializeRange,
    serializeDiagnostic,
    serializeLspDiagnostic,
    positionOf
};
