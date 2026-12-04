<script lang="ts">
	import Child from './Child.svelte';
	import { onMount } from 'svelte';
	interface Item { id: number; name: string }
	let items: Item[] = $state([]);
	let count = $state(0);
	function   increment( ) {
	    count++
	}
	const obj = { a: 1, b: { c: 2 } };
	class Foo { bar() {} }
</script>

<div class="a">
	<span>{count}</span>
	{#if count > 1}
		<p>
			big
		</p>
	{/if}
	{#each items as item}
		<Child value={item.id} req="x" />
	{/each}
</div>
<button onclick={increment}>+</button>
<style>
	.a { color: red; }
</style>
