import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import { DEFAULT_TOOL_REGISTRY } from "../agents/tool-registry.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    agentExecutions,
    agentSteps,
    agentTasks,
    agentToolCalls,
    artifacts,
    operationEvents,
    operationInteractions,
    projectOperations,
} from "../infrastructure/db/schema/index.js";
import { assertExecutionFence, ExecutionLeaseLost } from "./execution-fence.js";

const INTERACTION_TTL_MS = 24 * 60 * 60 * 1000;
const SENSITIVE_KEY_PATTERN =
    /(?:authorization|password|passwd|secret|api[_ -]?key|cookie|(?:^|[_ -])token$|(?:access|refresh|auth|session|csrf|id|bearer)[_ -]?token)/i;
const SECRET_ASSIGNMENT_PATTERN =
    /\b([A-Za-z0-9_.-]{0,64}(?:authorization|password|passwd|secret|api[_ -]?key|cookie|(?:access|refresh|auth|session|csrf|bearer)?[_ -]?token)[A-Za-z0-9_.-]{0,64})(\s*[:=]\s*)(?!\[redacted\])(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+\S+|[^\s,;}\]]+)/gi;
const ZH_CREDENTIAL_PATTERN =
    /(密码|密钥|口令|令牌|秘钥)(\s*[:：=]\s*)(?!\[redacted\])[^\s,，。;；}\]]+/g;
const BARE_SECRET_TOKEN_PATTERN =
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b|\bBearer\s+[A-Za-z0-9._-]{16,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*:[^/\s]+)@/gi;

export function redactSensitiveToolText(text: string): string {
    const trimmed = text.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
            return JSON.stringify(redactStructuredValue(JSON.parse(trimmed)));
        } catch {
            // Not JSON; fall through to plain-text credential redaction.
        }
    }
    return text
        .replace(
            SECRET_ASSIGNMENT_PATTERN,
            (_match, key: string, separator: string) => `${key}${separator}[redacted]`,
        )
        .replace(
            ZH_CREDENTIAL_PATTERN,
            (_match, label: string, separator: string) => `${label}${separator}[redacted]`,
        )
        .replace(URL_CREDENTIAL_PATTERN, "$1[redacted]@")
        .replace(BARE_SECRET_TOKEN_PATTERN, "[redacted]");
}

function redactStructuredValue(value: unknown): unknown {
    if (typeof value === "string") return redactSensitiveToolText(value);
    if (Array.isArray(value)) return value.map(redactStructuredValue);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
                key,
                SENSITIVE_KEY_PATTERN.test(key) ? "[redacted]" : redactStructuredValue(entry),
            ]),
        );
    }
    return value;
}

async function insertPlanArtifact(
    db: DatabaseExecutor,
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

export async function supersedeUnpublishedPendingInteractions(
    db: DatabaseTransaction,
    operationId: bigint,
    now: Date,
): Promise<void> {
    const pending = await db
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.operationId, operationId),
                eq(operationInteractions.blockingScope, "operation"),
                eq(operationInteractions.status, "pending"),
            ),
        );
    if (!pending.length) return;
    const events = await db
        .select({ payload: operationEvents.payload })
        .from(operationEvents)
        .where(
            and(
                eq(operationEvents.operationId, operationId),
                eq(operationEvents.eventType, "interaction.requested"),
            ),
        );
    const published = new Set(
        events
            .map((event) => (event.payload as { interactionId?: unknown })?.interactionId)
            .filter(Boolean),
    );
    const staleIds = pending.filter((row) => !published.has(row.publicId)).map((row) => row.id);
    if (staleIds.length) {
        await db
            .update(operationInteractions)
            .set({ status: "superseded", resolvedAt: now, updatedAt: now })
            .where(inArray(operationInteractions.id, staleIds));
    }
}

export async function persistPlanApprovalRecords(
    db: DatabaseExecutor,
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
    db: DatabaseExecutor,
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
    const [op] = await db
        .select({ inputRevision: projectOperations.inputRevision })
        .from(projectOperations)
        .where(eq(projectOperations.id, input.operationId))
        .limit(1);
    await db.insert(operationInteractions).values({
        publicId: interactionPublicId,
        projectId: input.projectId,
        operationId: input.operationId,
        kind: "clarification",
        blockingScope: "operation",
        status: "pending",
        promptPayload,
        bindingSnapshot: { question: input.question, inputRevision: op?.inputRevision },
        expiresAt: new Date(Date.now() + INTERACTION_TTL_MS),
    });
    return { interactionId: interactionPublicId };
}

export function classifyToolSideEffect(
    toolName: string,
): "read_only" | "sandbox_write" | "stateful_external" {
    const registered = DEFAULT_TOOL_REGISTRY.find((tool) => tool.name === toolName);
    if (registered) return registered.sideEffectLevel;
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

function sanitizeToolArgValue(value: unknown): unknown {
    if (typeof value === "string") {
        const redacted = redactSensitiveToolText(value);
        return redacted.length > 200 ? `${redacted.slice(0, 200)}...` : redacted;
    }
    if (Array.isArray(value)) return value.map(sanitizeToolArgValue);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, entry]) => [
                key,
                SENSITIVE_KEY_PATTERN.test(key) ? "[redacted]" : sanitizeToolArgValue(entry),
            ]),
        );
    }
    return value;
}

export function sanitizeToolArgs(args: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
            key,
            SENSITIVE_KEY_PATTERN.test(key) ? "[redacted]" : sanitizeToolArgValue(value),
        ]),
    );
}

