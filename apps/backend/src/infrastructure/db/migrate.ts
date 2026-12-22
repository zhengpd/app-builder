import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabaseClient } from "./client.js";

const DEFAULT_MIGRATIONS_FOLDER = path.resolve(import.meta.dirname, "../../../drizzle");

export async function runMigrations(
    databaseUrl: string,
    migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
): Promise<void> {
    const client = createDatabaseClient(databaseUrl, 2);
    try {
        await migrate(client.db, { migrationsFolder });
    } finally {
        await client.close();
    }
}
