module.exports = {
    compilerOptions: {
        experimental: {
            customRenderer: ({ filename }) =>
                filename.endsWith('input.svelte') ? '../three-renderer' : null
        }
    }
};
