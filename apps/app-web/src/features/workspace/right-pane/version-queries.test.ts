import { describe, expect, it } from "vite-plus/test";
import { codeTreeCandidateId } from "./version-queries.js";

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
