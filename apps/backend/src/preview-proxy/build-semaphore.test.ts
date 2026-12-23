import { describe, expect, it } from "vite-plus/test";
import { BuildSemaphore } from "./build-semaphore.js";

describe("BuildSemaphore", () => {
    it("rejects non-positive or non-integer limits", () => {
        expect(() => new BuildSemaphore(0)).toThrow();
        expect(() => new BuildSemaphore(1.5)).toThrow();
    });

    it("hands permits in FIFO order without exceeding the limit", async () => {
        const sem = new BuildSemaphore(1);
        const order: string[] = [];
        const r1 = await sem.acquire();
        const p2 = sem.acquire().then((r) => {
            order.push("second");
            r();
        });
        const p3 = sem.acquire().then((r) => {
            order.push("third");
            r();
        });
        expect(order).toEqual([]);
        r1();
        await Promise.all([p2, p3]);
        expect(order).toEqual(["second", "third"]);
    });

    it("ignores repeated release calls and keeps capacity accurate", async () => {
        const sem = new BuildSemaphore(2);
        const r1 = await sem.acquire();
        const r2 = await sem.acquire();
        let entered = false;
        const pending = sem.acquire().then((r) => {
            entered = true;
            return r;
        });
        r1();
        r1();
        r2();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(entered).toBe(true);
        const r3 = await pending;
        r3();
        r3();
        const r4 = await sem.acquire();
        r4();
    });
});
