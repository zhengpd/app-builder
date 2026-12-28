import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Logger } from "pino";
import type { ModelGateway } from "../../agents/model-gateway.js";
import type { VisualEditSourceRef } from "../../agents/prompt-assembler.js";
import type { BackendEnv } from "../../config/env.js";
import { AppError } from "../../domains/errors.js";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import {
    agentRuns,
    artifacts,
    messages,
    operationInstructions,
    projects,
    projectVersions,
} from "../../infrastructure/db/schema/index.js";
import { resolveRepoDir } from "../../infrastructure/git/repo-paths.js";
import { loadIntentContext } from "../context-assembly.js";
import type { ModelRequestCeilings } from "../model-attempt-ledger.js";
import { checkOperationControlState, type LoadedOpContext } from "../operation-loop.js";
import { ensureRunBudgetAllowsUnconfirmedWork } from "../run-budget-guards.js";
import { isLiteralMicroEditText } from "./literal-rules.js";
import {
    isDesignApprovalRequest,
    isDesignPreviewRequest,
    isDesignRevisionRequest,
} from "./design-intent.js";
import { designLogicalKey } from "../design-preview-runner.js";
import { recognizeIntent } from "./recognition.js";
import { answerReadOnly } from "./read-only.js";
import { readIntentSourceSnippets } from "./source-snippets.js";
import { loadStartedRoute } from "./started-route.js";
import { isPendingInstructionConflict } from "../../domains/delivery/delivery-gate-service.js";
import { rejectedScopeMemory, resolveRejectedConfirmation } from "./rejected-confirmation.js";
import {
    assertIntentCurrent,
    completeReadOnlyAnswer,
    intentConfirmationBinding,
    requestIntentClarification,
    requestIntentConfirmation,
} from "./runtime-fence.js";
import type { IntentDecision, IntentIR, IntentReference } from "./schema.js";
import { createIntentInterpreter } from "./semantic-gateway.js";
import { createIntentSource } from "./source.js";

type Proceed = Extract<IntentDecision, { outcome: "proceed" }>;

export interface RuntimeIntent {
    readonly route: Proceed["route"];
    readonly ir?: IntentIR;
    readonly visualEditRef: VisualEditSourceRef | null;
    readonly verifiedSourcePath?: string;
    readonly verifiedEditRequest?: string;
    readonly targetLocations?: readonly string[];
    readonly approvedDesignArtifactId?: bigint;
    readonly parentDesignArtifactId?: string;
}

interface IntentRunInput {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly env: BackendEnv;
    readonly logger: Logger;
    readonly gateway: ModelGateway;
    readonly requestCeilings: ModelRequestCeilings;
}

type RuntimeRecognized = Awaited<ReturnType<typeof recognizeRuntimeInput>>;

async function loadActiveConversationDesign(db: AppDatabase, ctx: LoadedOpContext) {
    const [[design], [lastAssistant]] = await Promise.all([
        db
            .select({
                id: artifacts.id,
                publicId: artifacts.publicId,
                baseVersionId: artifacts.baseVersionId,
            })
            .from(artifacts)
            .where(
                and(
                    eq(artifacts.projectId, ctx.project.id),
                    eq(artifacts.logicalKey, designLogicalKey(ctx.conversation.publicId)),
                    eq(artifacts.kind, "design"),
                ),
            )
            .orderBy(desc(artifacts.revision))
            .limit(1),
        db
            .select({ type: messages.type })
            .from(messages)
            .where(
                and(
                    eq(messages.projectId, ctx.project.id),
                    eq(messages.conversationId, ctx.conversation.id),
                    inArray(messages.type, ["design_card", "delivery_result", "plan_card"]),
                ),
            )
            .orderBy(desc(messages.sequence))
            .limit(1),
    ]);
    if (!design) return null;
    // Implicit natural-language revision/approval stays active across intervening Q&A, error notices,
    // or Plan-mode guidance until a delivery_result/plan_card supersedes it or baseVersionId advances.
    const isActiveReview =
        lastAssistant?.type === "design_card" &&
        design.baseVersionId === ctx.operation.baseVersionId;
    return isActiveReview ? design : null;
}

