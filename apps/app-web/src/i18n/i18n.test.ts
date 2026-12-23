import { describe, expect, it } from "vite-plus/test";
import { allErrorCodes } from "@app-builder/contracts";
import { enUS, zhCN } from "./index.js";

describe("app-web i18n dictionaries", () => {
    it("maintains 100% key parity across all 8 namespaces", () => {
        const zhNamespaces = Object.keys(zhCN).sort();
        const enNamespaces = Object.keys(enUS).sort();
        expect(enNamespaces).toEqual(zhNamespaces);
        expect(zhNamespaces).toHaveLength(8);

        for (const ns of zhNamespaces as Array<keyof typeof zhCN>) {
            const zhKeys = Object.keys(zhCN[ns]).sort();
            const enKeys = Object.keys(enUS[ns]).sort();
            expect(enKeys).toEqual(zhKeys);

            for (const key of zhKeys) {
                const zhVal = (zhCN[ns] as Record<string, string>)[key];
                const enVal = (enUS[ns] as Record<string, string>)[key];
                expect(zhVal?.trim().length).toBeGreaterThan(0);
                expect(enVal?.trim().length).toBeGreaterThan(0);
            }
        }
    });

    it("covers every contract error code in both zh-CN and en-US", () => {
        for (const code of allErrorCodes) {
            expect(zhCN.errors[code]).toBeTruthy();
            expect(enUS.errors[code]).toBeTruthy();
        }
    });
});

describe("failure wording without previous version", () => {
    it("does not claim a previous version was preserved for repair exhaustion", () => {
        expect(zhCN.errors.REPAIR_BUDGET_EXHAUSTED).not.toContain("上一可用版本");
        expect(enUS.errors.REPAIR_BUDGET_EXHAUSTED).not.toContain("Previous version");
    });
});
