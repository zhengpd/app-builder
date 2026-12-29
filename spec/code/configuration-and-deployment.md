# 配置、密钥边界与单机部署拓扑

本文统一平台环境变量命名、独立密钥管理、宿主机目录布局与单机 Docker Compose 拓扑，消除跨进程配置漂移，配合[架构与取舍](architecture.md)和[泛域名预览网关](preview-gateway.md)使用。

## 1. 单机进程与网络拓扑

单台 Linux 服务器通过 Docker Compose 编排全部平台组件，应用容器与平台数据库隔离在不同网络平面：

| 服务 / 进程 | 镜像 / 入口 | 监听端口（容器内） | 依赖与隔离边界 |
|---|---|---|---|
| `caddy` | 官方 Caddy | `80` / `443`（对外唯一入口） | 反代 `app.<domain>` 至 `app-web` / `api`，反代 `*.preview.<domain>` 至 `preview-proxy` |
| `app-web` | 静态产物（可由 Caddy 直接托管） | - | 纯静态构建产物，零密钥 |
| `api` | `apps/backend/src/entrypoints/api.ts` | `4000`（仅内网） | 访问 PostgreSQL、Redis、本地对象存储、Git 只读接口；不持有 Docker Socket |
| `preview-proxy` | `apps/backend/src/entrypoints/preview-proxy.ts` | `4100`（仅内网） | 校验短期预览 Cookie 与 `runtime_generation`，反代至目标 Sandbox 固定端口 `3000` |
| `worker` | `apps/backend/src/entrypoints/worker.ts` | `4200`（仅探针） | 消费 BullMQ、运行 Outbox 投递与后台清理/对账、调用 DeepSeek、Git 写服务与 OpenSandbox |
| `postgres` | PostgreSQL 16+ | `5432`（仅平台内网） | 平台业务唯一权威库，持久化数据卷 |
| `redis` | Redis 7+ | `6379`（仅平台内网） | 开启 AOF 持久化、`maxmemory-policy noeviction`，专用于 BullMQ 与 Pub/Sub 唤醒 |
| `opensandbox` | 自托管 OpenSandbox 服务 | 内网管理端口 | 仅允许 `worker` 与 `preview-proxy`（按需反代应用端口）通信，生成应用容器默认禁出站外网与平台内网 |

### 健康检查探针契约

- `GET /health/live`（`api`、`preview-proxy`、`worker` 均提供，免鉴权）：进程存活即返回 `200 { status: "ok", service, uptimeMs }`。
- `GET /health/ready`（免鉴权）：检查 PostgreSQL 连通性、Redis 连通性与必要存储根目录可读写，全通过返回 `200`，任一不可用返回 `503` 并列出降级依赖名（不泄露连接串）。

## 2. 宿主机持久化目录布局

生产部署将以下目录挂载于同一持久化数据根（`AB_DATA_ROOT`，默认 `/var/lib/app-builder`），严禁写入 `/tmp`：

```text
${AB_DATA_ROOT}/
├── postgres/                     # PostgreSQL 数据卷
├── redis/                        # Redis AOF 持久化卷
├── git-repos/                    # 每项目独立 Git Bare Repo（按 repository_key 索引）
├── objects/                      # 本地对象存储（用户上传资产、构建产物、压缩 JSONL 归档）
├── app-envs/                     # 生成应用受控数据卷（仅单环境单代次挂载至 Sandbox /data）
│   └── <env_public_id>/
│       ├── gens/<gen_storage_key>/   # SQLite 主文件与 WAL/SHM
│       └── uploads/                  # 应用运行期受控上传目录（版本交接不重复拷贝）
└── pnpm-store/                   # 受控离线 npm 白名单依赖缓存（只读挂载或受控安装）
```

## 3. 统一环境变量与密钥清单

除非敏感运行参数外，密钥严禁入库、严禁写入日志或传给生成应用沙箱。`.env.example` 必须列出全部键名及安全默认值说明：

