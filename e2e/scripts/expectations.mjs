import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';

// Expectations for the `fixtures` suite. Each check gets the runner output and returns
// `true`/`false` or a string (= failure reason). `info` checks are reported but never fail the run
// (known gaps we can't fix with middleware).

const isGenerated = (label) =>
    /^(__sveltets|\$\$_|\$\$render|\$\$ComponentProps|svelteHTML|svelteNative)|__SvelteComponent_$/.test(
        label
    );

class MissingProbeError extends Error {}

function probe(results, feature, name) {
    const found = results.probes.find((p) => p.feature === feature && p.name === name);
    if (!found) {
        throw new MissingProbeError(`probe ${feature}/${name} missing`);
    }
    if (found.error) {
        throw new Error(`probe ${feature}/${name} failed: ${found.error}`);
    }
    return found;
}

const highlight = (name, expected) => ({
    id: `highlight/${name}`,
    check: (r) => {
        const { final } = probe(r, 'highlight', name);
        return JSON.stringify(final) === JSON.stringify(expected) || `got ${JSON.stringify(final)}`;
    }
});

const noGeneratedCompletions = (name) => ({
    id: `completion/${name}: no generated names`,
    check: (r) => {
        const p = probe(r, 'completion', name);
        const generated = p.final.filter(isGenerated);
        return generated.length === 0 || `found ${generated.slice(0, 5).join(', ')}`;
    }
});

