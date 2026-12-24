import * as path from 'path';

interface LanguageServerSettings {
    'ls-path'?: string;
    runtime?: string;
    'runtime-args'?: string[];
    port?: number;
}

export function getLanguageServerLaunchConfig(
    settings: LanguageServerSettings,
    isTrusted: boolean,
    rootPath: string | undefined,
    addStripTypesFlag: boolean
) {
    // The server path, the runtime, its arguments and the inspector port are only taken from the
    // settings in a trusted workspace. Otherwise the bundled server runs on VS Code's own Node
    // without any extras.
    const { lsPath, lsPathWarning } = resolveLsPath(
        isTrusted ? settings['ls-path'] : undefined,
        rootPath
    );
    const serverRuntime = isTrusted && settings.runtime ? settings.runtime : undefined;

    const runExecArgv: string[] = [];
    if (!serverRuntime && addStripTypesFlag) {
        runExecArgv.push('--experimental-strip-types');
    }
    if (isTrusted && settings['runtime-args'] !== undefined) {
        runExecArgv.push(...settings['runtime-args']);
    }

    const configuredPort = settings.port ?? -1;
    const port =
        isTrusted &&
        Number.isInteger(configuredPort) &&
        configuredPort >= 0 &&
        configuredPort <= 65535
            ? configuredPort
            : -1;
    const debugArgs = ['--nolazy'];
    if (port < 0) {
        debugArgs.push('--inspect=6009');
    } else {
        runExecArgv.push(`--inspect=${port}`);
    }
    debugArgs.push(...runExecArgv);

    return { lsPath, lsPathWarning, serverRuntime, runExecArgv, debugArgs, port };
}

function resolveLsPath(configuredPath: string | undefined, rootPath: string | undefined) {
    if (!configuredPath?.trim()) {
        return {};
    }

    let candidate = configuredPath;
    if (!path.isAbsolute(candidate)) {
        if (!rootPath) {
            return {
                lsPathWarning: `Cannot resolve the relative svelte.language-server.ls-path "${candidate}" without an open workspace folder. Using the bundled Svelte language server.`
            };
        }
        candidate = path.join(rootPath, candidate);
    }

    try {
        return { lsPath: require.resolve(candidate) };
    } catch {
        return {
            lsPathWarning: `Cannot resolve svelte.language-server.ls-path at "${candidate}". Using the bundled Svelte language server.`
        };
    }
}
