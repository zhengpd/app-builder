import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { nanoid } from "nanoid";
import {
    dockerGetEndpointUrl,
    dockerWriteFiles,
    parseUidGid,
    SANDBOX_KEEPALIVE_CMD,
} from "./docker-helpers.js";

const execFileAsync = promisify(execFile);

export type SandboxKind = "build" | "preview" | "verification" | "migration";
export type SandboxStatus = "running" | "stopped" | "terminated";
export type SandboxNetworkMode = "none" | "bridge";

export interface SandboxMount {
    readonly hostPath: string;
    readonly containerPath: string;
    readonly readOnly?: boolean;
}

export interface SandboxResourceQuota {
    readonly cpuCores: number;
    readonly memoryMb: number;
    readonly pidsLimit: number;
    readonly tmpfsMb?: number;
}

export interface SandboxProvisionSpec {
    readonly name: string;
    readonly kind: SandboxKind;
    readonly image: string;
    readonly command?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly mounts?: readonly SandboxMount[];
    readonly quota?: Partial<SandboxResourceQuota>;
    readonly networkMode?: SandboxNetworkMode;
    readonly workingDir?: string;
    readonly user?: string;
    readonly labels?: Readonly<Record<string, string>>;
}

export interface SandboxInstance {
    readonly id: string;
    readonly provider: "local-docker" | "opensandbox" | "in-memory";
    readonly name: string;
    readonly kind: SandboxKind;
    readonly status: SandboxStatus;
    readonly networkMode: SandboxNetworkMode;
    readonly mounts: readonly SandboxMount[];
    readonly labels: Readonly<Record<string, string>>;
    readonly createdAt: string;
}

export interface SandboxExecOptions {
    readonly signal?: AbortSignal;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly background?: boolean;
}
export interface SandboxFileEntry {
    readonly path: string;
    readonly content: string | Buffer;
}

export interface SandboxExecResult {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly durationMs: number;
}

export interface SandboxHealthResult {
    readonly ok: boolean;
    readonly status: "healthy" | "unhealthy" | "stopped" | "unknown";
    readonly latencyMs: number;
    readonly detail?: string;
}

export interface SandboxProvider {
    provision(spec: SandboxProvisionSpec): Promise<SandboxInstance>;
    exec(
        instanceId: string,
        command: readonly string[],
        options?: SandboxExecOptions,
    ): Promise<SandboxExecResult>;
    stop(instanceId: string, timeoutSeconds?: number): Promise<void>;
    terminate(instanceId: string): Promise<void>;
    healthCheck(instanceId: string): Promise<SandboxHealthResult>;
    listLiveInstances?(): Promise<readonly SandboxInstance[]>;
    writeFiles?(instanceId: string, files: readonly SandboxFileEntry[]): Promise<void>;
    readFile?(instanceId: string, filePath: string): Promise<string>;
    listFiles?(instanceId: string, rootPath: string): Promise<readonly string[]>;
    deleteFiles?(instanceId: string, paths: readonly string[]): Promise<void>;
    getEndpointUrl?(instanceId: string, port: number): Promise<string>;
}

export const DEFAULT_SANDBOX_QUOTAS: Readonly<Record<SandboxKind, SandboxResourceQuota>> = {
    build: { cpuCores: 2, memoryMb: 2048, pidsLimit: 256, tmpfsMb: 2048 },
    verification: { cpuCores: 2, memoryMb: 2048, pidsLimit: 256, tmpfsMb: 2048 },
    migration: { cpuCores: 2, memoryMb: 2048, pidsLimit: 256, tmpfsMb: 2048 },
    preview: { cpuCores: 0.5, memoryMb: 1024, pidsLimit: 128 },
};

const FORBIDDEN_MOUNT_PATHS = ["/var/run/docker.sock", "/run/docker.sock"];

function assertSafeMounts(mounts: readonly SandboxMount[]): void {
    for (const mount of mounts) {
        if (FORBIDDEN_MOUNT_PATHS.includes(mount.hostPath)) {
            throw new Error(`Forbidden sandbox mount path: ${mount.hostPath}`);
        }
    }
}

