import path from "node:path";
import ts from "typescript";
import {
    isExcludedProjectPath,
    listTreeWithSizes,
    readFileContent,
    type TreeEntryWithSize,
} from "../../infrastructure/git/bare-repo-manager.js";
import { proveTemplateLocality, sourceNodes } from "./source-locality.js";

const codeExtension = /\.[cm]?[jt]sx?$/i;
const codeInventoryExtension = /\.[cm]?[jt]sx?"?$/i;
const visualExtension = /\.[jt]sx$/;
const maxFileBytes = 120_000;
const maxScanBytes = 600_000;
const maxScanFiles = 48;
const maxMatches = 12;

export interface IntentSourceEntity {
    readonly filePath: string;
    readonly line: number;
    readonly col: number;
    readonly kind: "element" | "page" | "feature" | "entity" | "field" | "unknown";
    readonly label: string;
    readonly localityProven: boolean;
}

export interface IntentVisualEditReference {
    readonly sourceFile: string;
    readonly line: number;
    readonly col?: number;
    readonly elementTag: string;
}

export interface IntentSource {
    resolveVisualEdit(
        reference: IntentVisualEditReference,
    ): Promise<IntentSourceEntity | undefined>;
    find(query: string): Promise<IntentSourceEntity[]>;
    readSnippet?(filePath: string, line: number, maxLines?: number): Promise<string | undefined>;
}

export interface IntentSourceReader {
    list(): Promise<readonly TreeEntryWithSize[]>;
    read(filePath: string): Promise<string>;
}

function excludedSourcePath(filePath: string): boolean {
    const unquoted = filePath.startsWith('"') ? filePath.slice(1, -1) : filePath;
    return (
        isExcludedProjectPath(unquoted) ||
        unquoted.split("/").some((part) => /^(?:node_modules|dist|uploads|data)$/i.test(part))
    );
}

function permittedPath(filePath: string): boolean {
    return (
        filePath.length <= 240 &&
        /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(filePath) &&
        !excludedSourcePath(filePath)
    );
}

function parseSource(filePath: string, content: string): ts.SourceFile | undefined {
    try {
        const file = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
        const parsed = file as ts.SourceFile & {
            readonly parseDiagnostics: readonly ts.Diagnostic[];
        };
        return parsed.parseDiagnostics.length === 0 ? file : undefined;
    } catch {
        return undefined;
    }
}

function sourceEntity(
    file: ts.SourceFile,
    node: ts.Node,
    kind: IntentSourceEntity["kind"],
    label: string,
): IntentSourceEntity {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    return {
        filePath: file.fileName,
        line: line + 1,
        col: character + 1,
        kind,
        label,
        localityProven: false,
    };
}

type JsxOpening = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function jsxOpening(node: ts.Node): node is JsxOpening {
    return ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node);
}

