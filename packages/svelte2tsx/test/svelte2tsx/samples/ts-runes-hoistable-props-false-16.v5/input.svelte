<script module lang="ts">import { count } from './stores';</script>
<script lang="ts">
  interface Props { value: typeof $count }
  let { value }: Props = $props();
</script>
{value} {$count}