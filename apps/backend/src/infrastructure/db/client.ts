import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema/index.js";

export type AppDatabase = NodePgDatabase<typeof schema>;

export interface DatabaseClient {
    pool: Pool;
    db: AppDatabase;
    close: () => Promise<void>;
}

export function createDatabaseClient(databaseUrl: string, maxConnections = 10): DatabaseClient {
    const pool = new Pool({
        connectionString: databaseUrl,
        max: maxConnections,
        connectionTimeoutMillis: 5000,
    });
    const db = drizzle(pool, { schema });
    return {
        pool,
        db,
        close: async () => {
            await pool.end();
        },
    };
}
