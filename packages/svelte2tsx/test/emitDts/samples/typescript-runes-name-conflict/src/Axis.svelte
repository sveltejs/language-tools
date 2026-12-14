<script lang="ts">
    import type { Axis } from './axis';

    let { axis }: { axis: Axis } = $props();
</script>

{axis.ticks}
