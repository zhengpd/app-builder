import { cancelUnresolvedInstructions } from "./instruction-revisions.js";
import type { DatabaseExecutor } from "../infrastructure/db/tx.js";
import { closeRunClock } from "./run-budget.js";
import { AppError } from "../domains/errors.js";
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { OperationPhase, OperationStatus } from "@app-builder/contracts";
import {
    DeepSeekOpenAiCompatibleAdapter,
    ModelGateway,
    ProviderRequestError,
    type ModelEndpointConfig,
    type ModelPricingSnapshot,
    type ModelProfile,
    type ModelPurpose,
} from "../agents/model-gateway.js";
import type { BackendEnv } from "../config/env.js";
import { scheduleConversationSummary } from "../domains/conversations/summary-scheduling.js";
import { commitDeliveryCandidate } from "../domains/delivery/delivery-gate-service.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    acceptanceSets,
    agentRuns,
    applicationDataGenerations,
    applicationEnvironments,
    conversations,
    deliveryCandidates,
    messages,
    projectBuilds,
    projectOperations,
    verificationRuns,
} from "../infrastructure/db/schema/index.js";
import { FULLSTACK_TEMPLATE_ID } from "../infrastructure/sandbox/template-scaffold.js";
import type { BuildVerifyResult } from "./build-verifier.js";
import { recordVerificationResults } from "./verification-recorder.js";

const DEFAULT_PRICING: ModelPricingSnapshot = {
    inputPerMillionUsd: 0.27,
    cacheReadPerMillionUsd: 0.07,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 1.1,
    currency: "USD",
};

const ALL_PURPOSES: readonly ModelPurpose[] = [
    "planning",
    "coding",
    "designVision",
    "verification",
    "summarization",
    "impactAnalysis",
];

function buildDefaultDeepSeekEndpoint(): ModelEndpointConfig {
    return {
        id: "deepseek-chat",
        provider: "deepseek",
        protocol: "openai_compatible",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        modelName: "deepseek-chat",
        supportsVision: false,
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsStructuredJson: true,
        contextWindowTokens: 64_000,
        maxOutputTokens: 8_192,
        pricingPerMillion: DEFAULT_PRICING,
    };
}

export function buildDefaultModelProfile(env: BackendEnv): ModelProfile {
    const parsedEndpoints = JSON.parse(env.AB_MODEL_ENDPOINTS_JSON) as ModelEndpointConfig[];
    const parsedRouting = JSON.parse(env.AB_MODEL_ROUTING_JSON) as Partial<
        Record<ModelPurpose, string>
    >;
    const endpoints: Record<string, ModelEndpointConfig> = {};
    if (Array.isArray(parsedEndpoints) && parsedEndpoints.length > 0) {
        for (const ep of parsedEndpoints) {
            endpoints[ep.id] = ep;
        }
    } else {
        const fallback = buildDefaultDeepSeekEndpoint();
        endpoints[fallback.id] = fallback;
    }
    const defaultId = Object.keys(endpoints)[0]!;
    const routing = Object.fromEntries(
        ALL_PURPOSES.map((p) => [p, parsedRouting[p] ?? defaultId]),
    ) as Record<ModelPurpose, string>;
    return { id: "runtime-default", routing, endpoints };
}

export function createDefaultModelGateway(env: BackendEnv): ModelGateway {
    const profile = buildDefaultModelProfile(env);
    const adapter = new DeepSeekOpenAiCompatibleAdapter({
        resolveApiKey: (envVar) =>
            envVar === "DEEPSEEK_API_KEY" && env.DEEPSEEK_API_KEY
                ? env.DEEPSEEK_API_KEY
                : process.env[envVar],
    });
    return new ModelGateway(profile, adapter);
}