export function resolveSandboxQuota(
    kind: SandboxKind,
    override?: Partial<SandboxResourceQuota>,
): SandboxResourceQuota {
    const base = DEFAULT_SANDBOX_QUOTAS[kind];
    return {
        cpuCores: override?.cpuCores ?? base.cpuCores,
        memoryMb: override?.memoryMb ?? base.memoryMb,
        pidsLimit: override?.pidsLimit ?? base.pidsLimit,
        tmpfsMb: override?.tmpfsMb ?? base.tmpfsMb,
    };
}

function appendMountsAndLabels(
    args: string[],
    spec: SandboxProvisionSpec,
    mounts: readonly SandboxMount[],
    userSpec: string,
): void {
    if (spec.workingDir) {
        const hasWorkingDirMount = mounts.some((m) => m.containerPath === spec.workingDir);
        if ((spec.kind === "build" || spec.kind === "preview") && !hasWorkingDirMount) {
            const { uid, gid } = parseUidGid(userSpec);
            args.push(
                "--tmpfs",
                `${spec.workingDir}:rw,nosuid,uid=${uid},gid=${gid},mode=0755,size=512m`,
            );
        }
        args.push("-w", spec.workingDir);
    }
    for (const mount of mounts) {
        args.push(
            "-v",
            `${mount.hostPath}:${mount.containerPath}${mount.readOnly ? ":ro" : ":rw"}`,
        );
    }
    for (const [key, value] of Object.entries(spec.env ?? {})) {
        args.push("-e", `${key}=${value}`);
    }
    for (const [key, value] of Object.entries(spec.labels ?? {})) {
        args.push("--label", `${key}=${value}`);
    }
    args.push("--label", `appbuilder.kind=${spec.kind}`);
}

export function buildDockerRunArgs(spec: SandboxProvisionSpec): string[] {
    const mounts = spec.mounts ?? [];
    assertSafeMounts(mounts);
    const quota = resolveSandboxQuota(spec.kind, spec.quota);
    const networkMode = spec.networkMode ?? "none";
    const userSpec = spec.user ?? "1000:1000";
    const args: string[] = [
        "run",
        "-d",
        "--name",
        spec.name,
        "--network",
        networkMode,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--user",
        userSpec,
        "--cpus",
        String(quota.cpuCores),
        "--memory",
        `${quota.memoryMb}m`,
        "--pids-limit",
        String(quota.pidsLimit),
    ];
    if (spec.kind === "preview" && networkMode !== "none") {
        args.push("-p", "127.0.0.1::3000");
    }
    if (quota.tmpfsMb) {
        args.push("--tmpfs", `/tmp:rw,noexec,nosuid,size=${quota.tmpfsMb}m`);
    }
    appendMountsAndLabels(args, spec, mounts, userSpec);
    args.push(spec.image);
    if (spec.command && spec.command.length > 0) {
        args.push(...spec.command);
    } else if (spec.kind === "build" || spec.kind === "preview") {
        args.push(...SANDBOX_KEEPALIVE_CMD);
    }
    return args;
}

export class LocalDockerSandboxProvider implements SandboxProvider {
    private readonly dockerBin: string;

    constructor(options?: { dockerBin?: string }) {
        this.dockerBin = options?.dockerBin ?? "docker";
    }

    async provision(spec: SandboxProvisionSpec): Promise<SandboxInstance> {
        const args = buildDockerRunArgs(spec);
        const { stdout } = await execFileAsync(this.dockerBin, args);
        const id = stdout.trim();
        return {
            id,
            provider: "local-docker",
            name: spec.name,
            kind: spec.kind,
            status: "running",
            networkMode: spec.networkMode ?? "none",
            mounts: spec.mounts ?? [],
            labels: spec.labels ?? {},
            createdAt: new Date().toISOString(),
        };
    }

    async exec(
        instanceId: string,
        command: readonly string[],
        options?: SandboxExecOptions,
    ): Promise<SandboxExecResult> {
        const startedAt = Date.now();
        const args = ["exec"];
        if (options?.background) args.push("-d");
        if (options?.cwd) args.push("-w", options.cwd);
        for (const [key, value] of Object.entries(options?.env ?? {})) {
            args.push("-e", `${key}=${value}`);
        }
        args.push(instanceId, ...command);
        try {
            const execOptions = { timeout: options?.timeoutMs ?? 30_000, signal: options?.signal };
            const { stdout, stderr } = await execFileAsync(this.dockerBin, args, execOptions);
            return { exitCode: 0, stdout, stderr, durationMs: Date.now() - startedAt };
        } catch (error) {
            const err = error as { code?: number | string; stdout?: string; stderr?: string };
            return {
                exitCode: typeof err.code === "number" ? err.code : 1,
                stdout: err.stdout ?? "",
                stderr: err.stderr ?? String(error),
                durationMs: Date.now() - startedAt,
            };
        }
    }

