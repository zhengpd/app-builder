import ts from "typescript";
import type { SandboxProvider } from "../../infrastructure/sandbox/sandbox-provider.js";
import type { BuildVerifyResult } from "../build-verifier.js";
import { summarizeModelErrorLogs } from "../failure-log-summary.js";

const BASE_SCRIPT_PATH = "/tmp/ab-base-acceptance.mjs";
const CUSTOM_SCRIPT_PATH = "/tmp/ab-custom-acceptance.mjs";
const ACCEPT_DATA_DIR = "/tmp/accept-data";
const ACCEPT_DB_URL = `file:${ACCEPT_DATA_DIR}/app.db`;

export const BASE_ACCEPTANCE_SOURCE = [
    'import assert from "node:assert/strict";',
    'const base = process.env.AB_VERIFY_BASE_URL || "http://127.0.0.1:3000";',
    "const baseUrl = new URL(base);",
    "const page = await fetch(new URL('/', baseUrl));",
    'assert.equal(page.status, 200, "GET / must return 200");',
    "const html = await page.text();",
    'assert.ok(html.length > 50, "served page HTML must be non-trivial");',
    "const urls = new Set();",
    "for (const m of html.matchAll(/<script[^>]+src=[\"']([^\"']+)[\"']/g)) urls.add(m[1]);",
    "for (const m of html.matchAll(/<link[^>]+rel=[\"']stylesheet[\"'][^>]*href=[\"']([^\"']+)[\"']/g)) urls.add(m[1]);",
    "for (const m of html.matchAll(/<link[^>]+href=[\"']([^\"']+)[\"'][^>]*rel=[\"']stylesheet[\"']/g)) urls.add(m[1]);",
    'for (const url of [...urls]) if (url.startsWith("/__ab/")) urls.delete(url);',
    'assert.ok(urls.size > 0, "page must reference application assets");',
    "for (const asset of urls) {",
    "    const target = new URL(asset, baseUrl);",
    "    assert.equal(target.origin, baseUrl.origin, `external asset cannot be verified locally: ${asset}`);",
    "    const res = await fetch(target);",
    "    assert.equal(res.status, 200, `asset ${asset} must return 200`);",
    '    const type = (res.headers.get("content-type") || "").toLowerCase();',
    '    const isCss = target.pathname.endsWith(".css");',
    '    assert.ok(isCss ? type.includes("text/css") : type.includes("javascript"), `unexpected content-type for ${asset}: ${type}`);',
    "    const body = await res.text();",
    "    assert.ok(body.length > 0, `asset ${asset} must be non-empty`);",
    '    if (isCss) assert.ok(!body.trimStart().toLowerCase().startsWith("<!doctype"), "CSS request returned HTML");',
    "}",
].join("\n");

const SHELL_RUN_ACCEPTANCE = [
    "PORT=$((3100 + ($$ % 400)))",
    `rm -rf ${ACCEPT_DATA_DIR} && mkdir -p ${ACCEPT_DATA_DIR}`,
    `if [ -f src/database/migrations/meta/_journal.json ]; then if ! APP_DATA_DIR=${ACCEPT_DATA_DIR} DATABASE_URL=${ACCEPT_DB_URL} npx --no-install drizzle-kit migrate >/tmp/ab-accept-migrate.log 2>&1; then cat /tmp/ab-accept-migrate.log; exit 21; fi; fi`,
    `PORT=$PORT HOST=127.0.0.1 APP_MODE=preview_owner APP_DATA_DIR=${ACCEPT_DATA_DIR} DATABASE_URL=${ACCEPT_DB_URL} node dist/server/runtime/server.js >/tmp/ab-accept-server.log 2>&1 &`,
    "SERVER_PID=$!",
    `trap 'RC=$?; trap - EXIT; kill "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true; rm -rf ${ACCEPT_DATA_DIR}; exit "$RC"' EXIT`,
    "HEALTH_OK=0",
    "for i in 1 2 3 4 5 6 7 8 9 10; do",
    `    if PORT=$PORT node -e 'fetch("http://127.0.0.1:" + process.env.PORT + "/__ab/health").then(r=>r.ok?r.json():null).then(d=>process.exit(d&&d.status==="ok"?0:1)).catch(()=>process.exit(1))' 2>/dev/null; then HEALTH_OK=1; break; fi`,
    "    sleep 0.5",
    "done",
    'if [ "$HEALTH_OK" -ne 1 ]; then cat /tmp/ab-accept-server.log 2>/dev/null || true; exit 22; fi',
    `AB_VERIFY_BASE_URL="http://127.0.0.1:$PORT" node ${BASE_SCRIPT_PATH}`,
    "RUN_EXIT=$?",
    `if [ "$RUN_EXIT" -eq 0 ] && [ -f ${CUSTOM_SCRIPT_PATH} ]; then`,
    `    AB_VERIFY_BASE_URL="http://127.0.0.1:$PORT" node ${CUSTOM_SCRIPT_PATH}`,
    "    RUN_EXIT=$?",
    "fi",
    'exit "$RUN_EXIT"',
].join("\n");

