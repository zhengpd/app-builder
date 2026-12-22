import { createHmac } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import { InMemorySandboxProvider } from "../../infrastructure/sandbox/sandbox-provider.js";
import { generateFullstackTemplateFiles } from "../../infrastructure/sandbox/template-scaffold.js";
import {
    bootstrapAppAdmin,
    computeBootstrapSignature,
    resetAppAdmin,
} from "./app-admin-service.js";

interface MockDbFixture {
    selectQueue: unknown[][];
    insertedAuditRows: Array<Record<string, unknown>>;
    db: DatabaseExecutor;
}

function createMockDb(selectQueue: unknown[][]): MockDbFixture {
    const queue = [...selectQueue];
    const insertedAuditRows: Array<Record<string, unknown>> = [];
    const makeSelectChain = () => {
        const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            orderBy: () => chain,
            limit: () => {
                const promise = Promise.resolve(queue.shift() ?? []);
                return Object.assign(promise, { for: () => promise });
            },
        };
        return chain;
    };
    const tx = {
        select: () => makeSelectChain(),
        insert: () => ({
            values: (row: Record<string, unknown>) => {
                insertedAuditRows.push(row);
                return Promise.resolve();
            },
        }),
    };
    const db = {
        ...tx,
        transaction: async <T>(fn: (executor: unknown) => Promise<T>) => fn(tx),
    } as unknown as DatabaseExecutor;
    return { selectQueue: queue, insertedAuditRows, db };
}

const PROJECT_ROW = {
    id: 10n,
    publicId: "prj_test_1",
    workspaceId: 1n,
    status: "active",
    currentVersionId: null,
};

