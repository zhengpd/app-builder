import {
    TEMPLATE_ADMIN_USERS_PAGE_SOURCE,
    TEMPLATE_AUTH_CORE_SOURCE,
    TEMPLATE_AUTH_SCHEMA_SOURCE,
    TEMPLATE_DB_CLIENT_SOURCE,
    TEMPLATE_UPLOAD_GUARD_SOURCE,
    TEMPLATE_VITE_CONFIG_SOURCE,
} from "./template-files.js";

export const FULLSTACK_TEMPLATE_ID = "fullstack-ts-v1" as const;

export const UPLOAD_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const UPLOAD_MAX_ENV_BYTES = 200 * 1024 * 1024;

export const UPLOAD_ALLOWED_MIMES = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "application/pdf",
    "text/plain",
    "text/csv",
    "application/json",
] as const;

export const TEMPLATE_NPM_WHITELIST = [
    "react",
    "react-dom",
    "react-router-dom",
    "fastify",
    "@fastify/static",
    "@fastify/cookie",
    "@fastify/multipart",
    "drizzle-orm",
    "better-sqlite3",
    "zod",
    "lucide-react",
    "tailwindcss",
    "clsx",
    "tailwind-merge",
    "recharts",
    "date-fns",
    "@tanstack/react-table",
    "@dnd-kit/core",
    "@dnd-kit/sortable",
    "react-hook-form",
    "@hookform/resolvers",
    "zustand",
    "marked",
    "dompurify",
] as const;

export interface FullstackTemplateOptions {
    readonly projectName: string;
    readonly authEnabled: boolean;
}

export interface GeneratedTemplateFile {
    readonly path: string;
    readonly content: string;
    readonly locked: boolean;
}

function buildPackageJson(projectName: string): string {
    const safeName =
        projectName
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, "-")
            .replace(/^-+|-+$/g, "") || "generated-app";
    return JSON.stringify(
        {
            name: safeName,
            version: "0.1.0",
            private: true,
            type: "module",
            scripts: {
                build: "vite build && tsc -p tsconfig.json",
                typecheck: "tsc --noEmit",
                start: "node dist/server/runtime/server.js",
                "db:migrate": "drizzle-kit migrate",
            },
            dependencies: {
                "@fastify/cookie": "11.0.2",
                "@fastify/multipart": "9.0.3",
                "@fastify/static": "8.1.1",
                "better-sqlite3": "11.8.1",
                clsx: "2.1.1",
                "drizzle-orm": "0.41.0",
                fastify: "5.3.2",
                "lucide-react": "0.487.0",
                react: "19.1.0",
                "react-dom": "19.1.0",
                "react-router-dom": "7.5.0",
                "tailwind-merge": "3.2.0",
                tailwindcss: "4.1.3",
                zod: "3.24.2",
            },
            devDependencies: {
                "@tailwindcss/vite": "4.1.3",
                "@types/better-sqlite3": "7.6.13",
                "@types/node": "22.15.0",
                "@types/react": "19.1.0",
                "@types/react-dom": "19.1.0",
                "@vitejs/plugin-react": "4.5.0",
                "drizzle-kit": "0.30.6",
                typescript: "5.8.3",
                vite: "6.3.5",
            },
        },
        null,
        4,
    );
}

function buildAuthRoutesSnippet(): string {
    return `
app.post("/__ab/internal/bootstrap-admin", async (request, reply) => {
    if (appMode !== "preview_owner") {
        return reply.code(403).send({ error: "FORBIDDEN" });
    }
    const sig = String(request.headers["x-ab-bootstrap-signature"] ?? "");
    const body = request.body as { email?: string; password?: string };
    if (!body?.email || !body?.password || !verifyBootstrapSignature(body.email, sig)) {
        return reply.code(403).send({ error: "INVALID_SIGNATURE" });
    }
    const created = bootstrapFirstAdmin(body.email, body.password);
    return reply.code(created ? 201 : 409).send({ created });
});

app.post("/__ab/internal/reset-admin", async (request, reply) => {
    if (appMode !== "preview_owner") {
        return reply.code(403).send({ error: "FORBIDDEN" });
    }
    const sig = String(request.headers["x-ab-bootstrap-signature"] ?? "");
    const body = request.body as { email?: string; password?: string };
    if (!body?.email || !body?.password || !verifyBootstrapSignature(body.email, sig)) {
        return reply.code(403).send({ error: "INVALID_SIGNATURE" });
    }
    const reset = resetAdminPassword(body.email, body.password);
    return reply.code(reset ? 200 : 404).send({ reset });
});

app.post("/__ab/internal/demo-enter", async (_request, reply) => {
    if (appMode !== "preview_share_demo") {
        return reply.code(403).send({ error: "FORBIDDEN" });
    }
    return reply.code(200).send({ ok: true, mode: "preview_share_demo" });
});
`;
}

