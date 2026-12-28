import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { getTableName, isTable } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "./schema/index.js";

const drizzleDir = path.resolve(import.meta.dirname, "../../../drizzle");

describe("PostgreSQL 59-table Drizzle schema and migrations", () => {
    it("exports exactly the 59 physical tables specified in spec/code/schema", () => {
        const exportedTables = Object.values(schema)
            .filter((value) => isTable(value))
            .map((table) => getTableName(table))
            .sort();
        const expectedTables = [...schema.EXPECTED_PHYSICAL_TABLES].sort();

        expect(expectedTables).toHaveLength(59);
        expect(exportedTables).toEqual(expectedTables);
    });

    it("generates all 59 CREATE TABLE statements with zero PG native enum types", () => {
        const sqlFiles = readdirSync(drizzleDir)
            .filter((name) => name.endsWith(".sql"))
            .sort();
        const allSql = sqlFiles
            .map((name) => readFileSync(path.join(drizzleDir, name), "utf8"))
            .join("\n");
        const createdTables = [...allSql.matchAll(/CREATE TABLE "([^"]+)"/g)].map(
            (match) => match[1],
        );

        expect(createdTables.sort()).toEqual([...schema.EXPECTED_PHYSICAL_TABLES].sort());
        expect(allSql).not.toMatch(/CREATE TYPE\b/i);
        expect(allSql).not.toMatch(/\bAS ENUM\b/i);
    });

    it("enforces all critical partial unique indexes and CHECK invariants", () => {
        const initialSql = readFileSync(path.join(drizzleDir, "0000_initial_schema.sql"), "utf8");
        const requiredIndexes = [
            "uq_workspaces_personal_owner",
            "uq_recovery_codes_active_ws",
            "uq_project_shares_unrevoked",
            "uq_remix_grants_active",
            "uq_asset_redistribution_active",
            "uq_messages_client_id",
            "uq_project_operations_active_writer",
            "uq_agent_executions_live_task",
            "uq_interactions_pending_op",
            "uq_interactions_pending_task",
            "uq_versions_operation",
            "uq_versions_candidate",
            "uq_sandboxes_exclusive_data_writer",
            "uq_sandboxes_provider_ext",
            "uq_app_env_owner_preview",
        ];

        for (const indexName of requiredIndexes) {
            expect(initialSql).toContain(indexName);
        }

        const requiredChecks = [
            "chk_recovery_codes_consumed_at",
            "chk_recovery_attempts_completed",
            "chk_projects_active_deleted",
            "chk_project_operations_terminal_finished",
            "chk_interactions_pending_resolved",
            "chk_verification_runs_passed_completed",
            "chk_app_env_switching_op",
        ];

        for (const checkName of requiredChecks) {
            expect(initialSql).toContain(checkName);
        }
    });

    it("defines all 5 deferred bidirectional circular FK pairs in 0001 migration", () => {
        const deferredSql = readFileSync(
            path.join(drizzleDir, "0001_deferred_foreign_keys.sql"),
            "utf8",
        );
        const requiredCircularFks = [
            "fk_projects_current_version",
            "fk_agent_tasks_current_execution",
            "fk_app_env_active_data_generation",
            "fk_app_env_active_sandbox",
            "fk_delivery_candidates_latest_verification_run",
            "fk_delivery_candidates_committed_version",
        ];

        for (const fkName of requiredCircularFks) {
            expect(deferredSql).toContain(fkName);
        }
        expect(deferredSql).toContain("DEFERRABLE INITIALLY DEFERRED");
    });
});