export async function transitionOperationStatus(
    db: DatabaseExecutor,
    input: {
        readonly projectId: bigint;
        readonly projectPublicId: string;
        readonly operationId: bigint;
        readonly operationPublicId: string;
        readonly kind: string;
        readonly status: OperationStatus;
        readonly phase: OperationPhase | null;
        readonly errorCode?: string | null;
        readonly markStarted?: boolean;
        readonly markFinished?: boolean;
        readonly expectedStatus?: OperationStatus;
        readonly expectedWorkerId?: string;
    },
): Promise<boolean> {
    const now = new Date();
    return db.transaction(async (tx) => {
        const [run] = await tx
            .select({ conversationId: agentRuns.conversationId })
            .from(agentRuns)
            .where(eq(agentRuns.operationId, input.operationId))
            .limit(1);
        if (run) {
            await tx
                .select({ id: conversations.id })
                .from(conversations)
                .where(eq(conversations.id, run.conversationId))
                .for("update");
        }
        const [updated] = await tx
            .update(projectOperations)
            .set({
                status: input.status,
                phase: input.phase,
                ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
                ...(input.markStarted ? { startedAt: now } : {}),
                ...(input.markFinished ? { finishedAt: now } : {}),
                ...(input.markFinished ||
                input.status === "waiting_for_user" ||
                input.status === "paused"
                    ? { budgetSnapshot: closeRunClock(now) }
                    : {}),
                updatedAt: now,
            })
            .where(
                and(
                    eq(projectOperations.id, input.operationId),
                    input.expectedStatus
                        ? eq(projectOperations.status, input.expectedStatus)
                        : undefined,
                    input.expectedWorkerId
                        ? and(
                              eq(projectOperations.workerId, input.expectedWorkerId),
                              sql`${projectOperations.workerLeaseExpiresAt} > ${now}`,
                          )
                        : undefined,
                ),
            )
            .returning({ id: projectOperations.id });
        if (!updated) return false;
        if (input.status === "failed" || input.status === "cancelled") {
            await cancelUnresolvedInstructions(tx, input.operationId, now);
        }
        await appendOperationEvent(tx, {
            projectId: input.projectId,
            projectPublicId: input.projectPublicId,
            operationId: input.operationId,
            operationPublicId: input.operationPublicId,
            eventType: "operation.status_changed",
            visibility: "user",
            payload: {
                operationId: input.operationPublicId,
                kind: input.kind,
                status: input.status,
                phase: input.phase,
                ...(input.errorCode ? { errorCode: input.errorCode } : {}),
                ...(input.markFinished ? { finishedAt: now.toISOString() } : {}),
            },
        });
        return true;
    });
}

export interface AppendAssistantMessageInput {
    readonly projectId: bigint;
    readonly projectPublicId: string;
    readonly conversationId: bigint;
    readonly conversationPublicId: string;
    readonly operationId: bigint;
    readonly operationPublicId: string;
    readonly type: "chat" | "plan_card" | "design_card" | "delivery_result" | "error_notice";
    readonly content: string;
    readonly metadata?: Record<string, unknown>;
}

export async function appendAssistantMessage(
    db: DatabaseExecutor,
    input: AppendAssistantMessageInput,
): Promise<string> {
    const now = new Date();
    const msgPublicId = nanoid(21);
    await db.transaction(async (tx) => {
        const [conv] = await tx
            .update(conversations)
            .set({
                nextMessageSequence: sql`${conversations.nextMessageSequence} + 1`,
                lastMessageAt: now,
                updatedAt: now,
            })
            .where(eq(conversations.id, input.conversationId))
            .returning({ nextSeq: conversations.nextMessageSequence });
        const sequence = conv!.nextSeq - 1n;
        await tx.insert(messages).values({
            publicId: msgPublicId,
            projectId: input.projectId,
            conversationId: input.conversationId,
            sequence,
            role: "assistant",
            type: input.type,
            status: "completed",
            content: input.content,
            metadata: input.metadata ?? {},
            operationId: input.operationId,
        });
        await scheduleConversationSummary(
            tx,
            {
                id: input.conversationId,
                publicId: input.conversationPublicId,
            },
            input.projectPublicId,
            sequence,
        );
        await appendOperationEvent(tx, {
            projectId: input.projectId,
            projectPublicId: input.projectPublicId,
            operationId: input.operationId,
            operationPublicId: input.operationPublicId,
            eventType: "message.completed",
            visibility: "user",
            payload: {
                conversationId: input.conversationPublicId,
                messageId: msgPublicId,
                role: "assistant",
                messageType: input.type,
                sequence: Number(sequence),
                content: input.content,
                status: "completed",
                metadata: input.metadata ?? {},
            },
        });
    });
    return msgPublicId;
}

export async function ensureOwnerPreviewEnvironment(
    db: AppDatabase,
    projectId: bigint,
): Promise<bigint> {
    const [existing] = await db
        .select({ id: applicationEnvironments.id })
        .from(applicationEnvironments)
        .where(
            and(
                eq(applicationEnvironments.projectId, projectId),
                eq(applicationEnvironments.kind, "owner_preview"),
            ),
        )
        .limit(1);
    if (existing) {
        return existing.id;
    }
    return db.transaction(async (tx) => {
        const [envRow] = await tx
            .insert(applicationEnvironments)
            .values({
                publicId: nanoid(21),
                projectId,
                kind: "owner_preview",
                status: "ready",
            })
            .returning();
        const [genRow] = await tx
            .insert(applicationDataGenerations)
            .values({
                environmentId: envRow!.id,
                generationNumber: 1n,
                storageKey: `owner-preview-${projectId.toString()}-g1-${nanoid(8)}`,
                schemaVersion: "1",
                status: "ready",
            })
            .returning();
        await tx
            .update(applicationEnvironments)
            .set({ activeDataGenerationId: genRow!.id })
            .where(eq(applicationEnvironments.id, envRow!.id));
        return envRow!.id;
    });
}

