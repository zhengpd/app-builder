# 项目操作物理模型与状态转换

本文定义 PostgreSQL 目标结构。沿用[数据约束](data-model.md)的类型、命名和归属规则。操作记录承载流程，正式版本仅在交付成功时创建。

## project_operations

下列字段默认非空且由写入方显式提供，表中另有说明的除外。所有时间均为 timestamptz。

| 字段 | 类型 | 约束和用途 |
|---|---|---|
| id | bigint identity | 主键 |
| public_id | text | 唯一 NanoID |
| project_id / initiated_by_user_id | bigint | 分别引用项目和发起用户，创建时核对成员权限 |
| kind | text | plan、build、restore，创建后不可改 |
| status | text | 初始 queued，仅由下述状态转换修改 |
| phase | text | 可空，表达业务阶段，不能用于判断写入权 |
| base_version_id | bigint | 可空，用户选择的开发基础或恢复来源 |
| expected_current_version_id | bigint | 可空，用户决定时的当前指针，提交需再次比对，含首次交付的空指针 |
| retry_of_operation_id | bigint | 可空，用户主动重试的直接前驱，须为同项目同类型的失败或取消操作 |
| input_revision | integer | 初始 1，输入发生有效变更时递增 |
| config_snapshot / budget_snapshot | jsonb | 不含密钥的配置与预算快照，无模型预算时后者可空 |
| next_event_sequence | bigint | 初始 1，与事件插入同事务递增 |
| started_at / cancellation_requested_at / finished_at / detail_purged_at | timestamptz | 初始为空，分别在首次开始、请求停止、进入终态及终态 30 天内部明细清理完成时写入 |
| worker_id / worker_lease_expires_at | text / timestamptz | 可空，当前 Worker 对 Operation 的 claim 与到期时间；仅 owner 且 lease 有效时可推进 Worker 状态转换，恢复、完成或释放时清空 |
| error_code | text | 可空，稳定错误分类，不存原始异常 |
| created_at / updated_at | timestamptz | 创建时默认 now()，后者随业务变更更新 |

- 对 (project_id, id) 建唯一键。基础、预期版本按 (project_id, version_id) 引用同项目版本，重试前驱同样校验项目归属。项目历史按 (project_id, created_at DESC, id DESC) 分页。
- 在 project_id 上建立部分唯一索引，谓词为 `kind IN ('build', 'restore') AND finished_at IS NULL`。约束 finished_at 非空当且仅当状态为 succeeded、failed 或 cancelled。Plan 不参与互斥。停止清理尚未完成时不得释放占用。
- 正式版本的非空 operation_id 唯一且必须指向同项目的 Build 或 Restore。不另建项目活动指针维护第二套写入权。操作成功不必然产生版本，例如 Plan 或无变化 Build。

## 类型扩展与公共记录

创建主表及唯一匹配的扩展行、首条事件和应投递工作必须在同一个短事务内完成。扩展表使用 operation_id 作为 bigint 主键和外键。领域入口校验类型和必需行，不允许同一操作同时拥有两种扩展。

| 记录 | 字段与关系 |
|---|---|
| agent_runs | Plan、Build 使用。conversation_id 和 input_message_id 为非空 bigint，必须在同一会话及项目。approved_plan_artifact_id 与 approved_design_artifact_id 为可空 bigint，分别绑定实际批准的计划修订与设计修订。编排、角色和模型策略版本随操作配置持久化。多个手动重试可引用同一输入 |
| project_restores | Restore 使用。source_version_id 为非空 bigint，须与本项目 base_version_id 相同且存在。compatibility_report_id 为可空 bigint，引用实际检查报告。不要求会话、消息或 Agent 执行 |
| operation_interactions / operation_checkpoints | 非空 operation_id，关联任务时必须属于本操作。承载[用户交互](agents.md)和[候选确认](delivery.md)的绑定与恢复引用 |
| operation_events | 非空 operation_id 与 bigint sequence 联合唯一，按操作补读。Agent 细节可另关联 Task 和 Execution，Restore 无需构造虚假 Task |

agent_tasks.run_id 引用 agent_runs.operation_id。Run 与操作使用同一个标识及生命周期。模型调用和工具尝试仍按实际 Execution 归属。Restore 由可重入的后台工作推进，使用相同的业务提交检查。

## 公共状态转换

未列出的转换拒绝执行。同一请求重放读取已记录结果。所有转换核对预期状态、输入修订及有效执行权，按[执行事务](execution.md)写入事件与必要的 Outbox。终态不可重开。

| 起点 | 目标 | 条件与效果 |
|---|---|---|
| queued | preparing | 接管可运行操作，首次记录开始时间 |
| preparing | running | 权限、版本、恢复依赖及资源检查通过 |
| preparing / running | waiting_for_user | 需要用户决定且其余工作全部阻塞，保存检查点和待答项，释放相应计算资源 |
| waiting_for_user | preparing | 有效决定解除阻塞，重新核验依赖。审批失效且仍需决定时只更新交互，操作继续等待 |
| running | pausing | 仅 Build 可请求即时打断并暂停（Interrupt），立即中止活跃模型流与可中断命令并阻止新任务启动；处于不可中断的正式版本提交或 SQLite 交接期间则延迟至交接完成或安全回退 |
| pausing | paused | 检查点持久化且副作用已核对，释放计算资源 |
| paused | preparing | 主动恢复，重新检查写入权和输入 |
| running | succeeded | 满足对应完成条件。交付时与版本提交同事务完成 |
| queued / preparing / running / pausing | failed | 不可恢复或已耗尽重试，记录失败，确保迟到执行不能提交 |
| 除 cancelling 外的非终态 | cancelling | 主动停止、放弃交付或删除项目，撤销待答项和后续执行权 |
| cancelling | cancelled | 已阻断后续副作用并完成必要清理，重复停止返回实际状态 |

技术租约到期只使旧执行失效。业务等待、暂停和审批失效不触发终态。已提交版本优先于迟到的停止请求。失败或取消前已发生的未知外部结果仍须核对，不得因重试而盲目重放。

## 重试与基础版本

- 网络重放按相同提交标识返回原操作。自动重试 Task 产生新 Execution，不创建新操作。暂停恢复保持原操作。用户主动重试使用新的幂等标识，创建关联前驱的新操作，原结果及用量保持独立。
- 重试或批准旧计划时发现当前指针已变化，先展示变化并取得[用户选择](../product/workspace.md)，再按选择校验计划、权限与验收条件。确认前不创建可写的新操作。创建时再次核对所见指针，变化则重新请求决定。
- 若选择从旧版继续，base_version_id 保留旧版，expected_current_version_id 记录确认时的最新版本。不得直接沿用前次审批。提交发现指针变化时拒绝覆盖，重新核对后才能继续。
