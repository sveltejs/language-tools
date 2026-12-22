<script module lang="ts">export const key = 'k';</script>
<script lang="ts">
  function action(el: HTMLElement) { el.focus(); }
</script>

{#snippet example()}
  <button use:action>{x}</button>
{/snippet}
{@render example()}