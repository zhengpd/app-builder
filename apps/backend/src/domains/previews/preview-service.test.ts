import { describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../../config/env.js";
import { buildPreviewOriginUrl } from "./preview-service.js";

const PROD_SECRETS = {
    AB_SESSION_SECRET: "test-session-secret-000000000000000001",
    AB_RECOVERY_KDF_SECRET: "test-recovery-secret-00000000000000002",
    AB_SHARE_CREDENTIAL_KEY_V1: "test-share-key-0000000000000000000003",
    AB_PREVIEW_COOKIE_SECRET: "test-preview-secret-00000000000000004",
};

describe("buildPreviewOriginUrl", () => {
    it("follows http scheme for non-local plain HTTP app origin even in production", () => {
        const env = loadBackendEnv({
            ...PROD_SECRETS,
            NODE_ENV: "production",
            AB_APP_ORIGIN: "http://app.120.79.205.214.sslip.io",
            AB_PREVIEW_BASE_DOMAIN: "120.79.205.214.sslip.io",
        });
        expect(buildPreviewOriginUrl(env, "pyef123")).toBe(
            "http://pyef123.120.79.205.214.sslip.io",
        );
    });

    it("keeps https scheme in production with https app origin and http port in development", () => {
        const prodHttps = loadBackendEnv({
            ...PROD_SECRETS,
            NODE_ENV: "production",
            AB_APP_ORIGIN: "https://app.example.com",
            AB_PREVIEW_BASE_DOMAIN: "preview.example.com",
        });
        expect(buildPreviewOriginUrl(prodHttps, "abc")).toBe("https://abc.preview.example.com");

        const dev = loadBackendEnv({
            NODE_ENV: "development",
            AB_APP_ORIGIN: "http://localhost:5173",
        });
        expect(buildPreviewOriginUrl(dev, "abc")).toContain("http://abc.localhost:");
    });
});
