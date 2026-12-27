<script lang="ts">
    /** CSS class of the button */
    export let className: string | null = null;
    /** Text of the button */
    export let label: string;
</script>

<button class={className} {...$$restProps}>{label}</button>
