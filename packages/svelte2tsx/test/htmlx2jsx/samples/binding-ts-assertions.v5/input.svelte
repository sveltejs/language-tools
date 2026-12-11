<script lang="ts"></script>

<input bind:value={x as string} />
<input bind:value={x as unknown as string} />
<input bind:value={(x as unknown as string)} />
<input bind:value={x satisfies number as unknown} />
<div bind:clientWidth={x as unknown as number} />
<div bind:this={x as unknown as HTMLDivElement} />
<Component bind:this={x as unknown as Component} />
<Component bind:value={x as unknown as string} />
