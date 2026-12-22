import { mergeConfig } from "vite-plus";
import appWebConfig from "../apps/app-web/vite.config.js";
import { apiPort } from "./ports.js";

const target = `http://127.0.0.1:${apiPort}`;

export default mergeConfig(appWebConfig, {
    server: { proxy: { "/api": { target }, "/__e2e": { target } } },
});
