import type { AppDatabase } from "./client.js";

export type DatabaseTransaction = Parameters<Parameters<AppDatabase["transaction"]>[0]>[0];
export type DatabaseExecutor = AppDatabase | DatabaseTransaction;

/**
 * Runs a short PostgreSQL transaction.
 * Per spec/code/schema/README.md, callers must acquire row locks strictly top-down:
 * workspaces -> projects -> conversations -> project_operations ->
 * agent_tasks / delivery_candidates / project_shares / operation_interactions ->
 * application_environments -> application_data_generations / sandboxes.
 */
export async function withShortTransaction<T>(
    db: AppDatabase,
    fn: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
    return db.transaction(fn);
}
