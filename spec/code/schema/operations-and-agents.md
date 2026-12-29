# 物理模型：操作、智能体与模型（域 4–6）

本文件定义 22 张表。`project_operations`、`agent_runs`、`project_restores` 完整字段与转换见[项目操作](../operations.md)，此处补齐其余运行时、上下文与成本账目表。

## 域 4：项目操作与 Agent Runtime（12 张表）

### 21–23. `project_operations` / `agent_runs` / `project_restores`

- 沿用[项目操作](../operations.md)定义；`project_operations` 增设 `detail_purged_at timestamptz`（终态 30 天内部明细清理标记）及部分索引 `INDEX idx_operations_detail_purge ON project_operations (finished_at, id) WHERE finished_at IS NOT NULL AND detail_purged_at IS NULL`。
- 写入互斥索引：`CREATE UNIQUE INDEX uq_project_operations_active_writer ON project_operations (project_id) WHERE kind IN ('build', 'restore') AND finished_at IS NULL`；`CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL))`。
- `agent_runs` 共享主键 `operation_id`（另含 `project_id`、`conversation_id`、`input_message_id`、`approved_plan_artifact_id`、`approved_design_artifact_id`、`orchestrator_version`、`runtime_version`、`strategy_snapshot`），复合 FK `(project_id, conversation_id, input_message_id) -> messages(project_id, conversation_id, id)`，单列 FK `approved_design_artifact_id -> artifacts(id) ON DELETE SET NULL` 与部分索引 `INDEX idx_agent_runs_approved_design_artifact ON agent_runs (approved_design_artifact_id) WHERE approved_design_artifact_id IS NOT NULL`。
- `project_restores` 共享主键 `operation_id`（另含 `project_id`、`source_version_id`、`compatibility_report_id`、`created_at`），不依赖会话与消息。

### 24. `operation_instructions`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `operation_id` | bigint | NOT NULL，复合 FK `project_operations(project_id, id) ON DELETE CASCADE` |
| `conversation_id` / `message_id` | bigint | NOT NULL，复合 FK `messages(project_id, conversation_id, id)` |
| `client_submit_id` / `delivery_mode` | text | NOT NULL，同操作去重；`delivery_mode` 默认 `steer`（即时转向），可选 `append_at_safe_point`（安全点追加） |
| `status` | text | NOT NULL DEFAULT `'pending'`（`pending`、`evaluating`、`merged`、`awaiting_confirmation`、`rejected`、`deferred_after_commit`、`cancelled`） |
| `scope_decision` / `applied_input_revision` | text / integer | 可空（`in_scope`、`out_of_scope`）/ 合并后输入修订 |
| `interrupted_execution_id` / `interaction_id` | bigint | 可空 FK `agent_executions(id) ON DELETE SET NULL`（记录被 Steer 中断的尝试）/ 可空 FK `operation_interactions(id)` |

约束与索引：`UNIQUE (operation_id, client_submit_id)`；`INDEX idx_op_instructions_unresolved ON operation_instructions (operation_id, created_at) WHERE status IN ('pending', 'evaluating', 'awaiting_confirmation')`（版本提交事务必须核对为空）。

### 25. `agent_tasks`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `run_id` | bigint | NOT NULL，`run_id` FK `agent_runs(operation_id) ON DELETE CASCADE` |
| `role` / `kind` | text | `product_manager`/`architect`/`designer`/`engineer`/`qa_engineer`；`analyze`/`plan`/`design`/`design_preview`/`architect`/`implement`/`verify`/`repair` |
| `title` / `goal` | text | NOT NULL |
| `status` | text | NOT NULL DEFAULT `'pending'`（`pending`、`blocked`、`ready`、`running`、`waiting_for_user`、`succeeded`、`failed`、`skipped`、`cancelled`） |
| `input_revision` | integer | NOT NULL |
| `current_execution_id` | bigint | 可空 FK `agent_executions(id)` |
| `attempt_count` / `max_attempts` | integer | 默认 `0` / `3`，`CHECK (attempt_count >= 0 AND max_attempts >= 1)` |
| `input_artifact_ids` / `output_artifact_id` | jsonb / bigint | 默认 `'[]'` / 可空 FK `artifacts(id)` |
| `error_code` / `started_at` / `finished_at` | text / timestamptz | 可空 |

约束与索引：`UNIQUE (run_id, id)`；`INDEX (run_id, status)`；`INDEX (project_id, status)`。

### 26. `agent_task_dependencies`

