import { and, asc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { expect, it } from "vite-plus/test";
import {
    ImageGateway,
    MockImageAdapter,
    type ImageEndpointConfig,
} from "../agents/image-gateway.js";
import {
    ModelGateway,
    ProviderRequestError,
    type ModelStreamChunk,
} from "../agents/model-gateway.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    agentRuns,
    artifacts,
    assets,
    messages,
    modelRequests,
    operationInstructions,
    operationUsageSummaries,
    projectOperations,
    projectRepositories,
    projectVersions,
    projects,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import { assembleInitialContext } from "./context-assembly.js";
import { loadOperationContext } from "./operation-loop.js";
import { executeAgentOperation } from "./operation-runner.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";

registerU0aLifecycle();

const TEST_IMAGE_ENDPOINT: ImageEndpointConfig = {
    id: "mock-seedream",
    provider: "mock",
    baseUrl: "http://mock.local",
    apiKeyEnv: "MOCK_KEY",
    modelName: "mock-seedream-v1",
    defaultSize: "2K",
    pricePerImageUsd: 0.05,
    timeoutMs: 5000,
};

function makeDesignSpecJson(summary: string, primary = "#2563EB") {
    return JSON.stringify({
        summary,
        layoutStructure: "Top navigation bar with 3-column kanban board and quick filter toolbar",
        designTokens: {
            primary,
            background: "#F8FAFC",
            surface: "#FFFFFF",
            text: "#0F172A",
        },
        pages: [
            {
                name: "Kanban Board",
                route: "/",
                sections: ["Header", "Filters", "Columns"],
                keyComponents: ["TaskCard", "ColumnHeader"],
            },
        ],
        componentStates: ["empty", "loading", "hover"],
        mockupPrompt: `High-fidelity light web dashboard mockup for ${summary}, clean typography, crisp layout`,
        aspectRatio: "16:9",
    });
}

function createTextStubGateway(
    responder: (request: {
        purpose: string;
        messages: readonly { role: string; content: readonly { text?: string }[] }[];
    }) => string,
): ModelGateway {
    return new ModelGateway(buildDefaultModelProfile(fx.env), {
        async *streamChat(_endpoint, request): AsyncIterable<ModelStreamChunk> {
            const text = responder(request as never);
            yield { type: "text_delta", text };
            yield { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 60 } };
            yield { type: "done", finishReason: "stop" };
        },
    });
}

async function bootstrapAndSubmit(mode: "build" | "plan", prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const res = await post("/api/v1/projects/submit", { mode, prompt });
    expect(res.statusCode).toBe(201);
    const data = res.json().data as { projectId: string; operationId: string };
    const convs = await fx.app.inject({
        method: "GET",
        url: `/api/v1/projects/${data.projectId}/conversations`,
        headers: { cookie: state.cookie },
    });
    expect(convs.statusCode).toBe(200);
    const conversationId = (convs.json().data as { id: string }[])[0]!.id;
    return { ...data, conversationId };
}

