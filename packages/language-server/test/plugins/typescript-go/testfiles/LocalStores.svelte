<script lang="ts">
    import { writable, type Writable } from 'svelte/store';

    const local = writable(1);
    const { inner: destructured } = { inner: writable('') };

    // @ts-ignore
    let later: Writable<number>; later = writable(1);

    function shadow() {
        const local = 5;
        return local;
    }
</script>

<p>{$local} {$destructured} {$later} {shadow()}</p>
