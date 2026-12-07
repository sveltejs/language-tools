// @ts-check
// Standalone parser regression tests. No build or compiler/API process is needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { test } = require('node:test');
const ts = require('typescript');

// The CLI is bundled rather than emitted as individual modules. Transpile just this pure parser
// for focused tests; its language-server import is type-only and disappears from the output.
const parserPath = path.join(__dirname, 'src/ts7/diagnostics.ts');
const parserModule = new Module(parserPath, module);
parserModule.filename = parserPath;
parserModule.paths = module.paths;
parserModule._compile(
    ts.transpileModule(fs.readFileSync(parserPath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 }
    }).outputText,
    parserPath
);
/** @type {(output: string, cwd: string) => import('svelte-language-server/svelte-check-ts7').SvelteCheckTs7CliDiagnostic[]} */
const parse = parserModule.exports.parseTypeScriptDiagnostics;
const cwd = '/project';

/** @param {number} line @param {number} character */
const pos = (line, character) => ({ line, character });

test('plain diagnostics retain complete deeply nested/long chains, not a fixed lookahead', () => {
    const chain = Array.from({ length: 50 }, (_, i) => `${'  '.repeat(i + 1)}Chain ${i}.`);
    const [item, second] = parse(
        `src/App.svelte(2,5): error TS2769: No overload matches this call.\n${chain.join('\n')}\nsrc/lib.ts(3,2): warning TS6133: Unused.\n`,
        cwd
    );
    assert.equal(item.diagnostic.message, `No overload matches this call.\n${chain.join('\n')}`);
    assert.equal(item.filePath, '/project/src/App.svelte');
    assert.deepEqual(item.diagnostic.range, { start: pos(1, 4), end: pos(1, 5) });
    assert.equal(item.diagnostic.source, undefined);
    assert.equal(second.diagnostic.severity, 2);
});

test('pretty underlines after a long message provide the end range', () => {
    const chain = Array.from({ length: 20 }, (_, i) => `  Overload ${i} failed.`).join('\n');
    const [item] = parse(
        `file.ts:10:7 - error TS2345: Argument is incompatible.\n${chain}\n\n10 call(argument);\n         ~~~~~~~~\n\nFound 1 error in file.ts:10\n`,
        cwd
    );
    assert.deepEqual(item.diagnostic.range, { start: pos(9, 6), end: pos(9, 14) });
    assert.equal(item.generatedText, 'call(argument);');
    assert.equal(item.diagnostic.message, `Argument is incompatible.\n${chain}`);
});

test('multiline pretty underlines produce a multiline range and collect only primary excerpts', () => {
    const [item] = parse(
        'file.ts:2:6 - error TS2345: Missing required properties.\n\n' +
            '2 call({\n       ~~\n' +
            '3   value: 1\n  ~~~~~~~~~~\n' +
            '4 });\n  ~\n\n' +
            '  types.ts:99:1 - The expected type is declared here.\n' +
            '    99 interface Expected {}\n       ~~~~~~~~~~~~~~~~~~~~~\n',
        cwd
    );
    assert.deepEqual(item.diagnostic.range, { start: pos(1, 5), end: pos(3, 1) });
    assert.equal(item.generatedText, 'call({\n  value: 1\n});');
    assert.equal(item.diagnostic.message, 'Missing required properties.');
});

test('native truncated multiline excerpts retain the final line/end after an ellipsis gutter', () => {
    const [item] = parse(
        'test.ts:2:4 - error TS2741: A required property is missing.\n\n' +
            '  2 fn({\n       ~\n  3   p0: 0,\n    ~~~~~~~~\n... \n' +
            ' 17   p14: 14,\n    ~~~~~~~~~~\n 18 });\n    ~\n\n' +
            "  test.ts:1:25 - 'required' is declared here.\n" +
            '    1 declare function fn(x: {required: number}): void;\n                              ~~~~~~~~\n',
        cwd
    );
    assert.deepEqual(item.diagnostic.range, { start: pos(1, 3), end: pos(17, 1) });
    assert.equal(item.generatedText, 'fn({\n  p0: 0,\n  p14: 14,\n});');
    assert.equal(item.diagnostic.message, 'A required property is missing.');
});

test('related locations never overwrite the primary range, excerpt or message', () => {
    const [item] = parse(
        'a.ts:1:7 - error TS2322: Incompatible.\n\n1 const x = 1;\n        ~\n\n' +
            "  b.ts:100:1 - The expected type comes from property 'x'.\n" +
            '    100 interface X { x: string }\n        ~~~~~~~~~~~~~~~~~~~~~~~~~\n',
        cwd
    );
    assert.deepEqual(item.diagnostic.range, { start: pos(0, 6), end: pos(0, 7) });
    assert.equal(item.generatedText, 'const x = 1;');
    assert.equal(item.diagnostic.message, 'Incompatible.');
});

test('ANSI escapes, CRLF, OSC links and Windows paths are parsed independently of host OS', () => {
    const [item] = parse(
        '\x1b[96mC:\\work dir\\(test)\\App.svelte\x1b[0m:\x1b[93m2\x1b[0m:4 - \x1b[91merror\x1b[0m TS2322: Bad.\r\n' +
            '\r\n\x1b[7m2\x1b[0m abcdef\r\n     \x1b[91m~~~\x1b[0m\r\n' +
            '\x1b]8;;https://example.com\x07\x1b]8;;\x07',
        'C:\\work dir'
    );
    assert.equal(item.filePath, 'C:\\work dir\\(test)\\App.svelte');
    assert.deepEqual(item.diagnostic.range, { start: pos(1, 3), end: pos(1, 6) });
});

