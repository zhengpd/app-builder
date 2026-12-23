import { describe, expect, it } from "vite-plus/test";
import enPreview from "../../../i18n/locales/en-US/preview.json";
import zhPreview from "../../../i18n/locales/zh-CN/preview.json";
import { previewBannerModel } from "./preview-status-model.js";

describe("previewBannerModel", () => {
    it("unifies sleeping and starting into one starting label with duration hint", () => {
        for (const status of ["sleeping", "starting"]) {
            expect(previewBannerModel(status, false, zhPreview)).toEqual({
                kind: "loading",
                label: "预览启动中",
                hint: zhPreview.stateStartingHint,
            });
        }
        expect(JSON.stringify(previewBannerModel("sleeping", false, enPreview))).not.toContain(
            "sleeping",
        );
    });

    it("keeps ready and unknown statuses without a banner", () => {
        expect(previewBannerModel("ready", false, zhPreview)).toEqual({ kind: "hidden" });
        expect(previewBannerModel(undefined, false, zhPreview)).toEqual({ kind: "hidden" });
    });

    it("shows failed recovery hint and retry without mapping revoked to failure", () => {
        expect(previewBannerModel("failed", false, zhPreview)).toEqual({
            kind: "failed",
            title: "预览启动失败",
            hint: zhPreview.failedRetryHint,
            canRetry: true,
        });
        expect(previewBannerModel("revoked", false, zhPreview)).toEqual({
            kind: "revoked",
            title: "预览已失效，无法继续访问",
        });
    });

    it("separates auto-refreshing ticket from manual expired retry", () => {
        expect(previewBannerModel("expired", false, zhPreview)).toEqual({
            kind: "loading",
            label: "正在刷新预览票据…",
        });
        expect(previewBannerModel("expired", true, zhPreview)).toEqual({
            kind: "expiredAction",
            title: "预览票据已过期",
            canRetry: true,
        });
    });
});
