import { describe, expect, it, vi } from "vite-plus/test";
import {
    recognizeIntent,
    type IntentCandidate,
    type IntentInput,
    type IntentReference,
} from "./recognition.js";
import {
    buildIntentModelRequest,
    createIntentInterpreter,
    parseIntentModelResult,
} from "./semantic-gateway.js";
import { ProviderRequestError, type ModelCompletionResult } from "../../agents/model-gateway.js";
import { AppError } from "../../domains/errors.js";

function input(message: string, rest: Partial<IntentInput> = {}): IntentInput {
    return { message, mode: "build", hasBaseVersion: true, ...rest };
}

function candidate(
    kind: IntentCandidate["actions"][number]["kind"],
    quote: string,
): IntentCandidate {
    return {
        goal: quote,
        actions: [{ kind, description: quote, quote, source: "explicit", targetIds: [] }],
        targets: [],
        constraints: [],
        ambiguities: [],
    };
}

describe("recognizeIntent", () => {
    it("uses no model for a precisely stated consultation in either mode", async () => {
        const interpret = vi.fn();
        for (const mode of ["plan", "build"] as const) {
            const result = await recognizeIntent(input("数据如何保存？", { mode }), { interpret });
            expect(result.decision).toEqual({ outcome: "proceed", route: "explain_only" });
            expect(result.ir.actions).toMatchObject([{ kind: "explain", source: "explicit" }]);
        }
        expect(interpret).not.toHaveBeenCalled();
    });

    it("uses no model for a literal selected color change, but requires verified locality", async () => {
        const interpret = vi.fn();
        const selected: IntentReference = {
            id: "save",
            mention: "保存按钮",
            kind: "element",
            selected: true,
        };
        for (const locality of ["isolated", "shared", "unknown"] as const) {
            const result = await recognizeIntent(
                input("把选中的按钮颜色改为 #8833aa", {
                    references: [{ ...selected, locality }],
                }),
                { interpret },
            );
            expect(result.decision).toEqual({
                outcome: "proceed",
                route: locality === "isolated" ? "micro_edit" : "feature_iteration",
            });
            expect(result.ir.targets).toMatchObject([{ reference: { id: "save", locality } }]);
        }
        const spacing = await recognizeIntent(
            input("把选中的按钮间距改为 16px", {
                references: [{ ...selected, locality: "isolated" }],
            }),
            { interpret },
        );
        expect(spacing.decision).toEqual({ outcome: "proceed", route: "feature_iteration" });
        expect(interpret).not.toHaveBeenCalled();
    });

    it("checks active scope for literal edits and does not demote their conflict to micro edit", async () => {
        const message = "把选中的按钮文案改为“提交”";
        const plan = "保存按钮必须保持原有文案。";
        const proposed = candidate("modify", message);
        proposed.actions[0]!.targetIds = ["selected"];
        proposed.targets = [
            { id: "selected", kind: "element", mention: "选中的按钮", expectation: "existing" },
        ];
        proposed.conflicts = [
            {
                description: "改动文案与已确认计划冲突",
                quote: message,
                evidenceIndex: 0,
                evidenceQuote: plan,
            },
        ];
        const interpret = vi.fn(async () => proposed);
        const result = await recognizeIntent(
            input(message, {
                references: [
                    {
                        id: "save",
                        mention: "保存按钮",
                        kind: "element",
                        selected: true,
                        locality: "isolated",
                    },
                ],
                evidence: [{ kind: "plan", text: plan }],
            }),
            { interpret },
        );
        expect(result.decision.outcome).toBe("confirm");
        expect(interpret).toHaveBeenCalledTimes(1);
    });

    it("does not treat an unrelated clarification as a decision about legacy ownership", async () => {
        const message = "每人只能看到自己的任务";
        const result = await recognizeIntent(
            input(message, {
                evidence: [{ kind: "clarification", text: "首页使用蓝色。" }],
            }),
            { interpret: async () => candidate("modify", message) },
        );
        expect(result.decision.outcome).toBe("clarify");
    });

    it("rejects a negated write even if the model cites an exact substring", async () => {
        const proposed = candidate("add", "增加登录");
        proposed.constraints.push({
            kind: "forbid",
            description: "不要增加登录",
            source: "explicit",
            quote: "不要增加登录",
            targetIds: [],
        });
        const interpret = vi.fn(async () => proposed);
        const result = await recognizeIntent(input("这个公开工具不要增加登录"), { interpret });
        expect(result.decision.outcome).toBe("clarify");
        expect(result.ir.actions).toEqual([]);
        expect(interpret).toHaveBeenCalledTimes(1);
    });

    it("rejects candidate-only references and dangling IDs", async () => {
        const proposed = candidate("remove", "删除那个列表");
        proposed.actions[0]!.targetIds = ["list"];
        for (const targets of [
            [],
            [
                {
                    id: "list",
                    kind: "element",
                    mention: "列表",
                    expectation: "existing",
                    reference: { id: "fake" },
                },
            ],
        ]) {
            const result = await recognizeIntent(input("删除那个列表"), {
                interpret: async () => ({ ...proposed, targets }),
            });
            expect(result.decision.outcome).toBe("clarify");
            expect(result.ir.targets).toEqual([]);
        }
    });

    it("won't treat an unbound historical target as safe to delete", async () => {
        const proposed = candidate("remove", "请删除列表");
        proposed.actions[0]!.targetIds = ["list"];
        proposed.targets = [
            { id: "list", kind: "element", mention: "列表", expectation: "existing" },
        ];
        const resolveTarget = vi.fn(async () => []);
        const result = await recognizeIntent(
            input("请删除列表", {
                evidence: [{ kind: "history", text: "历史版本有一个列表" }],
            }),
            { interpret: async () => proposed, resolveTarget },
        );
        expect(result.ir.targets).toMatchObject([{ resolution: "missing" }]);
        expect(result.decision.outcome).toBe("clarify");
        expect(resolveTarget).toHaveBeenCalledTimes(1);
    });

    it("does not accept a model conflict derived from a historical suggestion", async () => {
        const message = "改成必须登录才能访问";
        const prior = "早期讨论过公开访问";
        const proposed = candidate("modify", message);
        proposed.conflicts = [
            { description: "访问方式冲突", quote: message, evidenceIndex: 0, evidenceQuote: prior },
        ];
        const interpret = async () => proposed;
        const history = await recognizeIntent(
            input(message, { evidence: [{ kind: "history", text: prior }] }),
            { interpret },
        );
        expect(history.decision.outcome).toBe("clarify");
        const approvedPlan = input(message, { evidence: [{ kind: "plan", text: prior }] });
        const conflict = await recognizeIntent(approvedPlan, { interpret });
        expect(conflict.decision.outcome).toBe("confirm");
        const approval = vi.fn(() => true);
        const confirmed = await recognizeIntent(approvedPlan, {
            interpret,
            approvedConfirmation: approval,
        });
        expect(confirmed.decision).toEqual({ outcome: "proceed", route: "feature_iteration" });
        expect(approval).toHaveBeenCalledWith(expect.stringContaining(prior));
    });

    it("binds confirmation to every conflicting requirement and ignores prose variation", async () => {
        const message = "Require login for viewing and searching";
        const viewing = "Anyone may view tasks";
        const searching = "Anyone may search for tasks";
        const request = input(message, {
            evidence: [
                { kind: "requirement", text: viewing },
                { kind: "requirement", text: searching },
            ],
        });
        const proposed = candidate("modify", message);
        const conflicts = [
            {
                description: "Conflict 1",
                quote: "Require login for viewing",
                evidenceIndex: 0,
                evidenceQuote: viewing,
            },
            {
                description: "Conflict 2",
                quote: "Require login for viewing and searching",
                evidenceIndex: 1,
                evidenceQuote: searching,
            },
        ];
        const result = await recognizeIntent(request, {
            interpret: async () => ({ ...proposed, conflicts }),
        });
        expect(result.decision).toMatchObject({
            outcome: "confirm",
            reason: expect.stringContaining(searching),
        });
        const reason = result.decision.outcome === "confirm" && result.decision.reason;
        const approvedConfirmation = (current: string) => current === reason;
        const reversed = conflicts
            .map((conflict) => ({ ...conflict, description: "Rephrased" }))
            .reverse();
        const same = await recognizeIntent(request, {
            interpret: async () => ({ ...proposed, conflicts: reversed }),
            approvedConfirmation,
        });
        expect(same.decision.outcome).toBe("proceed");
        const partial = await recognizeIntent(request, {
            interpret: async () => ({ ...proposed, conflicts: reversed.slice(0, 1) }),
            approvedConfirmation,
        });
        expect(partial.decision.outcome).toBe("confirm");
    });

    it("discards a completion after aborting even when the interpreter returns", async () => {
        const abort = new AbortController();
        const interrupted = new Error("cancelled");
        const interpret = async () => {
            abort.abort(interrupted);
            return candidate("repair", "请修复这个问题");
        };
        await expect(
            recognizeIntent(input("请修复这个问题"), {
                interpret,
                signal: abort.signal,
            }),
        ).rejects.toBe(interrupted);
    });
});