    async stop(instanceId: string, timeoutSeconds = 10): Promise<void> {
        await execFileAsync(this.dockerBin, ["stop", "-t", String(timeoutSeconds), instanceId]);
    }

    async terminate(instanceId: string): Promise<void> {
        await execFileAsync(this.dockerBin, ["rm", "-f", instanceId]);
    }

    async healthCheck(instanceId: string): Promise<SandboxHealthResult> {
        const startedAt = Date.now();
        try {
            const { stdout } = await execFileAsync(this.dockerBin, [
                "inspect",
                "--format",
                "{{.State.Status}}",
                instanceId,
            ]);
            const state = stdout.trim();
            const running = state === "running";
            return {
                ok: running,
                status: running ? "healthy" : "stopped",
                latencyMs: Date.now() - startedAt,
                detail: state,
            };
        } catch (error) {
            return {
                ok: false,
                status: "unknown",
                latencyMs: Date.now() - startedAt,
                detail: error instanceof Error ? error.message : String(error),
            };
        }
    }
    async writeFiles(instanceId: string, files: readonly SandboxFileEntry[]): Promise<void> {
        await dockerWriteFiles(this.dockerBin, instanceId, files);
    }

    async getEndpointUrl(instanceId: string, port: number): Promise<string> {
        return dockerGetEndpointUrl(this.dockerBin, instanceId, port);
    }
}

export interface OpenSandboxProviderOptions {
    readonly baseUrl: string;
    readonly apiToken?: string;
    readonly fetchImpl?: typeof fetch;
}

export class OpenSandboxProvider implements SandboxProvider {
    private readonly baseUrl: string;
    private readonly apiToken?: string;
    private readonly fetchImpl: typeof fetch;

    constructor(options: OpenSandboxProviderOptions) {
        this.baseUrl = options.baseUrl.replace(/\/+$/, "");
        this.apiToken = options.apiToken;
        this.fetchImpl = options.fetchImpl ?? fetch;
    }

    private buildHeaders(): Record<string, string> {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (this.apiToken) {
            headers.authorization = `Bearer ${this.apiToken}`;
        }
        return headers;
    }

    private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
            ...init,
            headers: { ...this.buildHeaders(), ...(init.headers as Record<string, string>) },
        });
        if (!response.ok) {
            const body = await response.text();
            throw new Error(`OpenSandbox HTTP ${response.status}: ${body}`);
        }
        if (response.status === 204) {
            return undefined as T;
        }
        return (await response.json()) as T;
    }

    async provision(spec: SandboxProvisionSpec): Promise<SandboxInstance> {
        assertSafeMounts(spec.mounts ?? []);
        const quota = resolveSandboxQuota(spec.kind, spec.quota);
        return this.requestJson<SandboxInstance>("/v1/sandboxes", {
            method: "POST",
            body: JSON.stringify({
                ...spec,
                networkMode: spec.networkMode ?? "none",
                quota,
            }),
        });
    }

    async exec(
        instanceId: string,
        command: readonly string[],
        options?: SandboxExecOptions,
    ): Promise<SandboxExecResult> {
        const { signal, ...remoteOptions } = options ?? {};
        return this.requestJson<SandboxExecResult>(`/v1/sandboxes/${instanceId}/exec`, {
            method: "POST",
            signal,
            body: JSON.stringify({ command, ...remoteOptions }),
        });
    }

    async stop(instanceId: string, timeoutSeconds = 10): Promise<void> {
        await this.requestJson<void>(`/v1/sandboxes/${instanceId}/stop`, {
            method: "POST",
            body: JSON.stringify({ timeoutSeconds }),
        });
    }

    async terminate(instanceId: string): Promise<void> {
        await this.requestJson<void>(`/v1/sandboxes/${instanceId}`, {
            method: "DELETE",
        });
    }

    async healthCheck(instanceId: string): Promise<SandboxHealthResult> {
        return this.requestJson<SandboxHealthResult>(`/v1/sandboxes/${instanceId}/health`, {
            method: "GET",
        });
    }
}

