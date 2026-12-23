import type { DatabaseExecutor } from "../infrastructure/db/tx.js";
import { assertOperationClaim } from "./execution-fence.js";
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    acceptanceCriteria,
    deliveryCandidates,
    projectBuilds,
    verificationResults,
    verificationRuns,
} from "../infrastructure/db/schema/index.js";
import type { CircuitBreakerTracker } from "../agents/runtime-engine.js";
import { FULLSTACK_TEMPLATE_ID } from "../infrastructure/sandbox/template-scaffold.js";
import type { BuildVerifyResult } from "./build-verifier.js";
import { headTailSummary, summarizeReportDetail } from "./failure-log-summary.js";
import { ensureDefaultAcceptanceSet } from "./orchestration-helpers.js";
import type { LoadedOpContext } from "./operation-loop.js";

interface DefaultCriterionSpec {
    readonly logicalKey: "sys:build" | "sys:migration" | "sys:runtime_health";
    readonly category: string;
    readonly description: string;
}

const DEFAULT_CRITERIA: readonly DefaultCriterionSpec[] = [
    {
        logicalKey: "sys:build",
        category: "build",
        description: "TypeScript compilation & Vite production build",
    },
    {
        logicalKey: "sys:migration",
        category: "migration",
        description: "SQLite schema & migration compatibility",
    },
    {
        logicalKey: "sys:runtime_health",
        category: "runtime_health",
        description: "Runtime server /__ab/health & GET / HTML verification",
    },
];

async function ensureDefaultBuildCriteria(
    db: DatabaseExecutor,
    projectId: bigint,
): Promise<Map<DefaultCriterionSpec["logicalKey"], bigint>> {
    const ids = new Map<DefaultCriterionSpec["logicalKey"], bigint>();
    for (const spec of DEFAULT_CRITERIA) {
        const [existing] = await db
            .select({ id: acceptanceCriteria.id })
            .from(acceptanceCriteria)
            .where(
                and(
                    eq(acceptanceCriteria.projectId, projectId),
                    eq(acceptanceCriteria.logicalKey, spec.logicalKey),
                    eq(acceptanceCriteria.revision, 1),
                ),
            )
            .limit(1);
        if (existing) {
            ids.set(spec.logicalKey, existing.id);
            continue;
        }
        const [created] = await db
            .insert(acceptanceCriteria)
            .values({
                publicId: nanoid(21),
                projectId,
                logicalKey: spec.logicalKey,
                revision: 1,
                category: spec.category,
                severity: "blocking",
                description: spec.description,
                assertionSpec: { check: spec.category },
            })
            .returning({ id: acceptanceCriteria.id });
        ids.set(spec.logicalKey, created!.id);
    }
    return ids;
}

export interface CriterionOutcome {
    readonly key: DefaultCriterionSpec["logicalKey"];
    readonly outcome: "passed" | "failed" | "not_executed";
    readonly summary: string;
}

function buildPassedOutcomes(verifyResult?: BuildVerifyResult): CriterionOutcome[] {
    return [
        { key: "sys:build", outcome: "passed", summary: "Production build succeeded." },
        {
            key: "sys:migration",
            outcome: verifyResult?.migrationChecked ? "passed" : "not_executed",
            summary: verifyResult?.migrationChecked
                ? "SQLite migrations verified cleanly."
                : "No SQL migration files in project.",
        },
        {
            key: "sys:runtime_health",
            outcome: "passed",
            summary: "Server passed /__ab/health and GET / HTML check.",
        },
    ];
}

function skippedOrPassedMigration(
    verifyResult: BuildVerifyResult,
    migrationPassed: boolean,
    isHealthFail: boolean,
): Pick<CriterionOutcome, "outcome" | "summary"> {
    if (migrationPassed) {
        return { outcome: "passed", summary: "SQLite migrations verified cleanly." };
    }
    const summary =
        isHealthFail && !verifyResult.migrationChecked
            ? "No SQL migration files in project."
            : "Skipped after build failure.";
    return { outcome: "not_executed", summary };
}

function buildFailedOutcomes(verifyResult: BuildVerifyResult, detail: string): CriterionOutcome[] {
    const isMigrationFail =
        verifyResult.failedStage !== undefined
            ? verifyResult.failedStage === "migration"
            : Boolean(verifyResult.migrationChecked && verifyResult.migrationCompatible === false);
    if (isMigrationFail) {
        return [
            {
                key: "sys:build",
                outcome: verifyResult.buildLogs ? "passed" : "not_executed",
                summary: verifyResult.buildLogs
                    ? "Production build completed before migration verification."
                    : "Skipped due to incompatible SQL migration.",
            },
            { key: "sys:migration", outcome: "failed", summary: detail },
            {
                key: "sys:runtime_health",
                outcome: "not_executed",
                summary: "Skipped after migration failure.",
            },
        ];
    }
    const isHealthFail =
        verifyResult.failedStage !== undefined
            ? verifyResult.failedStage === "health"
            : /__ab\/health|GET \/|ab-verify-server/i.test(detail);
    const migrationPassed =
        verifyResult.failedStage !== "build" &&
        verifyResult.migrationChecked === true &&
        verifyResult.migrationCompatible !== false;
    return [
        {
            key: "sys:build",
            outcome: isHealthFail ? "passed" : "failed",
            summary: isHealthFail ? "Production build succeeded." : detail,
        },
        {
            key: "sys:migration",
            ...skippedOrPassedMigration(verifyResult, migrationPassed, isHealthFail),
        },
        {
            key: "sys:runtime_health",
            outcome: isHealthFail ? "failed" : "not_executed",
            summary: isHealthFail ? detail : "Skipped after build failure.",
        },
    ];
}

