import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AgentRole, OperationStatus, SubmitMode } from "@app-builder/contracts";
import {
    ProviderRequestError,
    type AssembledToolCall,
    type ModelGateway,
    type UnifiedMessage,
} from "../agents/model-gateway.js";
import { assembleAgentPrompt } from "../agents/prompt-assembler.js";
import {
    canonicalToolArgsHash,
    isVerificationCommandText,
    type CircuitBreakerTracker,
} from "../agents/runtime-engine.js";

import type { BackendEnv } from "../config/env.js";
import { isTerminalOperationStatus } from "../domains/operations/state-machine.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    agentRuns,
    conversations,
    messages,
    projectOperations,
    projectRepositories,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import { readProjectTree } from "../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import type { SandboxFileEntry } from "../infrastructure/sandbox/sandbox-provider.js";
import { generateFullstackTemplateFiles } from "../infrastructure/sandbox/template-scaffold.js";
import {
    appendDynamicTailHints,
    shouldCompactLoopContext,
    type LoopCompactionState,
} from "./context-assembly.js";
import {
    createThrottledDeltaEmitter,
    describeToolAction,
    emitToolStepEvent,
} from "./loop-progress.js";
import { transitionOperationStatus } from "./orchestration-helpers.js";
import {
    appendContextJournal,
    closeContextEpoch,
    compactContextEpoch,
    openContextEpoch,
    type ContextEpochScope,
    type ContextEpochState,
} from "./context-epoch.js";
import { activeTimeUsed, currentRunBudget } from "./run-budget.js";
import { isOperationControlInterrupt } from "./operation-control-channel.js";
import { classifyToolSideEffect } from "./tool-persistence.js";
import { closeInterruptedToolsBeforeCheckpoint } from "./workspace-checkpoint.js";
import { assertExecutionFence } from "./execution-fence.js";
import {
    hasInstructionsToEvaluate,
    processInstructionSafePoint,
    type InstructionSafePoint,
} from "./instruction-scope.js";
import {
    readRunUsage,
    trackModelAttempt,
    type ModelRequestCeilings,
} from "./model-attempt-ledger.js";
import {
    boundedToolOutput,
    buildToolSchemas,
    executeToolCall,
    redactSensitiveToolText,
    type ToolExecutionContext,
    type ToolFinishedSignal,
} from "./tool-executor.js";

export interface LoadedOpContext {
    readonly project: typeof projects.$inferSelect;
    readonly operation: typeof projectOperations.$inferSelect;
    readonly run: typeof agentRuns.$inferSelect;
    readonly conversation: typeof conversations.$inferSelect;
    readonly repo: typeof projectRepositories.$inferSelect;
    readonly userPrompt: string;
    readonly workerId?: string;
    readonly runSignal?: AbortSignal;
}

export interface LoopRunResult {
    readonly stopped: boolean;
    readonly scopeWaiting?: boolean;
    readonly finalText: string;
    readonly finished?: ToolFinishedSignal;
    readonly abortErrorCode?: string;
    readonly abortReason?: string;
}

export async function loadOperationContext(
    db: AppDatabase,
    projectPublicId: string,
    operationPublicId: string,
): Promise<LoadedOpContext | null> {
    const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.publicId, projectPublicId))
        .limit(1);
    if (!project) return null;
    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, operationPublicId),
            ),
        )
        .limit(1);
    if (!operation) return null;
    const [run] = await db
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.operationId, operation.id))
        .limit(1);
    if (!run) return null;
    return hydrateRunRelations(db, project, operation, run);
}

async function hydrateRunRelations(
    db: AppDatabase,
    project: typeof projects.$inferSelect,
    operation: typeof projectOperations.$inferSelect,
    run: typeof agentRuns.$inferSelect,
): Promise<LoadedOpContext | null> {
    const [conversation] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.id, run.conversationId))
        .limit(1);
    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, project.id))
        .limit(1);
    if (!conversation || !repo) return null;
    const [inputMsg] = await db
        .select({ content: messages.content })
        .from(messages)
        .where(eq(messages.id, run.inputMessageId))
        .limit(1);
    return { project, operation, run, conversation, repo, userPrompt: inputMsg?.content ?? "" };
}

