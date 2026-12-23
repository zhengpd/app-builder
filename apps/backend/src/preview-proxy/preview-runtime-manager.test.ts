import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    resolveSandboxQuota,
    type SandboxExecOptions,
    type SandboxInstance,
    type SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";
import { createLogger } from "../infrastructure/logger.js";
import { PreviewRuntimeManager, type ResolvedPreviewRecord } from "./preview-runtime-manager.js";

interface Deferred {
    promise: Promise<void>;
    resolve: () => void;
}

function deferred(): Deferred {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
        resolve = r;
    });
    return { promise, resolve };
}

function tick(ms = 20): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for test condition.");
        await tick(10);
    }
}

function makeBareRepo(dataRoot: string): string {
    const work = path.join(dataRoot, "work");
    const repoDir = path.join(dataRoot, "repos", "repo-test");
    mkdirSync(work, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: work });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: work });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: work });
    writeFileSync(
        path.join(work, "package.json"),
        '{"name":"fixture","scripts":{"build":"vite build"}}',
    );
    writeFileSync(path.join(work, "src-placeholder.txt"), "fixture");
    execFileSync("git", ["add", "."], { cwd: work });
    execFileSync("git", ["commit", "-m", "fixture"], { cwd: work });
    execFileSync("git", ["clone", "--bare", work, repoDir]);
    return execFileSync("git", ["--git-dir", repoDir, "rev-parse", "HEAD"], {
        encoding: "utf8",
    }).trim();
}

function makeRecord(
    label: string,
    commitOid: string,
    overrides?: Partial<ResolvedPreviewRecord>,
): ResolvedPreviewRecord {
    return {
        previewRowId: BigInt(label.charCodeAt(1)),
        previewId: `prv_${label}`,
        projectId: 10n,
        projectPublicId: "prj_test",
        environmentId: 20n,
        envPublicId: "env_test",
        subdomainLabel: label,
        kind: "owner_current",
        status: "sleeping",
        previewRuntimeGeneration: 1,
        envRuntimeGeneration: 1,
        previewVersionId: "ver_1",
        envActiveVersionId: "ver_1",
        repositoryKey: "repo-test",
        commitOid,
        gitRef: "refs/heads/main",
        activeSandboxId: null,
        activeSandboxExternalId: null,
        activeDataGenerationId: 1n,
        accessExpiresAt: new Date(Date.now() + 3_600_000),
        ...overrides,
    };
}

interface HarnessOptions {
    maxConcurrentBuilds?: number;
    buildGate?: Deferred;
    failFirstBuild?: boolean;
}

