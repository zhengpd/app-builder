import path from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";
import { stripPreviewInstrumentation } from "../git/bare-repo-manager.js";
import { resolvePreviewTemplateConfig, updateLegacyPreviewConfig } from "./preview-template.js";
import { TEMPLATE_VITE_CONFIG_SOURCE } from "./template-files.js";

interface PreviewPlugin {
    transform(code: string, id: string): string;
    transformIndexHtml(html: string): string;
}

function loadPlugin(): PreviewPlugin {
    const compiled = ts.transpileModule(TEMPLATE_VITE_CONFIG_SOURCE, {
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.CommonJS,
            esModuleInterop: true,
        },
    });
    const exports: { default?: { plugins: PreviewPlugin[] } } = {};
    const dependencies: Record<string, unknown> = {
        "node:path": path,
        typescript: ts,
        vite: { defineConfig: (config: unknown) => config },
        "@vitejs/plugin-react": () => null,
        "@tailwindcss/vite": () => null,
    };
    runInNewContext(compiled.outputText, {
        exports,
        require: (id: string) => dependencies[id],
        process: { cwd: process.cwd, env: { AB_PREVIEW_INSTRUMENT: "1" } },
    });
    return exports.default!.plugins[2]!;
}

describe("preview instrumentation", () => {
    it("preserves generics and annotates real JSX with original coordinates", () => {
        const plugin = loadPlugin();
        const source = [
            'const text = "<Fake />";',
            "const state = React.useState<LoadState>(initialState);",
            "export const view = <Widget<LoadState>><svg><path /></svg></Widget>;",
        ].join("\n");
        const file = path.join(process.cwd(), "App.tsx");
        const transformed = plugin.transform(source, file);
        expect(transformed).toContain(source.split("\n").slice(0, 2).join("\n"));
        expect(transformed).toContain('<Widget<LoadState> data-ab-source={"App.tsx:3:21"}>');
        expect(transformed.match(/data-ab-source=/g)).toHaveLength(3);
        expect(plugin.transform(transformed, file)).toBe(transformed);
        expect(
            ts.transpileModule(transformed, {
                fileName: file,
                compilerOptions: { jsx: ts.JsxEmit.ReactJSX },
                reportDiagnostics: true,
            }).diagnostics,
        ).toEqual([]);
    });

    it("retains the reusable config during source export and leaves custom configs alone", () => {
        expect(stripPreviewInstrumentation("vite.config.ts", TEMPLATE_VITE_CONFIG_SOURCE)).toBe(
            TEMPLATE_VITE_CONFIG_SOURCE,
        );
        expect(loadPlugin().transformIndexHtml("<body></body>")).toContain(
            'src="/__ab/visual-edit-bridge.js"',
        );
        const custom = 'export default { build: { outDir: "custom" } };';
        expect(updateLegacyPreviewConfig("vite.config.ts", custom)).toBe(custom);
    });
});

const legacyV1Raw =
    'import path from "node:path";\nimport { defineConfig, type Plugin } from "vite";\nimport react from "@vitejs/plugin-react";\n\nfunction visualEditInstrumentPlugin(): Plugin {\n    return {\n        name: "app-builder-visual-edit-instrument",\n        enforce: "pre",\n        transform(code, id) {\n            if (!id.endsWith(".tsx") && !id.endsWith(".jsx")) {\n                return null;\n            }\n            const rel = path.relative(process.cwd(), id).replaceAll("\\\\", "/");\n            const lines = code.split("\\n");\n            const instrumented = lines.map((line, index) => {\n                const match = /<([A-Za-z][A-Za-z0-9._-]*)(\\s|>)/.exec(line);\n                if (!match || line.includes("data-ab-source=")) {\n                    return line;\n                }\n                const col = match.index + 1;\n                return line.replace(\n                    match[0],\n                    `<${match[1]} data-ab-source="${rel}:${index + 1}:${col}"${match[2]}`,\n                );\n            });\n            return instrumented.join("\\n");\n        },\n        transformIndexHtml(html) {\n            return html.replace(\n                "</body>",\n                \'    <script src="/__ab/visual-edit-bridge.js" defer></script>\\n</body>\',\n            );\n        },\n    };\n}\n\nconst enablePreviewInstrument = process.env.AB_PREVIEW_INSTRUMENT === "1";\n\nexport default defineConfig({\n    plugins: enablePreviewInstrument ? [react(), visualEditInstrumentPlugin()] : [react()],\n    build: {\n        outDir: "dist/web",\n        emptyOutDir: true,\n    },\n});\n';
const legacyV1Stripped = legacyV1Raw
    .replace(/\s+data-ab-source=(?:"[^"]*"|'[^']*'|\{[^}]*\})/g, "")
    .replace(
        /\s*<script[^>]*src=["']\/__ab\/visual-edit-bridge\.js["'][^>]*><\/script>\r?\n?/gi,
        "",
    );

describe("legacy template variants and spread precedence", () => {
    it("migrates all four historical controlled variants idempotently and flags unknown configs", () => {
        for (const legacy of [legacyV1Raw, legacyV1Stripped]) {
            expect(legacy.length).toBeGreaterThan(100);
            const resolved = resolvePreviewTemplateConfig("vite.config.ts", legacy);
            expect(resolved.status).toBe("migrated");
            expect(resolved.content).toBe(TEMPLATE_VITE_CONFIG_SOURCE);
            expect(updateLegacyPreviewConfig("vite.config.ts", legacy)).toBe(
                TEMPLATE_VITE_CONFIG_SOURCE,
            );
            expect(updateLegacyPreviewConfig("vite.config.ts", resolved.content)).toBe(
                resolved.content,
            );
        }
        const modified = legacyV1Raw.replace("export default", "export  default");
        const custom = resolvePreviewTemplateConfig("vite.config.ts", modified);
        expect(custom.status).toBe("unrecognized_legacy");
        expect(custom.content).toBe(modified);
        const plainCustom = "export default { plugins: [] };";
        expect(resolvePreviewTemplateConfig("vite.config.ts", plainCustom).status).toBe(
            "unchanged",
        );
    });

    it("places data-ab-source after spreads so the inner element coordinate wins", () => {
        const plugin = loadPlugin();
        const code = "export const rendered = <input {...p} />;";
        const transformed = plugin.transform(code, path.join(process.cwd(), "src/App.tsx"));
        const compiled = ts.transpileModule(transformed, {
            compilerOptions: {
                jsx: ts.JsxEmit.ReactJSX,
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.CommonJS,
            },
        }).outputText;
        const jsx = (_tag: string, props: Record<string, unknown>) => props;
        const exportsObj: Record<string, unknown> = {};
        runInNewContext(compiled, {
            p: { "data-ab-source": "caller.tsx:1:1" },
            exports: exportsObj,
            require: () => ({ jsx, jsxs: jsx }),
        });
        expect(exportsObj.rendered).toMatchObject({ "data-ab-source": "src/App.tsx:1:25" });
    });
});
