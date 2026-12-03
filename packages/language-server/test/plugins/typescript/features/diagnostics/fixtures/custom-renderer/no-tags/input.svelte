<script lang="ts">
    import type { PlainNode, Widget } from './plain-renderer';

    let node: PlainNode | undefined = undefined;
    let widget: Widget | undefined = undefined;
    let other: { other: true } | undefined = undefined;
    node;
    widget;
    other;
</script>

<!-- valid: the typings come from the string-keyed interfaces, attachments receive their node -->
<widget color="red" bind:this={widget} {@attach (w) => { w.widget; }} />
<anything foo={1} bind:this={node} />
<div class="dom" bind:this={node} />

<!-- invalid -->
<widget color={1} />
<widget bind:this={other} />
<widget class="not listed" />
<div class={1} />