async function hasVisualEditOrMergedSteer(db: AppDatabase, ctx: LoadedOpContext) {
    const [[inputMsg], [mergedSteer]] = await Promise.all([
        db
            .select({ metadata: messages.metadata })
            .from(messages)
            .where(eq(messages.id, ctx.run.inputMessageId))
            .limit(1),
        db
            .select({ id: operationInstructions.id })
            .from(operationInstructions)
            .where(
                and(
                    eq(operationInstructions.operationId, ctx.operation.id),
                    eq(operationInstructions.status, "merged"),
                ),
            )
            .limit(1),
    ]);
    const meta = (inputMsg?.metadata ?? {}) as { visualEditRef?: unknown };
    return {
        hasVisualEdit: meta.visualEditRef !== undefined,
        hasMergedSteer: Boolean(mergedSteer),
    };
}

function buildApprovedDesignIr(prompt: string, hasBase: boolean): IntentIR {
    const goal = prompt.trim().slice(0, 600) || "Implement approved design";
    return {
        goal,
        actions: [
            {
                kind: hasBase ? "modify" : "create",
                description: goal,
                targetIds: [],
                source: "explicit",
                quote: goal,
            },
        ],
        targets: [],
        constraints: [],
        ambiguities: [],
    };
}

async function resolveExplicitOrNaturalDesignIntent(
    db: AppDatabase,
    ctx: LoadedOpContext,
): Promise<{ intent: RuntimeIntent | null; handled: boolean }> {
    const { hasVisualEdit, hasMergedSteer } = await hasVisualEditOrMergedSteer(db, ctx);
    if (ctx.run.approvedDesignArtifactId !== null && ctx.operation.kind === "build") {
        // When a steer instruction was merged mid-build, fall through to full intent recognition
        // while preserving approvedDesignArtifactId on the returned RuntimeIntent.
        if (hasMergedSteer) return { intent: null, handled: false };
        const hasBase = ctx.operation.baseVersionId !== null;
        return {
            handled: true,
            intent: {
                route: hasBase ? "feature_iteration" : "greenfield_fullstack",
                ir: buildApprovedDesignIr(ctx.userPrompt, hasBase),
                visualEditRef: null,
                approvedDesignArtifactId: ctx.run.approvedDesignArtifactId,
            },
        };
    }
    const strategy = (ctx.run.strategySnapshot ?? {}) as { parentDesignArtifactId?: unknown };
    if (
        typeof strategy.parentDesignArtifactId === "string" &&
        strategy.parentDesignArtifactId.length > 0
    ) {
        return {
            handled: true,
            intent: {
                route: "design_preview",
                visualEditRef: null,
                parentDesignArtifactId: strategy.parentDesignArtifactId,
            },
        };
    }
    if (hasVisualEdit || ctx.run.approvedPlanArtifactId !== null) {
        return { intent: null, handled: false };
    }
    const activeDesign = await loadActiveConversationDesign(db, ctx);
    const prompt = ctx.userPrompt;
    if (isDesignPreviewRequest(prompt) || isDesignRevisionRequest(prompt, activeDesign !== null)) {
        return {
            handled: true,
            intent: {
                route: "design_preview",
                visualEditRef: null,
                ...(activeDesign ? { parentDesignArtifactId: activeDesign.publicId } : {}),
            },
        };
    }
    if (activeDesign && isDesignApprovalRequest(prompt, true)) {
        if (ctx.operation.kind === "plan") {
            const guidance = /[\u4e00-\u9fff]/.test(prompt)
                ? "当前处于 Plan 只读模式，无法直接编写代码。请点击上方设计图卡片中的「可以，按这个实现」按钮，或切换到 Build 模式开始按该设计稿实现。"
                : "You are currently in read-only Plan mode. Click 'Looks good, implement this' on the design preview card above or switch to Build mode to start implementing this design.";
            await completeReadOnlyAnswer(db, ctx, guidance);
            return { handled: true, intent: null };
        }
        await db.transaction(async (tx) => {
            await assertIntentCurrent(tx, ctx);
            const [proj] = await tx
                .select({ currentVersionId: projects.currentVersionId })
                .from(projects)
                .where(eq(projects.id, ctx.project.id))
                .limit(1);
            if (!proj || activeDesign.baseVersionId !== proj.currentVersionId) {
                throw new AppError({
                    statusCode: 409,
                    code: "BASE_VERSION_STALE",
                    message: "The project version changed after this design preview was generated.",
                });
            }
            await tx
                .update(agentRuns)
                .set({ approvedDesignArtifactId: activeDesign.id })
                .where(eq(agentRuns.operationId, ctx.operation.id));
        });
        const hasBase = ctx.operation.baseVersionId !== null;
        return {
            handled: true,
            intent: {
                route: hasBase ? "feature_iteration" : "greenfield_fullstack",
                ir: buildApprovedDesignIr(prompt, hasBase),
                visualEditRef: null,
                approvedDesignArtifactId: activeDesign.id,
            },
        };
    }
    return { intent: null, handled: false };
}

