import type { OperationKind, OperationStatus } from "@app-builder/contracts";

const TERMINAL_OP_STATUSES = new Set<OperationStatus>(["succeeded", "failed", "cancelled"]);

const ALLOWED_OP_TRANSITIONS: Record<OperationStatus, readonly OperationStatus[]> = {
    queued: ["preparing", "failed", "cancelling"],
    preparing: ["running", "waiting_for_user", "failed", "cancelling"],
    running: ["waiting_for_user", "pausing", "succeeded", "failed", "cancelling"],
    waiting_for_user: ["preparing", "cancelling"],
    pausing: ["paused", "failed", "cancelling"],
    paused: ["preparing", "cancelling"],
    cancelling: ["cancelled"],
    succeeded: [],
    failed: [],
    cancelled: [],
};

export function isTerminalOperationStatus(status: OperationStatus): boolean {
    return TERMINAL_OP_STATUSES.has(status);
}

export function canTransitionOperation(
    from: OperationStatus,
    to: OperationStatus,
    kind: OperationKind,
): boolean {
    if (to === "pausing" && kind !== "build") {
        return false;
    }
    return ALLOWED_OP_TRANSITIONS[from].includes(to);
}

const ALLOWED_INTERACTION_TRANSITIONS: Record<string, readonly string[]> = {
    pending: ["answered", "rejected", "expired", "superseded", "cancelled"],
    answered: [],
    rejected: [],
    expired: [],
    superseded: [],
    cancelled: [],
};

export function canTransitionInteraction(from: string, to: string): boolean {
    return ALLOWED_INTERACTION_TRANSITIONS[from]?.includes(to) ?? false;
}