- 列：`run_id bigint NOT NULL`、`task_id bigint NOT NULL`、`depends_on_task_id bigint NOT NULL`。
- 约束：`PRIMARY KEY (run_id, task_id, depends_on_task_id)`；`CHECK (task_id <> depends_on_task_id)`；复合 FK `(run_id, task_id)` 与 `(run_id, depends_on_task_id)` 均引用 `agent_tasks(run_id, id) ON DELETE CASCADE`（无环由编排层写入前校验）。

### 27. `agent_executions`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `run_id` / `task_id` | bigint | NOT NULL，复合 FK `(run_id, task_id) -> agent_tasks(run_id, id) ON DELETE CASCADE` |
| `attempt_number` | integer | NOT NULL `CHECK (attempt_number >= 1)` |
| `status` | text | NOT NULL DEFAULT `'created'`（`created`、`running`、`succeeded`、`failed`、`cancelled`、`interrupted`） |
| `worker_id` | text | 可空 |
| `lease_generation` | bigint | NOT NULL DEFAULT `1` `CHECK (lease_generation >= 1)` |
| `lease_expires_at` / `heartbeat_at` | timestamptz | 可空，短期技术租约 |
| `sandbox_id` | bigint | 可空 FK `sandboxes(id) ON DELETE SET NULL` |
| `model_profile_snapshot` | jsonb | NOT NULL |
| `role_version` / `toolset_version` | text | NOT NULL |
| `result_artifact_id` / `error_code` | bigint / text | 可空 |
| `started_at` / `finished_at` | timestamptz | 可空 |

约束与索引：`UNIQUE (task_id, attempt_number)`；`CREATE UNIQUE INDEX uq_agent_executions_live_task ON agent_executions (task_id) WHERE status IN ('created', 'running')`；`INDEX (lease_expires_at) WHERE status = 'running'`。

### 28. `agent_steps`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`operation_id bigint NOT NULL FK project_operations(id) ON DELETE CASCADE`、`task_id bigint NOT NULL FK agent_tasks(id) ON DELETE CASCADE`、`execution_id bigint NOT NULL FK agent_executions(id) ON DELETE CASCADE`、`sequence integer NOT NULL CHECK (sequence >= 1)`、`kind text NOT NULL`、`title text NOT NULL`、`summary text`、`status text NOT NULL DEFAULT 'running'`（`running`、`succeeded`、`failed`、`cancelled`）、`artifact_id bigint FK artifacts(id)`、`duration_ms bigint`、`started_at timestamptz NOT NULL DEFAULT now()`、`finished_at timestamptz`。
- 约束：`UNIQUE (execution_id, sequence)`。

### 29. `agent_tool_calls`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `operation_id` / `task_id` / `execution_id` | bigint | NOT NULL FK（`ON DELETE CASCADE`） |
| `step_id` | bigint | 可空 FK `agent_steps(id) ON DELETE SET NULL` |
| `sequence` | integer | NOT NULL `CHECK (sequence >= 1)` |
| `tool_name` / `model_tool_call_id` | text | NOT NULL / 可空 |
| `status` | text | NOT NULL DEFAULT `'pending'`（`pending`、`running`、`succeeded`、`failed`、`cancelled`、`unknown`） |
| `side_effect_level` / `external_op_id` | text | `read_only`/`sandbox_write`/`stateful_external`；后者用于 `unknown` 对账 |
| `sanitized_args` / `result_summary` | jsonb | NOT NULL / 可空（严禁含密钥或未脱敏敏感内容） |
| `result_object_key` / `duration_ms` / `error_code` | text / bigint / text | 大输出外置对象键 / 耗时 / 错误码 |

约束与索引：`UNIQUE (execution_id, sequence)`；`INDEX (operation_id, status) WHERE status = 'unknown'`。终态 30 天后清理明细，未决 `unknown` 先转业务对账记录。

### 30. `operation_interactions`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `operation_id` | bigint | NOT NULL，复合 FK `project_operations(project_id, id) ON DELETE CASCADE` |
| `task_id` | bigint | 可空 FK `agent_tasks(id) ON DELETE SET NULL` |
| `kind` | text | `clarification`、`plan_approval`、`delivery_confirmation`、`scope_change_confirmation`、`base_version_confirmation`、`screenshot_confirmation`、`external_api_downgrade` |
| `blocking_scope` | text | NOT NULL（`operation`、`task`） |
| `status` | text | NOT NULL DEFAULT `'pending'`（`pending`、`answered`、`rejected`、`expired`、`superseded`、`cancelled`） |
| `prompt_payload` / `binding_snapshot` | jsonb | NOT NULL；后者绑定版本、计划修订、候选、影响评估、分享范围、素材或截图摘要 |
| `decision_payload` / `answered_by_user_id` | jsonb / bigint | 可空 |
| `expires_at` / `resolved_at` | timestamptz | 审批有效期（到期仅改卡片为 `expired`，不终止 Operation）/ 决断时间 |

