import { mkdir } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    applicationEnvironments,
    assets,
    demoSessions,
    projectPreviews,
    projectRepositories,
    projectShares,
    projectVersionAssets,
    projectVersions,
    projects,
    sandboxes,
} from "../infrastructure/db/schema/index.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import { BuildSemaphore } from "./build-semaphore.js";
import { resolvePreviewTemplateConfig } from "../infrastructure/sandbox/preview-template.js";
import { readProjectTree } from "../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import {
    resolveSandboxQuota,
    type SandboxFileEntry,
    type SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";

const CACHE_TTL_MS = 5_000;
const PREVIEW_INTERNAL_PORT = 3000;
const DEFAULT_HEALTH_POLL_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 300;
const BUILD_TIMEOUT_MS = 120_000;

export interface ResolvedPreviewRecord {
    readonly previewRowId: bigint;
    readonly previewId: string;
    readonly projectId: bigint;
    readonly projectPublicId?: string;
    readonly environmentId: bigint;
    readonly envPublicId: string;
    readonly subdomainLabel: string;
    readonly kind: string;
    readonly status: string;
    readonly previewRuntimeGeneration: number;
    readonly envRuntimeGeneration: number;
    readonly previewVersionId: string | null;
    readonly envActiveVersionId: string | null;
    readonly repositoryKey: string;
    readonly commitOid: string | null;
    readonly gitRef: string | null;
    readonly activeSandboxId: bigint | null;
    readonly activeSandboxExternalId: string | null;
    readonly activeDataGenerationId: bigint | null;
    readonly accessExpiresAt: Date | null;
    readonly shareRevokedAt?: Date | null;
    readonly shareExpiresAt?: Date | null;
    readonly demoSessionStatus?: string | null;
}

export interface PreviewRuntimeManagerOptions {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly sandboxProvider: SandboxProvider;
    readonly logger: Logger;
    readonly fetchImpl?: typeof fetch;
    readonly healthPollTimeoutMs?: number;
    readonly healthPollIntervalMs?: number;
    readonly maxConcurrentBuilds?: number;
}

export function isPreviewUnavailable(record: ResolvedPreviewRecord): boolean {
    if (record.status === "revoked" || record.status === "expired") {
        return true;
    }
    const now = Date.now();
    if (record.accessExpiresAt && record.accessExpiresAt.getTime() < now) {
        return true;
    }
    if (record.kind === "share_demo") {
        if (record.shareRevokedAt) return true;
        if (record.shareExpiresAt && record.shareExpiresAt.getTime() <= now) return true;
        if (record.demoSessionStatus && record.demoSessionStatus !== "active") return true;
    }
    return false;
}

export interface PreviewRuntimeResolver {
    resolvePreviewBySubdomain(subdomainLabel: string): Promise<ResolvedPreviewRecord | null>;
    ensureRunningEndpoint(record: ResolvedPreviewRecord): Promise<string>;
    invalidateSubdomain?(subdomainLabel: string): void;
    invalidateProject?(projectPublicId: string): void;
}

