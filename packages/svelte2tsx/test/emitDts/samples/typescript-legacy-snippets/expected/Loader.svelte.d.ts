declare class __sveltets_Render<T> {
    props(): {
        promise: Promise<T>;
    };
    events(): {} & {
        [evt: string]: CustomEvent<any>;
    };
    slots(): {
        default: {
            value: T;
        };
        loaded: {
            value: T;
        };
        loading: {};
    };
    bindings(): string;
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
        $$events?: ReturnType<__sveltets_Render<T>['events']>;
        $$slots?: ReturnType<__sveltets_Render<T>['slots']>;
        children?: any;
    }): ReturnType<__sveltets_Render<T>['exports']>;
    z_$$bindings?: ReturnType<__sveltets_Render<any>['bindings']>;
}
declare const Loader: $$IsomorphicComponent;
type Loader<T> = InstanceType<typeof Loader<T>>;
export default Loader;
