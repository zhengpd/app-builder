import ts from "typescript";
import { resolvePreviewTemplateConfig } from "../../infrastructure/sandbox/preview-template.js";
import type {
    SandboxFileEntry,
    SandboxProvider,
} from "../../infrastructure/sandbox/sandbox-provider.js";
import { collectSandboxFiles, type BuildVerifyResult } from "../build-verifier.js";
import type { RuntimeIntent } from "./runtime.js";
import { extractLiteralCopyTarget } from "./literal-rules.js";

type Opening = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function selectedOpening(file: ts.SourceFile, line: number, col: number): Opening | undefined {
    function find(node: ts.Node): Opening | undefined {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const pos = file.getLineAndCharacterOfPosition(node.getStart(file));
            if (pos.line + 1 === line && pos.character + 1 === col) return node;
        }
        return ts.forEachChild(node, find);
    }
    return find(file);
}

function onlyColorAdded(before: Opening, after: Opening) {
    const attributes = after.attributes.properties;
    const old = before.attributes.properties;
    const style = attributes.find((a) => ts.isJsxAttribute(a) && a.name.getText() === "style");
    if (!style || !ts.isJsxAttribute(style) || attributes.length !== old.length + 1) return false;
    const rest = attributes.filter((a) => a !== style);
    if (!old.every((attr, i) => attr.getText() === rest[i]?.getText())) return false;
    if (!style.initializer || !ts.isJsxExpression(style.initializer)) return false;
    const expression = style.initializer.expression;
    if (
        !expression ||
        !ts.isObjectLiteralExpression(expression) ||
        expression.properties.length !== 1
    )
        return false;
    const color = expression.properties[0]!;
    if (!ts.isPropertyAssignment(color) || !ts.isStringLiteral(color.initializer)) return false;
    return /^(?:color|backgroundColor)$/.test(color.name.getText()) && color.initializer.text;
}

const colors: Record<string, string> = {
    蓝色: "blue",
    红色: "red",
    绿色: "green",
    黑色: "black",
    白色: "white",
};

function matchesColor(request: string, actual: string) {
    const expected = request
        .match(/(#[\da-f]{6}|#[\da-f]{3}|[蓝红绿黑白]色|blue|red|green|black|white)[.!。]?$/iu)?.[1]
        ?.toLowerCase();
    if (!expected) return false;
    const named: Record<string, string> = {
        blue: "#0000ff",
        red: "#ff0000",
        green: "#008000",
        black: "#000000",
        white: "#ffffff",
    };
    const normalize = (s: string) =>
        named[s] ?? s.replace(/^#([\da-f])([\da-f])([\da-f])$/, "#$1$1$2$2$3$3");
    return normalize(colors[expected] ?? expected) === normalize(actual.toLowerCase());
}

function elementEnd(opening: Opening): number {
    return ts.isJsxElement(opening.parent) ? opening.parent.end : opening.end;
}

function matchesCopyEdit(
    before: string,
    after: string,
    original: Opening,
    changed: Opening,
    expected: string,
): boolean {
    if (!ts.isJsxElement(original.parent) || !ts.isJsxElement(changed.parent)) return false;
    const plainChildren = (node: ts.JsxElement) =>
        node.children.every((child) => ts.isJsxText(child));
    if (!plainChildren(original.parent) || !plainChildren(changed.parent)) return false;
    const openingSame =
        before.slice(original.getStart(), original.end) ===
        after.slice(changed.getStart(), changed.end);
    const outerSame =
        before.slice(0, original.getStart()) === after.slice(0, changed.getStart()) &&
        before.slice(elementEnd(original)) === after.slice(elementEnd(changed));
    const innerAfter = after.slice(changed.end, changed.parent.closingElement.getStart());
    return openingSame && outerSame && innerAfter.trim() === expected;
}

export function matchesSelectedEdit(intent: RuntimeIntent, before: string, after: string) {
    const ref = intent.visualEditRef;
    const quote = intent.verifiedEditRequest ?? intent.ir?.actions[0]?.quote;
    if (!ref || !quote || ref.sourceFile !== intent.verifiedSourcePath) return false;
    const parse = (text: string) =>
        ts.createSourceFile(ref.sourceFile, text, ts.ScriptTarget.Latest, true);
    const original = selectedOpening(parse(before), ref.line, ref.col);
    const changed = selectedOpening(parse(after), ref.line, ref.col);
    if (
        !original ||
        !changed ||
        original.kind !== changed.kind ||
        original.tagName.getText() !== changed.tagName.getText()
    )
        return false;
    const copy = extractLiteralCopyTarget(quote);
    if (copy !== undefined) {
        return matchesCopyEdit(before, after, original, changed, copy);
    }
    const color = onlyColorAdded(original, changed);
    return (
        !!color &&
        matchesColor(quote, color) &&
        before.slice(0, original.getStart()) === after.slice(0, changed.getStart()) &&
        before.slice(original.end) === after.slice(changed.end)
    );
}

export async function verifyIntentScope(input: {
    intent: RuntimeIntent;
    baseFiles: readonly SandboxFileEntry[];
    provider: SandboxProvider;
    sandboxId: string;
    workspaceRoot: string;
}): Promise<BuildVerifyResult | undefined> {
    const { intent, baseFiles, provider, sandboxId, workspaceRoot } = input;
    if (intent.route !== "micro_edit") return;
    const files = await collectSandboxFiles(provider, sandboxId, workspaceRoot);
    const byPath = new Map(files.map((f) => [f.path, f.content]));
    let checked = false;
    const valid =
        baseFiles.length === files.length &&
        baseFiles.every(({ path, content }) => {
            if (typeof content !== "string") return true;
            const candidate = byPath.get(path);
            if (path !== intent.verifiedSourcePath) {
                return resolvePreviewTemplateConfig(path, content).content === candidate;
            }
            checked = true;
            return candidate !== undefined && matchesSelectedEdit(intent, content, candidate);
        });
    if (valid && checked) return;
    const reason =
        "Scope verification failed. Restore all unrelated changes. Apply only the requested literal inline color or static text label change to the selected JSX element, retaining formatting.";
    return {
        ok: false,
        healthOk: false,
        failedStage: "build",
        buildLogs: reason,
        errorSummary: reason,
    };
}
