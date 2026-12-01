<script lang="ts">
    import type { Light, Mesh, ThreeObject } from '../three-renderer';

    let speed = 1;
    let mesh: Mesh | undefined = undefined;
    let light: Light | undefined = undefined;
    let object: ThreeObject | undefined = undefined;
    mesh;
    light;
    object;

    function lightAttachment(node: Light) {
        node.intensity;
    }
</script>

<!-- valid: the typings come from the renderer; `bold` comes from the override -->
<mesh position={[0, speed, 0]} bind:this={mesh} {@attach (node) => { node.geometry; }}>
    <!-- no `node` -->
    <text content="hello" bold bind:this={object} {@attach (node) => { node.type; }} />
    <!-- no `attributes` -->
    <light bind:this={light} {@attach lightAttachment} />
</mesh>

<!-- invalid -->
<text x="0" />
<text bind:this={mesh} />
<mesh position="0" />
<mesh class="not listed" />
<light intensity={1} />
<text {@attach lightAttachment} />
