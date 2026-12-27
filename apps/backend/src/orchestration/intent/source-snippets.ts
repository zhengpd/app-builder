interface SourceSnippetBase {
    readonly source: {
        readSnippet?: (
            filePath: string,
            line: number,
            maxLines?: number,
        ) => Promise<string | undefined>;
    };
}

export async function readIntentSourceSnippets(
    base: SourceSnippetBase | null,
    visualRef: { sourceFile: string; line: number; col?: number } | null,
    targetLocations: readonly string[],
): Promise<{ location: string; text: string }[]> {
    if (!base) return [];
    const refLocation = visualRef
        ? `${visualRef.sourceFile}:${visualRef.line}:${visualRef.col ?? 1}`
        : undefined;
    const locations = refLocation ? [refLocation, ...targetLocations] : [...targetLocations];
    const snippets: { location: string; text: string }[] = [];
    const seen = new Set<string>();
    for (const location of locations) {
        const match = /^(.*):(\d+):\d+$/.exec(location);
        if (!match?.[1] || !match[2] || seen.has(match[1])) continue;
        seen.add(match[1]);
        const text = await base.source.readSnippet?.(match[1], Number(match[2]));
        if (text) snippets.push({ location, text });
        if (snippets.length >= 4) break;
    }
    return snippets;
}
