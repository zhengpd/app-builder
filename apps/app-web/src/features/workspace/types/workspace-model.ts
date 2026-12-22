import type {
    AgentRole,
    InstructionDeliveryMode,
    InteractionKind,
    InteractionStatus,
    OperationPhase,
    OperationStatus,
    ShareExpiryPreset,
    ToolCallStatus,
} from "@app-builder/contracts";

export type { ToolCallStatus };

/** U3 migrates the right pane to Preview / Code / Changes / Quality. */
export type WorkspaceTab = "preview" | "code" | "versions" | "share";

export interface WorkspaceToolCall {
    id: string;
    toolName: string;
    status: ToolCallStatus;
    summary: string;
    durationMs: number | null;
}

export interface WorkspaceStep {
    id: string;
    role: AgentRole;
    title: string;
    status: "running" | "succeeded" | "failed" | "cancelled";
    durationMs: number | null;
    toolCalls: WorkspaceToolCall[];
}

export interface WorkspaceInteraction {
    id: string;
    kind: InteractionKind;
    status: InteractionStatus;
    title: string;
    summary: string;
    bullets: string[];
}

export interface WorkspaceMessage {
    id: string;
    role: "user" | "assistant" | "system";
    content: string;
    deliveryMode?: InstructionDeliveryMode;
    createdAt: string;
}

export interface WorkspaceVersionItem {
    id: string;
    versionNumber: number;
    summary: string;
    createdAt: string;
    isCurrent: boolean;
    filesChanged: number;
}

export interface CodeFileNode {
    path: string;
    language: string;
    content: string;
}

export interface VisualEditLocator {
    sourceFile: string;
    sourceLine: number;
    sourceColumn: number;
    elementTag: string;
    elementTextPreview: string;
    versionId: string;
}

export interface WorkspaceState {
    projectId: string;
    projectName: string;
    activeConversationId: string | null;
    currentVersionId: string | null;
    currentVersionNumber: number;
    viewingVersionNumber: number;
    appAdminReady: boolean;
    operationId: string;
    operationStatus: OperationStatus;
    operationPhase: OperationPhase;
    detailPurged: boolean;
    steps: WorkspaceStep[];
    interaction: WorkspaceInteraction | null;
    messages: WorkspaceMessage[];
    versions: WorkspaceVersionItem[];
    committedFiles: CodeFileNode[];
    candidateFiles: CodeFileNode[];
    previewStale: boolean;
    shareActive: boolean;
    shareUrl: string;
    shareExpiry: ShareExpiryPreset;
    remixEnabled: boolean;
}

/** Empty, contract-shaped state; real data arrives via snapshot + SSE in U2/U3. */
export function createEmptyWorkspaceState(projectId: string): WorkspaceState {
    return {
        projectId,
        projectName: `Project ${projectId}`,
        activeConversationId: null,
        currentVersionId: null,
        currentVersionNumber: 0,
        viewingVersionNumber: 0,
        appAdminReady: false,
        operationId: "",
        operationStatus: "succeeded",
        operationPhase: "analyzing",
        detailPurged: false,
        steps: [],
        interaction: null,
        messages: [],
        versions: [],
        committedFiles: [],
        candidateFiles: [],
        previewStale: false,
        shareActive: false,
        shareUrl: "",
        shareExpiry: "7d",
        remixEnabled: false,
    };
}