function createHarness(dataRoot: string, commitOid: string, opts: HarnessOptions = {}) {
    const records = new Map<string, ResolvedPreviewRecord>();
    const envState = new Map<
        bigint,
        { activeSandboxId: bigint | null; activeSandboxExternalId: string | null }
    >();
    const insertedSandboxes: Array<{
        externalInstanceId: string;
        resourceLimits: { memoryMb: number };
    }> = [];
    const updates: Array<Record<string, unknown>> = [];
    const terminated: string[] = [];
    const buildCalls: Array<{ instanceId: string; env: Readonly<Record<string, string>> }> = [];
    const launchEnvs: Array<Readonly<Record<string, string>>> = [];
    let nextSandboxDbId = 1000n;
    let nextInstanceId = 1;
    let peakActiveBuilds = 0;
    let activeBuilds = 0;

    const db = {
        update: () => ({
            set: (vals: Record<string, unknown>) => ({
                where: async () => {
                    updates.push(vals);
                    return [];
                },
            }),
        }),
        insert: () => ({
            values: (vals: {
                externalInstanceId: string;
                resourceLimits: { memoryMb: number };
                environmentId: bigint;
            }) => ({
                returning: async () => {
                    insertedSandboxes.push(vals);
                    const id = nextSandboxDbId++;
                    envState.set(vals.environmentId, {
                        activeSandboxId: id,
                        activeSandboxExternalId: vals.externalInstanceId,
                    });
                    return [{ id }];
                },
            }),
        }),
    } as unknown as AppDatabase;

    const queryHook = async (label: string): Promise<ResolvedPreviewRecord | null> => {
        const base = records.get(label);
        if (!base) return null;
        const liveEnv = envState.get(base.environmentId);
        if (liveEnv?.activeSandboxExternalId) {
            return {
                ...base,
                activeSandboxId: liveEnv.activeSandboxId,
                activeSandboxExternalId: liveEnv.activeSandboxExternalId,
            };
        }
        return { ...base };
    };

    const sandboxProvider: SandboxProvider = {
        provision: async (spec) =>
            ({
                id: `sbx-${nextInstanceId++}`,
                provider: "local-docker",
                name: spec.name,
                kind: "preview",
                status: "running",
                networkMode: "bridge",
                mounts: spec.mounts ?? [],
                labels: spec.labels ?? {},
                createdAt: new Date().toISOString(),
            }) as SandboxInstance,
        exec: async (instanceId, command, options?: SandboxExecOptions) => {
            if (command[0] === "npm" && command[1] === "run" && command[2] === "build") {
                buildCalls.push({ instanceId, env: options?.env ?? {} });
                activeBuilds += 1;
                peakActiveBuilds = Math.max(peakActiveBuilds, activeBuilds);
                try {
                    if (opts.buildGate) await opts.buildGate.promise;
                    const failed = opts.failFirstBuild && buildCalls.length === 1;
                    return {
                        exitCode: failed ? 1 : 0,
                        stdout: "",
                        stderr: failed ? "OOM failure" : "",
                        durationMs: 1,
                    };
                } finally {
                    activeBuilds -= 1;
                }
            }
            if (options?.background) launchEnvs.push(options.env ?? {});
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
        },
        stop: async () => {},
        terminate: async (instanceId) => {
            terminated.push(instanceId);
        },
        healthCheck: async (instanceId) => {
            const ok =
                instanceId.startsWith("sbx-healthy-") ||
                insertedSandboxes.some((s) => s.externalInstanceId === instanceId);
            return { ok, status: ok ? "healthy" : "unknown", latencyMs: 1 };
        },
        writeFiles: async () => {},
        getEndpointUrl: async (instanceId) => `http://upstream.invalid/${instanceId}`,
    };

    const fetchImpl = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const manager = new PreviewRuntimeManager({
        env: loadBackendEnv({
            NODE_ENV: "test",
            AB_PREVIEW_COOKIE_SECRET: "test-secret-key-32-characters-min",
            AB_DATA_ROOT: dataRoot,
        }),
        db,
        sandboxProvider,
        logger: createLogger("preview-proxy", "silent"),
        fetchImpl,
        maxConcurrentBuilds: opts.maxConcurrentBuilds,
    });
    (manager as unknown as { queryPreviewBySubdomain: typeof queryHook }).queryPreviewBySubdomain =
        queryHook;

    return {
        manager,
        records,
        insertedSandboxes,
        updates,
        terminated,
        buildCalls,
        launchEnvs,
        stats: () => ({ peakActiveBuilds, provisioned: nextInstanceId - 1 }),
    };
}

const tempRoots: string[] = [];
const settleCleanups: Array<() => Promise<void>> = [];

function setup(opts: HarnessOptions = {}, holdGate = false) {
    const dataRoot = mkdtempSync(path.join(os.tmpdir(), "ab-preview-rt-"));
    tempRoots.push(dataRoot);
    const commitOid = makeBareRepo(dataRoot);
    const gate = deferred();
    const h = createHarness(dataRoot, commitOid, {
        ...opts,
        buildGate: holdGate ? gate : undefined,
    });
    settleCleanups.push(async () => {
        gate.resolve();
        await tick(50);
    });
    return { ...h, commitOid, gate };
}

afterEach(async () => {
    while (settleCleanups.length > 0) await settleCleanups.pop()!();
    while (tempRoots.length > 0) {
        rmSync(tempRoots.pop()!, { recursive: true, force: true });
    }
});

