<script lang="ts">
	let { value, req, onping }: { value: number; req: string; onping?: (n: number) => void } = $props();
</script>

<p>{value} {req}</p>
<button onclick={() => onping?.(value)}>ping</button>
