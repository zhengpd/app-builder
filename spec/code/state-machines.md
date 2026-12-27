# 实体状态机契约

`ProjectOperation` 状态机已定义于[项目操作](operations.md)。本文补齐其余 **18 个核心实体状态机**的合法转换、并发守卫、副作用与故障恢复规则。未列出的转换一律拒绝执行，重复请求须按幂等结果返回实际状态。状态枚举由应用层校验，对应字段见[物理模型](schema/README.md)。

## 1. `Project`

| 起点 | 目标 | 条件与原子副作用 |
|---|---|---|
| `active` | `trashed` | 所有者删除：写 `deleted_at` 与 `purge_after = now() + 7d`；撤销有效分享与 Remix 授权；将未终态操作置 `cancelling` 并取消 `pending` 交互；投递停止沙箱与预览的 Outbox；写审计 |
| `trashed` | `active` | `now() < purge_after` 且锁行确认未进入 `purging`：清空删除时间与清理期；不恢复旧分享或已取消任务；写审计 |
| `trashed` | `purging` | 到期清理抢占并锁行，进入后不可恢复；先断开所有引用本项目的 `project_origins` 外键并保留非识别复制记录；结算并去关联 `operation_usage_summaries` |
| `purging` | *(物理删除)* | 确认沙箱终止且 Git 裸仓库、SQLite、应用上传目录、附件与归档清理完成后物理删除项目行；`audit_events` 与 `operation_usage_summaries` 去关联保留 |

归档由 `archived_at` 独立表达，与上述状态正交，不阻断或改变执行与分享。

## 2. `WorkspaceRecoveryAttempt` 与 3. `WorkspaceRecoveryCode`

| 实体 | 起点 | 目标 | 条件与副作用 |
|---|---|---|---|
| RecoveryAttempt | `pending` | `completed` | Step 2 核对 `device_token_hash`、未过期且旧码仍 `active`：锁空间与旧码，原子消费旧码（`active → consumed`）、撤销全部旧会话、创建新 `active` 恢复码与新会话、同旧码其余 `pending` 尝试置 `superseded`、写入短期加密结果并写审计 |
| RecoveryAttempt | `pending` | `aborted` / `expired` / `superseded` | 用户放弃、超过 `expires_at` 或被并发尝试抢先完成；旧码与旧会话不受影响 |
| RecoveryAttempt | `completed` | *(幂等重放)* | 仅原设备携带匹配 `device_token` 与 `confirm_idempotency_key`、未过期且目标会话未撤销时解密返回同一结果；禁止复活已撤销会话 |
| RecoveryCode | `active` | `consumed` / `revoked` | 仅 Step 2 原子确认消费，或所有者主动重生成码撤销旧码 |

## 4. `Message`

| 起点 | 目标 | 说明 |
|---|---|---|
| `pending` | `streaming` | 助手回复开始流式输出 |
| `pending` / `streaming` | `completed` | 持久化完整内容并推进 `conversations.last_message_at` |
| `pending` / `streaming` | `failed` / `cancelled` | 操作失败写入脱敏摘要，或停止后保留已确认片段并标明已停止 |

## 5. `OperationInstruction`（即时转向 Steer 与安全点追加）

| 起点 | 目标 | 条件与副作用 |
|---|---|---|
| `pending` | `evaluating` | `delivery_mode = steer` 时立即经控制通道中止活跃模型流或可中断命令并在下一个模型/工具边界锁行评估（处于 SQLite 正式交接/提交期则延后）；`append_at_safe_point` 等待下一个安全点评估 |
| `pending` | `deferred_after_commit` | 正式提交先完成，保留用户输入但不宣称已并入已交付版本 |
| `evaluating` | `merged` | 判定 `in_scope`：递增 `project_operations.input_revision`，作废受影响任务、产物与候选，立即在原 Run 内转向继续并重新验证 |
| `evaluating` | `awaiting_confirmation` | 判定 `out_of_scope`：创建 `scope_change_confirmation` 交互请求并落盘检查点等待用户决定 |
| `awaiting_confirmation` | `merged` / `rejected` | 批准后递增 `input_revision` 并作废受影响工作；拒绝则维持原范围继续 |
| `pending` / `evaluating` / `awaiting_confirmation` | `cancelled` | 所属操作停止、失败或项目删除 |

