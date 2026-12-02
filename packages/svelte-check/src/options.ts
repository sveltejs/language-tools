import * as fs from 'fs';
import * as path from 'path';
import sade from 'sade';
import { URI } from 'vscode-uri';
import { getImpliedTypeScript7, ImpliedTypeScript7 } from './typescriptVersions';

export interface SvelteCheckCliOptions {
    workspaceUri: URI;
    outputFormat: OutputFormat;
    watch: boolean;
    preserveWatchOutput: boolean;
    incremental: boolean;
    tsgo: boolean;
    tsgoExperimental: boolean;
    /**
     * TypeScript diagnostics from TypeScript 7 through its API, with `.svelte` files transformed by
     * the content mapper configured in the tsconfig. Experimental. Also when `typescript` is
     * TypeScript 7.1 or newer, or tsrs 7.1 or newer is installed without TypeScript 5 or 6, without
     * the flag.
     */
    experimentalTs7: boolean;
    tsconfig?: string;
    config?: string;
    filePathsToIgnore: string[];
    failOnWarnings: boolean;
    compilerWarnings: Record<string, 'error' | 'ignore'>;
    diagnosticSources: DiagnosticSource[];
    threshold: Threshold;
}

export function parseOptions(cb: (opts: SvelteCheckCliOptions) => any) {
    const prog = sade('svelte-check', true)
        .version(require('../../package.json').version) // ends up in dist/src, that's why we go two levels up
        .option(
            '--workspace',
            'Path to your workspace. All subdirectories except node_modules and those listed in `--ignore` are checked. Defaults to current working directory.'
        )
        .option(
            '--output',
            'What output format to use. Options are human, human-verbose, machine, machine-verbose.'
        )
        .option(
            '--watch',
            'Will not exit after one pass but keep watching files for changes and rerun diagnostics',
            false
        )
        .option('--preserveWatchOutput', 'Do not clear the screen in watch mode', false)
        .option(
            '--experimental-ts7',
            'Experimental: TypeScript diagnostics from TypeScript ^7.1, which checks Svelte files with the Svelte content mapper. Implied when `typescript` is TypeScript 7.1 or newer, or when tsrs 7.1 or newer is installed without TypeScript next to it; use the flag when TypeScript 7.1 is installed as `@typescript/native` or tsrs next to TypeScript 5 or 6. Needs `@sveltejs/ts-content-mapper`, a `contentMappers` entry in the tsconfig, and Svelte 5. See the README.',
            false
        )
        .option(
            '--incremental',
            'Legacy: incremental checks with a disk cache of svelte2tsx outputs, checked by the `tsc` of TypeScript 5 or 6. Requires writing transpiled Svelte files to disk (.svelte-kit if available, else .svelte-check)',
            false
        )
        .option(
            '--tsgo',
            'Legacy: like --incremental, but checked by the `tsc` of TypeScript 7 installed as `@typescript/native` (TypeScript 5 or 6 is still needed as `typescript`). For TypeScript 7.1, use --experimental-ts7 instead. Requires writing transpiled Svelte files to disk (.svelte-kit if available, else .svelte-check)',
            false
        )
        .option(
            '--tsgo-experimental-api',
            'Legacy: TypeScript diagnostics from TypeScript 7 installed as `@typescript/native` through its API, with TypeScript 5 or 6 still needed as `typescript`. Does not support content mappers. For TypeScript 7.1, use --experimental-ts7 instead. Cannot be used with --incremental or --tsgo. Experimental feature, might break without warning.',
            false
        )
        .option(
            '--tsconfig',
            'Pass a path to a tsconfig or jsconfig file. The path can be relative to the workspace path or absolute. Doing this means that only files matched by the files/include/exclude pattern of the config file are diagnosed. It also means that errors from TypeScript and JavaScript files are reported. When not given, searches for the next upper tsconfig/jsconfig in the workspace path.'
        )
        .option(
            '--config',
            'Pass a path to a svelte.config or vite.config file. The path can be relative to the workspace path or absolute. Use this when your config file has a non-standard name or location. If there are any Svelte config files below this config file, they will be ignored.'
        )
        .option(
            '--no-tsconfig',
            'Use this if you only want to check the Svelte files found in the current directory and below and ignore any JS/TS files (they will not be type-checked)',
            false
        )
        .option(
            '--ignore',
            'Only has an effect when using `--no-tsconfig` option. Files/folders to ignore - relative to workspace root, comma-separated, inside quotes. Example: `--ignore "dist,build"`'
        )
        .option(
            '--fail-on-warnings',
            'Will also exit with error code when there are warnings',
            false
        )
        .option(
            '--compiler-warnings',
            'A list of Svelte compiler warning codes. Each entry defines whether that warning should be ignored or treated as an error. Warnings are comma-separated, between warning code and error level is a colon; all inside quotes. Example: `--compiler-warnings "css-unused-selector:ignore,unused-export-let:error"`'
        )
        .option(
            '--diagnostic-sources',
            'A list of diagnostic sources which should run diagnostics on your code. Possible values are `js` (includes TS), `svelte`, `css`. Comma-separated, inside quotes. By default all are active. Example: `--diagnostic-sources "js,svelte"`'
        )
        .option(
            '--threshold',
            'Filters the diagnostics to display. `error` will output only errors while `warning` will output warnings and errors.',
            'warning'
        )
        // read by sade and preprocessor like sass
        .option('--color', 'Force enabling of color output', false)
        .option('--no-color', 'Force disabling of color output', false)
        .action((opts) => {
            const workspaceUri = getWorkspaceUri(opts);
            const tsconfig = getTsconfig(opts, workspaceUri.fsPath);
            const config = getConfig(opts, workspaceUri.fsPath);
            // With TypeScript 7.1 as `typescript`, or tsrs 7.1 without TypeScript 5 or 6, the
            // TypeScript 7 support is the only way
            const impliedTypeScript7 = opts[TS7_OPTION]
                ? undefined
                : getImpliedTypeScript7(tsconfig ? path.dirname(tsconfig) : workspaceUri.fsPath);
            const experimentalTs7 = !!opts[TS7_OPTION] || !!impliedTypeScript7;

            if (opts.ignore && tsconfig) {
                throwError('`--ignore` only has an effect when using `--no-tsconfig`');
            }
            if (experimentalTs7) {
                validateTs7Options(opts, tsconfig, impliedTypeScript7);
            }

            cb({
                workspaceUri,
                outputFormat: getOutputFormat(opts),
                watch: !!opts.watch,
                preserveWatchOutput: !!opts.preserveWatchOutput,
                incremental: !!opts.incremental,
                tsgo: !!opts.tsgo,
                tsconfig,
                config,
                filePathsToIgnore: opts.ignore?.split(',') || [],
                failOnWarnings: !!opts['fail-on-warnings'],
                compilerWarnings: getCompilerWarnings(opts),
                diagnosticSources: getDiagnosticSources(opts),
                threshold: getThreshold(opts),
                tsgoExperimental: !!opts['tsgo-experimental-api'],
                experimentalTs7
            });
        });

    prog.parse(process.argv, {
        unknown: (arg) => `Unknown option ${arg}`
    });
}