function notExecutedOutcomes(summary: string): CriterionOutcome[] {
    return [
        { key: "sys:build", outcome: "not_executed", summary },
        { key: "sys:migration", outcome: "not_executed", summary },
        { key: "sys:runtime_health", outcome: "not_executed", summary },
    ];
}

export function deriveCriterionOutcomes(
    verifyResult: BuildVerifyResult | undefined,
    fallbackSummary: string,
): CriterionOutcome[] {
    if (!verifyResult) return notExecutedOutcomes(fallbackSummary);
    if (verifyResult.ok) return buildPassedOutcomes(verifyResult);
    const detail = summarizeReportDetail(
        verifyResult.errorSummary ?? fallbackSummary,
        fallbackSummary,
    );
    return buildFailedOutcomes(verifyResult, detail);
}

export async function recordVerificationResults(
    db: DatabaseExecutor,
    input: {
        readonly projectId: bigint;
        readonly verificationRunId: bigint;
        readonly verifyResult?: BuildVerifyResult;
        readonly fallbackSummary?: string;
        readonly durationMs?: number;
    },
): Promise<void> {
    const criteriaIds = await ensureDefaultBuildCriteria(db, input.projectId);
    const outcomes = deriveCriterionOutcomes(
        input.verifyResult,
        input.fallbackSummary ?? "Build verification failed.",
    );
    const dur = input.durationMs !== undefined ? BigInt(Math.max(0, input.durationMs)) : null;
    for (const item of outcomes) {
        const criterionId = criteriaIds.get(item.key);
        if (!criterionId) continue;
        await db.insert(verificationResults).values({
            verificationRunId: input.verificationRunId,
            criterionId,
            outcome: item.outcome,
            severity: "blocking",
            summary: item.summary,
            evidenceRefs: [],
            durationMs: dur,
        });
    }
}

interface FailedBuildInput {
    readonly inconclusiveAbort?: boolean;
    readonly budgetReason?: string;
    readonly ctx: LoadedOpContext;
    readonly imageDigest: string;
    readonly errorCode: string;
    readonly errorSummary: string;
    readonly verifyResult?: BuildVerifyResult;
    readonly durationMs: number;
}

async function insertFailedBuildAndCandidate(
    db: DatabaseExecutor,
    input: FailedBuildInput,
    acceptanceSetId: bigint,
    now: Date,
): Promise<{ buildId: bigint; candidateId: bigint }> {
    const [build] = await db
        .insert(projectBuilds)
        .values({
            publicId: nanoid(21),
            projectId: input.ctx.project.id,
            operationId: input.ctx.operation.id,
            repositoryId: input.ctx.repo.id,
            commitOid: "uncommitted",
            gitRef: "refs/heads/main",
            templateVersion: FULLSTACK_TEMPLATE_ID,
            runtimeVersion: "node22",
            imageDigest: input.imageDigest,
            lockfileDigest: "template-default",
            buildConfigSnapshot: { template: FULLSTACK_TEMPLATE_ID },
            status: "failed",
            errorCode: input.errorCode,
            durationMs: BigInt(Math.max(0, input.durationMs)),
            startedAt: now,
            finishedAt: now,
        })
        .returning({ id: projectBuilds.id });
    const [candidate] = await db
        .insert(deliveryCandidates)
        .values({
            publicId: nanoid(21),
            projectId: input.ctx.project.id,
            operationId: input.ctx.operation.id,
            repositoryId: input.ctx.repo.id,
            commitOid: "uncommitted",
            gitRef: "refs/heads/main",
            baseVersionId: input.ctx.operation.baseVersionId,
            expectedCurrentVersionId: input.ctx.operation.expectedCurrentVersionId,
            buildId: build!.id,
            acceptanceSetId,
            impactLevel: "unassessed",
            status: "rejected",
        })
        .returning({ id: deliveryCandidates.id });
    return { buildId: build!.id, candidateId: candidate!.id };
}

