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

## Run 预算与 Visual Edit 改造验证

- 无网络的 `app-builder/sandbox-base:v1` 容器使用真实 Vite 6.3.5 编译合成 TSX。基线模板将定位属性插入 `useState<LoadState>` 并触发解析错误。新模板在启用定位和独立构建两种模式下均通过，独立构建产物不含定位属性和桥接脚本。旧提交原始配置和经过旧导出清理的配置均能识别为受控模板。
- 隔离 PostgreSQL 和 Redis 验证了累计有效时间、租约接管、模型流到期后待对账和费用预留门禁。模型网关和沙箱执行有故障注入覆盖。正式版本事务在进入写入前检查取消，已经开始的事务遵守原有原子提交语义。
- 历史预览端到端（`AB_TEST_HISTORICAL_PREVIEW=1` 跑 `run-budget-live.infra.test.ts`）：基于 `912fc8f` 原始 `vite.config.ts` 与含 `useState<LoadState>` 泛型的 `App.tsx` 构造 V1，预览冷启动返回 200 且页面含 `__ab/visual-edit-bridge.js`，随后增量 Build（Mock 模型）成功交付 V2，历史 Git 提交中的模板配置保持不变，测试数据清理完整通过（脚本退出码 0）。
- 新增定向预算交付集成测试（`run-budget-limits.infra.test.ts`）：覆盖内部请求保护独立触发 `RUN_REQUEST_SAFETY_LIMIT`、未确认工作在成本/时间/请求上限处拒绝而已完成候选放行、构建纯文本早停续推后调用 `finish_build` 且费用超出上限时以零新增模型调用完成 QA 并交付正式版本（同时覆盖泛型 + SVG 的 QA 构建）、修复中费用耗尽时不再发出修复模型请求、保留首次 QA 失败证据（`errorDetail` 含首次失败摘要、失败 `verificationRuns`）且不创建正式版本。
- 独立审查后追加修复的源码与边界问题：
  - 内部 Build 种子、工作副本检查点恢复、预览冷启动与 Restore 新提交此前复用外部导出的正则 `stripPreviewInstrumentation`，会删掉用户字符串字面量里的 `data-ab-source`、截断带嵌套大括号的表达式属性，并删坏 `vite.config.ts` 模板字面量。现新增 `readProjectTree` 供内部路径读取原始过滤后的 Git 内容（仅在写入沙箱时做受控模板兼容），`exportCleanProject` 仅供外部 zip 导出并使用 TypeScript 语法树只删真实 JSX 属性及 HTML 桥接 `<script>` 标签；Restore 新提交保留源版本原始业务文件字节。见 `bare-repo-export.test.ts`。
  - AST 定位属性插入位置改为 `node.attributes.end`（已有属性和 `{...spread}` 之后），防止外层透传 props 中的 `data-ab-source` 覆盖内层元素坐标（已有转译并执行 JSX 的运行时测试覆盖）。
  - 受控历史模板兼容从 2 个摘要补齐为全部 4 个已知变体（含/不含 tailwindcss 两代 × 原始/旧导出剥离形态）。含 Visual Edit 特征但未命中已知摘要的配置保持原字节并标记 `unrecognized_legacy`，写入 Build 警告日志、失败摘要及预览构建失败诊断。
  - 对照构建记录 `controlBuild`（退出码、耗时、日志摘要）到 `verificationRuns.summary.controlBuild`；对照也失败时不误判平台故障。非首轮触发平台故障或修复次数耗尽时，错误摘要前部保留首轮 QA 失败摘要，且总长受 1,000 字符 `errorDetail` 截断保护。
  - 修复外层 `executeAgentOperation` catch 读取不到运行中止信号的问题：沙箱 SDK 等在截止时抛非 `AppError` 普通异常也会正确归类为 `BUDGET_EXCEEDED` / `RUN_DURATION_LIMIT`（有集成测试覆盖）。
  - 上下文压缩不再把单次输入窗口预检错误 `MODEL_CONTEXT_LIMIT` 当作 Run 预算耗尽重抛，而是按原回退保留未压缩上下文；真正的 Run 成本/时间/请求门禁异常仍向上传播。
  - Playwright E2E 原直接使用主开发库与主 Redis，本机常驻 dev Worker 会抢走 E2E 提交的 BullMQ 任务并触发真实 DeepSeek 调用。新增 `scripts/test-e2e-isolated.mjs` 并作为 `pnpm test:e2e` 默认入口：自动启动并销毁一次性临时 PostgreSQL（含迁移）与 Redis，不注入真实 API Key，支持透传 `--workers=1` 等参数。早期直接运行在主库残留的 5 个测试用户与项目已按精确 ID 清理，主库其余历史数据未改动。
