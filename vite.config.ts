import path from "node:path";
import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";

const contractsEntry = path.resolve(import.meta.dirname, "packages/contracts/src/index.ts");

export default defineConfig({
    resolve: {
        alias: {
            "@app-builder/contracts": contractsEntry,
        },
    },
    fmt: {
        ignorePatterns: [
            "dist/**",
            "node_modules/**",
            "coverage/**",
            "tmp/**",
            "spec/**",
            "docs/**",
            "README.md",
            "AGENTS.md",
            "pnpm-lock.yaml",
            "apps/backend/drizzle/**",
            "*.yaml",
            "*.yml",
            "**/*.yaml",
            "**/*.yml",
        ],
        tabWidth: 4,
        useTabs: false,
        singleQuote: false,
        semi: true,
        printWidth: 100,
    },
    lint: {
        ignorePatterns: [
            "dist/**",
            "node_modules/**",
            "coverage/**",
            "tmp/**",
            "spec/**",
            "docs/**",
            "apps/backend/drizzle/**",
        ],
        rules: {
            "max-lines": ["error", { max: 500, skipBlankLines: false, skipComments: false }],
            "max-lines-per-function": [
                "error",
                { max: 50, skipBlankLines: true, skipComments: true },
            ],
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["**/apps/backend/**"],
                            message: "Frontend and packages must not import backend internals.",
                        },
                    ],
                },
            ],
        },
        overrides: [
            {
                files: [
                    "**/*.test.ts",
                    "**/*.test.tsx",
                    "**/*.infra.test.ts",
                    "**/*.browser.test.tsx",
                ],
                rules: {
                    "max-lines-per-function": "off",
                },
            },
            {
                files: ["apps/backend/src/domains/**/*.ts"],
                rules: {
                    "no-restricted-imports": [
                        "error",
                        {
                            paths: [
                                { name: "fastify", message: "Domains must not depend on Fastify." },
                                { name: "bullmq", message: "Domains must not depend on BullMQ." },
                                { name: "ioredis", message: "Domains must not depend on ioredis." },
                            ],
                        },
                    ],
                },
            },
        ],
    },
    test: {
        projects: [
            {
                resolve: {
                    alias: {
                        "@app-builder/contracts": contractsEntry,
                    },
                },
                test: {
                    name: "unit",
                    environment: "node",
                    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.{ts,tsx}"],
                    exclude: [
                        "**/*.infra.test.*",
                        "**/*.browser.test.*",
                        "**/node_modules/**",
                        "**/dist/**",
                    ],
                },
            },
            {
                resolve: {
                    alias: {
                        "@app-builder/contracts": contractsEntry,
                    },
                },
                test: {
                    name: "infra",
                    environment: "node",
                    include: ["packages/*/src/**/*.infra.test.ts", "apps/*/src/**/*.infra.test.ts"],
                    exclude: ["**/node_modules/**", "**/dist/**"],
                },
            },
            {
                root: "apps/app-web",
                plugins: [react()],
                resolve: {
                    alias: {
                        "@app-builder/contracts": contractsEntry,
                    },
                },
                test: {
                    name: "browser",
                    include: ["src/**/*.browser.test.{ts,tsx}"],
                    exclude: ["**/node_modules/**", "**/dist/**"],
                    browser: {
                        enabled: true,
                        headless: true,
                        provider: playwright(),
                        instances: [{ browser: "chromium" }],
                    },
                },
            },
        ],
    },
});
