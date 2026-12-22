import type { HealthReadyResponse, ServiceName } from "@app-builder/contracts";

export interface DependencyCheckResult {
    name: string;
    ok: boolean;
    latencyMs: number;
}

export function evaluateReadiness(
    service: ServiceName,
    checks: readonly DependencyCheckResult[],
): HealthReadyResponse {
    const allOk = checks.every((item) => item.ok);
    return {
        status: allOk ? "ok" : "unavailable",
        service,
        dependencies: checks.map((item) => ({
            name: item.name,
            status: item.ok ? "ok" : "unavailable",
            latencyMs: item.latencyMs,
        })),
    };
}
