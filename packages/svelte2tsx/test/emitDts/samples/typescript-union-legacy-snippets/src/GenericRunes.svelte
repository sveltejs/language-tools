<script lang="ts" generics="T">
    type Props = { kind: 'numeric'; named: number; value: T } | { kind: 'other'; value: T };
    let props: Props = $props();
</script>

<slot name="named" value={props.value} />
<slot name="extra" value={props.value} />
