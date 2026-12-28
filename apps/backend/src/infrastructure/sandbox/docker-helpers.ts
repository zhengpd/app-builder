import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { SandboxFileEntry } from "./sandbox-provider.js";

const execFileAsync = promisify(execFile);

export const SANDBOX_KEEPALIVE_CMD = [
    "sh",
    "-c",
    "trap 'exit 0' TERM INT; while true; do sleep 60; done",
] as const;

export function parseUidGid(userSpec: string): { uid: string; gid: string } {
    const [rawUid, rawGid] = userSpec.split(":");
    const uid = /^\d+$/.test(rawUid ?? "") ? rawUid! : "1000";
    const gid = /^\d+$/.test(rawGid ?? "") ? rawGid! : uid;
    return { uid, gid };
}

function writeSingleDockerFile(
    dockerBin: string,
    instanceId: string,
    file: SandboxFileEntry,
): Promise<void> {
    const dir = path.posix.dirname(file.path);
    const payload = Buffer.isBuffer(file.content)
        ? file.content
        : Buffer.from(file.content, "utf8");
    return new Promise((resolve, reject) => {
        const child = spawn(
            dockerBin,
            [
                "exec",
                "-i",
                instanceId,
                "sh",
                "-c",
                'mkdir -p "$1" && cat > "$2"',
                "--",
                dir,
                file.path,
            ],
            { stdio: ["pipe", "ignore", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`docker exec write failed (${code}): ${stderr.trim()}`));
        });
        child.stdin.on("error", () => {});
        child.stdin.end(payload);
    });
}

export async function dockerWriteFiles(
    dockerBin: string,
    instanceId: string,
    files: readonly SandboxFileEntry[],
): Promise<void> {
    for (const file of files) {
        await writeSingleDockerFile(dockerBin, instanceId, file);
    }
}

export async function dockerGetEndpointUrl(
    dockerBin: string,
    instanceId: string,
    port: number,
): Promise<string> {
    const { stdout } = await execFileAsync(dockerBin, ["port", instanceId, `${port}/tcp`]);
    const firstLine = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
    if (!firstLine) {
        throw new Error(`No published host port found for container ${instanceId}:${port}`);
    }
    const hostPort = firstLine.slice(firstLine.lastIndexOf(":") + 1);
    if (!/^\d+$/.test(hostPort)) {
        throw new Error(`Unexpected docker port output for ${instanceId}:${port}: ${firstLine}`);
    }
    return `http://127.0.0.1:${hostPort}`;
}
