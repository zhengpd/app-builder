import { describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "./env.js";

const validProdSecrets = {
    NODE_ENV: "production",
    AB_DATA_ROOT: "/var/lib/app-builder",
    AB_SESSION_SECRET: "prod-session-secret-000000000000000000000001",
    AB_RECOVERY_KDF_SECRET: "prod-recovery-kdf-secret-0000000000000000002",
    AB_SHARE_CREDENTIAL_KEY_V1: "prod-share-credential-key-v1-000000000000003",
    AB_PREVIEW_COOKIE_SECRET: "prod-preview-cookie-secret-00000000000000004",
};

describe("backend env loader", () => {
    it("loads valid defaults for development", () => {
        const env = loadBackendEnv({});
        expect(env.AB_API_PORT).toBe(4000);
        expect(env.AB_PREVIEW_PROXY_PORT).toBe(4100);
        expect(env.AB_WORKER_HEALTH_PORT).toBe(4200);
        expect(env.AB_MAX_REPAIR_ROUNDS).toBe(3);
        expect(env.AB_DISK_MIN_FREE_MB).toBe(2048);
        expect(env.AB_PLAN_MAX_MODEL_TURNS).toBe(8);
        expect(env.AB_BUILD_MAX_MODEL_TURNS).toBe(30);
        expect(env.AB_REPAIR_MAX_MODEL_TURNS).toBe(8);
        expect(env.AB_RUN_MAX_MODEL_REQUESTS_BUILD).toBe(60);
        expect(env.AB_RUN_MAX_MODEL_REQUESTS_PLAN).toBe(15);
    });

    it("coerces custom model turn budgets from environment strings", () => {
        const env = loadBackendEnv({
            AB_PLAN_MAX_MODEL_TURNS: "12",
            AB_BUILD_MAX_MODEL_TURNS: "40",
            AB_REPAIR_MAX_MODEL_TURNS: "10",
            AB_RUN_MAX_MODEL_REQUESTS_BUILD: "90",
            AB_RUN_MAX_MODEL_REQUESTS_PLAN: "25",
        });
        expect(env.AB_PLAN_MAX_MODEL_TURNS).toBe(12);
        expect(env.AB_BUILD_MAX_MODEL_TURNS).toBe(40);
        expect(env.AB_REPAIR_MAX_MODEL_TURNS).toBe(10);
        expect(env.AB_RUN_MAX_MODEL_REQUESTS_BUILD).toBe(90);
        expect(env.AB_RUN_MAX_MODEL_REQUESTS_PLAN).toBe(25);
        expect(() => loadBackendEnv({ AB_RUN_MAX_MODEL_REQUESTS_BUILD: "0" })).toThrow();
        expect(() => loadBackendEnv({ AB_RUN_MAX_MODEL_REQUESTS_PLAN: "0" })).toThrow();
    });

    it("rejects reused secrets across security boundaries", () => {
        const shared = "same-secret-value-repeated-at-least-32-chars";
        expect(() =>
            loadBackendEnv({
                AB_SESSION_SECRET: shared,
                AB_RECOVERY_KDF_SECRET: shared,
            }),
        ).toThrow("distinct");
    });

    it("rejects missing or dev-prefixed secrets and /tmp data root in production", () => {
        expect(() => loadBackendEnv({ NODE_ENV: "production" })).toThrow("AB_SESSION_SECRET");
        expect(() =>
            loadBackendEnv({
                ...validProdSecrets,
                AB_SESSION_SECRET: "dev-only-session-secret-0000000000000000001",
            }),
        ).toThrow("AB_SESSION_SECRET");
        expect(() =>
            loadBackendEnv({
                ...validProdSecrets,
                AB_DATA_ROOT: "/tmp/app-builder",
            }),
        ).toThrow("/tmp");
        expect(loadBackendEnv(validProdSecrets).NODE_ENV).toBe("production");
    });

    it("validates active duration and warns through a config error for missing model prices", () => {
        expect(loadBackendEnv({}).AB_DEFAULT_RUN_MAX_DURATION_SECONDS).toBe(3600);
        expect(() => loadBackendEnv({ AB_DEFAULT_RUN_MAX_DURATION_SECONDS: "0" })).toThrow();
        expect(() =>
            loadBackendEnv({
                AB_MODEL_ENDPOINTS_JSON: JSON.stringify([
                    { contextWindowTokens: 64000, maxOutputTokens: 4096 },
                ]),
            }),
        ).toThrow("USD rates");
    });

    it("rejects malformed model JSON configuration", () => {
        expect(() => loadBackendEnv({ AB_MODEL_ENDPOINTS_JSON: "{bad json" })).toThrow();
    });

    it("validates preview cold-start build concurrency limit", () => {
        expect(loadBackendEnv({}).AB_PREVIEW_MAX_CONCURRENT_BUILDS).toBe(1);
        expect(
            loadBackendEnv({ AB_PREVIEW_MAX_CONCURRENT_BUILDS: "2" })
                .AB_PREVIEW_MAX_CONCURRENT_BUILDS,
        ).toBe(2);
        for (const bad of ["0", "-1", "1.5", "abc"]) {
            expect(() => loadBackendEnv({ AB_PREVIEW_MAX_CONCURRENT_BUILDS: bad })).toThrow();
        }
    });

    it("loads and validates image generation configuration defaults and overrides", () => {
        const defaults = loadBackendEnv({});
        expect(defaults.AB_IMAGE_PROVIDER).toBe("none");
        expect(defaults.AB_IMAGE_BASE_URL).toBe("https://ark.cn-beijing.volces.com/api/v3");
        expect(defaults.AB_IMAGE_PRICE_USD).toBe(0.04);
        expect(defaults.AB_IMAGE_TIMEOUT_MS).toBe(60_000);

        const custom = loadBackendEnv({
            AB_IMAGE_PROVIDER: "volcengine_seedream",
            VOLCENGINE_ARK_API_KEY: "ark-key",
            AB_IMAGE_MODEL: "doubao-seedream-5-0-pro-260628",
            AB_IMAGE_PRICE_USD: "0.08",
            AB_IMAGE_TIMEOUT_MS: "45000",
        });
        expect(custom.AB_IMAGE_PROVIDER).toBe("volcengine_seedream");
        expect(custom.AB_IMAGE_MODEL).toBe("doubao-seedream-5-0-pro-260628");
        expect(custom.AB_IMAGE_PRICE_USD).toBe(0.08);
        expect(custom.AB_IMAGE_TIMEOUT_MS).toBe(45_000);
        expect(() => loadBackendEnv({ AB_IMAGE_PROVIDER: "invalid_provider" })).toThrow();
        expect(() => loadBackendEnv({ AB_IMAGE_PRICE_USD: "-0.01" })).toThrow();
    });
});
