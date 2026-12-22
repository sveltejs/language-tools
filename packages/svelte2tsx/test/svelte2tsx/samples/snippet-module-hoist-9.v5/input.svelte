<script module lang="ts">
  import { writable } from 'svelte/store';
  export function makeStore() {
    const derived = writable(0);
    return derived;
  }
  export { example };
</script>

{#snippet example()}
  {const x = $derived(1)}
  {x}
{/snippet}
{@render example()}