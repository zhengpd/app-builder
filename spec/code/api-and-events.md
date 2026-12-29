# HTTP API 与 SSE 实时协议契约

本文定义 `/api/v1/*` HTTP 契约与 SSE 事件流协议，作为 `packages/contracts` 共享 Zod Schema 的权威来源。物理表见[物理模型总览](schema/README.md)，状态机见[实体状态机](state-machines.md)，预览网关见[泛域名预览网关](preview-gateway.md)。

## 1. 全局协议规范

- **认证与 CSRF**：除 `/health/live`、`/health/ready`、`/api/v1/session/bootstrap`、`/api/v1/workspace/recovery/*` 与 `/api/v1/public/shares/*` 外，所有端点校验平台 `ab_session` Cookie（`HttpOnly; SameSite=Lax; Secure; Path=/`）。所有写请求校验 `Origin` / `Sec-Fetch-Site` 与主站一致。健康检查探针返回契约见[配置与部署拓扑](configuration-and-deployment.md)。
- **幂等头**：标明「必带」的写接口强制要求 `Idempotency-Key`（≤ 128 字符）；同主体同操作重放返回原结果，同键不同内容摘要返回 `409 IDEMPOTENCY_CONFLICT`。
- **分页与限流**：列表统一采用不透明 Base64URL 游标（`?cursor=&limit=20`，上限 `100`），底层按 keyset 分页。受保护端点返回 `X-RateLimit-Limit` / `X-RateLimit-Remaining`，超限返回 `429 RATE_LIMIT_EXCEEDED` 与 `Retry-After`（免验证码，不阻断既有项目读取）。
- **统一信封**：成功返回 `{ data, meta?: { nextCursor, hasMore, eventCursor } }`；失败返回 `{ error: { code, message, details?, retryable, retryAfterMs?, traceId } }`。

### 稳定错误码目录

| HTTP | `error.code` | 场景 |
|---:|---|---|
| 400 | `VALIDATION_ERROR` | 参数、MIME 或文件大小校验失败 |
| 401 / 403 / 404 | `UNAUTHORIZED` / `FORBIDDEN` / `NOT_FOUND` | 鉴权失败、跨空间越权、资源不存在或已 `purging` |
| 409 | `IDEMPOTENCY_CONFLICT` / `PROJECT_WRITE_LOCKED` | 同幂等键不同载荷 / 项目存在活跃 Build 或 Restore 写入者 |
| 409 | `BASE_VERSION_STALE` / `PREVIEW_VERSION_STALE` | 重试、批准旧计划或 Remix 时版本已变 / 旧页面向新版预览写入 |
| 409 | `INTERACTION_EXPIRED` / `INTERACTION_ALREADY_RESOLVED` | 审批卡过期或已被并发解决 |
| 409 | `REMIX_ASSETS_UNAUTHORIZED` / `MIGRATION_INCOMPATIBLE` | 缺少必需素材再分发授权（`details.missingAssets`）/ 不兼容迁移或权限退化 |
| 410 | `SHARE_REVOKED_OR_EXPIRED` | 分享链接已撤销或过期 |
| 422 | `MODEL_CAPABILITY_MISSING_VISION` / `BUDGET_EXCEEDED` | 含图片输入但端点不支持视觉能力；或 Run 模型成本、有效执行时间、内部异常请求保护达到上限（预算 `AppError` 统一 `422`） |
| 429 | `RATE_LIMIT_EXCEEDED` | 提交或访问频率超限 |
| 507 | `INSUFFICIENT_DISK_SPACE` | 磁盘容量不足 |
| *(操作失败码)* | `BUDGET_EXCEEDED` / `LOOP_DETECTED` / `CONSECUTIVE_TOOL_ERRORS` / `REPAIR_STALLED` / `REPAIR_BUDGET_EXHAUSTED` / `PLATFORM_INSTRUMENTATION_FAILED` / `STREAM_INTERRUPTED` / `IMAGE_GENERATION_UNCONFIGURED` / `IMAGE_GENERATION_FAILED` / `VIDEO_GENERATION_UNCONFIGURED` / `VIDEO_GENERATION_FAILED` / `VIDEO_GENERATION_QUOTA_EXCEEDED` / `VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED` | 落库于 `project_operations.error_code`、`agent_executions.error_code`、`agent_tasks.error_code` 与 `media_generation_jobs.error_code`，须纳入前端双语 `errors.json` 映射；`BUDGET_EXCEEDED` 的具体原因经消息 `metadata.budgetDiagnostic.reason` 区分（`RUN_COST_LIMIT` / `RUN_DURATION_LIMIT` / `RUN_REQUEST_SAFETY_LIMIT` / `MODEL_CONTEXT_LIMIT` / `TASK_ATTEMPT_LIMIT`） |

