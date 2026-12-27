import { expect, it } from "vite-plus/test";
import { buildEffectiveMessage } from "./effective-input.js";

it("keeps initial text and merged steers complete and ordered", () => {
    expect(buildEffectiveMessage("把提交按钮改成红色", ["改成蓝色", "保留图标"])).toBe(
        "把提交按钮改成红色\n改成蓝色\n保留图标",
    );
});

it("never truncates instructions even when the combined text is oversized", () => {
    const initial = `初${"原".repeat(18_899)}不要增加登录`;
    const steers = ["补".repeat(1_400), "早期保留约束", "最后一条"];
    const text = buildEffectiveMessage(initial, steers);
    expect(text).toContain("不要增加登录");
    expect(text).toContain("早期保留约束");
    expect(text).toContain("最后一条");
    expect(text.length).toBeGreaterThan(20_000);
});

it("keeps early short steers after an oversized middle steer", () => {
    const text = buildEffectiveMessage("初始请求", ["早期保留约束", "中".repeat(990), "最后一条"]);
    expect(text).toBe("初始请求\n早期保留约束\n" + "中".repeat(990) + "\n最后一条");
});