export async function ensureDefaultAcceptanceSet(
    db: DatabaseExecutor,
    projectId: bigint,
    operationId: bigint,
): Promise<bigint> {
    const digest = createHash("sha256").update("default-build-verify-v1").digest("hex");
    const [existing] = await db
        .select({ id: acceptanceSets.id })
        .from(acceptanceSets)
        .where(and(eq(acceptanceSets.projectId, projectId), eq(acceptanceSets.digest, digest)))
        .limit(1);
    if (existing) {
        return existing.id;
    }
    const [created] = await db
        .insert(acceptanceSets)
        .values({ projectId, digest, createdByOperationId: operationId })
        .returning({ id: acceptanceSets.id });
    return created!.id;
}

export interface CommitVerifiedBuildInput {
    readonly projectId: bigint;
    readonly operationId: bigint;
    readonly repositoryId: bigint;
    readonly commitOid: string;
    readonly gitRef: string;
    readonly baseVersionId: bigint | null;
    readonly expectedCurrentVersionId: bigint | null;
    readonly imageDigest: string;
    readonly summary: string;
    readonly buildDurationMs?: number;
    readonly verifyResult?: BuildVerifyResult;
    readonly expectedWorkerId?: string;
    readonly restoredFromVersionId?: bigint | null;
}

async function insertProjectBuildRecord(
    db: AppDatabase,
    input: CommitVerifiedBuildInput,
    now: Date,
): Promise<bigint> {
    const [build] = await db
        .insert(projectBuilds)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            operationId: input.operationId,
            repositoryId: input.repositoryId,
            commitOid: input.commitOid,
            gitRef: input.gitRef,
            templateVersion: FULLSTACK_TEMPLATE_ID,
            runtimeVersion: "node22",
            imageDigest: input.imageDigest,
            lockfileDigest: "template-default",
            buildConfigSnapshot: { template: FULLSTACK_TEMPLATE_ID },
            status: "succeeded",
            durationMs: BigInt(input.buildDurationMs ?? 0),
            startedAt: now,
            finishedAt: now,
        })
        .returning({ id: projectBuilds.id });
    return build!.id;
}

async function insertBuildAndCandidate(
    db: AppDatabase,
    input: CommitVerifiedBuildInput,
    acceptanceSetId: bigint,
    now: Date,
): Promise<{
    buildId: bigint;
    candidateId: bigint;
    candidatePublicId: string;
    hadPublicConfirmationGate: boolean;
}> {
    const buildId = await insertProjectBuildRecord(db, input, now);
    const [candidate] = await db
        .insert(deliveryCandidates)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            operationId: input.operationId,
            repositoryId: input.repositoryId,
            commitOid: input.commitOid,
            gitRef: input.gitRef,
            baseVersionId: input.baseVersionId,
            expectedCurrentVersionId: input.expectedCurrentVersionId,
            buildId,
            acceptanceSetId,
            impactLevel: "low",
            status: "ready",
        })
        .returning({
            id: deliveryCandidates.id,
            publicId: deliveryCandidates.publicId,
            hadPublicConfirmationGate: deliveryCandidates.hadPublicConfirmationGate,
        });

    return {
        buildId,
        candidateId: candidate!.id,
        candidatePublicId: candidate!.publicId,
        hadPublicConfirmationGate: candidate!.hadPublicConfirmationGate,
    };
}

export interface PreparedBuildCandidate {
    readonly buildId: bigint;
    readonly candidateId: bigint;
    readonly candidatePublicId: string;
    readonly commitOid: string;
    readonly hadPublicConfirmationGate: boolean;
}

export async function prepareVerifiedBuildCandidate(
    db: AppDatabase,
    input: CommitVerifiedBuildInput,
): Promise<PreparedBuildCandidate> {
    const now = new Date();
    const acceptanceSetId = await ensureDefaultAcceptanceSet(
        db,
        input.projectId,
        input.operationId,
    );
    await ensureOwnerPreviewEnvironment(db, input.projectId);
    const created = await insertBuildAndCandidate(db, input, acceptanceSetId, now);

    const [vRun] = await db
        .insert(verificationRuns)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            operationId: input.operationId,
            candidateId: created.candidateId,
            buildId: created.buildId,
            acceptanceSetId,
            executionStatus: "completed",
            verdict: "passed",
            summary: { buildOk: true, healthOk: true },
            startedAt: now,
            finishedAt: now,
        })
        .returning({ id: verificationRuns.id });

    await db
        .update(deliveryCandidates)
        .set({ latestVerificationRunId: vRun!.id, updatedAt: now })
        .where(eq(deliveryCandidates.id, created.candidateId));
    await recordVerificationResults(db, {
        projectId: input.projectId,
        verificationRunId: vRun!.id,
        verifyResult: input.verifyResult,
        durationMs: input.buildDurationMs,
    });

    return { ...created, commitOid: input.commitOid };
}

