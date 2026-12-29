import { and, eq } from "drizzle-orm";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import { projectVersions } from "../../infrastructure/db/schema/index.js";

export interface LineageMemoryRow {
    readonly id: bigint;
    readonly publicId: string;
    readonly versionId: bigint | null;
    readonly category: string;
    readonly sourceType: string;
    readonly sourceRef: unknown;
    readonly content: string;
    readonly status: string;
    readonly supersededById: bigint | null;
    readonly createdAt: Date;
    readonly updatedAt: Date;
}

export async function collectVersionLineageBigInts(
    db: DatabaseExecutor,
    projectId: bigint,
    baseVersionId: bigint | null,
): Promise<bigint[]> {
    if (!baseVersionId) return [];
    const lineage: bigint[] = [];
    const visited = new Set<string>();
    let current: bigint | null = baseVersionId;
    while (current) {
        const key = current.toString();
        if (visited.has(key)) break;
        visited.add(key);
        const [row] = await db
            .select({
                baseVersionId: projectVersions.baseVersionId,
                previousVersionId: projectVersions.previousVersionId,
            })
            .from(projectVersions)
            .where(and(eq(projectVersions.id, current), eq(projectVersions.projectId, projectId)))
            .limit(1);
        if (!row) break;
        lineage.push(current);
        current = row.baseVersionId ?? row.previousVersionId;
    }
    return lineage;
}

export function isMemoryDisabledByUser(sourceRef: unknown): boolean {
    if (!sourceRef || typeof sourceRef !== "object") return false;
    return (sourceRef as { disabledByUser?: unknown }).disabledByUser === true;
}

function collectBranchSupersedes(inLineage: readonly LineageMemoryRow[]): Set<string> {
    const superseded = new Set<string>();
    for (const row of inLineage) {
        if (isMemoryDisabledByUser(row.sourceRef)) continue;
        const ref = row.sourceRef as { supersedesMemoryIds?: unknown } | null;
        if (!Array.isArray(ref?.supersedesMemoryIds)) continue;
        for (const id of ref.supersedesMemoryIds) {
            if (typeof id === "string" && id.length > 0) superseded.add(id);
        }
    }
    return superseded;
}

/**
 * Filter memories effective for a version lineage while supporting Restore time-travel
 * ([conversation-and-feedback.md](spec/code/conversation-and-feedback.md#12-单轮会话上下文组装顺序与预算)):
 * - `versionId === null` rows are Pre-V1 root memories visible to every version lineage.
 * - A superseded row stays hidden if explicitly disabled by the user, superseded by a row
 *   within the same lineage, or explicitly superseded via `sourceRef.supersedesMemoryIds`
 *   by a memory in the current lineage (supporting superseding resurrected memories on a
 *   restored branch without clobbering another branch's `supersededById`).
 */
export function filterLineageEffectiveMemories<T extends LineageMemoryRow>(
    rows: readonly T[],
    lineageVersionIds: readonly bigint[],
): T[] {
    const lineageSet = new Set(lineageVersionIds.map((id) => id.toString()));
    const inLineage = rows.filter(
        (row) => row.versionId === null || lineageSet.has(row.versionId.toString()),
    );
    const inLineageIds = new Set(inLineage.map((row) => row.id.toString()));
    const branchSupersededIds = collectBranchSupersedes(inLineage);
    return inLineage.filter((row) => {
        if (isMemoryDisabledByUser(row.sourceRef)) return false;
        if (branchSupersededIds.has(row.id.toString())) return false;
        if (row.status === "active") return true;
        if (row.status !== "superseded") return false;
        if (row.supersededById === null) return false;
        return !inLineageIds.has(row.supersededById.toString());
    });
}
