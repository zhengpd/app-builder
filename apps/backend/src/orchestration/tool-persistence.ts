import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    agentExecutions,
    agentSteps,
    agentToolCalls,
    artifacts,
    operationInteractions,
    projectOperations,
} from "../infrastructure/db/schema/index.js";

const INTERACTION_TTL_MS = 24 * 60 * 60 * 1000;

async function insertPlanArtifact(
    db: AppDatabase,
    projectId: bigint,
    operationId: bigint,
    contentJson: { summary: string; acceptanceCriteria: string[] },
): Promise<{ planPublicId: string; inputRevision: number }> {
    const sha256 = createHash("sha256").update(JSON.stringify(contentJson)).digest("hex");
    const [op] = await db
        .select({
            baseVersionId: projectOperations.baseVersionId,
            inputRevision: projectOperations.inputRevision,
        })
        .from(projectOperations)
        .where(eq(projectOperations.id, operationId))
        .limit(1);
    const existing = await db
        .select({ revision: artifacts.revision })
        .from(artifacts)
        .where(eq(artifacts.projectId, projectId));
    const nextRevision = existing.reduce((max, row) => Math.max(max, row.revision), 0) + 1;
    const planPublicId = nanoid(21);
    await db.insert(artifacts).values({
        publicId: planPublicId,
        projectId,
        logicalKey: `plan-${operationId.toString()}`,
        revision: nextRevision,
        kind: "plan",
        sourceOperationId: operationId,
        baseVersionId: op?.baseVersionId ?? null,
        inputRevision: op?.inputRevision ?? 1,
        contentJson,
        sha256,
    });
    return { planPublicId, inputRevision: op?.inputRevision ?? 1 };
}

export async function persistPlanApprovalRecords(
    db: AppDatabase,
    input: {
        readonly projectId: bigint;
        readonly operationId: bigint;
        readonly summary: string;
        readonly acceptanceCriteria: readonly string[];
    },
): Promise<{ planArtifactId: string; interactionId: string }> {
    const contentJson = {
        summary: input.summary,
        acceptanceCriteria: [...input.acceptanceCriteria],
    };
    const { planPublicId, inputRevision } = await insertPlanArtifact(
        db,
        input.projectId,
        input.operationId,
        contentJson,
    );
    const interactionPublicId = nanoid(21);
    await db.insert(operationInteractions).values({
        publicId: interactionPublicId,
        projectId: input.projectId,
        operationId: input.operationId,
        kind: "plan_approval",
        blockingScope: "operation",
        status: "pending",
        promptPayload: { ...contentJson, artifactId: planPublicId },
        bindingSnapshot: { planArtifactId: planPublicId, inputRevision },
        expiresAt: new Date(Date.now() + INTERACTION_TTL_MS),
    });
    return { planArtifactId: planPublicId, interactionId: interactionPublicId };
}

export async function persistClarificationInteraction(
    db: AppDatabase,
    input: {
        readonly projectId: bigint;
        readonly operationId: bigint;
        readonly question: string;
        readonly options?: readonly string[];
        readonly reason?: string;
    },
): Promise<{ interactionId: string }> {
    const interactionPublicId = nanoid(21);
    const promptPayload = {
        question: input.question,
        ...(input.options && input.options.length > 0 ? { options: [...input.options] } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
    };
    await db.insert(operationInteractions).values({
        publicId: interactionPublicId,
        projectId: input.projectId,
        operationId: input.operationId,
        kind: "clarification",
        blockingScope: "operation",
        status: "pending",
        promptPayload,
        bindingSnapshot: { question: input.question },
        expiresAt: new Date(Date.now() + INTERACTION_TTL_MS),
    });
    return { interactionId: interactionPublicId };
}

function classifyToolSideEffect(
    toolName: string,
): "read_only" | "sandbox_write" | "stateful_external" {
    if (toolName.startsWith("repo_")) return "read_only";
    if (toolName.startsWith("fs_") || toolName === "sandbox_exec") return "sandbox_write";
    return "stateful_external";
}

async function resolveExecutionRef(
    db: AppDatabase,
    runId: bigint,
    taskId?: bigint,
    executionId?: bigint,
): Promise<{ taskId: bigint; executionId: bigint } | null> {
    if (taskId && executionId) return { taskId, executionId };
    const [exec] = await db
        .select({ id: agentExecutions.id, taskId: agentExecutions.taskId })
        .from(agentExecutions)
        .where(eq(agentExecutions.runId, runId))
        .orderBy(desc(agentExecutions.createdAt))
        .limit(1);
    return exec ? { taskId: exec.taskId, executionId: exec.id } : null;
}

function sanitizeToolArgs(args: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(args).map(([k, v]) => [
            k,
            typeof v === "string" && v.length > 200 ? `${v.slice(0, 200)}...` : v,
        ]),
    );
}

async function resolveStepAndSequence(
    db: AppDatabase,
    executionId: bigint,
): Promise<{ stepId: bigint | null; nextSequence: number }> {
    const [[latestStep], [latestCall]] = await Promise.all([
        db
            .select({ id: agentSteps.id })
            .from(agentSteps)
            .where(eq(agentSteps.executionId, executionId))
            .orderBy(desc(agentSteps.sequence))
            .limit(1),
        db
            .select({ sequence: agentToolCalls.sequence })
            .from(agentToolCalls)
            .where(eq(agentToolCalls.executionId, executionId))
            .orderBy(desc(agentToolCalls.sequence))
            .limit(1),
    ]);
    return { stepId: latestStep?.id ?? null, nextSequence: (latestCall?.sequence ?? 0) + 1 };
}

export async function recordAgentToolCallBestEffort(input: {
    readonly db?: AppDatabase;
    readonly operationId?: bigint;
    readonly runId?: bigint;
    readonly taskId?: bigint;
    readonly executionId?: bigint;
    readonly toolName: string;
    readonly modelToolCallId?: string;
    readonly args: Record<string, unknown>;
    readonly ok: boolean;
    readonly outputPreview: string;
    readonly durationMs: number;
}): Promise<void> {
    if (!input.db || !input.operationId) return;
    try {
        const ref = await resolveExecutionRef(
            input.db,
            input.runId ?? input.operationId,
            input.taskId,
            input.executionId,
        );
        if (!ref) return;
        const { stepId, nextSequence } = await resolveStepAndSequence(input.db, ref.executionId);
        const preview = input.ok
            ? input.outputPreview.slice(0, 240)
            : input.outputPreview.slice(-600);
        await input.db.insert(agentToolCalls).values({
            publicId: nanoid(21),
            operationId: input.operationId,
            taskId: ref.taskId,
            executionId: ref.executionId,
            stepId,
            sequence: nextSequence,
            toolName: input.toolName,
            modelToolCallId: input.modelToolCallId ?? null,
            status: input.ok ? "succeeded" : "failed",
            errorCode: input.ok ? null : "TOOL_EXECUTION_FAILED",
            sideEffectLevel: classifyToolSideEffect(input.toolName),
            sanitizedArgs: sanitizeToolArgs(input.args),
            resultSummary: { ok: input.ok, summary: preview, preview },
            durationMs: BigInt(Math.max(0, Math.round(input.durationMs))),
        });
    } catch {
        // Best-effort persistence: never fail tool execution if execution row is absent.
    }
}
