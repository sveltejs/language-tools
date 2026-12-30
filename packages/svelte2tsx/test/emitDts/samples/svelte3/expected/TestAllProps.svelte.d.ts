import { SvelteComponentTyped } from "svelte";
declare const __propDef: {
    props: {
        /** comment is preserved */ foo?: string | undefined;
    } & Record<string, any>;
    events: {
        [evt: string]: CustomEvent<any>;
    };
    slots: {};
};
export type TestAllPropsProps = typeof __propDef.props;
export type TestAllPropsEvents = typeof __propDef.events;
export type TestAllPropsSlots = typeof __propDef.slots;
export default class TestAllProps extends SvelteComponentTyped<TestAllPropsProps, TestAllPropsEvents, TestAllPropsSlots> {
}
export {};
