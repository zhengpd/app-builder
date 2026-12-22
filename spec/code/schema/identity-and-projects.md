# 物理模型：身份、项目与对话（域 1–3）

本文件定义 20 张表，遵循[物理模型总览](README.md)的类型与防越界约束。所有独立表均含 `created_at timestamptz NOT NULL DEFAULT now()`，可变表含 `updated_at timestamptz NOT NULL DEFAULT now()`。

## 域 1：身份、个人空间与两步恢复（6 张表）

### 1. `users`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | 主键 / 唯一 NanoID |
| `kind` / `status` | text / text | 默认 `anonymous` / `active`（`active`、`disabled`） |
| `locale` | text | 默认 `zh-CN`（`zh-CN`、`en-US`），恢复空间后保留界面语言偏好 |

### 2. `sessions`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | 主键 / 唯一 NanoID |
| `user_id` | bigint | NOT NULL FK `users(id)` |
| `token_hash` | text | NOT NULL UNIQUE（SHA-256 摘要，禁存明文） |
| `expires_at` / `last_seen_at` | timestamptz | NOT NULL，默认滑动 90 天（可配置） |
| `revoked_at` / `revoked_reason` | timestamptz / text | 可空（`logout`、`workspace_recovered`、`security_revoke`） |

索引：`INDEX (user_id, expires_at DESC) WHERE revoked_at IS NULL`。

### 3. `workspaces`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | 主键 / 唯一 NanoID |
| `kind` | text | NOT NULL DEFAULT `'personal'`（`personal`、`team`） |
| `owner_user_id` | bigint | NOT NULL FK `users(id)` |
| `name` | text | NOT NULL |

约束：`CREATE UNIQUE INDEX uq_workspaces_personal_owner ON workspaces (owner_user_id) WHERE kind = 'personal'`。

### 4. `workspace_members`

- 列：`workspace_id bigint NOT NULL FK workspaces(id)`、`user_id bigint NOT NULL FK users(id)`、`role text NOT NULL DEFAULT 'owner'`、`created_at timestamptz NOT NULL DEFAULT now()`。
- 约束：`PRIMARY KEY (workspace_id, user_id)`；索引 `INDEX (user_id)`。

### 5. `workspace_recovery_codes`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` | bigint identity | PK |
| `workspace_id` | bigint | NOT NULL FK `workspaces(id)` |
| `code_hash` | text | NOT NULL UNIQUE |
| `status` | text | NOT NULL DEFAULT `'active'`（`active`、`consumed`、`revoked`） |
| `issued_by_session_id` | bigint | 可空 FK `sessions(id) ON DELETE SET NULL` |
| `consumed_at` / `revoked_at` | timestamptz | 可空 |

约束：`CREATE UNIQUE INDEX uq_recovery_codes_active_ws ON workspace_recovery_codes (workspace_id) WHERE status = 'active'`；`CHECK ((status = 'consumed') = (consumed_at IS NOT NULL))`；`CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))`。

### 6. `workspace_recovery_attempts`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `workspace_id` / `old_recovery_code_id` | bigint | NOT NULL FK `workspaces(id)` / `workspace_recovery_codes(id)` |
| `pending_new_code_hash` / `device_token_hash` | text | NOT NULL UNIQUE（Step 1 待确认新码摘要 / 受限设备凭据摘要） |
| `confirm_idempotency_key` | text | 可空，Step 2 确认时写入 |
| `status` | text | NOT NULL DEFAULT `'pending'`（`pending`、`completed`、`aborted`、`expired`、`superseded`） |
| `expires_at` / `confirmed_at` | timestamptz | NOT NULL / 可空 |
| `result_session_id` / `result_recovery_code_id` | bigint | 可空 FK `sessions(id)` / `workspace_recovery_codes(id)` `ON DELETE SET NULL` |
| `encrypted_result_session_token` / `key_version` | text | 可空，用 `HKDF(device_token, server_secret)` AEAD 加密的短期会话令牌，仅原设备在未过期且结果会话未撤销时可解密领取，到期置空 |

约束与索引：`CHECK ((status = 'completed') = (confirmed_at IS NOT NULL AND result_session_id IS NOT NULL AND result_recovery_code_id IS NOT NULL))`；`INDEX (old_recovery_code_id) WHERE status = 'pending'`；`INDEX (expires_at) WHERE encrypted_result_session_token IS NOT NULL`。

## 域 2：项目、分享、Remix、资产与幂等（7 张表）

### 7. `projects`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `workspace_id` / `created_by_user_id` | bigint | NOT NULL FK `workspaces(id)` / `users(id)` |
| `name` / `name_source` / `status` | text | NOT NULL / 默认 `auto`（`auto`、`user`，防自动命名覆盖手动改名）/ 默认 `active`（`active`、`trashed`、`purging`） |
| `current_version_id` | bigint | 可空，复合 FK `(id, current_version_id) -> project_versions(project_id, id)` |
| `thumbnail_asset_id` | bigint | 可空 FK `assets(id) ON DELETE SET NULL` |
| `archived_at` | timestamptz | 可空，仅控制列表归属，不参与执行/分享权限判定 |
| `deleted_at` / `purge_after` | timestamptz | 可空，入回收站时写 `deleted_at + 7d` |
| `last_activity_at` | timestamptz | NOT NULL DEFAULT `now()` |

