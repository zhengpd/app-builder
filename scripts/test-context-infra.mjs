import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

function run(command, args, options = {}) {
    const result = spawnSync(command, args, { stdio: "inherit", ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        throw new Error(`${command} exited with status ${result.status ?? 1}`);
    }
}

function findFreePort() {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close(() => (port ? resolve(port) : reject(new Error("No port"))));
        });
    });
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const tmpRoot = path.join(root, "tmp");
fs.mkdirSync(tmpRoot, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(tmpRoot, "context-infra-run."));
const pgDir = path.join(tmpDir, "pg");
const pgPort = await findFreePort();
let redisPort = await findFreePort();
while (redisPort === pgPort) redisPort = await findFreePort();
let cleaned = false;

async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (fs.existsSync(pgDir)) {
        spawnSync("pg_ctl", ["-D", pgDir, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
        if (spawnSync("pg_ctl", ["-D", pgDir, "status"], { stdio: "ignore" }).status === 0) {
            spawnSync("pg_ctl", ["-D", pgDir, "-m", "immediate", "-w", "stop"], {
                stdio: "ignore",
            });
        }
    }
    spawnSync("redis-cli", ["-p", String(redisPort), "shutdown", "nosave"], {
        stdio: "ignore",
    });
    if (
        fs.existsSync(pgDir) &&
        spawnSync("pg_ctl", ["-D", pgDir, "status"], { stdio: "ignore" }).status === 0
    ) {
        console.error(
            `PostgreSQL still running in ${pgDir}; leaving directory for manual cleanup.`,
        );
        return;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
        void cleanup().finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
    });
}

async function main() {
    run("initdb", ["--locale=C", "--encoding=UTF8", "-A", "trust", "-D", pgDir], {
        stdio: ["ignore", "ignore", "inherit"],
    });
    run("pg_ctl", [
        "-D",
        pgDir,
        "-l",
        path.join(tmpDir, "pg.log"),
        "-o",
        `-h 127.0.0.1 -p ${pgPort} -k ${tmpDir}`,
        "-w",
        "start",
    ]);
    run("redis-server", [
        "--port",
        String(redisPort),
        "--bind",
        "127.0.0.1",
        "--daemonize",
        "yes",
        "--dir",
        tmpDir,
        "--pidfile",
        path.join(tmpDir, "redis.pid"),
        "--logfile",
        path.join(tmpDir, "redis.log"),
    ]);

    const databaseName = "app_context";
    run("createdb", ["-h", "127.0.0.1", "-p", String(pgPort), databaseName]);
    const env = {
        ...process.env,
        DATABASE_URL: `postgres://${os.userInfo().username}@127.0.0.1:${pgPort}/${databaseName}`,
        REDIS_URL: `redis://127.0.0.1:${redisPort}`,
        AB_DATA_ROOT: path.join(tmpDir, "app-data"),
    };
    run("pnpm", ["--filter", "@app-builder/backend", "db:migrate"], { env });
    const testFiles =
        process.argv.slice(2).length > 0
            ? process.argv.slice(2)
            : [
                  "apps/backend/src/orchestration/context-runtime.infra.test.ts",
                  "apps/backend/src/orchestration/context-recovery-guards.infra.test.ts",
                  "apps/backend/src/orchestration/restore-claim-guards.infra.test.ts",
              ];
    run("node", ["scripts/test-runner.mjs", "--infra", ...testFiles], { env });
}

try {
    await main();
} catch (error) {
    console.error(error);
    process.exitCode = 1;
} finally {
    await cleanup();
}
