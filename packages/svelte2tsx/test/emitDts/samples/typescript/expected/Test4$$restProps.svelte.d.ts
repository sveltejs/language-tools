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
declare const Test4restProps: $$__sveltets_2_IsomorphicComponent<{
    /** CSS class of the button */ className?: string | null | undefined;
    /** Text of the button */ label: string;
    /** Called when the button is clicked */ onClick?: ((event: MouseEvent) => void) | undefined;
} & Record<string, any>, {
    [evt: string]: CustomEvent<any>;
}, {}, {}, string>;
type Test4restProps = InstanceType<typeof Test4restProps>;
export default Test4restProps;
