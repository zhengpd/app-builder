import { describe, expect, it, vi } from "vite-plus/test";
import { filterLineageEffectiveMemories, type LineageMemoryRow } from "./lineage-helper.js";
import {
    computeMemoryTokenBudget,
    projectMemoriesForContext,
    selectMemoriesForIntent,
} from "./memory-projection.js";
import { canSupersedeMemory } from "./memory-service.js";
import { parseMemoryExtractionJson } from "../../orchestration/memory-extraction-job.js";
import { buildToolSchemas } from "../../orchestration/tool-schemas.js";
import { recognizeIntent } from "../../orchestration/intent/recognition.js";
import { redactSensitiveToolText } from "../../orchestration/tool-persistence.js";
import { describeToolAction } from "../../orchestration/loop-progress.js";

function makeMemory(overrides: Partial<LineageMemoryRow> & { id: bigint }): LineageMemoryRow {
    return {
        publicId: `mem_${overrides.id.toString()}`,
        versionId: null,
        category: "decision",
        sourceType: "model_inferred",
        sourceRef: {},
        content: `Memory content ${overrides.id.toString()}`,
        status: "active",
        supersededById: null,
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
        updatedAt: new Date("2026-12-01T00:00:00.000Z"),
        ...overrides,
    };
}

describe("Memory lineage filtering and Restore time-travel", () => {
    it("retains Pre-V1 root memories across lineages and resurrects memories superseded only in future versions", () => {
        const rootMem = makeMemory({ id: 1n, versionId: null, category: "auth_rule" });
        const v1Mem = makeMemory({
            id: 2n,
            versionId: 10n,
            status: "superseded",
            supersededById: 3n,
            content: "Single-user public kanban",
        });
        const v3Mem = makeMemory({
            id: 3n,
            versionId: 30n,
            status: "active",
            content: "Admin-only login required",
        });
        const userDisabled = makeMemory({
            id: 4n,
            versionId: 10n,
            status: "superseded",
            sourceRef: { disabledByUser: true },
            content: "Outdated rule disabled by user",
        });
        const rows = [rootMem, v1Mem, v3Mem, userDisabled];

        // At V3 lineage [30n, 20n, 10n]: root + v3Mem active; v1Mem hidden by v3Mem; userDisabled hidden.
        const atV3 = filterLineageEffectiveMemories(rows, [30n, 20n, 10n]);
        expect(atV3.map((r) => r.id)).toEqual([1n, 3n]);

        // Restored to V1 creating V4 lineage [40n, 10n]: v3Mem excluded, v1Mem resurrects, userDisabled stays hidden.
        const atRestoredV4 = filterLineageEffectiveMemories(rows, [40n, 10n]);
        expect(atRestoredV4.map((r) => r.id)).toEqual([1n, 2n]);
    });

    it("respects chained supersedes M1(V1) -> M2(V2) -> M3(V3) at intermediate V2 lineage", () => {
        const m1 = makeMemory({ id: 1n, versionId: 10n, status: "superseded", supersededById: 2n });
        const m2 = makeMemory({ id: 2n, versionId: 20n, status: "superseded", supersededById: 3n });
        const m3 = makeMemory({ id: 3n, versionId: 30n, status: "active" });

        expect(filterLineageEffectiveMemories([m1, m2, m3], [10n]).map((r) => r.id)).toEqual([1n]);
        expect(filterLineageEffectiveMemories([m1, m2, m3], [20n, 10n]).map((r) => r.id)).toEqual([
            2n,
        ]);
        expect(
            filterLineageEffectiveMemories([m1, m2, m3], [30n, 20n, 10n]).map((r) => r.id),
        ).toEqual([3n]);
    });

    it("supports superseding a resurrected memory on a restored branch via sourceRef.supersedesMemoryIds without affecting other branches", () => {
        const m1 = makeMemory({ id: 1n, versionId: 10n, status: "superseded", supersededById: 2n });
        const m2 = makeMemory({ id: 2n, versionId: 20n, status: "active" });
        const m4 = makeMemory({
            id: 4n,
            versionId: 40n,
            status: "active",
            sourceRef: { supersedesMemoryIds: ["1"] },
        });
        expect(filterLineageEffectiveMemories([m1, m2, m4], [40n, 10n]).map((r) => r.id)).toEqual([
            4n,
        ]);
        expect(filterLineageEffectiveMemories([m1, m2, m4], [20n, 10n]).map((r) => r.id)).toEqual([
            2n,
        ]);
    });
});

