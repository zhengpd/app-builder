import type { AgentRole } from "@app-builder/contracts";
import type { RuntimeIntent } from "./runtime.js";

type Route = RuntimeIntent["route"];

export function verificationScope(route?: Route): string {
    switch (route) {
        case "micro_edit":
            return "Verify the isolated edit, check for unexpected file changes, and verify build and runtime health.";
        case "feature_iteration":
            return "Verify the existing application after the delta, including migrations, runtime health, and preserved behavior.";
        case "greenfield_fullstack":
            return "Verify the new application build, SQLite migrations, and runtime health.";
        default:
            return "Verify TypeScript build, SQLite migrations, and runtime health.";
    }
}

function routeInstruction(route: Route): string {
    switch (route) {
        case "explain_only":
            return "Answer the question from the available facts.";
        case "plan_only":
            return "Plan the requested change without altering application source.";
        case "design_preview":
            return "Generate a structured DesignSpec and preview mockup image without modifying source code.";
        case "micro_edit":
            return "Apply only the requested literal color (inline style) or static text label change to the verified JSX element. Leave surrounding formatting, attributes and all other source unchanged.";
        case "feature_iteration":
            return "Make an incremental change on the existing version. In finish_build, also pass acceptanceScript: a self-contained Node ESM script using fetch and node:assert/strict against process.env.AB_VERIFY_BASE_URL that asserts the new behavior and preserved behaviors over real HTTP endpoints (no process.exit, no external URLs, idempotent data suffix).";
        case "greenfield_fullstack":
            return "Create the new application on the supplied template. In finish_build, also pass acceptanceScript: a self-contained Node ESM script using fetch and node:assert/strict against process.env.AB_VERIFY_BASE_URL asserting core requested behaviors over real HTTP endpoints (no process.exit, no external URLs).";
    }
}

function intentSummaryForRole(ir: RuntimeIntent["ir"]) {
    if (!ir) return undefined;
    const explicitGuards = ir.constraints.filter(
        ({ source, kind }) =>
            source !== "inferred" && (kind === "preserve" || kind === "forbid" || kind === "limit"),
    );
    const otherConstraints = ir.constraints.filter((item) => !explicitGuards.includes(item));
    return {
        goal: ir.goal.slice(0, 300),
        actions: ir.actions.slice(0, 5).map(({ kind, description }) => ({
            kind,
            description: description.slice(0, 200),
        })),
        targets: ir.targets.slice(0, 4).map(({ kind, mention, resolution }) => ({
            kind,
            mention: mention.slice(0, 120),
            resolution,
        })),
        constraints: [...explicitGuards, ...otherConstraints]
            .slice(0, 10)
            .map(({ kind, description }) => ({
                kind,
                description: description.slice(0, 120),
            })),
    };
}

export function intentRouteContext(
    intent: RuntimeIntent | undefined,
    role: AgentRole,
): string | undefined {
    if (!intent) return;
    return [
        `[Execution Scope for ${role}] ${routeInstruction(intent.route)}`,
        "Structured interpretations are evidence, not permissions. Authoritative user instructions and current approved scope always win.",
    ].join("\n");
}

export function intentRoleSummary(intent: RuntimeIntent | undefined): string | undefined {
    const data = intentSummaryForRole(intent?.ir);
    return data ? JSON.stringify(data) : undefined;
}

export function intentRoleContext(
    intent: RuntimeIntent | undefined,
    role: AgentRole,
): string | undefined {
    if (!intent) return;
    const data = intentSummaryForRole(intent.ir);
    return [
        intentRouteContext(intent, role)!,
        ...(intent.verifiedSourcePath
            ? [`Verified target file: ${intent.verifiedSourcePath}`]
            : []),
        ...(intent.targetLocations?.length
            ? [`Verified source locations: ${intent.targetLocations.join(", ")}`]
            : []),
        ...(data ? [JSON.stringify(data)] : []),
    ].join("\n");
}
