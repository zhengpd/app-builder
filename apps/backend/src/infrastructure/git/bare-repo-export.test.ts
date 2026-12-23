import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { stripPreviewInstrumentation } from "./bare-repo-manager.js";
import {
    commitFilesToRef,
    exportCleanProject,
    initBareRepo,
    readProjectTree,
} from "./bare-repo-manager.js";

const tempDirs: string[] = [];

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("internal raw tree vs clean source export", () => {
    it("keeps internal trees byte-identical and strips only real JSX attributes on export", async () => {
        const root = path.resolve(process.cwd(), "tmp");
        await mkdir(root, { recursive: true });
        const base = await mkdtemp(path.join(root, "ab-export-strip-"));
        tempDirs.push(base);
        const repoDir = path.join(base, "repo.git");
        await initBareRepo(repoDir);
        const source = [
            "const sample = '<div data-ab-source=\"user-string\">';",
            "export const View = () => (",
            '    <div data-ab-source={{ path: "a" }} title="keep" data-other={1}>',
            "        <span>{sample}</span>",
            '        <i data-ab-source={cond ? "}" : "x"} />',
            "    </div>",
            "    );",
        ].join("\n");
        const legacyLikeConfig =
            "const plugin = '<div data-ab-source=\"in-string\" />'; export default plugin;\n";
        await commitFilesToRef({
            repoDir,
            message: "seed",
            files: [
                { path: "src/web/App.tsx", content: source },
                { path: "vite.config.ts", content: legacyLikeConfig },
                { path: ".env", content: "SECRET=1" },
            ],
        });

        const tree = await readProjectTree(repoDir, "refs/heads/main");
        expect(tree.files["src/web/App.tsx"]).toBe(source);
        expect(tree.files["vite.config.ts"]).toBe(legacyLikeConfig);
        expect(tree.files[".env"]).toBeUndefined();

        const exported = await exportCleanProject({ repoDir });
        const cleaned = exported.files["src/web/App.tsx"]!;
        expect(cleaned).toContain("'<div data-ab-source=\"user-string\">'".slice(1, -1));
        expect(cleaned).toContain('title="keep"');
        expect(exported.files["vite.config.ts"]).toBe(legacyLikeConfig);
        const transpiled = ts.transpileModule(cleaned, {
            fileName: "App.tsx",
            compilerOptions: { jsx: ts.JsxEmit.ReactJSX },
            reportDiagnostics: true,
        });
        expect(transpiled.diagnostics).toEqual([]);
        expect(stripPreviewInstrumentation("src/web/App.tsx", cleaned)).toBe(cleaned);
    });
});
