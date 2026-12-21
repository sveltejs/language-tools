<script lang="ts">
	import { count } from './stores';

	function increment() {
		$count += 1;
	}
</script>

<button onclick={increment}>{$count}</button>