function buildServerSource(authEnabled: boolean): string {
    const authImport = authEnabled
        ? 'import { bootstrapFirstAdmin, resetAdminPassword, verifyBootstrapSignature } from "../auth/core.js";\n'
        : "";
    const authRoutes = authEnabled ? buildAuthRoutesSnippet() : "";

    return `import path from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyMultipart from "@fastify/multipart";
import { saveControlledUpload } from "../uploads/guard.js";
import { registerAppRoutes } from "../routes/index.js";
${authImport}
const startedAt = Date.now();
const appMode = process.env.APP_MODE ?? "standalone";
const dataDir = process.env.APP_DATA_DIR ?? "/data";

export const app = Fastify({ logger: true });

await app.register(fastifyMultipart, { limits: { fileSize: ${UPLOAD_MAX_FILE_BYTES} } });
await app.register(fastifyStatic, { root: path.resolve("dist/web"), prefix: "/" });

app.get("/__ab/health", async () => ({
    status: "ok",
    schema_version: "1",
    auth_enabled: ${String(authEnabled)},
    has_admin: false,
    mode: appMode,
    uptime_ms: Date.now() - startedAt,
}));

app.post("/api/uploads", async (request, reply) => {
    const file = await request.file();
    if (!file) return reply.code(400).send({ error: "NO_FILE" });
    const buffer = await file.toBuffer();
    const saved = await saveControlledUpload({ dataDir, buffer, declaredMime: file.mimetype });
    reply.header("X-Content-Type-Options", "nosniff");
    return saved;
});
${authRoutes}
await registerAppRoutes(app);

app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith("/api/") || request.url.startsWith("/__ab/")) {
        return reply.code(404).send({ error: "NOT_FOUND" });
    }
    return reply.sendFile("index.html");
});
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";
if (process.env.NODE_ENV !== "test") await app.listen({ port, host });
`;
}

function buildTsConfigJson(): string {
    return JSON.stringify(
        {
            compilerOptions: {
                target: "ES2022",
                module: "ESNext",
                moduleResolution: "Bundler",
                strict: true,
                skipLibCheck: true,
                jsx: "react-jsx",
                outDir: "dist",
            },
            include: ["src"],
        },
        null,
        4,
    );
}

function buildWebStarterFiles(projectName: string): GeneratedTemplateFile[] {
    return [
        {
            path: "index.html",
            content:
                '<!doctype html>\n<html lang="en">\n<head>\n' +
                '    <meta charset="UTF-8" />\n' +
                '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n' +
                `    <title>${projectName}</title>\n` +
                "</head>\n<body>\n" +
                '    <div id="root"></div>\n' +
                '    <script type="module" src="/src/web/main.tsx"></script>\n' +
                "</body>\n</html>\n",
            locked: false,
        },
        { path: "src/web/index.css", content: '@import "tailwindcss";\n', locked: false },
        {
            path: "src/web/App.tsx",
            content:
                'import React from "react";\n' +
                "export function App(): React.JSX.Element {\n" +
                '    return <main className="p-6"><h1>App Ready</h1></main>;\n' +
                "}\n",
            locked: false,
        },
        {
            path: "src/web/main.tsx",
            content:
                'import React from "react";\n' +
                'import { createRoot } from "react-dom/client";\n' +
                'import "./index.css";\n' +
                'import { App } from "./App.js";\n' +
                'createRoot(document.getElementById("root")!).render(<App />);\n',
            locked: false,
        },
    ];
}

function buildCoreTemplateFiles(options: FullstackTemplateOptions): GeneratedTemplateFile[] {
    return [
        { path: "package.json", content: buildPackageJson(options.projectName), locked: false },
        { path: "tsconfig.json", content: buildTsConfigJson(), locked: true },
        {
            path: "drizzle.config.ts",
            content:
                'import { defineConfig } from "drizzle-kit";\n' +
                'export default defineConfig({ dialect: "sqlite", schema: "./src/database/schema/*.ts", out: "./src/database/migrations", dbCredentials: { url: process.env.DATABASE_URL ?? "file:/data/app.db" } });\n',
            locked: true,
        },
        { path: "vite.config.ts", content: TEMPLATE_VITE_CONFIG_SOURCE, locked: true },
        { path: "src/database/client.ts", content: TEMPLATE_DB_CLIENT_SOURCE, locked: true },
        {
            path: "src/server/uploads/guard.ts",
            content: TEMPLATE_UPLOAD_GUARD_SOURCE,
            locked: true,
        },
        {
            path: "src/server/runtime/server.ts",
            content: buildServerSource(options.authEnabled),
            locked: true,
        },
        {
            path: "src/server/routes/index.ts",
            content:
                'import type { FastifyInstance } from "fastify";\n' +
                "export async function registerAppRoutes(app: FastifyInstance): Promise<void> {\n" +
                '    app.get("/api/ping", async () => ({ ok: true }));\n' +
                "}\n",
            locked: false,
        },
        ...buildWebStarterFiles(options.projectName),
    ];
}

function buildAuthTemplateFiles(): GeneratedTemplateFile[] {
    return [
        {
            path: "src/database/schema/_auth.ts",
            content: TEMPLATE_AUTH_SCHEMA_SOURCE,
            locked: true,
        },
        { path: "src/server/auth/core.ts", content: TEMPLATE_AUTH_CORE_SOURCE, locked: true },
        {
            path: "src/web/pages/_admin-users.tsx",
            content: TEMPLATE_ADMIN_USERS_PAGE_SOURCE,
            locked: true,
        },
        {
            path: "scripts/init-admin.ts",
            content:
                'import { bootstrapFirstAdmin } from "../src/server/auth/core.js";\n' +
                "const [email, password] = process.argv.slice(2);\n" +
                'if (!email || !password) throw new Error("Usage: init-admin <email> <password>");\n' +
                "bootstrapFirstAdmin(email, password);\n",
            locked: true,
        },
        {
            path: "scripts/reset-admin.ts",
            content:
                'import { resetAdminPassword } from "../src/server/auth/core.js";\n' +
                "const [email, password] = process.argv.slice(2);\n" +
                'if (!email || !password) throw new Error("Usage: reset-admin <email> <password>");\n' +
                "resetAdminPassword(email, password);\n",
            locked: true,
        },
    ];
}

export function generateFullstackTemplateFiles(
    options: FullstackTemplateOptions,
): GeneratedTemplateFile[] {
    const files = buildCoreTemplateFiles(options);
    if (options.authEnabled) {
        files.push(...buildAuthTemplateFiles());
    }
    return files;
}
