<script lang="ts">
    /** comment is preserved */
    export let disabled: boolean | null = null;
</script>

<button {disabled} {...$$restProps}><slot /></button>
