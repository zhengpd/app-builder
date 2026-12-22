import { execFile } from "node:child_process";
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

export async function dockerWriteFiles(
    dockerBin: string,
    instanceId: string,
    files: readonly SandboxFileEntry[],
): Promise<void> {
    for (const file of files) {
        const dir = path.posix.dirname(file.path);
        const encoded = Buffer.from(file.content, "utf8").toString("base64");
        await execFileAsync(dockerBin, [
            "exec",
            instanceId,
            "sh",
            "-c",
            `mkdir -p "$1" && printf '%s' "$2" | base64 -d > "$3"`,
            "--",
            dir,
            encoded,
            file.path,
        ]);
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
