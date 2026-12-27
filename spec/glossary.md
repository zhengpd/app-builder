# 领域术语

本文统一代码、界面与规约的用词。一个概念可以由字段、配置、值对象或派生视图表达，不要求各自建表。

## 用户与资产

| 标识 | 含义 |
|---|---|
| User / Session | 操作主体与访问会话。匿名身份也有独立资源边界 |
| Workspace / WorkspaceMember | 资源归属空间与成员关系。创建者退出不改变资产归属 |
| Project | 长期维护的应用，容纳会话、版本、资源与应用数据 |
| Conversation / Message | 一段讨论与其中的用户可见消息。一个项目允许多段讨论 |
| Asset | 参考图、素材等文件。用途决定能否进入生成应用 |
| Requirement / AcceptanceCriterion | 用户要达到的目标与判断目标是否满足的条件 |
| Plan / PlanRevision | 可讨论的实施方案与可被批准的具体修订版 |

## 智能体执行

| 标识 | 含义 |
|---|---|
| Intent / Intent IR | 用户目标与约束，以及本次执行中对动作、目标对象、约束和歧义的结构化表示 |
| Entity Resolution | 将用户描述与授权项目、适用版本中的真实对象关联 |
| Intent Decision | 程序对继续、澄清、确认或阻塞的裁决，不授予执行权限 |
| Orchestrator | 编排器，决定任务依赖、调度、交接与结束条件 |
| AgentDefinition / Role / Skill | 角色定义、专业职责与可加载的能力说明 |
| ProjectOperation | 一次 Plan、Build 或 Restore 的公共操作，拥有生命周期、交互和事件 |
| AgentRun | Plan 或 Build 的一对一执行扩展，简称 Run，与操作共享标识和状态 |
| AgentTask | 可独立调度的工作单元，简称 Task |
| AgentExecution | 某个角色执行一项 Task 的一次尝试，简称 Execution |
| AgentStep / ToolCall | 可观察的语义步骤与具体工具调用。一步可包含多次调用 |
| OperationEvent | 已发生的执行事实。事件流支持界面同步和诊断 |
| Interaction / HITL | 等待用户参与的请求及决策。HITL 指人在回路 |
| Artifact | 可追溯的交接成果，如设计修订、检查报告或其引用 |
| Project Write Ownership | 项目逻辑写入权。跨暂停和业务等待保留，限制同项目并发提交 |
| Execution Lease | Worker 执行尝试的有限租约。失效后旧尝试不得写入，不改变业务等待状态 |
| ExecutionCheckpoint | 恢复未完成工作的检查点，可能包含临时源码引用 |
| Job / Outbox | 队列投递的技术工作单元与数据库内待投递记录 |

## 记忆与模型

| 标识 | 含义 |
|---|---|
| ProjectMemory | 与版本关联的项目知识，保留需求和决定的来源 |
| AgentMessage | 模型协议中的内部交互记录，包括工具请求和结果 |
| ContextCheckpoint / ContextEpoch | 精简后的上下文恢复点与连续复用稳定输入前缀的阶段 |
| ModelProfile / ModelRequest | 选择模型的策略与一次实际模型请求 |
| Provider / Capability | 外部实现适配器与业务所需的能力契约 |
| Usage / Budget | 已消耗资源与事先允许的资源上限 |

## 版本与运行

| 标识 | 含义 |
|---|---|
| WorkingCopy / Sandbox | 临时可写源码副本与隔离执行环境。Workspace 专指用户空间 |
| ProjectRepository / Commit | 平台管理的 Git 仓库与不可变源码提交 |
| ProjectVersion | 用户可见的 V1、V2 等交付成果，关联源码、资产和运行条件 |
| Build | 在聊天中指允许实现的模式。在 project_builds 中指一次具体构建 |
| Preview / Deployment | 可交互的试用入口与向指定环境发布的记录 |
| Share / Demo Session | 跟随当前正式版本的预览授权与访客在独立临时数据环境中的普通演示会话 |
| Application Data Generation | 某个运行环境的一份 SQLite 数据及其代次。临时交接副本不属于用户版本历史 |
| Runtime Generation | 平台用于区分新旧运行实例的代次，与数据代次和源码版本分别管理 |
| Application Environment | 生成应用运行与数据隔离的范围，区别于平台个人空间和单次沙箱实例 |
| Restore / Remix / Rollback | 同项目创建恢复版本、创建独立项目、切换线上部署 |
| Verification / Evaluation | 验证用户生成的应用、评估平台自身的智能体策略 |

返回[产品规约](product/README.md)或[技术规约](code/README.md)。
