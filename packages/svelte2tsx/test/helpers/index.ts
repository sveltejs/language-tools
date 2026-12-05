import * as assert from 'assert';
import * as path from 'path';
import ts from 'typescript';
import { internalHelpers } from '../../src';

describe('Internal Helpers - upsertKitFile', () => {
    function upsert(file: string, source: string, expected: string) {
        const sourceFile = ts.createSourceFile('d', source, ts.ScriptTarget.Latest, true);
        const result = internalHelpers.upsertKitFile(
            ts,
            file,
            {
                clientHooksPath: 'hooks.client',
                paramsPath: 'params',
                serverHooksPath: 'hooks.server',
                universalHooksPath: 'hooks'
            },
            () => sourceFile
        );
        assert.strictEqual(result?.text, expected);
    }

    it('upserts +page.ts function', () => {
        upsert(
            '+page.ts',
            `export function load(e) { return e; }`,
            `export function load(e: import('./$types.js').PageLoadEvent) { return e; }`
        );
    });

    it('upserts +page.js function with jsdoc', () => {
        upsert(
            '+page.js',
            `export function load(e) { return e; }`,
            `/** @param {import('./$types.js').PageLoadEvent} e */ export function load(e) { return e; }`
        );
    });

    it('leaves +page.js function with jsdoc as is #1', () => {
        upsert(
            '+page.js',
            `/** @type {import('./$types.js').PageLoad} */ export function load(e) { return e; }`,
            `/** @type {import('./$types.js').PageLoad} */ export function load(e) { return e; }`
        );
    });

    it('leaves +page.js function with jsdoc as is #2', () => {
        upsert(
            '+page.js',
            `/** @param {import('./$types.js').PageLoadEvent} e */ export function load(e) { return e; }`,
            `/** @param {import('./$types.js').PageLoadEvent} e */ export function load(e) { return e; }`
        );
    });

    it('upserts handle hook const', () => {
        upsert(
            'hooks.server.ts',
            `export const handle = async ({ event, resolve }) => {};`,
            `export const handle = async ({ event, resolve }: Parameters<import('@sveltejs/kit').Handle>[0]) : ReturnType<import('@sveltejs/kit').Handle> => {};`
        );
    });

    it('upserts handle hook const with jsdoc', () => {
        upsert(
            'hooks.server.js',
            `export const handle = async ({ event, resolve }) => {};`,
            `export const handle = /** @type {import('@sveltejs/kit').Handle} */ async ({ event, resolve }) => {};`
        );
    });

    it('uses SvelteKit 3 hook imports', () => {
        const kit3Path = (file: string) => path.join(__dirname, 'fixtures', 'kit-3', 'src', file);

        upsert(
            kit3Path('hooks.server.ts'),
            `export function handleError(e) {} export const handle = async (e) => {}; export function handleFetch(e) {}`,
            `export function handleError(e: Parameters<import('@sveltejs/kit/hooks').HandleServerError>[0]) : ReturnType<import('@sveltejs/kit/hooks').HandleServerError> {} export const handle = async (e: Parameters<import('@sveltejs/kit/hooks').Handle>[0]) : ReturnType<import('@sveltejs/kit/hooks').Handle> => {}; export function handleFetch(e: Parameters<import('@sveltejs/kit/hooks').HandleFetch>[0]) : ReturnType<import('@sveltejs/kit/hooks').HandleFetch> {}`
        );
        upsert(
            kit3Path('hooks.client.ts'),
            `export function handleError(e) {}`,
            `export function handleError(e: Parameters<import('@sveltejs/kit/hooks').HandleClientError>[0]) : ReturnType<import('@sveltejs/kit/hooks').HandleClientError> {}`
        );
        upsert(
            kit3Path('hooks.ts'),
            `export function reroute(e) {}`,
            `export function reroute(e: Parameters<import('@sveltejs/kit/hooks').Reroute>[0]) : ReturnType<import('@sveltejs/kit/hooks').Reroute> {}`
        );
    });

    it('upserts GET async function', () => {
        upsert(
            '+server.ts',
            `export async function GET(e) {}`,
            `export async function GET(e: import('./$types.js').RequestEvent) : Promise<Response> {}`
        );
    });

    it('upserts GET non-async function', () => {
        upsert(
            '+server.ts',
            `export function GET(e) { return new Response(); }`,
            `export function GET(e: import('./$types.js').RequestEvent) : Response | Promise<Response> { return new Response(); }`
        );
    });

    it('upserts GET async function with jsdoc', () => {
        upsert(
            '+server.js',
            `export async function GET(e) {}`,
            `/** @type {(arg0: import('./$types.js').RequestEvent) => Response | Promise<Response>} */ export async function GET(e) {}`
        );
    });

    it('upserts QUERY async function', () => {
        upsert(
            '+server.ts',
            `export async function QUERY(e) {}`,
            `export async function QUERY(e: import('./$types.js').RequestEvent) : Promise<Response> {}`
        );
    });

    it('upserts load const with paranthesis', () => {
        upsert(
            '+page.ts',
            `export const load = (async (e) => {});`,
            `export const load = (async (e: import('./$types.js').PageLoadEvent) => {});`
        );
    });

    it('upserts load const with paranthesis and jsdoc', () => {
        upsert(
            '+page.js',
            `export const load = (async (e) => {});`,
            `export const load = (/** @param {import('./$types.js').PageLoadEvent} e */ async (e) => {});`
        );
    });

    it('upserts actions with jsdoc', () => {
        upsert(
            '+page.server.js',
            `export const actions = { default: async (e) => {} };`,
            `export const actions = /** @satisfies {import('./$types.js').Actions} */ ({ default: async (e) => {} });`
        );
    });

    it('leaves actions with existing jsdoc @satisfies as is', () => {
        upsert(
            '+page.server.js',
            `/** @satisfies {import('./$types').Actions} */\nexport const actions = { default: async (e) => {} };`,
            `/** @satisfies {import('./$types').Actions} */\nexport const actions = { default: async (e) => {} };`
        );
    });

    it('leaves load const with existing jsdoc @satisfies as is', () => {
        upsert(
            '+page.js',
            `/** @satisfies {import('./$types').PageLoad} */\nexport const load = (async (e) => {});`,
            `/** @satisfies {import('./$types').PageLoad} */\nexport const load = (async (e) => {});`
        );
    });

    it('upserts params matcher function declaration', () => {
        upsert(
            'src/params/fruit.ts',
            `export function match(param) { return param === 'apple'; }`,
            `export function match(param: string) : boolean { return param === 'apple'; }`
        );
    });

    it('upserts params matcher arrow function const with satisfies', () => {
        upsert(
            'src/params/fruit.ts',
            `export const match = (param) => param === 'apple' || param === 'orange';`,
            `export const match = ((param) => param === 'apple' || param === 'orange') satisfies (param: string) => boolean;`
        );
    });

    it('upserts params matcher function expression const with satisfies', () => {
        upsert(
            'src/params/fruit.ts',
            `export const match = function (param) { return param === 'apple'; };`,
            `export const match = (function (param) { return param === 'apple'; }) satisfies (param: string) => boolean;`
        );
    });

    it('upserts params matcher arrow function const with jsdoc @satisfies', () => {
        upsert(
            'src/params/fruit.js',
            `export const match = (param) => param === 'apple' || param === 'orange';`,
            `export const match = /** @satisfies {(arg0: string) => boolean} */ ((param) => param === 'apple' || param === 'orange');`
        );
    });

    it('upserts params matcher function declaration with jsdoc', () => {
        upsert(
            'src/params/fruit.js',
            `export function match(param) { return param === 'apple'; }`,
            `/** @type {(arg0: string) => boolean} */ export function match(param) { return param === 'apple'; }`
        );
    });

    it('leaves typed params matcher const as is', () => {
        upsert(
            'src/params/fruit.ts',
            `export const match = (param: string) => param === 'apple';`,
            `export const match = (param: string) => param === 'apple';`
        );
        upsert(
            'src/params/fruit.ts',
            `export const match = ((param) => param === 'apple') satisfies import('@sveltejs/kit').ParamMatcher;`,
            `export const match = ((param) => param === 'apple') satisfies import('@sveltejs/kit').ParamMatcher;`
        );
    });

    it('recognizes page@', () => {
        upsert('+page@.ts', `export const ssr = true;`, `export const ssr : boolean = true;`);
    });

    it('recognizes page@ with jsdoc', () => {
        upsert(
            '+page@.js',
            `export const ssr = true;`,
            `export const ssr = /** @type {boolean} */ (true);`
        );
    });

    it('recognizes layout@foo', () => {
        upsert('+layout@foo.ts', `export const ssr = true;`, `export const ssr : boolean = true;`);
    });

    it('recognizes layout@foo with jsdoc', () => {
        upsert(
            '+layout@foo.js',
            `export const ssr = true;`,
            `export const ssr = /** @type {boolean} */ (true);`
        );
    });
});
