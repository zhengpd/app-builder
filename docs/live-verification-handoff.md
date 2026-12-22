# 本地实测总结与服务器 LIVE 交接清单

本文诚实区分 **本地已完成自动化实测项** 与 **需在目标 Linux 生产/预发环境复验的 LIVE 项**，不以替身测试冒充真实外部环境验证。

## 1. 本地已自动化实测范围

| 验证层 | 实测覆盖 |
|---|---|
| 单元测试（`pnpm test`） | 契约信封与 SSE 游标、配置生产安全守卫与脱敏日志、操作/交互状态机、DeepSeek 用量归一化与缺视觉模型拒图（D22）、上下文压缩与冷恢复、DAG 调度/熔断/`unknown` 对账、受控模板与导出剥离（P09/P46）、6 步 SQLite 交接与单向防回退闩锁、泛域名标签与 Visual Edit 起源校验、SSE reducer 去重合并、8 命名空间双语对等与 23 错误码覆盖 |
| 基础设施集成测试（`pnpm test -- --infra`） | 真实 PostgreSQL 16（58 表、零 PG 原生 enum、写锁/独占挂载锁/单分享/单待答交互/跨项目复合 FK/延迟循环 FK）、真实 Redis 7（限流 + BullMQ + Pub/Sub）、项目列表摘要与游标分页、D8 两步恢复与发起/确认幂等重放、首次发送原子事务与幂等冲突 `409`、Outbox 投递、并发 HITL 竞态 `[200, 409]`、失效 HITL 路由重验、暂停附带素材原子恢复、SSE 补读、V1 原子提交、截图确认 API、应用管理员初始化/重置串行化、公开分享访客演示生命周期、素材授权阻断与 Remix、独立 Restore、D17 回收站彻底清理断链保审计 |
| 浏览器组件测试（`pnpm test -- --browser`） | Vite+ Browser Mode（Chromium）实测首页与工作台渲染、中英双语零刷新切换保草稿、HITL 审批卡与 `Steer`/`Append`/`Interrupt`/`Stop` 交互、首页附件粘贴/失败/移除阻断提交、公开分享访客演示 `previewUrl` 与退出确认移除 iframe |
| 原生 Playwright E2E（`pnpm test:e2e`） | 实测真实 API + PostgreSQL + Redis + Vite+ Dev Server + Chromium 跨路由主流程（Home → Workspace 真实快照/HITL/操作控制/双语草稿保留/四标签右栏 → Delivery → Recovery 恢复码切换 → Public Share 与撤销 `410`），以及入口页 Plan 提交、恢复断网同键重试、恢复码主动轮换回归 |
| 全栈运行时冒烟（API + Worker + Preview Proxy + OpenSandbox） | 实测真实 PostgreSQL 16 + Redis 7 + 自托管 OpenSandbox（`app-builder/sandbox-base:v1`）：匿名会话 → 提交 Build → Outbox/BullMQ → Worker 编排与 OpenSandbox 离线构建校验 → Bare Git 提交与 V1 原子交付 → Preview 票据换发 → Preview Proxy 按需唤醒 OpenSandbox 预览实例并反代返回 200 HTML 与 CSP 安全头（模型层使用替身适配器，真实 `DEEPSEEK_API_KEY` 质量列入下方 LIVE 项） |
| 生产镜像构建实测 | 实测 `Dockerfile.sandbox-base`、`Dockerfile.backend`（含 workspace 生产依赖与 `git`）与 `Dockerfile.web` 全量构建通过 |

## 2. 需在目标 Linux / LIVE 环境复验的交接清单

以下 3 类验证依赖宿主机之外的真实凭据或 Linux 内核特性，须在上线前由运维/Owner 在目标服务器复验：

