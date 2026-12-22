# App Builder 运行与运维手册

## 1. 本地开发启动

1. 复制环境变量模板并按需调整：
   ```bash
   cp .env.example .env
   ```
2. 构建生成应用沙箱基础镜像（预装 `fullstack-ts-v1` 离线依赖）并启动本地 PostgreSQL 16、Redis 7 与 OpenSandbox：
   ```bash
   docker build -t app-builder/sandbox-base:v1 -f infra/Dockerfile.sandbox-base .
   docker compose -f infra/docker-compose.dev.yml up -d --wait
   ```
3. 执行数据库迁移（58 张表 + 后置延迟外键）：
   ```bash
   pnpm --filter @app-builder/backend db:migrate
   ```
4. 分别启动后端与前端开发进程：
   ```bash
   pnpm dev:api
   pnpm dev:preview-proxy
   pnpm dev:worker
   pnpm dev:web
   ```

## 2. 分层测试与静态门禁

| 命令 | 说明 |
|---|---|
| `pnpm check` | Vite+ 统一静态检查（Oxfmt 4 空格 + Oxlint 500 行/文件、50 行/函数、领域边界） |
| `pnpm typecheck` | 全 Monorepo 严格 TypeScript 检查（含双语键 100% 对等） |
| `pnpm test` | 默认仅执行单元测试层（`*.test.{ts,tsx}`，毫秒级反馈） |
| `pnpm test -- --infra` | 显式执行真实 PostgreSQL + Redis + 本地存储测试层（`*.infra.test.ts`） |
| `pnpm test -- --browser` | 显式执行 Vite+ Browser Mode（headless Chromium）组件与页面测试（`*.browser.test.{ts,tsx}`） |
| `pnpm test -- --all` | 一次性执行全部分层测试（`unit` + `infra` + `browser`） |
| `pnpm test:e2e` | 原生 Playwright 全栈端到端测试（`e2e/*.spec.ts`） |
| `pnpm build` | 全量构建 `contracts`、`backend` 与 `app-web` |

## 3. 单机 Linux 生产部署

1. 在宿主机准备持久数据根目录（默认 `/var/lib/app-builder`，严禁使用 `/tmp`）。
2. 生成 4 个彼此独立、长度 ≥ 32 字节的随机密钥写入 `.env`：
   - `AB_SESSION_SECRET`
   - `AB_RECOVERY_KDF_SECRET`
   - `AB_SHARE_CREDENTIAL_KEY_V1`
   - `AB_PREVIEW_COOKIE_SECRET`
3. 构建沙箱基础镜像，使用 [infra/docker-compose.prod.yml](../infra/docker-compose.prod.yml) 与 [infra/Caddyfile](../infra/Caddyfile) 启动全栈服务（内置 `migrate` 初始化服务与 `opensandbox` 编排）：
   ```bash
   docker build -t app-builder/sandbox-base:v1 -f infra/Dockerfile.sandbox-base .
   docker compose -f infra/docker-compose.prod.yml up -d --build
   ```
4. 分享凭据密钥轮换（D7）：新增 `AB_SHARE_CREDENTIAL_KEY_V2` 并切换 `AB_SHARE_CREDENTIAL_ACTIVE_VERSION=v2`，保留旧密钥直至历史链接撤销或重加密完成。