export async function loadWorkspaceSeedFiles(
    env: BackendEnv,
    db: AppDatabase,
    ctx: LoadedOpContext,
): Promise<SandboxFileEntry[]> {
    const repoDir = resolveRepoDir(env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    if (ctx.operation.baseVersionId !== null) {
        if (!repoDirExists(env.AB_DATA_ROOT, ctx.repo.repositoryKey)) {
            throw new Error("The repository for the operation base version is unavailable.");
        }
        const [ver] = await db
            .select({ commitOid: projectVersions.commitOid })
            .from(projectVersions)
            .where(
                and(
                    eq(projectVersions.id, ctx.operation.baseVersionId),
                    eq(projectVersions.projectId, ctx.project.id),
                ),
            )
            .limit(1);
        if (ver) {
            const tree = await readProjectTree(repoDir, ver.commitOid);
            return Object.entries(tree.files).map(([filePath, content]) => ({
                path: filePath,
                content,
            }));
        }
        throw new Error("The operation base version is unavailable.");
    }
    return generateFullstackTemplateFiles({
        projectName: ctx.project.name,
        authEnabled: false,
    }).map((f) => ({ path: f.path, content: f.content }));
}

export async function checkOperationControlState(
    db: AppDatabase,
    ctx: LoadedOpContext,
    beforePause?: () => Promise<void>,
    point: InstructionSafePoint = {},
): Promise<{ stopped: boolean; steerMessages: string[]; scopeWaiting?: boolean }> {
    const [latest] = await db
        .select({ status: projectOperations.status })
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id))
        .limit(1);
    const status = latest?.status ?? ctx.operation.status;
    if (status === "cancelling" || isTerminalOperationStatus(status as OperationStatus)) {
        if (status === "cancelling") {
            await transitionOperationStatus(db, {
                projectId: ctx.project.id,
                projectPublicId: ctx.project.publicId,
                operationId: ctx.operation.id,
                operationPublicId: ctx.operation.publicId,
                kind: ctx.operation.kind,
                status: "cancelled",
                expectedStatus: "cancelling",
                expectedWorkerId: ctx.workerId,
                phase: null,
                markFinished: true,
            });
        }
        return { stopped: true, steerMessages: [] };
    }
    if (status === "pausing") {
        await beforePause?.();
        await transitionOperationStatus(db, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "paused",
            expectedStatus: "pausing",
            expectedWorkerId: ctx.workerId,
            phase: null,
        });
        return { stopped: true, steerMessages: [] };
    }
    if (status !== "running" && status !== "preparing") {
        return { stopped: true, steerMessages: [] };
    }
    const response = await processInstructionSafePoint(db, ctx, point);
    if (response.stopped && !response.scopeWaiting) {
        return checkOperationControlState(db, ctx, beforePause, point);
    }
    return response;
}

async function executeTrackedTool(call: AssembledToolCall, input: SingleTurnInput, index: number) {
    const stepId = `tool-${input.turn + 1}-${index + 1}`;
    const title = describeToolAction(call, input.ctx.userPrompt);
    const startedAt = Date.now();
    await emitToolStepEvent(input.db, input.ctx, input.role, stepId, title, "running");
    input.ctx.runSignal?.throwIfAborted();
    const res = await executeToolCall(input.toolCtx, call);
    await emitToolStepEvent(
        input.db,
        input.ctx,
        input.role,
        stepId,
        title,
        res.ok ? "succeeded" : "failed",
        Date.now() - startedAt,
    );
    return res;
}

function toolFileInvalidation(call: AssembledToolCall): string | undefined {
    const path = call.parsedArguments.path;
    if (
        ["fs_write_file", "fs_patch_file", "fs_delete_file"].includes(call.name) &&
        typeof path === "string"
    ) {
        return `[file_modified: ${JSON.stringify(path)}] Verify the current file before using earlier reads.`;
    }
    return undefined;
}

