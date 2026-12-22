import pino, { type DestinationStream, type Logger } from "pino";
import type { ServiceName } from "@app-builder/contracts";

const REDACT_PATHS = [
    "api_key",
    "*.api_key",
    "token",
    "*.token",
    "secret",
    "*.secret",
    "password",
    "*.password",
    "recovery_code",
    "*.recovery_code",
    "authorization",
    "req.headers.authorization",
    "req.headers.cookie",
    'req.headers["x-api-key"]',
];

export function createLogger(
    service: ServiceName,
    level?: string,
    destination?: DestinationStream,
): Logger {
    const options = {
        level: level ?? (process.env.NODE_ENV === "test" ? "silent" : "info"),
        base: {
            service_name: service,
        },
        redact: {
            paths: REDACT_PATHS,
            censor: "[REDACTED]",
        },
    };
    return destination ? pino(options, destination) : pino(options);
}
