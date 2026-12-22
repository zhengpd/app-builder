import type {
    AgentRole,
    InstructionDeliveryMode,
    InteractionKind,
    OperationPhase,
    OperationStatus,
    ShareExpiryPreset,
} from "@app-builder/contracts";

export type WorkspaceTab = "preview" | "code" | "versions" | "share";

export type ToolCallStatus =
    | "pending"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "unknown";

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
    status: "pending" | "answered" | "rejected" | "expired";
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
    currentVersionId: string;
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

const DEMO_STEPS: WorkspaceStep[] = [
    {
        id: "step_1",
        role: "product_manager",
        title: "Confirm acceptance criteria & scope",
        status: "succeeded",
        durationMs: 1420,
        toolCalls: [
            {
                id: "tc_1",
                toolName: "spec_check",
                status: "succeeded",
                summary: "Validated 4 acceptance criteria against V2 baseline",
                durationMs: 380,
            },
        ],
    },
    {
        id: "step_2",
        role: "engineer",
        title: "Update contact pipeline & filter bar",
        status: "running",
        durationMs: 2850,
        toolCalls: [
            {
                id: "tc_2",
                toolName: "repo_write_file",
                status: "succeeded",
                summary: "Updated src/components/PipelineBoard.tsx",
                durationMs: 640,
            },
            {
                id: "tc_3",
                toolName: "sandbox_test_run",
                status: "unknown",
                summary: "Interrupted before process exit status was received",
                durationMs: null,
            },
        ],
    },
];

const DEMO_INTERACTION: WorkspaceInteraction = {
    id: "int_plan_01",
    kind: "plan_approval",
    status: "pending",
    title: "V3 Pipeline Filter & Export Plan",
    summary: "Adds status filter chips and CSV export without breaking existing V2 contacts.",
    bullets: [
        "Add stage filter pills (All / Lead / Active / Won)",
        "Preserve existing SQLite schema with zero destructive migrations",
        "Run Playwright smoke check on desktop & mobile viewports",
    ],
};

const DEMO_MESSAGES: WorkspaceMessage[] = [
    {
        id: "msg_1",
        role: "user",
        content: "Add a stage filter bar and CSV export button to the CRM contacts view.",
        createdAt: "2026-12-22T09:00:00.000Z",
    },
    {
        id: "msg_2",
        role: "assistant",
        content: "Drafted the V3 plan and started implementing the pipeline filter controls.",
        createdAt: "2026-12-22T09:00:12.000Z",
    },
];

const DEMO_VERSIONS: WorkspaceVersionItem[] = [
    {
        id: "ver_2",
        versionNumber: 2,
        summary: "Added contact detail drawer and search filter",
        createdAt: "2026-12-22T08:40:00.000Z",
        isCurrent: true,
        filesChanged: 6,
    },
    {
        id: "ver_1",
        versionNumber: 1,
        summary: "Initial CRM contacts table and create modal",
        createdAt: "2026-12-22T08:10:00.000Z",
        isCurrent: false,
        filesChanged: 14,
    },
];

const DEMO_COMMITTED_FILES: CodeFileNode[] = [
    {
        path: "src/App.tsx",
        language: "tsx",
        content:
            'export function App() {\n    return <main className="p-6">CRM Lite V2</main>;\n}\n',
    },
    {
        path: "src/components/ContactTable.tsx",
        language: "tsx",
        content:
            "export function ContactTable() {\n    return <table><tbody><tr><td>Ada Lovelace</td></tr></tbody></table>;\n}\n",
    },
];

const DEMO_CANDIDATE_FILES: CodeFileNode[] = [
    {
        path: "src/App.tsx",
        language: "tsx",
        content:
            'export function App() {\n    return <main className="p-6">CRM Lite V3 Candidate (Filter + CSV)</main>;\n}\n',
    },
    {
        path: "src/components/PipelineBoard.tsx",
        language: "tsx",
        content:
            'export function PipelineBoard() {\n    return <section data-stage="all">Stage Filters: All | Lead | Active | Won</section>;\n}\n',
    },
];

export function createInitialWorkspaceState(projectId: string): WorkspaceState {
    const origin = typeof window !== "undefined" ? window.location.origin : "https://app.local";
    return {
        projectId,
        projectName: projectId === "proj_demo" ? "CRM Lite Workspace" : `Project ${projectId}`,
        currentVersionId: "ver_2",
        currentVersionNumber: 2,
        viewingVersionNumber: 2,
        appAdminReady: true,
        operationId: "op_active_01",
        operationStatus: "running",
        operationPhase: "implementing",
        detailPurged: false,
        steps: DEMO_STEPS,
        interaction: DEMO_INTERACTION,
        messages: DEMO_MESSAGES,
        versions: DEMO_VERSIONS,
        committedFiles: DEMO_COMMITTED_FILES,
        candidateFiles: DEMO_CANDIDATE_FILES,
        previewStale: false,
        shareActive: true,
        shareUrl: `${origin}/s/demo_${projectId}`,
        shareExpiry: "7d",
        remixEnabled: true,
    };
}
