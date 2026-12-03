<script lang="ts">
    import type { Group, Mesh } from '$three';

    let mesh: Mesh | undefined = undefined;
    let group: Group | undefined = undefined;
    mesh;
    group;
</script>

<!-- valid: the renderer is resolved through the alias -->
<mesh position={[0, 1, 0]} bind:this={mesh}>
    <group visible bind:this={group} />
</mesh>

<!-- invalid -->
<mesh position="0" />
<group bind:this={mesh} />
