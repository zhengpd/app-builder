import type { AgentRole } from "@app-builder/contracts";
import type { AssembledToolCall } from "../agents/model-gateway.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { LoadedOpContext } from "./operation-loop.js";

const DELTA_FLUSH_INTERVAL_MS = 300;
const DELTA_FLUSH_MIN_CHARS = 80;

export async function emitLoopProgressEvent(
    db: AppDatabase,
    ctx: LoadedOpContext,
    eventType: "step.started" | "step.completed" | "message.delta",
    payload: Record<string, unknown>,
): Promise<void> {
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType,
            visibility: "user",
            payload,
        });
    });
}

export interface ThrottledDeltaEmitter {
    readonly push: (delta: string) => void;
    readonly flush: () => Promise<void>;
}

export function createThrottledDeltaEmitter(
    db: AppDatabase,
    ctx: LoadedOpContext,
    streamMessageId: string,
): ThrottledDeltaEmitter {
    let buffer = "";
    let lastFlushedAt = 0;
    let inFlight: Promise<void> = Promise.resolve();

    const scheduleFlush = () => {
        if (!buffer) return;
        const text = buffer;
        buffer = "";
        lastFlushedAt = Date.now();
        inFlight = inFlight
            .then(() =>
                emitLoopProgressEvent(db, ctx, "message.delta", {
                    conversationId: ctx.conversation.publicId,
                    messageId: streamMessageId,
                    deltaText: text,
                }),
            )
            .catch(() => {});
    };

    return {
        push(delta: string) {
            if (!delta) return;
            buffer += delta;
            const elapsed = Date.now() - lastFlushedAt;
            if (buffer.length >= DELTA_FLUSH_MIN_CHARS || elapsed >= DELTA_FLUSH_INTERVAL_MS) {
                scheduleFlush();
            }
        },
        async flush() {
            scheduleFlush();
            await inFlight;
        },
    };
}

function readArgString(call: AssembledToolCall, key: string): string {
    const val = call.parsedArguments?.[key];
    return typeof val === "string" ? val.trim() : "";
}

export function describeToolAction(call: AssembledToolCall, userPrompt: string): string {
    const zh = /[\u4e00-\u9fff]/.test(userPrompt);
    const targetPath = readArgString(call, "path");
    const command = readArgString(call, "command");
    switch (call.name) {
        case "fs_write_file":
            return zh ? `写入 ${targetPath || "文件"}` : `Writing ${targetPath || "file"}`;
        case "fs_patch_file":
            return zh ? `修改 ${targetPath || "文件"}` : `Editing ${targetPath || "file"}`;
        case "fs_delete_file":
            return zh ? `删除 ${targetPath || "文件"}` : `Deleting ${targetPath || "file"}`;
        case "repo_read_file":
            return zh ? `读取 ${targetPath || "文件"}` : `Reading ${targetPath || "file"}`;
        case "repo_list_files":
            return zh ? "查看项目文件结构" : "Listing project files";
        case "sandbox_exec":
            return zh ? `运行 ${command || "命令"}` : `Running ${command || "command"}`;
        case "finish_build":
            return zh ? "整理构建产物" : "Finalizing build output";
        case "finish_plan":
            return zh ? "整理实施方案" : "Finalizing implementation plan";
        case "request_clarification":
            return zh ? "整理待确认问题" : "Preparing clarification";
        case "memory_query":
            return zh ? "检索项目约定" : "Searching project conventions";
        default:
            return zh ? `执行 ${call.name}` : `Executing ${call.name}`;
    }
}

export async function emitToolStepEvent(
    db: AppDatabase,
    ctx: LoadedOpContext,
    role: AgentRole,
    stepId: string,
    title: string,
    status: "running" | "succeeded" | "failed",
    durationMs?: number,
): Promise<void> {
    const eventType = status === "running" ? "step.started" : "step.completed";
    const payload =
        status === "running"
            ? {
                  operationId: ctx.operation.publicId,
                  taskId: ctx.operation.publicId,
                  role,
                  stepId,
                  title,
              }
            : {
                  operationId: ctx.operation.publicId,
                  taskId: ctx.operation.publicId,
                  role,
                  stepId,
                  status,
                  summary: title,
                  durationMs: durationMs ?? 0,
              };
    await emitLoopProgressEvent(db, ctx, eventType, payload);
}
