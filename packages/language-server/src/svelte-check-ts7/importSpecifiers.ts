/**
 * Overapproximates Svelte module specifiers without parsing TS, JS, or Svelte.
 * `undefined` means the caller must fall back to parsing; extra candidates are safe.
 */
export function extractSvelteImportSpecifiers(source: string): readonly string[] | undefined {
    let occurrence = source.indexOf('.svelte');
    // Keep the same cheap guard as the parser-based path, including escaped extensions.
    if (occurrence === -1) {
        return [];
    }

    // An escape could hide a specifier's extension even when another string supplies the raw
    // marker. This also rejects escaped opening quotes and partial matches inside escaped strings.
    if (source.includes('\\')) {
        return undefined;
    }

    const candidates = new Set<string>();
    const quoted = /(['"])([^'"\\\r\n]*\.svelte)\1/g;
    let match: RegExpExecArray | null;
    while ((match = quoted.exec(source))) {
        if (occurrence !== -1 && occurrence < match.index) {
            return undefined;
        }
        const end = match.index + match[0].length;
        // A filename can contain multiple markers; every occurrence must be inside a match.
        while (occurrence !== -1 && occurrence < end) {
            occurrence = source.indexOf('.svelte', occurrence + '.svelte'.length);
        }
        candidates.add(match[2]);
    }

    return occurrence === -1 ? [...candidates] : undefined;
}
