# 领域数据与约束

首版 PostgreSQL 全部 59 张物理表结构见[物理模型目录](schema/README.md)，[项目操作](operations.md)保留操作主表细则，[实体状态机](state-machines.md)定义合法转换。本文概述领域归属与数据完整性总原则。角色、技能、工具、模型策略和受控全栈模板随代码版本管理。

## 命名与归属

- PostgreSQL 内部主键使用 bigint identity，对外资源采用独立的 NanoID public_id。不可把知道 ID 当作访问授权。
- 外键使用单数实体名加 _id。创建者用 created_by_user_id，发起者用 initiated_by_user_id。时间用 timestamptz 和 _at，数量、毫秒、字节用 _count、_ms、_bytes。
- 核心状态和查询字段结构化，状态枚举优先由应用层 TypeScript 契约校验，数据库负责必要的完整性约束。JSONB 用于可变载荷、执行配置、协议细节和不可变引用清单。金额用 numeric 并记录币种。
- Workspace 拥有资产。子记录优先沿父键追溯。为鉴权、调度或统计冗余归属时，用复合约束或同事务校验防止跨空间关联。

## 业务记录

下表省略常规主键与时间。每一行列出决定行为的关键字段和约束。

| 表 | 关键数据与约束 |
|---|---|
| users / sessions | 用户类型与状态。会话存 user_id、唯一 token_hash、expires_at、revoked_at |
| 个人空间恢复凭据 | 关联空间、不可逆摘要、消耗及失效状态。同一空间至多一个生效码。恢复尝试绑定旧码、待启用新码摘要、短期设备凭据摘要、状态、截止时间和结果会话引用。按[恢复事务](execution.md)切换，禁止记录明文 |
| workspaces / workspace_members | personal 或 team。成员角色按 workspace_id、user_id 唯一。首访幂等创建个人空间 |
| projects / project_origins | workspace_id、创建者、name、status、current_version_id、last_activity_at、归档标记、删除时间与清理期限。归档只影响列表，不参与执行和分享授权判定。首次交付前当前指针为空。Remix 来源独立存于 `project_origins`，源项目彻底清理时清空来源外键，仅留 Remix 标记、原版本序号与复制时间 |
| 分享和复制授权 | 分享关联项目、访问凭据摘要、可恢复的受保护凭据、密钥版本、过期和撤销状态，实时解析当前版本。每项目至多一个有效链接。访客 Remix 授权绑定链接和版本，按资产独立保存再分发授权，复制时复核当前指针和权限 |
| 首次提交记录 | 主体和请求标识唯一，保存输入摘要及原项目、会话、消息和 Run 引用。重放仍需鉴权 |
| conversations | project_id、创建者、title、status、last_message_at |
| messages | conversation_id、sequence、role、type、content、status、client_message_id。会话内序号唯一，非空客户端提交 ID 唯一 |
| assets / message_assets | 空间、可选项目、来源、类型、大小、内容摘要、随机 storage_key、状态。关联记录保存用途和顺序 |
| project_operations / agent_runs / project_restores | [主表及类型扩展](operations.md)统一状态和写入权，只有 AgentRun 引用输入消息 |
| agent_tasks / agent_task_dependencies | run_id、角色、目标、输入修订、status、有效执行标识。依赖边唯一且限同一 Run |
| agent_executions | task_id、attempt_number 联合唯一。保存实际模型策略、角色及工具版本、沙箱引用、结果与错误 |
| agent_steps / agent_tool_calls | 分别记录语义步骤和工具调用。记录顺序、耗时、脱敏参数、结果引用及外部操作标识 |
| operation_interactions / operation_checkpoints | 交互问题、作用域、决定、适用的审批有效期。交付确认保留[候选与分享绑定](delivery.md)，不因链接失效丢失记录。检查点记录结构版本、恢复位置、临时源码及产物引用 |
| operation_events | operation_id、sequence 联合唯一。事件类型、协议版本、可见性、载荷和关联执行 |
| outbox_events | 唯一 event_id、业务引用、类型、状态、投递尝试、next_attempt_at、租约与 published_at。按待投递时间建立部分索引 |
| artifacts / artifact_dependencies | 项目内逻辑键和修订号唯一，记录来源、输入依赖及内容或对象引用。计划审批绑定具体修订 |
| project_memories / conversation_summaries | 项目记忆绑定交付版本和来源。会话摘要记录覆盖序号和对应版本 |
| Agent 协议消息与上下文检查点 | 关联 Execution、Epoch、消息顺序、工具请求及结果、摘要覆盖范围、输入修订和恢复引用。高增长内容可使用受控对象引用 |
| agent_context_epochs / model_requests / media_generation_jobs | 上下文阶段、请求级成本与独立异步视频生成任务（`media_generation_jobs` 记录外部 `provider_task_id`、发起参数快照、轮询状态与产出 `assets` 引用；`model_requests`、`usage_reservations` 与 `operation_usage_summaries` 通过可空 `media_job_id` 统一计量并保留清理后平台审计）。详见[模型规约](models.md) |