约束与索引：`CHECK ((status = 'active') = (deleted_at IS NULL AND purge_after IS NULL))`；`INDEX (workspace_id, last_activity_at DESC, id DESC) WHERE status = 'active' AND archived_at IS NULL`；`INDEX (workspace_id, archived_at DESC, id DESC) WHERE status = 'active' AND archived_at IS NOT NULL`；`INDEX (purge_after, id) WHERE status = 'trashed'`。

### 8. `project_origins`

- 列：`project_id bigint PRIMARY KEY FK projects(id) ON DELETE CASCADE`、`origin_kind text NOT NULL DEFAULT 'remix'`、`source_project_id bigint FK projects(id) ON DELETE SET NULL`、`source_version_id bigint FK project_versions(id) ON DELETE SET NULL`、`source_share_id bigint FK project_shares(id) ON DELETE SET NULL`、`source_version_number bigint NOT NULL`、`copied_at timestamptz NOT NULL`。
- 源项目进入 `purging` 时显式清空 `source_project_id`、`source_version_id`、`source_share_id`，保留非识别性复制记录，禁止级联删除副本。

### 9. `project_shares`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `created_by_user_id` | bigint | NOT NULL FK `projects(id) ON DELETE CASCADE` / `users(id)` |
| `token_hash` | text | NOT NULL UNIQUE（访问鉴权） |
| `encrypted_token` / `key_version` | text | NOT NULL，独立管理密钥 AEAD 加密，支持所有者跨设备复制 |
| `expires_at` | timestamptz | 可空（`NULL` 表示长期有效，默认 `now() + 7d`） |
| `revoked_at` / `revoked_reason` | timestamptz / text | 可空（`owner_revoked`、`regenerated`、`private_delivery`、`project_trashed`、`expired_cleanup`） |

约束：`UNIQUE (project_id, id)`；`CREATE UNIQUE INDEX uq_project_shares_unrevoked ON project_shares (project_id) WHERE revoked_at IS NULL`。

### 10. `project_remix_grants`

- 列：`id bigint PK`、`project_id bigint NOT NULL`、`share_id bigint NOT NULL`、`version_id bigint NOT NULL`、`granted_by_user_id bigint NOT NULL FK users(id)`、`asset_manifest_digest text NOT NULL`、`revoked_at timestamptz`、`revoked_reason text`、`created_at timestamptz NOT NULL DEFAULT now()`。
- 约束：复合 FK `(project_id, share_id) -> project_shares(project_id, id)`、`(project_id, version_id) -> project_versions(project_id, id)`；`CREATE UNIQUE INDEX uq_remix_grants_active ON project_remix_grants (share_id, version_id) WHERE revoked_at IS NULL`。

### 11. `assets`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `workspace_id` / `project_id` | bigint | NOT NULL FK `workspaces(id)` / 可空 FK `projects(id) ON DELETE CASCADE`（首提交前可空） |
| `uploaded_by_user_id` | bigint | 可空 FK `users(id)` |
| `source` | text | NOT NULL（`user_upload`、`preview_screenshot`、`verification_evidence`、`generated_asset`、`remix_copy`） |
| `mime_type` / `original_filename` | text | NOT NULL |
| `size_bytes` / `sha256` | bigint / text | NOT NULL，`CHECK (size_bytes >= 0)` |
| `storage_key` | text | NOT NULL UNIQUE（无业务语义随机键） |
| `status` | text | NOT NULL DEFAULT `'ready'`（`uploading`、`ready`、`deleting`、`deleted`） |

约束与索引：`UNIQUE (project_id, id)`；`INDEX (workspace_id, created_at DESC)`；`INDEX (project_id, status)`。

### 12. `asset_redistribution_grants`

- 列：`id bigint PK`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`asset_id bigint NOT NULL FK assets(id) ON DELETE CASCADE`、`granted_by_user_id bigint NOT NULL FK users(id)`、`revoked_at timestamptz`、`created_at timestamptz NOT NULL DEFAULT now()`。
- 约束：`CREATE UNIQUE INDEX uq_asset_redistribution_active ON asset_redistribution_grants (project_id, asset_id) WHERE revoked_at IS NULL`。

### 13. `idempotency_keys`

- 列：`id bigint PK`、`actor_scope text NOT NULL`、`operation_type text NOT NULL`（`first_submit`、`message_submit`、`restore_create`、`operation_retry`、`instruction_append`、`remix_create`、`admin_reset`）、`idempotency_key text NOT NULL`、`request_digest text NOT NULL`、`status text NOT NULL DEFAULT 'in_progress'`（`in_progress`、`completed`、`failed`）、`response_status_code integer`、`response_payload jsonb`、`resource_type text`、`resource_id bigint`、`expires_at timestamptz NOT NULL`。
- 约束与索引：`UNIQUE (actor_scope, operation_type, idempotency_key)`；`INDEX (expires_at)`。同键不同 `request_digest` 必须拒绝。

