import type { BackendEnv } from "../../config/env.js";
import { OpenSandboxSdkProvider } from "./opensandbox-sdk-provider.js";
import { LocalDockerSandboxProvider, type SandboxProvider } from "./sandbox-provider.js";

export function createSandboxProvider(env: BackendEnv): SandboxProvider {
    if (env.AB_SANDBOX_PROVIDER === "local-docker") {
        return new LocalDockerSandboxProvider();
    }
    return new OpenSandboxSdkProvider({
        baseUrl: env.AB_OPENSANDBOX_URL,
        apiToken: env.AB_OPENSANDBOX_TOKEN || undefined,
    });
}
