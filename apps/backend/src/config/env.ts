import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const DEV_SECRET_PREFIX = "dev-only-";

function isValidJson(raw: string): boolean {
    try {
        JSON.parse(raw);
        return true;
    } catch {
        return false;
    }
}

const jsonStringSchema = (fallback: string) =>
    z.string().default(fallback).refine(isValidJson, "Must be valid JSON");

const price = z.number().finite().nonnegative();
const modelBudgetSettings = z.array(
    z
        .object({
            contextWindowTokens: z.number().int().positive().safe(),
            maxOutputTokens: z.number().int().positive().safe(),
            pricingPerMillion: z.object({
                currency: z.literal("USD"),
                inputPerMillionUsd: price,
                cacheReadPerMillionUsd: price,
                cacheWritePerMillionUsd: price.optional(),
                outputPerMillionUsd: price,
            }),
        })
        .refine((endpoint) => endpoint.maxOutputTokens < endpoint.contextWindowTokens),
);

const backendEnvSchema = z.object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    AB_APP_ORIGIN: z.string().url().default("http://localhost:5173"),
    AB_PREVIEW_BASE_DOMAIN: z.string().min(1).default("localhost"),
    AB_DATA_ROOT: z.string().min(1).default("./tmp/app-builder-data"),
    AB_API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    AB_PREVIEW_PROXY_PORT: z.coerce.number().int().min(1).max(65535).default(4100),
    AB_WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4200),
    DATABASE_URL: z
        .string()
        .min(1)
        .default("postgres://app_builder:app_builder@127.0.0.1:5432/app_builder"),
    REDIS_URL: z.string().min(1).default("redis://127.0.0.1:6379"),
    AB_SESSION_SECRET: z.string().min(32).default("dev-only-session-secret-change-me-32bytes-min"),
    AB_RECOVERY_KDF_SECRET: z
        .string()
        .min(32)
        .default("dev-only-recovery-kdf-secret-change-me-32b"),
    AB_SHARE_CREDENTIAL_KEY_V1: z
        .string()
        .min(32)
        .default("dev-only-share-credential-key-v1-32bytes"),
    AB_SHARE_CREDENTIAL_ACTIVE_VERSION: z.string().min(1).default("v1"),
    AB_PREVIEW_COOKIE_SECRET: z
        .string()
        .min(32)
        .default("dev-only-preview-cookie-secret-change-32b"),
    DEEPSEEK_API_KEY: z.string().default(""),
    AB_MODEL_ENDPOINTS_JSON: z
        .string()
        .default("[]")
        .refine((raw) => {
            if (!isValidJson(raw)) return false;
            return modelBudgetSettings.safeParse(JSON.parse(raw)).success;
        }, "Model endpoints require a valid context window, output limit and USD rates per million tokens"),
    AB_MODEL_ROUTING_JSON: jsonStringSchema("{}"),
    AB_IMAGE_PROVIDER: z.enum(["none", "volcengine_seedream", "mock"]).default("none"),
    VOLCENGINE_ARK_API_KEY: z.string().default(""),
    AB_IMAGE_BASE_URL: z.string().url().default("https://ark.cn-beijing.volces.com/api/v3"),
    AB_IMAGE_MODEL: z.string().min(1).default("doubao-seedream-4-5-251128"),
    AB_IMAGE_DEFAULT_SIZE: z.string().min(1).default("2K"),
    AB_IMAGE_PRICE_USD: z.coerce.number().finite().nonnegative().default(0.04),
    AB_IMAGE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(60_000),
    AB_VIDEO_PROVIDER: z.enum(["none", "volcengine_seedance", "mock"]).default("none"),
    AB_VIDEO_BASE_URL: z.string().url().default("https://ark.cn-beijing.volces.com/api/v3"),
    AB_VIDEO_MODEL: z.string().min(1).default("doubao-seedance-2-6-261215"),
    AB_VIDEO_PRICE_USD: z.coerce.number().finite().nonnegative().default(0.35),
    AB_VIDEO_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    AB_VIDEO_MAX_WAIT_MS: z.coerce.number().int().min(5_000).max(1_800_000).default(600_000),
    AB_VIDEO_MAX_CONCURRENT_PER_WORKSPACE: z.coerce.number().int().min(1).max(10).default(1),
    AB_VIDEO_MAX_JOBS_PER_PROJECT: z.coerce.number().int().min(1).max(100).default(3),
    AB_VIDEO_SAFETY_MAX_BYTES: z.coerce
        .number()
        .int()
        .min(1_048_576)
        .max(1_073_741_824)
        .default(200 * 1024 * 1024),
    AB_VIDEO_SOFT_WARN_BYTES: z.coerce
        .number()
        .int()
        .min(1_048_576)
        .max(524_288_000)
        .default(25 * 1024 * 1024),
    AB_SANDBOX_PROVIDER: z.enum(["opensandbox", "local-docker"]).default("local-docker"),
    AB_OPENSANDBOX_URL: z.string().url().default("http://127.0.0.1:8080"),
    AB_OPENSANDBOX_TOKEN: z.string().default(""),
    AB_SANDBOX_IMAGE: z.string().min(1).default("app-builder/sandbox-base:v1"),
    AB_RATE_LIMIT_SUBMIT_PER_MIN: z.coerce.number().int().min(1).default(10),
    AB_RATE_LIMIT_IP_PER_HOUR: z.coerce.number().int().min(1).default(60),
    AB_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).default(4),
    AB_PREVIEW_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).max(32).default(1),
    AB_DEFAULT_RUN_MAX_COST_USD: z.coerce.number().finite().positive().default(2.0),
    AB_DEFAULT_RUN_MAX_DURATION_SECONDS: z.coerce.number().int().min(1).max(86_400).default(3600),
    AB_MAX_REPAIR_ROUNDS: z.coerce.number().int().min(1).max(10).default(3),
    AB_BACKGROUND_LLM_PROJECT_MAX_CALLS_24H: z.coerce.number().int().min(0).max(500).default(20),
    AB_BACKGROUND_LLM_WORKSPACE_MAX_COST_24H_USD: z.coerce
        .number()
        .finite()
        .nonnegative()
        .default(0.5),
    AB_BACKGROUND_LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(128).max(4096).default(1200),
    AB_PLAN_MAX_MODEL_TURNS: z.coerce.number().int().min(1).max(100).default(8),
    AB_BUILD_MAX_MODEL_TURNS: z.coerce.number().int().min(1).max(100).default(30),
    AB_REPAIR_MAX_MODEL_TURNS: z.coerce.number().int().min(1).max(100).default(8),
    AB_RUN_MAX_MODEL_REQUESTS_BUILD: z.coerce.number().int().min(1).max(2000).default(60),
    AB_RUN_MAX_MODEL_REQUESTS_PLAN: z.coerce.number().int().min(1).max(1000).default(15),
    AB_SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(90),
    AB_APPROVAL_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    AB_DISK_MIN_FREE_MB: z.coerce.number().int().min(128).default(2048),
    AB_APP_UPLOAD_MAX_FILE_MB: z.coerce.number().int().min(1).default(10),
    AB_APP_UPLOAD_MAX_ENV_MB: z.coerce.number().int().min(10).default(200),
});