const ASSERT_METHODS = new Set([
    "ok",
    "equal",
    "strictEqual",
    "deepEqual",
    "deepStrictEqual",
    "notEqual",
    "notStrictEqual",
    "notDeepEqual",
    "notDeepStrictEqual",
    "match",
    "doesNotMatch",
    "throws",
    "doesNotThrow",
    "rejects",
    "doesNotReject",
    "ifError",
    "fail",
]);
const FORBIDDEN_CALLS = new Set([
    "exit",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "spawn",
    "spawnSync",
    "fork",
    "eval",
    "Function",
]);

function calleeName(node: ts.Expression): string {
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) {
        return node.argumentExpression.text;
    }
    return "";
}

function importFacts(file: ts.SourceFile) {
    const assertObjects = new Set<string>();
    const namedAsserts = new Map<string, string>();
    for (const statement of file.statements) {
        if (
            !ts.isImportDeclaration(statement) ||
            !ts.isStringLiteral(statement.moduleSpecifier) ||
            statement.moduleSpecifier.text !== "node:assert/strict"
        )
            continue;
        const clause = statement.importClause;
        if (clause?.name) assertObjects.add(clause.name.text);
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) assertObjects.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
            for (const item of bindings.elements) {
                const imported = item.propertyName?.text ?? item.name.text;
                if (ASSERT_METHODS.has(imported)) namedAsserts.set(item.name.text, imported);
            }
        }
    }
    return { assertObjects, namedAsserts };
}

