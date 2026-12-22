# 本地实测总结与服务器 LIVE 交接清单

本文诚实区分 **本地已完成自动化实测项** 与 **需在目标 Linux 生产/预发环境复验的 LIVE 项**，不以替身测试冒充真实外部环境验证。

## 1. 本地已自动化实测范围

| 验证层 | 实测覆盖 |
|---|---|
| 单元测试（`pnpm test`） | 契约信封与 SSE 游标、配置生产安全守卫与脱敏日志、操作/交互状态机、DeepSeek 用量归一化与缺视觉模型拒图（D22）、上下文压缩与冷恢复、DAG 调度/熔断/`unknown` 对账、受控模板与导出剥离（P09/P46）、6 步 SQLite 交接与单向防回退闩锁、泛域名标签与 Visual Edit 起源校验、8 命名空间双语对等与 23 错误码覆盖 |
| 基础设施集成测试（`pnpm test -- --infra`） | 真实 PostgreSQL 16（58 表、零 PG 原生 enum、写锁/独占挂载锁/单分享/单待答交互/跨项目复合 FK/延迟循环 FK）、真实 Redis 7（限流 + BullMQ + Pub/Sub）、D8 两步恢复与断网重放、首次发送原子事务与幂等冲突 `409`、Outbox 投递、并发 HITL 竞态 `[200, 409]`、SSE 补读、V1 原子提交、素材授权阻断与 Remix、独立 Restore、D17 回收站彻底清理断链保审计 |
| 浏览器组件测试（`pnpm test -- --browser`） | Vite+ Browser Mode（Chromium）实测首页与工作台渲染、中英双语零刷新切换保草稿、HITL 审批卡与 `Steer`/`Append`/`Interrupt`/`Stop` 交互 |
| 原生 Playwright E2E（`pnpm test:e2e`） | 实测真实 Vite+ Dev Server + Chromium 跨路由主流程（Home → Workspace → Recovery → Public Share） |

## 2. 需在目标 Linux / LIVE 环境复验的交接清单

以下 3 类验证依赖宿主机之外的真实凭据或 Linux 内核特性，须在上线前由运维/Owner 在目标服务器复验：

1. **真实 DeepSeek API 生成与回归质量（`LIVE`）**：配置真实 `DEEPSEEK_API_KEY` 后，对 P02 / P03 / P04 / P11 执行端到端真实生成与多轮修复评估，核对真实 token 用量、成本快照与业务回归通过率。
2. **Linux OpenSandbox / gVisor 容器网络隔离**：在 Linux 宿主机复验生成应用容器在 `--network none` / `sandbox_net`（`internal: true`）下彻底无法访问外网及平台 PostgreSQL / Redis 内网端口（P09 / P25 / P54）。
3. **公网泛域名 HTTPS 证书（`*.preview.<domain>`）**：在配置真实 DNS 泛解析与 Caddy ACME DNS-01 凭据后，复验公网 `https://<label>.preview.<domain>` 独立 Origin 隔离、预览 Cookie 作用域与 `frame-ancestors` CSP 头（P54）。