1. **真实 DeepSeek API 生成与回归质量（`LIVE`）**：配置真实 `DEEPSEEK_API_KEY` 后，对 P02 / P03 / P04 / P11 执行端到端真实生成与多轮修复评估，核对真实 token 用量、成本快照与业务回归通过率。
2. **Linux OpenSandbox / gVisor 容器网络隔离**：在 Linux 宿主机复验生成应用容器在 `--network none` / `sandbox_net`（`internal: true`）下彻底无法访问外网及平台 PostgreSQL / Redis 内网端口（P09 / P25 / P54）。
3. **公网泛域名 HTTPS 证书（`*.preview.<domain>`）**：在配置真实 DNS 泛解析与 Caddy ACME DNS-01 凭据后，复验公网 `https://<label>.preview.<domain>` 独立 Origin 隔离、预览 Cookie 作用域与 `frame-ancestors` CSP 头（P54）。
4. **长上下文与连续压缩的真实模型质量 / 成本 / 缓存（`LIVE`）**：在配置真实 `DEEPSEEK_API_KEY` 后，实测多次 Tier 2 压缩后的目标与约束保留率、前缀缓存命中率与净费用。当前本地证据来自确定性 Mock 适配器与隔离 PostgreSQL，未执行 100～500 轮基准或连续 5 次以上压缩的真实模型评测。

## 3. 后端运行时链路状态

预览网关、交付主链路与基础 Plan/Build 恢复已打通并通过本地分层自动化测试与真实 OpenSandbox 端到端冒烟（上下文与执行恢复的实测边界见第 4 节）：

- **预览网关完整转发与 Visual Edit 桥接**：已打通 `owner_current` / `candidate` / `historical` / `share_demo` 的短期票据换发、子域 Cookie 鉴权、按需 OpenSandbox 唤醒、`/__ab/visual-edit-bridge.js` 托管、Redis Pub/Sub 缓存失效与 `409 PREVIEW_VERSION_STALE` 守卫。
- **Plan → Build、HITL 询问、上下文压缩与脉络召回**：已打通 Plan 批准自动转 Build、拒绝收口、`request_clarification` 询问挂起与带答案恢复、请求前完整输入预算门禁、供应商超窗后最多一次强制 Tier 2 重试、16 KB 工具结果外置与 `tool_result_read` 回读、85% Tier 2 结构化 Checkpoint 原子切换与协议 journal 恢复、版本谱系 `project_memories` 召回、多模态资产处理、交付审批门禁与后台滚动会话摘要。
- **执行恢复与 Worker 所有权守卫**：已落地 `project_operations` Worker claim（60s TTL、15s 续租、Worker 启动前原子获取并释放时清空）与 Execution fence；恢复覆盖 `running` / `pausing` / `cancelling` 及无活跃 Execution 的孤儿状态；Build 自动恢复要求工作副本快照覆盖最近一次非只读沙箱写入且无未对账 `unknown` / 风险外部副作用；技术重跑按同一任务签名累计 `agent_tasks.attempt_count` 并受 `max_attempts` 约束。
- **应用管理员运行时凭据下发与缩略图采集**：已打通 HMAC 签名调用 `/__ab/internal/bootstrap-admin` 与 `reset-admin`（无活跃沙箱时优雅降级 `pending_runtime`），以及交付后异步生成项目缩略图资产并写回 `projects.thumbnail_asset_id`。

## 4. 2026-12-23 Agent Context Runtime 收敛实测记录与实现边界

### 4.1 本轮实测通过的证据

