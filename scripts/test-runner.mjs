import { spawnSync } from "node:child_process";
import path from "node:path";

const LAYER_FLAGS = new Set(["--infra", "--browser", "--all"]);

function parseTestArgs(argv) {
    const selected = new Set();
    const passthrough = [];

    for (const arg of argv) {
        if (arg === "--") {
            continue;
        }
        if (arg === "--all") {
            selected.add("unit");
            selected.add("infra");
            selected.add("browser");
            continue;
        }
        if (arg === "--infra") {
            selected.add("infra");
            continue;
        }
        if (arg === "--browser") {
            selected.add("browser");
            continue;
        }
        if (!LAYER_FLAGS.has(arg)) {
            passthrough.push(arg);
        }
    }

    if (selected.size === 0) {
        selected.add("unit");
    }

    return { projects: [...selected], passthrough };
}

function runProjects(projects, passthrough) {
    const vpBin = path.resolve(process.cwd(), "node_modules/.bin/vp");
    const projectArgs = projects.flatMap((name) => ["--project", name]);
    const args = ["test", "run", ...projectArgs, ...passthrough];
    const result = spawnSync(vpBin, args, { stdio: "inherit" });

    if (result.error) {
        console.error(result.error.message);
        process.exit(1);
    }
    process.exit(result.status ?? 1);
}

const { projects, passthrough } = parseTestArgs(process.argv.slice(2));
runProjects(projects, passthrough);
