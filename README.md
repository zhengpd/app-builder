# App Builder

面向普通用户的 Web 应用生成平台。用户描述需求、上传参考图，通过对话让智能体规划和实现应用，在浏览器中直接试用，再基于可用版本持续修改。

**当前进度**  MVP 全栈主链路（58 表 PostgreSQL 迁移、共享 Zod/SSE 契约、实时 SSE Pub/Sub、Worker Outbox/BullMQ 调度与 AI 编排执行循环、自托管 OpenSandbox 沙箱与 `fullstack-ts-v1` 离线基础镜像、Preview Proxy 票据换发/按需唤醒/反向代理、双语前端工作台、本地分层测试与单机 Docker 部署配置）已在 `feat/mvp-delivery` 分支完成本地实测；真实 `DEEPSEEK_API_KEY` 生成质量、Linux gVisor 隔离与公网泛域名 TLS 列入[服务器 LIVE 交接清单](docs/live-verification-handoff.md)。

## 从一个任务看交付目标

1. 访客无需注册，输入「帮我做一个可以按分类筛选的任务看板」，附上喜欢的布局截图。
2. 在 Plan 中确认需求和验收条件，修改计划后点击「开始构建」。也可以直接使用 Build。
3. 智能体生成代码并验证应用。用户在 V1 预览中添加任务，刷新后仍能找到它。
4. 用户要求「增加搜索，保留已有分类」。构建期间 V1 仍可用。交付 V2 时展示改动和分类回归结果。
5. 用户可查看源码、比较版本、恢复 V1 或将有权复制的 V1 Remix 为独立项目。中断或失败不会覆盖上一次成功交付。

## 阅读入口

| 文档 | 适合解决的问题 |
|---|---|
| [领域术语](spec/glossary.md) | 项目、执行、版本、预览之间是什么关系？ |
| [产品规约](spec/product/README.md) | 首版做什么，用户如何操作，怎样算完成？ |
| [技术规约](spec/code/README.md) | 模块如何分工，如何保证隔离、一致性与可恢复性？ |
| [开发协作约定](AGENTS.md) | 如何修改仓库、验证变化和同步文档？ |
| [运行与运维手册](docs/operations-runbook.md) | 如何启动本地开发、执行迁移、运行分层测试与单机 Linux 部署？ |
| [本地实测与 LIVE 交接](docs/live-verification-handoff.md) | 本地已验项与目标服务器必须复验的 LIVE 项有哪些？ |
| [项目简要说明](docs/project-brief.md) | 实现思路与关键取舍、当前完成程度、后续扩展优先级是什么？ |

## 预期部署方式

首版以单台 Linux 服务器为基线。TypeScript 前后端共享契约，API 与 Worker 独立运行。PostgreSQL 保存业务状态，Redis 与 BullMQ 调度任务。平台通过 Git 管理用户源码，使用自托管沙箱运行生成的应用。外部在线服务以一个支持图片和工具调用的模型 API 为目标。

[架构与取舍](spec/code/architecture.md)说明各组件的职责。[待验证事项](spec/code/README.md)列出公开运行前必须解决的问题。

首版目标包括[完整功能范围](spec/product/scope.md)与[分享体验](spec/product/sharing.md)。首个模型供应商为 DeepSeek。[生成应用](spec/code/application-runtime.md)使用独立 Node.js 服务和 SQLite。首版保证重启持久化，不提供整机故障后的数据恢复保证。

## 本地工程交接

交付完整工程、迁移、部署配置和本地验证记录。对缺少真实凭据或 Linux 沙箱能力的项目列明未验原因及服务器复验步骤。项目所有者负责 Linux 服务器验证、公开部署和上线。未取得真实证据前不能标记完整验收通过。

## 提交评审前

- 提供可直接访问、无需注册的在线地址和可复制的体验需求。
- 从干净环境实测安装、配置、迁移、启动、停止与清理，再将命令和环境变量说明补入本文。标明宿主机要求、模型凭据、网络依赖和预览域名配置。
- 按[验收场景](spec/product/acceptance.md)记录实测结果、失败案例及限制。明确生成应用的数据保留范围、外部配置和可导出内容。
- 开发与部署说明随实现放入 `docs/`。不得把模拟回放、演示录像或规划中的能力标为在线实测结果。
