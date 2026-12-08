<script lang="ts">
    const rows: { i?: number }[] = [];
</script>

{#each rows as row: { i: number }}{row.i}{/each}
{#each rows as row: { i: number }, i}{row.i}{i}{/each}
{#each rows as row: { i: number }, i (row.i)}{row.i}{i}{/each}
{#each rows as row: { i: number } (row.i)}{row.i}{/each}
