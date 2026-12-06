<script>
    /** @type {{ kind: 'numeric'; named: number; value: string } | { kind: 'other'; value: string }} */
    let props = $props();
</script>

<slot name="named" value={props.value} />
<slot name="extra" value={props.value} />
