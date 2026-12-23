export const TEMPLATE_UPLOAD_GUARD_SOURCE = `import { createWriteStream } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ENV_UPLOAD_BYTES = 200 * 1024 * 1024;

export const ALLOWED_MIME_EXTENSIONS: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "application/pdf": "pdf",
    "text/plain": "txt",
    "text/csv": "csv",
    "application/json": "json",
};

export function detectAllowedMime(buffer: Buffer, declaredMime: string): string | null {
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return "image/png";
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return "image/jpeg";
    }
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") {
        return "image/webp";
    }
    if (buffer.length >= 6 && (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a")) {
        return "image/gif";
    }
    if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
        return "application/pdf";
    }
    if (declaredMime === "text/plain" || declaredMime === "text/csv" || declaredMime === "application/json") {
        const preview = buffer.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
        if (preview.startsWith("<svg") || preview.startsWith("<!doctype html") || preview.startsWith("<html") || preview.startsWith("<script")) {
            return null;
        }
        return declaredMime;
    }
    return null;
}

export async function getDirectoryBytes(dirPath: string): Promise<number> {
    await mkdir(dirPath, { recursive: true });
    const entries = await readdir(dirPath);
    let total = 0;
    for (const entry of entries) {
        const info = await stat(path.join(dirPath, entry));
        if (info.isFile()) {
            total += info.size;
        }
    }
    return total;
}

export async function saveControlledUpload(options: {
    dataDir: string;
    buffer: Buffer;
    declaredMime: string;
}): Promise<{ fileName: string; mime: string; sizeBytes: number; headers: Record<string, string> }> {
    if (options.buffer.byteLength > MAX_FILE_BYTES) {
        throw new Error("UPLOAD_FILE_TOO_LARGE");
    }
    const mime = detectAllowedMime(options.buffer, options.declaredMime);
    if (!mime || !ALLOWED_MIME_EXTENSIONS[mime]) {
        throw new Error("UPLOAD_MIME_NOT_ALLOWED");
    }
    const uploadsDir = path.join(options.dataDir, "uploads");
    const usedBytes = await getDirectoryBytes(uploadsDir);
    if (usedBytes + options.buffer.byteLength > MAX_ENV_UPLOAD_BYTES) {
        throw new Error("UPLOAD_QUOTA_EXCEEDED");
    }
    const fileName = \`\${randomUUID()}.\${ALLOWED_MIME_EXTENSIONS[mime]}\`;
    const targetPath = path.join(uploadsDir, fileName);
    await new Promise<void>((resolve, reject) => {
        const stream = createWriteStream(targetPath);
        stream.on("error", reject);
        stream.on("finish", () => resolve());
        stream.end(options.buffer);
    });
    return {
        fileName,
        mime,
        sizeBytes: options.buffer.byteLength,
        headers: { "X-Content-Type-Options": "nosniff" },
    };
}
`;

export const TEMPLATE_VITE_CONFIG_SOURCE = `import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import ts from "typescript";

const sourceAttribute = "data-ab-source";
const bridgeUrl = "/__ab/visual-edit-bridge.js";

function instrumentJsx(code: string, id: string, relativePath: string): string {
    const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
    const insertions: { position: number; value: string }[] = [];
    function visit(node: ts.Node): void {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const alreadyMarked = node.attributes.properties.some(
                (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === sourceAttribute,
            );
            if (!alreadyMarked) {
                const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
                const location = relativePath + ":" + (line + 1) + ":" + (character + 1);
                insertions.push({
                    position: node.attributes.end,
                    value: " " + sourceAttribute + "={" + JSON.stringify(location) + "}",
                });
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    insertions.sort((left, right) => right.position - left.position);
    for (const { position, value } of insertions) {
        code = code.slice(0, position) + value + code.slice(position);
    }
    return code;
}

function visualEditInstrumentPlugin(): Plugin {
    return {
        name: "app-builder-visual-edit-instrument",
        enforce: "pre",
        transform(code, id) {
            if (!id.endsWith(".tsx") && !id.endsWith(".jsx")) {
                return null;
            }
            const rel = path.relative(process.cwd(), id).replaceAll("\\\\", "/");
            return instrumentJsx(code, id, rel);
        },
        transformIndexHtml(html) {
            return html.replace(
                "</body>",
                '    <script src="' + bridgeUrl + '" defer></script>\\n</body>',
            );
        },
    };
}

const enablePreviewInstrument = process.env.AB_PREVIEW_INSTRUMENT === "1";

export default defineConfig({
    plugins: enablePreviewInstrument
        ? [react(), tailwindcss(), visualEditInstrumentPlugin()]
        : [react(), tailwindcss()],
    build: {
        outDir: "dist/web",
        emptyOutDir: true,
    },
});
`;