function isVerificationCommand(call: AssembledToolCall, ok: boolean): boolean {
    if (!ok || call.name !== "sandbox_exec") return false;
    const command = call.parsedArguments.command;
    return typeof command === "string" && isVerificationCommandText(command);
}

function appendSkippedToolResults(
    messagesList: UnifiedMessage[],
    skipped: readonly AssembledToolCall[],
): void {
    for (const call of skipped) {
        messagesList.push({
            role: "tool",
            content: [
                {
                    type: "tool_result",
                    callId: call.id,
                    name: call.name,
                    content: "Not executed because the batch ended.",
                },
            ],
        });
    }
}

function appendBatchWarnings(messagesList: UnifiedMessage[], warnings: readonly string[]): void {
    if (warnings.length === 0) return;
    messagesList.push({
        role: "user",
        content: [{ type: "text", text: `Warning: ${warnings.join("\n")}` }],
    });
}

function formatLoopAbortReason(
    reason: string | undefined,
    call: AssembledToolCall,
): string | undefined {
    if (!reason || call.name !== "sandbox_exec") return reason;
    const command = call.parsedArguments.command;
    if (typeof command !== "string") return reason;
    return `${reason} (command: ${JSON.stringify(redactSensitiveToolText(command).slice(0, 80))})`;
}

function recordToolBreaker(
    input: SingleTurnInput,
    call: AssembledToolCall,
    res: { ok: boolean; effectiveProgress?: boolean },
) {
    return input.breaker.recordToolCall({
        toolName: call.name,
        canonicalArgsHash: canonicalToolArgsHash(call.parsedArguments ?? {}),
        succeeded: res.ok,
        hadEffectiveProgress: res.ok && res.effectiveProgress === true,
        isReadOnly: classifyToolSideEffect(call.name) === "read_only",
        verificationPassed: isVerificationCommand(call, res.ok),
        targetLabel:
            typeof call.parsedArguments.path === "string" ? call.parsedArguments.path : undefined,
    });
}

async function runToolBatch(
    calls: readonly AssembledToolCall[],
    input: SingleTurnInput,
    finalText: string,
): Promise<LoopRunResult | null> {
    const warnings: string[] = [];
    for (let idx = 0; idx < calls.length; idx += 1) {
        if (input.ctx.runSignal?.aborted) {
            appendSkippedToolResults(input.messagesList, calls.slice(idx));
            throw input.ctx.runSignal.reason;
        }
        if (idx > 0 && (await hasInstructionsToEvaluate(input.db, input.ctx.operation.id))) {
            appendSkippedToolResults(input.messagesList, calls.slice(idx));
            appendBatchWarnings(input.messagesList, warnings);
            return null;
        }
        const call = calls[idx]!;
        const res = await executeTrackedTool(call, input, idx);
        const invalidation =
            res.ok && res.effectiveProgress ? toolFileInvalidation(call) : undefined;
        if (invalidation) warnings.push(invalidation);
        const decision = recordToolBreaker(input, call, res);
        input.messagesList.push({
            role: "tool",
            content: [
                {
                    type: "tool_result",
                    callId: call.id,
                    name: call.name,
                    content: boundedToolOutput(res.output),
                },
            ],
        });
        if (res.finished || decision.decision === "abort") {
            appendSkippedToolResults(input.messagesList, calls.slice(idx + 1));
            appendBatchWarnings(input.messagesList, warnings);
            return res.finished
                ? { stopped: false, finalText, finished: res.finished }
                : {
                      stopped: false,
                      finalText,
                      abortErrorCode: decision.code ?? "LOOP_DETECTED",
                      abortReason: formatLoopAbortReason(decision.reason, call),
                  };
        }
        if (decision.decision === "warn" && decision.reason) {
            warnings.push(decision.reason);
        }
    }
    appendBatchWarnings(input.messagesList, warnings);
    return null;
}

