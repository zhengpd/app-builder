import { expect, it } from "vite-plus/test";
import { evaluateInstructionScope, isSameButtonColorScope } from "./instruction-literal-scope.js";

it("requires explicit target for button color scope and rejects unsupported colors", () => {
    const original = "把提交按钮改成红色";
    expect(isSameButtonColorScope(original, "将提交按钮颜色改为蓝色")).toBe(true);
    expect(isSameButtonColorScope(original, "将删除按钮改为蓝色")).toBe(false);
    expect(isSameButtonColorScope(original, "将提交按钮改为黄色")).toBe(false);
    expect(isSameButtonColorScope(original, "改成蓝色")).toBe(false);
});

it("does not let bigram fallback bypass color whitelist or structural hiding", () => {
    const original = "把提交按钮改成红色";
    expect(
        evaluateInstructionScope({ original, merged: [], candidate: "把提交按钮改成黄色" }),
    ).toBe(false);
    expect(evaluateInstructionScope({ original, merged: [], candidate: "隐藏这个按钮" })).toBe(
        false,
    );
    expect(evaluateInstructionScope({ original, merged: [], candidate: "把退出按钮隐藏" })).toBe(
        false,
    );
});

it("avoids auto-merging ambiguous bare color pointers while allowing exact repeats", () => {
    expect(
        evaluateInstructionScope({
            original: "把提交按钮改成红色",
            merged: [],
            candidate: "改成蓝色",
        }),
    ).toBe(false);
    expect(
        evaluateInstructionScope({
            original: "把提交按钮改成红色",
            merged: [],
            candidate: "把提交按钮改成红色",
        }),
    ).toBe(true);
});

it("merges clearly related within-domain additions and rejects new sensitive domains", () => {
    expect(
        evaluateInstructionScope({
            original: "做一个任务管理看板，支持任务搜索和筛选",
            merged: [],
            candidate: "任务搜索增加筛选条件",
        }),
    ).toBe(true);
    expect(
        evaluateInstructionScope({
            original: "做一个任务管理看板，支持任务搜索",
            merged: [],
            candidate: "给所有人增加登录权限",
        }),
    ).toBe(false);
});
