declare function $$render<T>(): {
    props: {
        kind: "numeric";
        named: number;
        value: T;
    } | {
        kind: "other";
        value: T;
    };
    exports: {};
    bindings: "";
    slots: {
        named: {
            value: T;
        };
        extra: {
            value: T;
        };
    };
    events: {};
};
declare class __sveltets_Render<T> {
    props(): ReturnType<typeof $$render<T>>['props'];
    events(): ReturnType<typeof $$render<T>>['events'];
    slots(): ReturnType<typeof $$render<T>>['slots'];
    bindings(): "";
    exports(): {};
}
interface $$IsomorphicComponent {
    new <T>(options: import('svelte').ComponentConstructorOptions<ReturnType<__sveltets_Render<T>['props']> & {
        [K in Exclude<keyof ReturnType<__sveltets_Render<T>['slots']>, 'default' | (ReturnType<__sveltets_Render<T>['props']> extends infer P ? P extends Record<string, never> ? never : keyof P : never)>]?: import('svelte').Snippet<[ReturnType<__sveltets_Render<T>['slots']>[K]]>;
    } & {
        children?: any;
    }>): import('svelte').SvelteComponent<ReturnType<__sveltets_Render<T>['props']> & {
        [K in Exclude<keyof ReturnType<__sveltets_Render<T>['slots']>, 'default' | (ReturnType<__sveltets_Render<T>['props']> extends infer P ? P extends Record<string, never> ? never : keyof P : never)>]?: import('svelte').Snippet<[ReturnType<__sveltets_Render<T>['slots']>[K]]>;
    }, ReturnType<__sveltets_Render<T>['events']>, ReturnType<__sveltets_Render<T>['slots']>> & {
        $$bindings?: ReturnType<__sveltets_Render<T>['bindings']>;
    } & ReturnType<__sveltets_Render<T>['exports']>;
    <T>(internal: unknown, props: ReturnType<__sveltets_Render<T>['props']> & {
        [K in Exclude<keyof ReturnType<__sveltets_Render<T>['slots']>, 'default' | (ReturnType<__sveltets_Render<T>['props']> extends infer P ? P extends Record<string, never> ? never : keyof P : never)>]?: import('svelte').Snippet<[ReturnType<__sveltets_Render<T>['slots']>[K]]>;
    } & {
        $$slots?: ReturnType<__sveltets_Render<T>['slots']>;
        children?: any;
    }): ReturnType<__sveltets_Render<T>['exports']>;
    z_$$bindings?: ReturnType<__sveltets_Render<any>['bindings']>;
}
declare const GenericRunes: $$IsomorphicComponent;
type GenericRunes<T> = InstanceType<typeof GenericRunes<T>>;
export default GenericRunes;
