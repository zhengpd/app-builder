import type { LineageMemoryRow } from "./lineage-helper.js";

export interface MemoryProjectionOptions {
    readonly maxTotalItems?: number;
    readonly maxCriticalItems?: number;
    readonly maxStandardItems?: number;
    readonly maxDeliverySummaryItems?: number;
    readonly maxTokens?: number;
}

export interface MemoryProjectionResult<T extends LineageMemoryRow> {
    readonly selected: readonly T[];
    readonly overflowCount: number;
    readonly totalEffectiveCount: number;
    readonly estimatedTokens: number;
}

const DEFAULT_MAX_TOTAL = 24;
const DEFAULT_MAX_CRITICAL = 12;
const DEFAULT_MAX_STANDARD = 12;
const DEFAULT_MAX_DELIVERY = 3;
const DEFAULT_MAX_TOKENS = 2000;
const CRITICAL_TRUNCATE_CHARS = 240;

function isCriticalCategory(category: string): boolean {
    return category === "auth_rule" || category === "constraint";
}

function isUserExplicit(sourceType: string): boolean {
    return sourceType === "user_explicit";
}

function isProtectedCritical(row: Pick<LineageMemoryRow, "category" | "sourceType">): boolean {
    return (
        row.category === "auth_rule" ||
        (row.category === "constraint" && isUserExplicit(row.sourceType))
    );
}

function categoryBucket(category: string): 0 | 1 | 2 {
    if (isCriticalCategory(category)) return 0;
    if (category === "delivery_summary") return 2;
    return 1;
}

export function estimateMemoryTokens(row: Pick<LineageMemoryRow, "category" | "content">): number {
    const text = `[${row.category}] ${row.content}`;
    return Math.max(8, Math.ceil(Buffer.byteLength(text, "utf8") / 3));
}

export function compareMemoriesByPriority(a: LineageMemoryRow, b: LineageMemoryRow): number {
    const bucketDiff = categoryBucket(a.category) - categoryBucket(b.category);
    if (bucketDiff !== 0) return bucketDiff;
    const explicitDiff =
        Number(isUserExplicit(b.sourceType)) - Number(isUserExplicit(a.sourceType));
    if (explicitDiff !== 0) return explicitDiff;
    const timeDiff = b.updatedAt.getTime() - a.updatedAt.getTime();
    if (timeDiff !== 0) return timeDiff;
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

export function computeMemoryTokenBudget(effectiveContextBudget: number): number {
    const ratioCap = Math.floor(effectiveContextBudget * 0.08);
    return Math.min(DEFAULT_MAX_TOKENS, Math.max(400, ratioCap));
}

function selectByBucketCaps<T extends LineageMemoryRow>(
    sorted: readonly T[],
    options: MemoryProjectionOptions,
): T[] {
    const maxCritical = options.maxCriticalItems ?? DEFAULT_MAX_CRITICAL;
    const maxStandard = options.maxStandardItems ?? DEFAULT_MAX_STANDARD;
    const maxDelivery = options.maxDeliverySummaryItems ?? DEFAULT_MAX_DELIVERY;
    const maxTotal = options.maxTotalItems ?? DEFAULT_MAX_TOTAL;
    const counts: [number, number, number] = [0, 0, 0];
    const caps: [number, number, number] = [maxCritical, maxStandard, maxDelivery];
    const capped: T[] = [];
    for (const row of sorted) {
        if (capped.length >= maxTotal) break;
        const bucket = categoryBucket(row.category);
        if (counts[bucket] >= caps[bucket]) continue;
        counts[bucket] += 1;
        capped.push(row);
    }
    return capped;
}

function truncateCriticalRow<T extends LineageMemoryRow>(row: T): T {
    if (row.content.length <= CRITICAL_TRUNCATE_CHARS) return row;
    return { ...row, content: `${row.content.slice(0, CRITICAL_TRUNCATE_CHARS - 1)}…` };
}

export function projectMemoriesForContext<T extends LineageMemoryRow>(
    effectiveRows: readonly T[],
    options: MemoryProjectionOptions = {},
): MemoryProjectionResult<T> {
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    const sorted = [...effectiveRows].sort(compareMemoriesByPriority);
    const capped = selectByBucketCaps(sorted, options);
    const selected: T[] = [];
    let usedTokens = 0;
    for (const row of capped) {
        const tokens = estimateMemoryTokens(row);
        if (usedTokens + tokens <= maxTokens) {
            selected.push(row);
            usedTokens += tokens;
            continue;
        }
        if (isProtectedCritical(row)) {
            const trimmed = truncateCriticalRow(row);
            selected.push(trimmed);
            usedTokens += estimateMemoryTokens(trimmed);
        }
    }
    return {
        selected,
        overflowCount: Math.max(0, effectiveRows.length - selected.length),
        totalEffectiveCount: effectiveRows.length,
        estimatedTokens: usedTokens,
    };
}

export function selectMemoriesForIntent<T extends LineageMemoryRow>(
    effectiveRows: readonly T[],
    limit = 4,
): T[] {
    const nonDelivery = effectiveRows.filter((row) => row.category !== "delivery_summary");
    return [...nonDelivery].sort(compareMemoriesByPriority).slice(0, limit);
}