- **迁移与 Schema 一致性**：`0002_agent_context_checkpoints` 由 `pnpm --filter @app-builder/backend db:generate` 生成，随后再运行 `db:generate` 返回无 schema diff。使用官方 `drizzle-kit migrate` 在隔离 PostgreSQL 验证：空库直接初始化成功（3 条迁移记录）；先迁移 `0000/0001` 并写入历史 `project_operations` 行再升级到 `0002` 成功，历史行新列保持 `NULL` 且 3 个新索引全部建立。本地开发库 `127.0.0.1:5432/app_builder` 已实际应用 `0002`（迁移记录由 2 条变为 3 条，4 个新列、3 个新索引已核对存在）。
- **单元测试**：`pnpm test` **102/102 全绿**；覆盖预算阈值与 85% 压缩判断、低于阈值不改写历史消息、脱敏后内联截断输出、工作副本恢复消息去重与动态尾最后注入、压缩批次选择、既有健康检查与预览 Cookie 断言同步。
- **隔离集成测试**：通过 `node scripts/test-context-infra.mjs`（默认运行 3 个文件：`context-runtime.infra.test.ts` 13 项、`context-recovery-guards.infra.test.ts` 6 项、`restore-claim-guards.infra.test.ts` 2 项，共 **21/21 全绿**；脚本可跨目录运行并自动清理进程与目录）覆盖：真实模型压缩 Epoch 切换与每次尝试预留/结算及汇总一致性、跨 Execution 程序事实合并与带代码围栏/超长 note 摘要解析容错及非字符串 note 拒绝保留原 Epoch、压缩后无连续 assistant 相邻、工具外置引用归属/真 `executeToolCall` 16 KB 外置脱敏/put 失败降级/多字节分页无损往返、脱敏幂等、Worker 失败写入 ownership 守卫与终态条件转换不覆盖 `succeeded`、过期 Worker 工作副本恢复与旧执行 fence、无 Execution 孤儿恢复、无快照 Build 拒绝盲目重放、steer 按原行为合并且不递增 `input_revision`、恢复时按 operation_instructions 补回已 merged 但未写 journal 的 Steer（已入 journal 或被压缩移除的旧用户消息不复活）、脱敏幂等与方括号包裹秘密脱敏、未成功任务签名 `max_attempts` 上限与已成功任务/新修复轮隔离、辅助 brief 预算超限错误透传、中断模型请求记账与顺序/并发迟到真实用量结算幂等、快照未覆盖失败沙箱写入时禁止自动重试、供应商超窗一次重试成功与持续超窗只重试一次、`finish_reason: length` 判失败、摘要非法 JSON 保留原 active Epoch、HITL 转换失败抛错不改 `pausing`、Restore `cancelling` 从执行入口与孤儿扫描双路收口为 `cancelled`、`commitDeliveryCandidate` 的 `expectedWorkerId` 正反守卫与 `restoredFromVersionId` 同事务写入。另用同一脚本重跑既有 `phase10-12-integration`、`operation-workbench`、`phase04-operations-outbox` 集成测试（5/5 通过），覆盖 Restore 与交付主链路。
- **静态与构建门禁**：`pnpm typecheck` 与 `pnpm build` 通过。

### 4.2 当前实现与目标契约的已知差距（不得当作已完成）

- **75% Tier 1 中途改写**：`model-context.md` 仍保留 75% 轻量裁剪目标契约；当前生产循环为保证前缀缓存与协议简单性，在低于 85% 时不改写历史工具参数/结果，仅使用源头 16 KB 外置和 85% Tier 2 Checkpoint 压缩。旧四段摘录压缩分支已移除。
- **Steer 范围评估与 `scope_change_confirmation`**：`agent-runtime.md` 第 1 节和 `state-machines.md` 的范围评估、`input_revision` 递增与受影响产物失效、`scope_change_confirmation` HITL 分支**尚未实现**。当前代码保持原合并行为（标记 `merged` 并将指令内容送入模型上下文），超范围确认属于后续独立交付项。
- **其他未落地项**：Token 估算的供应商 usage 闭环校准、`verifiedAgainstRawAt` 定期原始记录校正、生产四段 Prompt 的完全独立分段（当前段 1 与段 2 合入首条 system 消息，动态提示以尾部 user 消息注入以保前缀稳定）、`context-epoch.ts` 等新模块的 500 行拆分重构均未在本轮完成。
- **恢复边角残余盲区**：Worker 若在**任何 Task 创建之前**（或前序任务均已 succeeded 后的任务间隙）确定性崩溃且未留下未成功 Task，则建 Task 处的 `attempt_count` 尚不会增长；恢复循环兜底仍受 claim 与孤儿扫描约束。HITL 的 pending 交互行仍在状态转换前单独落库：本轮已保证状态转换失败时立即抛 `ExecutionLeaseLost` 中止 Worker（不假报暂停成功、不把 `pausing`/`cancelling` 覆盖为 `waiting_for_user`），但若极端竞态下留下一张孤儿 pending 交互卡，后续恢复重跑可能撞 `uq_interactions_pending_op` 唯一索引而需人工/后续事务合并处理（后续应将交互写入与状态转换并入同一短事务）。`pnpm check` 的行数类规则（单文件 500 行、函数 50 行）在 `context-epoch.ts` 等存量/本轮超限模块上仍未通过，本轮按约定不做大拆分。
- **全栈与真实环境边界**：本轮未重跑浏览器组件测试、Playwright E2E 与真实 DeepSeek 长上下文质量/成本测试；历史交接中列出的既有 LIVE 项仍需在目标环境复验。