约束：`CHECK ((status = 'pending') = (resolved_at IS NULL))`；`CREATE UNIQUE INDEX uq_interactions_pending_op ON operation_interactions (operation_id) WHERE blocking_scope = 'operation' AND status = 'pending'`；`CREATE UNIQUE INDEX uq_interactions_pending_task ON operation_interactions (task_id) WHERE blocking_scope = 'task' AND status = 'pending'`。

### 31. `operation_checkpoints`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL`、`operation_id bigint NOT NULL`（复合 FK `project_operations(project_id, id) ON DELETE CASCADE`）、`kind text NOT NULL`（`pause`、`waiting_for_user`、`worker_drain`、`delivery_gate`）、`schema_version integer NOT NULL DEFAULT 1`、`input_revision integer NOT NULL`、`base_version_id bigint`、`temp_commit_oid text`、`temp_git_ref text`、`resume_cursor jsonb NOT NULL`、`is_active boolean NOT NULL DEFAULT true`、`released_at timestamptz`。
- 索引：`INDEX (operation_id, created_at DESC) WHERE is_active = true`。未完成操作依赖的检查点不受 30 天清理影响。

### 32. `operation_events`

- 列：`id bigint PK`、`project_id bigint NOT NULL`、`operation_id bigint NOT NULL`（复合 FK `project_operations(project_id, id) ON DELETE CASCADE`）、`sequence bigint NOT NULL CHECK (sequence >= 1)`、`event_type text NOT NULL`、`protocol_version integer NOT NULL DEFAULT 1`、`visibility text NOT NULL`（`user`、`internal`）、`task_id bigint FK agent_tasks(id) ON DELETE SET NULL`、`execution_id bigint FK agent_executions(id) ON DELETE SET NULL`、`payload jsonb NOT NULL`、`created_at timestamptz NOT NULL DEFAULT now()`。
- 约束与索引：`UNIQUE (operation_id, sequence)`；`INDEX (operation_id, visibility, sequence)`。

## 域 5：产物、上下文与长期记忆（7 张表）

### 33. `artifacts` 与 34. `artifact_dependencies`

- `artifacts`：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`logical_key text NOT NULL`、`revision integer NOT NULL CHECK (revision >= 1)`、`kind text NOT NULL`（`plan`、`architecture`、`design`、`handoff`、`compatibility_report`、`impact_assessment`、`verification_report`、`evaluation_report`）、`source_operation_id bigint FK project_operations(id) ON DELETE SET NULL`、`source_execution_id bigint FK agent_executions(id) ON DELETE SET NULL`、`base_version_id bigint`、`input_revision integer NOT NULL DEFAULT 1`、`content_json jsonb`、`storage_key text`、`sha256 text NOT NULL`、`created_at timestamptz NOT NULL DEFAULT now()`。约束：`UNIQUE (project_id, logical_key, revision)`、`UNIQUE (project_id, id)`、`CHECK (content_json IS NOT NULL OR storage_key IS NOT NULL)`。
- `artifact_dependencies`：`artifact_id bigint NOT NULL FK artifacts(id) ON DELETE CASCADE`、`depends_on_artifact_id bigint NOT NULL FK artifacts(id) ON DELETE RESTRICT`、`PRIMARY KEY (artifact_id, depends_on_artifact_id)`、`CHECK (artifact_id <> depends_on_artifact_id)`。

### 35. `agent_context_epochs`

- 列：`id bigint PK`、`project_id bigint NOT NULL`、`run_id bigint NOT NULL FK agent_runs(operation_id) ON DELETE CASCADE`、`execution_id bigint NOT NULL FK agent_executions(id) ON DELETE CASCADE`、`epoch_number integer NOT NULL CHECK (epoch_number >= 1)`、`prefix_digest text NOT NULL`、`model_provider text NOT NULL`、`model_name text NOT NULL`、`provider_continuation_meta jsonb`、`status text NOT NULL DEFAULT 'active'`（`active`、`compacted`、`closed`）、`created_at timestamptz NOT NULL DEFAULT now()`、`closed_at timestamptz`。
- 约束与索引：`UNIQUE (execution_id, epoch_number)`；部分唯一索引 `uq_context_epochs_active_execution ON (execution_id) WHERE status = 'active'`，保证同一 Execution 最多一个 active Epoch。