export type BackendEnv = z.infer<typeof backendEnvSchema>;

const SECRET_KEYS = [
    "AB_SESSION_SECRET",
    "AB_RECOVERY_KDF_SECRET",
    "AB_SHARE_CREDENTIAL_KEY_V1",
    "AB_PREVIEW_COOKIE_SECRET",
] as const;

function assertProductionSecurity(parsed: BackendEnv, source: NodeJS.ProcessEnv): void {
    if (parsed.NODE_ENV !== "production") {
        return;
    }
    for (const key of SECRET_KEYS) {
        const raw = source[key];
        if (!raw || raw.startsWith(DEV_SECRET_PREFIX)) {
            throw new Error(`Production requires an explicit non-dev secret for ${key}.`);
        }
    }
    if (parsed.AB_DATA_ROOT === "/tmp" || parsed.AB_DATA_ROOT.startsWith("/tmp/")) {
        throw new Error("Production AB_DATA_ROOT must not reside under /tmp.");
    }
}

function readDevDotEnvOverrides(): Record<string, string> {
    const candidates = [
        path.resolve(process.cwd(), ".env"),
        path.resolve(process.cwd(), "../../.env"),
    ];
    const envFile = candidates.find((p) => existsSync(p));
    if (!envFile) return {};
    const overrides: Record<string, string> = {};
    for (const rawLine of readFileSync(envFile, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eqIdx = line.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        const val = line
            .slice(eqIdx + 1)
            .trim()
            .replace(/^["']|["']$/g, "");
        if (key) overrides[key] = val;
    }
    return overrides;
}

export function loadBackendEnv(source: NodeJS.ProcessEnv = process.env): BackendEnv {
    const effective =
        source === process.env && (source.NODE_ENV ?? "development") === "development"
            ? { ...source, ...readDevDotEnvOverrides() }
            : source;
    const parsed = backendEnvSchema.parse(effective);
    assertProductionSecurity(parsed, effective);
    const uniqueSecrets = new Set(SECRET_KEYS.map((key) => parsed[key]));
    if (uniqueSecrets.size < SECRET_KEYS.length) {
        throw new Error(
            "Security keys must be distinct across session, recovery, share, and preview.",
        );
    }
    return parsed;
}
