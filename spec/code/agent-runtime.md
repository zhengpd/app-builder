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
   - `explain_only` 在 Plan 或 Build 中只读回答后按无变更成功收口，关闭预算时钟并释放已持有的写入权。保留原操作类型、认领与互斥规则，不进入以下计划或候选交付分支。
   - `Plan` 全部任务成功：产出 `plan` 修订 Artifact 并置 `succeeded`。
   - `Build` 编码任务成功：进入候选构建 → 隔离验证 → 风险影响评估；必要验证失败且修复预算未耗尽时，新建 `repair` 任务并重新验证；通过验证及必要审批后执行[数据交接](application-runtime.md)与原子提交。

### 即时控制信号与安全点清单

- **即时控制信号（Interrupt / Steer）**：用户暂停/取消请求在事务内将 `status` 写为 `pausing` / `cancelling` 并通过 `closeRunClock` 关闭预算时钟，同时写入 `pubsub:operation-control` outbox 行。发布器将其投递到 Redis `ab:operation:control` 频道，Worker 用 `enableReadyCheck: false` 的独立订阅连接接收并对当前活跃 `controller` 触发 abort。控制中止抛出专用 `OperationControlInterrupt`（区别于预算/失败），立即中止活跃 `ModelRequest` 和可中断沙箱命令，跳过当前工具批次剩余调用并补齐跳过 tool_result；被中止任务 Execution 在暂停时置 `interrupted`（递增 `lease_generation`）并在取消时置 `cancelled`，Task/Step 置 `cancelled` 且不消耗后续任务技术重试计数，最终 Run 落 `paused` 或 `cancelled`（不写 `BUDGET_EXCEEDED` / `INTERNAL_ERROR`）。处于 SQLite 正式交接或版本提交事务期间不撕毁事务，在提交前检查信号。
- **控制消息漏收兜底**：DB 控制状态是权威来源。Worker 若漏收 Pub/Sub 消息，因预算时钟已在请求落库时关闭而不会多计时间；Worker 仍在 turn 边界读取 DB 控制状态完成 `pausing` / `cancelling` 到 `paused` / `cancelled` 的幂等收尾。暂停前先将未决的 `running`/`unknown` 工具行关闭为 `failed`（`EXECUTION_INTERRUPTED`，不自动重放，关闭后迟到结果不会覆盖状态），再用不带已中止 signal 的沙箱句柄保存当前文件检查点并落 `paused`；恢复时校验检查点覆盖最近一次沙箱写入，缺失或未覆盖时拒绝用旧基底/旧快照盲目覆盖（返回冲突提示）。终态 `failed`/`cancelled` 收口也在同一行锁事务关闭遗留 `running`/`unknown` 非只读工具为 `failed`，避免手动重试被永久阻塞。
- **预算与终态时钟细节**：沙箱命令因 signal 拒绝时优先抛出规范化的 `signal.reason`（预算 `durationLimitError`）。验证记录对每个失败 Run 最多落一条终态失败或不确定记录；失败候选质量报告在工作台按候选 ID 展示，不复用上一正式版本报告。Plan 交接 `succeeded` 与 Build 提交 `succeeded` 均在同一 SQL 更新中关闭时钟，Worker 在落终态后崩溃时由恢复器兜底关闭残留 `active_since_ms`。
- **修复轮与交付一致性**：修复轮返回最新 `finish_build` 结果，下一轮 QA 和正式提交使用最新构建摘要与 `acceptanceScript`。修复提供新脚本时替换；未提供时沿用上一份失败脚本，不得因字段缺失绕过业务断言。平台固定验收始终执行，QA 不发起模型调用。恢复消费交互审批时使用有界冲突重试并响应取消信号；预期内的批准失效进入重新规划，不作终态失败。
- **4 个确定性安全点**：派发新任务尝试前、发起新模型请求前、执行有副作用工具前、进入候选构建或正式交付前。`append_at_safe_point` 指令与常规预算复核在这些安全点裁决，`steer` 指令在中止活跃流后立即在最近的模型/工具边界完成范围评估并继续执行。

### 动态 DAG 路由模板

按[混合式意图识别](intent-recognition.md)裁决路由。表中任务图是完整调度目标。V1 先在现有执行流程中落实只读、局部修改和常规分支，保留模式约束和必要验证。

