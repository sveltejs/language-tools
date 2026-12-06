<script lang="ts">
    type $$Props = { kind: 'numeric'; named: number; value: string } | { kind: 'other'; value: string };
    interface $$Slots { named: { value: string }; extra: { value: string } }
</script>

<slot name="named" value={$$props.value} />
<slot name="extra" value={$$props.value} />
