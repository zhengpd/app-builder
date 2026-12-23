export const OPERATION_CONTROL_CHANNEL = "ab:operation:control";
export const OPERATION_CONTROL_TOPIC = "pubsub:operation-control";

export class OperationControlInterrupt extends Error {
    readonly status: "pausing" | "cancelling";

    constructor(status: "pausing" | "cancelling") {
        super(
            status === "pausing"
                ? "Operation pause requested."
                : "Operation cancellation requested.",
        );
        this.name = "OperationControlInterrupt";
        this.status = status;
    }
}

export function isOperationControlInterrupt(error: unknown): error is OperationControlInterrupt {
    return error instanceof OperationControlInterrupt;
}
