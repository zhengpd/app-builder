import { useQuery } from "@tanstack/react-query";
import {
    gitTreeResponseSchema,
    qualityReportResponseSchema,
    sourceFileResponseSchema,
    versionDiffResponseSchema,
    versionSummaryDtoSchema,
} from "@app-builder/contracts";
import { apiRequest, type ResponseSchema } from "../../../lib/api-client.js";
import { queryKeys } from "../../../lib/query-keys.js";

export interface VersionRef {
    kind: "version" | "candidate";
    id: string;
}

export function workspaceProjectPath(projectId: string) {
    return `/api/v1/projects/${encodeURIComponent(projectId)}`;
}

export function codeTreeCandidateId(
    detail:
        | { latestCandidateId: string | null; latestCandidateTreeAvailable?: boolean }
        | null
        | undefined,
): string | null {
    if (!detail || detail.latestCandidateTreeAvailable === false) return null;
    return detail.latestCandidateId;
}

function versionPath(projectId: string, ref: VersionRef) {
    const segment = ref.kind === "candidate" ? "candidates" : "versions";
    return `${workspaceProjectPath(projectId)}/${segment}/${encodeURIComponent(ref.id)}`;
}

async function readApi<T>(path: string, schema: ResponseSchema<T>, signal: AbortSignal) {
    return (await apiRequest(path, { schema, signal })).data;
}

export function useWorkspaceVersions(projectId: string) {
    return useQuery({
        queryKey: queryKeys.versions(projectId),
        queryFn: ({ signal }) =>
            readApi(
                `${workspaceProjectPath(projectId)}/versions`,
                versionSummaryDtoSchema.array(),
                signal,
            ),
        enabled: Boolean(projectId),
    });
}

export function useWorkspaceTree(projectId: string, ref: VersionRef) {
    const key =
        ref.kind === "candidate"
            ? queryKeys.candidateTree(projectId, ref.id)
            : queryKeys.versionTree(projectId, ref.id);
    return useQuery({
        queryKey: key,
        queryFn: ({ signal }) =>
            readApi(`${versionPath(projectId, ref)}/tree`, gitTreeResponseSchema, signal),
        enabled: Boolean(ref.id),
    });
}

export function useWorkspaceSourceFile(projectId: string, ref: VersionRef, path: string) {
    const key =
        ref.kind === "candidate"
            ? queryKeys.candidateFile(projectId, ref.id, path)
            : queryKeys.versionFile(projectId, ref.id, path);
    return useQuery({
        queryKey: key,
        queryFn: ({ signal }) =>
            readApi(
                `${versionPath(projectId, ref)}/file?${new URLSearchParams({ path })}`,
                sourceFileResponseSchema,
                signal,
            ),
        enabled: Boolean(ref.id && path),
    });
}

export function useWorkspaceDiff(projectId: string, baseId: string, target: VersionRef) {
    const targetKey = target.kind === "candidate" ? "toCandidateId" : "toVersionId";
    const params = new URLSearchParams({ [targetKey]: target.id });
    if (baseId) {
        params.set("fromVersionId", baseId);
    }
    return useQuery({
        queryKey: queryKeys.versionDiff(projectId, baseId, `${target.kind}:${target.id}`),
        queryFn: ({ signal }) =>
            readApi(
                `${workspaceProjectPath(projectId)}/versions/diff?${params}`,
                versionDiffResponseSchema,
                signal,
            ),
        enabled: Boolean(target.id),
    });
}

export function useWorkspaceQuality(projectId: string, ref: VersionRef) {
    return useQuery({
        queryKey: queryKeys.quality(projectId, `${ref.kind}:${ref.id}`),
        queryFn: ({ signal }) =>
            readApi(`${versionPath(projectId, ref)}/quality`, qualityReportResponseSchema, signal),
        enabled: Boolean(ref.id),
    });
}

export function selectQualityVersion(input: {
    readonly override?: VersionRef | null;
    readonly viewedVersionId?: string | null;
    readonly fallback: VersionRef;
}): VersionRef {
    if (input.override) return input.override;
    if (input.viewedVersionId) return { kind: "version", id: input.viewedVersionId };
    return input.fallback;
}
