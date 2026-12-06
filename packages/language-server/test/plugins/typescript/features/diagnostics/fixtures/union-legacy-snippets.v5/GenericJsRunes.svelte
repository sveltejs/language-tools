<script generics="T">
    /** @type {{ kind: 'numeric'; named: number; value: T } | { kind: 'other'; value: T }} */
    let props = $props();
</script>

<slot name="named" value={props.value} />
<slot name="extra" value={props.value} />
