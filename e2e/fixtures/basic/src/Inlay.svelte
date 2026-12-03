<script lang="ts">
	import Child from './Child.svelte';
	function add(first: number, second: number) {
		return first + second;
	}
	let total = $state(add(1, 2));
	const doubled = $derived(total * 2);
	let { label = 'x' } = $props();
</script>

<p>{add(3, 4)} {doubled} {label}</p>
<Child value={add(5, 6)} req={label} onping={(n) => (total = n)} />
{#each [1, 2] as item, index}
	{add(item, index)}
{/each}
<button onclick={(e) => console.log(e)}>{total}</button>
