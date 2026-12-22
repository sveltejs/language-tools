<script module lang="ts">export const key = 'k';</script>
<script lang="ts">
  import { writable } from 'svelte/store';
  $: count = writable(0);
</script>

{#snippet example()}
  <button onclick={() => count.set(1)}>set</button>
{/snippet}
{@render example()}
{$count}