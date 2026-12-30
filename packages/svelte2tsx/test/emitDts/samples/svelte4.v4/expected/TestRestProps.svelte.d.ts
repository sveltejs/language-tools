import { SvelteComponent } from "svelte";
declare const __propDef: {
    props: {
        /** comment is preserved */ disabled?: boolean | null | undefined;
    } & Record<string, any>;
    events: {
        [evt: string]: CustomEvent<any>;
    };
    slots: {
        default: {};
    };
    exports?: undefined;
    bindings?: undefined;
};
export type TestRestPropsProps = typeof __propDef.props;
export type TestRestPropsEvents = typeof __propDef.events;
export type TestRestPropsSlots = typeof __propDef.slots;
export default class TestRestProps extends SvelteComponent<TestRestPropsProps, TestRestPropsEvents, TestRestPropsSlots> {
}
export {};
