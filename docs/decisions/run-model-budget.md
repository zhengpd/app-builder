# Run 模型预算与有效执行时间

## 背景

线上多次 Build 在 60 次请求时终止。另一次 Build 只使用约 0.1044 USD，自动修复阶段仍因单角色轮次上限终止。Visual Edit 对合法 TypeScript 泛型的误注入还会触发无效修复。

## 决策

新版 Plan 和 Build 各自在首次领取时固化费用上限、有效时间上限、内部请求保护与修复次数（`policy_version = 2`）。角色、摘要和供应商重试共享该 Run 的台账。固定角色轮次仅用于旧版在途 Run 的排空过渡兼容。保留无进展熔断和有限的自动修复次数（默认 3 轮）。

费用表示按平台配置的价格快照执行预留和结算的资源控制。供应商账单可能因定价或真实用量与预留不同而产生差异。达到模型费用预算时，已明确 `finish_build` 的候选在剩余有效执行时间内可以走无模型必要验收与原有交付确认。未完成的工作作为失败保留诊断与验证证据，手动重试建立关联的新 Run。

### 2026-12-24 复审收口裁决（Owner 已确认）

1. **旧版在途 Run 排空门禁**：历史旧快照未保存当时的轮次/请求上限（且线上历史 env 与代码默认值不同），无法可靠还原各旧 Run 原始上限。因此上线门禁要求在部署新版前**先排空全部非 `policy_version = 2` 的在途 Plan/Build Run**（包括快照为 `NULL` 的已排队未领取行）。代码对排空窗口内极小概率残留的未排空旧快照继续按当前 env 兼容读取旧轮次/请求上限，并在运维手册明确调整旧 env 会影响这些残留旧 Run；排空完成后该路径不再作用于新 Run。
2. **主动暂停/取消：即时中止且请求落库即停表**：`pausing` / `cancelling` 在 API 事务落库时即通过 `closeRunClock` 关闭当前活动区间，后续最小安全收尾不再计时；控制事件经同事务 outbox（`pubsub:operation-control`）投递到 Redis `ab:operation:control` 频道立即中止活跃模型流与可中断命令，跳过剩余工具批次。控制中止抛出独立的 `OperationControlInterrupt` 并收口为 `paused` / `cancelled`（非 `failed`），被中止任务落 `cancelled`、Execution 落 `interrupted`/`cancelled`，不消耗后续任务技术重试次数。漏收 Pub/Sub 时由 DB turn 边界检查兜底，且因已关钟不会继续消耗预算。订阅连接沿用 `enableReadyCheck: false` 避免 `INFO` 在订阅态执行导致重连。
3. **`BUDGET_EXCEEDED` HTTP 状态码统一为 `422`**：与全部预算 `AppError` 代码保持一致，避免与 `RATE_LIMIT_EXCEEDED`（`429` 频控）混淆；细分原因持久化在 `metadata.budgetDiagnostic.reason`。

### 台账与证据收口原则

- 预留结清与幂等以 `usage_reservations.status`（行锁）为准：`reserved` / `pending_reconciliation` 都可由迟到真实 `reported` 用量结清为 `settled`；`settled`/`released` 重复 settle 幂等返回。
- 请求是否发出由适配器边界证据决定：本地缺 key 与可证明连接前失败记 `REQUEST_NOT_DISPATCHED` 并释放预留、不计请求数；已收到 HTTP 响应的 4xx（非 408）释放费用预留但计入请求保护；含糊网络错误保守保留 `pending_reconciliation`。
- `settle` 只重试数据库事务（有限次数），不重发模型请求；模型成功后 settle 失败不得触发 fallback 重发。Worker 退出/终态时按 `model_requests.status = 'in_flight'` 清扫未关闭请求转待对账。
- 终态 `succeeded` 在写终态同一 SQL 更新中关闭时钟；预算中止的验证证据区分 `completed + failed`（已跑完 QA 未通过）与 `timed_out/errored + inconclusive`（QA 被中止或未进入 QA，验收项全部 `not_executed`，不得伪造通过）。工作台按失败候选 ID 展示对应质量报告，不复用上一版本通过报告。

## 取舍与重新评估

只提高角色轮次会继续保留相互独立的提前终止条件。只用费用上限则无法限制低价请求、重复调用和工具等待的资源消耗。有效时间与请求保护提供这些边界。Worker 异常退出时按最后可信租约截断活动区间，进程停止至租约到期之间可能计入预算，租约到期后的重新调度等待不计入。内部异常请求保护按实际发出的模型请求计数（包含供应商 429 等响应，以防限流重试失控），未发出的请求（`REQUEST_NOT_DISPATCHED`）不计入；费用预算只计入已结算、活跃预留与待对账预留。内部构建种子、检查点、预览与 Restore 读取未剥离的原始 Git 树，导出专用 AST 剥离仅作用于外部导出，避免平台清理逻辑改写用户源码或提交进新版本。

使用真实模型验证成功交付耗时、每次交付费用、异常保护触发率和供应商对账偏差。正常项目反复触发内部保护，或者费用经常超过预留时，重新评估保护阈值和价格配置。

### 无进展熔断与模型上下文源码保真（Owner 选定方案 A）

取消角色轮次硬顶后，两个存量摩擦被放大：① 返回给模型的工具结果套用落库凭据正则脱敏，把 `password: string` 等普通类型声明改成 `[redacted]`，导致模型拿失真片段拼补丁永远不匹配；② 同参数计数跨全程累计且只在文件字节变化时清零，加上每次 `sandbox_exec` 后无差别提示重读文件，把按提示核对文件的模型误判为循环。决策：模型上下文/外置 `tool_result_read`/摘要输入保留源码原文，脱敏严格保留在落库预览、UI 明细、日志与 journal 边界；从脱敏 journal 恢复模型上下文时用明确的“输出已省略请读当前文件”提示而非回放 `[redacted]` 代码；非只读工具改连续窗口（第 3 次具体纠偏、第 5 次仍无进展才终止），只读检查不直接熔断，验证类命令成功或文件有效变更即清零，参数哈希按排序后的规范化 JSON 计算。根本性的成本与时间兜底仍由 Run 预算承担。

[运行契约](../../spec/code/agent-runtime.md) · [预算台账](../../spec/code/model-context.md) · [部署排障](../operations-runbook.md)
