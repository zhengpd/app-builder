# Agent Runtime 实施契约

本文细化[智能体与人机协作](agents.md)的调度算法、角色产物结构、工具注册表与预算控制，对应物理表见[操作与智能体模型](schema/operations-and-agents.md)，状态守卫见[实体状态机](state-machines.md)。模型只提出结构化建议，程序控制权限、状态转换与终止裁决。

## 1. 确定性调度循环（Orchestrator Reconcile Loop）

Worker 接收 Task 或 Run 唤醒 Job 后按以下固定顺序推进，严禁无边界自由循环：

1. 核对 `project_operations` 状态：终态、`paused`、`waiting_for_user` 直接幂等结束；`cancelling` 取消未完成任务与沙箱并收口为 `cancelled`；`pausing` 确认无活跃副作用后落盘 `operation_checkpoints` 并置 `paused`。
2. 安全点检查：若存在 `pending` 状态的 `operation_instructions`，锁行评估范围；`in_scope` 递增 `input_revision` 并作废受影响任务/产物/候选，`out_of_scope` 发起 `scope_change_confirmation` 交互。
3. 推进依赖图：将全部前置依赖已 `succeeded` 的 `blocked` 任务置 `ready`，按并发上限派发新的 `agent_executions`。
4. 裁决操作状态：
   - 存在 `ready` 或 `running` 任务：保持 `running`。
   - 所有剩余工作均阻塞于 `pending` 交互：落盘 `operation_checkpoints`，置 `waiting_for_user` 并释放计算资源。
   - `Plan` 全部任务成功：产出 `plan` 修订 Artifact 并置 `succeeded`。
   - `Build` 编码任务成功：进入候选构建 → 隔离验证 → 风险影响评估；必要验证失败且修复预算未耗尽时，新建 `repair` 任务并重新验证；通过验证及必要审批后执行[数据交接](application-runtime.md)与原子提交。

### 即时控制信号与安全点清单

- **即时控制信号（Interrupt / Steer）**：API 写入控制状态并经 Redis Pub/Sub 推送中断事件，Worker 立即中止当前 `ModelRequest`（`AbortController`，丢弃半截未校验工具参数，绝不重放已完成工具）及可中断沙箱命令（`SIGTERM → SIGKILL`），递增 `lease_generation` 将当前 Execution 置 `interrupted`；处于 SQLite 正式交接或版本提交事务期间推迟响应，保障提交原子性。
- **4 个确定性安全点**：派发新任务尝试前、发起新模型请求前、执行有副作用工具前、进入候选构建或正式交付前。`append_at_safe_point` 指令与常规预算复核在这些安全点裁决，`steer` 指令在中止活跃流后立即在最近的模型/工具边界完成范围评估并继续执行。

### 动态 DAG 路由模板

| 路由类型 | 适用场景 | 任务图结构 | 说明 |
|---|---|---|---|
| `explain_only` | Plan 只读咨询或代码解释 | `engineer(read_only)` | 不写源码、不建沙箱 |
| `plan_only` | Plan 需求规划与修订 | `product_manager` → (`architect` ∥ `designer`，按需) | 仅写 `plan` Artifact，不改 `project_requirements` |
| `micro_edit` | 文案、颜色、间距、Visual Edit 单点改动 | `engineer` → `qa_engineer(targeted)` | 跳过上游规划与架构角色 |
| `feature_iteration` | 已有版本新增功能、接口或兼容字段 | `product_manager(delta)` → `engineer` → `qa_engineer(regression)` | 含需求增量与跨版本业务回归 |
| `greenfield_fullstack` | 从零创建全栈应用 | `product_manager` → (`architect` ∥ `designer`) → `engineer` → `qa_engineer(full)` | Architect 与 Designer 并行 |

写入 `agent_tasks` 与 `agent_task_dependencies` 前必须执行拓扑校验，拒绝环、自依赖、未知角色、超过最大深度（默认 8）或最大任务数（默认 20）。

## 2. 固定角色结构化 I/O 契约

每个角色仅获取完成本任务所需的最小上下文切片，输出须经 Zod 校验后写入 `artifacts.content_json`：

