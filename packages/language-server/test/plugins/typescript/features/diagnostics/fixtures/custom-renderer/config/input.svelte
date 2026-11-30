<script lang="ts">
    import type { Mesh } from '../three-renderer';

    let speed = 1;
    let mesh: Mesh | undefined = undefined;
    mesh;
</script>

<!-- valid: the typings come from the renderer, no key needed; `bold` comes from the override -->
<mesh position={[0, speed, 0]} bind:this={mesh}>
    <text content="hello" bold />
</mesh>

<!-- invalid -->
<text x="0" />
<mesh position="0" />