### 36. `agent_messages`

- 列：`id bigint PK`、`project_id bigint NOT NULL`、`operation_id bigint NOT NULL FK project_operations(id) ON DELETE CASCADE`、`execution_id bigint NOT NULL FK agent_executions(id) ON DELETE CASCADE`、`epoch_id bigint NOT NULL FK agent_context_epochs(id) ON DELETE CASCADE`、`sequence integer NOT NULL CHECK (sequence >= 1)`、`role text NOT NULL`（`system`、`user`、`assistant`、`tool`）、`content_blocks jsonb NOT NULL`、`tool_call_pair_id text`、`turn_index integer`、`tool_batch_id text`、`payload_object_key text`、`token_count integer`、`created_at timestamptz NOT NULL DEFAULT now()`。
- 约束与索引：`UNIQUE (execution_id, epoch_id, sequence)`；`INDEX (operation_id)`。终态 30 天清理。

### 37. `agent_context_checkpoints`

- 列：`id bigint PK`、`project_id bigint NOT NULL`、`operation_id bigint NOT NULL FK project_operations(id) ON DELETE CASCADE`、`execution_id bigint NOT NULL FK agent_executions(id) ON DELETE CASCADE`、`from_epoch_id bigint NOT NULL FK agent_context_epochs(id) ON DELETE CASCADE`、`to_epoch_id bigint FK agent_context_epochs(id) ON DELETE SET NULL`、`covered_through_sequence integer NOT NULL`、`input_revision integer NOT NULL`、`summary_payload jsonb NOT NULL`、`verified_against_raw_at timestamptz`、`created_at timestamptz NOT NULL DEFAULT now()`。

- 约束与索引：部分唯一索引 `uq_context_checkpoint_from_epoch ON (from_epoch_id) WHERE to_epoch_id IS NOT NULL`，支持旧 Epoch 的成功切换去重；普通索引 `idx_context_checkpoint_execution_created ON (execution_id, created_at DESC, id DESC)` 用于恢复记录查询。

### 38. `project_memories` 与 39. `conversation_summaries`

- `project_memories`：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`version_id bigint`（可空；`NULL` 表示 V1 交付前的项目根记忆，非空时复合 FK `(project_id, version_id) -> project_versions(project_id, id)`）、`category text NOT NULL`（`requirement`、`constraint`、`decision`、`architecture`、`auth_rule`、存量兼容 `delivery_summary`）、`source_type text NOT NULL`（`user_explicit`、`model_inferred`、存量兼容 `operation`）、`source_ref jsonb NOT NULL`、`content text NOT NULL`、`status text NOT NULL DEFAULT 'active'`（`active`、`superseded`）、`superseded_by_id bigint FK project_memories(id)`、`dedupe_key text`（可空，并发写入幂等键）。索引：`INDEX (project_id, status, version_id)`；部分唯一索引 `uq_project_memories_dedupe ON (project_id, dedupe_key) WHERE dedupe_key IS NOT NULL`。
- `conversation_summaries`：`id bigint PK`、`project_id bigint NOT NULL`、`conversation_id bigint NOT NULL`（复合 FK `conversations(project_id, id) ON DELETE CASCADE`）、`covered_through_message_seq bigint NOT NULL`、`bound_version_id bigint`、`summary_text text NOT NULL`、`structured_facts jsonb NOT NULL DEFAULT '{}'::jsonb`、`created_at timestamptz NOT NULL DEFAULT now()`。索引：`INDEX (conversation_id, covered_through_message_seq DESC)`。

## 域 6：模型调用、预算预留与长期成本账目（3 张表）