export const TEMPLATE_DB_CLIENT_SOURCE = `import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

const dataDir = process.env.APP_DATA_DIR ?? "/data";
mkdirSync(dataDir, { recursive: true });
const sqlitePath = path.join(dataDir, "app.db");

export const sqlite = new Database(sqlitePath);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

export const db = drizzle(sqlite);
`;

export const TEMPLATE_AUTH_SCHEMA_SOURCE = `import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const appUsers = sqliteTable("app_users", {
    id: text("id").primaryKey(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    role: text("role").notNull().default("user"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: text("created_at").notNull(),
});

export const appSessions = sqliteTable("app_sessions", {
    id: text("id").primaryKey(),
    userId: text("user_id")
        .notNull()
        .references(() => appUsers.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at").notNull(),
});
`;

export const TEMPLATE_AUTH_CORE_SOURCE = `import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "../../database/client.js";
import { appSessions, appUsers } from "../../database/schema/_auth.js";

export function hashPassword(password: string): string {
    const salt = randomBytes(16).toString("hex");
    const derived = scryptSync(password, salt, 64).toString("hex");
    return \`\${salt}:\${derived}\`;
}

export function verifyPassword(password: string, stored: string): boolean {
    const [salt, expectedHex] = stored.split(":");
    if (!salt || !expectedHex) {
        return false;
    }
    const derived = scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, "hex");
    return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export function verifyBootstrapSignature(payload: string, signature: string): boolean {
    const secret = process.env.AB_BOOTSTRAP_SECRET;
    if (!secret) {
        return false;
    }
    const expected = createHmac("sha256", secret).update(payload).digest("hex");
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(signature, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
}

export function bootstrapFirstAdmin(email: string, password: string): boolean {
    return db.transaction((tx) => {
        const row = tx
            .select({ count: sql<number>\`count(*)\` })
            .from(appUsers)
            .where(eq(appUsers.role, "admin"))
            .get();
        if ((row?.count ?? 0) > 0) {
            return false;
        }
        tx.insert(appUsers)
            .values({
                id: randomBytes(16).toString("hex"),
                email: email.toLowerCase(),
                passwordHash: hashPassword(password),
                role: "admin",
                active: true,
                createdAt: new Date().toISOString(),
            })
            .run();
        return true;
    });
}

export function resetAdminPassword(email: string, newPassword: string): boolean {
    return db.transaction((tx) => {
        const user = tx
            .select()
            .from(appUsers)
            .where(eq(appUsers.email, email.toLowerCase()))
            .get();
        if (!user || user.role !== "admin") {
            return false;
        }
        tx.update(appUsers)
            .set({ passwordHash: hashPassword(newPassword) })
            .where(eq(appUsers.id, user.id))
            .run();
        tx.delete(appSessions).where(eq(appSessions.userId, user.id)).run();
        return true;
    });
}
`;

export const TEMPLATE_ADMIN_USERS_PAGE_SOURCE = `import React from "react";

export function AdminUsersPage(): React.JSX.Element {
    return (
        <main className="p-6 max-w-3xl mx-auto">
            <h1 className="text-xl font-semibold">User Management</h1>
            <p className="text-sm text-neutral-600 mt-1">
                Pre-create application accounts, assign roles, and toggle account status.
            </p>
        </main>
    );
}
`;
