import type { Logger } from "pino";
import { AppError } from "../domains/errors.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { redactSensitiveToolText } from "./tool-executor.js";
import type { BuildVerifyResult } from "./build-verifier.js";
import type { LoadedOpContext } from "./operation-loop.js";
import { recordFailedBuildVerification } from "./verification-recorder.js";
import { isRunResourceBudgetError } from "./run-budget-guards.js";

export function enrichRepairFailureWithFirstVerify(
    error: unknown,
    firstFailureLogs: string | undefined,
): unknown {
    if (!(error instanceof Error) || !firstFailureLogs) return error;
    if (
        !(error instanceof AppError) &&
        typeof (error as { errorCode?: unknown }).errorCode !== "string"
    ) {
        return error;
    }
    const flat = redactSensitiveToolText(firstFailureLogs).replace(/\s+/g, " ").trim();
    if (!flat) return error;
    const reason = error.message.slice(0, 400);
    error.message = `${reason}\nFirst QA verification failure (summary): ${flat.slice(0, 500)}`;
    return error;
}

export async function handleRepairCycleError(input: {
    readonly db: AppDatabase;
    readonly logger: Logger;
    readonly ctx: LoadedOpContext;
    readonly imageDigest: string;
    readonly verifyResult: BuildVerifyResult | undefined;
    readonly startedAt: number;
    readonly firstFailureLogs: string | undefined;
    readonly error: unknown;
}): Promise<unknown> {
    const rawError =
        input.ctx.runSignal?.aborted && input.ctx.runSignal.reason !== undefined
            ? input.ctx.runSignal.reason
            : input.error;
    const failure = enrichRepairFailureWithFirstVerify(rawError, input.firstFailureLogs);
    if (
        !input.verifyResult ||
        !(failure instanceof AppError) ||
        failure.code !== "BUDGET_EXCEEDED"
    ) {
        return failure;
    }
    try {
        await recordFailedBuildVerification(input.db, input.logger, {
            ctx: input.ctx,
            imageDigest: input.imageDigest,
            errorCode: failure.code,
            errorSummary: failure.message,
            verifyResult: input.verifyResult,
            durationMs: Date.now() - input.startedAt,
        });
    } catch (recordError) {
        input.logger.warn(
            { err: recordError },
            "Failed to record QA evidence for budget-aborted repair",
        );
    }
    return failure;
}

export async function recordInconclusiveBudgetAbort(input: {
    readonly db: AppDatabase;
    readonly logger: Logger;
    readonly ctx: LoadedOpContext;
    readonly imageDigest: string;
    readonly error: AppError;
    readonly startedAt: number;
    readonly firstFailureLogs?: string;
    readonly verifyResult?: BuildVerifyResult;
}): Promise<void> {
    const budgetReason =
        typeof input.error.details?.reason === "string"
            ? input.error.details.reason
            : "RUN_COST_LIMIT";
    const firstPart = input.firstFailureLogs
        ? ` | First QA failure: ${redactSensitiveToolText(input.firstFailureLogs).replace(/\s+/g, " ").slice(0, 250)}`
        : "";
    await recordFailedBuildVerification(input.db, input.logger, {
        ctx: input.ctx,
        imageDigest: input.imageDigest,
        errorCode: input.error.code,
        errorSummary: `${input.error.message}${firstPart}`.slice(0, 950),
        verifyResult: input.verifyResult,
        durationMs: Date.now() - input.startedAt,
        inconclusiveAbort: true,
        budgetReason,
    });
}

export function asRunBudgetAbort(error: unknown, signal?: AbortSignal): AppError | null {
    const candidate =
        error instanceof AppError
            ? error
            : signal?.aborted && signal.reason instanceof AppError
              ? signal.reason
              : null;
    return candidate && isRunResourceBudgetError(candidate) ? candidate : null;
}
