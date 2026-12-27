# P01–P57 验收测试追踪矩阵与自主实施基线

本文建立 [P01–P57 产品验收场景](../product/acceptance.md) 与自动化测试、责任模块及本地/服务器交接边界的一一追踪关系，配合[运行保障](quality.md)作为 coding agent 自主实施的完成标准。

## 1. P01–P57 验收测试追踪矩阵

测试层级：`U`=Unit、`DB`=PostgreSQL/SQLite 集成、`C`=Zod/API 契约、`E2E`=Playwright 浏览器端到端、`FD`=故障注入演练、`LIVE`=真实 DeepSeek/Linux 沙箱实测（本地缺 Linux gVisor 或 DeepSeek Key 时单列交接清单，严禁以替身标为真实验证通过）。

| 场景编号 | 验证主题 | 必需测试层 | 责任模块 | 本地交接 / 服务器边界 |
|---|---|---|---|---|
| P01, P13, P14, P45 | 匿名隔离、首次发送幂等、两步恢复与断网领取 | `DB`, `C`, `E2E`, `FD` | `api`, `domains/identity`, `app-web` | 100% 本地可验 |
| P02, P03, P04, P11 | 参考图 Plan/Build、任务看板真实生成、V1→V2 增量与回归修复 | `C`, `E2E`, `LIVE` | `agent-runtime`, `model-gateway`, `project-templates`, `app-web` | 替身流程本地全验；真实生成质量需 `LIVE` DeepSeek |
| P05, P06, P07, P26 | 并发多标签 HITL、停止无迟到交付、断网去重、审批过期重验 | `DB`, `C`, `E2E`, `FD` | `domains/operations`, `orchestration`, `execution` | 100% 本地可验 |
| P08, P12, P37, P41, P42 | 历史查看与 Restore 保留真实数据、权限退化阻断、独立 Restore 互斥、Remix 及源清理断链 | `DB`, `C`, `E2E`, `FD` | `domains/versions`, `domains/sharing`, `git`, `application-runtime` | 100% 本地可验 |
| P09, P25, P38, P46 | 干净环境独立导出运行、外部 API 禁调与示例降级同意、预览/导出一致 | `C`, `E2E`, `LIVE` | `project-templates`, `preview-gateway`, `sandbox` | 导出包本地实测；容器断外网在 Linux 复验 |
| P10, P17, P18, P39, P40, P57 | 一个月冷恢复、即时打断暂停/恢复与停止、运行中 Steer/追加指令、主动重试新建 Run、基础版本漂移确认 | `DB`, `C`, `E2E`, `FD` | `agent-context`, `agent-runtime`, `domains/operations` | 100% 本地可验（时间快进 + 活跃流/命令中断 + 切换原子性演练） |
| P15, P16, P35, P36, P47 | 按需登录、首位管理员一次性初始化、管理员重置撤旧会话、自定义业务权限、兼容/不兼容迁移 | `DB`, `C`, `E2E`, `FD` | `project-templates`, `domains/runtime`, `qa-verification` | 100% 本地可验 |
| P19, P24, P56 | Visual Edit 定位与选区截图确认、导出剥离标记、双语无感切换/草稿隔离、缺视觉模型拒图 | `U`, `C`, `E2E` | `app-web`, `preview-gateway`, `model-gateway`, `project-templates` | 100% 本地可验 |
| P20–P22, P27–P33, P44 | 单有效分享与跨设备复制、公开确认三选一、链接失效保留候选、访客独立自动登录/7 天闲置清理/只读演示、逐版与逐素材 Remix 授权 | `DB`, `C`, `E2E`, `FD` | `domains/sharing`, `preview-gateway`, `app-web` | 100% 本地可验 |
| P23, P34, P53 | 7 天回收站恢复与彻底清理、归档不中断执行/分享、彻底清理后去关联脱敏审计与成本汇总保留 | `DB`, `C`, `E2E`, `FD` | `domains/projects`, `background-jobs`, `domains/usage` | 100% 本地可验 |
| P43, P48–P52 | 版本切换旧页 409 禁写保草稿、高影响/分享合并审批、容量不足与迁移失败保原库、新版写后禁回退旧副本、历史预览隔离演示库 | `DB`, `C`, `E2E`, `FD` | `application-runtime`, `preview-gateway`, `domains/delivery` | 100% 本地可验 |
| P54, P55 | 泛域名独立 Origin 隔离、`/data/uploads` 白名单/交接保活/导出排除、匿名服务端限流与修复耗尽 | `DB`, `C`, `E2E`, `FD`, `LIVE` | `preview-gateway`, `project-templates`, `api`, `agent-runtime` | 本地 `*.localhost` 全验；Linux 泛域名 TLS 上线复验 |

### 请求理解专项（补充 P01–P57）

按[产品专项场景](../product/acceptance.md)验证实际分支及用户结果，按[意图契约](intent-recognition.md)核对内部守卫。

| 场景编号 | 必需测试层 | 责任模块与证据 |
|---|---|---|
| INT-P01–P06、INT-P14 | U、E2E、LIVE | 编排与模型网关验证复合动作、否定、选中目标、局部与常规分支、保留回归及双语一致性。真实模型单列 |
| INT-P07–P11、INT-P13 | U、DB、C、E2E | 编排与交互验证跨项目、过期及伪造引用拒绝，冲突不放行；含否定/谓词反例、保留缺失、部分候选、已答归属与实质歧义守卫。两种模式纯咨询均不建沙箱、不写应用、不交付，迟到指令不产生虚假交付回执 |
| INT-P12 及故障注入 | U、DB、FD | Worker 验证暂停、取消、修订失效、继续任务被改写 `input_revision` 后的旧路由拒绝、旧 Plan 批准及 Approved Plan 上下文失效、只读同事务提交与锁顺序并发。核对正常额外调用至多一次、预算记账、日志脱敏、无迁移及存量字段语义不变 |
| 拒绝后重算、交互发布与 Revalidate、沙箱行为验收 | U、DB、C、沙箱、E2E | 拒绝 IR 的 goal/目标/约束/歧义与 `forbid` 守卫；只展示有 `interaction.requested` 的卡片、未发布行不占唯一位置、Revalidate 重建绑定且 SSE 通过契约；干净 SQLite 迁移、业务 HTTP 读写、`deepStrictEqual`、假资源/外链拒绝与修复脚本替换/省略重跑 |

