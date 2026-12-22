import { spawn } from "node:child_process";

const SERVICES = [
    { name: "api", script: "dev:api" },
    { name: "worker", script: "dev:worker" },
    { name: "preview", script: "dev:preview-proxy" },
    { name: "web", script: "dev:web" },
];

const children = SERVICES.map(({ name, script }) => {
    const child = spawn("pnpm", ["run", script], {
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
    });
    const prefix = `[${name}] `;
    child.stdout?.on("data", (chunk) => {
        for (const line of String(chunk).split("\n")) {
            if (line.length > 0) process.stdout.write(`${prefix}${line}\n`);
        }
    });
    child.stderr?.on("data", (chunk) => {
        for (const line of String(chunk).split("\n")) {
            if (line.length > 0) process.stderr.write(`${prefix}${line}\n`);
        }
    });
    child.on("exit", (code) => {
        process.stderr.write(`${prefix}exited with code ${code ?? 0}\n`);
    });
    return child;
});

function shutdown(signal) {
    for (const child of children) {
        child.kill(signal);
    }
    process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