## 2. `/api/v1` 端点契约（63 个业务端点 + 2 个健康探针）

### 会话与空间两步恢复（7 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `GET /api/v1/session` | - | 返回 `user`（含 `locale`）、`workspace` 与恢复码存在状态 |
| `POST /api/v1/session/bootstrap` | 可选 | 幂等建立匿名 `user`、个人空间与会话 Cookie |
| `PATCH /api/v1/session/preferences` | - | 持久化 `users.locale`（`zh-CN` / `en-US`） |
| `POST /api/v1/workspace/recovery-code` | 必带 | 签发或轮换个人空间一次性恢复码，明文仅返回一次 |
| `POST /api/v1/workspace/recovery/initiate` | 必带 | Step 1：验证旧码 → 返回 `attemptId`、`pendingNewCode`（仅一次）、`expiresAt` 与受限 `deviceToken` Cookie |
| `POST /api/v1/workspace/recovery/confirm` | 必带 | Step 2：凭 `deviceToken` + `Idempotency-Key` 原子切换凭据并撤销旧会话；断网重试解密返回同一结果，过期或已撤销会话拒绝 |
| `POST /api/v1/workspace/recovery/abort` | - | 放弃 Step 1 尝试，旧码与旧会话不受影响 |

### 资产与项目（11 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `POST /api/v1/assets` | 可选 | Multipart 上传参考图/素材/问题图，首提交前 `projectId` 可空 |
| `GET /api/v1/assets/:assetId/content` | - | 所有者鉴权读取，支持 HTTP `Range`（`206 Partial Content`、`Accept-Ranges: bytes`）流式输出以兼容 `<video>` 拖动播放，附 `X-Content-Type-Options: nosniff` |
| `POST /api/v1/projects/submit` | 必带 | 首次发送：`{ prompt, mode, assets[], locale? }` 原子创建项目、仓库、会话、首条消息、绑定资产、Operation/Run、初始 Task、事件与 Outbox |
| `GET /api/v1/projects` | - | `?view=home/archived/trashed&q=&cursor=&limit=` 支持按标题关键词筛选，返回摘要、缩略图、当前版本、活跃操作与分享标记 |
| `GET /api/v1/projects/:projectId` | - | 返回工作台初始快照（含 `appAdmin: { authEnabled, hasAdmin }` 与 `eventCursor`） |
| `PATCH /api/v1/projects/:projectId` | - | 重命名或切换 `archived`（不影响执行与分享） |
| `DELETE /api/v1/projects/:projectId` | - | 移入 7 天回收站，原子停止活跃操作、撤销待答项与分享 |
| `POST /api/v1/projects/:projectId/restore-trash` | - | 到期前恢复为 `active`，不重启旧任务或恢复旧分享 |
| `GET /api/v1/projects/:projectId/requirements` | - | 查询项目需求与验收条件及修订历史；支持 `?scope=lineage` 仅返回当前版本谱系生效项 |
| `GET /api/v1/projects/:projectId/memories` | - | 按项目当前版本谱系返回生效项目记忆列表（区分 `user_explicit` 与系统提取来源） |
| `PATCH /api/v1/projects/:projectId/memories/:memoryId` | - | 所有者一键停用不再适用的项目记忆（置为 `superseded` 并标记 `disabledByUser = true`，重复停用幂等；仅影响后续操作或新 Epoch） |

