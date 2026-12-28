import { describe, expect, it } from "vite-plus/test";
import {
    isDesignApprovalRequest,
    isDesignPreviewRequest,
    isDesignRevisionRequest,
} from "./design-intent.js";

describe("design-intent rules", () => {
    it("detects explicit design preview requests in Chinese and English", () => {
        expect(isDesignPreviewRequest("先出一个设计图我看看")).toBe(true);
        expect(isDesignPreviewRequest("再出一版设计图我看看")).toBe(true);
        expect(isDesignPreviewRequest("帮我做一个任务看板，先画一个设计稿我看看")).toBe(true);
        expect(isDesignPreviewRequest("Show me a UI design preview first")).toBe(true);
        expect(isDesignPreviewRequest("generate a mockup first")).toBe(true);
    });

    it("excludes ordinary build, post-delivery code edits, and consultation queries", () => {
        expect(isDesignPreviewRequest("帮我做一个任务看板")).toBe(false);
        expect(isDesignPreviewRequest("设计图存在哪里？")).toBe(false);
        expect(isDesignPreviewRequest("做一个咖啡店官网，配几张咖啡图")).toBe(false);
        expect(isDesignPreviewRequest("Create a design system app with color tokens")).toBe(false);
        expect(isDesignPreviewRequest("Make a design portfolio website")).toBe(false);
        expect(isDesignPreviewRequest("Create a prototype dashboard")).toBe(false);
        expect(isDesignRevisionRequest("首页的卡片样式不够好，把阴影调浅一点", true)).toBe(false);
        expect(isDesignApprovalRequest("好的，做一个用户设置页面", true)).toBe(false);
        expect(isDesignApprovalRequest("可以，实现暗黑模式", true)).toBe(false);
    });

    it("detects design revision requests only when a prior design exists", () => {
        expect(isDesignRevisionRequest("不够好，重新设计", false)).toBe(false);
        expect(isDesignRevisionRequest("不够好，重新设计", true)).toBe(true);
        expect(isDesignRevisionRequest("太暗了，换个浅色极简风格重画一版", true)).toBe(true);
        expect(isDesignRevisionRequest("Not good enough, redesign in light mode", true)).toBe(true);
    });

    it("detects design approval requests only when a prior design exists and does not conflict with revision", () => {
        expect(isDesignApprovalRequest("可以，按这个实现", false)).toBe(false);
        expect(isDesignApprovalRequest("可以，按这个实现", true)).toBe(true);
        expect(isDesignApprovalRequest("按这版设计图开发吧", true)).toBe(true);
        expect(isDesignApprovalRequest("Looks good, implement this design", true)).toBe(true);
        expect(isDesignApprovalRequest("不够好，重新设计", true)).toBe(false);
    });
});
