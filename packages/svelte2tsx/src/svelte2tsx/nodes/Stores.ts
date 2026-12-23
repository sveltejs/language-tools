import { Node } from 'estree-walker';
import MagicString from 'magic-string';
import type { BaseNode, NodeRange } from '../../interfaces';
import { isMember } from '../../utils/svelteAst';
import { Scope, ScopeStack } from '../utils/Scope';
import { extract_identifiers } from 'periscopic';

type PossibleStore = {
    node: Node;
    scope: Scope;
};

const reservedNames = new Set(['$$props', '$$restProps', '$$slots']);

/** Where a store check can be inserted on the line protected by a TS directive. */
export type DirectiveTarget =
    | { kind: 'statement' | 'property'; start: number }
    | { kind: 'expression'; start: number; end: number };

/** Original positions of each subscription, shared by the template and both scripts. */
export class StoreAccesses extends Map<string, Map<number, DirectiveTarget | undefined>> {
    add(name: string, start: number, directiveTarget?: DirectiveTarget) {
        let positions = this.get(name);
        if (!positions) {
            positions = new Map();
            this.set(name, positions);
        }
        positions.set(start, directiveTarget);
    }
}

export class Stores {
    possibleStores: PossibleStore[] = [];
    readonly directiveTargets = new Map<number, DirectiveTarget>();

    private locals = new Map<string, NodeRange[]>();

    constructor(private scope: ScopeStack) {}

    // Only the identifiers bound by a pattern are declarations. Default values and
    // computed keys can themselves contain subscriptions.
    declare(pattern: import('estree').Pattern, region?: NodeRange) {
        if (!pattern) return;
        for (const id of extract_identifiers(pattern)) {
            if (this.notAStore(id.name)) continue;
            if (region) this.declareLocal(id.name, region);
            else this.scope.current.declared.add(id.name);
        }
    }

    declareLocal(name: string, region: NodeRange) {
        if (this.notAStore(name)) return;
        const regions = this.locals.get(name);
        if (regions) regions.push(region);
        else this.locals.set(name, [region]);
    }

    handleDirective(node: Node, str: MagicString): void {
        // `use:$actions.tooltip` subscribes to `actions`, not `actions.tooltip`.
        const name = node.name.split('.')[0];
        if (this.notAStore(name)) return;

        const start = str.original.indexOf('$', node.start);
        this.possibleStores.push({
            node: { type: 'Identifier', start, end: start + name.length, name },
            scope: this.scope.current
        });
    }

    handleIdentifier(node: Node, path: BaseNode[], prop: string): void {
        if (this.notAStore(node.name)) return;
        const parent = path[path.length - 2];
        if (parent.type === 'TSTypeReference' || parent.type === 'TSImportType') return;
        if (parent.type === 'TSQualifiedName') {
            // Only `typeof $store.x` can refer to a store, not `import('pkg').$type.X`.
            let i = path.length - 3;
            while (path[i].type === 'TSQualifiedName') i--;
            if (prop !== 'left' || path[i].type !== 'TSTypeQuery') return;
        }
        // ESTree properties, class members and TS signatures have a boolean `computed`.
        // An each block's `key` is an expression and has no such flag.
        if (parent.computed === false && (isMember(parent, prop) || prop === 'key')) return;
        this.possibleStores.push({ node, scope: this.scope.current });
    }

    getStoreAccesses(source: string): StoreAccesses {
        const accesses = new StoreAccesses();
        for (const { node, scope } of this.possibleStores) {
            // A manually declared $name isn't a store access.
            if (
                this.locals
                    .get(node.name)
                    ?.some(({ start, end }) => node.start >= start && node.start < end)
            )
                continue;
            if (!scope.hasDefined(node.name)) {
                const target = this.directiveTargets.size
                    ? this.directiveTargets.get(source.lastIndexOf('\n', node.start))
                    : undefined;
                accesses.add(node.name.slice(1), node.start, target);
            }
        }
        return accesses;
    }

    private notAStore(name: string): boolean {
        return name[0] !== '$' || reservedNames.has(name);
    }
}
