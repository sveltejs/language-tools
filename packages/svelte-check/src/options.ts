import * as fs from 'fs';
import * as path from 'path';
import sade from 'sade';
import { URI } from 'vscode-uri';

export interface SvelteCheckCliOptions {
    workspaceUri: URI;
    outputFormat: OutputFormat;
    watch: boolean;
    preserveWatchOutput: boolean;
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
            '--config',
            'Pass a path to a svelte.config or vite.config file. The path can be relative to the workspace path or absolute. Use this when your config file has a non-standard name or location.'
        )
        .option(
            '--ignore',
            'Files/folders to ignore - relative to workspace root, comma-separated, inside quotes. Example: `--ignore "dist,build"`'
        )
        .option(
            '--fail-on-warnings',
            'Will also exit with error code when there are warnings',
            false
        )
        .option(
            '--compiler-warnings',
            'A list of Svelte compiler warning codes. Each entry defines whether that warning should be ignored or treated as an error. Warnings are comma-separated, between warning code and error level is a colon; all inside quotes. Example: `--compiler-warnings "css_unused_selector:ignore,export_let_unused:error"`'
        )
        .option(
            '--diagnostic-sources',
            'A list of diagnostic sources which should run diagnostics on your code. Possible values are `svelte`, `css`. Comma-separated, inside quotes. By default all are active. Example: `--diagnostic-sources "svelte"`'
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
            const workspaceUri = URI.file(path.resolve(opts.workspace || '.'));
            const config = getConfig(opts, workspaceUri.fsPath);
            cb({
                workspaceUri,
                outputFormat: getOutputFormat(opts),
                watch: !!opts.watch,
                preserveWatchOutput: !!opts.preserveWatchOutput,
                config,
                filePathsToIgnore:
                    opts.ignore
                        ?.split(',')
                        .map((s: string) => s.trim())
                        .filter(Boolean) || [],
                failOnWarnings: !!opts['fail-on-warnings'],
                compilerWarnings: getCompilerWarnings(opts),
                diagnosticSources: getDiagnosticSources(opts),
                threshold: getThreshold(opts)
            });
        });

    prog.parse(process.argv, {
        unknown: (arg) => `Unknown option ${arg}`
    });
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

type DiagnosticSource = 'css' | 'svelte';
const diagnosticSources: DiagnosticSource[] = ['css', 'svelte'];

function getDiagnosticSources(opts: Record<string, any>): DiagnosticSource[] {
    const sources = opts['diagnostic-sources'];
    if (sources === undefined) return diagnosticSources;
    const selected = String(sources)
        .split(',')
        .map((s) => s.trim());
    for (const source of selected) {
        if (source !== 'css' && source !== 'svelte') {
            throwError(
                `Unknown diagnostic source "${source}". Use svelte or css. Run tsc separately for type checking.`
            );
        }
    }
    return diagnosticSources.filter((source) => selected.includes(source));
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