export function repairFailureSignature(verifyRes: BuildVerifyResult): string {
    const summary = verifyRes.errorSummary ?? "build-error";
    const lines = summary
        .replace(/\b(?:built|failed)(?: in)?\s+\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "build finished")
        .replace(/^\s*\d+ modules transformed\.\s*$/gm, "")
        .replace(/^\[?\d{4}-\d{2}-\d{2}T[\d:.]+Z\]?\s*/gm, "")
        .replace(/(?:\/[^\s/:]+)*\/workspace\//g, "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    const diagnostics = lines.filter((line) =>
        /(?:\.[cm]?[jt]sx?[:(].*\b(?:error|expected|cannot)\b|\berror TS\d+\b)/i.test(line),
    );
    const normalized = (diagnostics.length ? [...new Set(diagnostics)].sort() : lines).join("\n");
    return createHash("sha256")
        .update(verifyRes.failedStage ?? "unknown")
        .update("\0")
        .update(normalized)
        .digest("hex")
        .slice(0, 16);
}

export function evaluateRepairAbort(
    breaker: CircuitBreakerTracker,
    verifyRes: BuildVerifyResult,
    durationMs: number,
): {
    readonly ok: false;
    readonly durationMs: number;
    readonly errorCode: string;
    readonly errorSummary: string;
    readonly verifyResult: BuildVerifyResult;
} | null {
    const decision = breaker.recordRepairRound([repairFailureSignature(verifyRes)]);
    if (decision.decision !== "abort") return null;
    const detail = verifyRes.errorSummary
        ? `${decision.reason ?? "Repair stalled"}\n\n${verifyRes.errorSummary}`
        : (decision.reason ?? "Repair stalled");
    return {
        ok: false,
        durationMs,
        errorCode: decision.code ?? "REPAIR_STALLED",
        errorSummary: detail,
        verifyResult: verifyRes,
    };
}

async function insertFailedVerificationRun(
    db: DatabaseExecutor,
    input: FailedBuildInput,
    ids: { buildId: bigint; candidateId: bigint; acceptanceSetId: bigint },
    now: Date,
): Promise<bigint> {
    const [vRun] = await db
        .insert(verificationRuns)
        .values({
            publicId: nanoid(21),
            projectId: input.ctx.project.id,
            operationId: input.ctx.operation.id,
            candidateId: ids.candidateId,
            buildId: ids.buildId,
            acceptanceSetId: ids.acceptanceSetId,
            executionStatus: input.inconclusiveAbort
                ? input.budgetReason === "RUN_DURATION_LIMIT"
                    ? "timed_out"
                    : "errored"
                : "completed",
            verdict: input.inconclusiveAbort ? "inconclusive" : "failed",
            summary: {
                buildOk: false,
                healthOk: input.verifyResult?.healthOk ?? false,
                errorCode: input.errorCode,
                ...(input.budgetReason ? { budgetReason: input.budgetReason } : {}),
                errorSummary: headTailSummary(input.errorSummary, 1_200, 200, input.errorSummary),
                ...(input.verifyResult?.buildLogs
                    ? { buildLogsHead: input.verifyResult.buildLogs.slice(0, 6_000) }
                    : {}),
                ...(input.verifyResult?.controlBuild
                    ? { controlBuild: input.verifyResult.controlBuild }
                    : {}),
            },
            startedAt: now,
            finishedAt: now,
        })
        .returning({ id: verificationRuns.id });
    await db
        .update(deliveryCandidates)
        .set({ latestVerificationRunId: vRun!.id, updatedAt: now })
        .where(eq(deliveryCandidates.id, ids.candidateId));
    return vRun!.id;
}

export async function recordFailedBuildVerification(
    db: AppDatabase,
    logger: Logger,
    input: FailedBuildInput,
): Promise<void> {
    const now = new Date();
    try {
        await db.transaction(async (tx) => {
            await assertOperationClaim(tx, input.ctx.operation.id, input.ctx.workerId);
            const [existing] = await tx
                .select({ id: verificationRuns.id })
                .from(verificationRuns)
                .where(
                    and(
                        eq(verificationRuns.operationId, input.ctx.operation.id),
                        inArray(verificationRuns.verdict, ["failed", "inconclusive"]),
                    ),
                )
                .limit(1);
            if (existing) return;
            const acceptanceSetId = await ensureDefaultAcceptanceSet(
                tx,
                input.ctx.project.id,
                input.ctx.operation.id,
            );
            const ids = await insertFailedBuildAndCandidate(tx, input, acceptanceSetId, now);
            const verificationRunId = await insertFailedVerificationRun(
                tx,
                input,
                { ...ids, acceptanceSetId },
                now,
            );
            await recordVerificationResults(tx, {
                projectId: input.ctx.project.id,
                verificationRunId,
                verifyResult: input.inconclusiveAbort ? undefined : input.verifyResult,
                fallbackSummary: input.errorSummary,
                durationMs: input.durationMs,
            });
        });
    } catch (err) {
        logger.warn(
            { err, operation_id: input.ctx.operation.publicId },
            "record_failed_verification_error",
        );
    }
}
