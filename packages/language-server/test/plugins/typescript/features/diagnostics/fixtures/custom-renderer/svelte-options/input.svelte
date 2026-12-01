<svelte:options customRenderer="./three-renderer" />

<script lang="ts">
    import type { Group, Mesh, ThreeObject } from '../three-renderer';

    interface Other {
        other: true;
    }

    let mesh: Mesh | undefined = undefined;
    let group: Group | undefined = undefined;
    let object: ThreeObject | undefined = undefined;
    let wrong: Other | undefined = undefined;

    function meshAction(node: Mesh) {
        node.geometry;
    }

    function otherAction(node: Other) {
        node.other;
    }

    mesh;
    group;
    object;
    wrong;
</script>

<!-- valid -->
<mesh position={[0, 1, 0]} bind:this={mesh} use:meshAction onclick={() => {}}>
    <text content="hello" bind:this={object} />
    <group visible bind:this={group} />
    <div class="falls back to the DOM typings" bind:this={object} />
</mesh>

<!-- invalid -->
<mesh position="0 1 0" bind:this={wrong} />
<text bold bind:this={mesh} />
<group visible="yes" />
<div class={1} />
<div use:otherAction />
