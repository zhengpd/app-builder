import { ConnectionConfig, Sandbox, SandboxManager, type Volume } from "@alibaba-group/opensandbox";
import type {
    SandboxExecOptions,
    SandboxExecResult,
    SandboxFileEntry,
    SandboxHealthResult,
    SandboxInstance,
    SandboxKind,
    SandboxMount,
    SandboxProvider,
    SandboxProvisionSpec,
} from "./sandbox-provider.js";
import { resolveSandboxQuota } from "./sandbox-provider.js";

const FORBIDDEN_MOUNT_PATHS = ["/var/run/docker.sock", "/run/docker.sock"];

function assertSafeMounts(mounts: readonly SandboxMount[]): void {
    for (const mount of mounts) {
        if (FORBIDDEN_MOUNT_PATHS.includes(mount.hostPath)) {
            throw new Error(`Forbidden sandbox mount path: ${mount.hostPath}`);
        }
    }
}

function toSdkVolumes(mounts: readonly SandboxMount[]): Volume[] {
    return mounts.map((mount, idx) => ({
        name: `vol-${idx}`,
        host: { path: mount.hostPath },
        mountPath: mount.containerPath,
        readOnly: mount.readOnly ?? false,
    }));
}

function parseServerConfig(baseUrl: string, apiToken?: string): ConnectionConfig {
    const parsed = new URL(baseUrl);
    const protocol = parsed.protocol === "https:" ? "https" : "http";
    return new ConnectionConfig({
        domain: parsed.host,
        protocol,
        apiKey: apiToken || undefined,
        useServerProxy: true,
        requestTimeoutSeconds: 60,
    });
}

function shellEscape(arg: string): string {
    if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) {
        return arg;
    }
    return `'${arg.replaceAll("'", "'\\''")}'`;
}

function formatShellCommand(command: readonly string[]): string {
    return command.map(shellEscape).join(" ");
}

function sanitizeMetadataValue(raw: string): string {
    const cleaned = raw.replaceAll(/[^A-Za-z0-9._-]/g, "_").slice(0, 61);
    if (!cleaned) return "x";
    const startOk = /^[A-Za-z0-9]/.test(cleaned);
    const endOk = /[A-Za-z0-9]$/.test(cleaned);
    return `${startOk ? "" : "x"}${cleaned}${endOk ? "" : "x"}`.slice(0, 63);
}

function buildSanitizedMetadata(
    labels: Readonly<Record<string, string>> | undefined,
    name: string,
    kind: SandboxKind,
): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(labels ?? {})) {
        result[k] = sanitizeMetadataValue(v);
    }
    result["appbuilder.name"] = sanitizeMetadataValue(name);
    result["appbuilder.kind"] = sanitizeMetadataValue(kind);
    return result;
}

function normalizeState(state: string | undefined): SandboxInstance["status"] {
    const lower = (state ?? "").toLowerCase();
    if (lower === "running" || lower === "creating") return "running";
    if (lower === "paused" || lower === "pausing") return "stopped";
    return "terminated";
}

export interface OpenSandboxSdkProviderOptions {
    readonly baseUrl: string;
    readonly apiToken?: string;
    readonly timeoutSeconds?: number;
}

export class OpenSandboxSdkProvider implements SandboxProvider {
    private readonly config: ConnectionConfig;
    private readonly defaultTimeoutSeconds: number;
    private readonly handles = new Map<string, Sandbox>();

    constructor(options: OpenSandboxSdkProviderOptions) {
        this.config = parseServerConfig(options.baseUrl, options.apiToken);
        this.defaultTimeoutSeconds = options.timeoutSeconds ?? 1800;
    }

    private async connectSandbox(instanceId: string): Promise<Sandbox> {
        const cached = this.handles.get(instanceId);
        if (cached) return cached;
        const sbx = await Sandbox.connect({
            connectionConfig: this.config,
            sandboxId: instanceId,
            skipHealthCheck: true,
        });
        this.handles.set(instanceId, sbx);
        return sbx;
    }

