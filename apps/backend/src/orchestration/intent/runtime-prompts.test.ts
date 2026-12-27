import { expect, it } from "vite-plus/test";
import { intentRoleContext } from "./runtime-prompts.js";
import type { RuntimeIntent } from "./runtime.js";

it("keeps intentRoleContext valid JSON while preserving explicit preserve and forbid constraints", () => {
    const intent: RuntimeIntent = {
        route: "feature_iteration",
        visualEditRef: null,
        ir: {
            goal: "g".repeat(600),
            actions: Array.from({ length: 12 }, (_, index) => ({
                kind: "modify" as const,
                description: `action-${index}-${"a".repeat(590)}`,
                targetIds: [],
                source: "explicit" as const,
                quote: "q",
            })),
            targets: [],
            constraints: Array.from({ length: 16 }, (_, index) => ({
                kind: index < 4 ? ("forbid" as const) : ("require" as const),
                description:
                    index < 4 ? `explicit-guard-${index}-${"b".repeat(300)}` : `other-${index}`,
                targetIds: [],
                source: "explicit" as const,
            })),
            ambiguities: [],
        },
    };
    const context = intentRoleContext(intent, "engineer")!;
    const jsonLine = context.split("\n").at(-1)!;
    const parsed = JSON.parse(jsonLine) as { constraints: { description: string }[] };
    for (let index = 0; index < 4; index += 1) {
        expect(
            parsed.constraints.some(({ description }) =>
                description.startsWith(`explicit-guard-${index}`),
            ),
        ).toBe(true);
    }
});
