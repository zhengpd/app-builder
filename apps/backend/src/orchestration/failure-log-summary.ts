const TRUNCATION_MARK = "\n...[truncated]...\n";

export function headTailSummary(
    text: string,
    headChars: number,
    tailChars: number,
    fallback: string,
): string {
    const trimmed = text.trim();
    if (!trimmed) return fallback;
    const maxLength = headChars + tailChars + TRUNCATION_MARK.length;
    if (trimmed.length <= maxLength) return trimmed;
    return `${trimmed.slice(0, headChars)}${TRUNCATION_MARK}${trimmed.slice(-tailChars)}`;
}

export function summarizeModelErrorLogs(text: string, fallback: string): string {
    return headTailSummary(text, 4_500, 1_000, fallback);
}

export function summarizeReportDetail(text: string, fallback: string): string {
    return headTailSummary(text, 700, 100, fallback);
}