it("AC-1/3/4/5/6/7: runs full design preview -> revise -> implement -> stale/auth/budget/error guards", async () => {
    const db = fx.dbClient.db;
    const objectStore = createLocalObjectStore(fx.env.AB_DATA_ROOT);
    const { projectId, conversationId, operationId } = await bootstrapAndSubmit(
        "build",
        "帮我做一个任务看板，先出一个设计图我看看",
    );

    // 1. First design preview: succeeds without provisioning build sandbox, writes asset + design artifact + design_card, releases write lock
    const sandbox = new InMemorySandboxProvider();
    let sandboxProvisioned = false;
    const origProvision = sandbox.provision.bind(sandbox);
    sandbox.provision = async (spec) => {
        sandboxProvisioned = true;
        return origProvision(spec);
    };

    const designerPrompts: string[] = [];
    const textGateway = createTextStubGateway((req) => {
        const lastUser = req.messages.findLast((m) => m.role === "user")?.content[0]?.text ?? "";
        designerPrompts.push(lastUser);
        if (designerPrompts.length === 1) {
            return makeDesignSpecJson("浅色极简任务看板设计 V1", "#2563EB");
        }
        return makeDesignSpecJson("更轻盈的左侧导航任务看板 V2", "#0F766E");
    });

    const imageGateway = new ImageGateway(TEST_IMAGE_ENDPOINT, new MockImageAdapter());
    await executeAgentOperation(
        {
            env: fx.env,
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            imageGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: operationId },
    );

    expect(sandboxProvisioned).toBe(false);

    const [op1] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(op1?.status).toBe("succeeded");
    expect(op1?.finishedAt).not.toBeNull();

    // Verify ledger accounting for image_generation
    const imgReqs = await db
        .select()
        .from(modelRequests)
        .where(
            and(
                eq(modelRequests.operationId, op1!.id),
                eq(modelRequests.purpose, "image_generation"),
            ),
        );
    expect(imgReqs).toHaveLength(1);
    expect(imgReqs[0]?.status).toBe("succeeded");
    expect(Number(imgReqs[0]?.costAmount)).toBeCloseTo(0.05, 6);

    const [resv1] = await db
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.modelRequestId, imgReqs[0]!.id));
    expect(resv1?.status).toBe("settled");
    expect(resv1?.reservedTokens).toBe(0n);

    const [usage1] = await db
        .select()
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.operationId, op1!.id));
    expect(Number(usage1?.totalCost)).toBeGreaterThanOrEqual(0.05);

    // Verify design artifact rev 1, generated_asset, and design_card message
    const [proj] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    const designArts1 = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.projectId, proj!.id), eq(artifacts.kind, "design")))
        .orderBy(asc(artifacts.revision));
    expect(designArts1).toHaveLength(1);
    expect(designArts1[0]?.revision).toBe(1);
    const v1ArtifactId = designArts1[0]!.publicId;
    const v1AssetId = (designArts1[0]!.contentJson as { assetPublicId: string }).assetPublicId;

    const [assetRow] = await db.select().from(assets).where(eq(assets.publicId, v1AssetId));
    expect(assetRow?.source).toBe("generated_asset");

    // Verify owner can fetch image content and another workspace gets 404
    const ownerFetch = await fx.app.inject({
        method: "GET",
        url: `/api/v1/assets/${v1AssetId}/content`,
        headers: { cookie: state.cookie },
    });
    expect(ownerFetch.statusCode).toBe(200);
    expect(ownerFetch.headers["content-type"]).toBe("image/png");

    const otherBoot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    const otherCookie = extractCookie(otherBoot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(otherBoot.json().data.user.id);
    const foreignFetch = await fx.app.inject({
        method: "GET",
        url: `/api/v1/assets/${v1AssetId}/content`,
        headers: { cookie: otherCookie },
    });
    expect(foreignFetch.statusCode).toBe(404);

    const cardMsgs1 = await db
        .select()
        .from(messages)
        .where(and(eq(messages.projectId, proj!.id), eq(messages.type, "design_card")));
    expect(cardMsgs1).toHaveLength(1);
    expect((cardMsgs1[0]!.metadata as { designArtifactId: string }).designArtifactId).toBe(
        v1ArtifactId,
    );

    // 2. Redesign with parentDesignArtifactId (verifies write lock was released + revision increments to 2 + V1 preserved)
    const msgUrl = `/api/v1/projects/${projectId}/conversations/${conversationId}/messages`;
    const redesignSubmit = await post(msgUrl, {
        content: "不够好，换成左侧导航和更轻盈的配色",
        mode: "build",
        clientMessageId: nanoid(),
        parentDesignArtifactId: v1ArtifactId,
    });
    expect(redesignSubmit.statusCode).toBe(202);
    const redesignOpId = redesignSubmit.json().data.operationId as string;

    await executeAgentOperation(
        {
            env: fx.env,
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            imageGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: redesignOpId },
    );
    expect(sandboxProvisioned).toBe(false);
    expect(designerPrompts[1]).toContain("rev 1");
    expect(designerPrompts[1]).toContain("左侧导航");

    const designArts2 = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.projectId, proj!.id), eq(artifacts.kind, "design")))
        .orderBy(asc(artifacts.revision));
    expect(designArts2).toHaveLength(2);
    expect(designArts2.map((a) => a.revision)).toEqual([1, 2]);
    const v2ArtifactId = designArts2[1]!.publicId;

    // 3. Implement from approved V1 design: binds agent_runs.approved_design_artifact_id FK & injects DesignSpec without vision error
    const implementSubmit = await post(msgUrl, {
        content: "可以，按这个设计稿实现",
        mode: "build",
        clientMessageId: nanoid(),
        approvedDesignArtifactId: v1ArtifactId,
    });
    expect(implementSubmit.statusCode).toBe(202);
    const implementOpId = implementSubmit.json().data.operationId as string;
    const loadedImpl = await loadOperationContext(db, projectId, implementOpId);
    expect(loadedImpl?.run.approvedDesignArtifactId).toBe(designArts2[0]!.id);

    const assembled = await assembleInitialContext(
        { db, env: fx.env, objectStore },
        loadedImpl!,
        "build",
        "engineer",
    );
    const systemText = assembled.messagesList[0]?.content[0];
    expect(systemText?.type === "text" ? systemText.text : "").toContain(
        `Approved Design Contract ${v1ArtifactId} (rev 1)`,
    );

    // Finish op3 so write lock is free for subsequent checks
    await db
        .update(projectOperations)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(projectOperations.publicId, implementOpId));

    // 4. Plan mode rejects explicit approvedDesignArtifactId
    const planReject = await post(msgUrl, {
        content: "按这个实现",
        mode: "plan",
        clientMessageId: nanoid(),
        approvedDesignArtifactId: v2ArtifactId,
    });
    expect(planReject.statusCode).toBe(400);

    // 5. Unconfigured image gateway fails explicitly with IMAGE_GENERATION_UNCONFIGURED (no silent text downgrade)
    const failSubmit = await post(msgUrl, {
        content: "再出一张新的设计图看看",
        mode: "plan",
        clientMessageId: nanoid(),
    });
    expect(failSubmit.statusCode).toBe(202);
    const failOpId = failSubmit.json().data.operationId as string;
    await executeAgentOperation(
        {
            env: { ...fx.env, AB_IMAGE_PROVIDER: "none" },
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: failOpId },
    );
    const [failedOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, failOpId));
    expect(failedOp?.status).toBe("failed");
    expect(failedOp?.errorCode).toBe("IMAGE_GENERATION_UNCONFIGURED");

    // 6. Budget exceeded blocks image generation cleanly
    const budgetSubmit = await post(msgUrl, {
        content: "先出一个设计图我看看",
        mode: "plan",
        clientMessageId: nanoid(),
    });
    expect(budgetSubmit.statusCode).toBe(202);
    const budgetOpId = budgetSubmit.json().data.operationId as string;
    const expensiveImg = new ImageGateway(
        { ...TEST_IMAGE_ENDPOINT, pricePerImageUsd: 10 },
        new MockImageAdapter(),
    );
    await executeAgentOperation(
        {
            env: { ...fx.env, AB_DEFAULT_RUN_MAX_COST_USD: 0.01 },
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            imageGateway: expensiveImg,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: budgetOpId },
    );
    const [budgetOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, budgetOpId));
    expect(budgetOp?.status).toBe("failed");
    expect(budgetOp?.errorCode).toBe("BUDGET_EXCEEDED");

    // 7. Provider timeout marks reservation pending_reconciliation without auto replay
    let providerCalls = 0;
    const timeoutGateway = new ImageGateway(
        TEST_IMAGE_ENDPOINT,
        new MockImageAdapter(async () => {
            providerCalls += 1;
            throw new ProviderRequestError({
                message: "Seedream timed out",
                statusCode: 408,
                retryable: false,
                requestDispatched: true,
                operationErrorCode: "IMAGE_GENERATION_FAILED",
            });
        }),
    );
    const timeoutSubmit = await post(msgUrl, {
        content: "再出一版设计图我看看",
        mode: "plan",
        clientMessageId: nanoid(),
    });
    expect(timeoutSubmit.statusCode).toBe(202);
    const timeoutOpId = timeoutSubmit.json().data.operationId as string;
    await executeAgentOperation(
        {
            env: fx.env,
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            imageGateway: timeoutGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: timeoutOpId },
    );
    expect(providerCalls).toBe(1);
    const [timeoutOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, timeoutOpId));
    expect(timeoutOp?.status).toBe("failed");
    expect(timeoutOp?.errorCode).toBe("IMAGE_GENERATION_FAILED");
    const [timeoutResv] = await db
        .select()
        .from(usageReservations)
        .innerJoin(modelRequests, eq(usageReservations.modelRequestId, modelRequests.id))
        .where(
            and(
                eq(modelRequests.operationId, timeoutOp!.id),
                eq(modelRequests.purpose, "image_generation"),
            ),
        );
    expect(timeoutResv?.usage_reservations.status).toBe("pending_reconciliation");

    // 8. Base version drift rejects approvedDesignArtifactId with 409 BASE_VERSION_STALE
    const [repo] = await db
        .select({ id: projectRepositories.id })
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, proj!.id))
        .limit(1);
    const [ver] = await db
        .insert(projectVersions)
        .values({
            publicId: nanoid(21),
            projectId: proj!.id,
            repositoryId: repo!.id,
            versionNumber: 1,
            operationId: op1!.id,
            commitOid: "0123456789abcdef0123456789abcdef01234567",
            gitRef: "refs/heads/main",
            summary: "V1",
            runtimeManifest: {},
            schemaVersion: "1",
        })
        .returning();
    await db.update(projects).set({ currentVersionId: ver!.id }).where(eq(projects.id, proj!.id));
    const staleSubmit = await post(msgUrl, {
        content: "按 V1 设计稿实现",
        mode: "build",
        clientMessageId: nanoid(),
        approvedDesignArtifactId: v1ArtifactId,
    });
    expect(staleSubmit.statusCode).toBe(409);
    expect(staleSubmit.json().error.code).toBe("BASE_VERSION_STALE");

    // Verify approved_design_artifact_id FK is preserved on the earlier run
    const [savedRun] = await db
        .select({ approvedDesignArtifactId: agentRuns.approvedDesignArtifactId })
        .from(agentRuns)
        .where(eq(agentRuns.operationId, loadedImpl!.operation.id));
    expect(savedRun?.approvedDesignArtifactId).toBe(designArts2[0]!.id);

    // 9. Retry preserves strategySnapshot.parentDesignArtifactId on failed redesign operation
    const failedRedesign = await post(msgUrl, {
        content: "换成更暖的配色",
        mode: "plan",
        clientMessageId: nanoid(),
        parentDesignArtifactId: v1ArtifactId,
    });
    expect(failedRedesign.statusCode).toBe(202);
    const failedRedesignOpId = failedRedesign.json().data.operationId as string;
    await executeAgentOperation(
        {
            env: { ...fx.env, AB_IMAGE_PROVIDER: "none" },
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: failedRedesignOpId },
    );
    const retryRes = await post(
        `/api/v1/projects/${projectId}/operations/${failedRedesignOpId}/retry`,
        { expectedCurrentVersionId: ver!.publicId },
    );
    expect(retryRes.statusCode).toBe(202);
    const retryOpId = retryRes.json().data.operationId as string;
    const retryCtx = await loadOperationContext(db, projectId, retryOpId);
    expect(
        (retryCtx?.run.strategySnapshot as { parentDesignArtifactId?: string })
            .parentDesignArtifactId,
    ).toBe(v1ArtifactId);

    // 10. Design generated on V1 stores public baseVersionId (not internal bigint),
    // defers late instructions without losing paid image, and Plan natural approval guides user to Build
    const v1DesignSubmit = await post(msgUrl, {
        content: "基于当前版本先出一个设计图我看看",
        mode: "plan",
        clientMessageId: nanoid(),
    });
    expect(v1DesignSubmit.statusCode).toBe(202);
    const v1DesignOpId = v1DesignSubmit.json().data.operationId as string;
    const lateSteerGateway = new ImageGateway(
        TEST_IMAGE_ENDPOINT,
        new MockImageAdapter(async () => {
            // Simulate a late follow-up instruction arriving mid-image-generation
            await post(`/api/v1/projects/${projectId}/operations/${v1DesignOpId}/instructions`, {
                content: "顺便调整一下阴影",
                clientSubmitId: nanoid(),
                deliveryMode: "steer",
            });
            return {
                data: Buffer.from(
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
                    "base64",
                ),
                mimeType: "image/png",
                generatedImages: 1,
            };
        }),
    );
    await executeAgentOperation(
        {
            env: fx.env,
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            imageGateway: lateSteerGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: v1DesignOpId },
    );
    const [v1DesignOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, v1DesignOpId));
    expect(v1DesignOp?.status).toBe("succeeded");

    const [v1DesignMsg] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.operationId, v1DesignOp!.id), eq(messages.type, "design_card")));
    expect((v1DesignMsg?.metadata as { baseVersionId?: string }).baseVersionId).toBe(ver!.publicId);

    const [deferredInstr] = await db
        .select()
        .from(operationInstructions)
        .where(eq(operationInstructions.operationId, v1DesignOp!.id));
    expect(deferredInstr?.status).toBe("deferred_after_commit");

    // Plan mode natural-language approval gives explicit Build guidance instead of silently ignoring design
    const planNaturalApprove = await post(msgUrl, {
        content: "可以，按这个实现",
        mode: "plan",
        clientMessageId: nanoid(),
    });
    expect(planNaturalApprove.statusCode).toBe(202);
    const planNaturalOpId = planNaturalApprove.json().data.operationId as string;
    await executeAgentOperation(
        {
            env: fx.env,
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: textGateway,
            imageGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: planNaturalOpId },
    );
    const [planNaturalOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, planNaturalOpId));
    expect(planNaturalOp?.status).toBe("succeeded");
    const [planGuidanceMsg] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.operationId, planNaturalOp!.id), eq(messages.role, "assistant")));
    expect(planGuidanceMsg?.content).toContain("Build");

    // 11. Following Plan guidance, switching to Build and typing natural-language approval
    // still binds the active V1 design artifact even after the intervening guidance chat message
    const buildNaturalApprove = await post(msgUrl, {
        content: "可以，按这个实现",
        mode: "build",
        clientMessageId: nanoid(),
    });
    expect(buildNaturalApprove.statusCode).toBe(202);
    const buildNaturalOpId = buildNaturalApprove.json().data.operationId as string;
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId: "w-natural-approve",
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
        })
        .where(eq(projectOperations.publicId, buildNaturalOpId));
    const buildNaturalCtx = await loadOperationContext(db, projectId, buildNaturalOpId);
    const preparedNatural = await (
        await import("./intent/runtime.js")
    ).prepareRuntimeIntent({
        db,
        ctx: { ...buildNaturalCtx!, workerId: "w-natural-approve" },
        env: fx.env,
        gateway: textGateway,
        logger: fx.app.log,
        requestCeilings: { plan: 15, build: 60 },
    });
    expect(preparedNatural?.route).toBe("feature_iteration");
    expect(preparedNatural?.approvedDesignArtifactId).toBeDefined();
    await db
        .update(projectOperations)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(projectOperations.publicId, buildNaturalOpId));

    // 12. Pre-image in-scope steer advances task inputRevision without causing ExecutionLeaseLost
    const preSteerSubmit = await post(msgUrl, {
        content: "再出一个浅色设计图我看看",
        mode: "plan",
        clientMessageId: nanoid(),
    });
    expect(preSteerSubmit.statusCode).toBe(202);
    const preSteerOpId = preSteerSubmit.json().data.operationId as string;
    let preSteerTextCalls = 0;
    let secondCallSawSteer = false;
    const preSteerModel = new ModelGateway(buildDefaultModelProfile(fx.env), {
        async *streamChat(_endpoint, req): AsyncIterable<ModelStreamChunk> {
            preSteerTextCalls += 1;
            const userText =
                (req.messages.findLast((m) => m.role === "user")?.content[0] as { text?: string })
                    ?.text ?? "";
            let text: string;
            if (preSteerTextCalls === 1) {
                const steerRes = await post(
                    `/api/v1/projects/${projectId}/operations/${preSteerOpId}/instructions`,
                    {
                        content: "调整浅色设计图的字体样式",
                        clientSubmitId: nanoid(),
                        deliveryMode: "steer",
                    },
                );
                expect(steerRes.statusCode).toBe(201);
                text = makeDesignSpecJson("浅色设计初稿", "#2563EB");
            } else {
                secondCallSawSteer = userText.includes("调整浅色设计图的字体样式");
                text = makeDesignSpecJson("含清晰字体的浅色设计", "#1D4ED8");
            }
            yield { type: "text_delta", text };
            yield { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 60 } };
            yield { type: "done", finishReason: "stop" };
        },
    });
    await executeAgentOperation(
        {
            env: fx.env,
            db,
            logger: fx.app.log,
            sandboxProvider: sandbox,
            modelGateway: preSteerModel,
            imageGateway,
            objectStore,
        },
        { projectPublicId: projectId, operationPublicId: preSteerOpId },
    );
    const [preSteerOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, preSteerOpId));
    expect(preSteerOp?.status).toBe("succeeded");
    expect(preSteerOp?.finishedAt).not.toBeNull();
    expect(preSteerTextCalls).toBe(2);
    expect(secondCallSawSteer).toBe(true);
});