describe("PreviewRuntimeManager cold-start build guard", () => {
    it("uses 1024 MB preview quota and bounded build heap env only on npm build", async () => {
        const h = setup();
        const rec = makeRecord("pquota1", h.commitOid);
        h.records.set(rec.subdomainLabel, rec);

        const endpoint = await h.manager.ensureRunningEndpoint(rec);

        expect(resolveSandboxQuota("preview")).toEqual({
            cpuCores: 0.5,
            memoryMb: 1024,
            pidsLimit: 128,
        });
        expect(endpoint).toBe("http://upstream.invalid/sbx-1");
        expect(h.buildCalls[0]?.env).toMatchObject({
            AB_PREVIEW_INSTRUMENT: "1",
            NODE_OPTIONS: "--max-old-space-size=512",
        });
        expect(h.launchEnvs[0]).not.toHaveProperty("AB_PREVIEW_INSTRUMENT");
        expect(h.insertedSandboxes[0]?.resourceLimits.memoryMb).toBe(1024);
        expect(h.updates.some((u) => u.status === "starting")).toBe(true);
        expect(h.updates[h.updates.length - 1]).toMatchObject({ status: "ready" });
    });

    it("moves a failed preview row back to starting and ready on direct retry", async () => {
        const h = setup();
        const rec = makeRecord("pretry1", h.commitOid, { status: "failed", previewRowId: 109n });
        h.records.set(rec.subdomainLabel, rec);

        const endpoint = await h.manager.ensureRunningEndpoint(rec);

        expect(endpoint).toContain("http://upstream.invalid/");
        const statuses = h.updates.map((u) => u.status).filter(Boolean);
        expect(statuses[0]).toBe("starting");
        expect(statuses.at(-1)).toBe("ready");
        expect(statuses.filter((s) => s === "starting")).toHaveLength(1);
    });

    it("serializes cold builds of different previews with maxConcurrentBuilds=1", async () => {
        const h = setup({ maxConcurrentBuilds: 1 }, true);
        const recA = makeRecord("palpha1", h.commitOid, { previewRowId: 101n, environmentId: 20n });
        const recB = makeRecord("pbravo1", h.commitOid, { previewRowId: 102n, environmentId: 21n });
        h.records.set(recA.subdomainLabel, recA);
        h.records.set(recB.subdomainLabel, recB);

        const pA = h.manager.ensureRunningEndpoint(recA);
        const pB = h.manager.ensureRunningEndpoint(recB);
        await waitFor(() => h.buildCalls.length === 1);
        await tick(50);
        expect(h.buildCalls).toHaveLength(1);
        expect(h.stats().peakActiveBuilds).toBe(1);

        h.gate.resolve();
        const [urlA, urlB] = await Promise.all([pA, pB]);
        expect(urlA).not.toBe(urlB);
        expect(h.stats().peakActiveBuilds).toBe(1);
        expect(h.buildCalls).toHaveLength(2);
    });

    it("releases the build permit after a failed build so queued builds still run", async () => {
        const h = setup({ maxConcurrentBuilds: 1, failFirstBuild: true });
        const recA = makeRecord("pfail1", h.commitOid, { previewRowId: 103n, environmentId: 30n });
        const recB = makeRecord("pok1", h.commitOid, { previewRowId: 104n, environmentId: 31n });
        h.records.set(recA.subdomainLabel, recA);
        h.records.set(recB.subdomainLabel, recB);

        const pA = h.manager.ensureRunningEndpoint(recA);
        const pB = h.manager.ensureRunningEndpoint(recB);
        await expect(pA).rejects.toThrow(/Preview build failed/);
        await expect(pB).resolves.toContain("http://upstream.invalid/");

        expect(h.terminated).toContain("sbx-1");
        expect(h.updates).toContainEqual(expect.objectContaining({ status: "failed" }));
        expect(h.buildCalls).toHaveLength(2);
    });

    it("reuses a healthy active sandbox immediately without waiting for a cold build slot", async () => {
        const h = setup({ maxConcurrentBuilds: 1 }, true);
        const recA = makeRecord("pcold1", h.commitOid, { previewRowId: 105n, environmentId: 40n });
        const recB = makeRecord("pwarm1", h.commitOid, {
            previewRowId: 106n,
            environmentId: 41n,
            activeSandboxId: 50n,
            activeSandboxExternalId: "sbx-healthy-warm",
        });
        h.records.set(recA.subdomainLabel, recA);
        h.records.set(recB.subdomainLabel, recB);

        const pA = h.manager.ensureRunningEndpoint(recA);
        await waitFor(() => h.buildCalls.length === 1);
        const urlB = await Promise.race([
            h.manager.ensureRunningEndpoint(recB),
            tick(500).then(() => "TIMED_OUT"),
        ]);

        expect(urlB).toBe("http://upstream.invalid/sbx-healthy-warm");
        expect(h.buildCalls).toHaveLength(1);
        expect(h.updates).toContainEqual(
            expect.objectContaining({ sandboxId: 50n, status: "ready" }),
        );
        h.gate.resolve();
        await pA;
    });

    it("rechecks active sandbox after acquiring permit and avoids duplicate sandbox for the same env", async () => {
        const h = setup({ maxConcurrentBuilds: 1 }, true);
        const shared = { environmentId: 55n };
        const recA = makeRecord("pfirst1", h.commitOid, { ...shared, previewRowId: 107n });
        const recB = makeRecord("psecond", h.commitOid, { ...shared, previewRowId: 108n });
        h.records.set(recA.subdomainLabel, recA);
        h.records.set(recB.subdomainLabel, recB);

        const pA = h.manager.ensureRunningEndpoint(recA);
        const pB = h.manager.ensureRunningEndpoint(recB);
        await waitFor(() => h.buildCalls.length === 1);
        await tick(50);
        expect(h.stats().provisioned).toBe(1);

        h.gate.resolve();
        const [urlA, urlB] = await Promise.all([pA, pB]);
        expect(urlA).toBe("http://upstream.invalid/sbx-1");
        expect(urlB).toBe(urlA);
        expect(h.stats().provisioned).toBe(1);
        expect(h.buildCalls).toHaveLength(1);
        expect(h.updates).toContainEqual(expect.objectContaining({ status: "ready" }));
    });
});