| 路由类型 | 适用场景 | 任务图结构 | 说明 |
|---|---|---|---|
| `explain_only` | Plan 或 Build 明确的纯咨询或代码解释 | `engineer(read_only)` | 不写源码、不建沙箱 |
| `design_preview` | Plan 或 Build 明确要求先出设计图预览或基于既有设计稿重新设计 | `designer(read_only)` → `ImageGateway` | 不写源码、不建沙箱；产出 `design` Artifact（结构化 `DesignSpec` + `generated_asset` 预览图）与 `design_card` 后立即 `succeeded` 收口释放写入锁；生图失败明确报错不降级 |
| `plan_only` | Plan 需求规划与修订 | `product_manager` → (`architect` ∥ `designer`，按需) | 仅写 `plan` Artifact，不改 `project_requirements` |
| `micro_edit` | V1：单点颜色与纯静态文案（间距除外）；完整目标另含间距等单点调整 | `engineer` → `qa_engineer(targeted)` | 跳过上游规划与架构角色 |
| `feature_iteration` | 已有版本新增功能、接口或兼容字段 | `product_manager(delta)` → `engineer` → `qa_engineer(regression)` | 含需求增量与跨版本业务回归 |
| `greenfield_fullstack` | 从零创建全栈应用 | `product_manager` → (`architect` ∥ `designer`) → `engineer` → `qa_engineer(full)` | Architect 与 Designer 并行 |

V1 角色参与边界：Build 内不为每个增量请求固定追加纯文本 Product Manager 摘要简报，意图 IR 的目标、约束与范围摘要直接提供给 Engineer。Build 的 Architect 与 Designer 辅助简报沿用按需触发条件，不因 `greenfield_fullstack` 强制无条件调用。所有辅助简报注入下游角色时必须附带“仅为辅助参考，不得覆盖用户原话与已确认范围”的边界声明，并在简报之间检查暂停与 Steer 控制信号。`feature_iteration` 的回归验证与 `greenfield_fullstack` 的全量验证必须在隔离沙箱内执行针对目标与保留行为的可执行检查，不得只在任务标题或描述文案上体现差异。

写入 `agent_tasks` 与 `agent_task_dependencies` 前必须执行拓扑校验，拒绝环、自依赖、未知角色、超过最大深度（默认 8）或最大任务数（默认 20）。

## 2. 固定角色结构化 I/O 契约

每个角色仅获取完成本任务所需的最小上下文切片，输出须经 Zod 校验后写入 `artifacts.content_json`：

| 角色 | 必要输入 | 产出 `kind` | 必须包含的结构化字段 |
|---|---|---|---|
| Product Manager | 用户原话、参考图摘要、历史需求、当前版本摘要 | `plan` | `goal`、`target_language`、`auth_required`（`none` / `required` / `needs_clarification`）、`external_api_deps[]`、`requirements[]`、`acceptance_criteria[]`、`clarifications[]`、`scope_summary` |
| Architect | `plan` Artifact、项目文件树、`src/database/schema/` | `architecture` | `schema_changes[]`、`migration_compatibility`（`compatible` / `incompatible` / `none`）、`api_endpoints[]`、`auth_and_permission_rules[]`、`upload_rules`、`requested_packages[]`、`file_plan[]` |
| Designer | `plan` Artifact、授权参考图/截图、现有样式 | `design` | 规划/设计简报含 `design_tokens`、`layout_structure`、`pages[]`、`component_states[]`、`asset_bindings[]`（区分 `web_asset` 与 `style_reference`）；`design_preview` 路由产出结构化 `DesignSpec`（`summary`、`layoutStructure`、`designTokens`、`pages[]`、`componentStates[]`、`mockupPrompt`）并绑定 `assetPublicId` 与生图元信息 |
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

单条工具结果直接回注模型上下文的上限为 **16 KB**；超大输出保留首尾摘要并将**原始完整输出**外置至对象存储（每个工具行独立 `result_object_key`，避免同 Operation 内互相覆盖），通过 `tool_result_read` 按 Operation 归属分页无损读取原文。模型侧回注只控制大小，**不对源码做凭据正则脱敏**——防止把 `password: string` 等合法 TypeScript 声明改成 `[redacted]` 导致模型拿失真片段构造补丁。

- **脱敏与源码保真边界**：所有**落库**参数、`resultSummary` 预览、UI 明细、日志、事件及 30 天保留的 `agent_messages` journal 继续经统一脱敏管道移除凭据、令牌、恢复码、分享原文与宿主机绝对路径（安全边界不变）。外置对象保存的是供 `tool_result_read` 无损读取的原文，属于同一内部信任边界，并在 30 天明细到期清理时随数据库明细行一并删除。压缩摘要模型输入只做长度截断不做源码脱敏（摘要模型与主模型同为处理该源码的供应商）。从脱敏 journal 恢复模型上下文时，历史 `tool_result` 替换为明确的“历史输出已省略、请用 `repo_read_file` 查看当前工作区文件”提示，历史 `tool_call.argumentsJson` 仅保留 `path`/`dir_path`/`subpath` 结构字段，保持 `callId` 配对，`text` 中残留的 `[redacted]` 字面量改写为 `[value omitted]`，不把 `[redacted]` 伪装成源码回放给模型。
- **读取与缓存提示**：仅在实际文件字节发生变更时注入 `[file_modified]` 旧读取失效提示；不对只读或验证型 `sandbox_exec`（如 `typecheck`/`ls`/`cat`）注入“必须重读文件”的警告，避免诱导模型重读后又触发重复检测。`fs_patch_file` 未匹配到 `target` 时返回明确指引（用 `repo_read_file` 重读最新文件并逐字复制缩进换行，或改用 `fs_write_file` 重写整个文件）。

