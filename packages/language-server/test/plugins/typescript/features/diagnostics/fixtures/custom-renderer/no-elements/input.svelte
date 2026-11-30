<script lang="ts">
    import type { PlainNode } from './plain-renderer';

    let node: PlainNode | undefined = undefined;
    node;
</script>

<!-- valid: the node is the renderer's element type, the attributes fall back to the DOM typings -->
<anything foo={1} bind:this={node} />
<div class="dom" bind:this={node} />

<!-- invalid -->
<div class={1} />