test('plain Windows and UNC file names, including colons and parentheses', () => {
    const items = parse(
        'C:\\project\\file (copy).ts(4,2): error TS2304: Missing.\n' +
            '\\\\server\\share\\file.ts(1,1): error TS2322: Bad.\n' +
            'src\\relative.ts(2,3): error TS2322: Bad.',
        'C:\\project'
    );
    assert.equal(items[0].filePath, 'C:\\project\\file (copy).ts');
    assert.equal(items[1].filePath, '\\\\server\\share\\file.ts');
    assert.equal(items[2].filePath, 'C:\\project\\src\\relative.ts');
});

test('mapper diagnostics retain source, signed code and documentation URL', () => {
    const [item] = parse(
        'App.svelte:1:8 - error svelte-1: Expected whitespace\nhttps://svelte.dev/e/expected_whitespace\n\n1 <p x="a"y="b">\n         ~\n',
        cwd
    );
    assert.equal(item.diagnostic.source, 'svelte');
    assert.equal(item.diagnostic.code, -1);
    assert.equal(
        item.diagnostic.message,
        'Expected whitespace\nhttps://svelte.dev/e/expected_whitespace'
    );
    assert.deepEqual(item.diagnostic.range, { start: pos(0, 7), end: pos(0, 8) });
});

test('global and positionless config diagnostics have an explicit unknown position', () => {
    const items = parse(
        "error TS5083: Cannot read file '/missing/config.json'.\n" +
            '  The file is in the program because:\n    Entry point.\n' +
            "tsconfig.json: error TS5023: Unknown compiler option 'x'.\n" +
            'tsconfig.json(1,2): error TS5024: Expected a string.\n',
        cwd
    );
    assert.equal(items.length, 3);
    assert.equal(items[0].filePath, null);
    assert.deepEqual(items[0].diagnostic.range, { start: pos(0, 0), end: pos(0, 0) });
    assert.equal(items[0].diagnostic.data.positionUnknown, true);
    assert.equal(items[1].filePath, '/project/tsconfig.json');
    assert.equal(items[1].diagnostic.data.positionUnknown, true);
    assert.equal(items[2].diagnostic.data, undefined);
});

test('virtual 18074 prose is recognized at every chain depth and removed, not the actual chain', () => {
    const note =
        "This location is in virtual code produced by the content mapper 'svelte' and has no corresponding location in the original file.";
    const message =
        'No overload matches this call.\n  The last overload gave the following error.\n    Argument of type number is not assignable.';
    const [item] = parse(
        'App.svelte:6:40 - error TS2769: ' +
            message +
            '\n      ' +
            note +
            '\n    ' +
            note +
            '\n  ' +
            note +
            '\n\n' +
            '6 let $count = __sveltets_2_store_get(count);\n                                         ~~~~~\n',
        cwd
    );
    assert.equal(item.inVirtualCode, true);
    assert.equal(item.diagnostic.message, message);
    assert.equal(item.generatedText, 'let $count = __sveltets_2_store_get(count);');
});

test('a virtual related declaration does not turn a mapped missing-prop error into virtual code', () => {
    // Captured shape from native TS 7.1.1-rc: the error is on <Jsdoc />, while the declaration
    // of its required prop is in Jsdoc.svelte's generated return value.
    const [item] = parse(
        "Index.svelte:2:2 - error TS2741: Property 'b' is missing in type '{}' but required in type '{ b: boolean; }'.\n\n" +
            '2 <Jsdoc />\n   ~~~~~\n\n' +
            "  Jsdoc.svelte:12:23 - 'b' is declared here.\n" +
            "  This location is in virtual code produced by the content mapper 'svelte' and has no corresponding location in the original file.\n" +
            '    12 b: b}, exports: {}, bindings: "" }}\n                             ~~~~\n',
        cwd
    );
    assert.equal(item.inVirtualCode, undefined);
    assert.equal(item.generatedText, '<Jsdoc />');
    assert.deepEqual(item.diagnostic.range, { start: pos(1, 1), end: pos(1, 6) });
    assert.equal(
        item.diagnostic.message,
        "Property 'b' is missing in type '{}' but required in type '{ b: boolean; }'."
    );
});

test('plain virtual diagnostic has no generated excerpt but retains virtual identity', () => {
    const [item] = parse(
        'App.svelte(999,100): error TS2345: Bad argument.\n  This location is in virtual code produced by the content mapper x.\n',
        cwd
    );
    assert.equal(item.inVirtualCode, true);
    assert.equal(item.generatedText, undefined);
    assert.equal(item.diagnostic.message, 'Bad argument.');
});

test('compiler summaries, statistics, file lists and unrelated output are not diagnostics/messages', () => {
    const items = parse(
        'Starting compilation...\n' +
            'file.ts(1,1): error TS2304: Missing.\n\n' +
            '/project/file.ts\nFiles: 2\nCheck time: 0.01s\nFound 1 error.\n' +
            '[12:00:00] Watching for file changes.\n',
        cwd
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].diagnostic.message, 'Missing.');
    assert.deepEqual(parse('Files: 0\nFound 0 errors.\n', cwd), []);
});

test('partial output at EOF retains the final diagnostic and complete chain', () => {
    const [item] = parse('file.ts(1,1): error TS2322: Incompatible.\n  Property missing', cwd);
    assert.equal(item.diagnostic.message, 'Incompatible.\n  Property missing');
});

test('UTF-16 columns, tabs and Unicode in excerpts are not converted to byte offsets', () => {
    const [item] = parse('file.ts:1:5 - error TS2304: Missing.\n\n1 \t😀foo\n      ~~~\n', cwd);
    assert.deepEqual(item.diagnostic.range, { start: pos(0, 4), end: pos(0, 7) });
    assert.equal(item.generatedText, '\t😀foo');
});
