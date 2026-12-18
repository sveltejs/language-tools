import { svelte2tsx } from '../build';
import assert from 'assert';
import { decode } from '@jridgewell/sourcemap-codec';
import { generatedPositionFor, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { each_sample, GenerateFn, get_svelte2tsx_config, Sample } from '../helpers';
import { print_string } from './helpers';
import {
    process_transformed_text,
    is_edit_changed,
    is_edit_empty,
    is_edit_from_same_generated,
    is_test_empty,
    is_test_from_same_input,
    validate_edit_file,
    validate_test_file,
    process_content_mapper
} from './process';
import { VERSION } from 'svelte/compiler';
import { assertValidSpanMap } from '../span-map/check';

const isSvelte5Plus = Number(VERSION[0]) >= 5;
describe('sourcemaps', function () {
    // Unlike the inclusive ranges in the samples, diagnostics have an exclusive end.
    for (const [source, generated, start, end] of [
        ['<p on:click></p>', '"on:click"', 6, 11],
        ['<p on:click ></p>', '"on:click"', 6, 11],
        ['<input disabled on:x>', '"on:x"', 19, 20],
        ['<Component on:click></Component>', '"click"', 14, 19],
        ['<p use:foo></p>', 'foo', 7, 10]
    ] as const) {
        it(`maps the full directive name in ${source}`, () => {
            const { code, map } = svelte2tsx(source, { filename: 'App.svelte', isTsFile: true });
            const lines = code.split('\n');
            const line = lines.findIndex((line) => line.includes(generated));
            const column = lines[line].indexOf(generated);
            const tracer = new TraceMap(map);
            const original = (column: number) =>
                originalPositionFor(tracer, { line: line + 1, column });
            assert.strictEqual(original(column).column, start);
            assert.strictEqual(original(column + generated.length).column, end);
            if (source[end] !== '>') return;
            assert.deepStrictEqual(
                generatedPositionFor(tracer, { source: 'App.svelte', line: 1, column: end }),
                {
                    line: line + 1,
                    column: column + generated.length - (generated.endsWith('"') ? 1 : 0)
                }
            );
        });
    }

    for (const sample of each_sample(__dirname)) {
        const svelte5PlusOnly = sample.name.includes('.v5');
        if (svelte5PlusOnly && !isSvelte5Plus) {
            continue;
        }
        if (!svelte5PlusOnly && isSvelte5Plus) {
            continue;
        }

        if (process.env.CI) {
            sample.checkDirectory({
                required: isSvelte5Plus
                    ? ['*.svelte', 'mappings.jsx', 'test.jsx', 'span_mapping.txt']
                    : ['*.svelte', 'mappings.jsx', 'test.jsx'],
                allowed: isSvelte5Plus ? [] : ['span_mapping.txt']
            });
        } else {
            sample.checkDirectory({
                required: ['*.svelte'],
                allowed: [
                    'mappings.jsx',
                    'test.jsx',
                    'test.edit.jsx',
                    'output.tsx',
                    'span_mapping.txt'
                ]
            });
            maybe_generate(sample, regenerate);
            sample.onError(function (generate, err) {
                const skip = (err as Error).message.includes('SourceMapping changed');
                regenerate(generate, skip);
            });
        }

        sample.it(function () {
            const parsed = parse(sample);

            parsed.each_test_range(
                sample.get('test.jsx'),
                function (actual, expected) {
                    assert.strictEqual(actual, expected);
                },
                function () {
                    throw new Error(`Invalid test file format`);
                },
                function (ranges) {
                    throw new Error(
                        `Could not find the following snippets in generated output\n` +
                            ranges.map((range) => `\t"${print_string(range[2])}"`).join('\n') +
                            (process.env.CI
                                ? ''
                                : `\nTo edit ranges : ${sample.cmd('test.edit.jsx')}`)
                    );
                }
            );

            assert.strictEqual(
                parsed.print_mappings(),
                sample.get('mappings.jsx'),
                `SourceMapping changed, run tests with --auto to update them`
            );

            if (isSvelte5Plus) {
                assert.strictEqual(
                    parsed.print_span_mappings(),
                    sample.get('span_mapping.txt'),
                    `SourceMapping changed, run tests with --auto to update them`
                );
            }
        });

        function regenerate(generate: GenerateFn, skip = false) {
            const parsed = parse(sample);
            generate_output_and_mappings_file(generate, parsed, skip);
            if (!sample.has('test.jsx')) generate('test.jsx', parsed.generate_test(), skip);
            generate('test.edit.jsx', parsed.generate_test_edit(sample.get('test.jsx')), false);
        }
    }
});

/**
 * Maybe generates test result files depending on the currently existing files.
 */
function maybe_generate(sample: Sample, regenerate: (generate: GenerateFn) => void) {
    const svelteFile = sample.find_file('*.svelte');

    if (sample.hasOnly(svelteFile)) {
        return sample.generateDeps(regenerate);
    }

    if (sample.has('test.edit.jsx')) {
        const edit = sample.get('test.edit.jsx');

        try {
            validate_edit_file(edit);
        } catch (err) {
            return sample.generateDeps(function (generate) {
                generate_output_and_mappings_file(generate, parse(sample));
                throw err;
            });
        }

        const edit_changed = is_edit_changed(edit);

        if (edit_changed || !sample.has('test.jsx')) {
            return sample.generateDeps(function (generate) {
                const parsed = parse(sample);
                if (is_edit_empty(edit)) {
                    generate('test.jsx', parsed.generate_test());
                    generate('test.edit.jsx', parsed.generate_test_edit());
                    generate_output_and_mappings_file(generate, parsed);
                    return;
                }
                if (is_edit_from_same_generated(edit, parsed.generated)) {
                    const new_test = parsed.generate_test(edit);
                    generate('test.jsx', new_test);
                    generate('test.edit.jsx', parsed.generate_test_edit(new_test));
                    generate_output_and_mappings_file(generate, parsed);
                    return;
                }
                const err = edit_changed ? 'apply changes made to' : 'generate "test.jsx" from';
                throw new Error(
                    '' +
                        `Failed to ${err} "test.edit.jsx" as it is based on a stale output.\n` +
                        `\tEither reverse output changes or delete "test.edit.jsx" manually before running tests again\n` +
                        `\tcmd-click : ${sample.cmd('test.edit.jsx')}\n`
                );
            });
        }
    }

    if (!sample.has('mappings.jsx') || (!sample.has('test.jsx') && !sample.has('test.edit.jsx'))) {
        return sample.generateDeps(regenerate);
    }

    const test = sample.get('test.jsx');
    try {
        validate_test_file(test);
    } catch (err) {
        return sample.generateDeps(function (generate) {
            generate_output_and_mappings_file(generate, parse(sample));
            throw err;
        });
    }
    if (!is_test_from_same_input(test, sample.get(svelteFile))) {
        return sample.generateDeps(function (generate) {
            const parsed = parse(sample);
            generate_output_and_mappings_file(generate, parsed);
            generate('test.edit.jsx', parsed.generate_test_edit());
            if (is_test_empty(test)) {
                generate('test.jsx', parsed.generate_test());
                return;
            }
            throw new Error(
                '' +
                    `Test input at "${svelteFile}" changed, thus making "test.jsx" invalid.\n` +
                    `\tEither manually re-select all tested ranges in the newly generated "test.edit.jsx", delete "test.jsx" or undo input changes.\n` +
                    `\tcmd-click : ${sample.cmd('test.edit.jsx')}\n`
            );
        });
    }
}

function generate_output_and_mappings_file(generate: GenerateFn, parsed: Parsed, skip = false) {
    generate('output.tsx', parsed.inline, false);
    generate('mappings.jsx', parsed.print_mappings(), skip);
    if (isSvelte5Plus) {
        generate('span_mapping.txt', parsed.print_span_mappings(), skip);
    }
}

type Parsed = ReturnType<typeof process_transformed_text> & {
    generated: string;
    inline: string;
    print_span_mappings(): string;
};
const cache = new WeakMap<Sample, Parsed>();

/**
 * Generates svelte2tsx-output and mappings and prepares methods for
 * generating further test output files.
 */
function parse(sample: Sample): Parsed {
    if (!cache.has(sample)) {
        const filename = sample.find_file('*.svelte');
        const original = sample.get(filename);
        const config = get_svelte2tsx_config(
            {
                filename
            },
            sample.name
        );
        const { code, map } = svelte2tsx(original, config);
        let print_span_mappings = () => '';
        if (isSvelte5Plus) {
            const content_mapper_result = svelte2tsx(original, {
                ...config,
                generateSpanMapping: true
            });
            const {
                code: content_mapper_code,
                spanMappings,
                diagnosticDirectives
            } = content_mapper_result;
            assertValidSpanMap(original, content_mapper_result);
            ({ print: print_span_mappings } = process_content_mapper(
                original,
                content_mapper_code,
                spanMappings,
                diagnosticDirectives?.directives ?? []
            ));
        }

        map.file = 'output.tsx';
        map.sources = [filename];
        map.sourcesContent = [original];

        const mapped = process_transformed_text(original, code, decode(map.mappings) as any);
        cache.set(sample, {
            ...mapped,
            generated: code,
            inline: code + `\n//# sourceMappingURL=${map.toUrl()}`,
            print_span_mappings
        });
    }
    return cache.get(sample);
}