describe("intent semantic gateway", () => {
    it("degrades provider outages while propagating the run budget guard", async () => {
        const unavailable = new ProviderRequestError({
            message: "Provider unavailable",
            retryable: false,
        });
        const budget = new AppError({
            statusCode: 422,
            code: "BUDGET_EXCEEDED",
            message: "Run budget exhausted",
            details: { reason: "RUN_COST_LIMIT" },
        });
        const complete = vi.fn().mockRejectedValueOnce(unavailable).mockRejectedValueOnce(budget);
        const abort = new AbortController();
        const scope = {
            ctx: { runSignal: abort.signal },
            gateway: { complete },
        } as unknown as Parameters<typeof createIntentInterpreter>[0];
        const interpret = createIntentInterpreter(scope);
        await expect(interpret(input("请核实权限"))).resolves.toBeNull();
        await expect(interpret(input("请核实权限"))).rejects.toBe(budget);
        expect(complete).toHaveBeenCalledTimes(2);
        expect(complete).toHaveBeenCalledWith(
            expect.objectContaining({
                purpose: "impactAnalysis",
                trackAttempt: expect.any(Function),
            }),
            abort.signal,
        );
    });

    it("passes bounded data labels and limits response to a complete no-tool JSON document", () => {
        const request = buildIntentModelRequest(
            input("请修改选中项", {
                references: [
                    {
                        id: "internal-ref",
                        kind: "element",
                        mention: "保存按钮",
                        locality: "isolated",
                    },
                ],
            }),
        );
        expect(request.purpose).toBe("impactAnalysis");
        expect(request.tools).toBeUndefined();
        expect(request.allowFallback).toBe(false);
        expect(JSON.stringify(request.messages)).toContain("保存按钮");
        expect(JSON.stringify(request.messages)).not.toContain("internal-ref");
        expect(JSON.stringify(request.messages)).not.toContain("isolated");
        const completion = {
            text: "{}",
            toolCalls: [],
            finishReason: "stop",
        } as unknown as ModelCompletionResult;
        expect(parseIntentModelResult(completion)).toEqual({});
        expect(parseIntentModelResult({ ...completion, finishReason: "length" })).toBeNull();
        expect(parseIntentModelResult({ ...completion, text: "```json {} ```" })).toBeNull();
    });
});