describe("Memory priority projection, budget, and supersede guards", () => {
    it("prioritizes auth_rule and user_explicit constraints and never drops them under tight budget", () => {
        const authRule = makeMemory({
            id: 1n,
            category: "auth_rule",
            sourceType: "user_explicit",
            content: "Only admins can invite members. ".repeat(15),
        });
        const summaries = Array.from({ length: 6 }, (_, i) =>
            makeMemory({
                id: BigInt(10 + i),
                category: "delivery_summary",
                sourceType: "operation",
                content: `Summary ${i} `.repeat(30),
                updatedAt: new Date(Date.UTC(2026, 11, 1 + i)),
            }),
        );
        const decisions = Array.from({ length: 15 }, (_, i) =>
            makeMemory({
                id: BigInt(30 + i),
                category: "decision",
                sourceType: "model_inferred",
                content: `Inferred decision ${i} `.repeat(15),
            }),
        );

        const projected = projectMemoriesForContext([...summaries, ...decisions, authRule], {
            maxTokens: 320,
        });
        expect(projected.selected[0]?.id).toBe(1n);
        expect(projected.overflowCount).toBeGreaterThan(0);
        const deliveryCount = projected.selected.filter(
            (m) => m.category === "delivery_summary",
        ).length;
        expect(deliveryCount).toBeLessThanOrEqual(3);
    });

    it("computes bounded token budgets and excludes delivery summaries from intent selection", () => {
        expect(computeMemoryTokenBudget(64_000)).toBe(2000);
        expect(computeMemoryTokenBudget(2_000)).toBe(400);

        const rows = [
            makeMemory({ id: 1n, category: "delivery_summary", sourceType: "operation" }),
            makeMemory({ id: 2n, category: "constraint", sourceType: "user_explicit" }),
            makeMemory({ id: 3n, category: "architecture", sourceType: "model_inferred" }),
        ];
        const intentRows = selectMemoriesForIntent(rows, 4);
        expect(intentRows.map((r) => r.id)).toEqual([2n, 3n]);
    });

    it("enforces conflict guard: model_inferred cannot supersede user_explicit", () => {
        expect(canSupersedeMemory("model_inferred", "user_explicit")).toBe(false);
        expect(canSupersedeMemory("model_inferred", "model_inferred")).toBe(true);
        expect(canSupersedeMemory("user_explicit", "user_explicit")).toBe(true);
        expect(canSupersedeMemory("user_explicit", "model_inferred")).toBe(true);
    });
});

