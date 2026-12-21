<script lang="ts">
	let items = $state([1, 2, 3]);
	let show = $state(true);
	function toggle1() {
		show = !show;
	}
</script>

{#if show}
	<ul>
		{#each items as item (item)}
			<li>{item}</li>
		{:else}
			<li>none</li>
		{/each}
	</ul>
{:else if items.length}
	<p>{items.length}</p>
{:else}
	<p>hidden</p>
{/if}
<button onclick={toggle1}>{show}</button>
{@html '<b>x</b>'}
