<script lang="ts">
    import type { Attachment } from 'svelte/attachments';

    declare function makeAttachment(name: string): Attachment;
</script>

<p class="hello" {@attach makeAttachment('test')}></p>
