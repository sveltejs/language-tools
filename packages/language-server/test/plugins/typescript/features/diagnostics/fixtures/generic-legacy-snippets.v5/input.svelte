<script lang="ts">
    import Loader from './Loader.svelte';
    import NamedOnly from './NamedOnly.svelte';
    import Slots from './Slots.svelte';
    import PropsOnly from './PropsOnly.svelte';
    const promise = Promise.resolve('resolved');
</script>

<Loader {promise}>
    {#snippet loading()}Loading...{/snippet}
    {#snippet loaded({ value })}{value.toUpperCase()}{/snippet}
</Loader>

<Loader {promise}>
    {#snippet loaded({ value })}{value.toFixed()}{/snippet}
</Loader>

<Loader {promise} unrelated={true} />

<Loader {promise} let:value>
    {value.toUpperCase()}
    <svelte:fragment slot="loaded" let:value>{value.toUpperCase()}</svelte:fragment>
</Loader>

<NamedOnly>
    {#snippet loading({ progress })}{progress.toFixed()}{/snippet}
</NamedOnly>

<Slots>
    {#snippet named({ value })}{value.toUpperCase()}{/snippet}
</Slots>

<PropsOnly value="resolved">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</PropsOnly>

<PropsOnly value="resolved">
    {#snippet named({ value })}{value.toUpperCase()}{/snippet}
</PropsOnly>

<PropsOnly value="resolved">
    {#snippet named({ value })}{value.toFixed()}{/snippet}
</PropsOnly>

<PropsOnly />

<Slots>
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
    Default content
</Slots>

<Slots unknown="x">Default content</Slots>