| 角色 | 必要输入 | 产出 `kind` | 必须包含的结构化字段 |
|---|---|---|---|
| Product Manager | 用户原话、参考图摘要、历史需求、当前版本摘要 | `plan` | `goal`、`target_language`、`auth_required`（`none` / `required` / `needs_clarification`）、`external_api_deps[]`、`requirements[]`、`acceptance_criteria[]`、`clarifications[]`、`scope_summary` |
| Architect | `plan` Artifact、项目文件树、`src/database/schema/` | `architecture` | `schema_changes[]`、`migration_compatibility`（`compatible` / `incompatible` / `none`）、`api_endpoints[]`、`auth_and_permission_rules[]`、`upload_rules`、`requested_packages[]`、`file_plan[]` |
| Designer | `plan` Artifact、授权参考图/截图、现有样式 | `design` | `design_tokens`、`layout_structure`、`pages[]`、`component_states[]`、`asset_bindings[]`（区分 `web_asset` 与 `style_reference`） |
| Engineer | 批准范围、`architecture`/`design` Artifact、按需源码、失败证据 | `handoff` | `changed_files[]`、`migrations_added[]`、`packages_added[]`、`local_checks_run[]`、`external_api_degradations[]`、`summary` |
| QA Engineer | `acceptance_set`、`delivery_candidate`、`handoff`、旧版清单 | `verification_report` 与 `impact_assessment` | 逐项 `criteria_results[]`、`auth_isolation_checked`、`migration_compat_verified`、`impact_level`（`low` / `high` / `unknown`）、`impact_reasons[]`、`affected_roles_and_data[]`、`blocking_failures[]` |

并行只读 `Plan` 仅写入 `artifacts(logical_key = 'plan:conv:<conversation_id>')`，只有持有项目单写入权的 `Build` 才物化更新 `project_requirements` 与 `acceptance_criteria`。

## 3. Tool Registry 与权限交集

调用前服务端取交集：`effective_tools = platform_enabled ∩ mode_allowed ∩ role_allowed ∩ task_allowed ∩ user_granted`。`project_id`、`operation_id`、`execution_id`、`sandbox_id` 全部由服务端注入，严禁从模型参数读取。

| 工具名 | 副作用级别 | 允许角色（模式） | 关键参数 | 安全与输出约束 |
|---|---|---|---|---|
| `repo_list_files` | `read_only` | 全部（Plan / Build） | `dir_path?`、`max_depth?` | 拒绝路径逃逸；上限 500 条 |
| `repo_read_file` | `read_only` | 全部（Plan / Build） | `path`、`start_line?`、`end_line?` | 单次上限 400 行或 64 KB；排除 `.git` 与二进制 |
| `repo_search` | `read_only` | 全部（Plan / Build） | `query`、`glob?`、`max_matches?` | 上限 100 条匹配，超时 5 秒 |
| `repo_diff` | `read_only` | Engineer、QA（Build） | `base_ref?`、`path?` | 输出上限 32 KB，超大截断外置对象键 |
| `fs_write_file` | `sandbox_write` | Engineer（Build） | `path`、`content` | 仅限工作副本受许目录；禁改平台锁定安全配置；单文件上限 512 KB |
| `fs_patch_file` | `sandbox_write` | Engineer（Build） | `path`、`edits[]` | 精确匹配替换，任一失败整批回滚 |
| `fs_delete_file` | `sandbox_write` | Engineer（Build） | `path` | 禁止删除模板受保护入口与历史迁移文件 |
| `pkg_add_dependency` | `sandbox_write` | Engineer（Build） | `name`、`scope` | 强制核对固定版本白名单；由受控流程安装并校验锁文件 |
| `sandbox_exec` | `sandbox_write` | Engineer（Build） | `command`、`timeout_ms?` | 仅限受控命令白名单（`typecheck`/`lint`/`test`/`build`/`drizzle-kit`）；非特权、默认断外网、默认 120s 超时 |
| `artifact_read` | `read_only` | 全部（Plan / Build） | `artifact_public_id` | 仅同项目合法 Artifact |
| `tool_result_read` | `read_only` | 全部（Plan / Build） | `resultObjectKey`、`offset?`、`limit?` | 仅本 Operation 的 `result_object_key`；单次请求最多 6,000 字符且响应按 JSON 序列化字节预算收缩以保证 `nextOffset` 一致；对象缺失或跨 Operation 引用时返回不可用 |
| `artifact_write` | `stateful_external` | 全部（Plan / Build） | `logical_key`、`kind`、`content_json` | 按角色限制 `kind`，内容须通过对应 Zod Schema |
| `memory_query` | `read_only` | 全部（Plan / Build） | `categories?`、`limit?` | 强制过滤到 `base_version_id` 谱系，排除未来版本假设 |
| `request_clarification` | `stateful_external` | PM、Architect（Plan / Build） | `question`、`options[]`、`blocking_scope`、`impact` | 写入 `clarification` 交互并阻塞对应 Task/Run |
| `request_external_api_downgrade` | `stateful_external` | PM、Engineer（Build） | `api_name`、`limitation`、`demo_proposal` | 写入 `external_api_downgrade` 交互，未批准不得降级交付 |
| `app_build_candidate` | `stateful_external` | QA / 编排器（Build） | `candidate_commit_oid` | 隔离构建候选并记录 `project_builds` |
| `browser_run_playwright` | `sandbox_write` | QA（Build） | `test_script_path` 或 `steps[]`、`timeout_ms?` | 仅连隔离验证环境，严禁触碰真实库；输出结构化结果与 trace |
| `browser_capture_verify_screenshot` | `read_only` | QA、Designer（Build） | `route`、`viewport` | 仅截取隔离验证环境页面，自动入 `verification_evidence` |
| `migration_check_compat` | `read_only` | QA / 编排器（Build） | `candidate_commit_oid`、`target_schema_version` | 在临时副本核验旧版读写兼容性，无法证明即阻塞 |

