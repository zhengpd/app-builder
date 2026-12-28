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
3. 执行数据库迁移（59 张表 + 后置延迟外键）：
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
| `pnpm test:e2e` | 原生 Playwright 全栈端到端测试（`e2e/*.spec.ts`）。默认通过 `scripts/test-e2e-isolated.mjs` 启动一次性临时 PostgreSQL + Redis（自动迁移与销毁），不写入开发库/主 Redis，避免本机常驻 Worker 误消费 E2E 任务；支持透传 `--workers=1` 等 Playwright 参数 |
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

### 3.1 小内存主机（如 2 vCPU / 2 GB RAM）构建并发与内存配置

- 预览沙箱默认配额为 `0.5 vCPU / 1024 MB RAM / 128 PIDs`（上限封顶而非预分配：冷启动构建 `vite build && tsc` 实测峰值约 370–450 MB，构建完成后运行态常驻内存仅几十到一百多 MB），构建命令显式带 `NODE_OPTIONS=--max-old-space-size=512`，避免 Node 在 cgroup 限额下默认堆上限过低导致 `tsc` OOM。
- 并发闸门与 Agent Build 并发相互独立：预览冷启动受 `AB_PREVIEW_MAX_CONCURRENT_BUILDS`（默认 `1`）在单个 `preview-proxy` 进程内 FIFO 排队，复用健康沙箱不占名额；Agent Build 受 `AB_MAX_CONCURRENT_BUILDS`（代码默认 `4`，每个 Build 沙箱上限 2048 MB）约束。2 vCPU / 2 GB 主机生产 `.env` 必须显式设置：
  ```dotenv
  AB_MAX_CONCURRENT_BUILDS=1
  AB_PREVIEW_MAX_CONCURRENT_BUILDS=1
  ```
- 该主机不要扩多 `preview-proxy` 副本（信号量是进程内的，多副本会成倍放大同时构建数）；建议配置至少 2 GB Swap 兜底瞬时峰值，防止内核 OOM Killer 杀掉 PostgreSQL 或 Worker。预览排队期间 `/__ab/exchange` 立即 302 换票，后续页面请求在代理内等待唤醒完成（若极端多预览排队接近 Node 默认 300s 请求超时，客户端可能先超时，但已在运行的构建不会被中途取消）。若出现容器退出码 137（cgroup/宿主 OOM Kill，区别于 V8 堆上限的退出码 134），优先降低并发或升级宿主机内存。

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

## Run 预算升级与排障

- 试用部署采用 `AB_DEFAULT_RUN_MAX_COST_USD=10` 和 `AB_DEFAULT_RUN_MAX_DURATION_SECONDS=3600`。Plan 与 Build 分别计量。仓库费用默认值仍为 `2.0` USD，默认有效执行时间为 `3600` 秒，默认自动修复轮次为 `3`。
- **上线门禁——先排空旧版在途 Run**：旧版快照（`budget_snapshot` 非 `policy_version = 2`，含仅含 `max_cost` 的快照或 `NULL`）在排空窗口内仍从当前 env 读取 `AB_*_MAX_MODEL_TURNS` 与 `AB_RUN_MAX_MODEL_REQUESTS_*`，修改这些旧 env 会影响残留旧 Run。因此上线前必须先执行只读检查确认计数为 `0`（终态与 `paused`/`waiting_for_user` 等非活动状态也要核对：`status` 不在 `succeeded`/`failed`/`cancelled` 且属于 Plan/Build 的行全部排空或恢复推进至 `policy_version = 2` 新 Run）：
  ```sql
  select count(*) from project_operations
  where kind in ('plan', 'build')
    and status not in ('succeeded', 'failed', 'cancelled')
    and coalesce(budget_snapshot ->> 'policy_version', '') <> '2';
  ```
  排空未完成前不要重建/切换全部 Worker 到新策略环境；排空完成后新创建的 Run 均在首次领取时固化 `policy_version = 2` 快照。`budget_snapshot IS NULL` 的旧在途 Run 在首次被新版 Worker 领取时也会初始化为 `policy_version = 2` 快照——若要求严格排空旧配置语义，应确保在途非终态行计数为 `0` 再上线。
