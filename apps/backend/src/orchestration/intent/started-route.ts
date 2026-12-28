import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import {
    agentTasks,
    operationInstructions,
    operationInteractions,
} from "../../infrastructure/db/schema/index.js";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { LoadedOpContext } from "../operation-loop.js";
import type { IntentDecision } from "./schema.js";

type Route = Extract<IntentDecision, { outcome: "proceed" }>["route"];

async function invalidationCutoff(db: AppDatabase, operationId: bigint): Promise<Date | null> {
    const [[merge], [scope], [pending]] = await Promise.all([
        db
            .select({ updatedAt: operationInstructions.updatedAt })
            .from(operationInstructions)
            .where(
                and(
                    eq(operationInstructions.operationId, operationId),
                    eq(operationInstructions.status, "merged"),
                    isNotNull(operationInstructions.appliedInputRevision),
                ),
            )
            .orderBy(desc(operationInstructions.updatedAt))
            .limit(1),
        db
            .select({ resolvedAt: operationInteractions.resolvedAt })
            .from(operationInteractions)
            .where(
                and(
                    eq(operationInteractions.operationId, operationId),
                    eq(operationInteractions.kind, "scope_change_confirmation"),
                    isNotNull(operationInteractions.resolvedAt),
                ),
            )
            .orderBy(desc(operationInteractions.resolvedAt))
            .limit(1),
        db
            .select({ id: operationInstructions.id })
            .from(operationInstructions)
            .where(
                and(
                    eq(operationInstructions.operationId, operationId),
                    inArray(operationInstructions.status, [
                        "pending",
                        "evaluating",
                        "awaiting_confirmation",
                    ]),
                ),
            )
            .limit(1),
    ]);
    if (pending) return new Date(8640000000000000);
    const dates = [merge?.updatedAt, scope?.resolvedAt].filter((value): value is Date =>
        Boolean(value),
    );
    return dates.length ? new Date(Math.max(...dates.map((date) => date.getTime()))) : null;
}

export async function loadStartedRoute(
    db: AppDatabase,
    ctx: LoadedOpContext,
): Promise<Route | undefined> {
    if (!ctx.operation.startedAt) return;
    const [cutoff, rows] = await Promise.all([
        invalidationCutoff(db, ctx.operation.id),
        db
            .select({
                role: agentTasks.role,
                kind: agentTasks.kind,
                title: agentTasks.title,
                createdAt: agentTasks.createdAt,
            })
            .from(agentTasks)
            .where(
                and(
                    eq(agentTasks.runId, ctx.run.operationId),
                    isNotNull(agentTasks.startedAt),
                    eq(agentTasks.inputRevision, ctx.operation.inputRevision),
                    inArray(agentTasks.status, ["running", "succeeded", "cancelled"]),
                    inArray(agentTasks.kind, [
                        "plan",
                        "design_preview",
                        "analyze",
                        "implement",
                        "verify",
                        "deliver",
                    ]),
                ),
            ),
    ]);
    const fresh = cutoff ? rows.filter((row) => row.createdAt.getTime() > cutoff.getTime()) : rows;
    if (!fresh.length) return;
    if (fresh.some((row) => row.kind === "design_preview")) return "design_preview";
    if (fresh.some((row) => row.kind === "plan")) return "plan_only";
    const implemented = fresh.some((row) => row.kind === "implement");
    if (fresh.some((row) => row.kind === "implement" && row.title === "Implement Targeted Edit")) {
        return "micro_edit";
    }
    if (implemented || fresh.some((row) => row.kind === "verify" || row.kind === "deliver")) {
        return ctx.operation.baseVersionId === null ? "greenfield_fullstack" : "feature_iteration";
    }
    if (fresh.some((row) => row.kind === "analyze" && row.role === "engineer"))
        return "explain_only";
    return ctx.operation.baseVersionId === null ? "greenfield_fullstack" : "feature_iteration";
}
