<script lang="ts">
    /** CSS class of the button */
    export let className: string | null = null;
    /** Text of the button */
    export let label: string;
    /** Called when the button is clicked */
    export let onClick: (event: MouseEvent) => void = () => {};
</script>

<button class={className} on:click={onClick} {...$$restProps}>{label}</button>