## 4. 无进展检测与默认技术预算

全部默认值均支持服务端配置覆盖，单机实测后可调优：

| 控制项 | 推荐默认值 | 触发动作 |
|---|---|---|
| 非只读工具连续同参数无进展重复（规范化参数哈希） | 第 3 次针对性纠偏提示 / 连续第 5 次中止 | 规范化 JSON（对象键递归排序、忽略 `undefined`）计算哈希，不用原始字符串哈希。只读工具（`read_only`）不计入也不重置该连续窗口（反复读取文件本身不会触发熔断），切换到不同非只读写工具重新计数。文件有效变更或验证类命令（按命令调用前缀识别 `npm/pnpm/yarn` 的 `typecheck`/`lint`/`test`/`build` 脚本或 `tsc`/`vitest`/`eslint`）成功执行即清零窗口。连续第 3 次注入具体纠偏指令（重读最新文件核对缩进换行或改用 `fs_write_file`），第 4 次不重复告警，第 5 次仍无进展才终止 Execution（`LOOP_DETECTED`）；工作台标题与文案明确“编码无进展已中止”，不混淆为交付验收失败 |
| 连续工具错误（任意工具连续失败、无有效文件改动或验证通过） | 5 次 | 终止当前 Execution（`CONSECUTIVE_TOOL_ERRORS`），与上方非只读同参数重复窗口独立判定且不被只读 `continue` 或重复 warn 提示抢占 |
| 同一 `blocking` 验收条件连续相同错误签名 | 连续 2 轮修复无改善 | 提前停止修复（`REPAIR_STALLED`） |
| 单次 Build 最大自动修复轮次 | 3 轮 | 耗尽后 Operation 置 `failed`（`REPAIR_BUDGET_EXHAUSTED`），保留旧版，用户可按手动重试新建 Run |
| Run 模型预算 | `AB_DEFAULT_RUN_MAX_COST_USD` | 每个 Run 单独计费。各角色、阶段、压缩和供应商重试共享同一预算，预留与结算遵守[模型预算契约](model-context.md) |
| Run 有效执行时间 | `AB_DEFAULT_RUN_MAX_DURATION_SECONDS`（`3600`） | 只计持有执行权的活动区间。排队、暂停和等待用户审批不计时；`pausing` / `cancelling` 请求落库时即关闭当前区间，之后收尾不再计时。恢复沿用已累计时长，失权区间最晚截至租约到期；终态 `succeeded` 落库同事务关钟 |
| Run 异常请求保护 | Plan 1024 次 / Build 4096 次 | 上限由平台内部设置并随 Run 快照持久化，触发时区分请求保护、成本和时间诊断 |
| 角色循环护栏 | 无进展循环检测与连续工具错误熔断 | 新版 Run 记录模型轮次用于观测和检查点。角色循环服从 Run 资源上限。已有旧版快照按原轮次及请求门禁收口 |
| 单次 Execution 最大墙钟时间（不含用户等待） | 600,000 ms（10 分钟） | 技术超时中断，保留已落盘成果 |
| Worker 租约 TTL / 心跳周期 | 60,000 ms / 15,000 ms | Operation claim（`worker_id` / `worker_lease_expires_at`）与 Execution 租约协同校验；到期且无活租约后恢复对账，技术重跑按任务签名累计并受 Task `max_attempts` 约束 |
| 单次 Build 最大并行 Task 数 | 3 | 控制并发预算预留与单机沙箱负载 |

Build 工具循环的完成与收尾约束：

- 只有收到 `finish_build` 才算业务明确完成；模型返回无工具调用的纯文本不构成完成，平台注入续推提示并继续循环，仍受上述预算、无进展与错误熔断约束。
- 澄清、暂停、取消、无进展熔断或资源预算终止可正常退出循环，但未明确完成的副本不得进入正式交付提交。
- 预算使用达到 70% / 85% / 95% 时，通过动态尾部上下文提示剩余资源与收尾优先级。该提示不得授权删减已确认需求或跳过必要验收。