function appendAssistantCompletionMessage(
    messagesList: UnifiedMessage[],
    text: string,
    toolCalls: readonly AssembledToolCall[],
): void {
    messagesList.push({
        role: "assistant",
        content: [
            ...(text ? [{ type: "text" as const, text }] : []),
            ...toolCalls.map((tc) => ({
                type: "tool_call" as const,
                callId: tc.id,
                name: tc.name,
                argumentsJson: tc.argumentsJson,
            })),
        ],
    });
}

interface SingleTurnInput {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly mode: SubmitMode;
    readonly role: AgentRole;
    readonly purpose: "planning" | "coding";
    readonly tools: ReturnType<typeof buildToolSchemas>;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
    readonly compactionState?: LoopCompactionState;
    readonly streamMessageId: string;
    readonly turn: number;
    readonly journal?: { scope: ContextEpochScope; state: ContextEpochState };
    readonly checkpointWorkspace?: () => Promise<void>;
    readonly beforeConsumingModelResult: () => Promise<{
        changed: boolean;
        halted?: LoopRunResult;
    }>;
    readonly additionalSystemContext?: string;
    readonly persistentSystemContext?: string;
    readonly requestCeilings?: ModelRequestCeilings;
}

function measureTurn(input: SingleTurnInput) {
    return input.gateway.measure({
        purpose: input.purpose,
        messages: input.messagesList,
        tools: input.tools,
    });
}

async function budgetAwareMessages(input: SingleTurnInput): Promise<readonly UnifiedMessage[]> {
    const budget = currentRunBudget(input.ctx.operation.budgetSnapshot);
    if (!budget) return input.messagesList;
    const { cost } = await readRunUsage(input.db, input.ctx.operation.id);
    const elapsed = activeTimeUsed(budget);
    const ratio = Math.max(cost / budget.max_cost, elapsed / budget.duration_limit_ms);
    if (ratio < 0.7) return input.messagesList;

    const seconds = Math.max(0, Math.floor((budget.duration_limit_ms - elapsed) / 1000));
    const remainingCost = Math.max(0, budget.max_cost - cost).toFixed(4);
    const priority =
        ratio >= 0.95
            ? "Finish completed work now or report blocking issues."
            : ratio >= 0.85
              ? "Prioritize completing and verifying the current work."
              : "Check the remaining work against the available budget.";
    const messages = appendDynamicTailHints(input.messagesList, [
        `[Run budget] Approximately USD ${remainingCost} and ${seconds}s of active execution time remain.`,
        priority + " Preserve all approved requirements and verification gates.",
    ]);
    const measured = input.gateway.measure({
        purpose: input.purpose,
        messages,
        tools: input.tools,
    });
    return measured.estimatedTokens <= measured.effectiveBudget ? messages : input.messagesList;
}

async function completeTrackedTurn(input: SingleTurnInput, onTextDelta?: (delta: string) => void) {
    const messages = [...(await budgetAwareMessages(input))];
    if (input.additionalSystemContext) {
        messages.splice(1, 0, {
            role: "system",
            content: [{ type: "text", text: input.additionalSystemContext }],
        });
    }
    return input.gateway.complete(
        {
            purpose: input.purpose,
            messages,
            tools: input.tools,
            onTextDelta,
            trackAttempt: trackModelAttempt({
                db: input.db,
                ctx: input.ctx,
                purpose: input.purpose,
                taskId: input.toolCtx.taskId,
                executionId: input.toolCtx.executionId,
                epochId: input.journal?.state.id,
                requestCeilings: input.requestCeilings,
            }),
        },
        input.ctx.runSignal,
    );
}

async function prepareTurnContext(input: SingleTurnInput, force = false): Promise<boolean> {
    const budget = measureTurn(input);
    if (!shouldCompactLoopContext(budget, force)) return false;
    if (!input.journal) return false;
    const { scope, state } = input.journal;
    const view = { messages: input.messagesList, tools: input.tools, purpose: input.purpose };
    const compacted = await compactContextEpoch(
        scope,
        state,
        view,
        input.turn,
        input.checkpointWorkspace,
    );
    if (!compacted) return false;
    input.journal.state = compacted.state;
    input.messagesList.splice(0, input.messagesList.length, ...compacted.messages);
    return true;
}

