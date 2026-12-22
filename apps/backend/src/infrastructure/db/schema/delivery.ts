import { sql } from "drizzle-orm";
import {
    bigint,
    boolean,
    check,
    foreignKey,
    index,
    jsonb,
    pgTable,
    primaryKey,
    text,
    timestamp,
    unique,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { assets, projects } from "./projects.js";
import { acceptanceCriteria, acceptanceSets } from "./conversations.js";
import { projectOperations } from "./operations.js";
import { artifacts } from "./context-and-models.js";

export const projectRepositories = pgTable("project_repositories", {
    id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
    projectId: bigint("project_id", { mode: "bigint" })
        .notNull()
        .unique()
        .references(() => projects.id, { onDelete: "cascade" }),
    repositoryKey: text("repository_key").notNull().unique(),
    objectFormat: text("object_format").notNull().default("sha256"),
    defaultBranch: text("default_branch").notNull().default("main"),
    status: text("status").notNull().default("provisioning"),
    lastSyncedVersionId: bigint("last_synced_version_id", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const projectBuilds = pgTable(
    "project_builds",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        repositoryId: bigint("repository_id", { mode: "bigint" })
            .notNull()
            .references(() => projectRepositories.id),
        commitOid: text("commit_oid").notNull(),
        gitRef: text("git_ref").notNull(),
        templateVersion: text("template_version").notNull(),
        runtimeVersion: text("runtime_version").notNull(),
        imageDigest: text("image_digest").notNull(),
        lockfileDigest: text("lockfile_digest").notNull(),
        buildConfigSnapshot: jsonb("build_config_snapshot").notNull(),
        requiredEnvVars: jsonb("required_env_vars")
            .notNull()
            .default(sql`'[]'::jsonb`),
        status: text("status").notNull().default("pending"),
        artifactStorageKey: text("artifact_storage_key"),
        artifactDigest: text("artifact_digest"),
        logObjectKey: text("log_object_key"),
        durationMs: bigint("duration_ms", { mode: "bigint" }),
        errorCode: text("error_code"),
        startedAt: timestamp("started_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [unique("uq_project_builds_project_id").on(t.projectId, t.id)],
);

export const deliveryCandidates = pgTable(
    "delivery_candidates",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }).notNull(),
        repositoryId: bigint("repository_id", { mode: "bigint" })
            .notNull()
            .references(() => projectRepositories.id),
        commitOid: text("commit_oid").notNull(),
        gitRef: text("git_ref").notNull(),
        baseVersionId: bigint("base_version_id", { mode: "bigint" }),
        expectedCurrentVersionId: bigint("expected_current_version_id", { mode: "bigint" }),
        buildId: bigint("build_id", { mode: "bigint" }),
        acceptanceSetId: bigint("acceptance_set_id", { mode: "bigint" }),
        latestVerificationRunId: bigint("latest_verification_run_id", { mode: "bigint" }),
        impactAssessmentArtifactId: bigint("impact_assessment_artifact_id", {
            mode: "bigint",
        }).references(() => artifacts.id),
        impactLevel: text("impact_level").notNull().default("unassessed"),
        requiresConfirmation: boolean("requires_confirmation").notNull().default(false),
        hadPublicConfirmationGate: boolean("had_public_confirmation_gate").notNull().default(false),
        status: text("status").notNull().default("created"),
        committedVersionId: bigint("committed_version_id", { mode: "bigint" }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_delivery_candidates_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_delivery_candidates_project_build",
            columns: [t.projectId, t.buildId],
            foreignColumns: [projectBuilds.projectId, projectBuilds.id],
        }),
        foreignKey({
            name: "fk_delivery_candidates_project_acc_set",
            columns: [t.projectId, t.acceptanceSetId],
            foreignColumns: [acceptanceSets.projectId, acceptanceSets.id],
        }),
        unique("uq_delivery_candidates_project_id").on(t.projectId, t.id),
        index("idx_delivery_candidates_op_created").on(t.operationId, t.createdAt.desc()),
    ],
);

export const projectVersions = pgTable(
    "project_versions",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        versionNumber: bigint("version_number", { mode: "bigint" }).notNull(),
        repositoryId: bigint("repository_id", { mode: "bigint" })
            .notNull()
            .references(() => projectRepositories.id),
        commitOid: text("commit_oid").notNull(),
        gitRef: text("git_ref").notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }),
        candidateId: bigint("candidate_id", { mode: "bigint" }),
        baseVersionId: bigint("base_version_id", { mode: "bigint" }),
        previousVersionId: bigint("previous_version_id", { mode: "bigint" }),
        restoredFromVersionId: bigint("restored_from_version_id", { mode: "bigint" }),
        acceptanceSetId: bigint("acceptance_set_id", { mode: "bigint" }),
        runtimeManifest: jsonb("runtime_manifest").notNull(),
        summary: text("summary").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_project_versions_number_pos", sql`${t.versionNumber} >= 1`),
        unique("uq_project_versions_number").on(t.projectId, t.versionNumber),
        unique("uq_project_versions_project_id").on(t.projectId, t.id),
        foreignKey({
            name: "fk_project_versions_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }),
        foreignKey({
            name: "fk_project_versions_project_candidate",
            columns: [t.projectId, t.candidateId],
            foreignColumns: [deliveryCandidates.projectId, deliveryCandidates.id],
        }),
        foreignKey({
            name: "fk_project_versions_base_ver",
            columns: [t.projectId, t.baseVersionId],
            foreignColumns: [t.projectId, t.id],
        }),
        foreignKey({
            name: "fk_project_versions_prev_ver",
            columns: [t.projectId, t.previousVersionId],
            foreignColumns: [t.projectId, t.id],
        }),
        foreignKey({
            name: "fk_project_versions_restored_ver",
            columns: [t.projectId, t.restoredFromVersionId],
            foreignColumns: [t.projectId, t.id],
        }),
        foreignKey({
            name: "fk_project_versions_acc_set",
            columns: [t.projectId, t.acceptanceSetId],
            foreignColumns: [acceptanceSets.projectId, acceptanceSets.id],
        }),
        uniqueIndex("uq_versions_operation")
            .on(t.operationId)
            .where(sql`${t.operationId} IS NOT NULL`),
        uniqueIndex("uq_versions_candidate")
            .on(t.candidateId)
            .where(sql`${t.candidateId} IS NOT NULL`),
    ],
);

