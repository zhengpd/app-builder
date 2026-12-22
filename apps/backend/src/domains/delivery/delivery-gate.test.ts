import { describe, expect, it } from "vite-plus/test";
import { evaluateMergeApprovalGate, evaluateVerificationVerdict } from "./delivery-gate-service.js";

describe("delivery verification verdict and merge approval gate", () => {
    it("passes verdict only when execution completed and all blocking checks passed", () => {
        expect(
            evaluateVerificationVerdict("completed", [
                { severity: "blocking", outcome: "passed" },
                { severity: "warning", outcome: "failed" },
            ]),
        ).toBe("passed");
        expect(
            evaluateVerificationVerdict("completed", [{ severity: "blocking", outcome: "failed" }]),
        ).toBe("failed");
        expect(
            evaluateVerificationVerdict("timed_out", [{ severity: "blocking", outcome: "passed" }]),
        ).toBe("inconclusive");
    });

    it("enforces one-way public confirmation latch and blocks unassessed impact", () => {
        expect(() =>
            evaluateMergeApprovalGate({
                impactLevel: "unassessed",
                hasActivePublicShare: false,
                hadPublicConfirmationGate: false,
            }),
        ).toThrow();

        // Once entered public confirmation gate, revoking share cannot revert to auto-commit
        const afterRevoke = evaluateMergeApprovalGate({
            impactLevel: "low",
            hasActivePublicShare: false,
            hadPublicConfirmationGate: true,
        });
        expect(afterRevoke.requiresConfirmation).toBe(true);
        expect(afterRevoke.nextHadPublicGate).toBe(true);
    });
});
