# App Builder 运行与运维手册

## 1. 本地开发启动

1. 复制环境变量模板并按需调整：
   ```bash
   cp .env.example .env
   ```
2. 构建生成应用沙箱基础镜像（预装 `fullstack-ts-v1` 离线依赖）并启动本地 PostgreSQL 16、Redis 7 与 OpenSandbox：
   ```bash
   docker build -t app-builder/sandbox-base:v1 -f infra/Dockerfile.sandbox-base .
   docker compose -f infra/docker-compose.dev.yml up -d --wait
   ```
3. 执行数据库迁移（58 张表 + 后置延迟外键）：
   ```bash
   pnpm --filter @app-builder/backend db:migrate
   ```
4. 分别启动后端与前端开发进程：
   ```bash
   pnpm dev:api
   pnpm dev:preview-proxy
   pnpm dev:worker
   pnpm dev:web
   ```

## 2. 分层测试与静态门禁

| 命令 | 说明 |
|---|---|
| `pnpm check` | Vite+ 统一静态检查（Oxfmt 4 空格 + Oxlint 500 行/文件、50 行/函数、领域边界） |
| `pnpm typecheck` | 全 Monorepo 严格 TypeScript 检查（含双语键 100% 对等） |
| `pnpm test` | 默认仅执行单元测试层（`*.test.{ts,tsx}`，毫秒级反馈） |
| `pnpm test -- --infra` | 显式执行真实 PostgreSQL + Redis + 本地存储测试层（`*.infra.test.ts`）；需先启动并配置外部 PG/Redis |
| `node scripts/test-context-infra.mjs [测试文件...]` | 自建隔离临时 PostgreSQL + Redis（自动选择空闲端口）、执行 `db:migrate` 后运行上下文运行时集成测试，结束自动清理临时进程与数据目录 |
| `pnpm test -- --browser` | 显式执行 Vite+ Browser Mode（headless Chromium）组件与页面测试（`*.browser.test.{ts,tsx}`） |
| `pnpm test -- --all` | 一次性执行全部分层测试（`unit` + `infra` + `browser`） |
| `pnpm test:e2e` | 原生 Playwright 全栈端到端测试（`e2e/*.spec.ts`） |
| `pnpm build` | 全量构建 `contracts`、`backend` 与 `app-web` |

## 3. 单机 Linux 生产部署

1. 在宿主机准备持久数据根目录（默认 `/var/lib/app-builder`，严禁使用 `/tmp`）。
2. 生成 4 个彼此独立、长度 ≥ 32 字节的随机密钥写入 `.env`：
   - `AB_SESSION_SECRET`
   - `AB_RECOVERY_KDF_SECRET`
   - `AB_SHARE_CREDENTIAL_KEY_V1`
   - `AB_PREVIEW_COOKIE_SECRET`
3. 构建沙箱基础镜像，使用 [infra/docker-compose.prod.yml](../infra/docker-compose.prod.yml) 与 [infra/Caddyfile](../infra/Caddyfile) 启动全栈服务（内置 `migrate` 初始化服务与 `opensandbox` 编排）：
   ```bash
   docker build -t app-builder/sandbox-base:v1 -f infra/Dockerfile.sandbox-base .
   docker compose -f infra/docker-compose.prod.yml up -d --build
   ```
4. 分享凭据密钥轮换（D7）：新增 `AB_SHARE_CREDENTIAL_KEY_V2` 并切换 `AB_SHARE_CREDENTIAL_ACTIVE_VERSION=v2`，保留旧密钥直至历史链接撤销或重加密完成。

## 4. Agent Context Runtime 迁移、恢复与回滚

### 4.1 增量迁移 `0002_agent_context_checkpoints`

