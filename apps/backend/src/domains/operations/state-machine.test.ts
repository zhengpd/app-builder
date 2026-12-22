import { describe, expect, it } from "vite-plus/test";
import {
    canTransitionInteraction,
    canTransitionOperation,
    isTerminalOperationStatus,
} from "./state-machine.js";

describe("operation and interaction state machines", () => {
    it("allows interrupt/pause only on running build operations", () => {
        expect(canTransitionOperation("running", "pausing", "build")).toBe(true);
        expect(canTransitionOperation("running", "pausing", "plan")).toBe(false);
        expect(canTransitionOperation("running", "pausing", "restore")).toBe(false);
        expect(canTransitionOperation("pausing", "paused", "build")).toBe(true);
        expect(canTransitionOperation("paused", "preparing", "build")).toBe(true);
    });

    it("prevents reopening terminal operations", () => {
        expect(isTerminalOperationStatus("succeeded")).toBe(true);
        expect(isTerminalOperationStatus("failed")).toBe(true);
        expect(isTerminalOperationStatus("cancelled")).toBe(true);
        expect(isTerminalOperationStatus("paused")).toBe(false);

        expect(canTransitionOperation("succeeded", "running", "build")).toBe(false);
        expect(canTransitionOperation("failed", "queued", "build")).toBe(false);
        expect(canTransitionOperation("cancelled", "preparing", "build")).toBe(false);
    });

    it("restricts interaction transitions strictly from pending", () => {
        expect(canTransitionInteraction("pending", "answered")).toBe(true);
        expect(canTransitionInteraction("pending", "expired")).toBe(true);
        expect(canTransitionInteraction("answered", "rejected")).toBe(false);
        expect(canTransitionInteraction("expired", "answered")).toBe(false);
    });
});
