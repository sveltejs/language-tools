<script lang="ts">
    import Legacy from './Legacy.svelte';
    import GenericLegacy from './GenericLegacy.svelte';
    import Runes from './Runes.svelte';
    import GenericRunes from './GenericRunes.svelte';
    import JsRunes from './JsRunes.svelte';
    import GenericJsRunes from './GenericJsRunes.svelte';
</script>

<Legacy kind="numeric" named={42} value="text">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</Legacy>

<Legacy kind="other" value="text">
    {#snippet extra({ value })}{value.toUpperCase()}{/snippet}
</Legacy>

<GenericLegacy kind="numeric" named={42} value="text">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</GenericLegacy>

<GenericLegacy kind="other" value="text">
    {#snippet extra({ value })}{value.toUpperCase()}{/snippet}
</GenericLegacy>

<Runes kind="numeric" named={42} value="text">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</Runes>

<Runes kind="other" value="text">
    {#snippet extra({ value })}{value.toUpperCase()}{/snippet}
</Runes>

<GenericRunes kind="numeric" named={42} value="text">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</GenericRunes>

<GenericRunes kind="other" value="text">
    {#snippet extra({ value })}{value.toUpperCase()}{/snippet}
</GenericRunes>

<JsRunes kind="numeric" named={42} value="text">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</JsRunes>

<JsRunes kind="other" value="text">
    {#snippet extra({ value })}{value.toUpperCase()}{/snippet}
</JsRunes>

<GenericJsRunes kind="numeric" named={42} value="text">
    <svelte:fragment slot="named" let:value>{value.toUpperCase()}</svelte:fragment>
</GenericJsRunes>

<GenericJsRunes kind="other" value="text">
    {#snippet extra({ value })}{value.toUpperCase()}{/snippet}
</GenericJsRunes>

<GenericLegacy kind="numeric" named="wrong" value="text" />
<Runes kind="numeric" named="wrong" value="text" />
<GenericJsRunes kind="other" value="text">
    {#snippet extra({ value })}{value.toFixed()}{/snippet}
</GenericJsRunes>