### 会话、消息与计划（6 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `GET /api/v1/projects/:projectId/conversations` | - | 游标分页列出会话 |
| `POST /api/v1/projects/:projectId/conversations` | - | 新建会话，共享项目版本与有效约束 |
| `PATCH /api/v1/projects/:projectId/conversations/:conversationId` | - | 重命名会话标题或切换归档状态（`active` / `archived`） |
| `GET /api/v1/projects/:projectId/conversations/:conversationId/messages` | - | 按 `sequence` 游标分页读取用户可见消息与附件，显式回传 `clientMessageId?` 供前端断网重发精准去重 |
| `POST /api/v1/projects/:projectId/conversations/:conversationId/messages` | 必带 | `{ content, mode, clientMessageId, assets[], baseVersionId?, expectedCurrentVersionId?, approvedPlanArtifactId?, approvedDesignArtifactId?, parentDesignArtifactId?, visualEditRef? }`（`approvedDesignArtifactId` 与 `parentDesignArtifactId` 互斥，前者限 Build 且须匹配当前版本）；旧版、旧计划或旧设计稿指针漂移返回 `409 BASE_VERSION_STALE`；支持产出 `design_card` 助手消息 |
| `GET /api/v1/projects/:projectId/plans` | - | 查询 `plan` Artifact 修订列表 |
| `POST /api/v1/projects/:projectId/conversations/:conversationId/video-jobs` | 必带 | 发起异步视频生成任务（发起层校验 `mp4`、`720p`/`1080p`、`4–10s`、默认无声、并发/项目配额与首帧隐私闸门），同事务创建生成中 `video_card` 与 Outbox，返回 `202` 且不占 Build 写锁 |
| `GET /api/v1/projects/:projectId/video-jobs/:jobId` | - | 查询单个异步视频任务最新状态与结果资产引用（断线重连兜底） |
| `POST /api/v1/projects/:projectId/video-jobs/:jobId/cancel` | - | 取消进行中的视频任务并尽力通知上游 `DELETE` 终止，立即解除前端等待感 |

### 操作控制、产物与步骤明细、转向指令与 HITL（11 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `GET /api/v1/projects/:projectId/operations` | - | 列出 `plan` / `build` / `restore` 操作历史与用量汇总 |
| `GET /api/v1/projects/:projectId/operations/:operationId` | - | 返回操作状态、Task/Step 概要、候选摘要、用量与 `eventCursor`；`interactions` 与 `pendingInteractionIds` 只包含有 `interaction.requested` 发布事实的交互（含已发布的 `expired`/`superseded` 历史），不含工具/进程遗留但未发布的 `pending` 行。可选布尔 `latestCandidateTreeAvailable=false` 时工作台隐藏「候选代码树」入口 |
| `GET /api/v1/projects/:projectId/operations/:operationId/steps` | - | 按需拉取操作下各步骤及脱敏 `toolCalls[]`（含人类可读动作摘要、状态含 `unknown`、耗时）与 `detailPurged: boolean`（终态超 30 天清理标识） |
| `POST /api/v1/projects/:projectId/operations/:operationId/interrupt` | - | 仅运行中 `build` 可调用：即时中止活跃模型流与可中断命令，核对副作用并落盘检查点进入 `pausing → paused`，保留写入权 |
| `POST /api/v1/projects/:projectId/operations/:operationId/resume` | - | `paused → preparing`，重查写入权、未决 `unknown` 工具对账与版本 |
| `POST /api/v1/projects/:projectId/operations/:operationId/stop` | - | 非终态 → `cancelling`，彻底终止并释放写入权，重复停止返回实际状态 |
| `POST /api/v1/projects/:projectId/operations/:operationId/retry` | 必带 | 仅 `failed`/`cancelled` 操作可调用；核对 `expectedCurrentVersionId` 与所选 `baseVersionId`，创建关联新操作 |
| `POST /api/v1/projects/:projectId/operations/:operationId/instructions` | 必带 | `{ content, clientSubmitId, deliveryMode: "steer"/"append_at_safe_point", resumeIfPaused?, assets?, visualEditRef? }`；默认 `steer` 即时转向，支持在 `paused` 态携带 `resumeIfPaused: true` 一并恢复 |
| `POST /api/v1/projects/:projectId/operations/:operationId/interactions/:interactionId/respond` | 必带 | 条件解决 `pending` 交互并核对当前绑定（含 `plan_approval` 的 `inputRevision`），提交结构化决定；`clarification` 仅接受 `answer` |
| `POST /api/v1/projects/:projectId/operations/:operationId/interactions/:interactionId/revalidate` | 必带 | 仅对当前 `waiting_for_user` 操作中的已发布 `expired`/`superseded` 卡重验；绑定仍适用时按当前修订重建快照并签发新 `pending` 卡，否则 409 且不遗留新卡 |
| `GET /api/v1/projects/:projectId/artifacts/:artifactId` | - | 所有者只读获取计划、架构、设计、兼容性报告、影响评估等结构化 Artifact 内容 |

