import ts from "typescript";
import type { TreeEntryWithSize } from "../../infrastructure/git/bare-repo-manager.js";
import { TEMPLATE_VITE_CONFIG_SOURCE } from "../../infrastructure/sandbox/template-files.js";

export function* sourceNodes(root: ts.Node): Generator<ts.Node> {
    const pending = [root];
    while (pending.length > 0) {
        const node = pending.pop()!;
        yield node;
        const children: ts.Node[] = [];
        ts.forEachChild(node, (child) => {
            children.push(child);
        });
        for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]!);
    }
}

interface TemplateLocalityInput {
    readonly file: ts.SourceFile;
    readonly opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement;
    readonly selector: string;
    readonly inventory: readonly TreeEntryWithSize[];
    loadCode(): Promise<readonly ts.SourceFile[] | undefined>;
    read(entry: TreeEntryWithSize): Promise<string | undefined>;
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

function isTemplateEntry(file: ts.SourceFile): boolean {
    const root = file.fileName.endsWith(".tsx")
        ? 'document.getElementById("root")!'
        : 'document.getElementById("root")';
    const expected = ts.createSourceFile(
        file.fileName,
        [
            'import React from "react";',
            'import { createRoot } from "react-dom/client";',
            'import "./index.css";',
            'import { App } from "./App.js";',
            `createRoot(${root}).render(<App />);`,
        ].join("\n"),
        ts.ScriptTarget.Latest,
        true,
    );
    return printer.printFile(file) === printer.printFile(expected);
}

function staticAttribute(attribute: ts.JsxAttributeLike): boolean {
    if (
        !ts.isJsxAttribute(attribute) ||
        !ts.isIdentifier(attribute.name) ||
        /^(?:on|data-ab-|dangerouslySetInnerHTML)/i.test(attribute.name.text)
    )
        return false;
    const value = attribute.initializer;
    return (
        !value ||
        ts.isStringLiteral(value) ||
        (ts.isJsxExpression(value) &&
            value.expression !== undefined &&
            (ts.isStringLiteral(value.expression) ||
                ts.isNumericLiteral(value.expression) ||
                value.expression.kind === ts.SyntaxKind.TrueKeyword ||
                value.expression.kind === ts.SyntaxKind.FalseKeyword))
    );
}

function consistsOfStaticElements(root: ts.Expression, opening: ts.Node): boolean {
    while (ts.isParenthesizedExpression(root)) root = root.expression;
    if (!ts.isJsxElement(root) && !ts.isJsxSelfClosingElement(root) && !ts.isJsxFragment(root))
        return false;
    let found = false;
    for (const node of sourceNodes(root)) {
        if (node === opening) found = true;
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            if (
                !ts.isIdentifier(node.tagName) ||
                !/^[a-z][a-z0-9]*$/.test(node.tagName.text) ||
                /^(?:script|iframe|object|embed|style)$/.test(node.tagName.text) ||
                !node.attributes.properties.every(staticAttribute)
            )
                return false;
        }
        if (
            ts.isJsxExpression(node) &&
            !ts.isJsxAttribute(node.parent) &&
            node.expression &&
            !ts.isStringLiteral(node.expression) &&
            !ts.isNumericLiteral(node.expression)
        )
            return false;
    }
    return found;
}

function matchesTemplateSelector(
    selector: string,
    opening: TemplateLocalityInput["opening"],
): boolean {
    if (!selector.includes(" > ")) return !selector.includes(":nth-of-type");
    const parts = selector.split(" > ").reverse();
    let current: ts.Node | undefined = opening;
    for (const [index, part] of parts.entries()) {
        while (
            current &&
            !ts.isJsxElement(current) &&
            !ts.isJsxOpeningElement(current) &&
            !ts.isJsxSelfClosingElement(current)
        )
            current = current.parent;
        if (!current) return index === parts.length - 1 && part === "#root";
        const element: TemplateLocalityInput["opening"] = ts.isJsxElement(current)
            ? current.openingElement
            : current;
        if (part.startsWith("#")) {
            if (
                !element.attributes.properties.some(
                    (item) =>
                        ts.isJsxAttribute(item) &&
                        item.name.getText() === "id" &&
                        item.initializer &&
                        ts.isStringLiteral(item.initializer) &&
                        part === "#" + item.initializer.text,
                )
            )
                return false;
        } else if (part !== element.tagName.getText()) {
            return false;
        }
        current = ts.isJsxOpeningElement(element) ? element.parent.parent : element.parent;
    }
    return true;
}

function isStaticTemplateApp(file: ts.SourceFile, opening: ts.Node): boolean {
    const statements = file.statements.filter((node) => {
        return (
            !ts.isImportDeclaration(node) ||
            !ts.isStringLiteral(node.moduleSpecifier) ||
            node.moduleSpecifier.text !== "react"
        );
    });
    if (statements.length !== 1) return false;
    const app = statements[0]!;
    if (
        !ts.isFunctionDeclaration(app) ||
        app.name?.text !== "App" ||
        !app.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
        app.modifiers.length !== 1 ||
        app.parameters.length !== 0 ||
        app.asteriskToken ||
        app.body?.statements.length !== 1
    )
        return false;
    const returned = app.body.statements[0]!;
    return (
        ts.isReturnStatement(returned) &&
        returned.expression !== undefined &&
        consistsOfStaticElements(returned.expression, opening)
    );
}

function isTemplateHtml(content: string, entry: string): boolean {
    const markup = content.replace(/<!--[^]*?-->/g, "");
    const scripts = [...markup.matchAll(/<script\b[^]*?<\/script\s*>/gi)];
    const expected = `<script type="module" src="/${entry}"></script>`;
    return (
        scripts.length === 1 &&
        scripts[0]?.[0] === expected &&
        /<div id="root"><\/div>/.test(markup) &&
        !/<(?:base|iframe|object|embed)\b|\bon[a-z]+\s*=|javascript:/i.test(markup)
    );
}

// Establish a singleton rendering path for the controlled template. Other component
// shapes, dynamic rendering and additional use sites need the full regression route.
export async function proveTemplateLocality(input: TemplateLocalityInput): Promise<boolean> {
    const { file, opening, selector, inventory } = input;
    if (
        !/^src\/web\/App\.[jt]sx$/.test(file.fileName) ||
        !isStaticTemplateApp(file, opening) ||
        !matchesTemplateSelector(selector, opening)
    )
        return false;
    const htmlFiles = inventory.filter((item) => /\.html?$/i.test(item.path));
    if (htmlFiles.length !== 1 || htmlFiles[0]?.path !== "index.html") return false;
    const configs = inventory.filter((item) => /^vite\.config\.[cm]?[jt]s$/.test(item.path));
    const config = configs[0];
    if (
        configs.length !== 1 ||
        config?.path !== "vite.config.ts" ||
        (await input.read(config))?.trim() !== TEMPLATE_VITE_CONFIG_SOURCE.trim()
    )
        return false;
    if (
        inventory.some(
            (item) =>
                item.path !== file.fileName && /^src\/web\/App\.[cm]?[jt]sx?$/.test(item.path),
        )
    )
        return false;
    const code = await input.loadCode();
    if (!code) return false;
    const entries = code.filter((item) => /^src\/web\/main\.[jt]sx$/.test(item.fileName));
    const entry = entries[0];
    if (entries.length !== 1 || !entry || !isTemplateEntry(entry)) return false;
    const html = await input.read(htmlFiles[0]);
    if (html === undefined || !isTemplateHtml(html, entry.fileName)) return false;
    return !code.some(
        (item) => item.fileName !== file.fileName && item !== entry && /\bApp\b/.test(item.text),
    );
}
