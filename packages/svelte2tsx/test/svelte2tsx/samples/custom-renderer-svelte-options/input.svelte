<svelte:options customRenderer="./renderer.js" />

<script>
    let mesh;
    let tag = 'group';
</script>

<mesh position={[0, 1, 0]} bind:this={mesh} onclick={() => {}}>
    <text content="hello" />
    <svelte:element this={tag} visible />
</mesh>