describe("Memory extraction parsing, overflow tool gating, and intent confirmation boundary", () => {
    it("parses fenced extraction JSON and rejects malformed payloads", () => {
        const parsed = parseMemoryExtractionJson(
            '```json\n{"additions":[{"category":"auth_rule","content":"Admin only delete","supersedesPublicIds":["mem_old"]}]}\n```',
        );
        expect(parsed?.additions).toHaveLength(1);
        expect(parsed?.additions[0]?.category).toBe("auth_rule");
        expect(parseMemoryExtractionJson("not json at all")).toBeNull();
        expect(
            parseMemoryExtractionJson('{"additions":[{"category":"bogus","content":"x"}]}'),
        ).toBeNull();
    });

    it("exposes memory_query tool schema only when overflow flag is enabled", () => {
        const defaultTools = buildToolSchemas("build", "engineer").map((t) => t.name);
        const overflowTools = buildToolSchemas("build", "engineer", {
            includeMemoryQuery: true,
        }).map((t) => t.name);
        expect(defaultTools).not.toContain("memory_query");
        expect(overflowTools).toContain("memory_query");
    });

    it("bypasses literal fast-path when memory_explicit is present, honors memory_explicit, and keeps memory_inferred/summary non-confirmed", async () => {
        const interpretSpy = vi.fn(async () => ({
            goal: "增加搜索框功能",
            actions: [
                {
                    kind: "add",
                    description: "增加搜索框功能",
                    targetIds: ["t1"],
                    source: "explicit",
                    quote: "增加搜索框功能",
                },
            ],
            targets: [
                {
                    id: "t1",
                    mention: "搜索框",
                    kind: "feature",
                    expectation: "new",
                },
            ],
            constraints: [],
            ambiguities: [],
        }));
        const result = await recognizeIntent(
            {
                mode: "build",
                hasBaseVersion: true,
                message: "增加搜索框功能",
                references: [],
                evidence: [
                    { kind: "memory_explicit", text: "[auth_rule] 仅管理员可登录后台" },
                    { kind: "memory_inferred", text: "[architecture] 使用内存缓存" },
                    { kind: "summary", text: "之前讨论了看板配色" },
                ],
            },
            { interpret: interpretSpy },
        );
        expect(interpretSpy).toHaveBeenCalledTimes(1);
        const confirmedSources = result.ir.constraints
            .filter((c) => c.source === "confirmed")
            .map((c) => c.evidence?.kind);
        expect(confirmedSources).toContain("memory_explicit");
        expect(confirmedSources).not.toContain("memory_inferred");
        expect(confirmedSources).not.toContain("summary");

        // Conflict citing a non-confirmed memory_inferred entry must be rejected by conflictsAreValid
        const invalidConflict = await recognizeIntent(
            {
                mode: "build",
                hasBaseVersion: true,
                message: "改成直接查数据库",
                references: [],
                evidence: [{ kind: "memory_inferred", text: "[architecture] 使用内存缓存" }],
            },
            {
                interpret: async () => ({
                    goal: "改成直接查数据库",
                    actions: [
                        {
                            kind: "modify",
                            description: "改成直接查数据库",
                            targetIds: ["t1"],
                            source: "explicit",
                            quote: "改成直接查数据库",
                        },
                    ],
                    targets: [
                        { id: "t1", mention: "数据库", kind: "feature", expectation: "existing" },
                    ],
                    constraints: [],
                    ambiguities: [],
                    conflicts: [
                        {
                            description: "conflicts with inferred memory",
                            quote: "改成直接查数据库",
                            evidenceIndex: 0,
                            evidenceQuote: "使用内存缓存",
                        },
                    ],
                }),
            },
        );
        expect(invalidConflict.reasonCodes).toContain("interpretation_unavailable");
    });

    it("preserves designTokens while redacting credential URLs, JWTs, Chinese secrets, and maps memory_query step labels", () => {
        const redactedJson = redactSensitiveToolText(
            JSON.stringify({
                designTokens: { primary: "#2563eb", radius: "8px" },
                access_token: "super-secret-value",
            }),
        );
        expect(redactedJson).toContain("#2563eb");
        expect(redactedJson).not.toContain("super-secret-value");

        const redactedText = redactSensitiveToolText(
            "连接 postgres://admin:p@ssw0rd@db.internal:5432/app 密码：mySecret123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890",
        );
        expect(redactedText).not.toContain("p@ssw0rd");
        expect(redactedText).not.toContain("ssw0rd");
        expect(redactedText).not.toContain("mySecret123");
        expect(redactedText).not.toContain("eyJhbGciOiJIUzI1NiJ9");

        const call = { id: "c1", name: "memory_query", argumentsJson: "{}", parsedArguments: {} };
        expect(describeToolAction(call, "增加搜索")).toBe("检索项目约定");
        expect(describeToolAction(call, "Add search")).toBe("Searching project conventions");
    });
});