interface CacheEntry {
    readonly expiresAt: number;
    readonly value: ResolvedPreviewRecord | null;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolvePreviewWorkspaceFiles(files: Readonly<Record<string, string>>): {
    entries: SandboxFileEntry[];
    unrecognized: string[];
} {
    const unrecognized: string[] = [];
    const entries: SandboxFileEntry[] = [];
    for (const [relPath, content] of Object.entries(files)) {
        const resolved = resolvePreviewTemplateConfig(relPath, content);
        if (resolved.status === "unrecognized_legacy") unrecognized.push(relPath);
        entries.push({ path: `/workspace/${relPath}`, content: resolved.content });
    }
    return { entries, unrecognized };
}

async function resolveActiveVersionPublicId(
    db: AppDatabase,
    previewVersionRowId: bigint | null,
    previewVersionPublicId: string | null,
    envActiveVersionRowId: bigint | null,
): Promise<string | null> {
    if (!envActiveVersionRowId) {
        return null;
    }
    if (previewVersionRowId === envActiveVersionRowId) {
        return previewVersionPublicId;
    }
    const [row] = await db
        .select({ publicId: projectVersions.publicId })
        .from(projectVersions)
        .where(eq(projectVersions.id, envActiveVersionRowId))
        .limit(1);
    return row?.publicId ?? null;
}

export class PreviewRuntimeManager implements PreviewRuntimeResolver {
    private readonly env: BackendEnv;
    private readonly db: AppDatabase;
    private readonly sandboxProvider: SandboxProvider;
    private readonly logger: Logger;
    private readonly fetchImpl: typeof fetch;
    private readonly healthPollTimeoutMs: number;
    private readonly healthPollIntervalMs: number;
    private readonly cache = new Map<string, CacheEntry>();
    private readonly inFlightWakeups = new Map<string, Promise<string>>();
    private readonly buildSemaphore: BuildSemaphore;

    constructor(options: PreviewRuntimeManagerOptions) {
        this.env = options.env;
        this.db = options.db;
        this.sandboxProvider = options.sandboxProvider;
        this.logger = options.logger;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.healthPollTimeoutMs = options.healthPollTimeoutMs ?? DEFAULT_HEALTH_POLL_TIMEOUT_MS;
        this.healthPollIntervalMs = options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
        this.buildSemaphore = new BuildSemaphore(
            options.maxConcurrentBuilds ?? options.env.AB_PREVIEW_MAX_CONCURRENT_BUILDS,
        );
    }

    invalidateSubdomain(subdomainLabel: string): void {
        this.cache.delete(subdomainLabel.toLowerCase());
    }

    invalidateProject(projectPublicId: string): void {
        for (const [key, entry] of this.cache.entries()) {
            if (entry.value === null || entry.value.projectPublicId === projectPublicId) {
                this.cache.delete(key);
            }
        }
    }

