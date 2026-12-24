<script lang="ts">
    let count = 0;
    const fixed = 1;
    const recalculate = () => {};

    $: (count, recalculate());
    $: {
        ((count, recalculate()));
    }
    $: (fixed, recalculate());
</script>