type InMemoryExecHandler = (
    instance: SandboxInstance,
    command: readonly string[],
    options?: SandboxExecOptions,
) => SandboxExecResult | Promise<SandboxExecResult>;

export class InMemorySandboxProvider implements SandboxProvider {
    private readonly instances = new Map<string, SandboxInstance>();
    private readonly fileStore = new Map<string, Map<string, string | Buffer>>();
    private readonly execHandler?: InMemoryExecHandler;
    readonly execHistory: Array<{ instanceId: string; command: readonly string[] }> = [];

    constructor(options?: { execHandler?: InMemoryExecHandler }) {
        this.execHandler = options?.execHandler;
    }

    async provision(spec: SandboxProvisionSpec): Promise<SandboxInstance> {
        assertSafeMounts(spec.mounts ?? []);
        const instance: SandboxInstance = {
            id: `mem-sbx-${nanoid(8)}`,
            provider: "in-memory",
            name: spec.name,
            kind: spec.kind,
            status: "running",
            networkMode: spec.networkMode ?? "none",
            mounts: spec.mounts ?? [],
            labels: spec.labels ?? {},
            createdAt: new Date().toISOString(),
        };
        this.instances.set(instance.id, instance);
        return instance;
    }

    async exec(
        instanceId: string,
        command: readonly string[],
        options?: SandboxExecOptions,
    ): Promise<SandboxExecResult> {
        const instance = this.instances.get(instanceId);
        if (!instance || instance.status !== "running") {
            throw new Error(`Sandbox ${instanceId} is not running`);
        }
        this.execHistory.push({ instanceId, command });
        if (this.execHandler) {
            return this.execHandler(instance, command, options);
        }
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    }

    async stop(instanceId: string): Promise<void> {
        const instance = this.instances.get(instanceId);
        if (!instance) {
            throw new Error(`Sandbox ${instanceId} not found`);
        }
        this.instances.set(instanceId, { ...instance, status: "stopped" });
    }

    async terminate(instanceId: string): Promise<void> {
        const instance = this.instances.get(instanceId);
        if (!instance) {
            return;
        }
        this.instances.set(instanceId, { ...instance, status: "terminated" });
    }

    async healthCheck(instanceId: string): Promise<SandboxHealthResult> {
        const instance = this.instances.get(instanceId);
        if (!instance) {
            return { ok: false, status: "unknown", latencyMs: 1, detail: "not_found" };
        }
        if (instance.status !== "running") {
            return { ok: false, status: "stopped", latencyMs: 1, detail: instance.status };
        }
        return { ok: true, status: "healthy", latencyMs: 1 };
    }

    async listLiveInstances(): Promise<readonly SandboxInstance[]> {
        return [...this.instances.values()].filter((item) => item.status !== "terminated");
    }

    async writeFiles(instanceId: string, files: readonly SandboxFileEntry[]): Promise<void> {
        let store = this.fileStore.get(instanceId);
        if (!store) {
            store = new Map();
            this.fileStore.set(instanceId, store);
        }
        for (const file of files) {
            store.set(file.path, file.content);
        }
    }

    async readFile(instanceId: string, filePath: string): Promise<string> {
        const content = this.fileStore.get(instanceId)?.get(filePath);
        if (content === undefined) {
            throw new Error(`File not found in sandbox ${instanceId}: ${filePath}`);
        }
        return Buffer.isBuffer(content) ? content.toString("utf8") : content;
    }

    readBinaryFile(instanceId: string, filePath: string): Buffer | undefined {
        const content = this.fileStore.get(instanceId)?.get(filePath);
        if (content === undefined) return undefined;
        return Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    }

    async listFiles(instanceId: string, rootPath: string): Promise<readonly string[]> {
        const store = this.fileStore.get(instanceId);
        if (!store) return [];
        const prefix = rootPath.endsWith("/") ? rootPath : `${rootPath}/`;
        return [...store.keys()].filter((p) => p === rootPath || p.startsWith(prefix)).sort();
    }

    async deleteFiles(instanceId: string, paths: readonly string[]): Promise<void> {
        const store = this.fileStore.get(instanceId);
        if (!store) return;
        for (const p of paths) {
            store.delete(p);
        }
    }

    async getEndpointUrl(instanceId: string, port: number): Promise<string> {
        return `http://127.0.0.1:${port}/__mem/${instanceId}`;
    }
}
