<script
    lang="ts"
    generics="T extends (node: Element, params?: any) => import('svelte/transition').TransitionConfig, U extends (node: Element, params: { delay: number }, options: { direction: 'in' | 'out' | 'both' }) => import('svelte/transition').TransitionConfig, V extends (node: Element, params: { delay: number }) => import('svelte/transition').TransitionConfig"
>
    let {
        transitionIn,
        transitionInParams,
        withOptions,
        twoParams
    }: {
        transitionIn: T;
        transitionInParams?: Parameters<T>[1];
        withOptions: U;
        twoParams: V;
    } = $props();
</script>

<!-- fine: the parameters of the generic's constraint decide whether Svelte's options are passed -->
<div in:transitionIn={transitionInParams}></div>
<svg><g in:transitionIn={transitionInParams}></g></svg>
<div out:transitionIn></div>
<div transition:withOptions={{ delay: 1 }}></div>
<div in:twoParams={{ delay: 1 }}></div>
<!-- errors -->
<div in:twoParams={{ delay: 'no' }}></div>
