import { expect, it } from "vite-plus/test";
import { intentConfirmationBinding } from "./runtime-fence.js";
import type { IntentIR } from "./schema.js";
import { rejectedScopeMemory, resolveRejectedConfirmation } from "./rejected-confirmation.js";
import type { LoadedOpContext } from "../operation-loop.js";

function fakeCtx(): LoadedOpContext {
    return {
        operation: {
            id: 10n,
            inputRevision: 3,
            baseVersionId: 20n,
            kind: "build",
        },
        project: { id: 1n, currentVersionId: 20n },
        run: { approvedPlanArtifactId: 30n, operationId: 10n, inputMessageId: 40n },
        userPrompt: "给公开工具增加强制登录，并把首页改成深色",
    } as unknown as LoadedOpContext;
}

function reason(): string {
    return "请确认是否变更以下已确认范围。当前要求“增加强制登录”，已有确认“公开工具不得要求登录”。";
}

function row() {
    const ctx = fakeCtx();
    return {
        kind: "scope_change_confirmation",
        promptPayload: { summary: reason() },
        decisionPayload: { decision: "reject" },
        bindingSnapshot: intentConfirmationBinding(ctx, reason()),
    };
}

function baseIr(): IntentIR {
    return {
        goal: "调整访问与外观",
        actions: [
            {
                kind: "add",
                description: "增加强制登录",
                targetIds: [],
                source: "explicit",
                quote: "增加强制登录",
            },
            {
                kind: "modify",
                description: "首页改成深色",
                targetIds: [],
                source: "explicit",
                quote: "把首页改成深色",
            },
        ],
        targets: [],
        constraints: [],
        ambiguities: [],
    };
}

it("filters rejected conflict action on proceed when user rejected the same reason digest", () => {
    const ctx = fakeCtx();
    const memory = rejectedScopeMemory(ctx, [row()]);
    const result = resolveRejectedConfirmation({
        ctx,
        decision: { outcome: "proceed", route: "feature_iteration" },
        ir: baseIr(),
        conflictQuotes: [],
        memory,
    });
    expect(result.kind).toBe("proceed");
    if (result.kind !== "proceed") return;
    expect(result.ir.actions.map((action) => action.quote)).not.toContain("增加强制登录");
    expect(result.ir.actions.map((action) => action.quote)).toContain("把首页改成深色");
});

it("closes with no_change when only the rejected target remains on repeated confirm", () => {
    const ctx = fakeCtx();
    const memory = rejectedScopeMemory(ctx, [row()]);
    const ir = { ...baseIr(), actions: [baseIr().actions[0]!] };
    const result = resolveRejectedConfirmation({
        ctx,
        decision: { outcome: "confirm", reason: reason() },
        ir,
        conflictQuotes: ["增加强制登录"],
        memory,
    });
    expect(result.kind).toBe("no_change");
});

it("asks only remaining ambiguities instead of re-confirming rejected scope", () => {
    const ctx = fakeCtx();
    const memory = rejectedScopeMemory(ctx, [row()]);
    const ir = {
        ...baseIr(),
        ambiguities: [
            { description: "剩余页面配色用深灰还是纯黑？", targetIds: [], impact: "样式" },
        ],
    };
    const result = resolveRejectedConfirmation({
        ctx,
        decision: { outcome: "confirm", reason: reason() },
        ir,
        conflictQuotes: ["增加强制登录"],
        memory,
    });
    expect(result).toEqual({ kind: "clarify", questions: ["剩余页面配色用深灰还是纯黑？"] });
});

it("keeps rejected memory across unrelated revision bumps but clears when user later re-requests quote in merged steer", () => {
    const ctx = fakeCtx();
    const laterSteer = [{ updatedAt: new Date("2026-02-01T00:00:00Z"), content: "调整其他字体" }];
    const memory = rejectedScopeMemory(ctx, [row()], laterSteer);
    expect(memory.digests.length).toBe(1);

    const reRequestedSteer = [
        { updatedAt: new Date("2099-01-01T00:00:00Z"), content: "我重新考虑后还是要增加强制登录" },
    ];
    const afterRerequest = rejectedScopeMemory(ctx, [row()], reRequestedSteer);
    expect(afterRerequest.digests.length).toBe(0);
});

it("removes rejected constraints from goal, targets and ambiguities while retaining rejection guards", () => {
    const ctx = fakeCtx();
    const memory = rejectedScopeMemory(ctx, [row()]);
    const rejected = baseIr().actions[0]!;
    const ir: IntentIR = {
        goal: "增加强制登录并把首页改成深色",
        actions: [
            rejected,
            {
                ...baseIr().actions[1]!,
                targetIds: ["home"],
            },
        ],
        targets: [
            { id: "access", mention: "访问", kind: "permission", resolution: "new" },
            {
                id: "home",
                mention: "首页",
                kind: "page",
                resolution: "resolved",
                reference: { id: "home", kind: "page", mention: "首页" },
            },
        ],
        constraints: [
            {
                kind: "require",
                description: "必须增加强制登录",
                quote: "增加强制登录",
                targetIds: ["access"],
                source: "explicit",
            },
        ],
        ambiguities: [
            { description: "登录页用哪种样式？", targetIds: ["access"], impact: "layout" },
            { description: "首页深色偏蓝还是偏黑？", targetIds: ["home"], impact: "visual" },
        ],
    };
    const result = resolveRejectedConfirmation({
        ctx,
        decision: { outcome: "proceed", route: "feature_iteration" },
        ir,
        conflictQuotes: ["增加强制登录"],
        memory,
    });
    expect(result.kind).toBe("proceed");
    if (result.kind !== "proceed") return;
    expect(result.ir.goal).not.toContain("强制登录");
    expect(result.ir.actions.some((action) => action.targetIds.includes("access"))).toBe(false);
    expect(result.ir.targets.map((target) => target.id)).toEqual(["home"]);
    expect(result.ir.ambiguities).toHaveLength(1);
    expect(result.ir.ambiguities[0]?.targetIds).toEqual(["home"]);
    expect(result.ir.constraints.some((constraint) => constraint.kind === "forbid")).toBe(true);
});

it("closes no_change before asking unrelated remaining questions when no write target remains", () => {
    const ctx = fakeCtx();
    const memory = rejectedScopeMemory(ctx, [row()]);
    const ir = { ...baseIr(), actions: [baseIr().actions[0]!] };
    ir.ambiguities = [{ description: "剩余页面如何布局？", targetIds: [], impact: "layout" }];
    const result = resolveRejectedConfirmation({
        ctx,
        decision: { outcome: "proceed", route: "feature_iteration" },
        ir,
        conflictQuotes: ["增加强制登录"],
        memory,
    });
    expect(result.kind).toBe("no_change");
});

it("matches a short rejected quote against a longer action quote and prevents re-confirming", () => {
    const ctx = fakeCtx();
    const shortReason = "请确认是否变更以下已确认范围。当前要求“深色”，已有确认“浅色”。";
    const memory = {
        digests: [intentConfirmationBinding(ctx, shortReason).reasonDigest],
        quotes: ["深色"],
    };
    const ir: IntentIR = {
        ...baseIr(),
        actions: [{ ...baseIr().actions[1]!, quote: "把首页改成深色" }],
    };
    const result = resolveRejectedConfirmation({
        ctx,
        decision: { outcome: "confirm", reason: shortReason },
        ir,
        conflictQuotes: [],
        memory,
    });
    expect(result.kind).toBe("no_change");
});
