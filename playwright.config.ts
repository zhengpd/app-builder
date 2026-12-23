import { defineConfig } from "@playwright/test";
import { apiPort, webPort } from "./e2e/ports.js";

const baseURL = `http://127.0.0.1:${webPort}`;
const shutdown = { signal: "SIGTERM" as const, timeout: 5_000 };

export default defineConfig({
    testDir: "./e2e",
    timeout: 30_000,
    retries: 0,
    use: {
        baseURL,
        headless: true,
    },
    webServer: [
        {
            command:
                "pnpm --filter @app-builder/backend exec tsx src/testing/playwright-fixtures.ts",
            env: {
                NODE_ENV: "test",
                DATABASE_URL: process.env.DATABASE_URL,
                REDIS_URL: process.env.REDIS_URL,
                AB_E2E_FIXTURE_SERVER: "1",
                AB_API_PORT: String(apiPort),
                AB_APP_ORIGIN: baseURL,
                NODE_OPTIONS: [process.env.NODE_OPTIONS, "--conditions=source"]
                    .filter(Boolean)
                    .join(" "),
            },
            url: `http://127.0.0.1:${apiPort}/health/ready`,
            gracefulShutdown: shutdown,
            timeout: 30_000,
        },
        {
            command: `./node_modules/.bin/vp dev apps/app-web --config e2e/vite.config.ts --host 127.0.0.1 --port ${webPort} --strictPort`,
            url: baseURL,
            gracefulShutdown: shutdown,
            timeout: 30_000,
        },
    ],
});
