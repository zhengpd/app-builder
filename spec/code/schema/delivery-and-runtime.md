# 物理模型：交付、运行与基础设施（域 7–9）

本文件定义 16 张表，覆盖源码版本、交付候选、自动验证、沙箱独占挂载、SQLite 数据代次、泛域名预览、访客演示、Outbox 与去关联安全审计。

## 域 7：Git、构建、交付候选、版本与验证（7 张表）

### 43. `project_repositories`

- 列：`id bigint PK`、`project_id bigint NOT NULL UNIQUE FK projects(id) ON DELETE CASCADE`、`repository_key text NOT NULL UNIQUE`、`object_format text NOT NULL DEFAULT 'sha256'`（`sha1`、`sha256`）、`default_branch text NOT NULL DEFAULT 'main'`、`status text NOT NULL DEFAULT 'provisioning'`（`provisioning`、`ready`、`deleting`、`deleted`）、`last_synced_version_id bigint`（用于核对 Git 引用是否滞后于数据库当前指针）。

### 44. `project_builds`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `operation_id` / `repository_id` | bigint | NOT NULL FK（前两项 `ON DELETE CASCADE`） |
| `commit_oid` / `git_ref` | text | NOT NULL，受平台引用保护的候选提交 |
| `template_version` / `runtime_version` / `image_digest` / `lockfile_digest` | text | NOT NULL，不可变构建基线 |
| `build_config_snapshot` / `required_env_vars` | jsonb | NOT NULL，后者默认 `'[]'` |
| `status` | text | NOT NULL DEFAULT `'pending'`（`pending`、`building`、`succeeded`、`failed`、`cancelled`） |
| `artifact_storage_key` / `artifact_digest` / `log_object_key` | text | 可空 |
| `duration_ms` / `error_code` / `started_at` / `finished_at` | bigint / text / timestamptz | 可空 |

约束：`UNIQUE (project_id, id)`。

### 45. `delivery_candidates`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `operation_id` | bigint | NOT NULL，复合 FK `project_operations(project_id, id) ON DELETE CASCADE` |
| `repository_id` / `commit_oid` / `git_ref` | bigint / text / text | NOT NULL |
| `base_version_id` / `expected_current_version_id` | bigint | 可空 |
| `build_id` / `acceptance_set_id` | bigint | 可空，同项目复合 FK |
| `latest_verification_run_id` / `impact_assessment_artifact_id` | bigint | 可空 FK `verification_runs(id)` / `artifacts(id)` |
| `impact_level` | text | NOT NULL DEFAULT `'unassessed'`（`unassessed`、`low`、`high`、`unknown`；未评估不得视为低风险） |
| `requires_confirmation` | boolean | NOT NULL DEFAULT `false` |
| `had_public_confirmation_gate` | boolean | NOT NULL DEFAULT `false`（进入公开审批即置 `true`，链接失效后禁止退回自动提交） |
| `status` | text | NOT NULL DEFAULT `'created'`（`created`、`building`、`verifying`、`ready`、`rejected`、`superseded`、`discarded`、`committed`） |
| `committed_version_id` | bigint | 可空 |

约束与索引：`UNIQUE (project_id, id)`；`INDEX (operation_id, created_at DESC)`。

### 46. `project_versions`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `version_number` | bigint | NOT NULL，`CHECK (version_number >= 1)` |
| `repository_id` / `commit_oid` / `git_ref` | bigint / text / text | NOT NULL，持久 Ref 如 `refs/versions/v1` |
| `operation_id` / `candidate_id` | bigint | 可空（仅 Remix 初始 V1 可空），非空时全局唯一 |
| `base_version_id` / `previous_version_id` / `restored_from_version_id` | bigint | 可空，同项目复合 FK `project_versions(project_id, id)` |
| `acceptance_set_id` | bigint | 可空，同项目复合 FK `acceptance_sets(project_id, id)` |
| `runtime_manifest` / `summary` | jsonb / text | NOT NULL，含模板、锁文件、迁移清单、认证开关、外部 API 与示例降级标记 |