## 域 3：会话、消息、需求与验收集合（7 张表）

### 14. `conversations`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`created_by_user_id bigint NOT NULL FK users(id)`、`title text NOT NULL`、`status text NOT NULL DEFAULT 'active'`（`active`、`archived`）、`next_message_sequence bigint NOT NULL DEFAULT 1 CHECK (next_message_sequence >= 1)`、`last_message_at timestamptz`。
- 约束与索引：`UNIQUE (project_id, id)`；`INDEX (project_id, last_message_at DESC NULLS LAST, id DESC)`。

### 15. `messages`

| 列 | 类型 | 约束与说明 |
|---|---|---|
| `id` / `public_id` | bigint identity / text | PK / 唯一 NanoID |
| `project_id` / `conversation_id` | bigint | NOT NULL，复合 FK `conversations(project_id, id) ON DELETE CASCADE` |
| `sequence` | bigint | NOT NULL `CHECK (sequence >= 1)` |
| `role` / `type` | text | `user`/`assistant`/`system`；`chat`/`plan_card`/`delivery_result`/`error_notice`/`instruction_followup` |
| `status` | text | NOT NULL DEFAULT `'completed'`（`pending`、`streaming`、`completed`、`failed`、`cancelled`） |
| `content` / `metadata` | text / jsonb | NOT NULL，后者含 Visual Edit 元素与源码定位引用 |
| `client_message_id` | text | 可空，会话内提交幂等标识 |
| `operation_id` | bigint | 可空 FK `project_operations(id) ON DELETE SET NULL`（输入消息先落库再由 `agent_runs` 引用，无双向非空循环） |

约束：`UNIQUE (conversation_id, sequence)`；`UNIQUE (project_id, conversation_id, id)`；`CREATE UNIQUE INDEX uq_messages_client_id ON messages (conversation_id, client_message_id) WHERE client_message_id IS NOT NULL`。

### 16. `message_assets`

- 列：`message_id bigint NOT NULL FK messages(id) ON DELETE CASCADE`、`asset_id bigint NOT NULL FK assets(id) ON DELETE RESTRICT`、`usage_kind text NOT NULL`（`style_reference`、`web_asset`、`issue_screenshot`）、`sort_order integer NOT NULL CHECK (sort_order >= 0)`、`selection_meta jsonb`（选区坐标、目标版本与截图确认记录）。
- 主键：`PRIMARY KEY (message_id, sort_order)`；索引 `INDEX (asset_id)`。

### 17. `project_requirements`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`logical_key text NOT NULL`、`revision integer NOT NULL CHECK (revision >= 1)`、`title text NOT NULL`、`description text NOT NULL`、`source_type text NOT NULL`（`user_message`、`interaction_answer`、`plan_artifact`、`followup_instruction`）、`source_ref_id bigint`、`status text NOT NULL DEFAULT 'active'`（`active`、`superseded`、`degraded_demo`、`removed`）、`superseded_by_id bigint FK project_requirements(id)`、`change_reason text`、`introduced_in_operation_id bigint FK project_operations(id) ON DELETE SET NULL`。
- 约束：仅持有写入权的 Build 写入本表，并行只读 Plan 仅产出计划 Artifact。`UNIQUE (project_id, logical_key, revision)`、`UNIQUE (project_id, id)`、`INDEX (project_id, status)`。

### 18. `acceptance_criteria`

- 列：`id bigint PK`、`public_id text NOT NULL UNIQUE`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`requirement_id bigint`（复合 FK `(project_id, requirement_id) -> project_requirements(project_id, id)`）、`logical_key text NOT NULL`、`revision integer NOT NULL CHECK (revision >= 1)`、`category text NOT NULL`（`build`、`runtime`、`functional`、`persistence`、`auth_permission`、`visual`、`external_api_unverified`）、`severity text NOT NULL DEFAULT 'blocking'`（`blocking`、`warning`）、`description text NOT NULL`、`assertion_spec jsonb NOT NULL`、`status text NOT NULL DEFAULT 'active'`（`active`、`superseded`、`removed`）、`superseded_by_id bigint FK acceptance_criteria(id)`、`change_reason text`。
- 约束：`UNIQUE (project_id, logical_key, revision)`、`UNIQUE (project_id, id)`、`INDEX (project_id, status)`。

### 19. `acceptance_sets` 与 20. `acceptance_set_items`

- `acceptance_sets`：`id bigint PK`、`project_id bigint NOT NULL FK projects(id) ON DELETE CASCADE`、`digest text NOT NULL`、`created_by_operation_id bigint FK project_operations(id) ON DELETE SET NULL`、`created_at timestamptz NOT NULL DEFAULT now()`；约束 `UNIQUE (project_id, id)`、`UNIQUE (project_id, digest)`。
- `acceptance_set_items`：`acceptance_set_id bigint NOT NULL FK acceptance_sets(id) ON DELETE CASCADE`、`criterion_id bigint NOT NULL FK acceptance_criteria(id)`、`PRIMARY KEY (acceptance_set_id, criterion_id)`。
