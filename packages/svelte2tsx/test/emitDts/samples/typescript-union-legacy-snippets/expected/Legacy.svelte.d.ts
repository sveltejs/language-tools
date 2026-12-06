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
type $$__sveltets_2_PropsWithChildren<Props, Slots> = (Props extends Record<string, never> ? {} : Props) & (Slots extends {
    default: any;
} ? {
    children?: any;
} : {}) & {
    [K in Exclude<keyof Slots, 'default' | (Props extends infer P ? P extends Record<string, never> ? never : keyof P : never)>]?: import('svelte').Snippet<[Slots[K]]>;
};
declare const Legacy: $$__sveltets_2_IsomorphicComponent<$$__sveltets_2_PropsWithChildren<{
    kind: "numeric";
    named: number;
    value: string;
} | {
    kind: "other";
    value: string;
}, {
    named: {
        value: string;
    };
    extra: {
        value: string;
    };
}>, {
    [evt: string]: CustomEvent<any>;
}, {
    named: {
        value: string;
    };
    extra: {
        value: string;
    };
}, {}, string>;
type Legacy = InstanceType<typeof Legacy>;
export default Legacy;