export const projectVersionAssets = pgTable(
    "project_version_assets",
    {
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        versionId: bigint("version_id", { mode: "bigint" }).notNull(),
        assetId: bigint("asset_id", { mode: "bigint" })
            .notNull()
            .references(() => assets.id, { onDelete: "restrict" }),
        usageKind: text("usage_kind").notNull(),
        isRequiredForRuntime: boolean("is_required_for_runtime").notNull().default(true),
        appPath: text("app_path"),
    },
    (t) => [
        primaryKey({ columns: [t.projectId, t.versionId, t.assetId] }),
        foreignKey({
            name: "fk_version_assets_project_ver",
            columns: [t.projectId, t.versionId],
            foreignColumns: [projectVersions.projectId, projectVersions.id],
        }).onDelete("cascade"),
    ],
);

export const verificationRuns = pgTable(
    "verification_runs",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }).notNull(),
        candidateId: bigint("candidate_id", { mode: "bigint" }).notNull(),
        buildId: bigint("build_id", { mode: "bigint" }).notNull(),
        acceptanceSetId: bigint("acceptance_set_id", { mode: "bigint" }).notNull(),
        sandboxId: bigint("sandbox_id", { mode: "bigint" }),
        executionStatus: text("execution_status").notNull().default("queued"),
        verdict: text("verdict").notNull().default("pending"),
        summary: jsonb("summary")
            .notNull()
            .default(sql`'{}'::jsonb`),
        startedAt: timestamp("started_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check(
            "chk_verification_runs_passed_completed",
            sql`${t.verdict} <> 'passed' OR ${t.executionStatus} = 'completed'`,
        ),
        foreignKey({
            name: "fk_verification_runs_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_verification_runs_project_cand",
            columns: [t.projectId, t.candidateId],
            foreignColumns: [deliveryCandidates.projectId, deliveryCandidates.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_verification_runs_project_build",
            columns: [t.projectId, t.buildId],
            foreignColumns: [projectBuilds.projectId, projectBuilds.id],
        }),
        foreignKey({
            name: "fk_verification_runs_project_acc",
            columns: [t.projectId, t.acceptanceSetId],
            foreignColumns: [acceptanceSets.projectId, acceptanceSets.id],
        }),
    ],
);

export const verificationResults = pgTable(
    "verification_results",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        verificationRunId: bigint("verification_run_id", { mode: "bigint" })
            .notNull()
            .references(() => verificationRuns.id, { onDelete: "cascade" }),
        criterionId: bigint("criterion_id", { mode: "bigint" })
            .notNull()
            .references(() => acceptanceCriteria.id),
        outcome: text("outcome").notNull(),
        severity: text("severity").notNull(),
        summary: text("summary").notNull(),
        evidenceRefs: jsonb("evidence_refs")
            .notNull()
            .default(sql`'[]'::jsonb`),
        durationMs: bigint("duration_ms", { mode: "bigint" }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [unique("uq_verification_results_run_crit").on(t.verificationRunId, t.criterionId)],
);
