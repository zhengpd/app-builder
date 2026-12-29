/** Centralized react-query key factory so tracks invalidate consistently. */
export const queryKeys = {
    session: ["session"] as const,
    projects: (view: "recent" | "archived" | "trash") => ["projects", view] as const,
    project: (projectId: string) => ["project", projectId] as const,
    projectSnapshot: (projectId: string) => ["project", projectId, "snapshot"] as const,
    requirements: (projectId: string) => ["project", projectId, "requirements"] as const,
    memories: (projectId: string) => ["project", projectId, "memories"] as const,
    plans: (projectId: string) => ["project", projectId, "plans"] as const,
    conversations: (projectId: string) => ["project", projectId, "conversations"] as const,
    messages: (projectId: string, conversationId: string) =>
        ["project", projectId, "conversation", conversationId, "messages"] as const,
    operations: (projectId: string) => ["project", projectId, "operations"] as const,
    operation: (projectId: string, operationId: string) =>
        ["project", projectId, "operation", operationId] as const,
    operationSteps: (projectId: string, operationId: string, role?: string) =>
        ["project", projectId, "operation", operationId, "steps", role ?? "all"] as const,
    versions: (projectId: string) => ["project", projectId, "versions"] as const,
    versionTree: (projectId: string, versionId: string) =>
        ["project", projectId, "version", versionId, "tree"] as const,
    versionFile: (projectId: string, versionId: string, path: string) =>
        ["project", projectId, "version", versionId, "file", path] as const,
    candidateTree: (projectId: string, candidateId: string) =>
        ["project", projectId, "candidate", candidateId, "tree"] as const,
    candidateFile: (projectId: string, candidateId: string, path: string) =>
        ["project", projectId, "candidate", candidateId, "file", path] as const,
    versionDiff: (projectId: string, from: string, to: string) =>
        ["project", projectId, "diff", from, to] as const,
    quality: (projectId: string, refId: string) =>
        ["project", projectId, "quality", refId] as const,
    preview: (projectId: string, previewId: string) =>
        ["project", projectId, "preview", previewId] as const,
    appAdmin: (projectId: string) => ["project", projectId, "app-admin"] as const,
    share: (projectId: string) => ["project", projectId, "share"] as const,
    remixAssets: (projectId: string, versionId: string) =>
        ["project", projectId, "version", versionId, "remix-assets"] as const,
    publicShare: (shareToken: string) => ["public-share", shareToken] as const,
};
