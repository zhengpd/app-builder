# Model Gateway 与上下文压缩实施契约

本文细化[模型接入、上下文和用量](models.md)的适配器接口、DeepSeek 路由计量、前缀缓存稳定化与两级压缩算法，对应表结构见[模型与上下文表](schema/operations-and-agents.md)。面向用户的多轮会话滑窗、摘要、附件衰减与版本谱系过滤见[会话上下文与状态反馈](conversation-and-feedback.md)，段 1 平台指令与 Skill 约束见[系统提示词与 Skill](agent-prompts.md)。

## 1. `ModelProfile` 路由与 DeepSeek 协议适配

`packages/model-gateway` 对外暴露统一抽象，供应商 SDK 与 HTTP 协议细节留在适配器内部：

- **能力声明**：每个配置端点（`ModelEndpointConfig`）声明 `id`、`provider`、`protocol`（首版 `openai_compatible`）、`baseUrl`、`apiKeyEnv`、`modelName`、`capabilities`（`text`、`tool_calling`、`streaming`、`vision`、`structured_json`）、`contextWindowTokens`、`maxOutputTokens` 与 `pricingPerMillion`。
- **用途路由**：`ModelProfileRouting` 按 `planning`、`coding`、`designVision`、`verification`、`summarization`、`impactAnalysis` 映射到端点 ID；可指向同一多模态模型，也可将文本编码与视觉任务分流到不同模型。配置结构预留可选 `fallbackEndpointIds` 位供后续多端点启用。
- **能力前置门禁**：发请求前计算本次请求所需能力集合（含图片块必含 `vision`，含工具定义必含 `tool_calling`）。若目标端点缺少任一必需能力，**立即返回 `MODEL_CAPABILITY_MISSING_*` 失败**，严禁静默丢弃图片或工具。

### 流式工具拼装与错误重试

1. **流式拼装**：文本增量经节流聚合转发 SSE；`delta.tool_calls[idx]` 在内存中按 `index` 累积，直到收到 `finish_reason = "tool_calls"` 且全部参数通过 `JSON.parse` 与 Zod 校验，才写入 `agent_tool_calls` 并执行。
2. **断流保护**：流中途断开时，丢弃未收齐参数的工具调用，绝不重复执行已完成的工具；该请求记为 `failed`（`STREAM_INTERRUPTED`）。
3. **错误分类**：
   - 可重试（指数退避 + 抖动，最多 3 次：`1s → 2s → 4s`，尊重 `Retry-After`）：HTTP `429`、`500`、`502`、`503`、`504`、网络重置、首字超时（默认 30s）、流空闲超时（默认 45s）。
   - 不可重试：`400`、`401`、`403`、能力缺失、预算超限；若遇 `context_length_exceeded`，触发一次强制 Tier 2 压缩后再试 1 次。

## 2. 原子预算预留与 DeepSeek 用量归一化

1. **调用前短事务**：估算本次请求最大 token 与费用，按固定精度计算 `budget_used = settled_cost + active_reserved_cost + pending_reconciliation_cost`。仅当 `budget_used + next_request_reserved_cost <= budget_snapshot.max_cost` 时准入，原子插入 `usage_reservations(status = 'reserved')` 与 `model_requests(status = 'in_flight', pricing_snapshot = ...)`。新版 Run 在同一门禁检查有效执行时间和内部异常请求累计量，失败时持久化可区分的诊断原因（成本、时间、请求保护）。准入事务在持有 Operation 行锁的同时校验 `worker_id` 与有效租约（`execution_id` 存在时另校验 Execution fence）。
   - 上下文压缩辅助调用仅对 Run 资源预算原因（`RUN_COST_LIMIT` / `RUN_DURATION_LIMIT` / `RUN_REQUEST_SAFETY_LIMIT`）向上终止；单次请求上下文窗口预检超限（`details.reason = "MODEL_CONTEXT_LIMIT"`）与技术任务尝试次数上限（`TASK_ATTEMPT_LIMIT`）不得当作压缩致命预算错误，压缩按原回退返回 `null` 并保留未压缩上下文。
   - Architect/Designer 辅助 brief 对 `MODEL_CONTEXT_LIMIT` 回退为不附加 brief（不终止 Run），但对三种 Run 资源预算原因及 `TASK_ATTEMPT_LIMIT` 继续上抛。