function collectExitBindings(file: ts.SourceFile): Set<string> {
    const names = new Set<string>();
    const visit = (node: ts.Node): void => {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.initializer &&
            isProcessExitReference(node.initializer)
        )
            names.add(node.name.text);
        if (
            ts.isBindingElement(node) &&
            ((ts.isIdentifier(node.name) && node.name.text === "exit") ||
                (node.propertyName &&
                    ts.isIdentifier(node.propertyName) &&
                    node.propertyName.text === "exit"))
        ) {
            names.add(node.name.getText(file));
        }
        if (
            ts.isImportDeclaration(node) &&
            ts.isStringLiteral(node.moduleSpecifier) &&
            node.moduleSpecifier.text === "node:process" &&
            node.importClause?.namedBindings &&
            ts.isNamedImports(node.importClause.namedBindings)
        ) {
            for (const item of node.importClause.namedBindings.elements) {
                if ((item.propertyName?.text ?? item.name.text) === "exit")
                    names.add(item.name.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return names;
}

function isProcessExitReference(node: ts.Expression): boolean {
    return calleeName(node) === "exit";
}

function isGlobalFetchCall(node: ts.CallExpression, file: ts.SourceFile, name: string): boolean {
    return (
        (ts.isIdentifier(node.expression) && node.expression.text === "fetch") ||
        (ts.isPropertyAccessExpression(node.expression) &&
            node.expression.expression.getText(file) === "globalThis" &&
            name === "fetch")
    );
}

function isTrustedAssertCall(
    node: ts.CallExpression,
    assertObjects: Set<string>,
    namedAsserts: Map<string, string>,
): boolean {
    if (ts.isIdentifier(node.expression)) {
        return assertObjects.has(node.expression.text) || namedAsserts.has(node.expression.text);
    }
    return (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        assertObjects.has(node.expression.expression.text) &&
        ASSERT_METHODS.has(node.expression.name.text)
    );
}

function collectScriptFacts(file: ts.SourceFile) {
    const { assertObjects, namedAsserts } = importFacts(file);
    const exitAliases = collectExitBindings(file);
    let hasFetch = false;
    let hasAssert = false;
    let forbiddenCall: string | undefined;
    const urls: string[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            const name = calleeName(node.expression);
            if (isGlobalFetchCall(node, file, name)) hasFetch = true;
            if (isTrustedAssertCall(node, assertObjects, namedAsserts)) hasAssert = true;
            if (
                FORBIDDEN_CALLS.has(name) ||
                (ts.isIdentifier(node.expression) && exitAliases.has(node.expression.text))
            ) {
                forbiddenCall ??= name || "exit";
            }
        }
        if (
            ts.isNewExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "Function"
        ) {
            forbiddenCall ??= "new Function";
        }
        if (ts.isElementAccessExpression(node) && node.expression.getText(file) === "process") {
            forbiddenCall ??= "computed process access";
        }
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            if (/^https?:\/\//i.test(node.text)) urls.push(node.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return { hasFetch, hasAssert, forbiddenCall, urls };
}

export function shouldRunBehaviorAcceptance(
    intent: { readonly route: string } | undefined,
): boolean {
    return intent?.route === "feature_iteration" || intent?.route === "greenfield_fullstack";
}

export function validateCustomAcceptanceScript(script: string): string | undefined {
    if (script.length < 60 || script.length > 30_000) {
        return "Custom acceptance script is too short or exceeds size limits.";
    }
    if (/child_process/.test(script)) {
        return "Custom acceptance script must not import child_process.";
    }
    const file = ts.createSourceFile(
        "check.mjs",
        script,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
    );
    const facts = collectScriptFacts(file);
    if (!facts.hasFetch || !facts.hasAssert) {
        return "Custom acceptance script must call global fetch and assertions from node:assert/strict.";
    }
    if (facts.forbiddenCall)
        return `Custom acceptance script calls forbidden method: ${facts.forbiddenCall}`;
    const external = facts.urls.find(
        (url) => !url.startsWith("http://127.0.0.1") && !url.startsWith("http://localhost"),
    );
    return external
        ? `Custom acceptance script must not call external URL: ${external}`
        : undefined;
}

function failureResult(
    summary: string,
    logs: string,
    stage: "migration" | "health" = "health",
    healthOk = true,
): BuildVerifyResult {
    return {
        ok: false,
        healthOk,
        failedStage: stage,
        buildLogs: logs || summary,
        errorSummary: `Acceptance verification failed: ${summary}`,
        ...(stage === "migration" ? { migrationChecked: true, migrationCompatible: false } : {}),
    };
}

async function writeScript(
    provider: SandboxProvider,
    sandboxId: string,
    workspaceRoot: string,
    path: string,
    content: string,
) {
    const encoded = Buffer.from(content, "utf8").toString("base64");
    return provider.exec(
        sandboxId,
        ["sh", "-c", 'printf "%s" "$1" | base64 -d > "$2"', "sh", encoded, path],
        { cwd: workspaceRoot, timeoutMs: 15_000 },
    );
}

type AcceptanceRunInput = {
    readonly provider: SandboxProvider;
    readonly sandboxId: string;
    readonly workspaceRoot: string;
    readonly customScript?: string;
};

async function stageAcceptanceScripts(
    input: AcceptanceRunInput,
): Promise<BuildVerifyResult | undefined> {
    const cleanCustom = await input.provider.exec(
        input.sandboxId,
        ["rm", "-f", CUSTOM_SCRIPT_PATH],
        {
            cwd: input.workspaceRoot,
            timeoutMs: 10_000,
        },
    );
    if (cleanCustom.exitCode !== 0) {
        return failureResult(
            "Failed to clear previous custom acceptance script.",
            cleanCustom.stderr,
        );
    }
    const baseWrite = await writeScript(
        input.provider,
        input.sandboxId,
        input.workspaceRoot,
        BASE_SCRIPT_PATH,
        BASE_ACCEPTANCE_SOURCE,
    );
    if (baseWrite.exitCode !== 0)
        return failureResult("Failed to stage base acceptance script.", baseWrite.stderr);
    if (!input.customScript) return undefined;
    const problem = validateCustomAcceptanceScript(input.customScript);
    if (problem) return failureResult(problem, "");
    const customWrite = await writeScript(
        input.provider,
        input.sandboxId,
        input.workspaceRoot,
        CUSTOM_SCRIPT_PATH,
        input.customScript,
    );
    return customWrite.exitCode === 0
        ? undefined
        : failureResult("Failed to stage custom acceptance script.", customWrite.stderr);
}

export async function runBehaviorAcceptance(input: AcceptanceRunInput): Promise<BuildVerifyResult> {
    const stageFailure = await stageAcceptanceScripts(input);
    if (stageFailure) return stageFailure;
    const run = await input.provider.exec(input.sandboxId, ["sh", "-c", SHELL_RUN_ACCEPTANCE], {
        cwd: input.workspaceRoot,
        timeoutMs: 90_000,
    });
    const logs = [run.stdout, run.stderr].filter(Boolean).join("\n").trim();
    if (run.exitCode !== 0) {
        const detail = summarizeModelErrorLogs(logs, `exit code ${run.exitCode}`);
        if (run.exitCode === 21) {
            return failureResult(`migration failed: ${detail}`, logs, "migration", false);
        }
        if (run.exitCode === 22) {
            return failureResult(`server health failed: ${detail}`, logs, "health", false);
        }
        return failureResult(
            `Business acceptance assertion failed: ${detail}`,
            logs,
            "health",
            true,
        );
    }
    return { ok: true, healthOk: true, buildLogs: logs || "Sandbox acceptance checks passed." };
}
