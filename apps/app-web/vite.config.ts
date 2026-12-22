import path from "node:path";
import { defineConfig, type PluginOption } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
    plugins: [react() as PluginOption, tailwindcss() as PluginOption],
    resolve: {
        alias: {
            "@app-builder/contracts": path.resolve(
                import.meta.dirname,
                "../../packages/contracts/src/index.ts",
            ),
        },
    },
    server: {
        port: 5173,
        proxy: {
            "/api": {
                target: `http://127.0.0.1:${process.env.AB_API_PORT ?? "4000"}`,
            },
        },
    },
});
