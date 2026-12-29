# 用户会话上下文装配与状态反馈契约

本文规范面向用户的**多轮会话上下文装配**与**三层状态反馈机制**，衔接[模型与上下文压缩](model-context.md)、[API 与事件契约](api-and-events.md)及[UI/UX 与双语体系](ui-and-i18n.md)。

## 1. 用户会话上下文装配规则

### 1.1 多会话隔离与项目状态共享

- 同项目下的多个 `conversations` 各自拥有独立的 `messages` 序列与 `conversation_summaries`，切换会话**严禁混入其他会话的对话历史**。
- 所有会话共享同一份项目权威状态：`projects.current_version_id`、生效 `project_requirements`、`acceptance_criteria`、`project_memories` 与当前版本源码。

### 1.2 单轮会话上下文组装顺序与预算

发起新操作（`Plan` / `Build`）构造段 2（版本与任务基准）时，按以下确定性规则装配用户会话侧上下文：

| 层次 | 来源与选取规则 | 预算与边界 |
|---|---|---|
| 1. 版本谱系过滤知识 | 读取 `version_id IS NULL`（Pre-V1 项目根记忆）或 `version_id` 属于当前 `base_version_id` 谱系的 `project_memories`、生效需求与验收条件；若某谱系内记忆被覆盖，仅当覆盖者也在当前谱系内或为用户主动停用（`disabledByUser = true`）时排除 | 执行 Restore 或从历史版本继续时，**严格排除** `version_number > base_version` 的后续假设，且未在当前谱系被覆盖的早期记忆自动重新生效；`model_inferred` 严禁自动覆盖 `user_explicit`；段 2 注入受优先级与 Token 预算上限裁剪，溢出时于 Epoch 1 开放只读 `memory_query` 工具 |
| 2. 历史会话摘要 | 读取本会话最新一条 `conversation_summaries`（绑定 `covered_through_message_seq` 与 `bound_version_id`） | 每新增 ≥ 12 条可见消息或跨版本交付后，由 `background` 队列优先通过 `summarization` Profile 异步生成结构化增量语义摘要（含目标、已确认决策、被否决方向、未决事项），超限或异常自动降级为确定性摘要；被拒绝的 Steer 与范围变更不进入摘要与记忆；摘要滞后时以最新需求与源码为准 |
| 3. 近期完整对话滑窗 | 读取 `sequence > covered_through_message_seq` 的最近完整可见消息（默认上限最近 10 条且 ≤ 有效窗口 20%，**最近 2 轮原话与已批准决定不压缩**） | 保留用户原话、批准的计划修订号与关键澄清回答 |
| 4. 附件与多模态衰减 | 本轮消息按 `usage_kind` 注入：`style_reference`（仅参考风格不发布）、`web_asset`（标明可用路径与再分发状态）、`issue_screenshot`（须通过 `screenshot_confirmation` 隐私闸门） | 超过 3 轮前的历史图片在后续轮次降级为文字描述引用，避免重复消耗视觉 token；用户再次显式引用时重新加载原图 |
| 5. Visual Edit 引用 | 注入 `messages.metadata.visualEditRef`（`versionId`、`route`、`sourceFile:line:col`、`selector`、`textPreview`） | 若 `visualEditRef.versionId` 与当前 `base_version_id` 不一致，**禁止盲改旧行号**，标记失效并提示重新定位 |
| 6. 转向与追加指令 | Build 运行中默认以 `steer` 模式即时中止过时流并注入（或按 `append_at_safe_point` 在安全点评估）；范围内或已批准超范围后生效 | 以带 `input_revision` 与 `delivery_mode` 标记的结构化指令块写入段 4 尾部，同时显式注入受影响文件/产物失效提示 |

**一个月后冷恢复**：不加载已过期的供应商缓存或已清理的内部 `agent_messages`，直接按「当前版本清单 + 谱系记忆与需求 + 最新会话摘要 + 近期可见对话 + 按需 `repo_read_file`」构建全新 Epoch 1。

## 2. 用户会话三层状态反馈契约

平台严格分离三层面向用户的反馈，避免把内部工具噪音刷入聊天流，同时杜绝黑盒等待：