约束：`UNIQUE (project_id, version_number)`；`UNIQUE (project_id, id)`；`CREATE UNIQUE INDEX uq_versions_operation ON project_versions (operation_id) WHERE operation_id IS NOT NULL`；`CREATE UNIQUE INDEX uq_versions_candidate ON project_versions (candidate_id) WHERE candidate_id IS NOT NULL`。

### 47. `project_version_assets`

- 列：`project_id bigint NOT NULL`、`version_id bigint NOT NULL`、`asset_id bigint NOT NULL FK assets(id) ON DELETE RESTRICT`、`usage_kind text NOT NULL`（`web_asset`、`reference_only`）、`is_required_for_runtime boolean NOT NULL DEFAULT true`、`app_path text`。
- 约束：`PRIMARY KEY (project_id, version_id, asset_id)`；复合 FK `(project_id, version_id) -> project_versions(project_id, id) ON DELETE CASCADE`。

### 48. `verification_runs` 与 49. `verification_results`

- `verification_runs`：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL`、`operation_id bigint NOT NULL`、`candidate_id bigint NOT NULL`、`build_id bigint NOT NULL`、`acceptance_set_id bigint NOT NULL`、`sandbox_id bigint FK sandboxes(id) ON DELETE SET NULL`、`execution_status text NOT NULL DEFAULT 'queued'`（`queued`、`running`、`completed`、`errored`、`timed_out`、`cancelled`）、`verdict text NOT NULL DEFAULT 'pending'`（`pending`、`passed`、`failed`、`inconclusive`）、`summary jsonb NOT NULL DEFAULT '{}'::jsonb`、`started_at timestamptz`、`finished_at timestamptz`。
  - 关键不变量：`CHECK (verdict <> 'passed' OR execution_status = 'completed')`。
- `verification_results`：`id bigint PK`、`verification_run_id bigint NOT NULL FK verification_runs(id) ON DELETE CASCADE`、`criterion_id bigint NOT NULL FK acceptance_criteria(id)`、`outcome text NOT NULL`（`passed`、`failed`、`not_executed`、`inconclusive`）、`severity text NOT NULL`（`blocking`、`warning`）、`summary text NOT NULL`、`evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb`、`duration_ms bigint`。约束：`UNIQUE (verification_run_id, criterion_id)`。

## 域 8：沙箱、应用环境、SQLite 数据代次、迁移与预览（6 张表）

### 50. `sandboxes`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `operation_id` / `environment_id` | bigint | 可空 FK（`ON DELETE SET NULL`） |
| `purpose` | text | `agent_dev`、`build`、`verification`、`migration`、`preview_owner`、`preview_candidate`、`preview_historical`、`preview_share_demo` |
| `provider` / `external_instance_id` | text | NOT NULL / 可空（底层容器实例 ID） |
| `image_digest` / `resource_limits` | text / jsonb | NOT NULL |
| `status` | text | NOT NULL DEFAULT `'provisioning'`（`provisioning`、`ready`、`running`、`stopping`、`terminated`、`failed`） |
| `mounted_data_generation_id` / `mount_mode` | bigint / text | 可空 FK `application_data_generations(id)` / 默认 `none`（`none`、`read_only`、`read_write`） |
| `runtime_generation` | bigint | 可空 |
| `idle_expires_at` / `hard_expires_at` / `last_reconciled_at` / `terminated_at` | timestamptz | 可空 |

核心安全防线：
- `CREATE UNIQUE INDEX uq_sandboxes_exclusive_data_writer ON sandboxes (mounted_data_generation_id) WHERE mounted_data_generation_id IS NOT NULL AND mount_mode = 'read_write' AND status IN ('provisioning', 'ready', 'running', 'stopping')`（数据库级杜绝同一 SQLite 副本出现双写实例；`stopping` 期间持续占锁直至确认 `terminated`）。
- `CREATE UNIQUE INDEX uq_sandboxes_provider_ext ON sandboxes (provider, external_instance_id) WHERE external_instance_id IS NOT NULL`。

### 51. `application_environments`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` | bigint | NOT NULL FK `projects(id) ON DELETE CASCADE` |
| `kind` | text | `owner_preview`、`share_demo`、`historical_preview`（独立临时演示库）、`candidate_preview`、`verification`、`development` |
| `status` | text | NOT NULL DEFAULT `'provisioning'`（`provisioning`、`ready`、`switching`、`recovering`、`unavailable`、`deleting`、`deleted`） |
| `active_version_id` | bigint | 可空，同项目复合 FK `project_versions(project_id, id)` |
| `active_data_generation_id` | bigint | 可空，复合 FK `(id, active_data_generation_id) -> application_data_generations(environment_id, id)` |
| `active_sandbox_id` | bigint | 可空 FK `sandboxes(id) ON DELETE SET NULL` |
| `runtime_generation` | bigint | NOT NULL DEFAULT `1` `CHECK (runtime_generation >= 1)` |
| `uploads_storage_key` | text | 可空，按环境隔离的应用运行期 `/data/uploads` 目录键，版本交接不重复拷贝 |
| `switching_operation_id` | bigint | 可空 FK `project_operations(id) ON DELETE SET NULL` |
| `last_activity_at` / `expires_at` | timestamptz | NOT NULL / 可空（`owner_preview` 为 `NULL`） |