const TS7_OPTION = 'experimental-ts7';
const TS7_FLAG = '--' + TS7_OPTION;

function validateTs7Options(
    opts: Record<string, any>,
    tsconfig: string | undefined,
    impliedTypeScript7: ImpliedTypeScript7 | undefined
) {
    const reason = impliedTypeScript7
        ? `With ${
              impliedTypeScript7.moduleName === 'typescript'
                  ? `TypeScript ${impliedTypeScript7.version} as \`typescript\``
                  : `${impliedTypeScript7.moduleName} ${impliedTypeScript7.version} (and no TypeScript 5 or 6 as \`typescript\`)`
          }, svelte-check uses its experimental TypeScript 7 support, which`
        : TS7_FLAG;
    const conflicting = ['incremental', 'tsgo', 'tsgo-experimental-api'].filter(
        (option) => opts[option]
    );
    if (opts['no-tsconfig'] || process.argv.includes('--no-tsconfig')) {
        conflicting.push('no-tsconfig');
    }
    if (conflicting.length) {
        throwError(
            `${reason} cannot be used with ${conflicting.map((option) => '--' + option).join(', ')}` +
                (impliedTypeScript7 && conflicting.some((option) => option !== 'no-tsconfig')
                    ? ' (--incremental, --tsgo and --tsgo-experimental-api need TypeScript 5 or 6 as `typescript`)'
                    : '')
        );
    }
    if (!tsconfig) {
        throwError(`${reason} requires a tsconfig/jsconfig file`);
    }
}

const outputFormats = ['human', 'human-verbose', 'machine', 'machine-verbose'] as const;
type OutputFormat = (typeof outputFormats)[number];

function getOutputFormat(opts: Record<string, any>): OutputFormat {
    if (opts.output && outputFormats.includes(opts.output)) {
        return opts.output;
    } else if (process.env.CLAUDECODE === '1') {
        // https://github.com/sveltejs/language-tools/issues/2868
        return 'machine';
    } else {
        return 'human-verbose';
    }
}

function getWorkspaceUri(opts: Record<string, any>) {
    let workspaceUri;
    let workspacePath = opts.workspace;
    if (workspacePath) {
        if (!path.isAbsolute(workspacePath)) {
            workspacePath = path.resolve(process.cwd(), workspacePath);
        }
        workspaceUri = URI.file(workspacePath);
    } else {
        workspaceUri = URI.file(process.cwd());
    }
    return workspaceUri;
}

function findFile(searchPath: string, fileName: string) {
    try {
        for (;;) {
            const filePath = path.join(searchPath, fileName);
            if (fs.existsSync(filePath)) {
                return filePath;
            }
            const parentPath = path.dirname(searchPath);
            if (parentPath === searchPath) {
                return;
            }
            searchPath = parentPath;
        }
    } catch (e) {
        return;
    }
}

function getTsconfig(myArgs: Record<string, any>, workspacePath: string) {
    // Work around undocumented behavior in Sade where `no-tsconfig` is never true / means "tsconfig is false"
    if (myArgs['no-tsconfig'] || process.argv.includes('--no-tsconfig')) {
        return undefined;
    }
    let tsconfig: string | undefined =
        typeof myArgs.tsconfig === 'string' ? myArgs.tsconfig : undefined;
    if (!tsconfig) {
        const ts = findFile(workspacePath, 'tsconfig.json');
        const js = findFile(workspacePath, 'jsconfig.json');
        tsconfig = !!ts && (!js || ts.length >= js.length) ? ts : js;
    }
    if (tsconfig && !path.isAbsolute(tsconfig)) {
        tsconfig = path.join(workspacePath, tsconfig);
    }
    if (tsconfig && !fs.existsSync(tsconfig)) {
        throwError('Could not find tsconfig/jsconfig file at ' + myArgs.tsconfig);
    }
    return tsconfig;
}

function getConfig(myArgs: Record<string, any>, workspacePath: string) {
    let config: string | undefined = typeof myArgs.config === 'string' ? myArgs.config : undefined;
    if (config && !path.isAbsolute(config)) {
        config = path.join(workspacePath, config);
    }
    if (config && !fs.existsSync(config)) {
        throwError('Could not find config file at ' + myArgs.config);
    }
    return config;
}

function throwError(msg: string) {
    throw new Error('Invalid svelte-check CLI args: ' + msg);
}

function getCompilerWarnings(opts: Record<string, any>) {
    return stringToObj(opts['compiler-warnings']);

    function stringToObj(str = '') {
        return str
            .split(',')
            .map((s) => s.trim())
            .filter((s) => !!s)
            .reduce(
                (settings, setting) => {
                    const [name, val] = setting.split(':');
                    if (val === 'error' || val === 'ignore') {
                        settings[name] = val;
                    }
                    return settings;
                },
                <Record<string, 'error' | 'ignore'>>{}
            );
    }
}

type DiagnosticSource = 'js' | 'css' | 'svelte';
const diagnosticSources: DiagnosticSource[] = ['js', 'css', 'svelte'];

function getDiagnosticSources(opts: Record<string, any>): DiagnosticSource[] {
    const sources = opts['diagnostic-sources'];
    return sources
        ? sources
              .split(',')
              ?.map((s: string) => s.trim())
              .filter((s: any) => diagnosticSources.includes(s))
        : diagnosticSources;
}

const thresholds = ['warning', 'error'] as const;
type Threshold = (typeof thresholds)[number];

function getThreshold(opts: Record<string, any>): Threshold {
    if (thresholds.includes(opts.threshold)) {
        return opts.threshold;
    } else {
        console.warn(`Invalid threshold "${opts.threshold}", using "warning" instead`);
        return 'warning';
    }
}