单条工具结果直接回注上下文的上限为 **16 KB**；超大输出保留首尾摘要并将完整内容外置至对象存储（`agent_tool_calls.result_object_key`），通过 `tool_result_read` 按 Operation 归属分页读取。所有落库参数、摘要与事件先经统一脱敏管道，移除凭据、令牌、恢复码、分享原文与宿主机绝对路径。

## 4. 无进展检测与默认技术预算

全部默认值均支持服务端配置覆盖，单机实测后可调优：

| 控制项 | 推荐默认值 | 触发动作 |
|---|---|---|
| 相同 `(tool_name, canonical_args_hash)` 重复（自上次有效文件内容变更以来） | 3 次警告 / 4 次中止 | 有效文件变更后清零重复计数（重复写相同内容不算有效变更，不重置计数）；第 3 次注入纠偏提示；第 4 次终止 Execution（`LOOP_DETECTED`） |
| 连续工具错误（无有效文件改动或方案切换） | 5 次 | 终止当前 Execution（`CONSECUTIVE_TOOL_ERRORS`） |
| 同一 `blocking` 验收条件连续相同错误签名 | 连续 2 轮修复无改善 | 提前停止修复（`REPAIR_STALLED`） |
| 单次 Build 最大自动修复轮次 | 3 轮 | 耗尽后 Operation 置 `failed`（`REPAIR_BUDGET_EXHAUSTED`），保留旧版，用户可按手动重试新建 Run |
| 单次 Run 最大模型请求数 | Build 60 次（`AB_RUN_MAX_MODEL_REQUESTS_BUILD`）/ Plan 15 次（`AB_RUN_MAX_MODEL_REQUESTS_PLAN`） | 超限优雅收口或置 `failed`（`BUDGET_EXCEEDED`）；调整角色循环轮次时需同步核对总请求上限与修复轮次开销 |
| 单次角色循环护栏组成 | 由模型对话轮次、无进展循环检测与连续工具错误熔断共同约束（无独立固定 40 次工具调用硬顶） | 按对应护栏触发动作收口 |
| 单次角色循环最大模型对话轮次 | Plan 8 轮（`AB_PLAN_MAX_MODEL_TURNS`）/ Build 30 轮（`AB_BUILD_MAX_MODEL_TURNS`）/ 修复 8 轮（`AB_REPAIR_MAX_MODEL_TURNS`），同时受单次 Run 模型请求数上限约束 | 超限未结束任务按预算耗尽收口（`BUDGET_EXCEEDED`） |
| 单次 Execution 最大墙钟时间（不含用户等待） | 600,000 ms（10 分钟） | 技术超时中断，保留已落盘成果 |
| Worker 租约 TTL / 心跳周期 | 60,000 ms / 15,000 ms | Operation claim（`worker_id` / `worker_lease_expires_at`）与 Execution 租约协同校验；到期且无活租约后恢复对账，技术重跑按任务签名累计并受 Task `max_attempts` 约束 |
| 单次 Build 最大并行 Task 数 | 3 | 控制并发预算预留与单机沙箱负载 |