| 反馈层 | 持久化载体 | 展示内容与边界 |
|---|---|---|
| **层 1：对话流可见消息** | `messages` | 仅落盘关键节点：用户提问、助手简明回复、计划修订卡、HITL 交互卡、转向生效回执、交付结果总结卡、失败与恢复建议卡。**禁止**将单次工具调用刷屏为聊天消息；`Restore` 独立操作**禁止**向任何会话插入消息（运行期仅在聊天区顶栏展示非侵入式写入占用横幅） |
| **层 2：实时进度与角色步骤** | `operation_events(visibility='user')` + `agent_tasks` / `agent_steps` | 实时驱动进度条与参与角色步骤卡（含 `execution.interrupted` 即时打断提示）；无真实运行的任务严禁展示虚构角色头像，无确定总步数严禁展示虚构百分比 |
| **层 3：按需展开执行明细** | `GET .../operations/:id/steps` + `operation_usage_summaries` + 脱敏 `artifacts` | 默认折叠，展开时按需拉取脱敏工具调用明细（不刷 SSE），含人类可读动作摘要、状态（含 `unknown`）与耗时；终态超 30 天（`detailPurged = true`）展示「内部工具与调试明细已按保留策略清理，版本、验收报告与用量汇总仍完整保留」。**严禁暴露**系统提示词、私有推理、未脱敏日志、宿主机路径或密钥 |

### 2.1 `status × phase` 标准双语用户反馈映射

前端 `workspace.json` 双语字典必须为每组状态组合提供清晰、非技术化的用户可读状态文案：

| `status` | `phase` | 用户可见进度语义（中文基准，英文对等） |
|---|---|---|
| `queued` | *任意* | 正在排队等待执行资源（可随时取消，离开页面不中断） |
| `preparing` | *任意* | 正在核对版本、权限与运行环境 |
| `running` | `analyzing` / `planning` | 正在理解需求与拆解功能 / 正在整理实施方案与验收条件 |
| `running` | `designing` | 正在设计页面布局与交互状态 |
| `running` | `implementing` | 正在编写应用代码与业务逻辑 |
| `running` | `building` | 正在隔离环境中构建候选应用 |
| `running` | `verifying` | 正在运行自动验收与既有功能回归测试 |
| `running` | `repairing` | 发现验收问题，正在自动修复并复验（展示真实当前轮次 `k / max`） |
| `running` | `delivering` | 正在检查影响范围、准备数据交接并切换正式版本 |
| `waiting_for_user` | `planning` / `analyzing` / `implementing` | 等待你确认需求澄清、计划或范围变更（无强制超时，可稍后回来） |
| `waiting_for_user` | `delivering` | 候选已通过验证，等待你确认公开或高影响交付（原版继续可用） |
| `pausing` / `paused` | *保留原阶段* | 正在立即打断当前步骤并保存检查点 / 已打断暂停，保留进度与写入权，可发新指示转向继续、恢复原任务或停止 |
| `cancelling` / `cancelled` | *保留原阶段* | 正在安全停止并清理临时资源 / 已停止，上一可用版本不受影响 |
| `succeeded` / `failed` | *终态* | 已完成交付（或计划就绪）/ 本次执行失败，已保留上一可用版本与原始输入 |

### 2.2 流式节奏、长步骤心跳与终态结果卡规范

1. **流式节奏**：`message.delta` 按 50–100 ms 节流聚合渲染，用户上滑阅读立即暂停自动跟滚并显示「回到底部」；断线重连后始终以持久化的 `message.completed` 与 `operation_events` 为准。
2. **长步骤真实心跳**：单一步骤（如构建、Playwright 回归或长代码生成）持续超过 15 秒无新步骤事件时，前端基于服务端 `stream.heartbeat` 与步骤真实 `started_at` 展示「仍在执行当前步骤（已耗时 Xs）」，严禁编造子步骤。
3. **交付成功结果卡必填项**：版本号（如 `V2`）、基础版本、新增与修改摘要、改动文件数、验收通过与回归项数、自动修复次数（若有）、外部 API 未验证提示（若有），以及 4 个直达入口（打开预览、查看改动、质量报告、版本历史）。
4. **失败与异常反馈矩阵**：
   - **构建/修复失败卡**：脱敏错误分类（对应 [api-and-events.md](api-and-events.md) 错误码双语映射）、失败阶段、保留的上一可用版本、失败验收报告入口与「手动重试」按钮。
   - **频控 / 磁盘不足 / 版本过期 / 审批过期**：分别以明确非阻塞横幅或内联重验卡片呈现（`429` 倒计时保留草稿免验证码；`409 PREVIEW_VERSION_STALE` 阻断写入提示重载保留安全草稿；`INTERACTION_EXPIRED` 提供一键重验按钮不丢候选），严禁静默吞错。
