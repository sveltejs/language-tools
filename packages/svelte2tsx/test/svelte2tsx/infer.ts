import assert from 'assert';
import { parse, VERSION } from 'svelte/compiler';
import { svelte2tsx } from '../build';

describe('svelte2tsx script language inference', () => {
    const cases: [string, string, boolean, number?][] = [
        ['no script', '<p>Hello</p>', false],
        ['plain script', '<script>export let value = 1;</script>{value}', false],
        ['JavaScript', '<script lang="js">export let value = 1;</script>{value}', false],
        ['TypeScript', '<script lang="ts">export let value: number;</script>{value}', true],
        [
            'TypeScript snippet',
            '<script lang="ts">let value = 1;</script>{#snippet item()}<p>{value}</p>{/snippet}{@render item()}',
            true,
            5
        ],
        [
            'JavaScript snippet',
            '<script>let value = 1;</script>{#snippet item()}<p>{value}</p>{/snippet}{@render item()}',
            false,
            5
        ],
        [
            'typescript alias',
            '<script lang="typescript">export let value: number;</script>{value}',
            true
        ],
        ['unquoted lang', '<script lang=ts>export let value: number;</script>{value}', true],
        [
            'module context',
            '<script context="module" lang="ts">export const value = 1;</script>',
            true
        ],
        [
            'module attribute',
            '<script module lang="typescript">export const value = 1;</script>',
            true,
            5
        ],
        [
            'TS module with JS instance',
            '<script context="module" lang="ts">export const value = 1;</script><script>let local = value;</script>{local}',
            true
        ],
        [
            'JS module with TS instance',
            '<script context="module">export const value = 1;</script><script lang="ts">let local: number = value;</script>{local}',
            true
        ],
        ['nested element script', '<div><script lang="ts">let nested = 1;</script></div>', false],
        [
            'nested block script',
            '{#if true}<script lang="typescript">let nested = 1;</script>{/if}',
            false
        ],
        [
            'nested TS script with JS instance',
            '<script>let value = 1;</script><div><script lang="ts">let nested = 1;</script></div>{value}',
            false
        ],
        [
            'commented script',
            '<!-- <script lang="ts">let value = 1;</script> --><p>Hello</p>',
            false
        ],
        [
            'non-lang attribute',
            '<script data-lang="ts">export let value = 1;</script>{value}',
            false
        ]
    ];

    for (const [name, input, expected, minimumVersion = 3] of cases) {
        const test = Number(VERSION.split('.')[0]) >= minimumVersion ? it : it.skip;
        test(`infers ${name} like an explicit boolean`, () => {
            for (const generateSpanMapping of [false, true]) {
                const options = { emitJsDoc: true, generateSpanMapping };
                const inferred = svelte2tsx(input, { ...options, isTsFile: 'infer' });
                const explicit = svelte2tsx(input, { ...options, isTsFile: expected });
                assert.equal(inferred.isTsFile, expected);
                assert.equal(inferred.code, explicit.code);
                assert.deepStrictEqual(inferred.spanMappings, explicit.spanMappings);
                assert.deepStrictEqual(
                    inferred.diagnosticDirectives,
                    explicit.diagnosticDirectives
                );
            }
        });
    }

    it('parses the template only once when inferring', () => {
        let calls = 0;
        const result = svelte2tsx(
            '<script context="module" lang="ts">export const value = 1;</script><script>let local = value;</script>{local}',
            {
                isTsFile: 'infer',
                parse: ((input, options) => {
                    calls++;
                    return parse(input, options);
                }) as typeof parse
            }
        );
        assert.equal(result.isTsFile, true);
        assert.equal(calls, 1);
    });

    it('keeps boolean overrides and the default instead of inferring implicitly', () => {
        const typed = '<script lang="ts">export let value = 1;</script>{value}';
        const plain = '<script>export let value = 1;</script>{value}';
        assert.equal(svelte2tsx(typed).isTsFile, false);
        assert.equal(svelte2tsx(typed, { isTsFile: false }).isTsFile, false);
        assert.equal(svelte2tsx(plain, { isTsFile: true }).isTsFile, true);
    });

    it('returns the inferred kind in declaration mode, with and without span mappings', () => {
        for (const input of [
            '<script lang="ts">export let value: number;</script>{value}',
            '<script>export let value = 1;</script>{value}'
        ]) {
            const expected = input.includes('lang="ts"');
            for (const generateSpanMapping of [false, true]) {
                const options = { mode: 'dts' as const, emitJsDoc: true, generateSpanMapping };
                const inferred = svelte2tsx(input, { ...options, isTsFile: 'infer' });
                const explicit = svelte2tsx(input, { ...options, isTsFile: expected });
                assert.equal(inferred.isTsFile, expected);
                assert.equal(inferred.code, explicit.code);
                assert.deepStrictEqual(inferred.spanMappings, explicit.spanMappings);
            }
        }
    });
});
