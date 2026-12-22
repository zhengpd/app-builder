# 本地实测总结与服务器 LIVE 交接清单

本文诚实区分 **本地已完成自动化实测项** 与 **需在目标 Linux 生产/预发环境复验的 LIVE 项**，不以替身测试冒充真实外部环境验证。

## 1. 本地已自动化实测范围

| 验证层 | 实测覆盖 |
|---|---|
| 单元测试（`pnpm test`） | 契约信封与 SSE 游标、配置生产安全守卫与脱敏日志、操作/交互状态机、DeepSeek 用量归一化与缺视觉模型拒图（D22）、上下文压缩与冷恢复、DAG 调度/熔断/`unknown` 对账、受控模板与导出剥离（P09/P46）、6 步 SQLite 交接与单向防回退闩锁、泛域名标签与 Visual Edit 起源校验、SSE reducer 去重合并、8 命名空间双语对等与 23 错误码覆盖 |
| 基础设施集成测试（`pnpm test -- --infra`） | 真实 PostgreSQL 16（58 表、零 PG 原生 enum、写锁/独占挂载锁/单分享/单待答交互/跨项目复合 FK/延迟循环 FK）、真实 Redis 7（限流 + BullMQ + Pub/Sub）、项目列表摘要与游标分页、D8 两步恢复与发起/确认幂等重放、首次发送原子事务与幂等冲突 `409`、Outbox 投递、并发 HITL 竞态 `[200, 409]`、失效 HITL 路由重验、暂停附带素材原子恢复、SSE 补读、V1 原子提交、截图确认 API、应用管理员初始化/重置串行化、公开分享访客演示生命周期、素材授权阻断与 Remix、独立 Restore、D17 回收站彻底清理断链保审计 |
| 浏览器组件测试（`pnpm test -- --browser`） | Vite+ Browser Mode（Chromium）实测首页与工作台渲染、中英双语零刷新切换保草稿、HITL 审批卡与 `Steer`/`Append`/`Interrupt`/`Stop` 交互、首页附件粘贴/失败/移除阻断提交、公开分享访客演示 `previewUrl` 与退出确认移除 iframe |
| 原生 Playwright E2E（`pnpm test:e2e`） | 实测真实 API + PostgreSQL + Redis + Vite+ Dev Server + Chromium 跨路由主流程（Home → Workspace 真实快照/HITL/操作控制/双语草稿保留/四标签右栏 → Delivery → Recovery 恢复码切换 → Public Share 与撤销 `410`），以及入口页 Plan 提交、恢复断网同键重试、恢复码主动轮换回归 |
| 全栈运行时冒烟（API + Worker + Preview Proxy + OpenSandbox） | 实测真实 PostgreSQL 16 + Redis 7 + 自托管 OpenSandbox（`app-builder/sandbox-base:v1`）：匿名会话 → 提交 Build → Outbox/BullMQ → Worker 编排与 OpenSandbox 离线构建校验 → Bare Git 提交与 V1 原子交付 → Preview 票据换发 → Preview Proxy 按需唤醒 OpenSandbox 预览实例并反代返回 200 HTML 与 CSP 安全头（模型层使用替身适配器，真实 `DEEPSEEK_API_KEY` 质量列入下方 LIVE 项） |
| 生产镜像构建实测 | 实测 `Dockerfile.sandbox-base`、`Dockerfile.backend`（含 workspace 生产依赖与 `git`）与 `Dockerfile.web` 全量构建通过 |

## 2. 需在目标 Linux / LIVE 环境复验的交接清单

以下 3 类验证依赖宿主机之外的真实凭据或 Linux 内核特性，须在上线前由运维/Owner 在目标服务器复验：

1. **真实 DeepSeek API 生成与回归质量（`LIVE`）**：配置真实 `DEEPSEEK_API_KEY` 后，对 P02 / P03 / P04 / P11 执行端到端真实生成与多轮修复评估，核对真实 token 用量、成本快照与业务回归通过率。
2. **Linux OpenSandbox / gVisor 容器网络隔离**：在 Linux 宿主机复验生成应用容器在 `--network none` / `sandbox_net`（`internal: true`）下彻底无法访问外网及平台 PostgreSQL / Redis 内网端口（P09 / P25 / P54）。
3. **公网泛域名 HTTPS 证书（`*.preview.<domain>`）**：在配置真实 DNS 泛解析与 Caddy ACME DNS-01 凭据后，复验公网 `https://<label>.preview.<domain>` 独立 Origin 隔离、预览 Cookie 作用域与 `frame-ancestors` CSP 头（P54）。

## 3. 后端运行时链路状态

此前列出的后端运行时缺口已全部打通并通过本地分层自动化测试与真实 OpenSandbox 端到端冒烟：

- **预览网关完整转发与 Visual Edit 桥接**：已打通 `owner_current` / `candidate` / `historical` / `share_demo` 的短期票据换发、子域 Cookie 鉴权、按需 OpenSandbox 唤醒、`/__ab/visual-edit-bridge.js` 托管、Redis Pub/Sub 缓存失效与 `409 PREVIEW_VERSION_STALE` 守卫。
- **Plan → Build、HITL 询问、上下文压缩与脉络召回**：已打通 Plan 批准自动转 Build、拒绝收口、`request_clarification` 询问挂起与带答案恢复、Tier 1/Tier 2 上下文裁剪压缩、版本谱系 `project_memories` 召回、多模态资产处理、交付审批门禁与后台滚动会话摘要。
- **应用管理员运行时凭据下发与缩略图采集**：已打通 HMAC 签名调用 `/__ab/internal/bootstrap-admin` 与 `reset-admin`（无活跃沙箱时优雅降级 `pending_runtime`），以及交付后异步生成项目缩略图资产并写回 `projects.thumbnail_asset_id`。