export function buildDefaultRuntimeManifest(): Record<string, unknown> {
    return {
        templateVersion: FULLSTACK_TEMPLATE_ID,
        entryCommand: ["node", "dist/server/runtime/server.js"],
        port: 3000,
    };
}

export async function commitVerifiedBuildToVersion(
    db: AppDatabase,
    input: CommitVerifiedBuildInput,
): Promise<{ versionId: string; versionNumber: number }> {
    const prepared = await prepareVerifiedBuildCandidate(db, input);
    return commitDeliveryCandidate(db, {
        projectId: input.projectId,
        operationId: input.operationId,
        candidateId: prepared.candidateId,
        summary: input.summary,
        runtimeManifest: buildDefaultRuntimeManifest(),
        deliveryVisibility: "keep_public",
        ...(input.expectedWorkerId !== undefined
            ? { expectedWorkerId: input.expectedWorkerId }
            : {}),
        ...(input.restoredFromVersionId !== undefined
            ? { restoredFromVersionId: input.restoredFromVersionId }
            : {}),
    });
}

export function classifyOperationError(error: unknown): {
    errorCode: string;
    userMessage: string;
    detail?: string;
} {
    const detail = error instanceof Error ? error.message.trim().slice(0, 1000) : undefined;
    if (error instanceof AppError) {
        return { errorCode: error.code, userMessage: error.message, detail };
    }
    if (error instanceof ProviderRequestError) {
        const errorCode = error.operationErrorCode ?? "MODEL_UNAVAILABLE";
        const userMessage =
            errorCode === "IMAGE_GENERATION_UNCONFIGURED"
                ? "Image generation service is not configured. Configure an image provider before requesting a design preview."
                : errorCode === "IMAGE_GENERATION_FAILED"
                  ? "Design image generation failed. Adjust the prompt or retry later."
                  : "Model service is temporarily unavailable. Please retry later.";
        return { errorCode, userMessage, detail };
    }
    if (error && typeof error === "object" && "errorCode" in error) {
        return {
            errorCode: String((error as { errorCode: unknown }).errorCode),
            userMessage: "Execution could not be completed. Review the failure details and retry.",
            detail,
        };
    }
    return {
        errorCode: "INTERNAL_ERROR",
        userMessage: "Execution failed unexpectedly. Review the failure details and retry.",
        detail,
    };
}

export async function recordOperationFailure(
    db: AppDatabase,
    input: {
        readonly projectId: bigint;
        readonly projectPublicId: string;
        readonly conversationId: bigint;
        readonly conversationPublicId: string;
        readonly operationId: bigint;
        readonly operationPublicId: string;
        readonly kind: string;
        readonly failedPhase?: OperationPhase | null;
        readonly errorCode: string;
        readonly userMessage: string;
        readonly errorDetail?: string;
        readonly budgetDiagnostic?: Record<string, unknown>;
        readonly expectedWorkerId?: string;
    },
): Promise<void> {
    const [cur] = await db
        .select({ phase: projectOperations.phase, status: projectOperations.status })
        .from(projectOperations)
        .where(eq(projectOperations.id, input.operationId))
        .limit(1);
    if (cur?.status !== "running" && cur?.status !== "queued" && cur?.status !== "preparing")
        return;
    const phase = (cur.phase as OperationPhase | null) ?? input.failedPhase ?? null;
    const transitioned = await transitionOperationStatus(db, {
        ...input,
        status: "failed",
        phase,
        markFinished: true,
        expectedStatus: cur.status,
        expectedWorkerId: input.expectedWorkerId,
    });
    if (!transitioned) return;
    await appendAssistantMessage(db, {
        ...input,
        type: "error_notice",
        content: input.userMessage,
        metadata: {
            errorCode: input.errorCode,
            ...(phase ? { failedPhase: phase } : {}),
            ...(input.errorDetail ? { errorDetail: input.errorDetail } : {}),
            ...(input.budgetDiagnostic ? { budgetDiagnostic: input.budgetDiagnostic } : {}),
        },
    });
}
