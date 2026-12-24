<script lang="ts">
    import BindChild from '../componentRef/Component.svelte'
    import { count } from '../stores'
</script>

<BindChild></BindChild>
{$count}