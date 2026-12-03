<script lang="ts">
	import { writable } from 'svelte/store';
	export let x: string;
	export let y: number = 1;
	const notAStore = 1;
	const store = writable(1);
	let z = 0;
	$: x, y, z;
	$: doubled = y * 2;
	$: console.log($notAStore);
	function click() {
		z++;
	}
</script>

<button on:click={click}>{x} {doubled} {$store}</button>
{#await Promise.resolve(1)}
	wait
{:then v}
	{v}
{:catch e}
	{e}
{/await}