2. **事务外调用**：执行真实 DeepSeek HTTP Stream 请求。
3. **调用后短事务**：
   - 返回真实用量：`model_requests` 置 `succeeded` 与 `usage_source = 'reported'`，`usage_reservations` 置 `settled`，原子累加 `operation_usage_summaries`。
   - 调用前取消、明确未发出的请求或可证明连接前失败（如本地缺 API Key、`ENOTFOUND`/`EAI_AGAIN`/`ECONNREFUSED`）：`model_requests` 置 `cancelled`、`error_code = 'REQUEST_NOT_DISPATCHED'`，`usage_reservations` 置 `released`，不计入请求保护计数与 `request_count`。已收到上游 HTTP 响应的非 408 `4xx`（含 `429`）属于已发出请求：预留置 `released`、费用不计入，但请求计入请求保护计数与 `request_count`；无法证明未到达对端的连接复位等含糊网络错误按计费未知处理。
   - 断流/超时且计费未知：`model_requests` 置 `timeout` 与 `usage_source = 'unknown'`，`usage_reservations` 置 `pending_reconciliation`，`operation_usage_summaries.has_pending_reconciliation = true`。若流解析失败前已收到合法 `usage` chunk，按该已上报真实用量结算（模型调用仍标记未完成失败），不将已知费用挂为未知。
   - 供应商返回缺失、非非负安全整数或跨字段矛盾的 token 用量（如同时给出的 `hit` 与 `miss` 之和与 `prompt_tokens` 不等、超出 `prompt_tokens`），或出现非零 `cache_write_tokens` 但未配置 `cache_write_per_million_usd`：按 `usage_source = 'unknown'` 归一化，预留保持 `pending_reconciliation`，不得按已确认零费用结算。单边给出 `hit` 或 `miss` 时可推导补集，但必须保证 `cache_read + uncached = total_input`。
   - 预留结清与幂等以 `usage_reservations.status` 为准（同事务 `FOR UPDATE` 锁定预留行）：`reserved` 或 `pending_reconciliation` 的预留可被真实 `reported` 用量结清为 `settled` 并补记真实成本与 token；已 `settled`/`released` 的预留再次收到 settle 直接幂等返回，不重复累加台账或汇总。从 `pending_reconciliation` 补记不重复增加请求计数，`has_pending_reconciliation` 按是否仍存在未决预留重算。
   - Worker 退出或 Run 终态收口前，必须清扫该 Operation 仍为 `in_flight` 的残留请求，在同一事务内将其迁移到中断状态并将 `reserved` 预留转 `pending_reconciliation`、累加一次 `request_count`/`failed_request_count`（不依赖 `agent_executions` 仍处于 `running`），使其后续仍可被迟到真实用量结清。
      - 网关对 settle 的数据库写入做有限次短退避重试（只重试 DB 事务，绝不重发模型 HTTP 请求）；若模型已成功后 settle 仍失败，不得进入 fallback 端点重发该模型请求。
   - **图片生成预留与结算**：生图调用通过 `ImageGateway` 复用同一 `model_requests`（`purpose = 'image_generation'`）、`usage_reservations`（`reserved_tokens = 0`）与 `operation_usage_summaries` 账本，按配置单价（USD/张）在调用前原子预留并受 `AB_DEFAULT_RUN_MAX_COST_USD` 限制。未派发释放预留，成功返回按实际生成张数结算；超时或网络不确定结果记 `pending_reconciliation`，严禁对已派发外部生图自动静默重放。
   - **异步视频生成预留与结算**：视频任务通过 `VideoGateway` 关联独立 `media_generation_jobs`，复用同一 `model_requests`（`purpose = 'video_generation'`、`media_job_id` 非空、`operation_id` 可空）、`usage_reservations`（`reserved_tokens = 0`、`media_job_id` 非空）与 `operation_usage_summaries`（`media_job_id` 唯一可空、`operation_kind = 'video_generation'`，项目彻底清理后仍去关联保留平台成本审计）。提交成功获取外部 `provider_task_id` 后立刻短事务落库；连接前失败释放预留，完成后按单价快照结算；提交超时、轮询超时、取消后计费不明或安全熔断中止均置 `pending_reconciliation`，严禁自动重放二次提交。
   - **后台记忆提取与会话摘要独立记账**：`memory.extract` 与 LLM 增量 `conversation.summarize` 通过 `background_job_key` 独立记入 `model_requests`（`purpose = 'summarization'`、`operation_id = NULL`）、`usage_reservations` 与 `operation_usage_summaries`（`operation_kind IN ('memory_extraction', 'conversation_summary')`），与前景 `operation_id` 生命周期物理隔离。受双层后台上限约束：单次任务至多 1 次逻辑模型调用并限制最大输出 Token（`AB_BACKGROUND_LLM_MAX_OUTPUT_TOKENS`），且近 24 小时受项目调用次数上限（`AB_BACKGROUND_LLM_PROJECT_MAX_CALLS_24H`）与空间成本上限（`AB_BACKGROUND_LLM_WORKSPACE_MAX_COST_24H_USD`）约束。超限、缺端点、调用失败或返回非法结构时自动降级（记忆提取保留同步底线记忆，会话摘要回退确定性摘要），绝不阻塞前景操作或改写前景账目。

### DeepSeek 字段映射（防重复累加）

| DeepSeek 原始字段 | 归一化字段（`model_requests`） | 说明 |
|---|---|---|
| `usage.prompt_tokens` | `total_input_tokens` | 总输入量 |
| `usage.prompt_cache_hit_tokens` | `cache_read_tokens` | 缓存命中输入 |
| `usage.prompt_cache_miss_tokens`（或 `prompt - hit`） | `uncached_input_tokens` | 未命中输入，核对 `cache_read + uncached = total_input` |
| *(供应商单列写入费时)* | `cache_write_tokens` | DeepSeek 自动缓存未单列时记 `0` |
| `usage.completion_tokens` | `output_tokens` | 总输出量 |
| `usage.completion_tokens_details.reasoning_tokens` | `reasoning_tokens` | 独立记录子项，不重复加回 `output_tokens` |

