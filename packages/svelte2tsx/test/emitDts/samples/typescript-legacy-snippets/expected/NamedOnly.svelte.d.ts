interface $$__sveltets_2_IsomorphicComponent<Props extends Record<string, any> = any, Events extends Record<string, any> = any, Slots extends Record<string, any> = any, Exports = {}, Bindings = string> {
    new (options: import('svelte').ComponentConstructorOptions<Props>): import('svelte').SvelteComponent<Props, Events, Slots> & {
        $$bindings?: Bindings;
    } & Exports;
    (internal: unknown, props: Props & {
        $$events?: Events;
        $$slots?: Slots;
    }): Exports & {
        $set?: any;
        $on?: any;
    };
    z_$$bindings?: Bindings;
}
declare const NamedOnly: $$__sveltets_2_IsomorphicComponent<{
    loading?: import("svelte").Snippet<[{
        progress: number;
    }]> | undefined;
}, {
    [evt: string]: CustomEvent<any>;
}, {
    loading: {
        progress: number;
    };
}, {}, string>;
type NamedOnly = InstanceType<typeof NamedOnly>;
export default NamedOnly;