V1 适用边界与补充约束（不删除上表目标契约）：

- **`deferred_after_commit` 唯一前提**：该转换仅用于当前 Operation 已有 `project_versions` 正式版本提交事实，且交付已在锁竞争中先完成、随后才取得行锁的指令（保留输入但不并入已交付版本）。仅 `status = succeeded` 而没有正式版本（如 `explain_only`）不构成此前提；这类迟到指令写为 `cancelled` 并给出“未产生正式交付版本”的准确回执。提交事务或只读收口事务不得在提交前把已接收、未裁决的 `pending` 指令直接改为 `deferred_after_commit`；未决指令必须先回到安全点完成范围裁决与合并/确认。
- **Steer 流内硬中止 V1 豁免**：上表 `delivery_mode = steer` 立即中止活跃模型流/可中断命令是后续版本目标。经 owner 确认的 V1 版本豁免在流内不做硬中止，统一在既有模型/工具/消费结果前安全点评估合并，并在消费模型结果前丢弃过期回复。恢复即时中止的条件：控制通道具备非终止型子执行中止信号、副作用核对与消息序列配对完整且不影响 Run 预算时钟语义。Interrupt（暂停）与取消不受本豁免影响。
- **澄清交互的响应动作**：`clarification` 类型交互仅接受 `answer`；前端不提供「拒绝」按钮，后端收到 `reject` 直接拒绝且不改变交互或操作状态。用户可回答澄清或使用既有停止操作终止任务。
- **任务中断收口**：因 Steer 合并或输入修订变化而退出且未完成任务预期产出的执行任务，任务/步骤按中断取消收口、执行按 `interrupted` 收口，不得记 `succeeded`。
- **只读收口原子性**：只读答案的消息、Execution/Task/Step 成功状态与 Operation `succeeded` 在同一事务写入；Execution 在 Operation 仍为 `running` 时先完成，Operation 后提交终态。外层任务包装器不得再次收尾或重复写 `step.completed`。
- **跨表行锁顺序**：所有写入 Operation、Conversation、消息、回执与事件的短事务遵循[全局行锁顺序](schema/README.md#全局行锁顺序防死锁约定)的 `conversations → project_operations`；调用方在已持 Operation 锁后不得再走 `O → C` 的反向加锁链。


## 6. `AgentTask` 与 7. `AgentExecution`

### `AgentTask`

| 起点 | 目标 | 条件与效果 |
|---|---|---|
| `pending` | `blocked` / `ready` | 存在未完成前置依赖入 `blocked`，无前置依赖直接入 `ready` |
| `blocked` | `ready` | 全部前置依赖均进入 `succeeded` |
| `ready` | `running` | Worker 领取并创建唯一活跃 `AgentExecution`，更新 `current_execution_id` |
| `running` | `waiting_for_user` | 发起 `task` 级 HITL 交互，暂停当前执行并释放计算资源 |
| `waiting_for_user` | `ready` | 有效回答解除阻塞，重新入队调度 |
| `running` | `ready` | Execution 因租约失效、排水或可恢复技术错误进入 `interrupted` 且未超 `max_attempts` |
| `running` | `succeeded` / `failed` | 校验活跃 Execution 代次后提交成果并推进下游，或重试耗尽记失败 |
| `pending` / `blocked` | `skipped` | 上游失败或输入修订变更无需执行 |
| 非终态 | `cancelled` | 所属 Run 停止、失败、输入修订变化或用户主动暂停中止作废任务；`cancelled` 任务行在恢复重建任务时不计入 `max(attempt_count)` 统计 |

### `AgentExecution`（防脑裂守卫）

| 起点 | 目标 | 守卫与效果 |
|---|---|---|
| `created` | `running` | Worker 取得沙箱/执行环境并启动，写 `worker_id`、`lease_expires_at`、`heartbeat_at` |
| `running` | `succeeded` | **必须同时满足**：`task.current_execution_id = execution.id`、`lease_generation` 匹配、`lease_expires_at > now()`、`operation.status = 'running'`、`operation.input_revision` 匹配 |
| `running` | `failed` | 模型/工具/业务失败（非租约过期或用户控制中止），写 `error_code` 与 `finished_at`；预算门禁 `AppError` 的错误码写 `BUDGET_EXCEEDED`（与 Operation 一致），不得落为 `INTERNAL_ERROR` |
| `created` / `running` | `interrupted` | 用户触发即时 `Interrupt` / `Steer`、技术租约过期被回收或 Worker 优雅排水；递增 `lease_generation` 并标记结果不明的有副作用工具为 `unknown` 待对账，彻底阻断旧 Worker 迟到写入 |
| `created` / `running` | `cancelled` | 所属操作进入 `cancelling` 或任务作废 |

## 8. `AgentStep` 与 9. `AgentToolCall`

| 实体 | 合法转换 | 规则 |
|---|---|---|
| AgentStep | `running → (succeeded / failed / cancelled)` | 仅根据真实工具或平台动作更新 |
| AgentToolCall | `pending → running → (succeeded / failed / cancelled / unknown)`；`unknown → (succeeded / failed)` | 崩溃或超时导致有副作用工具结果未知时置 `unknown`；恢复前先凭 `external_op_id` 或目标状态对账，禁止盲目重放；所属 Operation 收口为终态（`failed`/`cancelled`）不再恢复时（以及暂停中止工具已停止待存检查点前），遗留 `running`/`unknown` 非只读工具在行锁内关闭为 `failed`（不重放）；手动恢复若工作副本检查点早于最近沙箱写入则拒绝从旧基底盲目覆盖（`EXECUTION_INTERRUPTED`，不重放，新 Run 从干净仓库基线起算），避免永久阻塞手动重试 |

## 10. `OperationInteraction`

| 起点 | 目标 | 条件与副作用 |
|---|---|---|
| `pending` | `answered` | 条件更新 `status = 'pending' AND (expires_at IS NULL OR expires_at > now())` 并核对权限与 `binding_snapshot` 未漂移；同事务落库决定并推进操作 |
| `pending` | `rejected` | 用户明确拒绝（放弃交付、拒绝发送截图、拒绝示例降级） |
| `pending` | `expired` | 超过审批有效期；**仅作废卡片，不终止 Operation，保留检查点与候选**，返回时重验并生成新卡片 |
| `pending` | `superseded` | 候选、输入修订、影响范围或分享状态变化；曾入公开确认的候选保持 `had_public_confirmation_gate = true`，禁止退回自动提交 |
| `pending` | `cancelled` | 操作停止、失败或项目删除 |

交互对用户可见以同事务写入的 `interaction.requested` 用户事件为发布事实；工具执行阶段不得留下未发布的长期 `pending` 行。历史未发布 `pending` 行在工作台隐藏，并在当前在线操作发布新卡前转为 `superseded`（不为其伪造发布/解决事件）。最终澄清/计划批准发布在同一事务写交互、助手消息、`interaction.requested` 与 `waiting_for_user`。Revalidate 只在当前 `waiting_for_user` 操作、旧卡已发布且绑定仍适用时创建新行，并复制新事件所需的 `blockingScope/status/promptPayload/expiresAt`，不复制失效 `bindingSnapshot`。

## 11. `DeliveryCandidate`、12. `ProjectBuild` 与 13. `VerificationRun`

| 实体 | 合法转换 | 核心不变量 |
|---|---|---|
| `DeliveryCandidate` | `created → building → verifying → ready → committed`；`building/verifying → rejected`；`ready → superseded`；`created/building/verifying/ready → discarded` | `impact_level` 脱离 `unassessed` 且必要验证全部 `passed` 方可入 `ready`；`committed` 与 `project_versions` 写入同事务完成 |
| `ProjectBuild` | `pending → building → (succeeded / failed / cancelled)`；`pending → cancelled` | 失败或取消禁止进入验证 |
| `VerificationRun` | `execution_status`: `queued → running → (completed / errored / timed_out / cancelled)`；`verdict`: `pending → (passed / failed / inconclusive)` | 仅当 `execution_status = 'completed'` 且所有 `blocking` 项均为 `passed` 时 `verdict` 才可为 `passed`。完整跑完但未通过的 QA 写 `completed` + `failed`；QA 执行中被预算/时间中止或未进入 QA 即因预算终止写 `timed_out`/`errored` + `inconclusive`，未执行的验收项一律 `not_executed`（不得写 `passed`）并阻断交付 |

## 14. `ApplicationEnvironment`、15. `ApplicationDataGeneration` 与 16. `ApplicationMigration`

### `ApplicationEnvironment`

| 起点 | 目标 | 条件与恢复 |
|---|---|---|
| `provisioning` | `ready` / `unavailable` | 初始化环境与首个数据代次成功入 `ready`，失败入 `unavailable` |
| `ready` | `switching` | 获取版本交接切换权（记录 `switching_operation_id`），暂停新写入并排空 |
| `switching` | `ready` | 新代次提交并激活成功，或提交前明确失败安全回退原库后解除停写 |
| `switching` | `recovering` | 正式提交结果不明或 Worker 中断，阻断并发写入与切换直至对账完成 |
| `recovering` | `ready` / `unavailable` | 对账确认数据库指针、数据代次与实例一致后入 `ready`；否则入 `unavailable` 待介入 |
| `unavailable` | `recovering` | 触发对账恢复 |
| `ready` / `unavailable` | `deleting → deleted` | 项目彻底清理或临时环境到期清理 |

### `ApplicationDataGeneration`

| 起点 | 目标 | 规则 |
|---|---|---|
| `creating` | `ready` / `failed` | 停写后一致性副本（校验完整性）与隔离迁移完成后入 `ready`；空间不足、复制或迁移失败入 `failed` 且原库不变 |
| `ready` | `retired` | 新代次已成 `active_data_generation_id` 且旧实例确认 `terminated` |
| `retired` / `failed` | `deleting → deleted` | 复核无任何环境指针、切换操作或活跃沙箱引用后清理目录 |

**单向防回退规则**：新版本实例健康并开放真实写入后立即置 `has_accepted_writes = true`。此后任何故障均不得回切至旧 `retired` 副本，只能基于当前有效代次拉起实例或重新执行兼容交接。

### `ApplicationMigration`

- 转换：`pending → running → (succeeded | failed | unknown)`；`unknown → (succeeded | failed)`。
- 迁移 Sandbox 必须持有目标副本独占 `read_write` 挂载。进入 `unknown` 时先终止原迁移 Sandbox，再只读核对目标副本 SQLite 迁移记录与完整性，禁止猜测或重复迁移。

## 17. `Sandbox` 与 18. `ProjectPreview`

| 实体 | 合法转换 | 守卫 |
|---|---|---|
| `Sandbox` | `provisioning → ready → running → stopping → terminated`；非终态 `→ failed → stopping → terminated` | 仅确认 `terminated` 后释放数据库级独占写挂载锁；后台定期对账宿主机孤儿实例 |
| `ProjectPreview` | `starting → ready → sleeping → starting`；非终态 `→ (expired / failed / revoked)` | 网关每次请求核对 `preview.runtime_generation = env.runtime_generation` 且版本指针一致，切换后旧页面请求即刻拒绝并提示重载 |

## 19. 基础设施状态机（`OutboxEvent`、`UsageReservation`、`DemoSession`）

- **`OutboxEvent`**：`pending → publishing`（短租约）`→ published`；投递失败回退 `pending` 并指数退避，超 `max_attempts` 入 `failed`；`publishing` 租约过期自动重新认领。
- **`UsageReservation`**：`reserved → (settled | released | pending_reconciliation)`；`pending_reconciliation → settled`（核对完成后更新 `operation_usage_summaries`）。
- **`DemoSession`**：`active → (invalidated | expired | cleaned)`；版本切换、分享撤销或到期立即置 `invalidated`/`expired` 阻断访问，连续闲置 7 天清理前锁行复核 `last_accessed_at` 后置 `cleaned`。
