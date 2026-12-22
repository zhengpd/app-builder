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

1. **调用前短事务**：估算本次请求最大 token 与费用，校验 `SUM(settled_cost) + SUM(reserved_cost) <= budget_snapshot.max_cost`，插入 `usage_reservations(status = 'reserved')` 与 `model_requests(status = 'in_flight', pricing_snapshot = ...)`。
2. **事务外调用**：执行真实 DeepSeek HTTP Stream 请求。
3. **调用后短事务**：
   - 返回真实用量：`model_requests` 置 `succeeded` 与 `usage_source = 'reported'`，`usage_reservations` 置 `settled`，原子累加 `operation_usage_summaries`。
   - 调用前取消或明确未计费失败：`model_requests` 置 `cancelled`/`failed`，`usage_reservations` 置 `released`。
   - 断流/超时且计费未知：`model_requests` 置 `timeout` 与 `usage_source = 'unknown'`，`usage_reservations` 置 `pending_reconciliation`，`operation_usage_summaries.has_pending_reconciliation = true`。
   - Worker 恢复关闭 `in_flight` 请求时，必须在同一事务内完成请求状态迁移、预留转 `pending_reconciliation` 与 `operation_usage_summaries` 累加；只有实际完成 `in_flight` 状态迁移的请求才增加 `request_count` / `failed_request_count`。迟到到达的真实用量可以补记成本与 token 并将对应预留结清，但不得重复增加请求计数；`has_pending_reconciliation` 按是否仍存在未决预留重算。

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
| 段 2：版本与任务基准 | 过滤至 `base_version_id` 谱系的 `project_memories` + 生效需求/验收条件 + 批准计划/上游产物 + 最新会话摘要 | Epoch 创建时固化快照 |
| 段 3：Epoch 追加流 | 按 `sequence` 递增的 `agent_messages`（含配对工具请求/结果与 `[file_modified: path]` 失效提示） | 仅尾部追加，不改写前序消息 |
| 段 4：尾部动态提示 | 预算告警、刚合并的追加指令增量（若有） | 置于末尾，不破坏前段缓存前缀 |

### 图片块隐私闸门

组装多模态 `image` 块前服务端强制核验资产来源：
- `user_upload`（用户主动上传的参考图/素材）：允许附带。
- `verification_evidence`（隔离验证环境截图）：仅 `qa_engineer`、`designer`、`repair` 任务允许自动附带。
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
