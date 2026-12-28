# 受控全栈模板、SQLite 交接与 Sandbox 实施契约

本文细化[应用运行](application-runtime.md)与[沙箱交付](delivery.md)的工程落点，对应物理表见[交付与运行模型](schema/delivery-and-runtime.md)，状态机见[实体状态机](state-machines.md)。

## 1. 受控全栈模板（`fullstack-ts-v1`）

### 目录边界

| 路径 | 修改权限 | 职责 |
|---|---|---|
| `tsconfig.json`、`vite.config.ts`、`drizzle.config.ts` | 平台锁定 | 编译、构建与条件加载预览插件 |
| `src/server/runtime/`、`src/server/auth/core.ts`、`src/web/pages/_admin-users.tsx`、`src/server/uploads/guard.ts`、`src/database/client.ts`、`src/database/schema/_auth.ts`、`scripts/init-admin.ts`、`scripts/reset-admin.ts` | 平台锁定 | Fastify 单进程启动、健康检查、scrypt 认证与本地重置 CLI、启用认证时受保护的 `/admin/users` 预建账号管理页、受控上传护栏、SQLite 连接（WAL、`foreign_keys=ON`） |
| `package.json`、`pnpm-lock.yaml` | 受控修改 | 仅通过 `pkg_add_dependency` 从白名单增删固定版本包 |
| `src/database/migrations/` | 仅追加 | Drizzle SQL 迁移，禁止改写已发布历史迁移 |
| `src/web/**`、`src/server/routes/**`、`src/server/services/**`、`src/database/schema/*.ts`、`src/shared/**`、`tests/**` | Agent 自由实现 | 页面、组件、业务表、业务 API、自定义权限逻辑与业务测试 |

### 启动与受控内部协议

生产构建由单一 Node.js（Fastify）进程同时托管前端构建静态资源与 `/api/*`。强制环境变量：`PORT`（默认 `3000`）、`HOST=0.0.0.0`、`APP_DATA_DIR=/data`、`APP_MODE`（`preview_owner` / `preview_candidate` / `preview_historical` / `preview_share_demo` / `verification` / `standalone`）、`APP_SESSION_SECRET`（认证启用时每环境独立随机）、`AB_BOOTSTRAP_SECRET`（仅 `preview_owner` 用于验证平台单次签名）。

- `GET /__ab/health`：返回 `status`、`schema_version`、`auth_enabled`、`has_admin`、`mode`、`uptime_ms`；健康检查通过后网关才开放流量。
- `POST /__ab/internal/bootstrap-admin`：仅 `preview_owner` 校验一次性 HMAC 令牌生效，事务核对 `COUNT(admin) = 0`，并发最多成功一次。
- `POST /__ab/internal/reset-admin`：仅 `preview_owner` 校验二次确认令牌生效，同事务更新管理员 `scrypt` 哈希并清空目标账号全部 `app_sessions`。
- `POST /__ab/internal/demo-enter`：仅 `preview_share_demo` 生效，受 `demo_sessions.auto_login_suppressed` 控制；纯管理后台启用虚构只读视图并由服务端拒绝所有管理写请求。
- **内置管理员账号管理页（`/admin/users`）**：当应用启用认证时，模板默认提供受管理员角色保护的 `/admin/users` 基础页面与接口，支持预建普通账号、设置初始密码、停用/启用账号及分配角色（默认不暴露其他用户的私人业务表），Agent 可按需扩展样式与角色字段，禁止删除该入口，确保无自助注册前提下始终可完成多账号验证。

### 受控应用上传与依赖白名单

- **`/data/uploads`**：写入 `${APP_DATA_DIR}/uploads/<uuid>.<ext>`，按魔数校验 MIME 白名单（`image/png`、`image/jpeg`、`image/webp`、`image/gif`、`application/pdf`、`text/plain`、`text/csv`、`application/json`，显式禁止 `svg`/`html`/脚本/可执行文件），默认单文件上限 10 MB、单环境总量 200 MB，响应头强制 `X-Content-Type-Options: nosniff`。Git、导出与 Remix 排除 `/data`；版本交接不重复拷贝 `uploads/`。
- **`public/media/`（已嵌入生成视频二进制物化）**：视频资产绝不以 UTF-8 写入或提交进 Bare Git（`public/media/*.mp4` / `*.webm` 排除出 Git）；平台按版本关联表 `project_version_assets(is_required_for_runtime = true)` 在构建验证沙箱、预览沙箱启动以及源码 ZIP 导出时，从平台 `ObjectStore` 二进制物化到 `/workspace/<app_path>`（如 `public/media/<filename>.mp4`），确保预览流畅播放且导出包可脱离平台独立运行。
- **固定版本 npm 白名单**：基础镜像离线 pnpm store 预装基础包（`react`、`react-dom`、`react-router-dom`、`fastify`、`@fastify/static`、`@fastify/cookie`、`@fastify/multipart`、`drizzle-orm`、`better-sqlite3`、`zod`、`lucide-react`、`tailwindcss`、`clsx`、`tailwind-merge`）及固定版本扩展包（`recharts`、`date-fns`、`@tanstack/react-table`、`@dnd-kit/core`、`@dnd-kit/sortable`、`react-hook-form`、`@hookform/resolvers`、`zustand`、`marked`、`dompurify`）。安装强制 `--ignore-scripts` 并校验锁文件摘要。