约束：`CREATE UNIQUE INDEX uq_app_env_owner_preview ON application_environments (project_id) WHERE kind = 'owner_preview' AND status <> 'deleted'`；`CHECK ((status = 'switching') = (switching_operation_id IS NOT NULL))`。

### 52. `application_data_generations`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `environment_id` | bigint | PK / NOT NULL FK `application_environments(id) ON DELETE CASCADE` |
| `generation_number` / `parent_generation_id` | bigint | NOT NULL `CHECK (generation_number >= 1)` / 可空自引用 |
| `storage_key` | text | NOT NULL UNIQUE（平台受控 SQLite 目录键，含 WAL/SHM） |
| `schema_version` / `migration_manifest_digest` | text | NOT NULL / 可空 |
| `status` | text | NOT NULL DEFAULT `'creating'`（`creating`、`ready`、`retired`、`failed`、`deleting`、`deleted`） |
| `has_accepted_writes` | boolean | NOT NULL DEFAULT `false`（单向闩锁：新版接收真实写入即置 `true`，严禁回切旧副本） |
| `size_bytes` / `retired_at` / `deleted_at` | bigint / timestamptz | 可空 |

约束与索引：`UNIQUE (environment_id, generation_number)`；`UNIQUE (environment_id, id)`；`INDEX (status, retired_at) WHERE status IN ('retired', 'failed')`。

### 53. `application_migrations`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`operation_id bigint NOT NULL FK project_operations(id) ON DELETE CASCADE`、`environment_id bigint NOT NULL FK application_environments(id) ON DELETE CASCADE`、`source_data_generation_id bigint FK application_data_generations(id)`、`target_data_generation_id bigint NOT NULL FK application_data_generations(id)`、`expected_version_id bigint`、`from_schema_version text`、`to_schema_version text NOT NULL`、`migration_digest text NOT NULL`、`status text NOT NULL DEFAULT 'pending'`（`pending`、`running`、`succeeded`、`failed`、`unknown`）、`sandbox_id bigint FK sandboxes(id) ON DELETE SET NULL`、`reconciled_at timestamptz`、`error_code text`、`started_at timestamptz`、`finished_at timestamptz`。
- 约束：`UNIQUE (target_data_generation_id, migration_digest)`。

### 54. `project_previews`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`environment_id bigint NOT NULL FK application_environments(id) ON DELETE CASCADE`、`build_id bigint NOT NULL FK project_builds(id)`、`version_id bigint`、`candidate_id bigint FK delivery_candidates(id) ON DELETE SET NULL`、`sandbox_id bigint FK sandboxes(id) ON DELETE SET NULL`、`kind text NOT NULL`（`owner_current`、`candidate`、`historical`、`share_demo`）、`subdomain_label text NOT NULL UNIQUE`（泛域名 `*.preview.<domain>` 独立 Origin 子域标签）、`runtime_generation bigint NOT NULL`、`status text NOT NULL DEFAULT 'starting'`（`starting`、`ready`、`sleeping`、`expired`、`failed`、`revoked`）、`internal_port integer`、`access_expires_at timestamptz`、`last_accessed_at timestamptz NOT NULL DEFAULT now()`。
- 索引：`INDEX (environment_id, status)`、`INDEX (project_id, kind, status)`。

