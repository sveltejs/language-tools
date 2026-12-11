<script lang="ts"></script>
<input bind:value={x as string} />
<input bind:value={x as unknown as string} />
<input bind:value={(x as unknown as string)} />
<input bind:value={((x as unknown) as string)} />
<input bind:value={x satisfies number as unknown} />
<input bind:value={x! as unknown as string} />
<div bind:this={el as unknown as HTMLElement} />
<div bind:this={(el as unknown) as HTMLElement} />
<div bind:clientWidth={w as unknown as number} />
<div bind:contentRect={r as unknown as DOMRectReadOnly} />
<div bind:this={null, set!} />
<div bind:this={null, set! as (el: HTMLDivElement | null) => void} />
<div bind:this={null, (set as unknown) as (el: HTMLDivElement | null) => void} />
<div bind:this={null, set satisfies (el: HTMLDivElement | null) => void} />
<Input bind:this={null, set! as Setter}></Input>
