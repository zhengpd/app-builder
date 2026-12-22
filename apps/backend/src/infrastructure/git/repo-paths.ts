import path from "node:path";
import { existsSync } from "node:fs";

/** Canonical on-disk layout for platform-managed bare repositories. */
export function resolveRepoDir(dataRoot: string, repositoryKey: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(repositoryKey)) {
        throw new Error(`Invalid repository key: ${repositoryKey}`);
    }
    return path.join(dataRoot, "repos", repositoryKey);
}

export function repoDirExists(dataRoot: string, repositoryKey: string): boolean {
    return existsSync(path.join(resolveRepoDir(dataRoot, repositoryKey), "HEAD"));
}