export async function prepareRuntimeIntent(input: IntentRunInput): Promise<RuntimeIntent | null> {
    const { db, ctx } = input;
    const control = await checkOperationControlState(db, ctx);
    if (control.stopped) return null;
    await ensureRunBudgetAllowsUnconfirmedWork(db, ctx, false);
    await db.transaction((tx) => assertIntentCurrent(tx, ctx));
    const resumed = await loadStartedRoute(db, ctx);
    if (resumed && resumed !== "explain_only" && resumed !== "micro_edit") {
        const strategy = (ctx.run.strategySnapshot ?? {}) as { parentDesignArtifactId?: unknown };
        const parentDesignArtifactId =
            resumed === "design_preview" && typeof strategy.parentDesignArtifactId === "string"
                ? strategy.parentDesignArtifactId
                : undefined;
        return {
            route: resumed,
            visualEditRef: null,
            ...(parentDesignArtifactId ? { parentDesignArtifactId } : {}),
            ...(ctx.run.approvedDesignArtifactId !== null
                ? { approvedDesignArtifactId: ctx.run.approvedDesignArtifactId }
                : {}),
        };
    }
    const designOutcome = await resolveExplicitOrNaturalDesignIntent(db, ctx);
    if (designOutcome.handled) return designOutcome.intent;
    while (true) {
        const revision = ctx.operation.inputRevision;
        const startedAt = Date.now();
        const result = await recognizeRuntimeInput(input, resumed);
        logIntentResult(input, result, startedAt);
        const after = await checkOperationControlState(db, ctx);
        if (after.stopped) return null;
        if (revision !== ctx.operation.inputRevision) continue;
        await db.transaction((tx) => assertIntentCurrent(tx, ctx));
        const outcome = await applyLoopOutcome(input, result, revision);
        if (outcome.retry) continue;
        if (outcome.intent && ctx.run.approvedDesignArtifactId !== null) {
            return {
                ...outcome.intent,
                approvedDesignArtifactId: ctx.run.approvedDesignArtifactId,
            };
        }
        return outcome.intent ?? null;
    }
}

async function applyLoopOutcome(
    input: IntentRunInput,
    result: RuntimeRecognized,
    revision: number,
): Promise<{ retry: boolean; intent: RuntimeIntent | null }> {
    try {
        if (result.decision.outcome === "proceed" && result.decision.route === "explain_only") {
            const answered = await answerReadOnly(
                input,
                result.effectiveMessage,
                result.evidence,
                result.targetLocations,
                revision,
                result.sourceSnippets,
            );
            return { retry: !answered, intent: null };
        }
        const rejected = await handleRejectedIntent(input, result);
        if (rejected.done) return { retry: false, intent: rejected.intent ?? null };
        if (result.decision.outcome === "proceed") {
            await ensureRunBudgetAllowsUnconfirmedWork(input.db, input.ctx, false);
        }
        return { retry: false, intent: await dispatchIntentDecision(input, result) };
    } catch (error) {
        if (!isPendingInstructionConflict(error)) throw error;
        const control = await checkOperationControlState(input.db, input.ctx);
        return { retry: !control.stopped, intent: null };
    }
}