### 版本、候选源码、恢复、质量与导出（11 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `GET /api/v1/projects/:projectId/versions` | - | 游标分页列出正式版本 V1..Vn |
| `GET /api/v1/projects/:projectId/versions/:versionId/tree` | - | 直读 Git 裸仓库 Tree，无需沙箱 |
| `GET /api/v1/projects/:projectId/versions/:versionId/file` | - | `?path=` 按需读源码，二进制或超大文件返回替代说明 |
| `GET /api/v1/projects/:projectId/candidates/:candidateId/tree` | - | 所有者只读浏览未交付候选提交的 Git 文件树（区分临时改动与已交付版本） |
| `GET /api/v1/projects/:projectId/candidates/:candidateId/file` | - | `?path=` 所有者只读查看未交付候选单文件内容 |
| `GET /api/v1/projects/:projectId/versions/diff` | - | `?fromVersionId=&toVersionId=` 或 `toCandidateId=` 返回功能差异与文件 Diff |
| `POST /api/v1/projects/:projectId/restores` | 必带 | `{ sourceVersionId, expectedCurrentVersionId }` 创建独立 `restore` 操作，不生成聊天消息 |
| `GET /api/v1/projects/:projectId/candidates/:candidateId/quality` | - | 返回候选验证状态、逐项结果、证据、影响评估与素材清单 |
| `GET /api/v1/projects/:projectId/versions/:versionId/quality` | - | 返回正式交付版本质量与回归报告 |
| `POST /api/v1/projects/:projectId/versions/:versionId/export` | - | 流式下载纯净独立源码包（排除真实 SQLite、`/data/uploads`、密钥与预览定位注入） |
| `POST /api/v1/projects/:projectId/remix` | 必带 | 所有者复制自己项目指定版本为独立新项目 V1（不继承对外再分发授权） |

### 预览、应用管理员与截图确认（6 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `POST /api/v1/projects/:projectId/previews/session` | - | `{ kind, versionId?, candidateId? }` 返回 `previewId`、独立泛域名 `originUrl`、一次性 `exchangeUrl`、`status`、`runtimeGeneration` |
| `GET /api/v1/projects/:projectId/previews/:previewId` | - | 查询预览唤醒与健康状态 |
| `GET /api/v1/projects/:projectId/app-admin` | - | 查询当前正式预览的应用认证状态（`authEnabled`、`hasAdmin`、`lastResetAt?`），驱动顶栏初始化与重置入口 |
| `POST /api/v1/projects/:projectId/app-admin/bootstrap` | 必带 | 所有者一次性初始化 `owner_preview` 首位管理员（并发至多成功一次） |
| `POST /api/v1/projects/:projectId/app-admin/reset` | 必带 | 所有者二次确认重置已有管理员密码、撤销其旧会话并写审计 |
| `POST /api/v1/projects/:projectId/operations/:operationId/screenshot-confirm` | 必带 | 仅用户明确确认选区后上传预览截图，原子写 `assets` 与已答 `screenshot_confirmation` |

### 分享、素材再分发与访客演示（11 个）

| Method & Path | 幂等 | 核心契约 |
|---|---|---|
| `GET /api/v1/projects/:projectId/share` | - | 所有者查看有效链接并由服务端解密受保护凭据供跨设备复制，写审计 |
| `POST /api/v1/projects/:projectId/share` | 必带 | `{ expiresIn: "1d"/"7d"/"30d"/"never" }` 原子撤销旧链接与旧 Remix 授权 |
| `DELETE /api/v1/projects/:projectId/share` | - | 立即撤销有效分享与 Remix 授权并广播预览网关缓存失效 |
| `GET /api/v1/projects/:projectId/versions/:versionId/remix-assets` | - | 列出版本引用的素材、再分发授权状态与缺失必需项 |
| `PUT /api/v1/projects/:projectId/assets/:assetId/redistribution-grant` | - | `{ granted }` 逐项授权或撤销素材再分发权（撤销同时作废相关 Remix 授权） |
| `POST /api/v1/projects/:projectId/share/remix-grant` | 必带 | `{ versionId }` 逐版本开启访客 Remix；缺必需素材返回 `409 REMIX_ASSETS_UNAUTHORIZED` |
| `DELETE /api/v1/projects/:projectId/share/remix-grant` | - | 关闭当前版本访客 Remix（不影响已有副本） |
| `GET /api/v1/public/shares/:shareToken` | - | 公开接口：返回脱敏标题、当前版本号、`remixAllowed` 与访客演示入口 |
| `POST /api/v1/public/shares/:shareToken/demo-session` | - | 建立或恢复独立访客演示环境（`reenter: true` 可解除 `auto_login_suppressed`），刷新 `last_accessed_at` |
| `POST /api/v1/public/shares/:shareToken/demo-session/logout` | - | 置 `auto_login_suppressed = true` 并登出演示会话，避免刷新强登 |
| `POST /api/v1/public/shares/:shareToken/remix` | 必带 | 访客在自身匿名空间复制；核对 `expectedVersionId`、有效链接与授权，版本变动返回 `409 BASE_VERSION_STALE` |