    async provision(spec: SandboxProvisionSpec): Promise<SandboxInstance> {
        const mounts = spec.mounts ?? [];
        assertSafeMounts(mounts);
        const quota = resolveSandboxQuota(spec.kind, spec.quota);
        const sbx = await Sandbox.create({
            connectionConfig: this.config,
            image: spec.image,
            entrypoint: spec.command ? [...spec.command] : ["tail", "-f", "/dev/null"],
            env: spec.env ? { ...spec.env } : undefined,
            metadata: buildSanitizedMetadata(spec.labels, spec.name, spec.kind),
            volumes: mounts.length > 0 ? toSdkVolumes(mounts) : undefined,
            resource: {
                cpu: String(quota.cpuCores),
                memory: `${quota.memoryMb}Mi`,
            },
            timeoutSeconds: this.defaultTimeoutSeconds,
            readyTimeoutSeconds: 60,
        });
        this.handles.set(sbx.id, sbx);
        return {
            id: sbx.id,
            provider: "opensandbox",
            name: spec.name,
            kind: spec.kind,
            status: "running",
            networkMode: spec.networkMode ?? "none",
            mounts,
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
        const sbx = await this.connectSandbox(instanceId);
        const cmdStr = formatShellCommand(command);
        options?.signal?.throwIfAborted();
        const execution = await sbx.commands.run(
            cmdStr,
            {
                workingDirectory: options?.cwd,
                envs: options?.env ? { ...options.env } : undefined,
                timeoutSeconds: options?.timeoutMs ? Math.ceil(options.timeoutMs / 1000) : 120,
                background: options?.background,
            },
            undefined,
            options?.signal,
        );
        const stdout = execution.logs.stdout.map((m) => m.text).join("");
        const stderr = execution.logs.stderr.map((m) => m.text).join("");
        const exitCode = execution.error ? 1 : 0;
        const errText = execution.error
            ? `${stderr}${stderr ? "\n" : ""}${execution.error.value ?? execution.error.name}`
            : stderr;
        return { exitCode, stdout, stderr: errText, durationMs: Date.now() - startedAt };
    }

    async writeFiles(instanceId: string, files: readonly SandboxFileEntry[]): Promise<void> {
        if (files.length === 0) return;
        const sbx = await this.connectSandbox(instanceId);
        const dirs = new Set<string>();
        for (const f of files) {
            const idx = f.path.lastIndexOf("/");
            if (idx > 0) dirs.add(f.path.slice(0, idx));
        }
        if (dirs.size > 0) {
            await sbx.files.createDirectories([...dirs].map((dir) => ({ path: dir })));
        }
        await sbx.files.writeFiles(
            files.map((f) => ({
                path: f.path,
                data: Buffer.isBuffer(f.content) ? new Uint8Array(f.content) : f.content,
            })),
        );
    }

    async readFile(instanceId: string, filePath: string): Promise<string> {
        const sbx = await this.connectSandbox(instanceId);
        return sbx.files.readFile(filePath);
    }

    async listFiles(instanceId: string, rootPath: string): Promise<readonly string[]> {
        const sbx = await this.connectSandbox(instanceId);
        const res = await sbx.files.search({ path: rootPath });
        return res.map((entry) => entry.path);
    }

    async deleteFiles(instanceId: string, paths: readonly string[]): Promise<void> {
        if (paths.length === 0) return;
        const sbx = await this.connectSandbox(instanceId);
        await sbx.files.deleteFiles([...paths]);
    }

    async getEndpointUrl(instanceId: string, port: number): Promise<string> {
        const sbx = await this.connectSandbox(instanceId);
        return sbx.getEndpointUrl(port);
    }

    async stop(instanceId: string): Promise<void> {
        const sbx = await this.connectSandbox(instanceId);
        await sbx.pause();
    }

    async terminate(instanceId: string): Promise<void> {
        const cached = this.handles.get(instanceId);
        this.handles.delete(instanceId);
        if (cached) {
            try {
                await cached.kill();
            } finally {
                await cached.close();
            }
            return;
        }
        const manager = SandboxManager.create({ connectionConfig: this.config });
        try {
            await manager.killSandbox(instanceId);
        } finally {
            await manager.close();
        }
    }

    async healthCheck(instanceId: string): Promise<SandboxHealthResult> {
        const startedAt = Date.now();
        try {
            const sbx = await this.connectSandbox(instanceId);
            const healthy = await sbx.isHealthy();
            return {
                ok: healthy,
                status: healthy ? "healthy" : "unhealthy",
                latencyMs: Date.now() - startedAt,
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

    async listLiveInstances(): Promise<readonly SandboxInstance[]> {
        const manager = SandboxManager.create({ connectionConfig: this.config });
        try {
            const response = await manager.listSandboxInfos({
                states: ["Running", "Creating", "Paused"],
            });
            return response.items.map((item) => ({
                id: item.id,
                provider: "opensandbox" as const,
                name: item.metadata?.["appbuilder.name"] ?? item.id,
                kind: (item.metadata?.["appbuilder.kind"] as SandboxKind) ?? "build",
                status: normalizeState(item.status?.state),
                networkMode: "none" as const,
                mounts: [],
                labels: item.metadata ?? {},
                createdAt:
                    item.createdAt instanceof Date
                        ? item.createdAt.toISOString()
                        : new Date().toISOString(),
            }));
        } finally {
            await manager.close();
        }
    }
}
