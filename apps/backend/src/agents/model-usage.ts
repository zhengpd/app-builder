export type UsageSource = "reported" | "estimated" | "unknown";

export interface ModelPricingSnapshot {
    readonly inputPerMillionUsd: number;
    readonly cacheReadPerMillionUsd: number;
    readonly cacheWritePerMillionUsd?: number;
    readonly outputPerMillionUsd: number;
    readonly currency: "USD";
    readonly capturedAt?: string;
}

export interface RawDeepSeekUsage {
    readonly prompt_tokens?: number;
    readonly prompt_cache_hit_tokens?: number;
    readonly prompt_cache_miss_tokens?: number;
    readonly cache_write_tokens?: number;
    readonly completion_tokens?: number;
    readonly reasoning_tokens?: number;
    readonly completion_tokens_details?: {
        readonly reasoning_tokens?: number;
    };
}

export interface NormalizedModelUsage {
    readonly total_input_tokens: number;
    readonly uncached_input_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_write_tokens: number;
    readonly output_tokens: number;
    readonly reasoning_tokens: number | null;
    readonly usage_source: UsageSource;
    readonly cost_usd: number;
    readonly pricing_snapshot: ModelPricingSnapshot;
}

function validTokenCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface BillableTokenCounts {
    totalInput: number;
    uncachedInput: number;
    cacheRead: number;
    cacheWrite: number;
    outputTokens: number;
    reasoningTokens: number | null;
}

function resolveBillableTokens(
    rawUsage: RawDeepSeekUsage | null | undefined,
    pricing: ModelPricingSnapshot,
): BillableTokenCounts | null {
    if (
        !rawUsage ||
        !validTokenCount(rawUsage.prompt_tokens) ||
        !validTokenCount(rawUsage.completion_tokens)
    ) {
        return null;
    }
    const { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss } = rawUsage;
    if (
        (hit !== undefined && !validTokenCount(hit)) ||
        (miss !== undefined && !validTokenCount(miss))
    ) {
        return null;
    }
    const totalInput = rawUsage.prompt_tokens;
    if ((hit !== undefined && hit > totalInput) || (miss !== undefined && miss > totalInput))
        return null;
    if (hit !== undefined && miss !== undefined && hit + miss !== totalInput) return null;
    if (
        rawUsage.cache_write_tokens !== undefined &&
        !validTokenCount(rawUsage.cache_write_tokens)
    ) {
        return null;
    }
    const cacheWrite = rawUsage.cache_write_tokens ?? 0;
    if (cacheWrite > 0 && pricing.cacheWritePerMillionUsd === undefined) return null;
    const cacheRead = hit ?? (miss !== undefined ? totalInput - miss : 0);
    const uncachedInput = miss ?? (hit !== undefined ? totalInput - hit : totalInput);
    const reasoningRaw =
        rawUsage.completion_tokens_details?.reasoning_tokens ?? rawUsage.reasoning_tokens;
    return {
        totalInput,
        uncachedInput,
        cacheRead,
        cacheWrite,
        outputTokens: rawUsage.completion_tokens,
        reasoningTokens: validTokenCount(reasoningRaw) ? reasoningRaw : null,
    };
}

function computeUsdCost(tokens: BillableTokenCounts, pricing: ModelPricingSnapshot): number {
    const rawCost =
        (tokens.uncachedInput * pricing.inputPerMillionUsd +
            tokens.cacheRead * pricing.cacheReadPerMillionUsd +
            tokens.cacheWrite * (pricing.cacheWritePerMillionUsd ?? 0) +
            tokens.outputTokens * pricing.outputPerMillionUsd) /
        1_000_000;
    return Number(rawCost.toFixed(8));
}

export function normalizeModelUsage(
    rawUsage: RawDeepSeekUsage | null | undefined,
    pricingSnapshot: ModelPricingSnapshot,
    source?: UsageSource,
): NormalizedModelUsage {
    const tokens = resolveBillableTokens(rawUsage, pricingSnapshot);
    if (!tokens) {
        return {
            total_input_tokens: 0,
            uncached_input_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: null,
            usage_source: source ?? "unknown",
            cost_usd: 0,
            pricing_snapshot: pricingSnapshot,
        };
    }
    return {
        total_input_tokens: tokens.totalInput,
        uncached_input_tokens: tokens.uncachedInput,
        cache_read_tokens: tokens.cacheRead,
        cache_write_tokens: tokens.cacheWrite,
        output_tokens: tokens.outputTokens,
        reasoning_tokens: tokens.reasoningTokens,
        usage_source: source ?? "reported",
        cost_usd: computeUsdCost(tokens, pricingSnapshot),
        pricing_snapshot: pricingSnapshot,
    };
}
