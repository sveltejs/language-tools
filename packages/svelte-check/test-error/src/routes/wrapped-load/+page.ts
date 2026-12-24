function wrap<T>(fn: T): T {
    return fn;
}

export const load = wrap(() => ({})); // Error in inserted `satisfies PageLoad`: should not be reported
