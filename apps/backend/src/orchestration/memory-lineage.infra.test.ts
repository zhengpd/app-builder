import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { describe, expect, it } from "vite-plus/test";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    get,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    conversations,
    conversationSummaries,
    messages,
    projectMemories,
    projectOperations,
    projectRepositories,
    projectRequirements,
    projects,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { loadBackendEnv } from "../config/env.js";
import {
    loadLineageEffectiveMemories,
    persistExtractedMemories,
} from "../domains/memory/memory-service.js";
import { remixOwnProject } from "../domains/sharing/remix-service.js";
import { assembleInitialContext, loadIntentContext } from "./context-assembly.js";
import { executeToolCall } from "./tool-executor.js";

registerU0aLifecycle();

async function bootstrapInventoryProject() {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const sub = await post("/api/v1/projects/submit", {
        prompt: "Build an inventory app",
        mode: "plan",
    });
    expect(sub.statusCode).toBe(201);
    const data = sub.json().data as { projectId: string; operationId: string };
    const db = fx.dbClient.db;
    const [project] = await db.select().from(projects).where(eq(projects.publicId, data.projectId));
    const [conv] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.projectId, project!.id));
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, data.operationId));
    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, project!.id));
    const [msg] = await db.select().from(messages).where(eq(messages.conversationId, conv!.id));
    return { project: project!, conv: conv!, op: op!, repo: repo!, msg: msg! };
}