- 新增 4 个可空列：`agent_messages.turn_index`、`agent_messages.tool_batch_id`、`project_operations.worker_id`、`project_operations.worker_lease_expires_at`；新增 3 个索引：`uq_context_checkpoint_from_epoch`（部分唯一）、`idx_context_checkpoint_execution_created`、`uq_context_epochs_active_execution`（部分唯一）。不新增表、不改写历史数据。
- 发布顺序：先执行 `pnpm --filter @app-builder/backend db:migrate`，确认 `drizzle.__drizzle_migrations` 新增 `0002` 记录，再滚动重启 Worker 与 API。避免新旧 Worker 同时接管同一未完成 Operation；旧代码不认识 Worker claim，滚动窗口内由 claim 过期后恢复扫描接管。
- 迁移纪律：数据库结构变更一律先改 Drizzle Schema，再运行 `pnpm --filter @app-builder/backend db:generate`（内部先 `tsc` 再 diff），禁止手改迁移 SQL、snapshot 或 `_journal.json` 时间戳。已应用到持久库的迁移不得原地修改，只能新增后续迁移；未提交且未应用迁移需要调整时回到上一迁移基线重新生成。

### 4.2 Worker claim 与故障恢复参数

- Operation claim 租约 60s，Worker 每 15s 续租；进程退出或任务结束时按当前 `worker_id` 条件释放。Execution 租约同为 60s / 15s 续租。孤儿扫描在 claim 租约过期且无存活 Execution（或行无 claim 且 `updated_at` 超过 120s）时触发。
- Build 自动恢复条件：存在 `kind = 'workspace'` 且 `is_active` 的快照、无未对账 `unknown` / 不允许自动重放的 `stateful_external` 成功副作用，且快照 `created_at` 不早于最近一次 `sandbox_write`（含 `failed` / `unknown`）更新时间；不满足时 Operation 置 `failed`，不盲目从旧快照重放。
- 技术重跑预算：`createRoleTaskRows` 只统计同一 Run 内相同 `(kind, title)` 且状态为未成功（`pending/blocked/ready/running/failed`）的历史 Task，递增新 Task 的 `attempt_count`；超过 `max_attempts`（默认 3）时以 `BUDGET_EXCEEDED` 拒绝建任务，辅助 brief 不吞该错误，由当前持 claim Worker 收口 Operation `failed`。已成功任务在 HITL 澄清恢复或跨阶段重放时不挤占该技术预算；正常业务 `repair` / `verify` 轮标题含轮次号，按独立签名计数。
- 恢复直投队列在短事务内先锁 Operation 行、复核状态与 claim 租约并条件推进 `updatedAt` 节流时间（锁后仍新鲜则跳过），再生成基于该时间戳的 `jobId` 投递，避免随机 jobId 在队列积压时每轮扫描重复补投，也避免固定旧 `updatedAt` 的 jobId 在失败后永久去重。`queued/preparing` 扫描跳过 claim 租约仍有效的行。
- Restore runner 在启动前原子获取 claim（仅 `queued/preparing`），并在状态转换与候选提交时校验 `expectedStatus` / `expectedWorkerId`；`cancelling` 状态的 Restore 由执行入口和孤儿扫描（已纳入 `kind='restore'`）条件收口为 `cancelled`，避免占用 active-writer 唯一索引。`restoredFromVersionId` 随版本插入在同一提交事务内写入，不在提交后单独补写。
- 中断模型调用对账：恢复将 `in_flight` 请求条件迁移为 `timeout`（`error_code = 'EXECUTION_INTERRUPTED'`）并同事务记一次请求/失败计数；预留保持 `pending_reconciliation`，直到供应商迟到真实用量到达后结算一次。

### 4.3 回滚边界

- 优先回滚应用代码，**保留 `0002` 新增的可空列和索引**，不执行 `DROP COLUMN`。回滚前停止或隔离仍在使用新 Worker claim 的 Worker，避免旧代码在不清除新字段语义的情况下接管。
- 旧版本应用回滚后，数据库中已落盘的 Checkpoint / journal 属于内部明细，按终态 30 天保留策略清理；不得为回滚清空业务审批、正式版本或工具副作用记录。