async function applyLoopControl(
    input: {
        readonly db: AppDatabase;
        readonly ctx: LoadedOpContext;
        readonly messagesList: UnifiedMessage[];
    },
    point: InstructionSafePoint,
    finalText: string,
): Promise<{ changed: boolean; halted?: LoopRunResult }> {
    let changed = false;
    while (true) {
        const control = await checkOperationControlState(
            input.db,
            input.ctx,
            point.beforeScopeWait,
            point,
        );
        input.ctx.runSignal?.throwIfAborted();
        if (control.stopped) {
            return {
                changed,
                halted: { stopped: true, scopeWaiting: control.scopeWaiting, finalText },
            };
        }
        if (control.steerMessages.length === 0) return { changed };
        changed = true;
        for (const text of control.steerMessages) {
            input.messagesList.push({
                role: "user",
                preserveInContext: true,
                content: [{ type: "text", text }],
            });
        }
    }
}

async function executeSingleModelTurn(
    input: SingleTurnInput,
): Promise<{ done: boolean; result?: LoopRunResult; textDelta: string }> {
    if (input.journal) {
        await appendContextJournal(
            input.db,
            input.journal.scope,
            input.journal.state,
            input.messagesList,
            input.turn,
        );
    }
    await prepareTurnContext(input);
    const deltaEmitter = createThrottledDeltaEmitter(input.db, input.ctx, input.streamMessageId);
    const completion = await completeTrackedTurn(input, deltaEmitter.push).catch(async (error) => {
        if (!(error instanceof ProviderRequestError) || !error.contextOverflow) throw error;
        if (!(await prepareTurnContext(input, true))) throw error;
        return completeTrackedTurn(input, deltaEmitter.push);
    });
    if (input.journal)
        await assertExecutionFence(
            input.db,
            input.ctx.operation.id,
            input.journal.scope.executionId,
        );
    const control = await input.beforeConsumingModelResult();
    if (control.changed || control.halted) {
        return { done: Boolean(control.halted), result: control.halted, textDelta: "" };
    }
    await deltaEmitter.flush();
    if (completion.finishReason === "length" || completion.finishReason === "content_filter") {
        throw new ProviderRequestError({
            retryable: false,
            operationErrorCode: "STREAM_INTERRUPTED",
            message: "Model response ended without completing the turn.",
        });
    }
    appendAssistantCompletionMessage(input.messagesList, completion.text, completion.toolCalls);
    const early =
        completion.toolCalls.length > 0
            ? await runToolBatch(completion.toolCalls, input, completion.text)
            : null;
    if (input.journal) {
        await appendContextJournal(
            input.db,
            input.journal.scope,
            input.journal.state,
            input.messagesList,
            input.turn,
        );
    }
    return {
        done: early !== null || completion.toolCalls.length === 0,
        result: early ?? undefined,
        textDelta: completion.text,
    };
}