### 55. `demo_sessions`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL`、`share_id bigint NOT NULL`、`version_id bigint NOT NULL`、`environment_id bigint NOT NULL UNIQUE FK application_environments(id) ON DELETE CASCADE`、`visitor_token_hash text NOT NULL UNIQUE`、`auto_login_suppressed boolean NOT NULL DEFAULT false`（主动退出后置 `true`，刷新不强登）、`status text NOT NULL DEFAULT 'active'`（`active`、`invalidated`、`expired`、`cleaned`）、`last_accessed_at timestamptz NOT NULL DEFAULT now()`（与分享期限独立计时，连续闲置 7 天清理）。
- 约束与索引：复合 FK `(project_id, share_id) -> project_shares(project_id, id)`、`(project_id, version_id) -> project_versions(project_id, id)`；`INDEX (last_accessed_at, id) WHERE status = 'active'`。

## 域 9：Outbox、归档与安全审计（3 张表）

### 56. `outbox_events`

- 列：`id bigint PK`、`event_id text NOT NULL UNIQUE`、`aggregate_type text NOT NULL`、`aggregate_id bigint NOT NULL`、`topic text NOT NULL`（`queue:agent-execution`、`queue:app-verification`、`queue:background`、`pubsub:operation-events`）、`event_type text NOT NULL`、`payload jsonb NOT NULL`、`status text NOT NULL DEFAULT 'pending'`（`pending`、`publishing`、`published`、`failed`）、`attempt_count integer NOT NULL DEFAULT 0`、`max_attempts integer NOT NULL DEFAULT 20`、`next_attempt_at timestamptz NOT NULL DEFAULT now()`、`lease_owner text`、`lease_expires_at timestamptz`、`published_at timestamptz`、`last_error text`、`created_at timestamptz NOT NULL DEFAULT now()`。
- 索引：`INDEX (next_attempt_at, id) WHERE status IN ('pending', 'publishing')`。

### 57. `event_archives`

- 列：`id bigint PK`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`operation_id bigint NOT NULL FK project_operations(id) ON DELETE CASCADE`、`stream_kind text NOT NULL`（`operation_events`、`agent_trace`、`tool_logs`）、`sequence_from bigint NOT NULL`、`sequence_to bigint NOT NULL CHECK (sequence_to >= sequence_from)`、`record_count integer NOT NULL CHECK (record_count >= 0)`、`format_version integer NOT NULL DEFAULT 1`、`storage_key text NOT NULL UNIQUE`、`sha256 text NOT NULL`、`size_bytes bigint NOT NULL`、`status text NOT NULL DEFAULT 'writing'`（`writing`、`verified`、`purging`、`purged`）、`verified_at timestamptz`、`purged_at timestamptz`、`created_at timestamptz NOT NULL DEFAULT now()`。

### 58. `audit_events`

- 职责：安全与权限审计记录；**项目彻底清理时去关联脱敏保留**。
- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`workspace_id bigint FK workspaces(id) ON DELETE SET NULL`、`project_id bigint FK projects(id) ON DELETE SET NULL`、`actor_user_id bigint FK users(id) ON DELETE SET NULL`、`action text NOT NULL`（`admin_init`、`admin_password_reset`、`share_created`、`share_revoked`、`share_link_copied`、`remix_granted`、`remix_revoked`、`asset_grant_updated`、`workspace_recovered`、`project_trashed`、`project_restored`、`project_purged`、`delivery_confirmed`）、`target_type text NOT NULL`、`target_ref text`、`outcome text NOT NULL`（`succeeded`、`denied`、`failed`）、`metadata jsonb NOT NULL DEFAULT '{}'::jsonb`（严禁包含密钥、令牌、链接原文或业务数据）、`created_at timestamptz NOT NULL DEFAULT now()`。
- 索引：`INDEX (workspace_id, created_at DESC)`、`INDEX (project_id, created_at DESC) WHERE project_id IS NOT NULL`、`INDEX (action, created_at DESC)`。