| 分组 | 环境变量名 | 必填 | 用途与安全要求 |
|---|---|---|---|
| 基础与域名 | `NODE_ENV`、`AB_APP_ORIGIN`、`AB_PREVIEW_BASE_DOMAIN`、`AB_DATA_ROOT` | 是 | 运行环境、主站源（如 `https://app.example.com`）、泛域名根（如 `preview.example.com`，本地 `localhost`）、持久根 |
| 端口 | `AB_API_PORT`（`4000`）、`AB_PREVIEW_PROXY_PORT`（`4100`）、`AB_WORKER_HEALTH_PORT`（`4200`） | 否 | 内网监听端口 |
| 数据库与队列 | `DATABASE_URL`、`REDIS_URL` | 是 | PostgreSQL 与 Redis 连接串 |
| 独立密钥（严禁复用） | `AB_SESSION_SECRET`、`AB_RECOVERY_KDF_SECRET`、`AB_SHARE_CREDENTIAL_KEY_V1`、`AB_SHARE_CREDENTIAL_ACTIVE_VERSION`、`AB_PREVIEW_COOKIE_SECRET` | 是 | 分别用于平台会话、D8 两步恢复结果派生加密、D7 分享链接跨设备 AEAD 加密（带版本轮换）与预览子域短期 Cookie；须独立随机 ≥ 32 字节 |
| 模型与路由 | `DEEPSEEK_API_KEY`、`AB_MODEL_ENDPOINTS_JSON`、`AB_MODEL_ROUTING_JSON` | 是 | DeepSeek 服务端凭据、端点能力/价格快照清单与 `ModelProfile` 用途路由配置（预留 `fallbackEndpointIds`）；`AB_MODEL_ENDPOINTS_JSON` 各端点须具备正整数 `contextWindowTokens`、`maxOutputTokens`（小于上下文窗口）与非负有限 USD 单价，缺失或非法在配置加载时报错；收取缓存写入费的端点必须显式配置 `cacheWritePerMillionUsd`（不收则显式配 `0`），返回非零写入 token 而缺费率时按未知用量进入待对账而非零结算 |
| Sandbox | `AB_SANDBOX_PROVIDER`（`opensandbox` / `local-docker`）、`AB_OPENSANDBOX_URL`、`AB_OPENSANDBOX_TOKEN`、`AB_SANDBOX_IMAGE` | 是 | 沙箱适配器选择、管理端点、鉴权令牌与固定基础镜像摘要 |
| 限流与预算 | `AB_RATE_LIMIT_SUBMIT_PER_MIN`、`AB_RATE_LIMIT_IP_PER_HOUR`、`AB_MAX_CONCURRENT_BUILDS`、`AB_DEFAULT_RUN_MAX_COST_USD`（`2.0`）、`AB_DEFAULT_RUN_MAX_DURATION_SECONDS`（`3600`）、`AB_MAX_REPAIR_ROUNDS`（`3`）、`AB_BACKGROUND_LLM_PROJECT_MAX_CALLS_24H`（`20`）、`AB_BACKGROUND_LLM_WORKSPACE_MAX_COST_24H_USD`（`0.5`）、`AB_BACKGROUND_LLM_MAX_OUTPUT_TOKENS`（`1200`） | 否 | 匿名提交、并发、新版 Run 预算及后台记忆提取/会话摘要 24h 双层配额控制 |
| 旧版预算兼容（仅排空过渡窗口） | `AB_PLAN_MAX_MODEL_TURNS`（`8`）、`AB_BUILD_MAX_MODEL_TURNS`（`30`）、`AB_REPAIR_MAX_MODEL_TURNS`（`8`）、`AB_RUN_MAX_MODEL_REQUESTS_BUILD`（`60`）、`AB_RUN_MAX_MODEL_REQUESTS_PLAN`（`15`） | 否 | 未排空的残留旧快照 Run 在排空窗口内从当前 env 读取这些上限（调整 env 会影响残留旧 Run）。上线门禁要求先排空全部非 `policy_version = 2` 在途 Run；新版 Run 只读自身快照预算与内部请求保护 |
| 保留与配额 | `AB_SESSION_TTL_DAYS`（`90`）、`AB_APPROVAL_TTL_HOURS`（`24`）、`AB_DISK_MIN_FREE_MB`（`2048`）、`AB_APP_UPLOAD_MAX_FILE_MB`（`10`）、`AB_APP_UPLOAD_MAX_ENV_MB`（`200`） | 否 | 会话滑动期、审批卡有效期、磁盘保护水位与应用上传配额 |

## 4. 密钥轮换与本地开发约定

- **D7 分享加密密钥轮换**：新增 `AB_SHARE_CREDENTIAL_KEY_V2` 并将 `AB_SHARE_CREDENTIAL_ACTIVE_VERSION` 切为 `v2`；读取时按 `project_shares.key_version` 选择对应密钥解密，旧密钥保留至所有旧链接撤销或后台重加密完成。
- **本地开发（macOS / Linux）**：支持 `AB_PREVIEW_BASE_DOMAIN=localhost` 与 `AB_SANDBOX_PROVIDER=local-docker`，通过 `docker compose -f infra/docker-compose.dev.yml up` 一键拉起 PostgreSQL 与 Redis，真实 Linux gVisor 与公网泛域名 TLS 列入服务器复验清单。
