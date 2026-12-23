import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { previewDetailResponseSchema, previewSessionResponseSchema } from "@app-builder/contracts";
import { apiRequest } from "../../../lib/api-client.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";
import { workspaceProjectPath, type VersionRef } from "./version-queries.js";

function previewRequest(version: VersionRef, currentVersionId: string | null) {
    if (version.kind === "candidate") {
        return { kind: "candidate", candidateId: version.id };
    }
    return {
        kind: version.id === currentVersionId ? "owner_current" : "historical",
        versionId: version.id,
    };
}

export function previewExchangeTarget(
    originUrl: string,
    exchangeUrl: string,
    platformOrigin: string,
) {
    const origin = new URL(originUrl);
    const exchange = new URL(exchangeUrl);
    const platformHttp = new URL(platformOrigin).protocol === "http:";
    const secure =
        origin.protocol === "https:" ||
        (origin.protocol === "http:" && (platformHttp || origin.hostname.endsWith(".localhost")));
    if (
        !secure ||
        origin.origin === platformOrigin ||
        exchange.origin !== origin.origin ||
        exchange.username ||
        exchange.password
    ) {
        return null;
    }
    return exchange.href;
}

function usePreviewDetail(projectId: string, projectPath: string, previewId: string) {
    return useQuery({
        queryKey: queryKeys.preview(projectId, previewId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`${projectPath}/previews/${encodeURIComponent(previewId)}`, {
                    schema: previewDetailResponseSchema,
                    signal,
                })
            ).data,
        enabled: Boolean(previewId),
        refetchInterval: (query) =>
            ["failed", "revoked", "expired"].includes(query.state.data?.status ?? "")
                ? false
                : query.state.data?.status === "ready"
                  ? 10_000
                  : 2000,
    });
}

export function usePreviewSession(
    projectId: string,
    version: VersionRef,
    currentVersionId: string | null,
) {
    const requested = previewRequest(version, currentVersionId);
    const [generation, setGeneration] = useState(0);
    const requestKey = useRef<{ generation: number; id: string } | null>(null);
    const projectPath = workspaceProjectPath(projectId);
    const session = useQuery({
        queryKey: [...queryKeys.project(projectId), "preview-session", requested, generation],
        queryFn: async ({ signal }) => {
            if (requestKey.current?.generation !== generation) {
                requestKey.current = { generation, id: randomUuid() };
            }
            return (
                await apiRequest(`${projectPath}/previews/session`, {
                    method: "POST",
                    body: requested,
                    idempotencyKey: requestKey.current.id,
                    schema: previewSessionResponseSchema,
                    signal,
                })
            ).data;
        },
        enabled: Boolean(version.id),
        staleTime: Infinity,
        retry: false,
    });
    const detail = usePreviewDetail(projectId, projectPath, session.data?.previewId ?? "");
    const expiry = detail.data?.accessExpiresAt;
    const status = detail.data?.status ?? session.data?.status;
    useEffect(() => {
        if (!expiry || status !== "ready") return;
        const delay = Math.max(0, Date.parse(expiry) - Date.now());
        const timer = window.setTimeout(() => setGeneration((value) => value + 1), delay);
        return () => window.clearTimeout(timer);
    }, [expiry, status]);
    return {
        session,
        detail,
        status,
        refresh: () => {
            if (session.isError) void session.refetch();
            else setGeneration((value) => value + 1);
        },
    };
}
