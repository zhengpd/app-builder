import { Redis } from "ioredis";
import type { Logger } from "pino";
import {
    OPERATION_CONTROL_CHANNEL,
    OperationControlInterrupt,
} from "./operation-control-channel.js";

const activeControllers = new Map<string, AbortController>();

export function registerOperationControlTarget(
    operationPublicId: string,
    controller: AbortController,
): void {
    activeControllers.set(operationPublicId, controller);
}

export function unregisterOperationControlTarget(
    operationPublicId: string,
    controller: AbortController,
): void {
    if (activeControllers.get(operationPublicId) === controller) {
        activeControllers.delete(operationPublicId);
    }
}

export function startOperationControlListener(
    redisUrl: string,
    logger: Logger,
): Promise<() => Promise<void>> {
    const subscriber = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
    subscriber.on("error", (err) => logger.warn({ err }, "operation_control_listener_redis_error"));
    subscriber.on("message", (_channel, raw) => {
        try {
            const parsed = JSON.parse(raw) as { operationPublicId?: unknown; status?: unknown };
            if (typeof parsed.operationPublicId !== "string") return;
            if (parsed.status !== "pausing" && parsed.status !== "cancelling") return;
            const target = activeControllers.get(parsed.operationPublicId);
            if (!target || target.signal.aborted) return;
            target.abort(new OperationControlInterrupt(parsed.status));
        } catch {
            // Malformed control messages are ignored; DB state remains authoritative.
        }
    });
    return subscriber
        .subscribe(OPERATION_CONTROL_CHANNEL)
        .then(() => {
            return async () => {
                activeControllers.clear();
                subscriber.disconnect();
            };
        })
        .catch((error) => {
            subscriber.disconnect();
            throw error;
        });
}
