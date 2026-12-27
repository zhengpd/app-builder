import { describe, expect, it, vi } from "vite-plus/test";
import { generateFullstackTemplateFiles } from "../../infrastructure/sandbox/template-scaffold.js";
import { TEMPLATE_VITE_CONFIG_SOURCE } from "../../infrastructure/sandbox/template-files.js";
import { createIntentSource, type IntentSourceReader } from "./source.js";

const appPath = "src/web/App.tsx";
const app =
    'import React from "react";\nexport function App() {\n    return <main><h1 id="title">Ready</h1></main>;\n}\n';
const entry = [
    'import React from "react";',
    'import { createRoot } from "react-dom/client";',
    'import "./index.css";',
    'import { App } from "./App.js";',
    'createRoot(document.getElementById("root")!).render(<App />);',
].join("\n");

function selection(overrides: Partial<ReturnType<typeof baseSelection>> = {}) {
    return { ...baseSelection(), ...overrides };
}

function baseSelection() {
    return { sourceFile: appPath, line: 3, col: 18, elementTag: "#title" };
}

function fixture(overrides: Record<string, string> = {}): IntentSourceReader {
    const files = new Map(
        Object.entries({
            [appPath]: app,
            "vite.config.ts": TEMPLATE_VITE_CONFIG_SOURCE,
            "src/web/main.tsx": entry,
            "index.html":
                '<div id="root"></div><script type="module" src="/src/web/main.tsx"></script>',
            ...overrides,
        }),
    );
    return {
        list: vi.fn(async () =>
            [...files].map(([path, text]) => ({ path, sizeBytes: Buffer.byteLength(text) })),
        ),
        read: vi.fn(async (path: string) => files.get(path)!),
    };
}

describe("source intent evidence", () => {
    it("recognizes a single static template element using its actual bridge selector", async () => {
        const reader = fixture();
        const source = createIntentSource(reader);
        expect(reader.list).not.toHaveBeenCalled();
        expect(await source.resolveVisualEdit(selection())).toEqual({
            filePath: appPath,
            line: 3,
            col: 18,
            kind: "element",
            label: "h1",
            localityProven: true,
        });
    });

    it("proves locality for the shipped template and validates the bridge's ancestor selector", async () => {
        const files = generateFullstackTemplateFiles({ projectName: "Example", authEnabled: true });
        const contents = Object.fromEntries(files.map(({ path, content }) => [path, content]));
        const line = contents[appPath]!.split("\n")[2]!;
        const source = createIntentSource(fixture(contents));
        const reference = selection({
            col: line.indexOf("<h1>") + 1,
            elementTag: "#root > main > h1",
        });
        expect((await source.resolveVisualEdit(reference))?.localityProven).toBe(true);
        expect(
            (await source.resolveVisualEdit({ ...reference, elementTag: "#root > article > h1" }))
                ?.localityProven,
        ).toBe(false);
    });

    it("locates a JSX element without treating equivalent file names as the same origin", async () => {
        const jsxPath = "src/web/Panel.jsx";
        const source = createIntentSource(
            fixture({ [jsxPath]: "export const Panel = () => <section/>;" }),
        );
        const reference = { sourceFile: jsxPath, line: 1, col: 28, elementTag: "section" };
        expect(await source.resolveVisualEdit(reference)).toEqual({
            filePath: jsxPath,
            line: 1,
            col: 28,
            kind: "element",
            label: "section",
            localityProven: false,
        });
        expect(
            await source.resolveVisualEdit({ ...reference, sourceFile: "src/web/Panel.tsx" }),
        ).toBeUndefined();
    });

    it("validates source coordinates and rejects a mismatched, forged or unsafe selection", async () => {
        const reader = fixture({
            "src/web/Fake.jsx": 'const s = "<h1 />";\nconst x = <h1 data-ab-source="x" />;',
        });
        const source = createIntentSource(reader);
        for (const input of [
            selection({ col: 19 }),
            selection({ line: 100 }),
            selection({ elementTag: "main > p" }),
            selection({ sourceFile: "../" + appPath }),
            selection({ sourceFile: "src/web/Fake.jsx", line: 1, col: 12 }),
            selection({ sourceFile: "src/web/Fake.jsx", line: 2, col: 11, elementTag: "h1" }),
        ]) {
            expect(await source.resolveVisualEdit(input)).toBeUndefined();
        }
        expect(reader.read).not.toHaveBeenCalledWith("../" + appPath);
    });

    it("withholds locality for repeated, aliased or dynamically instantiated elements", async () => {
        const repeated = entry.replace("<App />", "<><App /><App /></>");
        const otherUse =
            'import { App as Widget } from "../web/App.js"; export const View = () => <Widget />;';
        for (const overrides of [
            { "src/web/main.tsx": repeated },
            { "src/web/App.js": "export const App = () => null;" },
            { "src/other/View.jsx": otherUse },
            { [appPath]: app.replace("Ready", "{items.map(item => item.name)}") },
        ]) {
            const result = await createIntentSource(fixture(overrides)).resolveVisualEdit(
                selection(),
            );
            expect(result?.localityProven).toBe(false);
        }
    });

    it("retrieves exact source entities without returning whole files or choosing among duplicate mentions", async () => {
        const reader = fixture({
            "src/web/Panel.jsx": "export const Panel = () => <h2>Ready</h2>;",
            "src/db/schema.ts":
                'import { sqliteTable } from "drizzle-orm/sqlite-core"; export const orders = sqliteTable("orders", { total: real("total") });',
            "data/hidden.ts": "export function Ready() {}",
        });
        const source = createIntentSource(reader);
        expect((await source.find("Ready")).map((match) => match.filePath)).toEqual([
            appPath,
            "src/web/Panel.jsx",
        ]);
        expect(await source.find("orders")).toEqual([
            expect.objectContaining({ kind: "entity", label: "orders" }),
        ]);
        expect(await source.find("total")).toEqual([
            expect.objectContaining({ kind: "field", label: "total" }),
        ]);
        expect(await source.find("fixtures")).toEqual([]);
        expect(reader.read).not.toHaveBeenCalledWith("data/hidden.ts");
    });

    it("withholds uniqueness when a code path cannot be safely decoded from Git inventory", async () => {
        const reader = fixture({
            '"src/web/\\346\\234\\254.tsx"': "const Later = () => <h1>Ready</h1>;",
        });
        const source = createIntentSource(reader);
        expect(await source.find("Ready")).toEqual([]);
        expect((await source.resolveVisualEdit(selection()))?.localityProven).toBe(false);
        expect(reader.read).not.toHaveBeenCalledWith('"src/web/\\346\\234\\254.tsx"');
    });

    it("does not accept uniqueness after a source scan exceeds its budget", async () => {
        const reader = fixture({ "src/web/Large.tsx": " ".repeat(130_000) });
        const source = createIntentSource(reader);
        expect(await source.find("Ready")).toEqual([]);
        expect((await source.resolveVisualEdit(selection()))?.localityProven).toBe(false);
        expect(reader.read).not.toHaveBeenCalledWith("src/web/Large.tsx");
    });
});

it("reads bounded line snippets from permitted paths only", async () => {
    const source = createIntentSource({
        list: async () => [{ path: "src/server/routes.ts", sizeBytes: 80 }],
        read: async () => Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n"),
    });
    const snippet = await source.readSnippet?.("src/server/routes.ts", 3, 2);
    expect(snippet).toBe("line-3\nline-4");
    expect(await source.readSnippet?.("../secret.ts", 1, 5)).toBeUndefined();
});