export const expectations = [
    { id: 'setup: TS7 extension has registerLspMiddleware', check: (r) => r.middlewareApi },
    { id: 'setup: Svelte LS in content mapper mode', check: (r) => r.contentMapperMode },

    {
        id: 'diagnostics/Legacy: no `$:` label or comma noop errors',
        check: (r) => {
            const bad = probe(r, 'diagnostics', 'Legacy.svelte').final.filter((d) =>
                [7028, 2695].includes(d.code)
            );
            return bad.length === 0 || JSON.stringify(bad);
        }
    },
    {
        id: 'diagnostics/Diag: non-bindable error is on the bind: directive',
        check: (r) => {
            const d = probe(r, 'diagnostics', 'Diag.svelte').final.find((d) =>
                d.message.startsWith("Cannot use 'bind:'")
            );
            return (!!d && d.range.join(',') === '14,7,14,25') || `got ${JSON.stringify(d)}`;
        }
    },
    {
        id: 'diagnostics/Diag: no generated names in messages',
        check: (r) => {
            const bad = probe(r, 'diagnostics', 'Diag.svelte').final.filter((d) =>
                /__SvelteComponent_/.test(d.message + d.related.join())
            );
            return bad.length === 0 || JSON.stringify(bad);
        }
    },
    {
        id: 'diagnostics/DupAttr: parse error reported once',
        check: (r) => {
            const count = probe(r, 'diagnostics', 'DupAttr.svelte').final.filter((d) =>
                d.message.startsWith('Attributes need to be unique')
            ).length;
            return count === 1 || `reported ${count} times`;
        }
    },
    {
        // placed through the TS7 API (virtual code positions), not left in the 18080 bundle
        id: 'diagnostics/Legacy: store misuse placed at the $store usage',
        check: (r) => {
            const { final } = probe(r, 'diagnostics', 'Legacy.svelte');
            const d = final.find((d) => d.message.startsWith("Cannot use 'notAStore' as a store"));
            if (!d || final.some((d) => d.code === 18080)) {
                return JSON.stringify(final.map((d) => [d.code, d.range, d.message.slice(0, 50)]));
            }
            return d.range.join(',') === '9,16,9,26' || `got ${d.range}`;
        }
    },

    highlight('if-keyword', ['#if', '/if', ':else if', ':else']),
    highlight('else-if', ['#if', '/if', ':else if', ':else']),
    highlight('if-else', ['#if', '/if', ':else if', ':else']),
    highlight('end-if', ['#if', '/if', ':else if', ':else']),
    highlight('each-keyword', ['#each', '/each', ':else']),
    highlight('each-else', ['#each', '/each', ':else']),
    highlight('html-tag', ['button', 'button']),
    highlight('at-html', ['@html']),
    highlight('if-identifier', ['show', 'show', 'show', 'show', 'show']),
    highlight('identifier', ['toggle', 'toggle']),

    noGeneratedCompletions('script'),
    noGeneratedCompletions('event-handler'),
    noGeneratedCompletions('template'),
    noGeneratedCompletions('each-block'),
    {
        id: 'completion: user variables still offered',
        check: (r) => probe(r, 'completion', 'template').final.includes('value')
    },

    {
        id: 'signatureHelp/each-expression: no generated signature',
        check: (r) => {
            const { final } = probe(r, 'signatureHelp', 'each-expression');
            return !final.some((l) => l.includes('__sveltets_')) || JSON.stringify(final);
        }
    },
    {
        id: 'signatureHelp/component-prop: no generated signature',
        check: (r) => {
            const { final } = probe(r, 'signatureHelp', 'component-prop');
            return !final.some((l) => /\$\$_|__sveltets_/.test(l)) || JSON.stringify(final);
        }
    },
    {
        id: 'signatureHelp/user-function-in-prop: user signature kept',
        check: (r) => {
            const { final } = probe(r, 'signatureHelp', 'user-function-in-prop');
            return final.some((l) => l.startsWith('add(')) || JSON.stringify(final);
        }
    },

    {
        id: 'hover/component-tag: shows the component name',
        check: (r) => {
            const text = probe(r, 'hover', 'component-tag').final.join('\n');
            return (
                (text.includes('const Child:') && !text.includes('__SvelteComponent_')) ||
                JSON.stringify(text)
            );
        }
    },
    {
        id: 'hover/variable: unchanged',
        check: (r) => probe(r, 'hover', 'variable').final.join('\n').includes('let count: number')
    },

    {
        id: 'inlayHints: no duplicates',
        check: (r) => {
            const { final } = probe(r, 'inlayHints', 'whole-file');
            const dupes = final.filter((h, i) => final.indexOf(h) !== i);
            return (final.length > 0 && dupes.length === 0) || `dupes: ${JSON.stringify(dupes)}`;
        }
    },

    {
        id: 'definition/component-tag: goes to the component',
        check: (r) =>
            probe(r, 'definition', 'component-tag').final.some((l) =>
                l.startsWith('src/Child.svelte')
            )
    },
    ...[
        'definition/component-tag',
        'definition/event-attribute',
        'references/variable',
        'references/prop'
    ].map((key) => ({
        id: `${key}: no svelte2tsx shim locations`,
        check: (r) => {
            const [feature, name] = key.split('/');
            const { final } = probe(r, feature, name);
            const shims = final.filter((l) => /svelte2tsx[\\/]svelte-(shims|jsx|native)/.test(l));
            return shims.length === 0 || JSON.stringify(shims);
        }
    })),
    {
        id: 'definition/store-subscription: `$store` goes to the store',
        check: (r) =>
            probe(r, 'definition', 'store-subscription').final.some((l) =>
                l.startsWith('src/Stores.svelte:3,')
            ) || JSON.stringify(probe(r, 'definition', 'store-subscription').final)
    },
    {
        id: 'references/store: includes `$store` usages',
        check: (r) =>
            probe(r, 'references', 'store').final.length === 3 ||
            JSON.stringify(probe(r, 'references', 'store').final)
    },

    // component tag names: `<|` used to return nothing from TS7, and VS Code never asked TS7 again
    // while typing, so components only appeared after the HTML suggestions ran out (`<Ch`)
    {
        id: 'tagCompletion/open: `<` offers imported components as incomplete list',
        check: (r) => {
            const { final } = probe(r, 'tagCompletion', 'open');
            return (
                (final.labels.includes('Child') && final.isIncomplete) ||
                `isIncomplete ${final.isIncomplete}, Child ${final.labels.includes('Child')}`
            );
        }
    },
    {
        id: 'tagCompletion/open: HTML tags kept, no globals',
        check: (r) => {
            const { labels } = probe(r, 'tagCompletion', 'open').final;
            const globals = ['Array', 'console', 'HTMLElement'].filter((l) => labels.includes(l));
            return (labels.includes('div') && globals.length === 0) || JSON.stringify(globals);
        }
    },
    {
        id: 'tagCompletion/partial: `<C` offers the component, no globals',
        check: (r) => {
            const { labels } = probe(r, 'tagCompletion', 'partial').final;
            const globals = ['Array', 'CSS', 'console'].filter((l) => labels.includes(l));
            return (labels.includes('Child') && globals.length === 0) || JSON.stringify(globals);
        }
    },
    {
        id: 'tagCompletion/lowercase: `<d` offers HTML tags, no TS globals',
        check: (r) => {
            const { labels } = probe(r, 'tagCompletion', 'lowercase').final;
            const globals = ['document', 'decodeURI'].filter((l) => labels.includes(l));
            return (labels.includes('div') && globals.length === 0) || JSON.stringify(globals);
        }
    },
    ...['auto-import-no-imports', 'auto-import'].map((name) => ({
        id: `tagCompletion/${name}: \`<Di\` offers to import Diag.svelte as \`Diag\``,
        check: (r) => {
            const { diag, labels } = probe(r, 'tagCompletion', name).final;
            const ok =
                diag.length === 1 &&
                diag[0].insertText === 'Diag' &&
                diag[0].additionalTextEdits.some((t) =>
                    /import Diag from ["']\.\/Diag\.svelte["']/.test(t)
                ) &&
                !labels.some((l) => l.endsWith('__SvelteComponent_'));
            return ok || JSON.stringify(diag);
        }
    })),
    ...['expression', 'expression-with-imports'].map((name) => ({
        id: `tagCompletion/${name}: \`{mou|}\` offers auto-import \`mount\``,
        check: (r) => {
            const { labels } = probe(r, 'tagCompletion', name).final;
            return labels.includes('mount') || `mount missing (${labels.length} items)`;
        }
    })),
    // accepting an auto-import (after `completionItem/resolve`)
    ...[
        ['no-script', '<script>\n\timport Child from "./Child.svelte";\n</script>\n\n<Child '],
        [
            'empty-script',
            '<script>\n\timport Diag from "./Diag.svelte";\n</script>\n\n<div>\n\t<Di\n</div>\n'
        ],
        [
            'script',
            /^<script lang="ts">\n\s*import Diag from "\.\/Diag\.svelte";\n\s*let count = \$state\(0\);\n<\/script>/
        ],
        [
            'script-with-imports',
            /^<script lang="ts">\n\timport Child from "\.\/Child\.svelte";\n\timport Diag from "\.\/Diag\.svelte";\n<\/script>/
        ],
        [
            'script-body-with-imports',
            /^<script lang="ts">\n\timport \{ writable \} from 'svelte\/store';\n\timport Child from '\.\/Child\.svelte';/
        ],
        [
            'template-expr-with-imports',
            /^<script lang="ts">\n\timport \{ mount \} from ["']svelte["'];\n\timport Child from "\.\/Child\.svelte";\n<\/script>/
        ]
    ].map(([name, expected]) => ({
        id: `importEdits/${name}: import goes into the script, named after the component`,
        check: (r) => {
            const { found, text, generatedLabels } = probe(r, 'importEdits', name).final;
            const ok =
                found &&
                generatedLabels.length === 0 &&
                !text.includes('__SvelteComponent_') &&
                (typeof expected === 'string' ? text === expected : expected.test(text));
            return ok || JSON.stringify({ found, generatedLabels, text });
        }
    })),
    {
        id: 'typing/component-tag: VS Code asks TS7 again at `<C`',
        check: (r) => {
            const { mode, steps } = probe(r, 'typing', 'component-tag').final;
            if (mode !== 'type') {
                return { skip: 'the VS Code window had no focus, typing could not be simulated' };
            }
            const atC = steps[1].tsRequests.find((q) => q.character === 3);
            return !!atC?.hasChild || JSON.stringify(steps);
        }
    },

    // $store <-> store rename: the resulting code must still fit together
    ...['local-from-$store', 'local-from-store'].map((name) => ({
        id: `storeRename/${name}: store and $store renamed together`,
        check: (r) => {
            const files = renamedFiles(r, name);
            const text = files['src/Stores.svelte'];
            const local = /const (\w+) = writable/.exec(text)?.[1];
            const usages = storeUsages(text);
            return (
                (local === 'renamed' && usages.length === 2 && usages.every((u) => u === local)) ||
                `binding ${local}, usages ${JSON.stringify(usages)}`
            );
        }
    })),
    ...['imported-from-declaration', 'imported-from-$store'].map((name) => ({
        id: `storeRename/${name}: export, imports and $store usages consistent`,
        check: (r) => {
            const files = renamedFiles(r, name);
            const exported = /export const (\w+)/.exec(files['src/stores.ts'])?.[1];
            const problems = [];
            for (const [file, expectedUsages] of [
                ['src/StoreUser.svelte', 2],
                ['src/StoreAlias.svelte', 1]
            ]) {
                const text = files[file];
                const specifier = /import \{ ([^}]*) \}/.exec(text)?.[1] ?? '';
                const [imported, local = imported] = specifier.split(/\s+as\s+/);
                const usages = storeUsages(text);
                if (imported !== exported) {
                    problems.push(`${file} imports ${imported}, export is ${exported}`);
                }
                if (usages.length !== expectedUsages || !usages.every((u) => u === local)) {
                    problems.push(`${file}: local ${local}, usages ${JSON.stringify(usages)}`);
                }
            }
            const changed = Object.keys(probe(r, 'storeRename', name).final).length > 0;
            return (changed && problems.length === 0) || problems.join('; ') || 'nothing renamed';
        }
    })),
    {
        id: 'storePrepareRename/$store: only `store` is renamed',
        check: (r) => {
            const { final } = probe(r, 'storePrepareRename', '$store');
            return JSON.stringify(final) === '["store","store"]' || JSON.stringify(final);
        }
    },
    {
        id: 'store-references/imported-$store: declaration, imports and $store usages',
        check: (r) => {
            const { final } = probe(r, 'store-references', 'imported-$store');
            const expected = ['src/stores.ts:count', 'src/StoreUser.svelte:count'];
            const ok =
                expected.every((e) => final.includes(e)) &&
                final.filter((l) => l === 'src/StoreUser.svelte:$count').length === 2;
            return ok || JSON.stringify(final);
        }
    },
    {
        id: 'store-references/imported-store-declaration: includes $store usages in importers',
        check: (r) => {
            const { final } = probe(r, 'store-references', 'imported-store-declaration');
            return (
                final.filter((l) => l === 'src/StoreUser.svelte:$count').length === 2 ||
                JSON.stringify(final)
            );
        }
    },
    {
        id: 'store-definition/imported-$store: goes to the export',
        check: (r) => {
            const { final } = probe(r, 'store-definition', 'imported-$store');
            return final.includes('src/stores.ts:count') || JSON.stringify(final);
        }
    }
];

/** Resulting file contents of a rename probe, unchanged files from disk */
function renamedFiles(results, name) {
    const { final } = probe(results, 'storeRename', name);
    const files = {};
    for (const file of [
        'src/Stores.svelte',
        'src/StoreUser.svelte',
        'src/StoreAlias.svelte',
        'src/stores.ts'
    ]) {
        files[file] =
            final[file] ?? fs.readFileSync(path.join(paths.fixtures, 'basic', file), 'utf8');
    }
    return files;
}

/** `$name` store usages (without `$$props` & co) */
function storeUsages(text) {
    return [...text.matchAll(/(?<![\w$.])\$([A-Za-z_]\w*)/g)].map((m) => m[1]);
}

// Shows what the middleware removed (TS7's raw response vs. the final result). If TS7 stops
// producing these, the corresponding checks above no longer exercise the middleware.
expectations.push(
    {
        id: 'info: raw TS7 completions with generated names',
        info: true,
        check: (r) => {
            const { raw } = probe(r, 'completion', 'template');
            return `${Array.isArray(raw) ? raw.filter(isGenerated).length : raw} of ${raw.length}`;
        }
    },
    {
        id: 'info: raw TS7 signature help (each-expression)',
        info: true,
        check: (r) => JSON.stringify(probe(r, 'signatureHelp', 'each-expression').raw)
    },
    {
        id: 'info: raw TS7 hover (component-tag)',
        info: true,
        check: (r) => JSON.stringify(probe(r, 'hover', 'component-tag').raw)
    },
    {
        id: 'info: raw TS7 inlay hints',
        info: true,
        check: (r) => {
            const { raw } = probe(r, 'inlayHints', 'whole-file');
            return Array.isArray(raw)
                ? `${raw.length} hints, ${raw.filter((h, i) => raw.indexOf(h) !== i).length} duplicates`
                : raw;
        }
    }
);

/** @returns {{ id: string, ok: boolean, info?: boolean, detail?: string }[]} */
export function evaluate(results) {
    return expectations
        .map(({ id, check, info }) => {
            try {
                const result = check(results);
                if (result && typeof result === 'object' && result.skip) {
                    return { id, info: true, ok: false, detail: `skipped: ${result.skip}` };
                }
                return {
                    id,
                    info,
                    ok: result === true,
                    detail: typeof result === 'string' ? result : undefined
                };
            } catch (error) {
                // with `--only`, the probes of the other groups didn't run
                if (results.only && error instanceof MissingProbeError) {
                    return undefined;
                }
                return { id, info, ok: false, detail: String(error.message) };
            }
        })
        .filter((e) => e !== undefined);
}