- 中间批次自动化门禁实测：`pnpm typecheck`、`pnpm test`（134/134）、`pnpm test -- --browser`（10/10）、`pnpm build`、`git diff --check`、12 个非 live 隔离集成测试文件串行执行（49/49）、历史预览用例（脚本退出码 0）以及隔离 Playwright E2E（`--workers=1`，6/6）均通过。所有本轮新增独立文件均 ≤500 行且无 lint 行数错误；存量超长文件与 `pnpm check` 历史格式/lint 告警保持既有状态，不做无关重构。
- 真实模型实测（本地 macOS Docker 沙箱，DeepSeek，模型提示固定为库存与补货面板场景：概览、库存搜索、供应商、补货视图、本地持久化、typed React state 与 SVG 图表）：
  - 连通性探针：`stop` + `reported` 用量（输入 15、输出 23 token），按平台价格快照估算 `0.00002935` USD，仅证明连通与用量解析。
  - 180s / 0.25 USD 样本：66 次请求、台账费用 `0.10763` USD，在 `implementing` 阶段于 `180.276s` 触发时间门禁（`BUDGET_EXCEEDED`），无待对账残留。证明时间门禁独立生效，同时说明该多视图任务在约 180s 内尚未完成实现。
  - 420s / 0.5 USD 样本一：81 次模型请求（全部 `reported`），台账 `0.15179` USD，活动区间约 `225.6s`，在实现阶段因跨文件复查多次重读相同文件触发既有无进展熔断 `LOOP_DETECTED`（spec §4 同一工具参数第 4 次重复中止规则）。未进入未授权交付，无待对账残留，说明取消轮次硬限制后长任务确实在持续推进直至真实无进展保护触发。
  - 420s / 0.5 USD 样本二（`run-budget-live.infra.test.ts` 退出码 0）：**成功正式交付 V1**（`status = succeeded`、`currentVersionId` 非空，`finish_build` 明确完成，通过正常启用注入的 QA 验证）。共 **98 次模型请求**（跨过旧 60 次请求上限及旧角色轮次上限），全部 `reported` 用量，台账费用 **`0.17656` USD**（上限 0.5），有效执行时间 **`320.1s`**（上限 420s），`hasPendingReconciliation = false`，无平台注入故障。
  - live 测试断言口径：验证必须成立的契约不变量（新版 `policy_version=2` 快照、不出现 `PLATFORM_INSTRUMENTATION_FAILED`、有真实 reported 用量、`BUDGET_EXCEEDED` 仅在真实达到成本/时间/请求上限时发生、成功态必须有正式版本），不把单次随机模型必须成功写成确定性 CI 断言。
  - **样本限制**：扩展预算下仅 2 次同场景真实样本（1 次正式交付 V1、1 次无进展熔断），不能据此宣称中大型应用总体成功率；Plan 1024 / Build 4096 的内部请求保护高于已观测正常请求量（66～98），但样本量不足以完成阈值分布标定。目标 Linux 环境的 OpenSandbox/gVisor 网络隔离、公网泛域名 HTTPS 证书、供应商真实账单核对及更多评测场景（Todo/Kanban/CRM、长上下文多次压缩）仍需在目标环境实测。


## plan-2 预算复审收口验证记录