async function handleRejectedIntent(
    input: IntentRunInput,
    result: RuntimeRecognized,
): Promise<{ done: boolean; intent?: RuntimeIntent | null }> {
    const { db, ctx } = input;
    const rejected = resolveRejectedConfirmation({
        ctx,
        decision: result.decision,
        ir: result.ir,
        conflictQuotes: "conflictQuotes" in result ? (result.conflictQuotes ?? []) : [],
        memory: result.rejectedMemory,
    });
    if (rejected.kind === "none") return { done: false };
    if (rejected.kind === "no_change") {
        await completeReadOnlyAnswer(db, ctx, rejected.message);
        return { done: true };
    }
    if (rejected.kind === "clarify") {
        await requestIntentClarification(db, ctx, rejected.questions);
        return { done: true };
    }
    await ensureRunBudgetAllowsUnconfirmedWork(db, ctx, false);
    return {
        done: true,
        intent: {
            route: rejected.route,
            ir: rejected.ir,
            visualEditRef: result.visualEditRef,
            targetLocations: result.targetLocations,
        },
    };
}

function logIntentResult(
    { logger, ctx }: IntentRunInput,
    result: Awaited<ReturnType<typeof recognizeRuntimeInput>>,
    startedAt: number,
) {
    logger.info(
        {
            operation_id: ctx.operation.publicId,
            input_revision: ctx.operation.inputRevision,
            intent_duration_ms: Date.now() - startedAt,
            intent_outcome: result.decision.outcome,
            intent_route: result.decision.outcome === "proceed" ? result.decision.route : undefined,
            model_used: result.modelUsed,
            unresolved_count:
                result.ir?.targets.filter(
                    ({ resolution }) => resolution === "missing" || resolution === "ambiguous",
                ).length ?? 0,
            fallback_reason: result.fallbackReason,
        },
        "Intent evaluated",
    );
}

async function dispatchIntentDecision(
    { db, ctx }: IntentRunInput,
    outcome: Awaited<ReturnType<typeof recognizeRuntimeInput>>,
): Promise<RuntimeIntent | null> {
    const {
        decision,
        ir,
        visualEditRef,
        verifiedSourcePath,
        verifiedEditRequest,
        targetLocations,
    } = outcome;
    switch (decision.outcome) {
        case "proceed":
            return {
                route: decision.route,
                ir,
                visualEditRef,
                verifiedSourcePath,
                verifiedEditRequest,
                targetLocations,
            };
        case "clarify":
            await requestIntentClarification(db, ctx, decision.questions);
            return null;
        case "confirm":
            await requestIntentConfirmation(db, ctx, decision.reason);
            return null;
        case "blocked":
            throw new AppError({
                statusCode: 422,
                code: "VALIDATION_ERROR",
                message: decision.reason,
            });
    }
}

async function loadSourceContext({ db, ctx, env }: IntentRunInput) {
    if (ctx.operation.baseVersionId === null) return null;
    const [base] = await db
        .select({ id: projectVersions.publicId, commitOid: projectVersions.commitOid })
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.id, ctx.operation.baseVersionId),
                eq(projectVersions.projectId, ctx.project.id),
            ),
        );
    if (!base)
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "The operation base version is unavailable.",
        });
    const source = createIntentSource({
        repoDir: resolveRepoDir(env.AB_DATA_ROOT, ctx.repo.repositoryKey),
        commitOid: base.commitOid,
    });
    return { id: base.id, source };
}

async function verifySelectedElement(
    visual: Awaited<ReturnType<typeof loadIntentContext>>["visualEdit"],
    base: Awaited<ReturnType<typeof loadSourceContext>>,
) {
    if (!visual) return {};
    if (!visual.success || !base || visual.data.versionId !== base.id) return { invalid: true };
    const info = visual.data;
    const match = await base.source.resolveVisualEdit({
        sourceFile: info.sourceFile,
        line: info.sourceLine,
        col: info.sourceColumn,
        elementTag: info.elementTag,
    });
    if (!match) return { invalid: true };
    const ref: VisualEditSourceRef = {
        sourceFile: match.filePath,
        line: match.line,
        col: match.col,
        elementLabel: match.label,
    };
    const reference: IntentReference = {
        id: `selected:${match.line}:${match.col}`,
        kind: "element",
        mention: match.label.slice(0, 240),
        selected: true,
        locality: match.localityProven ? "isolated" : "unknown",
    };
    return { reference, ref };
}

