import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { AgentRole, OperationStatus, SubmitMode } from "@app-builder/contracts";
import type { AssembledToolCall, ModelGateway, UnifiedMessage } from "../agents/model-gateway.js";
import { assembleAgentPrompt } from "../agents/prompt-assembler.js";
import type { CircuitBreakerTracker } from "../agents/runtime-engine.js";
import type { BackendEnv } from "../config/env.js";
import { isTerminalOperationStatus } from "../domains/operations/state-machine.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    agentRuns,
    conversations,
    messages,
    operationInstructions,
    projectOperations,
    projectRepositories,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import { exportCleanProject } from "../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import type { SandboxFileEntry } from "../infrastructure/sandbox/sandbox-provider.js";
import { generateFullstackTemplateFiles } from "../infrastructure/sandbox/template-scaffold.js";
import { transitionOperationStatus } from "./orchestration-helpers.js";
import {
    buildToolSchemas,
    executeToolCall,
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
}

export interface LoopRunResult {
    readonly stopped: boolean;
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
    if (ctx.project.currentVersionId && repoDirExists(env.AB_DATA_ROOT, ctx.repo.repositoryKey)) {
        const [ver] = await db
            .select({ commitOid: projectVersions.commitOid })
            .from(projectVersions)
            .where(eq(projectVersions.id, ctx.project.currentVersionId))
            .limit(1);
        if (ver) {
            const exported = await exportCleanProject({ repoDir, ref: ver.commitOid });
            return Object.entries(exported.files).map(([filePath, content]) => ({
                path: filePath,
                content,
            }));
        }
    }
    return generateFullstackTemplateFiles({
        projectName: ctx.project.name,
        authEnabled: false,
    }).map((f) => ({ path: f.path, content: f.content }));
}

async function drainPendingSteerMessages(db: AppDatabase, operationId: bigint): Promise<string[]> {
    const pending = await db
        .select({ id: operationInstructions.id, messageId: operationInstructions.messageId })
        .from(operationInstructions)
        .where(
            and(
                eq(operationInstructions.operationId, operationId),
                eq(operationInstructions.status, "pending"),
            ),
        );
    if (pending.length === 0) return [];
    const msgRows = await db
        .select({ content: messages.content })
        .from(messages)
        .where(
            inArray(
                messages.id,
                pending.map((p) => p.messageId),
            ),
        );
    await db
        .update(operationInstructions)
        .set({ status: "merged", updatedAt: new Date() })
        .where(
            inArray(
                operationInstructions.id,
                pending.map((p) => p.id),
            ),
        );
    return msgRows.map((m) => m.content);
}

export async function checkOperationControlState(
    db: AppDatabase,
    ctx: LoadedOpContext,
): Promise<{ stopped: boolean; steerMessages: string[] }> {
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
                phase: null,
                markFinished: true,
            });
        }
        return { stopped: true, steerMessages: [] };
    }
    if (status === "pausing") {
        await transitionOperationStatus(db, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "paused",
            phase: null,
        });
        return { stopped: true, steerMessages: [] };
    }
    const steerMessages = await drainPendingSteerMessages(db, ctx.operation.id);
    return { stopped: false, steerMessages };
}

async function runToolBatch(
    calls: readonly AssembledToolCall[],
    toolCtx: ToolExecutionContext,
    messagesList: UnifiedMessage[],
    breaker: CircuitBreakerTracker,
    finalText: string,
): Promise<LoopRunResult | null> {
    for (const call of calls) {
        const res = await executeToolCall(toolCtx, call);
        const argsHash = createHash("sha256").update(call.argumentsJson).digest("hex");
        const decision = breaker.recordToolCall({
            toolName: call.name,
            canonicalArgsHash: argsHash,
            succeeded: res.ok,
        });
        messagesList.push({
            role: "tool",
            content: [
                { type: "tool_result", callId: call.id, name: call.name, content: res.output },
            ],
        });
        if (res.finished) return { stopped: false, finalText, finished: res.finished };
        if (decision.decision === "abort") {
            return {
                stopped: false,
                finalText,
                abortErrorCode: decision.code ?? "LOOP_DETECTED",
                abortReason: decision.reason,
            };
        }
        if (decision.decision === "warn" && decision.reason) {
            messagesList.push({
                role: "user",
                content: [{ type: "text", text: `Warning: ${decision.reason}` }],
            });
        }
    }
    return null;
}

export async function runModelToolLoop(input: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly mode: SubmitMode;
    readonly role: AgentRole;
    readonly maxTurns: number;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
}): Promise<LoopRunResult> {
    const tools = buildToolSchemas(input.mode, input.role);
    const purpose = input.mode === "plan" ? "planning" : "coding";
    let finalText = "";

    for (let turn = 0; turn < input.maxTurns; turn += 1) {
        const control = await checkOperationControlState(input.db, input.ctx);
        if (control.stopped) return { stopped: true, finalText };
        for (const steer of control.steerMessages) {
            input.messagesList.push({ role: "user", content: [{ type: "text", text: steer }] });
        }
        const completion = await input.gateway.complete({
            purpose,
            messages: input.messagesList,
            tools,
        });
        if (completion.text) finalText = completion.text;
        input.messagesList.push({
            role: "assistant",
            content: [
                ...(completion.text ? [{ type: "text" as const, text: completion.text }] : []),
                ...completion.toolCalls.map((tc) => ({
                    type: "tool_call" as const,
                    callId: tc.id,
                    name: tc.name,
                    argumentsJson: tc.argumentsJson,
                })),
            ],
        });
        if (completion.toolCalls.length === 0) return { stopped: false, finalText };
        const early = await runToolBatch(
            completion.toolCalls,
            input.toolCtx,
            input.messagesList,
            input.breaker,
            finalText,
        );
        if (early) return early;
    }
    return { stopped: false, finalText };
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
