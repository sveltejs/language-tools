<script lang="ts">
    import { a } from './a'
    import type { B } from './b'

    const c = a

    let { b }: { b: B } = $props()
</script>
