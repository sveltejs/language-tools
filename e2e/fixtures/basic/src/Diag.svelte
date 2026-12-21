<script lang="ts">
	import Child from './Child.svelte';
	import { fade } from 'svelte/transition';

	let { a1: a, b = $bindable() }: { a1: string; b?: number } = $props();
	let count = $state(0);
	const unused = 1;
	function handler(e: MouseEvent) {
		console.log(e);
	}
</script>

<div class="x" onclick={handler}></div>
<Child foo={1} />
<Child bind:value={count} req="r" />
<button onclick={() => count++}>{count}</button>
{#if a}
	{a.toFixed()}
{:else if b}
	<span>{b}</span>
{:else}
	nothing
{/if}
{#each [1, 2] as item}
	{item}
{/each}
<div transition:fade={{ duration: 1 }}>{undefinedVar}</div>