function approvedReason(
    ctx: LoadedOpContext,
    rows: Awaited<ReturnType<typeof loadIntentContext>>["answeredInteractions"],
    reason: string,
): boolean {
    const expected = intentConfirmationBinding(ctx, reason);
    return rows.some((row) => {
        const actual = row.bindingSnapshot as Partial<typeof expected> | null;
        const answer = row.decisionPayload as { decision?: string } | null;
        return (
            row.kind === "scope_change_confirmation" &&
            answer?.decision === "approve" &&
            row.expiresAt !== null &&
            row.expiresAt.getTime() > Date.now() &&
            actual?.inputRevision === expected.inputRevision &&
            actual.baseVersionId === expected.baseVersionId &&
            actual.currentVersionId === expected.currentVersionId &&
            actual.approvedPlanArtifactId === expected.approvedPlanArtifactId &&
            actual.reasonDigest === expected.reasonDigest
        );
    });
}

type RuntimeInputCommon = {
    sourceSnippets: readonly { location: string; text: string }[];
    rejectedMemory: { digests: readonly string[]; quotes: readonly string[] };
    editRequest: string;
    modelUsed: boolean;
    fallbackReason: string | undefined;
    effectiveMessage: string;
    evidence: Awaited<ReturnType<typeof loadIntentContext>>["evidence"];
    visualEditRef: VisualEditSourceRef | null;
    verifiedSourcePath: string | undefined;
    verifiedEditRequest: string | undefined;
    targetLocations: string[];
};

async function recognizeRuntimeInput(
    input: IntentRunInput,
    preserved?: "explain_only" | "micro_edit",
) {
    const { db, ctx } = input;
    const [loaded, base] = await Promise.all([
        loadIntentContext(db, ctx),
        loadSourceContext(input),
    ]);
    const selected = await verifySelectedElement(loaded.visualEdit, base);
    const latestMicroSteer = loaded.mergedSteerTexts
        .slice()
        .reverse()
        .find((text) => isLiteralMicroEditText(text));
    const editRequest = latestMicroSteer ?? ctx.userPrompt;
    const common: RuntimeInputCommon = {
        sourceSnippets: [],
        rejectedMemory: rejectedScopeMemory(ctx, loaded.scopeDecisionRows, loaded.mergedSteerRows),
        modelUsed: false,
        fallbackReason: undefined,
        effectiveMessage: loaded.effectiveMessage,
        evidence: loaded.evidence,
        visualEditRef: selected.ref ?? null,
        verifiedSourcePath:
            selected.reference?.locality === "isolated" ? selected.ref?.sourceFile : undefined,
        editRequest,
        verifiedEditRequest: selected.reference?.locality === "isolated" ? editRequest : undefined,
        targetLocations: [],
    };
    if (selected.invalid || (preserved === "micro_edit" && !common.verifiedSourcePath)) {
        return invalidSelectionOutcome(common, ctx.userPrompt);
    }
    if (preserved) {
        return {
            ...common,
            sourceSnippets: await readIntentSourceSnippets(base, common.visualEditRef, []),
            ir: undefined,
            decision: { outcome: "proceed", route: preserved } satisfies IntentDecision,
        };
    }
    return runRuntimeRecognition(input, loaded, base, selected.reference, common);
}

function invalidSelectionOutcome(common: RuntimeInputCommon, userPrompt: string) {
    return {
        ...common,
        ir: undefined,
        fallbackReason: "invalid_selection",
        decision: {
            outcome: "blocked",
            reason: /[\u4e00-\u9fff]/.test(userPrompt)
                ? "选中元素无法在本次操作的基准版本中核实。请重新选中元素并提交请求。"
                : "The selected element could not be verified in the base version. Please select it again and resubmit.",
        } satisfies IntentDecision,
    };
}

