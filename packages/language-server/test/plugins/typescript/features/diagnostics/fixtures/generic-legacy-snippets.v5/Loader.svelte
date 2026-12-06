<script lang="ts" generics="T">
    interface $$Slots {
        default: { value: T };
        loaded: { value: T };
        loading: {};
    }

    export let promise: Promise<T>;
</script>

{#await promise}
    <slot name="loading">Loading...</slot>
{:then value}
    <slot {value} />
    <slot name="loaded" {value} />
{/await}