## 源码与验证记录

| 表 | 关键数据与约束 |
|---|---|
| project_repositories | 每项目一个逻辑 Git 裸仓库，记录 repository_key、对象格式、状态。最近备份时间留待后续备份能力启用时记录 |
| project_versions | project_id、version_number 联合唯一。保存完整 commit_oid、repository_id、base_version_id、previous_version_id、恢复来源、资源引用、运行清单和交付摘要。非空 operation_id 唯一 |
| sandboxes | 平台作用域、用途、provider、外部实例 ID、状态、限制、失效时间与最近核对时间 |
| project_builds | 仓库、候选 commit_oid、构建配置、状态、产物及日志引用。交付前即可创建 |
| project_previews | build_id、可选版本、实例、状态与失效时间。访问凭据独立管理 |
| project_requirements / acceptance_criteria | 需求来源、替代关系、验收条件、严重程度。版本引用不可变条件集 |
| verification_runs / verification_results | 绑定候选提交、构建和条件集。执行状态与验收结论分开，保存实际结果和证据引用 |
| 应用环境 | 项目、用途、状态、当前版本、当前数据代次、运行代次、受控应用上传目录键和生效实例。历史预览固定使用独立临时库。分享环境另绑定链接、访客、版本和最后访问时间 |
| 应用数据代次 | 环境内代次唯一，存储键唯一，记录来源、结构版本、可用状态和退役时间。环境指针只能指向本环境的就绪数据。当前或交接中引用的副本禁止清理 |
| 迁移和交接记录 | 关联操作、环境、原与目标代次、预期版本、迁移摘要、起止结构和执行结果。按目标代次和迁移标识去重，结果不明时核对实际 SQLite 迁移记录。详见[交接与恢复](application-runtime.md) |
| 成本汇总与安全审计 | `operation_usage_summaries` 与 `audit_events` 采用独立主键及可空项目外键。项目彻底清理时去关联脱敏保留平台成本账目与安全审计，不含项目名、对话或业务数据 |
| project_deployments / project_environments | 正式托管扩展（Future，首版不建表）。后续记录发布来源和环境生效指针，独立于开发版本 |

## 数据完整性

- 活跃 Build 和 Restore 共用项目级部分唯一约束，包括等待、暂停中、已暂停与停止中的占用期。Build 与 Restore 共享项目级写入边界，包含等待确认阶段，同一时间最多一个写入者。删除和新提交检查相同写入边界。技术租约不决定占用期。
- 当前版本必须属于当前项目。开发基础与提交前的项目指针分别记录，支持从历史版本开始。Remix 的跨项目来源仅供溯源，不提供访问权。来源彻底清理时解除外键，来源元数据只留 Remix 标记、版本序号和复制时间，禁止级联删除副本。
- 会话消息先插入，再由 Run 引用输入消息，避免双向非空引用。用户消息、执行事件与模型协议消息各自有独立语义。
- Git 已承担文件树、文件内容与源码历史。无需自建 source_blobs、snapshot_files、source_snapshots。BullMQ 管技术队列，无需同步镜像一套 async_jobs。
- 按空间最近项目、项目最近会话、消息和事件序号、任务状态、请求时间建立查询索引。列表游标分页，按需加载文件和历史。高增长表先测量再分区。
