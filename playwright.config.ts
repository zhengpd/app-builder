import { defineConfig } from "@playwright/test";

export default defineConfig({
    testDir: "./e2e",
    timeout: 30_000,
    retries: 0,
    use: {
        baseURL: "http://127.0.0.1:5173",
        headless: true,
    },
    webServer: {
        command: "./node_modules/.bin/vp dev apps/app-web --host 127.0.0.1 --port 5173",
        url: "http://127.0.0.1:5173",
        reuseExistingServer: true,
        timeout: 30_000,
    },
});