- 索引迁移 `0003`（`idx_usage_reservations_model_request`）只包含 `CREATE INDEX`（普通 btree 索引，作用于 `usage_reservations.model_request_id`），用于消除预算准入和用量汇总 join 的全表扫描。回滚应用代码时保留该索引即可，不执行 `DROP INDEX`。
- 新版 Run（`budget_snapshot.policy_version = 2`）另带持久化的内部异常请求保护：Plan `1024` 次、Build `4096` 次（全角色、重试与压缩共享计数），触发时记录 `details.reason = "RUN_REQUEST_SAFETY_LIMIT"`。旧变量 `AB_RUN_MAX_MODEL_REQUESTS_BUILD/PLAN` 只作用于旧版快照，不再限制新版 Run。该保护阈值高于当前已观测正常任务样本，尚未完成大规模评测分布标定；若正常交付频繁触发，须按决策记录重新评估而不是改回低阈值。
- `AB_MODEL_ENDPOINTS_JSON` 中每个端点必须配置正整数 `contextWindowTokens`、`maxOutputTokens`（小于上下文窗口）与非负有限 USD 单价。修改后须重启/重建 API 与 Worker 容器使配置加载生效；配置非法会在启动校验阶段失败，不会静默回退为零成本。
- 除上方排空门禁外，部署切换窗口内避免向旧队列继续投递无法排空的新任务。回滚前排空带有 `policy_version = 2` 新版快照的在途 Run，避免不理解新快照语义的旧 Worker 接管。回滚与上线均保留用量台账、未决预留和历史正式版本。
- 修改 Compose 的 Worker 环境后重建 Worker 容器，使用新 Plan 或 Build 验证。`policy_version = 2` 快照的上限与已累计时间不会随当前环境变量变化（排空窗口内未排空的旧快照除外）。
- 检查 `project_operations.budget_snapshot` 的 `policy_version`、`max_cost`、`duration_limit_ms`、`elapsed_ms`、`request_limit`。执行中 `active_since_ms` 表示尚未结清的活动区间。状态为等待或暂停时，该区间已关闭。
- 预算终止查看关联 `error_notice` 消息的 `metadata.errorDetail` 与 `metadata.budgetDiagnostic`，用 `operation_id` 对照 Worker 日志。请求数和已结算费用可查 `model_requests`，活动和待对账预留可查 `usage_reservations`。费用不足时应把下一次请求预留纳入判断。
- `PLATFORM_INSTRUMENTATION_FAILED` 表示正常预览注入构建失败且关闭注入的对照构建成功。此时保留 QA 失败证据并结束自动源码修复，对照产物不会作为通过交付的证据。验证详情保存在 `verification_runs.summary.controlBuild`。
- **暂停/取消即时中断排障**：`interrupt`（暂停）与 `stop`（取消）请求在 API 事务内将 `status` 写为 `pausing` / `cancelling` 并立即关闭预算时钟，同事务写入 outbox 主题 `pubsub:operation-control`，经 dispatcher 发布到 Redis `ab:operation:control` 频道。Worker 启动独立订阅连接（`enableReadyCheck: false`）订阅该频道并 abort 活跃模型流与沙箱命令。若用户看到任务长时间停在 `pausing` 但预算 `elapsed_ms` 已不再增长，属 Worker 未收到或未处理中断消息：检查 outbox 中 `topic = 'pubsub:operation-control'` 行是否 `published`、Worker 日志 `operation_control_listener_redis_error` 告警；Worker 仍会在下一个 turn 边界通过 DB 状态兜底收口到 `paused`。暂停/取消收口状态为 `paused`/`cancelled`（非 `failed`），首次 QA 前或 QA 中因预算到期终止会写入一条 `inconclusive` 验证记录（未执行项为 `not_executed`），工作台 Quality 页直接展示该失败候选报告。

## 5. 异步视频生成（Seedance 2.6）配置与迁移

- **增量迁移 `0005`**：新增 `media_generation_jobs` 表（物理表 58 → 59），并在 `model_requests`、`usage_reservations` 与 `operation_usage_summaries` 上新增可空 `media_job_id` 外键及 `operation_id IS NOT NULL OR media_job_id IS NOT NULL` 校验约束。不改写历史数据，先执行 `pnpm --filter @app-builder/backend db:migrate` 再重启 API 与 Worker。
- **Demo 部署开关与配额**：代码默认 `AB_VIDEO_PROVIDER=none` 关闭视频生成。启用时配置 `VOLCENGINE_ARK_API_KEY`、`AB_VIDEO_PROVIDER=volcengine_seedance` 与 `AB_VIDEO_MODEL=doubao-seedance-2-6-261215`（或方舟推理接入点 `ep-...`）；发起层默认 `720p`、`5s`、`mp4`、`generate_audio=false`、单工作空间并发 `1`、单项目最多 `3` 条；下载层保留 `200 MB` 安全熔断与 `> 25 MB` 软提示。本地离线测试与 CI 可设 `AB_VIDEO_PROVIDER=mock`。
- **回滚边界**：优先将 `AB_VIDEO_PROVIDER` 切回 `none` 并回滚应用代码，保留新增表与可空列，不执行破坏性 `DROP`。
