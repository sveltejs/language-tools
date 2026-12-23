<script module lang="ts">export const key = 'k';</script>
<script lang="ts">
  function action(el: HTMLElement) { el.focus(); }
</script>

{#snippet example()}
  <button use:action>{x}</button>
{/snippet}
{@render example()}

{#snippet example2()}
  <button transition:action>{x}</button>
{/snippet}

{#snippet example3()}
  {#each '' as x}    
    <button animate:action>{x}</button>
  {/each}
{/snippet}