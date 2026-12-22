import { defineConfig } from "drizzle-kit";

export default defineConfig({
    dialect: "postgresql",
    schema: "./dist/infrastructure/db/schema/index.js",
    out: "./drizzle",
    strict: true,
    verbose: true,
});