### 40. `model_requests`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`workspace_id bigint NOT NULL FK workspaces(id)`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`operation_id bigint FK project_operations(id) ON DELETE CASCADE`、`media_job_id bigint FK media_generation_jobs(id) ON DELETE CASCADE`、`background_job_key text`（可空，记忆提取/会话摘要等独立后台任务归属键）、`task_id bigint FK agent_tasks(id) ON DELETE SET NULL`、`execution_id bigint FK agent_executions(id) ON DELETE SET NULL`、`epoch_id bigint FK agent_context_epochs(id) ON DELETE SET NULL`、`purpose text NOT NULL`（`planning`、`coding`、`design`、`image_generation`、`video_generation`、`verification`、`repair`、`summarization`、`impact_analysis`）、`provider text NOT NULL`、`endpoint_id text NOT NULL`、`model_name text NOT NULL`、`provider_request_id text`、`status text NOT NULL DEFAULT 'in_flight'`（`in_flight`、`succeeded`、`failed`、`cancelled`、`timeout`）、`usage_source text NOT NULL DEFAULT 'unknown'`（`reported`、`estimated`、`unknown`）、`total_input_tokens bigint`、`uncached_input_tokens bigint`、`cache_read_tokens bigint`、`cache_write_tokens bigint`、`output_tokens bigint`、`reasoning_tokens bigint`、`provider_usage_raw jsonb`、`pricing_snapshot jsonb NOT NULL`、`cost_amount numeric(18, 8)`、`cost_currency text NOT NULL DEFAULT 'USD'`、`ttft_ms bigint`、`duration_ms bigint`、`error_code text`、`started_at timestamptz NOT NULL DEFAULT now()`、`finished_at timestamptz`。
- 约束与索引：`CHECK (operation_id IS NOT NULL OR media_job_id IS NOT NULL OR background_job_key IS NOT NULL)`；`INDEX (operation_id, created_at)`、`INDEX (media_job_id, created_at) WHERE media_job_id IS NOT NULL`、`INDEX (background_job_key, created_at) WHERE background_job_key IS NOT NULL`、`INDEX (workspace_id, created_at DESC)`、`INDEX (provider, model_name, created_at DESC)`。

### 41. `usage_reservations`

- 列：`id bigint PK`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`operation_id bigint FK project_operations(id) ON DELETE CASCADE`、`media_job_id bigint FK media_generation_jobs(id) ON DELETE CASCADE`、`background_job_key text`（可空）、`execution_id bigint FK agent_executions(id) ON DELETE SET NULL`、`model_request_id bigint FK model_requests(id) ON DELETE SET NULL`、`reserved_tokens bigint NOT NULL CHECK (reserved_tokens >= 0)`、`reserved_cost numeric(18, 8) NOT NULL CHECK (reserved_cost >= 0)`、`cost_currency text NOT NULL DEFAULT 'USD'`、`status text NOT NULL DEFAULT 'reserved'`（`reserved`、`settled`、`released`、`pending_reconciliation`）、`settled_cost numeric(18, 8)`、`expires_at timestamptz NOT NULL`。
- 约束与索引：`CHECK (operation_id IS NOT NULL OR media_job_id IS NOT NULL OR background_job_key IS NOT NULL)`；`INDEX (operation_id, status) WHERE status IN ('reserved', 'pending_reconciliation')`、`INDEX (media_job_id, status) WHERE media_job_id IS NOT NULL AND status IN ('reserved', 'pending_reconciliation')`、`INDEX (background_job_key, status) WHERE background_job_key IS NOT NULL AND status IN ('reserved', 'pending_reconciliation')`、`INDEX (model_request_id)`（覆盖预算准入与用量查询的 join）。

### 42. `operation_usage_summaries`

- 职责：操作、媒体任务与后台记忆/摘要任务的长期成本汇总；30 天明细清理后继续可读，**项目彻底清理时去关联脱敏保留**。
- 列：`id bigint PK`、`workspace_id bigint NOT NULL FK workspaces(id)`、`project_id bigint FK projects(id) ON DELETE SET NULL`、`operation_id bigint UNIQUE FK project_operations(id) ON DELETE SET NULL`、`media_job_id bigint UNIQUE FK media_generation_jobs(id) ON DELETE SET NULL`、`background_job_key text UNIQUE`（可空，独立后台任务汇总键）、`operation_kind text NOT NULL`（含 `memory_extraction`、`conversation_summary`）、`operation_outcome text`、`request_count integer NOT NULL DEFAULT 0`、`failed_request_count integer NOT NULL DEFAULT 0`、`total_input_tokens bigint NOT NULL DEFAULT 0`、`cache_read_tokens bigint NOT NULL DEFAULT 0`、`cache_write_tokens bigint NOT NULL DEFAULT 0`、`output_tokens bigint NOT NULL DEFAULT 0`、`reasoning_tokens bigint NOT NULL DEFAULT 0`、`total_cost numeric(18, 8) NOT NULL DEFAULT 0`、`cost_currency text NOT NULL DEFAULT 'USD'`、`provider_model_breakdown jsonb NOT NULL DEFAULT '{}'::jsonb`、`has_unknown_usage boolean NOT NULL DEFAULT false`、`has_pending_reconciliation boolean NOT NULL DEFAULT false`、`finished_at timestamptz`、`updated_at timestamptz NOT NULL DEFAULT now()`。
- 索引：`INDEX (workspace_id, finished_at DESC)`、`INDEX (project_id) WHERE project_id IS NOT NULL`。
