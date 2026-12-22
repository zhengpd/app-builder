import type { Logger } from "pino";
import type { AppServer } from "../api/create-base-server.js";

export function runServer(logger: Logger, app: AppServer, port: number, host = "0.0.0.0"): void {
    let shuttingDown = false;

    const shutdown = async (signal: NodeJS.Signals) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        logger.info({ signal }, "server_shutdown_requested");
        try {
            await app.close();
            process.exit(0);
        } catch (error) {
            logger.error({ err: error, signal }, "server_shutdown_failed");
            process.exit(1);
        }
    };

    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("unhandledRejection", (reason) => {
        logger.fatal({ err: reason }, "unhandled_promise_rejection");
    });
    process.on("uncaughtException", (error) => {
        logger.fatal({ err: error }, "uncaught_exception");
        process.exit(1);
    });

    app.listen({ host, port }).catch((error: unknown) => {
        logger.fatal({ err: error, host, port }, "server_start_failed");
        process.exit(1);
    });
}