function runtimeRecognitionInput(
    ctx: LoadedOpContext,
    loaded: Awaited<ReturnType<typeof loadIntentContext>>,
    hasBase: boolean,
    selectedRef: IntentReference | undefined,
    common: RuntimeInputCommon,
) {
    return {
        message: common.effectiveMessage,
        latestInstruction: loaded.mergedSteerTexts.at(-1) ?? ctx.userPrompt,
        mode: (ctx.operation.kind === "plan" ? "plan" : "build") as "plan" | "build",
        hasBaseVersion: hasBase,
        references: selectedRef ? [selectedRef, ...loaded.references] : loaded.references,
        evidence: loaded.evidence,
    };
}

async function runRuntimeRecognition(
    input: IntentRunInput,
    loaded: Awaited<ReturnType<typeof loadIntentContext>>,
    base: Awaited<ReturnType<typeof loadSourceContext>>,
    selectedRef: IntentReference | undefined,
    common: RuntimeInputCommon,
) {
    const { ctx } = input;
    const sourceLocations = new Map<string, string>();
    const interpret = createIntentInterpreter(input);
    let modelUsed = false;
    const result = await recognizeIntent(
        runtimeRecognitionInput(ctx, loaded, base !== null, selectedRef, common),
        {
            interpret: (req, sig) => {
                modelUsed = true;
                return interpret(req, sig);
            },
            resolveTarget: base ? createSourceTargetResolver(base, sourceLocations) : undefined,
            approvedConfirmation: (reason) =>
                approvedReason(ctx, loaded.answeredInteractions, reason),
            signal: ctx.runSignal,
        },
    );
    const targetLocations = resolvedTargetLocations(result.ir, sourceLocations);
    if (
        isUnverifiedMicroEdit(
            common.editRequest,
            result,
            common.verifiedSourcePath,
            loaded.references,
        )
    ) {
        return microEditFallback(result, common, modelUsed, targetLocations);
    }
    const sourceSnippets = await readIntentSourceSnippets(
        base,
        common.visualEditRef,
        targetLocations,
    );
    return {
        ...common,
        ...result,
        modelUsed,
        targetLocations,
        sourceSnippets,
        fallbackReason: !result.ir.actions.length ? "interpretation_unavailable" : undefined,
    };
}

function isUnverifiedMicroEdit(
    prompt: string,
    result: Awaited<ReturnType<typeof recognizeIntent>>,
    verifiedSourcePath: string | undefined,
    references: readonly IntentReference[],
) {
    return (
        result.decision.outcome === "proceed" &&
        result.decision.route === "micro_edit" &&
        (!verifiedSourcePath ||
            !isLiteralMicroEditText(prompt) ||
            references.some((ref) => ref.kind === "resource"))
    );
}

function createSourceTargetResolver(
    base: NonNullable<Awaited<ReturnType<typeof loadSourceContext>>>,
    sourceLocations: Map<string, string>,
) {
    return async ({
        mention,
        kind,
    }: {
        mention: string;
        kind: IntentReference["kind"];
    }): Promise<IntentReference[]> =>
        (await base.source.find(mention))
            .filter((match) => kind === "unknown" || match.kind === kind)
            .map((match) => {
                const location = `${match.filePath}:${match.line}:${match.col}`;
                const id = `source:${createHash("sha256").update(location).digest("hex")}`;
                sourceLocations.set(id, location);
                return {
                    id,
                    kind: match.kind,
                    mention: match.label.slice(0, 240),
                    locality: match.localityProven ? "isolated" : "unknown",
                };
            });
}

function resolvedTargetLocations(ir: IntentIR, sourceLocations: Map<string, string>): string[] {
    return ir.targets.flatMap((target) => {
        if (target.resolution !== "resolved") return [];
        const location = sourceLocations.get(target.reference.id);
        return location ? [location] : [];
    });
}

function microEditFallback(
    result: Awaited<ReturnType<typeof recognizeIntent>>,
    common: RuntimeInputCommon,
    modelUsed: boolean,
    targetLocations: string[],
) {
    return {
        ...common,
        ...result,
        modelUsed,
        targetLocations,
        fallbackReason: "local_execution_unverified",
        decision: { outcome: "proceed", route: "feature_iteration" } satisfies IntentDecision,
    };
}
