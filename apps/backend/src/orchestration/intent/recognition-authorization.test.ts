import { describe, expect, it } from "vite-plus/test";
import { recognizeIntent, type IntentCandidate, type IntentInput } from "./recognition.js";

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

describe("plan-2 authorization counterexamples", () => {
    it.each([
        ["不增加搜索", "add", "增加搜索"],
        ["增加搜索是不允许的", "add", "增加搜索"],
        ["列表显示红色", "remove", "列表"],
        ["首页标题很好看", "modify", "首页标题"],
        ["首页标题很好看", "add", "首页标题"],
    ] as const)("does not authorize %s as %s", async (message, kind, quote) => {
        const result = await recognizeIntent(input(message), {
            interpret: async () => candidate(kind, quote),
            resolveTarget: async () => [{ id: "resolved-list", kind: "element", mention: "列表" }],
        });
        expect(result.decision.outcome).not.toBe("proceed");
    });

    it("does not authorize remove when only the target resolved", async () => {
        const proposed = candidate("remove", "列表");
        proposed.actions[0]!.targetIds = ["list"];
        proposed.targets = [
            { id: "list", kind: "element", mention: "列表", expectation: "existing" },
        ];
        const result = await recognizeIntent(input("列表显示红色"), {
            interpret: async () => proposed,
            resolveTarget: async () => [{ id: "list-source", kind: "element", mention: "列表" }],
        });
        expect(result.decision.outcome).not.toBe("proceed");
    });

    it("clarifies bare write verbs after a consultation", async () => {
        const result = await recognizeIntent(input("数据如何保存？改成蓝色。"), {
            interpret: async () => candidate("explain", "数据如何保存"),
        });
        expect(result.decision.outcome).not.toBe("proceed");
    });

    it("clarifies ownership with history unresolved and accepts a matching answer", async () => {
        for (const message of ["只能看自己创建的任务", "只有管理员能查看任务"]) {
            const unresolved = await recognizeIntent(input(message), {
                interpret: async () => candidate("modify", message),
            });
            expect(unresolved.decision.outcome).toBe("clarify");
            const answered = await recognizeIntent(
                input(message, {
                    evidence: [
                        {
                            kind: "clarification",
                            question: "历史数据归属如何处理？",
                            answer: "历史任务归属各自创建者并保留。",
                            text: "历史任务归属各自创建者并保留。",
                        },
                    ],
                }),
                { interpret: async () => candidate("modify", message) },
            );
            expect(answered.decision.outcome).toBe("proceed");
        }
    });

    it("does not discard a valid action when an unrelated noncritical item is invalid", async () => {
        const valid = candidate("modify", "把首页标题改为工作台");
        valid.targets.push({
            id: "bad target id",
            kind: "element",
            mention: "不存在的元素",
            expectation: "existing",
        });
        const result = await recognizeIntent(input("把首页标题改为工作台"), {
            interpret: async () => valid,
        });
        expect(result.ir.actions).toHaveLength(1);
        expect(result.decision.outcome).toBe("proceed");
    });

    it("never lets remove proceed on an unresolved or new-only target", async () => {
        const proposed = candidate("remove", "删除");
        proposed.actions[0]!.targetIds = ["t"];
        proposed.targets = [{ id: "t", kind: "feature", mention: "新列表", expectation: "new" }];
        const result = await recognizeIntent(input("删除那个新列表"), {
            interpret: async () => proposed,
        });
        expect(result.ir.targets[0]?.resolution).toBe("new");
        expect(result.decision.outcome).toBe("clarify");
    });

    it.each([
        ["modify", "preset"],
        ["add", "address"],
        ["modify", "requirement"],
    ] as const)("rejects substring-only predicate evidence %s %s", async (kind, quote) => {
        const result = await recognizeIntent(input(quote), {
            interpret: async () => candidate(kind, quote),
        });
        expect(result.decision.outcome).not.toBe("proceed");
    });

    it("keeps word-bounded English write commands working", async () => {
        const result = await recognizeIntent(input("Add search"), {
            interpret: async () => candidate("add", "Add search"),
        });
        expect(result.decision.outcome).toBe("proceed");
    });

    it("never routes an empty salvaged action list to explain_only", async () => {
        const result = await recognizeIntent(input("请告诉我任务存储原理"), {
            interpret: async () => candidate("explain", "不存在的引文"),
        });
        expect(result.ir.actions).toEqual([]);
        expect(result.decision.outcome).toBe("clarify");
    });

    it("never proceeds partially when a write clause is dropped", async () => {
        const proposed = candidate("add", "增加搜索");
        proposed.actions.push({
            kind: "modify",
            description: "把首页标题改为工作台",
            quote: "把首页标题改为工作台",
            source: "explicit",
            targetIds: [],
        });
        const result = await recognizeIntent(input("不增加搜索，把首页标题改为工作台"), {
            interpret: async () => proposed,
        });
        expect(result.decision.outcome).toBe("clarify");
    });

    it("treats noncritical layout ambiguity as non-blocking for a resolved edit", async () => {
        const message = "把首页标题改为工作台";
        const proposed = candidate("modify", message);
        proposed.targets = [
            { id: "title", kind: "element", mention: "首页标题", expectation: "existing" },
        ];
        proposed.actions[0]!.targetIds = ["title"];
        proposed.ambiguities = [
            { description: "标题使用紧凑还是宽松行距？", targetIds: ["title"], impact: "layout" },
        ];
        const result = await recognizeIntent(input(message), {
            interpret: async () => proposed,
            resolveTarget: async () => [
                { id: "title-source", kind: "element", mention: "首页标题" },
            ],
        });
        expect(result.decision.outcome).toBe("proceed");
    });
});