describe("review guards for explain_only and literal scope", () => {
    it("clarifies instead of routing to explain_only when explain action is inferred or write imperative", async () => {
        const inferredExplain: IntentCandidate = {
            ...candidate("explain", "数据如何保存？"),
            actions: [
                {
                    kind: "explain",
                    description: "explain storage",
                    source: "inferred",
                    targetIds: [],
                },
            ],
        };
        const inferredResult = await recognizeIntent(
            input("Explain how task records are persisted", {
                evidence: [{ kind: "requirement", text: "task storage" }],
            }),
            { interpret: async () => inferredExplain },
        );
        expect(inferredResult.decision.outcome).toBe("clarify");

        const imperativeResult = await recognizeIntent(
            input("修改首页标题为工作台", {
                evidence: [{ kind: "requirement", text: "homepage title" }],
            }),
            { interpret: async () => candidate("explain", "首页标题为工作台") },
        );
        expect(imperativeResult.decision.outcome).toBe("clarify");
    });

    it("rejects explicit write candidates whose quote sits inside a negated clause", async () => {
        const result = await recognizeIntent(input("我不想添加登录"), {
            interpret: async () => candidate("add", "添加登录"),
        });
        expect(result.decision.outcome).not.toBe("proceed");
    });
});

it("handles 12k-20k messages normally and blocks over-20k without a clarify loop", async () => {
    const longMessage = "Explain task storage rules in detail. ".repeat(450).slice(0, 14_000);
    const ok = await recognizeIntent(input(longMessage), {
        interpret: async () => candidate("explain", "Explain task storage rules"),
    });
    expect(ok.decision).toEqual({ outcome: "proceed", route: "explain_only" });

    const tooLong = await recognizeIntent(input("a".repeat(20_001)), {
        interpret: async () => {
            throw new Error("must not call model for over-limit message");
        },
    });
    expect(tooLong.decision.outcome).toBe("blocked");
});

