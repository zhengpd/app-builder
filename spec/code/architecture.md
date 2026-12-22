# 架构与取舍

## 运行边界

首版在单台 Linux 主机上部署模块化单体。代码共享、进程隔离、独立资源预算。单机仍是故障域，不承诺高可用。

| 组件 | 拥有的职责 | 不应持有 |
|---|---|---|
| app-web | 对话、进度、预览、代码和历史视图 | 业务写入权、模型及沙箱密钥 |
| API | 会话授权、提交命令、资源查询、SSE | Agent 运行实例、Docker 控制权 |
| Preview Proxy | 泛域名预览鉴权、版本代次核对、安全头注入与受控反代 | 平台数据库写权限、模型及沙箱创建密钥 |
| Worker | 编排、调用模型、受控工具、验证、版本交付 | 浏览器会话密钥、任意宿主机执行接口 |
| 后台任务 | Outbox 投递、回收、归档、用量聚合、对账 | 用户交互连接 |
| [生成应用后端](application-runtime.md) | 独立运行 Fastify、Drizzle 和业务授权逻辑，直接访问本环境 SQLite | 宿主控制权、平台凭据、其他环境的挂载 |
| 沙箱服务 | 隔离文件、进程、端口与资源限制 | 平台数据库和正式 Git 仓库凭据 |

后台任务初期可与 Worker 共进程，保留独立消费能力，避免长任务占满恢复通道。API 与 Worker 可共用构建产物和镜像，分别配置入口、连接池、权限、资源与健康检查。

## 目标代码布局

采用 pnpm workspace。以真实复用和独立测试需求决定何时提取包。

| 位置 | 职责 |
|---|---|
| apps/app-web | React、Vite、TypeScript。按项目、对话、进度、预览、版本组织功能 |
| apps/backend/src/entrypoints | api、preview-proxy 与 worker 组装依赖 |
| apps/backend/src/api | Fastify、HTTP、SSE、身份与输入校验 |
| apps/backend/src/domains | 资源归属、领域状态机、业务约束 |
| apps/backend/src/orchestration | 调度、依赖检查、恢复、交付协调 |
| apps/backend/src/agents | 产品角色、技能、提示词和工具策略 |
| apps/backend/src/infrastructure | Drizzle、队列、通知、Git、文件与 Pino 日志适配 |
| packages/contracts | 前后端共享的 Zod 请求、响应与事件契约 |
| packages 下的候选模块 | agent-runtime、agent-context、model-gateway、sandbox、project-templates |
| infra | Docker Compose、Caddy、沙箱镜像、环境变量模板及宿主机配置，详见[配置与部署拓扑](configuration-and-deployment.md) |

API 和 Worker 调用相同的领域操作。编排层通过接口使用模型、工具、队列和存储。领域模块不导入 SDK、BullMQ Job 或 HTTP 类型。具体适配器由入口注入。每条核心状态只有一个写入规则来源。

## 取舍与演进条件

- PostgreSQL 持有业务事实。Redis + BullMQ 提供独立的调度、限流和实时通知，代价是增加 Outbox、重复消费处理及 Redis 运维。暂不并建 PostgreSQL 任务队列。
- Git 裸仓库存用户源码，本地文件系统存附件、构建与压缩轨迹。跨主机扩容前先解决仓库访问、单写入权和共享文件可用性。
- 自托管 OpenSandbox 优先验证，避免自建低层容器管理。首版不额外维护独立 Runner。
- [生成应用](application-runtime.md)使用独立 Node.js 后端和 SQLite，平台运行时与用户运行时隔离。平台负责环境隔离和版本交接，平台依赖不随生成应用导出。取舍见[应用数据访问决策](../../docs/decisions/application-sqlite-access.md)。
- 模型 API 是预期唯一必需的外部在线业务服务。镜像、依赖、浏览器下载及域名证书属于部署依赖，提前预装和记录。测试回放不能冒充真实生成。
- 根据排队延迟和资源竞争决定是否拆分验证与后台进程。仅在有性能证据或专用生态需求时增加 Go 或 Python。
