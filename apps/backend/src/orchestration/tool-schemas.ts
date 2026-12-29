import { memoryCategories, type AgentRole, type SubmitMode } from "@app-builder/contracts";
import type { ModelToolSchema } from "../agents/model-gateway.js";
import { DEFAULT_TOOL_REGISTRY, resolveEffectiveTools } from "../agents/runtime-engine.js";

const TOOL_SCHEMAS: Readonly<Record<string, ModelToolSchema>> = {
    repo_list_files: {
        name: "repo_list_files",
        description: "List repository files within the workspace.",
        parameters: {
            type: "object",
            properties: {
                subpath: { type: "string", description: "Optional relative directory path." },
            },
            additionalProperties: false,
        },
    },
    repo_read_file: {
        name: "repo_read_file",
        description: "Read the contents of a workspace file.",
        parameters: {
            type: "object",
            properties: {
                path: { type: "string", description: "Relative path inside workspace." },
                startLine: { type: "integer", minimum: 1 },
                endLine: { type: "integer", minimum: 1 },
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    repo_search: {
        name: "repo_search",
        description: "Search text across workspace files.",
        parameters: {
            type: "object",
            properties: {
                query: { type: "string", description: "Literal substring to search for." },
            },
            required: ["query"],
            additionalProperties: false,
        },
    },
    fs_write_file: {
        name: "fs_write_file",
        description: "Create or overwrite a non-locked file in the workspace.",
        parameters: {
            type: "object",
            properties: {
                path: { type: "string", description: "Relative file path inside workspace." },
                content: { type: "string", description: "Full UTF-8 file content." },
            },
            required: ["path", "content"],
            additionalProperties: false,
        },
    },
    fs_patch_file: {
        name: "fs_patch_file",
        description: "Replace an exact text target in an existing non-locked file.",
        parameters: {
            type: "object",
            properties: {
                path: { type: "string", description: "Relative file path inside workspace." },
                target: { type: "string", description: "Exact substring to replace." },
                replacement: { type: "string", description: "Replacement text." },
            },
            required: ["path", "target", "replacement"],
            additionalProperties: false,
        },
    },
    fs_delete_file: {
        name: "fs_delete_file",
        description: "Delete a non-locked file in the workspace.",
        parameters: {
            type: "object",
            properties: {
                path: { type: "string", description: "Relative file path inside workspace." },
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    sandbox_exec: {
        name: "sandbox_exec",
        description: "Execute a whitelisted build, typecheck, or inspection command in sandbox.",
        parameters: {
            type: "object",
            properties: {
                command: { type: "string", description: "Whitelisted command string." },
            },
            required: ["command"],
            additionalProperties: false,
        },
    },
    tool_result_read: {
        name: "tool_result_read",
        description:
            "Read a paginated chunk of a large tool result externalized for the current operation.",
        parameters: {
            type: "object",
            properties: {
                resultObjectKey: {
                    type: "string",
                    description: "The result_object_key from the shortened tool output.",
                },
                offset: { type: "integer", minimum: 0 },
                limit: { type: "integer", minimum: 1, maximum: 6000 },
            },
            required: ["resultObjectKey"],
            additionalProperties: false,
        },
    },
    memory_query: {
        name: "memory_query",
        description:
            "Search lineage-filtered project memories omitted from the initial baseline budget.",
        parameters: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description: "Optional keyword substring to match against project memories.",
                },
                category: {
                    type: "string",
                    enum: [...memoryCategories],
                    description: "Optional memory category filter.",
                },
                limit: {
                    type: "integer",
                    minimum: 1,
                    maximum: 8,
                    description: "Maximum number of matching memories to return (default 8).",
                },
            },
            additionalProperties: false,
        },
    },
    request_clarification: {
        name: "request_clarification",
        description:
            "Ask the user a blocking clarification question when requirements or choices are ambiguous.",
        parameters: {
            type: "object",
            properties: {
                question: { type: "string", description: "Clear question for the user." },
                options: {
                    type: "array",
                    items: { type: "string" },
                    description: "Optional suggested choices for the user.",
                },
                reason: {
                    type: "string",
                    description: "Brief explanation of why clarification is needed.",
                },
            },
            required: ["question"],
            additionalProperties: false,
        },
    },
    finish_plan: {
        name: "finish_plan",
        description: "Submit the structured plan summary and acceptance criteria for approval.",
        parameters: {
            type: "object",
            properties: {
                summary: { type: "string", description: "Clear plan summary for the user." },
                acceptanceCriteria: {
                    type: "array",
                    items: { type: "string" },
                    description: "Observable acceptance criteria.",
                },
            },
            required: ["summary"],
            additionalProperties: false,
        },
    },
    finish_build: {
        name: "finish_build",
        description: "Signal that code changes are complete and ready for build verification.",
        parameters: {
            type: "object",
            properties: {
                summary: { type: "string", description: "Concise summary of changes made." },
                acceptanceScript: {
                    type: "string",
                    maxLength: 30000,
                    description:
                        "Self-contained Node ESM script using fetch and node:assert/strict against process.env.AB_VERIFY_BASE_URL to verify new and preserved behaviors over real HTTP endpoints. No process.exit, no external URLs, idempotent test data.",
                },
            },
            required: ["summary"],
            additionalProperties: false,
        },
    },
};

export function buildToolSchemas(
    mode: SubmitMode,
    role: AgentRole,
    options?: { readonly includeMemoryQuery?: boolean },
): ModelToolSchema[] {
    const effective = resolveEffectiveTools(DEFAULT_TOOL_REGISTRY, { mode, role });
    const schemas: ModelToolSchema[] = [];
    const seen = new Set<string>();
    for (const def of effective) {
        if (def.name === "memory_query" && !options?.includeMemoryQuery) {
            continue;
        }
        const schema = TOOL_SCHEMAS[def.name];
        if (schema && !seen.has(schema.name)) {
            schemas.push(schema);
            seen.add(schema.name);
        }
    }
    const clarification = TOOL_SCHEMAS.request_clarification;
    if (clarification && !seen.has(clarification.name)) {
        schemas.push(clarification);
        seen.add(clarification.name);
    }
    const finishSchema = mode === "plan" ? TOOL_SCHEMAS.finish_plan : TOOL_SCHEMAS.finish_build;
    if (finishSchema && !seen.has(finishSchema.name)) {
        schemas.push(finishSchema);
    }
    return schemas;
}
