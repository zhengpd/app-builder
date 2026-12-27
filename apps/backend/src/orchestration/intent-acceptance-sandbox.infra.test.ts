import { expect, it } from "vite-plus/test";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { generateFullstackTemplateFiles } from "../infrastructure/sandbox/template-scaffold.js";
import { runBuildAndVerify } from "./build-verifier.js";
import { runBehaviorAcceptance } from "./intent/acceptance.js";

const ROUTES = `import type { FastifyInstance } from "fastify";
import { sqlite } from "../../database/client.js";
export async function registerAppRoutes(app: FastifyInstance): Promise<void> {
    app.post("/api/accept-items", async (request) => {
        const name = String((request.body as { name?: string }).name ?? "");
        sqlite.prepare("INSERT INTO accept_items (id, name) VALUES (?, ?)").run("item-1", name);
        return { ok: true };
    });
    app.get("/api/accept-items", async () => ({ rows: sqlite.prepare("SELECT name FROM accept_items WHERE id = 'item-1'").all() }));
}
`;

const CUSTOM_SCRIPT = [
    'import assert from "node:assert/strict";',
    "const base = process.env.AB_VERIFY_BASE_URL;",
    'const created = await fetch(`${base}/api/accept-items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "written-in-sandbox" }) });',
    "assert.equal(created.status, 200);",
    "const listed = await (await fetch(`${base}/api/accept-items`)).json();",
    'assert.deepStrictEqual(listed, { rows: [{ name: "written-in-sandbox" }] });',
].join("\n");

it("real sandbox migrates a clean DB and verifies business writes, reads and asset guards", async () => {
    const provider = new LocalDockerSandboxProvider();
    const sandbox = await provider.provision({
        name: `acceptance-${Date.now()}`,
        image: "app-builder/sandbox-base:v1",
        kind: "build",
    });
    try {
        const files = generateFullstackTemplateFiles({
            projectName: "Acceptance",
            authEnabled: false,
        }).map((file) => ({ path: file.path, content: file.content }));
        files.push(
            {
                path: "src/database/migrations/0000_accept.sql",
                content:
                    "CREATE TABLE `accept_items` (`id` text PRIMARY KEY NOT NULL, `name` text NOT NULL);",
            },
            {
                path: "src/database/migrations/meta/_journal.json",
                content: JSON.stringify({
                    version: "5",
                    dialect: "sqlite",
                    entries: [
                        {
                            idx: 0,
                            version: "6",
                            when: 1700000000000,
                            tag: "0000_accept",
                            breakpoints: true,
                        },
                    ],
                }),
            },
        );
        await provider.writeFiles!(
            sandbox.id,
            files.map((file) => ({
                path: `/workspace/${file.path}`,
                content: file.content,
            })),
        );
        await provider.writeFiles!(sandbox.id, [
            { path: "/workspace/src/server/routes/index.ts", content: ROUTES },
        ]);
        await provider.exec(
            sandbox.id,
            ["sh", "-c", "ln -s /opt/ab-template/node_modules node_modules"],
            { cwd: "/workspace" },
        );
        const built = await runBuildAndVerify(provider, sandbox.id);
        expect(built.ok, built.errorSummary).toBe(true);
        const accepted = await runBehaviorAcceptance({
            provider,
            sandboxId: sandbox.id,
            workspaceRoot: "/workspace",
            customScript: CUSTOM_SCRIPT,
        });
        expect(accepted.ok, accepted.errorSummary).toBe(true);
        const mustFail = await runBehaviorAcceptance({
            provider,
            sandboxId: sandbox.id,
            workspaceRoot: "/workspace",
            customScript: CUSTOM_SCRIPT.replace('"written-in-sandbox"', '"wrong-value"'),
        });
        expect(mustFail.ok).toBe(false);
        expect(mustFail.failedStage).toBe("health");

        const indexPath = "/workspace/dist/web/index.html";
        await provider.writeFiles!(sandbox.id, [
            {
                path: indexPath,
                content:
                    '<!doctype html><html><body><script type="module" src="/missing-asset.js"></script></body></html>',
            },
        ]);
        const fakeAsset = await runBehaviorAcceptance({
            provider,
            sandboxId: sandbox.id,
            workspaceRoot: "/workspace",
        });
        expect(fakeAsset.ok).toBe(false);

        await provider.writeFiles!(sandbox.id, [
            {
                path: indexPath,
                content:
                    '<!doctype html><html><body><script type="module" src="https://example.com/external.js"></script></body></html>',
            },
        ]);
        const external = await runBehaviorAcceptance({
            provider,
            sandboxId: sandbox.id,
            workspaceRoot: "/workspace",
        });
        expect(external.ok).toBe(false);
    } finally {
        await provider.terminate(sandbox.id);
    }
}, 240_000);