describe("app-admin runtime provisioning", () => {
    it("computes HMAC-SHA256 bootstrap signatures and delivers bootstrap-admin to active sandbox", async () => {
        const secret = "bootstrap-secret-32bytes-minimum!";
        const email = "admin@example.com";
        const expectedSig = createHmac("sha256", secret).update(email).digest("hex");
        expect(computeBootstrapSignature(email, secret)).toBe(expectedSig);

        const fixture = createMockDb([
            [PROJECT_ROW], // getOwnedProject
            [PROJECT_ROW], // readAdminState -> projects
            [], // readAdminState -> bootstrap audit
            [], // readAdminState -> reset audit
            [{ activeSandboxId: 77n }], // findActiveOwnerSandboxRef -> env
            [{ externalInstanceId: "sbx-ext-1" }], // findActiveOwnerSandboxRef -> sandboxes
        ]);

        const provider = new InMemorySandboxProvider();
        const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
        const fetchImpl: typeof fetch = async (input, init) => {
            requests.push({
                url: String(input),
                headers: (init?.headers ?? {}) as Record<string, string>,
                body: String(init?.body ?? ""),
            });
            return new Response(JSON.stringify({ created: true }), { status: 201 });
        };

        const result = await bootstrapAppAdmin(fixture.db, {
            workspaceId: 1n,
            userId: 2n,
            projectPublicId: "prj_test_1",
            email,
            password: "super-secret-password",
            credentialSecret: "cred-secret",
            runtimeDelivery: { sandboxProvider: provider, bootstrapSecret: secret, fetchImpl },
        });

        expect(result.provisioning).toBe("applied");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe(
            "http://127.0.0.1:3000/__mem/sbx-ext-1/__ab/internal/bootstrap-admin",
        );
        expect(requests[0]?.headers["x-ab-bootstrap-signature"]).toBe(expectedSig);
        expect(JSON.parse(requests[0]!.body)).toEqual({
            email,
            password: "super-secret-password",
        });
    });

    it("delivers signed reset-admin request to active sandbox and returns applied", async () => {
        const secret = "reset-secret-32bytes-minimum-val";
        const email = "owner@example.com";
        const expectedSig = createHmac("sha256", secret).update(email).digest("hex");

        const fixture = createMockDb([
            [PROJECT_ROW],
            [PROJECT_ROW],
            [{ metadata: { email }, createdAt: new Date() }],
            [],
            [{ activeSandboxId: 88n }],
            [{ externalInstanceId: "sbx-ext-2" }],
        ]);

        const provider = new InMemorySandboxProvider();
        const requests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
        const fetchImpl: typeof fetch = async (input, init) => {
            requests.push({
                url: String(input),
                headers: (init?.headers ?? {}) as Record<string, string>,
                body: String(init?.body ?? ""),
            });
            return new Response(JSON.stringify({ reset: true }), { status: 200 });
        };

        const result = await resetAppAdmin(fixture.db, {
            workspaceId: 1n,
            userId: 2n,
            projectPublicId: "prj_test_1",
            newPassword: "new-secret-password",
            credentialSecret: "cred-secret",
            runtimeDelivery: { sandboxProvider: provider, bootstrapSecret: secret, fetchImpl },
        });

        expect(result.provisioning).toBe("applied");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe(
            "http://127.0.0.1:3000/__mem/sbx-ext-2/__ab/internal/reset-admin",
        );
        expect(requests[0]?.headers["x-ab-bootstrap-signature"]).toBe(expectedSig);
        expect(JSON.parse(requests[0]!.body)).toEqual({
            email,
            password: "new-secret-password",
        });
    });

    it("falls back to pending_runtime when no active sandbox is attached or runtime returns error", async () => {
        const noSandbox = createMockDb([[PROJECT_ROW], [PROJECT_ROW], [], [], []]);
        let fetchCalled = false;
        const provider = new InMemorySandboxProvider();

        const pendingRes = await bootstrapAppAdmin(noSandbox.db, {
            workspaceId: 1n,
            userId: 2n,
            projectPublicId: "prj_test_1",
            email: "admin@example.com",
            password: "super-secret-password",
            credentialSecret: "cred-secret",
            runtimeDelivery: {
                sandboxProvider: provider,
                bootstrapSecret: "sec",
                fetchImpl: async () => {
                    fetchCalled = true;
                    return new Response("", { status: 200 });
                },
            },
        });
        expect(pendingRes.provisioning).toBe("pending_runtime");
        expect(fetchCalled).toBe(false);

        const failedRuntime = createMockDb([
            [PROJECT_ROW],
            [PROJECT_ROW],
            [],
            [],
            [{ activeSandboxId: 99n }],
            [{ externalInstanceId: "sbx-ext-3" }],
        ]);
        const failedRes = await bootstrapAppAdmin(failedRuntime.db, {
            workspaceId: 1n,
            userId: 2n,
            projectPublicId: "prj_test_1",
            email: "admin@example.com",
            password: "super-secret-password",
            credentialSecret: "cred-secret",
            runtimeDelivery: {
                sandboxProvider: provider,
                bootstrapSecret: "sec",
                fetchImpl: async () => new Response("bad_gateway", { status: 502 }),
            },
        });
        expect(failedRes.provisioning).toBe("pending_runtime");
        const auditMeta = failedRuntime.insertedAuditRows[0]?.metadata as Record<string, unknown>;
        expect(auditMeta.runtimeDeliveryError).toBe("runtime_http_502:bad_gateway");
    });

    it("scaffolds signed reset-admin and preview_share_demo-guarded demo-enter routes", () => {
        const files = generateFullstackTemplateFiles({
            projectName: "Demo App",
            authEnabled: true,
        });
        const serverSource = files.find((f) => f.path === "src/server/runtime/server.ts")?.content;
        expect(serverSource).toBeDefined();
        const resetIdx = serverSource!.indexOf("/__ab/internal/reset-admin");
        const demoIdx = serverSource!.indexOf("/__ab/internal/demo-enter");
        expect(resetIdx).toBeGreaterThan(-1);
        expect(demoIdx).toBeGreaterThan(resetIdx);
        expect(serverSource!.slice(resetIdx, demoIdx)).toContain(
            "verifyBootstrapSignature(body.email, sig)",
        );
        expect(serverSource!.slice(demoIdx)).toContain('appMode !== "preview_share_demo"');
    });
});
