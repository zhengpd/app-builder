import { describe, expect, it } from "vite-plus/test";
import { codeTreeCandidateId, selectQualityVersion } from "./version-queries.js";

describe("codeTreeCandidateId", () => {
    it("suppresses candidate code-tree id when operation candidate has no committed tree", () => {
        expect(
            codeTreeCandidateId({
                latestCandidateId: "cand-failed",
                latestCandidateTreeAvailable: false,
            }),
        ).toBeNull();
        expect(codeTreeCandidateId(null)).toBeNull();
        expect(codeTreeCandidateId(undefined)).toBeNull();
    });

    it("keeps candidate id when tree is available or field omitted by older backend", () => {
        expect(
            codeTreeCandidateId({
                latestCandidateId: "cand-ok",
                latestCandidateTreeAvailable: true,
            }),
        ).toBe("cand-ok");
        expect(codeTreeCandidateId({ latestCandidateId: "cand-old" })).toBe("cand-old");
        expect(codeTreeCandidateId({ latestCandidateId: null })).toBeNull();
    });
});

describe("selectQualityVersion", () => {
    const committed = { kind: "version" as const, id: "v1" };
    it("uses an explicit failure-card target even when code tree is unavailable", () => {
        expect(
            codeTreeCandidateId({
                latestCandidateId: "c-failed",
                latestCandidateTreeAvailable: false,
            }),
        ).toBeNull();
        expect(
            selectQualityVersion({
                override: { kind: "candidate", id: "c-failed" },
                fallback: committed,
            }),
        ).toEqual({ kind: "candidate", id: "c-failed" });
    });
    it("defaults to viewed or current version instead of hijacking with latest candidate", () => {
        expect(selectQualityVersion({ fallback: committed })).toEqual(committed);
        expect(selectQualityVersion({ viewedVersionId: "v9", fallback: committed })).toEqual({
            kind: "version",
            id: "v9",
        });
    });
});