## 2. SQLite 一致性副本与版本交接协议

### 交付前兼容性验证

1. 静态检查新增 SQL 迁移：包含 `DROP TABLE`、`DROP COLUMN`、无默认值 `NOT NULL` 新增列或破坏性约束收窄直接判 `incompatible` 并阻断自动交付。
2. 双向动态验证：在临时库灌入旧版夹具数据 → 执行候选迁移 → 分别用旧版与新版代码验证读写及权限断言，任一失败即阻断并报告修复方向。

### 正式环境 6 步交接顺序

1. **容量前置核查**：宿主机可用磁盘须满足 `available_bytes >= current_sqlite_bytes * 2.5 + 100 MB`，不足直接中止并保留旧版。
2. **停写排空**：短事务置 `application_environments.status = 'switching'`，网关拒收新写入并等待已接纳请求排空（上限 15s），停止旧运行 Sandbox 并确认底层退出后置 `terminated`。
3. **一致性副本**：插入新 `application_data_generations(status = 'creating')`，使用 SQLite Online Backup API（`better-sqlite3 .backup()`）生成包含全部已提交事务的完整副本，并校验 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`。
4. **隔离迁移**：启动专用 `migration` Sandbox 独占挂载目标副本（受 `uq_sandboxes_exclusive_data_writer` 保护），运行 Drizzle 迁移并核对 SQLite 内部迁移记录，确认迁移沙箱 `terminated` 后将目标副本置 `ready`、迁移置 `succeeded`。
5. **PostgreSQL 原子提交**：按[行锁顺序](schema/README.md)短事务复核全部交付条件，写入 `project_versions`、推进 `projects.current_version_id` 与环境版本/数据代次/`runtime_generation + 1`，旧代次置 `retired`，操作置 `succeeded`。
6. **激活与单向写闩锁**：启动匹配新版本与新代次的预览 Sandbox，校验 `/__ab/health` 通过后切换路由开放流量，置 `has_accepted_writes = true` 并将环境置 `ready`；复核无引用后异步清理旧 `retired` 副本。

Step 5 之前失败直接废弃新副本并恢复旧版；Step 5 结果不明或 Worker 崩溃进入 `recovering` 对账；`has_accepted_writes = true` 后禁止回切旧副本。

## 3. Sandbox 适配接口与隔离基线

`packages/sandbox` 暴露统一 `SandboxProvider` 接口（`create`、`exec`、`copyIn`、`copyOut`、`stop`、`destroy`、`listLiveInstances`）：

| 维度 | 生产 Linux（`OpenSandboxProvider`） | 本地开发与测试（`LocalDockerSandboxProvider` / `MockSandboxProvider`） |
|---|---|---|
| 隔离与权限 | 非特权 UID、`no-new-privileges`、`--cap-drop=ALL`、目标 Linux 验证 gVisor 组合 | 本地 Docker 沿用非特权与能力剥离参数；缺 gVisor 时列入服务器待验清单；Mock 仅用于单测 |
| 默认资源配额 | 构建/开发：2 vCPU、2 GB RAM、256 PIDs、2 GB 临时盘；预览：0.5 vCPU、1024 MB RAM、128 PIDs（预览冷启动带 `AB_PREVIEW_INSTRUMENT=1` 的 `vite build && tsc` 与该运行实例共享 1024 MB 上限） | 可配置覆盖 |
| 网络与挂载 | 预览/验证容器默认阻断公网出站与平台内网，仅允许预览代理单向入站固定端口；仅挂载本次获准的一个 `/data` 代次目录 | 同等禁止传入正式 Git 裸仓库、Docker Socket、模型 Key 或 PostgreSQL 连接串 |
| 孤儿对账 | 每 5 分钟比对 `listLiveInstances()` 与 `sandboxes` 表，销毁已终态或无主实例 | 同等对账逻辑 |
