# PostgreSQL 物理模型总览

本目录定义首版 PostgreSQL 全部 **58 张物理表**的目标结构，覆盖 [P01–P57](../../product/acceptance.md) 及已确认决策。实施迁移时以此为准；[项目操作](../operations.md)保留 `project_operations` 的主表细则，[状态机契约](../state-machines.md)约束各状态字段的合法转换。

首版**不建**正式托管表（`project_deployments`、`project_environments`）、商业计费表、独立运营后台表，也不为 `source_blobs`、`snapshot_files` 或 `async_jobs` 建镜像表。角色、技能、工具、模型策略和受控全栈模板随代码版本管理。

## 分域文档导航

| 文档 | 覆盖领域 | 表数量 |
|---|---|---:|
| [身份、项目与对话](identity-and-projects.md) | 域 1 身份与两步恢复、域 2 项目/分享/Remix/资产/幂等、域 3 会话/需求/验收集合 | 20 |
| [操作、智能体与模型](operations-and-agents.md) | 域 4 项目操作与 Agent Runtime、域 5 产物/上下文/记忆、域 6 模型与成本账目 | 22 |
| [交付、运行与基础设施](delivery-and-runtime.md) | 域 7 Git/构建/候选/版本/验证、域 8 沙箱/应用环境/数据代次/迁移/预览/演示、域 9 Outbox/归档/审计 | 16 |

## 全局类型与约束约定

- **主键**：独立实体采用 `id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY`；1:1 扩展表（`agent_runs`、`project_restores`、`project_origins`）与纯关联表采用共享主键或复合主键。
- **对外标识**：外部可寻址资源使用 `public_id text NOT NULL UNIQUE`（21 位 NanoID），不暴露自增主键，不得把知道 ID 当作授权。
- **状态枚举**：全部使用 `text`（**禁止 PostgreSQL 原生 enum type**）。应用层 TypeScript 常量 + Zod 负责值域校验；数据库层使用 `CHECK` 强制状态与时间戳/关联字段的组合不变量。
- **命名与度量**：表名复数 `snake_case`，列名单数 `snake_case`；外键 `<entity>_id`，创建者 `created_by_user_id`，发起者 `initiated_by_user_id`；时间统一 `timestamptz`（`_at`），耗时 `bigint`（`_ms`），大小 `bigint`（`_bytes`），计数 `integer`/`bigint`（`_count`），金额 `numeric(18, 8)` + `cost_currency text`。
- **跨项目防越界**：所有项目内实体建立 `UNIQUE (project_id, id)`，子表优先采用复合外键 `(project_id, parent_id)` 引用父表，数据库级杜绝跨项目关联。
- **循环外键建表顺序**：以下 5 对表存在可空双向指针引用（`projects.current_version_id` ↔ `project_versions`、`agent_tasks.current_execution_id` ↔ `agent_executions`、`application_environments.{active_data_generation_id, active_sandbox_id}` ↔ `application_data_generations` / `sandboxes`、`delivery_candidates.latest_verification_run_id` ↔ `verification_runs`、`delivery_candidates.committed_version_id` ↔ `project_versions`）。初始 Migration 须先创建全部表结构，再通过 `ALTER TABLE ... ADD CONSTRAINT` 追加上述后置外键（必要时配合 `DEFERRABLE INITIALLY DEFERRED`），避免建表依赖循环。

## 全局行锁顺序（防死锁约定）

所有跨表 PostgreSQL 短事务必须严格按以下自顶向下顺序获取 `SELECT ... FOR UPDATE` 行锁：

1. `workspaces`
2. `projects`
3. `conversations`
4. `project_operations`
5. `agent_tasks` / `delivery_candidates` / `project_shares` / `operation_interactions`
6. `application_environments`
7. `application_data_generations` / `sandboxes`

严禁跨模型调用、Git I/O、Sandbox 命令、SQLite 文件复制或浏览器验证持有数据库事务。外部副作用统一采用「短事务置状态 → 事务外执行 → 短事务条件核对并提交」三段式，详见[执行一致性](../execution.md)。

## 关键短事务边界

| 事务 | 原子写入内容 |
|---|---|
| 首次发送 | 抢占 `idempotency_keys` → 插入 `projects`、`project_repositories`、`conversations`、`messages`、绑定 `assets`、`project_operations`、`agent_runs`、初始 `agent_tasks`、`operation_events`、`outbox_events` → 更新 `idempotency_keys = completed` |
| 正式版本提交 | 锁 `projects` → `project_operations` → `delivery_candidates` → `project_shares` → `application_environments` → 核对未取消、执行权、无未决 `operation_instructions`、预期版本指针、候选 `ready`、必要验证 `passed`、高影响及分享审批有效且绑定未变、交接副本 `ready` 且无其他写实例 → 分配 `version_number`、写 `project_versions` 与 `project_version_assets`、更新 `projects.current_version_id`、候选置 `committed`、推进 `application_environments`（版本/数据代次/`runtime_generation + 1`）、私有交付时同事务撤销 `project_shares`、旧 `project_remix_grants` 失效、操作置 `succeeded` 与 `finished_at`、写事件与激活 Outbox |
| 两步空间恢复确认 | 锁 `workspaces` → `workspace_recovery_codes` → `workspace_recovery_attempts` → 核对设备凭据、未过期、旧码仍 `active` → 消费旧码、撤销该空间全部旧 `sessions`、插入新 `active` 恢复码与新会话、同旧码其余尝试置 `superseded`、写短期加密结果与 `audit_events` |

## 数据保留与清理优先级

| 优先级 | 清理边界 | 说明 |
|---|---|---|
| 1（最高） | 未完成操作检查点保护 | 非终态 `project_operations` 关联的 `operation_checkpoints`、候选 Git Ref、当前或交接中的 `application_data_generations` 禁止清理 |
| 2 | 项目 7 天回收站到期清理 | 优先于 30 天明细期；彻底删除项目业务数据、源码、SQLite、应用上传目录、对话、附件与执行明细；按[来源保留](../data-model.md)断开 `project_origins`；保留去关联脱敏的 `operation_usage_summaries` 与 `audit_events` |
| 3 | 终态内部明细 30 天清理 | 从 `project_operations.finished_at + 30d` 清理 `agent_messages`、`agent_tool_calls`（未决 `unknown` 留存对账摘要）、高频内部 `operation_events` 及对应 `event_archives` 和对象副本，标记 `detail_purged_at` |
| 4 | 访客演示 7 天闲置清理 | 按 `demo_sessions.last_accessed_at + 7d` 独立清理，清理前锁行复核最近访问时间 |
| 5 | 未删除项目长期保留 | 不因不活跃自动删除；磁盘告警时限制新增并保留既有项目访问；长期异机备份后置 |
