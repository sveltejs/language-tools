<script lang="ts">
    import { writable } from 'svelte/store';
    import { createEventDispatcher } from 'svelte';
    const store = writable(1);
    const dispatch = createEventDispatcher<{ ping: number }>();
    console.log($$props, $$restProps);
</script>

<svelte:window on:keydown={(e) => dispatch('ping', 1)} />
<button on:click={() => dispatch('ping', $store)} {...$$restProps}>x</button>
<slot name="foo" value={$store} />
