import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { runMigrations } from "../infrastructure/db/migrate.js";

const env = loadBackendEnv();
const logger = createLogger("worker");

logger.info("Running PostgreSQL migrations...");
await runMigrations(env.DATABASE_URL);
logger.info("PostgreSQL migrations completed.");
