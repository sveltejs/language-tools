<script lang="ts" generics="T">
    interface $$Props {
        value: T;
    }
    interface $$Slots {
        named: { value: T };
    }
</script>

<slot name="named" value={$$props.value} />
