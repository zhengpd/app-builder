import { expect, it } from "vite-plus/test";
import { InMemorySandboxProvider } from "../../infrastructure/sandbox/sandbox-provider.js";
import { matchesSelectedEdit, verifyIntentScope } from "./verification.js";
import type { RuntimeIntent } from "./runtime.js";

const path = "src/web/App.tsx";
const intent: RuntimeIntent = {
    route: "micro_edit",
    visualEditRef: { sourceFile: path, line: 1, col: 7 },
    verifiedSourcePath: path,
    ir: {
        goal: "改成蓝色",
        actions: [
            {
                kind: "modify",
                description: "改色",
                source: "explicit",
                targetIds: [],
                quote: "改成蓝色",
            },
        ],
        targets: [],
        constraints: [],
        ambiguities: [],
    },
};
const before = '<main><button id="add">Add</button></main>';
const after = before.replace('id="add"', 'id="add" style={{color: "#00f"}}');

it("validates the selected opening tag without accepting a different target or side effect", () => {
    expect(matchesSelectedEdit(intent, before, after)).toBe(true);
    for (const change of [
        before,
        after.replace("#00f", "red"),
        after.replace("Add", "Remove"),
        after.replace("main", "main hidden"),
        after.replace('id="add"', 'id="other"'),
        after.replace('"#00f"', "getColor()"),
        after.replace("color:", 'display: "none", color:'),
        after.replace("style=", "onClick={reset} style="),
    ])
        expect(matchesSelectedEdit(intent, before, change)).toBe(false);
});

it("rejects writes outside the verified file even when the requested edit is correct", async () => {
    const provider = new InMemorySandboxProvider();
    const { id } = await provider.provision({ name: "scope", image: "memory", kind: "build" });
    const input = {
        provider,
        intent,
        sandboxId: id,
        workspaceRoot: "/workspace",
        baseFiles: [{ path, content: before }],
    };
    await provider.writeFiles!(id, [{ path: "/workspace/" + path, content: after }]);
    expect(await verifyIntentScope(input)).toBeUndefined();
    await provider.writeFiles!(id, [{ path: "/workspace/other.ts", content: "export {}" }]);
    expect(await verifyIntentScope(input)).toMatchObject({ ok: false });
});

it("validates pure static text replacement on the selected element and nothing else", () => {
    const copyIntent: RuntimeIntent = {
        ...intent,
        verifiedEditRequest: "把选中的按钮文案改为“Save”",
    };
    const textBefore = '<main><button id="add">Add</button></main>';
    const textAfter = '<main><button id="add">Save</button></main>';
    const copyRefIntent = {
        ...copyIntent,
        visualEditRef: { ...copyIntent.visualEditRef!, col: 7 },
    };
    expect(matchesSelectedEdit(copyRefIntent, textBefore, textAfter)).toBe(true);
    expect(matchesSelectedEdit(copyRefIntent, textBefore, textBefore.replace("Add", "Wrong"))).toBe(
        false,
    );
    expect(
        matchesSelectedEdit(copyRefIntent, textBefore, textAfter.replace('id="add"', 'id="other"')),
    ).toBe(false);
});