describe("Memory layer integration (PG): lineage time-travel, intent, overflow tool & Remix", () => {
    it("A4/A5/A6: enforces Restore resurrection, Remix empty memories, intent evidence fusion, and overflow memory_query", async () => {
        const db = fx.dbClient.db;
        const env = loadBackendEnv();
        const seeded = await bootstrapInventoryProject();

        const [v1] = await db
            .insert(projectVersions)
            .values({
                publicId: `ver_1_${nanoid(8)}`,
                projectId: seeded.project.id,
                repositoryId: seeded.repo.id,
                versionNumber: 1n,
                operationId: seeded.op.id,
                commitOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                gitRef: "refs/tags/v1",
                runtimeManifest: {},
                summary: "V1 base",
            })
            .returning();
        const [v3] = await db
            .insert(projectVersions)
            .values({
                publicId: `ver_3_${nanoid(8)}`,
                projectId: seeded.project.id,
                repositoryId: seeded.repo.id,
                versionNumber: 3n,
                baseVersionId: v1!.id,
                previousVersionId: v1!.id,
                operationId: null,
                commitOid: "cccccccccccccccccccccccccccccccccccccccc",
                gitRef: "refs/tags/v3",
                runtimeManifest: {},
                summary: "V3 auth",
            })
            .returning();
        const [v4] = await db
            .insert(projectVersions)
            .values({
                publicId: `ver_4_${nanoid(8)}`,
                projectId: seeded.project.id,
                repositoryId: seeded.repo.id,
                versionNumber: 4n,
                baseVersionId: v1!.id,
                previousVersionId: v3!.id,
                restoredFromVersionId: v1!.id,
                operationId: null,
                commitOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                gitRef: "refs/tags/v4",
                runtimeManifest: {},
                summary: "Restored V1",
            })
            .returning();

        const [mV3] = await db
            .insert(projectMemories)
            .values({
                publicId: `mem_v3_${nanoid(8)}`,
                projectId: seeded.project.id,
                versionId: v3!.id,
                category: "auth_rule",
                sourceType: "user_explicit",
                sourceRef: {},
                content: "V3-only multi-tenant SSO rule",
            })
            .returning();
        const [mV1Res] = await db
            .insert(projectMemories)
            .values({
                publicId: `mem_v1_res_${nanoid(8)}`,
                projectId: seeded.project.id,
                versionId: v1!.id,
                category: "auth_rule",
                sourceType: "user_explicit",
                sourceRef: {},
                content: "V1 public read-only catalog rule",
                status: "superseded",
                supersededById: mV3!.id,
            })
            .returning();
        for (let i = 0; i < 27; i += 1) {
            await db.insert(projectMemories).values({
                publicId: `mem_pad_${i}_${nanoid(6)}`,
                projectId: seeded.project.id,
                versionId: v1!.id,
                category: "decision",
                sourceType: "model_inferred",
                sourceRef: {},
                content: `V1 padding decision number ${i} with needle_keyword_${i}`,
            });
        }
        await db.insert(conversationSummaries).values({
            projectId: seeded.project.id,
            conversationId: seeded.conv.id,
            coveredThroughMessageSeq: 1n,
            boundVersionId: v1!.id,
            summaryText: "Discussed inventory table columns",
            structuredFacts: { summarySource: "llm" },
        });

        const assembled = await assembleInitialContext(
            { db, env },
            {
                project: {
                    id: seeded.project.id,
                    publicId: seeded.project.publicId,
                    workspaceId: seeded.project.workspaceId,
                },
                operation: { id: seeded.op.id, baseVersionId: v4!.id, inputRevision: 1 },
                run: { inputMessageId: seeded.msg.id },
                conversation: { id: seeded.conv.id },
                userPrompt: "Add CSV export",
            },
            "build",
            "engineer",
        );
        const sysText = assembled.messagesList[0]?.content
            .map((p) => (p.type === "text" ? p.text : ""))
            .join("\n");
        expect(sysText).toContain("V1 public read-only catalog rule");
        expect(sysText).not.toContain("V3-only multi-tenant SSO rule");
        expect(assembled.enableMemoryQuery).toBe(true);
        expect(assembled.memoryOverflowCount).toBeGreaterThan(0);

        const baseToolCtx = {
            sandboxProvider: new InMemorySandboxProvider(),
            sandboxId: "sbx_mem_test",
            workspaceRoot: "/workspace",
            lockedPaths: new Set<string>(),
            mode: "build" as const,
            role: "engineer" as const,
            db,
            projectId: seeded.project.id,
            baseVersionId: v4!.id,
        };
        const hit = await executeToolCall(baseToolCtx, {
            name: "memory_query",
            parsedArguments: { query: "needle_keyword_25" },
        });
        expect(hit.ok).toBe(true);
        expect(hit.output).toContain("needle_keyword_25");

        const miss = await executeToolCall(baseToolCtx, {
            name: "memory_query",
            parsedArguments: { query: "multi-tenant SSO" },
        });
        expect(miss.ok).toBe(true);
        expect(miss.output).not.toContain("multi-tenant SSO");

        const badCat = await executeToolCall(baseToolCtx, {
            name: "memory_query",
            parsedArguments: { category: 123 as unknown as string },
        });
        expect(badCat.ok).toBe(false);

        const intentCtx = await loadIntentContext(db, {
            project: {
                id: seeded.project.id,
                publicId: seeded.project.publicId,
                workspaceId: seeded.project.workspaceId,
            },
            operation: { id: seeded.op.id, baseVersionId: v4!.id, inputRevision: 1 },
            run: { inputMessageId: seeded.msg.id },
            conversation: { id: seeded.conv.id },
            userPrompt: "Add CSV export",
        });
        expect(intentCtx.evidence.length).toBeLessThanOrEqual(24);
        expect(intentCtx.evidence.some((e) => e.kind === "memory_explicit")).toBe(true);
        expect(intentCtx.evidence.some((e) => e.kind === "summary")).toBe(true);

        const [v3Op] = await db
            .insert(projectOperations)
            .values({
                publicId: `op_v3_${nanoid(8)}`,
                projectId: seeded.project.id,
                conversationId: seeded.conv.id,
                kind: "build",
                status: "succeeded",
                baseVersionId: v1!.id,
                resultVersionId: v3!.id,
                initiatedByUserId: seeded.op.initiatedByUserId,
                finishedAt: new Date(),
            })
            .returning();
        await db.insert(projectRequirements).values([
            {
                publicId: `req_v1_${nanoid(8)}`,
                projectId: seeded.project.id,
                logicalKey: "goal:inventory-v1",
                revision: 1,
                title: "V1 inventory list",
                description: "V1 inventory list",
                sourceType: "plan_approval",
                introducedInOperationId: seeded.op.id,
            },
            {
                publicId: `req_v1_old_${nanoid(8)}`,
                projectId: seeded.project.id,
                logicalKey: "goal:inventory-v1-old",
                revision: 1,
                title: "V1 superseded draft",
                description: "V1 superseded draft",
                status: "superseded",
                sourceType: "plan_approval",
                introducedInOperationId: seeded.op.id,
            },
            {
                publicId: `req_v3_${nanoid(8)}`,
                projectId: seeded.project.id,
                logicalKey: "goal:v3-sso",
                revision: 1,
                title: "V3 multi-tenant SSO",
                description: "V3 multi-tenant SSO",
                sourceType: "plan_approval",
                introducedInOperationId: v3Op!.id,
            },
        ]);
        await db
            .update(projects)
            .set({ currentVersionId: v4!.id })
            .where(eq(projects.id, seeded.project.id));
        const lineageReqRes = await get(
            `/api/v1/projects/${seeded.project.publicId}/requirements?scope=lineage`,
        );
        expect(lineageReqRes.statusCode).toBe(200);
        const lineageReqs = lineageReqRes.json().data.requirements as Array<{ title: string }>;
        expect(lineageReqs.some((r) => r.title === "V1 inventory list")).toBe(true);
        expect(lineageReqs.some((r) => r.title === "V1 superseded draft")).toBe(false);
        expect(lineageReqs.some((r) => r.title === "V3 multi-tenant SSO")).toBe(false);

        const branchSup = await persistExtractedMemories(db, {
            projectId: seeded.project.id,
            versionId: v4!.id,
            candidates: [
                {
                    category: "auth_rule",
                    sourceType: "user_explicit",
                    sourceRef: { origin: "v4_override" },
                    content: "V4 branch OAuth login rule",
                    dedupeKey: `v4_override_${nanoid(6)}`,
                    supersedesPublicIds: [mV1Res!.publicId],
                },
            ],
        });
        expect(branchSup.insertedCount).toBe(1);
        expect(branchSup.supersededCount).toBe(1);
        const effOnV4 = await loadLineageEffectiveMemories(db, seeded.project.id, v4!.id);
        expect(effOnV4.some((m) => m.publicId === mV1Res!.publicId)).toBe(false);
        expect(effOnV4.some((m) => m.content === "V4 branch OAuth login rule")).toBe(true);
        const effOnV3 = await loadLineageEffectiveMemories(db, seeded.project.id, v3!.id);
        expect(effOnV3.some((m) => m.publicId === mV1Res!.publicId)).toBe(false);
        expect(effOnV3.some((m) => m.publicId === mV3!.publicId)).toBe(true);

        await db
            .update(projects)
            .set({ currentVersionId: v1!.id })
            .where(eq(projects.id, seeded.project.id));
        const remixed = await remixOwnProject(db, {
            workspaceId: seeded.project.workspaceId,
            userId: seeded.op.initiatedByUserId,
            projectPublicId: seeded.project.publicId,
            sourceVersionPublicId: v1!.publicId,
        });
        const [remixProject] = await db
            .select()
            .from(projects)
            .where(eq(projects.publicId, remixed.projectId));
        const remixMems = await db
            .select()
            .from(projectMemories)
            .where(eq(projectMemories.projectId, remixProject!.id));
        expect(remixMems).toHaveLength(0);
    });
});