export async function runModelToolLoop(input: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly mode: SubmitMode;
    readonly role: AgentRole;
    readonly maxTurns?: number;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
    readonly contextWindowTokens?: number;
    readonly compactionState?: LoopCompactionState;
    readonly saveWorkspace?: (executionId: bigint) => Promise<void>;
    readonly additionalSystemContext?: string;
    readonly persistentSystemContext?: string;
    readonly requestCeilings?: ModelRequestCeilings;
    readonly includeMemoryQuery?: boolean;
}): Promise<LoopRunResult> {
    const tools = buildToolSchemas(input.mode, input.role, {
        includeMemoryQuery: input.includeMemoryQuery,
    });
    const purpose = input.mode === "plan" ? "planning" : "coding";
    const streamMessageId = `stream-${nanoid(16)}`;
    let finalText = "";
    const initialRevision = input.ctx.operation.inputRevision;

    const { taskId, executionId } = input.toolCtx;
    const scope =
        taskId !== undefined && executionId !== undefined
            ? {
                  db: input.db,
                  ctx: input.ctx,
                  gateway: input.gateway,
                  taskId,
                  executionId,
                  requestCeilings: input.requestCeilings,
              }
            : null;
    const journal = scope
        ? {
              scope,
              state: await openContextEpoch(scope, {
                  purpose,
                  tools,
                  messages: input.messagesList,
              }),
          }
        : undefined;
    const saveWorkspace =
        scope && input.saveWorkspace ? () => input.saveWorkspace!(scope.executionId) : undefined;

    const point = { executionId, taskId, beforeScopeWait: saveWorkspace };
    try {
        for (let turn = 0; input.maxTurns === undefined || turn < input.maxTurns; turn += 1) {
            if (scope)
                await assertExecutionFence(input.db, input.ctx.operation.id, scope.executionId);
            const control = await applyLoopControl(input, point, finalText);
            if (control.halted) return control.halted;
            const outcome = await executeSingleModelTurn({
                ...input,
                purpose,
                tools,
                streamMessageId,
                turn,
                journal,
                checkpointWorkspace: saveWorkspace,
                additionalSystemContext:
                    [
                        input.persistentSystemContext,
                        input.ctx.operation.inputRevision === initialRevision
                            ? input.additionalSystemContext
                            : undefined,
                    ]
                        .filter(Boolean)
                        .join("\n") || undefined,
                beforeConsumingModelResult: () => applyLoopControl(input, point, finalText),
            });
            if (outcome.textDelta) finalText = outcome.textDelta;
            if (!outcome.done && saveWorkspace && (turn + 1) % 4 === 0) {
                await saveWorkspace();
            }
            if (outcome.done && (outcome.result || input.mode !== "build")) {
                if (outcome.result?.stopped) return outcome.result;
                const latest = await applyLoopControl(input, point, finalText);
                if (latest.halted) return latest.halted;
                if (latest.changed) continue;
                await saveWorkspace?.();
                return outcome.result ?? { stopped: false, finalText };
            }
            if (outcome.done) {
                input.messagesList.push({
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "Continue the implementation. Call finish_build once all required work is done; do not stop with a plain-text reply.",
                        },
                    ],
                });
            }
        }
        return {
            stopped: false,
            finalText,
            abortErrorCode: "BUDGET_EXCEEDED",
            abortReason: "The model turn limit was reached before the operation completed.",
        };
    } catch (error) {
        if (
            isOperationControlInterrupt(error) &&
            error.status === "pausing" &&
            scope &&
            input.saveWorkspace
        ) {
            await closeInterruptedToolsBeforeCheckpoint(input.db, input.ctx.operation.id).catch(
                () => {},
            );
            await input.saveWorkspace(scope.executionId).catch((checkpointError: unknown) => {
                console.warn("[operation-loop] pause checkpoint save skipped", checkpointError);
            });
        }
        throw error;
    } finally {
        if (journal) {
            await closeContextEpoch(journal.scope, journal.state).catch((closeError: unknown) => {
                if (!input.ctx.runSignal?.aborted) throw closeError;
            });
        }
    }
}

export function buildInitialMessages(
    ctx: LoadedOpContext,
    mode: SubmitMode,
    role: AgentRole,
    history: readonly { role: string; content: string }[],
): UnifiedMessage[] {
    const tools = buildToolSchemas(mode, role);
    const assembled = assembleAgentPrompt({
        role,
        mode,
        userLocale: "zh-CN",
        tools,
        baseVersionId: ctx.operation.baseVersionId?.toString() ?? "none",
    });
    const list: UnifiedMessage[] = [
        { role: "system", content: [{ type: "text", text: assembled.systemPrompt }] },
    ];
    for (const msg of history) {
        if (msg.role === "user" || msg.role === "assistant") {
            list.push({ role: msg.role, content: [{ type: "text", text: msg.content }] });
        }
    }
    if (history.length === 0 && ctx.userPrompt) {
        list.push({ role: "user", content: [{ type: "text", text: ctx.userPrompt }] });
    }
    return list;
}
