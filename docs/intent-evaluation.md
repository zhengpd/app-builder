# 意图识别评测

在仓库根目录运行固定回归样本。它们使用合成的请求、基准版本状态、实体和证据，向生产识别入口注入固定模型候选。默认测试无需真实模型或数据库，也不会因为本地 `.env` 存在凭据而调用真实模型。

```sh
pnpm test -- apps/backend/src/orchestration/intent/evaluation.test.ts
```

样本断言动作多重集计数、目标绑定、带原始 `quote` 的显式保留与否定约束、裁决和路由，并检查关键歧义、禁止行为和高风险放行。评分器同时检查约束的 `quote` 原文与来源，并新增 `extraTargets` 记录未被预期目标唯一匹配的额外目标；重复、未匹配或幻觉目标不能被忽略。

识别内部结果保留脱敏 `reasonCodes`，用于区分输入超长、候选/约束引文与证据问题、目标引用失效和不可用兜底。`candidateRejectedCases` 与 `reasonCodeCounts` 用于归因；安全降级为澄清后的候选拒绝本身不必然等于失败。INT-P04 使用同一句请求分别验证独立按钮与共享组件，局部路径另由 `verification.test.ts` 与沙箱集成测试覆盖颜色及纯静态文案 AST 差异门禁。

暂停恢复与并发验证分布在以下测试文件中：

- `intent-state-machine.infra.test.ts`：拒绝三分支、澄清拒绝防御、只读恢复、`deferred_after_commit` 的真实版本前提及无版本只读迟到回执。
- `intent-resume.infra.test.ts`：INT-P12 暂停恢复保留路由、不重复识别与交付去重。
- `intent-recovery-guards.infra.test.ts`：占位任务、修订变化与合并后重新识别。
- `intent-transaction-recovery.infra.test.ts`：Stop 与助手消息并发锁顺序、过期 Plan 批准回答拒绝。
- `intent-interaction-lifecycle.infra.test.ts`：未发布交互隐藏与 supersede、原子发布、Revalidate 当前绑定与 SSE 契约。

测试层对应关系见[验收矩阵](../spec/code/verification-matrix.md)。

## 沙箱内可执行验收

Build 的非局部路由（`feature_iteration`、`greenfield_fullstack`）在构建、迁移和健康检查通过后，会在隔离沙箱内启动应用并执行验收脚本（不在宿主机运行用户代码）：

- 每次行为验收清空 `/tmp/accept-data` 并重建目录，`APP_DATA_DIR=/tmp/accept-data`、`DATABASE_URL=file:/tmp/accept-data/app.db` 同时传给迁移与 server。存在 `src/database/migrations/meta/_journal.json` 时先执行 `npx --no-install drizzle-kit migrate`，迁移失败时不启动 server。每次验收使用独立本地端口（避免旧进程占用固定端口），EXIT trap 显式保留原脚本退出码并清理 server 与临时目录。
- 平台固定验收检查页面、本地静态资源可达与响应 `Content-Type`，拒绝 SPA fallback 返回 HTML。资源通过 `new URL` 解析并要求与本地 base 同源，外链不会导致沙箱请求外部 CDN，未验证外链按失败处理。
- `acceptanceScript` 上限在 Tool Schema 与工具执行中均为 30,000 字符，超限明确报错且不截断。AST 检查要求使用 `node:assert/strict` 导入的真实断言（含 `deepStrictEqual`、`rejects` 等）和全局 `fetch`，拒绝同名伪方法、注释伪造、`process.exit` 及别名/computed 绕过、动态代码、外部 URL 和 `child_process`。校验通过后写入沙箱脚本；每次 staging 前先删除旧自定义脚本，避免遗漏新脚本时误跑上一轮或误删本轮。
- 首轮修复返回的新 `acceptanceScript` 和 `summary` 会替换本轮后续 QA 与提交输入。修复未提供替代脚本时沿用上一份脚本，前一轮失败业务断言仍重跑；平台固定验收始终执行。QA 不调用模型，自定义断言的语义充分性仍是既有残余风险。

真实沙箱业务读写与资产守卫由 `intent-acceptance-sandbox.infra.test.ts` 覆盖；完整执行链的脚本阻断、替换与省略保留由 `intent-execution-chain.infra.test.ts` 覆盖。

## 真实模型语义评测

使用与 Worker 相同的模型路由配置及端点凭据，从仓库根目录执行以下命令。该命令会向所配置的真实模型发送合成样本并可能产生费用，只有获得单独授权后才可运行。入口关闭重试和供应商降级，每次语义调用超时为 30 秒。使用 `AB_MODEL_ENDPOINTS_JSON`、`AB_MODEL_ROUTING_JSON` 选择比较端点及其 `apiKeyEnv`。

```sh
pnpm test:live
```

入口模块在导入时不执行 `main`；直接运行且缺少 `--live` 时以退出码 2 结束，在 `loadBackendEnv` 和创建 Provider 之前返回。测试无凭据或防误调用分支时向 `loadBackendEnv` 传显式 source，使其不读取开发 `.env`，并用 `fetch` spy 验证零网络调用。仅取消 shell 环境变量不足以隔离根目录 `.env`。

LIVE 评测覆盖全部 18 条固定样本，并沿生产识别规则、模型网关、响应解析、实体解析与裁决执行。合成 `resolveTarget` 只搜索当前样本 `input.references`，按规范化 mention 与类型匹配，不跨样本拼接索引。报告包含每条样本的评分与 `reasonCodes`，以及汇总指标：

- 总体与语义路由准确率、额外与遗漏澄清、高风险放行；
- 动作匹配与意外动作、目标匹配/误绑/未解析/`extraTargets`；
- 约束失败、禁止动作、`candidateRejectedCases` 与 `reasonCodeCounts`；
- 模型完成缺失、调用次数（逐行 `semanticCalls`）、tokens 与延迟。

退出门禁保持现有路由、动作、约束、危险放行、未解析与模型完成要求，并加入 `extraTargets = 0`。`candidateRejected` 指标用于观察模型候选质量，不要求安全澄清样本的该值单独为零。报告不存储完整模型输入输出、用户真实数据或凭据。

将 JSON 输出与模型部署版本、仓库修订和评测日期一并保留。真实模型结果存在运行间波动，单次结果用于线索而非稳定基线；没有获得授权或没有重跑时，明确标注真实模型质量未验证。
