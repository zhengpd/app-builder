import type {
    AgentRole,
    SubmitMode,
    sideEffectLevels,
    toolCallStatuses,
} from "@app-builder/contracts";

export type SideEffectLevel = (typeof sideEffectLevels)[number];
export type RuntimeToolCallStatus = (typeof toolCallStatuses)[number];

export interface ToolDefinition {
    readonly name: string;
    readonly sideEffectLevel: SideEffectLevel;
    readonly allowedRoles: readonly AgentRole[];
    readonly allowedModes: readonly SubmitMode[];
    readonly description: string;
}

export interface ToolAccessFilter {
    readonly platformEnabled?: ReadonlySet<string>;
    readonly mode: SubmitMode;
    readonly role: AgentRole;
    readonly taskAllowed?: ReadonlySet<string>;
    readonly userGranted?: ReadonlySet<string>;
}

export interface UnknownToolCallRecord {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly status: RuntimeToolCallStatus;
    readonly idempotencyKey?: string;
}

export interface ToolReconciliationDecision {
    readonly action:
        | "no_action"
        | "safe_to_retry"
        | "inspect_workspace_before_retry"
        | "require_reconciliation";
    readonly canAutoReplay: boolean;
    readonly sideEffectLevel: SideEffectLevel;
    readonly reason: string;
}

const ALL_ROLES: readonly AgentRole[] = [
    "product_manager",
    "architect",
    "designer",
    "engineer",
    "qa_engineer",
];
const BOTH_MODES: readonly SubmitMode[] = ["plan", "build"];

export const DEFAULT_TOOL_REGISTRY: readonly ToolDefinition[] = [
    {
        name: "repo_list_files",
        sideEffectLevel: "read_only",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "List repository files within allowed workspace.",
    },
    {
        name: "repo_read_file",
        sideEffectLevel: "read_only",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "Read bounded lines of a workspace file.",
    },
    {
        name: "repo_search",
        sideEffectLevel: "read_only",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "Search workspace files with bounded matches.",
    },
    {
        name: "repo_diff",
        sideEffectLevel: "read_only",
        allowedRoles: ["engineer", "qa_engineer"],
        allowedModes: ["build"],
        description: "Inspect bounded git diff in workspace.",
    },
    {
        name: "fs_write_file",
        sideEffectLevel: "sandbox_write",
        allowedRoles: ["engineer"],
        allowedModes: ["build"],
        description: "Write file inside allowed sandbox working copy.",
    },
    {
        name: "fs_patch_file",
        sideEffectLevel: "sandbox_write",
        allowedRoles: ["engineer"],
        allowedModes: ["build"],
        description: "Apply exact-match patches to a workspace file.",
    },
    {
        name: "fs_delete_file",
        sideEffectLevel: "sandbox_write",
        allowedRoles: ["engineer"],
        allowedModes: ["build"],
        description: "Delete an unprotected file in workspace.",
    },
    {
        name: "pkg_add_dependency",
        sideEffectLevel: "sandbox_write",
        allowedRoles: ["engineer"],
        allowedModes: ["build"],
        description: "Install a whitelisted fixed-version package.",
    },
    {
        name: "sandbox_exec",
        sideEffectLevel: "sandbox_write",
        allowedRoles: ["engineer"],
        allowedModes: ["build"],
        description:
            "Run a whitelisted command in sandbox. Only prefixes pnpm build, pnpm typecheck, npm run build, npm run typecheck, npx tsc --noEmit, npx vite build, ls, cat, node are allowed; shell operators (&&, |, >, ;, $) are forbidden. Prefer repo_read_file/repo_list_files for reading files and pkg_add_dependency for installing packages.",
    },
    {
        name: "artifact_read",
        sideEffectLevel: "read_only",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "Read project artifact by public id.",
    },
    {
        name: "tool_result_read",
        sideEffectLevel: "read_only",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "Read an externalized tool result owned by the current operation.",
    },
    {
        name: "artifact_write",
        sideEffectLevel: "stateful_external",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "Persist role-scoped structured artifact.",
    },
    {
        name: "memory_query",
        sideEffectLevel: "read_only",
        allowedRoles: ALL_ROLES,
        allowedModes: BOTH_MODES,
        description: "Query lineage-filtered project memories.",
    },
    {
        name: "request_clarification",
        sideEffectLevel: "stateful_external",
        allowedRoles: ["product_manager", "architect"],
        allowedModes: BOTH_MODES,
        description: "Create blocking clarification interaction.",
    },
    {
        name: "request_external_api_downgrade",
        sideEffectLevel: "stateful_external",
        allowedRoles: ["product_manager", "engineer"],
        allowedModes: ["build"],
        description: "Request explicit user confirmation for demo downgrade.",
    },
    {
        name: "app_build_candidate",
        sideEffectLevel: "stateful_external",
        allowedRoles: ["qa_engineer"],
        allowedModes: ["build"],
        description: "Build candidate artifact and record project build.",
    },
    {
        name: "browser_run_playwright",
        sideEffectLevel: "sandbox_write",
        allowedRoles: ["qa_engineer"],
        allowedModes: ["build"],
        description: "Run Playwright regression against isolated verification env.",
    },
    {
        name: "browser_capture_verify_screenshot",
        sideEffectLevel: "read_only",
        allowedRoles: ["qa_engineer", "designer"],
        allowedModes: ["build"],
        description: "Capture isolated verification environment screenshot.",
    },
    {
        name: "migration_check_compat",
        sideEffectLevel: "read_only",
        allowedRoles: ["qa_engineer"],
        allowedModes: ["build"],
        description: "Verify backward-compatible SQLite migration in temp copy.",
    },
];

export function resolveEffectiveTools(
    registry: readonly ToolDefinition[],
    filter: ToolAccessFilter,
): ToolDefinition[] {
    return registry.filter((tool) => {
        if (filter.platformEnabled && !filter.platformEnabled.has(tool.name)) return false;
        if (!tool.allowedModes.includes(filter.mode)) return false;
        if (!tool.allowedRoles.includes(filter.role)) return false;
        if (filter.taskAllowed && !filter.taskAllowed.has(tool.name)) return false;
        if (filter.userGranted && !filter.userGranted.has(tool.name)) return false;
        return true;
    });
}

export function reconcileUnknownToolCall(
    record: UnknownToolCallRecord,
    definition: ToolDefinition,
): ToolReconciliationDecision {
    if (record.status !== "unknown") {
        return {
            action: "no_action",
            canAutoReplay: false,
            sideEffectLevel: definition.sideEffectLevel,
            reason: `Tool call '${record.toolCallId}' is in status '${record.status}', not unknown.`,
        };
    }

    if (definition.sideEffectLevel === "read_only") {
        return {
            action: "safe_to_retry",
            canAutoReplay: true,
            sideEffectLevel: "read_only",
            reason: `Read-only tool '${definition.name}' may be safely retried.`,
        };
    }

    if (definition.sideEffectLevel === "sandbox_write") {
        return {
            action: "inspect_workspace_before_retry",
            canAutoReplay: false,
            sideEffectLevel: "sandbox_write",
            reason: `Inspect sandbox workspace state before re-running '${definition.name}'.`,
        };
    }

    return {
        action: "require_reconciliation",
        canAutoReplay: false,
        sideEffectLevel: "stateful_external",
        reason: `Never blindly replay stateful_external tool '${definition.name}'; reconcile external state first.`,
    };
}
