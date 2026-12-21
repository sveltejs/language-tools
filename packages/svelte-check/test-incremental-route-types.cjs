const { execFileSync } = require('child_process');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('fs');
const os = require('os');
const path = require('path');

const workspace = mkdtempSync(path.join(__dirname, '.incremental-kit-route-'));
const routes = path.join(workspace, 'src', 'routes');
const types = path.join(workspace, '.svelte-kit', 'types', 'src', 'routes');
const checker = process.env.SVCHECK_BIN || path.join(__dirname, 'dist', 'src', 'index.js');

try {
    mkdirSync(routes, { recursive: true });
    mkdirSync(types, { recursive: true });
    writeFileSync(
        path.join(workspace, 'tsconfig.json'),
        JSON.stringify({
            compilerOptions: {
                target: 'ESNext',
                moduleResolution: 'bundler',
                strict: true,
                allowJs: true,
                checkJs: true,
                skipLibCheck: true
            },
            include: ['.svelte-kit/types/**/*.d.ts', 'src/**/*']
        })
    );
    writeFileSync(
        path.join(routes, '+page.server.ts'),
        'export const load = ({ url }: { url: URL }) => ({ path: url.pathname });\n'
    );
    writeFileSync(
        path.join(routes, '+page.svelte'),
        '<script lang="ts">\n  let { data } = $props();\n  const n: number = data.path;\n</script>\n\n<p>{n}</p>\n'
    );
    writeFileSync(
        path.join(types, '$types.d.ts'),
        "export type PageData = Awaited<ReturnType<typeof import('../../../../src/routes/+page.server.js').load>>;\n"
    );

    let output = '';
    let status = 0;
    try {
        output = execFileSync(
            process.execPath,
            [
                checker,
                '--workspace',
                workspace,
                '--tsconfig',
                path.join(workspace, 'tsconfig.json'),
                '--incremental'
            ],
            { cwd: workspace, encoding: 'utf8' }
        );
    } catch (error) {
        output = `${error.stdout || ''}${error.stderr || ''}`;
        status = error.status || 1;
    }

    if (status !== 1 || !output.includes("Type 'string' is not assignable to type 'number'")) {
        console.error('expected incremental route-data type error was not reported');
        process.exitCode = 1;
    } else {
        console.log('incremental route-data type error reported');
    }
} finally {
    rmSync(workspace, { recursive: true, force: true });
}