V1 口径补充：`INT-P04` 局部路径覆盖颜色与纯静态文案（间距走 `feature_iteration`）；`feature_iteration` 的回归证据须包含隔离沙箱内的可执行行为检查；P57 中流内 Steer 硬中止适用[实体状态机](state-machines.md)第 5 节 V1 豁免，V1 验证安全点合并与过期回复不消费。

## 2. 强制自动化验证命令与完成标准

工程实施后根 `package.json` 必须提供并维持以下脚本全部通过：

| 命令 | 验证内容 |
|---|---|
| `pnpm typecheck` | 全 Monorepo 严格 TypeScript 检查，含 `zh-CN` / `en-US` 双语键 100% 对等校验 |
| `pnpm check` | Vite+ 统一静态门禁（Oxfmt 4 空格格式 + Oxlint 代码规范 + 单文件 ≤ 500 行 / 手写函数 ≤ 50 行 / 模块边界检查） |
| `pnpm test` | 默认仅执行单元测试层（`*.test.{ts,tsx}`）：状态机转换、上下文压缩、脱敏管道、用量归一化、权限交集、双语键与错误码覆盖、HTTP 契约路由 |
| `pnpm test -- --infra` | 显式执行外部基础设施测试层（`*.infra.test.ts`）：真实 PostgreSQL + Redis + SQLite + Git Bare Repo 约束、事务与故障注入测试 |
| `pnpm test -- --browser` | 显式执行浏览器组件与页面测试层（`*.browser.test.{ts,tsx}`，Vite+ Browser Mode / Chromium）：工作台交互、双语无感切换与草稿保留、Visual Edit DOM 标记与选区行为 |
| `pnpm test -- --all` | 一次性执行全部分层测试（`unit` + `infra` + `browser`） |
| `pnpm test:e2e` | 原生 Playwright 多上下文/跨 Origin 全栈端到端主流程（泛域名隔离、多标签并发、Share/Remix、Recovery、Export 独立启动） |
| `pnpm test:live` | 可选（需真实 `DEEPSEEK_API_KEY`），执行固定评估集并输出脱敏实测报告 |

## 3. 自主实施阶段依赖顺序与停止边界

推荐按 14 阶段依赖顺序推进：工程骨架与基础 Compose（01）→ 共享 Zod 契约与 58 表 Drizzle Migration（02）→ 身份/两步恢复/项目/资产/幂等与限流（03）→ 操作状态机/Outbox/BullMQ/SSE（04）→ Model Gateway 与 Context 压缩（05）→ Agent Runtime 调度与工具注册表（06）→ Sandbox 适配与 `fullstack-ts-v1` 受控模板（07）→ Git/SQLite 6 步交接/泛域名预览代理与导出（08）→ `app-web` 工作台与双语体系（09）→ 自动验收回归与合并审批（10）→ 分享/访客演示/Remix 与 Visual Edit（11）→ 即时打断/转向/追加与独立 Restore（12）→ P01–P57 全量回归与故障演练（13）→ 单机 Linux 部署配置、运行文档与真实未验项交接清单（14）。

- **自主决策范围**：模块与函数拆分、等价算法、白名单依赖锁版本、测试夹具、编译与缺陷修复、阶段内自审重构。
- **必须停止上抛**：规约实质冲突；需改变已确认的产品行为、数据归属、权限边界或降低 P01–P57 标准；容器/网络隔离无法成立；产生未授权费用或破坏性操作；必需外部凭据缺失。

## 4. Agent 长上下文与执行恢复补充技术验证约束

以下约束属于第 2 节自动化验证标准的技术子项，不新增产品验收编号；当前实测覆盖与未实现契约差距见[本地实测总结与服务器 LIVE 交接清单](../../docs/live-verification-handoff.md)。

| 验证主题 | 必需测试层 | 核心断言 |
|---|---|---|
| 请求预算与供应商超窗恢复 | `U`, `DB` | 超 `effective_budget` 请求不发给供应商；`context_length_exceeded` 最多强制压缩重试一次；`finish_reason: length` 不按成功交付 |
| 工具结果外置与协议配对 | `U`, `DB` | >16 KB 结果外置且可按 Operation 鉴权分页回读、跨 Operation 拒绝；多工具批次与恢复读取后配对完整 |
| Epoch 原子切换与摘要降级 | `DB` | 成功压缩原子关闭旧 Epoch、建新 Epoch 并落 Checkpoint；摘要非法 JSON 或预算无净收益时保留原 active Epoch 且不写 Checkpoint |
| Worker claim 与技术重试预算 | `DB`, `FD` | 失 claim / 过期 Execution 的旧 Worker 不能写工具、压 Epoch、覆盖失败或提交交付；同一任务签名重跑不超过 `max_attempts` |
| 恢复用量记账与快照水位 | `DB`, `FD` | 恢复关闭的 `in_flight` 请求只计一次请求/失败数，迟到真实用量只补记一次成本/token；快照未覆盖最后沙箱写入（含失败写入）时不自动恢复 Build |