async function resolveStepAndSequence(
    db: DatabaseExecutor,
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

export async function beginTrackedToolCall(
    db: AppDatabase,
    input: {
        operationId: bigint;
        taskId: bigint;
        executionId: bigint;
        modelToolCallId?: string;
        toolName: string;
        args: Record<string, unknown>;
    },
): Promise<bigint> {
    const sideEffectLevel = classifyToolSideEffect(input.toolName);
    return db.transaction(async (tx) => {
        const [op] = await tx
            .select({
                status: projectOperations.status,
                workerId: projectOperations.workerId,
                workerLeaseExpiresAt: projectOperations.workerLeaseExpiresAt,
            })
            .from(projectOperations)
            .where(eq(projectOperations.id, input.operationId))
            .for("update");
        const [execution] = await tx
            .select({
                status: agentExecutions.status,
                expires: agentExecutions.leaseExpiresAt,
                generation: agentExecutions.leaseGeneration,
                workerId: agentExecutions.workerId,
                currentExecutionId: agentTasks.currentExecutionId,
            })
            .from(agentExecutions)
            .innerJoin(agentTasks, eq(agentExecutions.taskId, agentTasks.id))
            .where(
                and(
                    eq(agentExecutions.id, input.executionId),
                    eq(agentExecutions.taskId, input.taskId),
                    eq(agentExecutions.runId, input.operationId),
                ),
            )
            .for("update");
        if (
            op?.status !== "running" ||
            execution?.status !== "running" ||
            execution.currentExecutionId !== input.executionId ||
            execution.generation !== 1n ||
            !execution.expires ||
            execution.expires.getTime() <= Date.now() ||
            !(
                (op.workerId === null && execution.workerId === null) ||
                (op.workerId === execution.workerId &&
                    op.workerLeaseExpiresAt !== null &&
                    op.workerLeaseExpiresAt.getTime() > Date.now())
            )
        ) {
            throw new Error("Tool execution is no longer active.");
        }
        if (sideEffectLevel !== "read_only") {
            const [unresolved] = await tx
                .select({ id: agentToolCalls.id })
                .from(agentToolCalls)
                .where(
                    and(
                        eq(agentToolCalls.operationId, input.operationId),
                        inArray(agentToolCalls.status, ["running", "unknown"]),
                    ),
                )
                .limit(1);
            if (unresolved) throw new Error("An earlier tool outcome requires reconciliation.");
        }
        const { stepId, nextSequence } = await resolveStepAndSequence(tx, input.executionId);
        const [record] = await tx
            .insert(agentToolCalls)
            .values({
                publicId: nanoid(21),
                operationId: input.operationId,
                taskId: input.taskId,
                executionId: input.executionId,
                stepId,
                sequence: nextSequence,
                toolName: input.toolName,
                modelToolCallId: input.modelToolCallId,
                status: "running",
                sideEffectLevel,
                sanitizedArgs: sanitizeToolArgs(input.args),
            })
            .returning({ id: agentToolCalls.id });
        return record!.id;
    });
}

export async function settleTrackedToolCall(
    db: AppDatabase,
    id: bigint,
    status: "succeeded" | "failed" | "unknown",
    durationMs: number,
    options?: { readonly preview?: string; readonly resultObjectKey?: string },
): Promise<void> {
    const preview = options?.preview;
    const resultSummary =
        status === "unknown"
            ? {
                  ok: false,
                  summary: preview ?? "Tool outcome requires reconciliation.",
                  ...(preview ? { preview } : {}),
              }
            : {
                  ok: status === "succeeded",
                  summary:
                      preview ??
                      (status === "succeeded" ? "Tool completed." : "Tool reported a failure."),
                  ...(preview ? { preview } : {}),
              };
    try {
        await db.transaction(async (tx) => {
            const [tool] = await tx
                .select({
                    operationId: agentToolCalls.operationId,
                    executionId: agentToolCalls.executionId,
                })
                .from(agentToolCalls)
                .where(eq(agentToolCalls.id, id))
                .limit(1);
            if (!tool) throw new Error("Tool call no longer exists.");
            if (status !== "unknown") {
                await assertExecutionFence(tx, tool.operationId, tool.executionId);
            }
            const [updated] = await tx
                .update(agentToolCalls)
                .set({
                    status,
                    durationMs: BigInt(Math.max(0, durationMs)),
                    resultSummary,
                    ...(options?.resultObjectKey
                        ? { resultObjectKey: options.resultObjectKey }
                        : {}),
                    errorCode: status === "failed" ? "TOOL_EXECUTION_FAILED" : null,
                    updatedAt: new Date(),
                })
                .where(and(eq(agentToolCalls.id, id), eq(agentToolCalls.status, "running")))
                .returning({ id: agentToolCalls.id });
            if (!updated) throw new Error("Tool outcome could not be recorded on the active call.");
        });
    } catch (error) {
        if (error instanceof ExecutionLeaseLost) {
            await db
                .update(agentToolCalls)
                .set({
                    status: "unknown",
                    resultSummary: {
                        ok: false,
                        summary:
                            "Tool completed after its Execution lease was lost; outcome requires reconciliation.",
                    },
                    updatedAt: new Date(),
                })
                .where(and(eq(agentToolCalls.id, id), eq(agentToolCalls.status, "running")))
                .catch(() => {});
        }
        throw error;
    }
}