describe("Phase C guard coverage", () => {
    it("blocks explicit negated writes across long clause insertions", async () => {
        const text = "请不要在首页顶部全局导航栏里面增加登录，保留搜索功能";
        const proposed: IntentCandidate = {
            goal: text,
            actions: [
                {
                    kind: "add",
                    description: "增加登录",
                    targetIds: [],
                    source: "explicit",
                    quote: "增加登录",
                },
            ],
            targets: [],
            constraints: [
                {
                    kind: "preserve",
                    description: "保留搜索功能",
                    targetIds: [],
                    source: "explicit",
                    quote: "保留搜索功能",
                },
            ],
            ambiguities: [],
        };
        const result = await recognizeIntent(input(text), { interpret: async () => proposed });
        expect(result.decision.outcome).not.toBe("proceed");
    });

    it("rejects bare noun quotes from interrogative clauses as explicit write actions", async () => {
        const result = await recognizeIntent(input("首页标题为什么变蓝了？"), {
            interpret: async () => candidate("modify", "首页标题"),
        });
        expect(result.decision.outcome).toBe("clarify");
    });

    it("clarifies embedded write requests even when model returns only explain", async () => {
        const en = await recognizeIntent(
            input("Explain how data is stored and change the login button to blue", {
                evidence: [{ kind: "requirement", text: "auth flow" }],
            }),
            { interpret: async () => candidate("explain", "data is stored") },
        );
        expect(en.decision).toEqual({
            outcome: "clarify",
            questions: en.decision.outcome === "clarify" ? en.decision.questions : [],
        });
        expect(en.decision.outcome).toBe("clarify");
        const zh = await recognizeIntent(input("数据怎么保存？顺便把标题改成蓝色"), {
            interpret: async () => candidate("explain", "数据怎么保存"),
        });
        expect(zh.decision.outcome).toBe("clarify");
    });

    it("routes literal selected static copy edits to micro_edit", async () => {
        const selected: IntentReference = {
            id: "save",
            mention: "保存按钮",
            kind: "element",
            selected: true,
            locality: "isolated",
        };
        const result = await recognizeIntent(
            input("把选中的按钮文案改为“Save”", { references: [selected] }),
            { interpret: vi.fn() },
        );
        expect(result.decision).toEqual({ outcome: "proceed", route: "micro_edit" });
    });
});

describe("closure guard regressions from review round 2", () => {
    it("treats 不是/并非 clauses as negated writes", async () => {
        const text = "不是要添加搜索，只是咨询一下";
        const result = await recognizeIntent(input(text), {
            interpret: async () => candidate("add", "添加搜索"),
        });
        expect(result.decision.outcome).not.toBe("proceed");
    });

    it("clarifies how-to interrogative sentences even when quote contains 改为", async () => {
        const result = await recognizeIntent(input("如何实现把按钮改为红色？"), {
            interpret: async () => candidate("modify", "把按钮改为红色"),
        });
        expect(result.decision.outcome).toBe("clarify");
    });

    it("catches colloquial embedded write hints (帮我加一下 / 能否加一下)", async () => {
        for (const text of ["数据怎么存？顺便帮我加一下导出", "数据怎么存？另外能否加一下搜索？"]) {
            const result = await recognizeIntent(input(text), {
                interpret: async () => candidate("explain", "数据怎么存"),
            });
            expect(result.decision.outcome).toBe("clarify");
        }
    });
});