function matchesSelector(node: JsxOpening, selector: string): boolean {
    if (!ts.isIdentifier(node.tagName) || !/^[a-z][a-z0-9-]*$/.test(node.tagName.text))
        return false;
    const selectorPart = /^([a-z][a-z0-9-]*)(?::nth-of-type\([1-9]\d*\))?$/;
    const segments = selector.split(" > ");
    if (
        segments.length > 5 ||
        segments.some((part) => !selectorPart.test(part) && !/^#[\w-]+$/.test(part))
    )
        return false;
    const final = segments.at(-1) ?? "";
    const tag = selectorPart.exec(final)?.[1];
    if (tag !== undefined) return tag === node.tagName.text;
    return (
        final.startsWith("#") &&
        node.attributes.properties.some(
            (attribute) =>
                ts.isJsxAttribute(attribute) &&
                attribute.name.getText() === "id" &&
                attribute.initializer !== undefined &&
                ts.isStringLiteral(attribute.initializer) &&
                final === "#" + attribute.initializer.text,
        )
    );
}

function locateOpening(
    file: ts.SourceFile,
    reference: IntentVisualEditReference,
): JsxOpening | undefined {
    for (const node of sourceNodes(file)) {
        if (!jsxOpening(node)) continue;
        const start = file.getLineAndCharacterOfPosition(node.getStart(file));
        if (start.line + 1 !== reference.line || start.character + 1 !== reference.col) continue;
        if (
            node.attributes.properties.some(
                (attribute) =>
                    ts.isJsxAttribute(attribute) && attribute.name.getText() === "data-ab-source",
            )
        )
            return undefined;
        return matchesSelector(node, reference.elementTag) ? node : undefined;
    }
    return undefined;
}

function normalizeMention(value: string): string {
    return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function isPageSource(filePath: string): boolean {
    return /(?:^|\/)web\/(?:pages|routes)\//i.test(filePath) && visualExtension.test(filePath);
}

function tableBindings(file: ts.SourceFile): ReadonlySet<string> {
    const bindings = new Set<string>();
    for (const node of file.statements) {
        if (
            !ts.isImportDeclaration(node) ||
            !ts.isStringLiteral(node.moduleSpecifier) ||
            !/^drizzle-orm\/(?:sqlite|pg|mysql)-core$/.test(node.moduleSpecifier.text)
        )
            continue;
        const imported = node.importClause?.namedBindings;
        if (!imported || !ts.isNamedImports(imported)) continue;
        for (const item of imported.elements) {
            const name = item.propertyName?.text ?? item.name.text;
            if (["sqliteTable", "pgTable", "mysqlTable"].includes(name))
                bindings.add(item.name.text);
        }
    }
    return bindings;
}

function* tableEntities(
    file: ts.SourceFile,
    node: ts.VariableDeclaration,
    query: string,
    tables: ReadonlySet<string>,
): Generator<IntentSourceEntity> {
    const call = node.initializer;
    if (
        !call ||
        !ts.isCallExpression(call) ||
        !ts.isIdentifier(call.expression) ||
        !tables.has(call.expression.text)
    )
        return;
    const [name, fields] = call.arguments;
    if (!name || !ts.isStringLiteral(name)) return;
    if (
        normalizeMention(name.text) === query ||
        normalizeMention(node.name.getText(file)) === query
    ) {
        yield sourceEntity(file, node, "entity", name.text);
    }
    if (!fields || !ts.isObjectLiteralExpression(fields)) return;
    for (const field of fields.properties) {
        if (
            ts.isPropertyAssignment(field) &&
            (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)) &&
            normalizeMention(field.name.text) === query
        ) {
            yield sourceEntity(file, field, "field", field.name.text);
        }
    }
}

function* namedSourceEntities(
    file: ts.SourceFile,
    node: ts.Node,
    query: string,
    tables: ReadonlySet<string>,
): Generator<IntentSourceEntity> {
    if (
        ts.isJsxText(node) &&
        normalizeMention(node.text) === query &&
        ts.isJsxElement(node.parent)
    ) {
        yield sourceEntity(
            file,
            node.parent.openingElement,
            "element",
            node.text.trim().replace(/\s+/g, " "),
        );
    }
    if (node.parent !== file || (!ts.isFunctionDeclaration(node) && !ts.isVariableStatement(node)))
        return;
    const declarations = ts.isFunctionDeclaration(node)
        ? [node]
        : node.declarationList.declarations;
    for (const item of declarations) {
        if (ts.isVariableDeclaration(item)) yield* tableEntities(file, item, query, tables);
        if (item.name && ts.isIdentifier(item.name) && normalizeMention(item.name.text) === query) {
            const kind = isPageSource(file.fileName) ? "page" : "feature";
            yield sourceEntity(file, item, kind, item.name.text);
        }
    }
}

function collectMatches(files: readonly ts.SourceFile[], query: string): IntentSourceEntity[] {
    const found = new Map<string, IntentSourceEntity>();
    for (const file of files) {
        const tables = tableBindings(file);
        for (const node of sourceNodes(file)) {
            for (const entity of namedSourceEntities(file, node, query, tables)) {
                const key = `${entity.filePath}:${entity.line}:${entity.col}`;
                if (!found.has(key)) found.set(key, entity);
                if (found.size >= maxMatches) return [...found.values()];
            }
        }
    }
    return [...found.values()];
}

function hasScanBudget(entries: readonly TreeEntryWithSize[]): boolean {
    return (
        entries.length <= maxScanFiles &&
        entries.every(({ sizeBytes }) => sizeBytes !== null && sizeBytes <= maxFileBytes) &&
        entries.reduce((total, { sizeBytes }) => total + (sizeBytes ?? 0), 0) <= maxScanBytes
    );
}

class IntentSourceLookup implements IntentSource {
    private inventory?: Promise<readonly TreeEntryWithSize[]>;
    private code?: Promise<ts.SourceFile[] | undefined>;
    private readonly blobs = new Map<string, Promise<string | undefined>>();

    constructor(private readonly reader: IntentSourceReader) {}

    private async files(): Promise<readonly TreeEntryWithSize[]> {
        return (this.inventory ??= this.reader.list().catch(() => []));
    }

    private async read(entry: TreeEntryWithSize): Promise<string | undefined> {
        if (
            !permittedPath(entry.path) ||
            entry.sizeBytes === null ||
            entry.sizeBytes > maxFileBytes
        )
            return undefined;
        const existing = this.blobs.get(entry.path);
        if (existing) return existing;
        const pending = this.reader
            .read(entry.path)
            .then((content) => (Buffer.byteLength(content) <= maxFileBytes ? content : undefined))
            .catch(() => undefined);
        this.blobs.set(entry.path, pending);
        return pending;
    }

    private async parse(entry: TreeEntryWithSize): Promise<ts.SourceFile | undefined> {
        const blob = await this.read(entry);
        return blob === undefined ? undefined : parseSource(entry.path, blob);
    }

    private scanCode(): Promise<ts.SourceFile[] | undefined> {
        return (this.code ??= this.loadCode());
    }

    private async loadCode(): Promise<ts.SourceFile[] | undefined> {
        const candidates = (await this.files()).filter(
            ({ path }) => !excludedSourcePath(path) && codeInventoryExtension.test(path),
        );
        if (!hasScanBudget(candidates) || candidates.some(({ path }) => !permittedPath(path)))
            return undefined;
        const parsed: ts.SourceFile[] = [];
        for (const entry of candidates) {
            const file = await this.parse(entry);
            if (!file) return undefined;
            parsed.push(file);
        }
        return parsed;
    }

    async resolveVisualEdit(
        reference: IntentVisualEditReference,
    ): Promise<IntentSourceEntity | undefined> {
        const { sourceFile, line, col, elementTag } = reference;
        if (
            !permittedPath(sourceFile) ||
            !visualExtension.test(sourceFile) ||
            !Number.isSafeInteger(line) ||
            line < 1 ||
            col === undefined ||
            !Number.isSafeInteger(col) ||
            col < 1 ||
            !elementTag ||
            elementTag.length > 480
        )
            return undefined;
        const inventory = await this.files();
        const entry = inventory.find((file) => file.path === sourceFile);
        if (!entry) return undefined;
        const file = await this.parse(entry);
        if (!file) return undefined;
        const opening = locateOpening(file, reference);
        if (!opening) return undefined;
        const localityProven = await proveTemplateLocality({
            file,
            opening,
            selector: elementTag,
            inventory,
            loadCode: () => this.scanCode(),
            read: (item) => this.read(item),
        });
        return {
            ...sourceEntity(file, opening, "element", opening.tagName.getText(file)),
            localityProven,
        };
    }

    async readSnippet(filePath: string, line: number, maxLines = 40): Promise<string | undefined> {
        const files = await this.files();
        const entry = files.find((item) => item.path === filePath);
        if (!entry || !permittedPath(filePath)) return undefined;
        const content = await this.read(entry);
        if (content === undefined) return undefined;
        const start = Math.max(0, line - 1);
        const snippet = content
            .split("\n")
            .slice(start, start + maxLines)
            .join("\n");
        return snippet.trim() ? snippet.slice(0, 4_000) : undefined;
    }

    async find(mention: string): Promise<IntentSourceEntity[]> {
        if (!mention || mention.length > 240) return [];
        const query = normalizeMention(mention);
        if (!query) return [];
        const files = await this.files();
        const namedPath = files.find(
            ({ path }) => path === mention && permittedPath(path) && codeExtension.test(path),
        );
        if (namedPath) {
            const file = await this.parse(namedPath);
            if (!file) return [];
            const kind = isPageSource(file.fileName) ? "page" : "unknown";
            return [
                {
                    filePath: file.fileName,
                    line: 1,
                    col: 1,
                    kind,
                    label: path.posix.basename(file.fileName),
                    localityProven: false,
                },
            ];
        }
        const parsed = await this.scanCode();
        return parsed ? collectMatches(parsed, query) : [];
    }
}

export function createIntentSource(
    input: IntentSourceReader | { readonly repoDir: string; readonly commitOid: string },
): IntentSource {
    if ("list" in input) return new IntentSourceLookup(input);
    const { repoDir, commitOid } = input;
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(commitOid)) {
        throw new Error("Intent source requires an immutable commit OID");
    }
    return new IntentSourceLookup({
        list: () => listTreeWithSizes(repoDir, commitOid),
        read: (filePath) => readFileContent(repoDir, commitOid, filePath),
    });
}