## 3. 缓存稳定化 Context Builder 与截图隐私闸门

同一 `ContextEpoch` 内消息严格按以下四段固定顺序序列化，以最大化前缀缓存命中率：

| 分段 | 内容 | 稳定性要求 |
|---|---|---|
| 段 1：稳定系统前缀 | 版本化平台指令 + 角色指令 + 已选 Skill + 按名称升序、键名规范化的 Tool Schema | 严禁写入时间戳、trace_id 或动态计数；同 Epoch 内字节级稳定 |
| 段 2：版本与任务基准 | 过滤至 `base_version_id` 谱系（含 `version_id IS NULL` 根记忆）并经优先级与预算裁剪的 `project_memories` + 生效需求/验收条件 + 批准计划/上游产物 + 最新会话摘要 | Epoch 创建时固化快照；记忆区块按 `auth_rule`/`constraint`（`user_explicit` 优先）> `requirement`/`decision`/`architecture` > 最近 3 条 `delivery_summary` 排序，受条数与 Token 上限（默认 24 条且 `<= min(2000 tokens, effective_budget * 8%)`）约束；仅发生预算截断溢出时，在段 2 附溢出提示并于 Epoch 1 开放只读 `memory_query` 工具，同一 Epoch 内工具集与段 2 快照保持不可变 |
| 段 3：Epoch 追加流 | 按 `sequence` 递增的 `agent_messages`（含配对工具请求/结果与 `[file_modified: path]` 失效提示） | 仅尾部追加，不改写前序消息 |
| 段 4：尾部动态提示 | 预算告警、刚合并的追加指令增量（若有） | 置于末尾，不破坏前段缓存前缀 |

### 图片块隐私闸门

组装多模态 `image` 块前服务端强制核验资产来源：
- `user_upload`（用户主动上传的参考图/素材）：允许附带。
- `verification_evidence`（隔离验证环境截图）：仅 `qa_engineer`、`designer`、`repair` 任务允许自动附带。
- `generated_asset`（本操作或会话已批准的设计图）：仅当编码模型端点 `supportsVision = true` 且关联已批准 `design` Artifact 时附带图片块；当 `supportsVision = false` 时不报错，直接向模型注入已批准 `DesignSpec` 结构化视觉契约。
- `preview_screenshot`（真实预览框选截图）：**必须核对同操作存在 `operation_interactions(kind = 'screenshot_confirmation', status = 'answered')` 且 `binding_snapshot.screenshot_digest` 与资产 `sha256` 匹配**，否则拒绝附带并报错。

## 4. 两级上下文压缩与冷恢复算法

令 `effective_budget = contextWindowTokens - outputReserve - nextToolReserve - floor(contextWindowTokens * 0.10)`：

1. **Tier 1 · Epoch 内轻量裁剪（触及 75% `effective_budget`）**：
   - 不切换 Epoch，保留段 1 稳定前缀。
   - 将 6 轮前已被重读/修改的旧文件内容、以及超过 4 KB 的已解决错误日志替换为引用摘要（`[pruned: path@sha256 / obj_key]`）。
   - 同一 `tool_call_pair_id` 的请求与结果必须同留或同摘要，严禁拆散配对。
2. **Tier 2 · 跨 Epoch 检查点压缩（触及 85% 或遇 `context_length_exceeded`）**：
   - 先核对当前 Execution 无 `status IN ('running', 'unknown')` 的未决工具调用，防止用摘要误判副作用已完成。
   - 调用 `summarization` Profile 生成结构化 `agent_context_checkpoints.summary_payload`（必含 `original_goal`、`approved_scope`、`input_revision`、`modified_files[]`、`completed_side_effects[]`、`unresolved_issues[]`、`referenced_artifact_ids[]`）。其中原始目标、批准范围、输入修订、修改文件、已确认副作用与引用产物等权威字段由程序从业务与执行记录读取并跨压缩累积合并；模型仅生成工作 notes 与 `unresolved_issues`，不得覆盖程序确认的事实或写入未验证的工具成功状态。
   - 将旧 `agent_context_epochs` 置 `compacted`，创建 `epoch_number + 1`，以「段 1 稳定前缀 + Checkpoint 摘要 + 最近 2 轮完整配对消息」继续；不因换 Epoch 重放工具或沿用过期审批。
3. **一个月后冷恢复**：
   - 不依赖供应商缓存，不重放已清理的 `agent_messages`。
   - 直接由 `projects.current_version_id`、对应谱系的 `project_memories`、`project_requirements`、`acceptance_criteria`、最新 `conversation_summaries`、近期可见消息与按需 `repo_read_file` 构造全新 Epoch 1。