    async resolvePreviewBySubdomain(subdomainLabel: string): Promise<ResolvedPreviewRecord | null> {
        const key = subdomainLabel.toLowerCase();
        const cached = this.cache.get(key);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.value;
        }
        const record = await this.queryPreviewBySubdomain(key);
        this.cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value: record });
        return record;
    }

    async ensureRunningEndpoint(record: ResolvedPreviewRecord): Promise<string> {
        const existing = this.inFlightWakeups.get(record.previewId);
        if (existing) {
            return existing;
        }
        const promise = this.wakeupOrReuse(record).finally(() => {
            this.inFlightWakeups.delete(record.previewId);
        });
        this.inFlightWakeups.set(record.previewId, promise);
        return promise;
    }

    private async queryPreviewBySubdomain(
        subdomainLabel: string,
    ): Promise<ResolvedPreviewRecord | null> {
        const [row] = await this.db
            .select({
                preview: projectPreviews,
                project: projects,
                envRow: applicationEnvironments,
                version: projectVersions,
                repo: projectRepositories,
                sandbox: sandboxes,
                demoSession: demoSessions,
                share: projectShares,
            })
            .from(projectPreviews)
            .innerJoin(projects, eq(projectPreviews.projectId, projects.id))
            .innerJoin(
                applicationEnvironments,
                eq(projectPreviews.environmentId, applicationEnvironments.id),
            )
            .innerJoin(
                projectRepositories,
                eq(projectPreviews.projectId, projectRepositories.projectId),
            )
            .leftJoin(projectVersions, eq(projectPreviews.versionId, projectVersions.id))
            .leftJoin(sandboxes, eq(applicationEnvironments.activeSandboxId, sandboxes.id))
            .leftJoin(demoSessions, eq(demoSessions.environmentId, projectPreviews.environmentId))
            .leftJoin(projectShares, eq(demoSessions.shareId, projectShares.id))
            .where(eq(projectPreviews.subdomainLabel, subdomainLabel))
            .limit(1);
        if (!row) {
            return null;
        }
        return this.mapResolvedPreviewRow(row);
    }

    private async mapResolvedPreviewRow(row: {
        preview: typeof projectPreviews.$inferSelect;
        project: typeof projects.$inferSelect;
        envRow: typeof applicationEnvironments.$inferSelect;
        version: typeof projectVersions.$inferSelect | null;
        repo: typeof projectRepositories.$inferSelect;
        sandbox: typeof sandboxes.$inferSelect | null;
        demoSession: typeof demoSessions.$inferSelect | null;
        share: typeof projectShares.$inferSelect | null;
    }): Promise<ResolvedPreviewRecord> {
        const envActiveVersionId = await resolveActiveVersionPublicId(
            this.db,
            row.preview.versionId,
            row.version?.publicId ?? null,
            row.envRow.activeVersionId,
        );
        return {
            previewRowId: row.preview.id,
            previewId: row.preview.publicId,
            projectId: row.preview.projectId,
            projectPublicId: row.project.publicId,
            environmentId: row.envRow.id,
            envPublicId: row.envRow.publicId,
            subdomainLabel: row.preview.subdomainLabel,
            kind: row.preview.kind,
            status: row.preview.status,
            previewRuntimeGeneration: Number(row.preview.runtimeGeneration),
            envRuntimeGeneration: Number(row.envRow.runtimeGeneration),
            previewVersionId: row.version?.publicId ?? null,
            envActiveVersionId,
            repositoryKey: row.repo.repositoryKey,
            commitOid: row.version?.commitOid ?? null,
            gitRef: row.version?.gitRef ?? null,
            activeSandboxId: row.envRow.activeSandboxId,
            activeSandboxExternalId: row.sandbox?.externalInstanceId ?? null,
            activeDataGenerationId: row.envRow.activeDataGenerationId,
            accessExpiresAt: row.preview.accessExpiresAt,
            shareRevokedAt: row.share?.revokedAt ?? null,
            shareExpiresAt: row.share?.expiresAt ?? null,
            demoSessionStatus: row.demoSession?.status ?? null,
        };
    }

    private async wakeupOrReuse(record: ResolvedPreviewRecord): Promise<string> {
        const reused = await this.tryReuseActiveSandbox(record);
        if (reused) return this.markReusedReady(record, reused);
        await this.markStartingIfCold(record);
        return this.provisionWithBuildPermit(record);
    }

    private async markStartingIfCold(record: ResolvedPreviewRecord): Promise<void> {
        if (record.status !== "sleeping" && record.status !== "failed") return;
        await this.db
            .update(projectPreviews)
            .set({ status: "starting", updatedAt: new Date() })
            .where(
                and(
                    eq(projectPreviews.id, record.previewRowId),
                    inArray(projectPreviews.status, ["sleeping", "failed"]),
                ),
            );
        this.cache.delete(record.subdomainLabel.toLowerCase());
    }

    private async markReusedReady(
        record: ResolvedPreviewRecord,
        endpoint: string,
    ): Promise<string> {
        if (record.status !== "ready") {
            const now = new Date();
            await this.db
                .update(projectPreviews)
                .set({
                    sandboxId: record.activeSandboxId,
                    status: "ready",
                    lastAccessedAt: now,
                    updatedAt: now,
                })
                .where(eq(projectPreviews.id, record.previewRowId));
            this.cache.delete(record.subdomainLabel.toLowerCase());
        }
        return endpoint;
    }

    private async provisionWithBuildPermit(record: ResolvedPreviewRecord): Promise<string> {
        const release = await this.buildSemaphore.acquire();
        try {
            const fresh = await this.queryPreviewBySubdomain(record.subdomainLabel);
            if (!fresh) throw new Error("Preview is no longer available.");
            if (isPreviewUnavailable(fresh)) {
                if (fresh.status === "starting") {
                    const status = fresh.shareRevokedAt ? "revoked" : "expired";
                    await this.db
                        .update(projectPreviews)
                        .set({ status, updatedAt: new Date() })
                        .where(eq(projectPreviews.id, fresh.previewRowId));
                }
                throw new Error("Preview is no longer available.");
            }
            const reused = await this.tryReuseActiveSandbox(fresh);
            if (reused) return await this.markReusedReady(fresh, reused);
            return await this.provisionAndStartSandbox(fresh);
        } finally {
            release();
        }
    }

    private async tryReuseActiveSandbox(record: ResolvedPreviewRecord): Promise<string | null> {
        if (!record.activeSandboxExternalId || !this.sandboxProvider.getEndpointUrl) return null;
        const health = await this.sandboxProvider.healthCheck(record.activeSandboxExternalId);
        if (!health.ok) return null;
        return this.sandboxProvider.getEndpointUrl(
            record.activeSandboxExternalId,
            PREVIEW_INTERNAL_PORT,
        );
    }

    private resolveHostDataDir(record: ResolvedPreviewRecord): string {
        if (record.kind === "share_demo") {
            return path.resolve(
                this.env.AB_DATA_ROOT,
                "app-envs",
                record.envPublicId,
                "demo",
                record.previewId,
            );
        }
        const genKey = `gen-${(record.activeDataGenerationId ?? BigInt(record.envRuntimeGeneration)).toString()}`;
        return path.resolve(this.env.AB_DATA_ROOT, "app-envs", record.envPublicId, "gens", genKey);
    }

    private async provisionAndStartSandbox(record: ResolvedPreviewRecord): Promise<string> {
        if (!this.sandboxProvider.getEndpointUrl) {
            throw new Error("SandboxProvider does not support getEndpointUrl");
        }
        const repoDir = resolveRepoDir(this.env.AB_DATA_ROOT, record.repositoryKey);
        const ref = record.commitOid ?? record.gitRef ?? "refs/heads/main";
        const exported = await readProjectTree(repoDir, ref);
        const hostDataDir = this.resolveHostDataDir(record);
        await mkdir(hostDataDir, { recursive: true });
        const appMode = record.kind === "share_demo" ? "preview_share_demo" : "preview_owner";

        const instance = await this.sandboxProvider.provision({
            name: `ab-preview-${record.subdomainLabel}-${nanoid(6).toLowerCase()}`,
            kind: "preview",
            image: this.env.AB_SANDBOX_IMAGE,
            networkMode: "bridge",
            mounts: [{ hostPath: hostDataDir, containerPath: "/data", readOnly: false }],
            workingDir: "/workspace",
            labels: {
                "appbuilder.preview_id": record.previewId,
                "appbuilder.env_id": record.envPublicId,
            },
        });

        try {
            const mediaEntries = await this.loadRuntimeMediaEntries(record);
            await this.prepareAndLaunchRuntime(instance.id, exported.files, appMode, mediaEntries);
            const endpointUrl = await this.sandboxProvider.getEndpointUrl(
                instance.id,
                PREVIEW_INTERNAL_PORT,
            );
            await this.pollHealthEndpoint(endpointUrl);
            if (record.kind === "share_demo") {
                await this.triggerShareDemoEnter(endpointUrl);
            }
            await this.persistRunningSandbox(record, instance.provider, instance.id);
            this.cache.delete(record.subdomainLabel.toLowerCase());
            return endpointUrl;
        } catch (error) {
            await this.captureFailureAndMarkFailed(instance.id, record, error);
            await this.sandboxProvider.terminate(instance.id).catch((termErr: unknown) => {
                this.logger.warn(
                    { err: termErr, sandbox_id: instance.id },
                    "preview_sandbox_cleanup_failed",
                );
            });
            throw error;
        }
    }

    private async captureFailureAndMarkFailed(
        instanceId: string,
        record: ResolvedPreviewRecord,
        error: unknown,
    ): Promise<void> {
        let serverLogs = "";
        try {
            const logRes = await this.sandboxProvider.exec(
                instanceId,
                ["sh", "-c", "tail -c 4096 /tmp/ab-preview-server.log 2>/dev/null || true"],
                { cwd: "/workspace", timeoutMs: 3_000 },
            );
            serverLogs = logRes.stdout.trim();
        } catch {
            // Sandbox may already be stopped; proceed with logging.
        }
        this.logger.error(
            {
                err: error,
                preview_id: record.previewId,
                project_id: record.projectPublicId,
                sandbox_id: instanceId,
                ...(serverLogs ? { server_logs: serverLogs } : {}),
            },
            "preview_runtime_start_failed",
        );
        this.cache.delete(record.subdomainLabel.toLowerCase());
        await this.db
            .update(projectPreviews)
            .set({ status: "failed", updatedAt: new Date() })
            .where(eq(projectPreviews.id, record.previewRowId))
            .catch((dbErr: unknown) => {
                this.logger.warn(
                    { err: dbErr, preview_id: record.previewId },
                    "preview_mark_failed_error",
                );
            });
    }

    private async loadRuntimeMediaEntries(
        record: ResolvedPreviewRecord,
    ): Promise<SandboxFileEntry[]> {
        const versionPublicId = record.previewVersionId ?? record.envActiveVersionId;
        if (!versionPublicId || typeof this.db.select !== "function") return [];
        const [ver] = await this.db
            .select({ id: projectVersions.id })
            .from(projectVersions)
            .where(
                and(
                    eq(projectVersions.projectId, record.projectId),
                    eq(projectVersions.publicId, versionPublicId),
                ),
            )
            .limit(1);
        if (!ver) return [];
        const rows = await this.db
            .select({ appPath: projectVersionAssets.appPath, storageKey: assets.storageKey })
            .from(projectVersionAssets)
            .innerJoin(assets, eq(assets.id, projectVersionAssets.assetId))
            .where(
                and(
                    eq(projectVersionAssets.projectId, record.projectId),
                    eq(projectVersionAssets.versionId, ver.id),
                    eq(projectVersionAssets.isRequiredForRuntime, true),
                ),
            );
        if (rows.length === 0) return [];
        const store = createLocalObjectStore(this.env.AB_DATA_ROOT);
        const mediaEntries: SandboxFileEntry[] = [];
        for (const row of rows) {
            if (!row.appPath) continue;
            const rel = path.posix.normalize(row.appPath.replaceAll("\\", "/")).replace(/^\/+/, "");
            if (!rel || rel === "." || rel.startsWith("../") || rel.includes("/../")) continue;
            const bytes = await store.get(row.storageKey).catch(() => null);
            if (bytes) {
                mediaEntries.push({ path: `/workspace/${rel}`, content: bytes });
            }
        }
        return mediaEntries;
    }

    private async prepareAndLaunchRuntime(
        instanceId: string,
        files: Readonly<Record<string, string>>,
        appMode: "preview_owner" | "preview_share_demo",
        mediaEntries: readonly SandboxFileEntry[] = [],
    ): Promise<void> {
        const { entries, unrecognized } = resolvePreviewWorkspaceFiles(files);
        if (unrecognized.length > 0) {
            this.logger.warn(
                { instanceId, paths: unrecognized },
                "Unrecognized legacy Visual Edit config left unchanged",
            );
        }
        if (this.sandboxProvider.writeFiles) {
            await this.sandboxProvider.writeFiles(instanceId, [...entries, ...mediaEntries]);
        }
        const linkRes = await this.sandboxProvider.exec(
            instanceId,
            ["sh", "-c", "ln -sfn /opt/ab-template/node_modules /workspace/node_modules"],
            { cwd: "/workspace" },
        );
        if (linkRes.exitCode !== 0) {
            throw new Error(`Failed to link template node_modules: ${linkRes.stderr}`);
        }
        const buildRes = await this.sandboxProvider.exec(instanceId, ["npm", "run", "build"], {
            cwd: "/workspace",
            env: { AB_PREVIEW_INSTRUMENT: "1", NODE_OPTIONS: "--max-old-space-size=512" },
            timeoutMs: BUILD_TIMEOUT_MS,
        });
        if (buildRes.exitCode !== 0) {
            const diagnostic =
                unrecognized.length > 0
                    ? ` Unrecognized legacy preview config left unchanged: ${unrecognized.join(", ")}.`
                    : "";
            throw new Error(
                `Preview build failed:${diagnostic} ${buildRes.stderr || buildRes.stdout}`,
            );
        }
        await this.launchPreviewServer(instanceId, appMode);
    }

    private async launchPreviewServer(
        instanceId: string,
        appMode: "preview_owner" | "preview_share_demo",
    ): Promise<void> {
        await this.sandboxProvider.exec(
            instanceId,
            ["sh", "-c", "node dist/server/runtime/server.js >/tmp/ab-preview-server.log 2>&1"],
            {
                cwd: "/workspace",
                background: true,
                env: {
                    PORT: String(PREVIEW_INTERNAL_PORT),
                    HOST: "0.0.0.0",
                    APP_DATA_DIR: "/data",
                    APP_MODE: appMode,
                },
            },
        );
    }

    private async triggerShareDemoEnter(endpointUrl: string): Promise<void> {
        const demoEnterUrl = `${endpointUrl.replace(/\/+$/, "")}/__ab/internal/demo-enter`;
        try {
            const res = await this.fetchImpl(demoEnterUrl, { method: "POST" });
            if (res.status !== 200 && res.status !== 204 && res.status !== 404) {
                this.logger.warn(
                    { status: res.status, url: demoEnterUrl },
                    "preview_share_demo_enter_unexpected_status",
                );
            }
        } catch (error) {
            this.logger.warn({ err: error, url: demoEnterUrl }, "preview_share_demo_enter_failed");
        }
    }

    private async pollHealthEndpoint(endpointUrl: string): Promise<void> {
        const healthUrl = `${endpointUrl.replace(/\/+$/, "")}/__ab/health`;
        const deadline = Date.now() + this.healthPollTimeoutMs;
        while (Date.now() < deadline) {
            try {
                const res = await this.fetchImpl(healthUrl, { method: "GET" });
                if (res.status === 200) {
                    return;
                }
            } catch {
                // Runtime still booting; retry until deadline.
            }
            await sleep(this.healthPollIntervalMs);
        }
        throw new Error(`Preview runtime health check timed out: ${healthUrl}`);
    }

    private async persistRunningSandbox(
        record: ResolvedPreviewRecord,
        provider: string,
        externalInstanceId: string,
    ): Promise<void> {
        const now = new Date();
        if (record.activeSandboxId) {
            await this.db
                .update(sandboxes)
                .set({ status: "stopped", updatedAt: now })
                .where(eq(sandboxes.id, record.activeSandboxId));
        }
        const [sandboxRow] = await this.db
            .insert(sandboxes)
            .values({
                publicId: nanoid(21),
                projectId: record.projectId,
                environmentId: record.environmentId,
                purpose: "preview",
                provider,
                externalInstanceId,
                imageDigest: this.env.AB_SANDBOX_IMAGE,
                resourceLimits: resolveSandboxQuota("preview"),
                status: "running",
                mountedDataGenerationId:
                    record.kind === "share_demo" ? null : record.activeDataGenerationId,
                mountMode: "read_write",
                runtimeGeneration: BigInt(record.envRuntimeGeneration),
            })
            .returning({ id: sandboxes.id });

        await this.db
            .update(applicationEnvironments)
            .set({
                activeSandboxId: sandboxRow!.id,
                status: "ready",
                lastActivityAt: now,
                updatedAt: now,
            })
            .where(eq(applicationEnvironments.id, record.environmentId));

        await this.db
            .update(projectPreviews)
            .set({
                sandboxId: sandboxRow!.id,
                status: "ready",
                lastAccessedAt: now,
                updatedAt: now,
            })
            .where(eq(projectPreviews.id, record.previewRowId));
    }
}