## 3. SSE 实时事件流协议

- **端点**：`GET /api/v1/projects/:projectId/events` 与 `GET /api/v1/projects/:projectId/operations/:operationId/events`。
- **游标与补读**：`id: <operation_public_id>:<sequence>`；重连通过 `Last-Event-ID`（或 `?after=`）从 PostgreSQL `operation_events(visibility = 'user')` 按序补发；Redis Pub/Sub 仅作唤醒。若游标超出保留窗口或已清理，下发 `stream.snapshot_required` 提示前端改拉 HTTP 快照。
- **连接守护**：每 15s 下发 `stream.heartbeat`；收到项目删除或会话撤销广播立即断流。前端按 `(operationId, sequence)` 去重并丢弃非当前项目的迟到事件。SSE 清理必须以响应底层连接关闭（`reply.raw` `close`）或请求中止（`request.raw` `aborted`）为触发信号，不得把 `IncomingMessage` 的 `close`（请求体读取完成即触发）当作客户端断连；清理幂等并直接断开 Redis 订阅连接（避免订阅态 `quit` 竞态导致重连刷屏与订阅泄漏）。实时订阅使用独立 Redis 连接并设置 `enableReadyCheck: false`，防止冷连接在 `SUBSCRIBE` 之后执行 `INFO` 就绪检查而被 Redis 拒绝并触发重连丢订阅。`message.completed` 事件可携带可选 `metadata`（如 `errorCode` 与 `budgetDiagnostic`），前端实时合并时优先与已加载消息元数据合并，使预算/失败错误首帧即显示本地化原因而不短暂闪现英文内部原文。

| 事件类型 | 核心 Payload | 持久化 |
|---|---|---|
| `operation.status_changed` / `operation.phase_changed` | `operationId`、`kind`、`status`、`phase`、`errorCode?`、`finishedAt?` | 是 |
| `task.updated` / `step.started` / `step.completed` / `execution.interrupted` | `operationId`、`taskId`、`role`、`stepId?`、`reason?`（`user_interrupt`/`user_steer`/`lease_expired`）、`title?`、`summary?`、`status`、`artifactId?`、`durationMs?`（细粒度工具调用不刷 SSE，展开时走 `/steps` 按需读取） | 是 |
| `message.created` / `message.completed` | `conversationId`、`messageId`、`clientMessageId?`、`role`、`type`、`sequence`、`content`、`status` | 是 |
| `message.delta` | `conversationId`、`messageId`、`deltaText`（瞬时聚合，最终以 `message.completed` 为准） | 否 |
| `instruction.appended` / `instruction.resolved` | `operationId`、`instructionId`、`status`、`scopeDecision?`、`inputRevision?` | 是 |
| `interaction.requested` / `resolved` / `expired` / `superseded` | `operationId`、`interactionId`、`kind`、`blockingScope`、`status`；`interaction.requested` 必含 `promptPayload`（可含 `expiresAt`） | 是 |
| `artifact.created` / `build.status_changed` / `verification.status_changed` | `operationId`、`artifactId?`、`candidateId?`、`buildId?`、`verificationRunId?`、`status`、`verdict?`、`summary?` | 是 |
| `version.committed` / `preview.status_changed` / `share.updated` | `versionId?`、`versionNumber?`、`previewId?`、`runtimeGeneration?`、`active?`（严禁含分享令牌原文） | 是 |
| `media_job.updated` | `jobId`、`conversationId`、`messageId`、`status`、`revision`、`assetId?`、`posterAssetId?`、`sizeBytes?`、`softSizeWarning?`、`errorCode?`、`updatedAt` | 经 Outbox 广播 |
| `stream.heartbeat` / `stream.snapshot_required` | `serverTime` / `reason` | 否 |
