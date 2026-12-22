import { defineConfig } from "drizzle-kit";

export default defineConfig({
    dialect: "postgresql",
    schema: "./dist/infrastructure/db/schema/index.js",
    out: "./drizzle",
    dbCredentials: {
        url:
            process.env.DATABASE_URL ??
            "postgres://app_builder:app_builder@127.0.0.1:5432/app_builder",
    },
    strict: true,
    verbose: true,
});
