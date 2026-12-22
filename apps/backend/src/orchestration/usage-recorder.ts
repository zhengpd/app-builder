import { sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { ModelPurpose, NormalizedModelUsage } from "../agents/model-gateway.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { modelRequests, operationUsageSummaries } from "../infrastructure/db/schema/index.js";

export interface RecordModelRequestInput {
    readonly workspaceId: bigint;
    readonly projectId: bigint;
    readonly operationId: bigint;
    readonly operationKind: string;
    readonly purpose: ModelPurpose;
    readonly provider: string;
    readonly endpointId: string;
    readonly modelName: string;
    readonly status: "succeeded" | "failed";
    readonly durationMs: number;
    readonly usage?: NormalizedModelUsage;
    readonly errorCode?: string;
}

function buildUsageValues(input: RecordModelRequestInput) {
    const usage = input.usage;
    return {
        totalInput: BigInt(usage?.total_input_tokens ?? 0),
        cacheRead: BigInt(usage?.cache_read_tokens ?? 0),
        uncached: BigInt(usage?.uncached_input_tokens ?? 0),
        cacheWrite: BigInt(usage?.cache_write_tokens ?? 0),
        output: BigInt(usage?.output_tokens ?? 0),
        reasoning: BigInt(usage?.reasoning_tokens ?? 0),
        costStr: (usage?.cost_usd ?? 0).toFixed(8),
        usageSource: usage?.usage_source ?? "unknown",
        pricingSnapshot: usage?.pricing_snapshot ?? {},
    };
}

async function upsertUsageSummary(
    db: AppDatabase,
    input: RecordModelRequestInput,
    u: ReturnType<typeof buildUsageValues>,
    now: Date,
): Promise<void> {
    const failedInc = input.status === "failed" ? 1 : 0;
    await db
        .insert(operationUsageSummaries)
        .values({
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            operationId: input.operationId,
            operationKind: input.operationKind,
            requestCount: 1,
            failedRequestCount: failedInc,
            totalInputTokens: u.totalInput,
            cacheReadTokens: u.cacheRead,
            cacheWriteTokens: u.cacheWrite,
            outputTokens: u.output,
            reasoningTokens: u.reasoning,
            totalCost: u.costStr,
            hasUnknownUsage: !input.usage,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: operationUsageSummaries.operationId,
            set: {
                requestCount: sql`${operationUsageSummaries.requestCount} + 1`,
                failedRequestCount: sql`${operationUsageSummaries.failedRequestCount} + ${failedInc}`,
                totalInputTokens: sql`${operationUsageSummaries.totalInputTokens} + ${u.totalInput}`,
                cacheReadTokens: sql`${operationUsageSummaries.cacheReadTokens} + ${u.cacheRead}`,
                cacheWriteTokens: sql`${operationUsageSummaries.cacheWriteTokens} + ${u.cacheWrite}`,
                outputTokens: sql`${operationUsageSummaries.outputTokens} + ${u.output}`,
                reasoningTokens: sql`${operationUsageSummaries.reasoningTokens} + ${u.reasoning}`,
                totalCost: sql`(${operationUsageSummaries.totalCost}::numeric + ${u.costStr}::numeric)`,
                updatedAt: now,
            },
        });
}

export async function recordModelRequestUsage(
    db: AppDatabase,
    input: RecordModelRequestInput,
): Promise<void> {
    const now = new Date();
    const u = buildUsageValues(input);
    const ms = Math.max(0, Math.round(input.durationMs));
    try {
        await db.insert(modelRequests).values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            operationId: input.operationId,
            purpose: input.purpose,
            provider: input.provider,
            endpointId: input.endpointId,
            modelName: input.modelName,
            status: input.status,
            usageSource: u.usageSource,
            totalInputTokens: u.totalInput,
            uncachedInputTokens: u.uncached,
            cacheReadTokens: u.cacheRead,
            cacheWriteTokens: u.cacheWrite,
            outputTokens: u.output,
            reasoningTokens: u.reasoning,
            pricingSnapshot: u.pricingSnapshot,
            costAmount: u.costStr,
            durationMs: BigInt(ms),
            errorCode: input.errorCode ?? null,
            startedAt: new Date(now.getTime() - ms),
            finishedAt: now,
        });
        await upsertUsageSummary(db, input, u, now);
    } catch (err) {
        console.warn("[usage-recorder] failed to persist model request usage", {
            operation_id: input.operationId.toString(),
            endpoint_id: input.endpointId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
