<script lang="ts" generics="T">
    type $$Props = { kind: 'numeric'; named: number; value: T } | { kind: 'other'; value: T };
    interface $$Slots { named: { value: T }; extra: { value: T } }
</script>

<slot name="named" value={$$props.value} />
<slot name="extra" value={$$props.value} />
