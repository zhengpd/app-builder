import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
    MockModelProviderAdapter,
    ModelGateway,
    type ModelCompletionRequest,
} from "../agents/model-gateway.js";
import type { ApiDependencies } from "../api/http-helpers.js";
import {
    artifacts,
    deliveryCandidates,
    modelRequests,
    operationInteractions,
    projectOperations,
    projectRequirements,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { executeAgentOperation } from "../orchestration/operation-runner.js";
import { buildDefaultModelProfile } from "../orchestration/orchestration-helpers.js";
import type { Logger } from "pino";
import {
    dataAnswer,
    loginConflict,
    loginRequest,
    ownershipQuestion,
    ownershipRequest,
    planRequest,
    planSummary,
    publicAccessRequirement,
} from "./playwright-intent-scenarios.js";

function ownershipCandidate() {
    return {
        goal: "限制任务访问",
        actions: [
            {
                kind: "modify",
                description: "按归属限制任务访问",
                targetIds: [],
                source: "explicit",
                quote: "每人只能看到自己的任务",
            },
        ],
        targets: [],
        constraints: [],
        ambiguities: [
            { description: ownershipQuestion, targetIds: [], impact: "决定历史任务的访问权限" },
        ],
    };
}

function scopeConflictCandidate(input: string) {
    const { evidence } = JSON.parse(input) as { evidence: Array<{ text: string }> };
    const evidenceIndex = evidence.findIndex((item) => item.text.includes(publicAccessRequirement));
    if (evidenceIndex < 0) throw new Error("Intent fixture expected the active access requirement");
    return {
        goal: "修改公开工具的访问方式",
        actions: [
            {
                kind: "add",
                description: "增加强制登录",
                targetIds: [],
                source: "explicit",
                quote: "增加强制登录",
            },
        ],
        targets: [],
        constraints: [],
        ambiguities: [],
        conflicts: [
            {
                description: loginConflict,
                quote: "增加强制登录",
                evidenceIndex,
                evidenceQuote: publicAccessRequirement,
            },
        ],
    };
}

function respondToModel(request: ModelCompletionRequest): string {
    const readOnly = request.messages.some(
        (message) =>
            message.role === "system" &&
            message.content.some(
                (item) => item.type === "text" && item.text.includes("[Read-only Answer]"),
            ),
    );
    if (readOnly && !request.tools?.length) return dataAnswer;
    const prompt = request.messages.findLast((item) => item.role === "user");
    const text = prompt?.content.find((item) => item.type === "text")?.text;
    if (request.purpose === "impactAnalysis" && text?.includes(ownershipRequest)) {
        return JSON.stringify(ownershipCandidate());
    }
    if (request.purpose === "impactAnalysis" && text?.includes(loginRequest)) {
        return JSON.stringify(scopeConflictCandidate(text));
    }
    if (request.purpose === "planning" && text?.includes(planRequest)) {
        const tools = request.tools?.map((tool) => tool.name) ?? [];
        const buildTools = [
            "fs_write_file",
            "fs_patch_file",
            "fs_delete_file",
            "pkg_add_dependency",
            "sandbox_exec",
            "app_build_candidate",
        ];
        if (buildTools.some((tool) => tools.includes(tool))) {
            throw new Error("Plan fixture received a source mutation tool");
        }
        return planSummary;
    }
    throw new Error(`Unexpected intent fixture model request: ${request.purpose}`);
}

function createIntentGateway(env: ApiDependencies["env"]) {
    return new ModelGateway(
        buildDefaultModelProfile(env),
        new MockModelProviderAdapter((_endpoint, request) => [
            { type: "text_delta", text: respondToModel(request) },
            { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 80 } },
            { type: "done", finishReason: "stop" },
        ]),
        { maxRetries: 0 },
    );
}

export async function seedIntentRequirement(db: ApiDependencies["db"], projectId: bigint) {
    await db.insert(projectRequirements).values({
        publicId: nanoid(21),
        projectId,
        logicalKey: "public-access",
        revision: 1,
        title: "公开访问",
        description: publicAccessRequirement,
        sourceType: "user",
    });
}

async function readIntentFacts(db: ApiDependencies["db"], operationId: bigint, projectId: bigint) {
    const [[operation], interactions, modelCalls, operationArtifacts, candidates, versions] =
        await Promise.all([
            db
                .select({
                    status: projectOperations.status,
                    errorCode: projectOperations.errorCode,
                })
                .from(projectOperations)
                .where(eq(projectOperations.id, operationId)),
            db
                .select({ kind: operationInteractions.kind, status: operationInteractions.status })
                .from(operationInteractions)
                .where(eq(operationInteractions.operationId, operationId)),
            db
                .select({ purpose: modelRequests.purpose })
                .from(modelRequests)
                .where(eq(modelRequests.operationId, operationId)),
            db
                .select({ kind: artifacts.kind })
                .from(artifacts)
                .where(eq(artifacts.sourceOperationId, operationId)),
            db
                .select({ id: deliveryCandidates.id })
                .from(deliveryCandidates)
                .where(eq(deliveryCandidates.operationId, operationId)),
            db
                .select({ id: projectVersions.id })
                .from(projectVersions)
                .where(eq(projectVersions.projectId, projectId)),
        ]);
    return {
        operation,
        interactions,
        modelCalls: modelCalls.map((call) => call.purpose).sort(),
        artifacts: operationArtifacts.map((artifact) => artifact.kind),
        candidates: candidates.length,
        versions: versions.length,
    };
}

export async function runIntentFixture(
    deps: ApiDependencies,
    logger: Logger,
    project: { id: bigint; publicId: string },
    operationPublicId: string,
) {
    const [operation] = await deps.db
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, operationPublicId),
            ),
        );
    if (!operation) return null;

    let provisions = 0;
    const sandboxProvider = new InMemorySandboxProvider();
    const provision = sandboxProvider.provision.bind(sandboxProvider);
    sandboxProvider.provision = (spec) => {
        provisions++;
        return provision(spec);
    };
    await executeAgentOperation(
        { ...deps, logger, sandboxProvider, modelGateway: createIntentGateway(deps.env) },
        { projectPublicId: project.publicId, operationPublicId },
    );
    return { ...(await readIntentFacts(deps.db, operation.id, project.id)), provisions };
}