- **三项 Owner 裁决已落地**：① 上线门禁先排空全部非 `policy_version = 2` 在途 Plan/Build Run（含 `budget_snapshot IS NULL` 未领取行）；排空窗口内残留旧快照仍读当前旧 env（已在 `configuration-and-deployment.md`、`.env.example` 和 runbook 明确）。② 主动暂停/取消即时中止且请求落库即停表：API 在 `pausing`/`cancelling` 事务内 `closeRunClock` 并写 `pubsub:operation-control` outbox，投递到 Redis `ab:operation:control` 由 Worker（`enableReadyCheck: false` 订阅连接）触发 controller abort。③ `BUDGET_EXCEEDED` HTTP 状态码统一 `422` 并写入 `api-and-events.md` 与操作失败码清单。
- **台账与结算收口**：预留结清幂等以 `usage_reservations.status` 行锁为准（普通 `pending_reconciliation` 也支持迟到真实用量结清且不重复计请求数）；本地缺 key 与可证连接前失败记 `REQUEST_NOT_DISPATCHED`（释放预留、不计请求数）；流解析异常前已收到的合法 `usage` 按真实上报结算；settle 只重试 DB 事务（3 次短退避）且模型成功后 settle 失败不重发 fallback；Worker 退出按 `workerId` 守卫清扫残留 `in_flight` 并关闭终态遗留未决工具（`unknown`/`running` → `failed` / `EXECUTION_INTERRUPTED`），防止手动重试被永久 409。用量 `hit`/`miss` 一致性核对与 `cacheWrite` 缺费率走 unknown 待对账。
- **验证证据与工作台**：所有以 `BUDGET_EXCEEDED` 失败的 Build 保证恰好一条验证记录（Operation 行锁内查重 + 外层兜底补写 `inconclusive`，未执行项全部 `not_executed`，绝不伪造通过）；工作台把代码树候选与质量报告候选解耦，失败卡显式带本候选目标打开 Quality 页，默认点击 Quality tab 仍按当前查看版本/正式版本展示，不串历史卡片；`REPAIR_BUDGET_EXHAUSTED` 文案去掉无条件的“保留上一版本”，SSE `message.completed` 透传可选 `metadata`。
- **暂停/取消控制状态**：暂停中止 Execution `interrupted`（`lease_generation + 1`）+ Task/Step `cancelled`；取消落 `cancelled`（Execution/Task/Step 对应取消），不消耗后续 `implement` 技术重试预算（恢复后新建任务 `attemptCount = 1`）。漏收 Pub/Sub 时 DB 在请求落库已停钟、turn 边界兜底收口。
- **索引迁移**：新增 `usage_reservations.model_request_id` 普通 btree 索引 `idx_usage_reservations_model_request`，由 `pnpm --filter @app-builder/backend db:generate` 生成 `0003_lyrical_jasper_sitwell.sql`（仅一条 `CREATE INDEX`），二次 `db:generate` 确认无 diff；未手写/手改生成产物。未在本地持久开发库或共享库执行迁移，仅在一次性隔离 PostgreSQL 中通过测试脚本自动 `db:migrate` 应用并断言索引存在。回滚应用代码保留该索引。
- **最终代码快照自动化门禁（严格串行，`set -e` 全部退出码 0）**：`pnpm typecheck`、`pnpm test`（27 文件 **145/145**）、`pnpm test -- --browser`（**10/10**）、`pnpm build`、`git diff --check`、14 个非 live 隔离集成文件串行（**61/61**，含新结算/证据/控制文件）、历史预览端到端（脚本退出码 0）、隔离 Playwright E2E（`--workers=1`，**6/6**）。本轮所有新增独立模块与测试文件均 ≤500 行且 `vp lint` 0 error / 0 warning（存量超长文件 lint 历史报错未扩大处理）。
- **最终代码快照真实 DeepSeek Build 复跑（plan-2 全部代码完成后）**：终态 **`failed`**（`LOOP_DETECTED`，阶段 `implementing`，未创建正式版本、保留旧版/初始输入）；诊断 `Tool 'repo_read_file' repeated 4 times with identical arguments.`。共 **104** 次模型请求（全部 `reported`，已跨过旧 60 请求与旧角色轮次上限），台账费用 **`0.17216624` USD**（上限 0.5，成本门禁未误触发），有效执行时间 **`214.664s`**（上限 420s，未误触时间门禁），`hasPendingReconciliation = false`，无平台注入故障。`run-budget-live.infra.test.ts` 按契约不变量断言以退出码 0 通过（单次随机模型遇到无进展熔断不写成 CI 失败）。

## 无进展熔断与模型侧源码保真修复验证（方案 A）

- **根因修复与规约同步**：此前回注模型的 `boundedToolOutput` 对工具输出做凭据正则脱敏，会把普通类型声明如 `password: string;` 变成 `password: [redacted];`（已用正则实算复现），模型拿失真片段构造 `fs_patch_file` 永远 `Target snippet not found`；脱敏后的 `agent_messages` journal 在恢复重建上下文时又被原样回放给模型；同时非只读重复计数跨全程累计、只读 `sandbox_exec` 后无差别注入“重读文件”提示（`operation-loop.ts`），导致读文件核对触发 `LOOP_DETECTED`。Owner 选定方案 A 并已同步 `spec/code/agent-runtime.md`、`spec/code/execution.md`、`spec/product/workspace.md` 与决策文档：
  - 模型侧工具输出（含 `tool_result_read` 外置原文）只截断/分页不脱敏；外置 key 按工具行 ID 独立；DB `resultSummary` 预览、UI 明细、日志与 30 天 journal 继续脱敏。压缩摘要输入不脱敏；恢复模型上下文时不回放 `[redacted]` 代码而是提示读取当前文件并保留路径字段。外置原文对象属于同一内部信任边界，在 30 天明细到期清理时随数据库明细行一并删除。
  - 非只读工具连续同参数窗口按规范化 JSON hash 计数（第 3 次一次具体纠偏、第 5 次才中止）；只读工具不计入/不重置窗口且不直接触发循环熔断；文件有效变更或验证类命令成功清零；hash 改为键递归排序的规范化 JSON；`sandbox_exec` 不再无差别提示重读文件；`LOOP_DETECTED` 工作台标题为“编码无进展已中止”（含英文），与交付失败区分。
- **独立审查后的小修（均有单测/集成测试覆盖）**：① `CONSECUTIVE_TOOL_ERRORS` 独立判定，不被只读工具的 `continue` 或重复 warn 提示抢占；② 非 tracked 分支的落库 `outputPreview` 同样补做脱敏（模型侧输出仍为原文）；③ 30 天到期清理在删 DB 行后同步删除外置原文对象，新增 `retention-purge.infra.test.ts` 覆盖；④ 恢复上下文 `text` 块中的字面 `[redacted]` 改写为 `[value omitted]`，避免模型误当标识符；⑤ 验证命令识别限定为 `npm/pnpm/yarn` 的 `typecheck`/`lint`/`test`/`build` 脚本或 `tsc`/`vitest`/`eslint` 调用前缀，不误匹配 `cat test.ts`、`ls build`。
- **自动化与集成验证（最终代码快照，严格串行 `set -e -o pipefail` 全过）**：`pnpm typecheck`、`pnpm test`（27 文件 **150/150**，含规范化 hash、只读不误熔断、warn 3 / abort 5、验证成功清零、`CONSECUTIVE_TOOL_ERRORS` 不被抢占、模型输出原文与 DB 脱敏预览分离、脱敏 journal 回放不含 `[redacted]` 等测试）、`pnpm test -- --browser`（**10/10**，含新双语键对等）、`pnpm build`、`git diff --check`、15 个非 live 隔离集成文件串行（**62/62**，含模型原文外置无损分页、DB 预览脱敏、外置原文对象随 30 天明细一并清理集成测试）、历史预览端到端（脚本退出码 0）、隔离 E2E（`--workers=1`，**6/6**）。本次新改/新拆的循环、清理与工具函数均 ≤50 行，`retention-service.ts`、`runtime-engine.ts` 等改动文件 `vp lint` 0 error / 0 warning（存量 `tool-executor.ts`/`operation-loop.ts`/`context-epoch.ts` 文件本身基线已超 500 行及历史超长函数未做大拆）。
- **真实模型针对性复跑（带 `password` 字段的登录任务板提示词，正是旧脱敏会误伤的场景，`AB_TEST_LIVE_EXTENDED=1`）**：终态 **`succeeded` 正式交付 V1**，`finish_build` 明确完成并通过正常 QA。共 **59 次请求**（全部 `reported`），台账费用 **`$0.10489448`**（上限 $0.5），有效时间 **`190.588s`**（上限 420s），`hasPendingReconciliation = false`，零 `LOOP_DETECTED`。工具统计含 **22 次 `fs_patch_file`**、**37 次 `repo_read_file`**（旧全程累计熔断下重读早已触发中止）、13 次 `sandbox_exec`；期间模型幻觉出 1 次名为 `README` 的未知工具调用，返回错误后被模型自行纠正并继续完成交付，验证了“普通单次工具错误不升级为全任务熔断”的行为。**边界说明**：该真实模型样本跑在独立审查小修（上一项 ①–⑤）落地之前；小修均有单测/隔离集成测试保护，最终代码快照已通过上述全部非 live 门禁，未再为小修额外消耗真实模型预算重跑。
