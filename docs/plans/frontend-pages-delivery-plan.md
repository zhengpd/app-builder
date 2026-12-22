# 前端全部页面交付计划（`plan-ui-2`）

- 日期：2026-12-22
- 基线：`feat/mvp-delivery` @ `41787f8`（工作树干净）
- 范围：`apps/app-web` 全部用户页面、其依赖的后端只读/辅助端点与共享契约、分层测试、文档
- 依据：[UI/UX 与双语体系](../../spec/code/ui-and-i18n.md)、[会话上下文与状态反馈](../../spec/code/conversation-and-feedback.md)、[API 与事件契约](../../spec/code/api-and-events.md)、[工作台与用户决策](../../spec/product/workspace.md)、[分享与 Remix](../../spec/product/sharing.md)、[产品验收场景](../../spec/product/acceptance.md)

## 0. 本版相对上一版计划的修正（均以当前代码核对）

1. **后端不是「少量只读路由未挂」**：规约 61 个业务端点中已实现 29 个，**缺 32 个**（逐项见 §2.1），其中预览会话、应用管理员、质量报告、版本查询需要新增查询服务，不只是接线。
2. **前端已有代码存在路径错误**：`recovery-page.tsx` 调用的是 `/api/v1/recovery/{initiate,confirm,abort}`，后端实际路由为 `/api/v1/workspace/recovery/*`，本地一联调即 404。
3. **工作台现状与规约差异不只是补功能**：当前右栏 4 标签是 `preview / code / versions / share`，规约要求 `Preview / Code / Changes / Quality`（分享改为顶栏弹窗），Mock 数据集中在 `workspace-types.ts` 的 `DEMO_*` 与 `projectId === "proj_demo"` 分支。
4. **补齐接口契约缺口**：`packages/contracts` 尚无会话、版本树/文件/Diff、需求、Artifact、Artifact 列表、预览详情、Remix 素材清单等响应 Schema，需要在 U0-A1 先冻结。
5. **并行轨道的写目录碰撞**：U2/U3 都使用 `workspace.json` 与工作台公共类型，需要先由 U0 建立共享类型与 i18n 键骨架，或规定键前缀与合并负责人。

## 1. 目标与完成定义

将 `apps/app-web` 从当前「3,282 行页面壳 + 局部演示数据」升级为**4 个路由页面全部按规约可用、全部服务端状态走真实 HTTP API 与 SSE**。

完成定义（全部满足才可宣称完成）：

1. `/`、`/projects/:projectId`、`/s/:shareToken`、`/recover` 的页面结构、弹窗、横幅与状态矩阵逐条对齐 [ui-and-i18n.md](../../spec/code/ui-and-i18n.md) 与 [conversation-and-feedback.md](../../spec/code/conversation-and-feedback.md)。
2. 生产代码无 `DEMO_*`、`proj_demo` 回退、`srcDoc` 伪演示、空提交 `handleSubmit` 等占位实现。
3. 8 个 i18n 命名空间 `zh-CN` / `en-US` 键 100% 对等，23 个错误码全部有双语文案与交互反馈。
4. 响应式（Desktop `>=1024`、Tablet `768–1023`、Mobile `<768`）与无障碍（键盘可达、焦点陷阱与回焦、`Escape`、`Enter`/`Shift+Enter`、`2px` 焦点环）通过验收。
5. 全量门禁通过：`pnpm check`（0 error / 0 warning；文件 ≤500 行、函数 ≤50 行）、`pnpm typecheck`、`pnpm test`、`pnpm test -- --infra`、`pnpm test -- --browser`、`pnpm test:e2e`、`pnpm build`。
6. README、`docs/operations-runbook.md`、`docs/live-verification-handoff.md` 同步更新；不把本地替身验证写成 LIVE 实测。

## 2. 基线核查

### 2.1 后端缺口：61 个业务端点已实现 29，缺 32

已实现：会话与恢复 7、资产与项目 8、操作控制/指令/应答 6、版本恢复 1、分享 7。

| 分组 | 缺失端点（共 32） | 实现方式 / 可复用服务 |
|---|---|---|
| 项目（1） | `GET /projects/:projectId/requirements` | 读 `project_requirements` 与 `acceptance_criteria` 修订历史 |
| 会话与消息（6） | `GET/POST .../conversations`、`PATCH .../conversations/:conversationId`、`GET/POST .../conversations/:conversationId/messages`、`GET .../plans` | 新增 `domains/conversations/conversation-service.ts`；首条消息以外的追问走消息创建，复用首提交中的 Run/Operation/Outbox 原子写法 |
| 操作（5） | `GET .../operations/:operationId`、`GET .../operations/:operationId/steps`、`POST .../operations/:operationId/retry`、`POST .../interactions/:interactionId/revalidate`、`GET .../artifacts/:artifactId` | 扩展 `operation-service.ts` / `operation-control-service.ts`；`retry` 走幂等；`steps` 读取脱敏 `toolCalls` 与 `detailPurged` |
| 版本与源码（10） | `GET .../versions`、`.../versions/:versionId/tree`、`.../versions/:versionId/file`、`.../candidates/:candidateId/tree`、`.../candidates/:candidateId/file`、`GET .../versions/diff`、`GET .../candidates/:candidateId/quality`、`GET .../versions/:versionId/quality`、`POST .../versions/:versionId/export`、`POST .../projects/:projectId/remix` | 树/文件/导出复用 `infrastructure/git/bare-repo-manager.ts`（`listTree` / `readFileContent` / `exportCleanProject`）；质量读 `verification_runs` 与证据；Diff 基于 Git 提交差异 + 候选摘要；所有者 Remix 另写服务函数 |
| 预览与管理员（6） | `POST .../previews/session`、`GET .../previews/:previewId`、`GET .../app-admin`、`POST .../app-admin/bootstrap`、`POST .../app-admin/reset`、`POST .../operations/:operationId/screenshot-confirm` | 新增 `domains/previews/preview-session-service.ts`（含 `createHistoricalPreviewEnvironment` 复用）、`domains/app-admin/app-admin-service.ts`（二次确认、撤销旧会话、审计）；截图确认复用 `asset-service` |
| 分享（4） | `GET /public/shares/:shareToken`、`POST .../demo-session/logout`、`GET .../versions/:versionId/remix-assets`、`DELETE .../share/remix-grant` | 复用 `sharing-service.ts`（含 `enterOrLogoutDemoSession` 的 `logout` 分支）与 `remix-service.ts` |

约束：所有写接口沿用 `assertCsrfOrigin`、`requireSession`、`requireIdempotencyKey`、`runWithIdempotency` 与统一信封；新增 `--infra` 接口测试覆盖归属隔离、错误码与并发竞态。

### 2.2 契约包（`packages/contracts`）缺口

在 U0-A1 补齐并由后端与前端共同引用：

- `conversationDtoSchema`、`conversationListSchema`、`planArtifactsResponseSchema`；
- `projectRequirementsResponseSchema`、`operationDetailResponseSchema`、`revalidateInteractionResponseSchema`、`artifactResponseSchema`；
- `versionSummarySchema`、`gitTreeResponseSchema`、`sourceFileResponseSchema`、`versionDiffResponseSchema`、`remixAssetsResponseSchema`、`previewDetailSchema`、`adminActionResultSchema`；
- 已有但未挂路由的：`messageDtoSchema`、`operationStepsResponseSchema`、`previewSessionResponseSchema`、`appAdminStateSchema`、`qualityReportSummarySchema`、`publicShareInfoSchema`、`shareDetailResponseSchema`。

### 2.3 前端现状（`apps/app-web/src`，22 个源码文件 / 3,282 行）

| 文件 | 现状 |
|---|---|
| `features/home/home-page.tsx`（122 行） | 仅标题、空提交 `textarea`、4 条示例；`handleSubmit` 不调用 API；无会话 bootstrap、无项目网格、无附件、无 `Build / Plan` |
| `features/recovery/recovery-page.tsx`（375 行） | 有 Step 1/2 壳并调用 API，但**路径错误**（缺 `workspace/`）；缺断网同设备凭据 + 幂等重试、断网重试领取、locale 继承、真正接入 `abort` |
| `features/sharing/public-share-page.tsx`（193 行） | 用 `buildDemoSrcDoc()` 生成假 iframe；不调用 `GET /public/shares/:shareToken`；无 `410` 落地页、无 `409` 重确认、无登出接口、无真实 Remix 反馈 |
| `features/workspace/*`（约 1,700 行） | 数据来自 `workspace-types.ts` 的 `DEMO_*` 与 `proj_demo`；仅订阅 SSE 的 4 个事件；标签为 `preview/code/versions/share`；无 Changes/Quality、无多会话、无 7 类 HITL 完整交互、无顶栏弹窗 |
| `lib/api-client.ts`（298 行） | 已有信封解析、错误类、幂等头与 SSE 重连/补读/去重；缺 `FormData` 上传、Blob 下载、`429` 倒计时辅助与类型化方法层 |
| `i18n/` | 8 个命名空间已建、`zh-CN/en-US` 对等测试已有；当前 182 个键，需要按新页面扩充；`errors.json` 已覆盖 23 个错误码 |
| `app/app.browser.test.tsx` | 依赖 `proj_demo` 演示分支，重写页面后必须同步迁移 |
| 样式 | `tokens.css` 已对齐规约色板；`global.css` 仅 15 行，需要补焦点环等基础样式 |

### 2.4 对话窗口、状态反馈与步骤：现状 vs 待实现（归属 Stage U2）

左栏 UI 骨架已经存在（`conversation-panel.tsx`、`conversation-cards.tsx`），**但只是静态演示壳，尚未接入真实数据与交互**：

| 能力 | 当前实现（已有代码） | 缺口（Stage U2 要做） |
|---|---|---|
| 面板骨架 | `ConversationPanel` 含进度条、步骤手风琴、HITL 卡、消息列表、输入框、打断/停止/恢复按钮 | 布局与基础样式可复用；除草稿与 4 个 SSE 事件外全部数据来自 `DEMO_*` |
| 状态反馈 | `PhaseProgressBar`：8 阶段进度条 + `status` 徽标 | 未实现 `status × phase` 双语映射表（如 `waiting_for_user` 按阶段区分文案、`pausing/paused/cancelling/cancelled` 保留原阶段、终态文案）；未处理 SSE 重连态、长步骤 >15s 真实耗时心跳；未接 `operation.status_changed` / `task.updated` 之外的进度事件；无 `stream.snapshot_required` 静默刷新 |
| 步骤与执行明细 | `StepTraceAccordion`：可展开 `StepRow`、`toolCalls` 状态徽标（含 `unknown`）、`detailPurged` 提示 | 数据为 `DEMO_STEPS`；未在展开时按需调用 `GET .../operations/:id/steps`（后端端点也缺失）；无 SSE 驱动增量和耗时；无 `detailPurged` 终态 30 天来源判断 |
| HITL 卡 | `HitlApprovalCard`：批准/拒绝/重新校验/修改计划按钮与状态徽标 | 仅标题区分 `plan_approval` / `delivery_confirmation` / `scope_change_confirmation`；缺 `clarification`、`base_version_confirmation`、`screenshot_confirmation`、`external_api_downgrade` 专用交互；按钮只改本地状态，未调 `respond` / `revalidate` 端点；无并发 `INTERACTION_ALREADY_RESOLVED` 收敛；「修改计划」仅拼接占位字符串 `[Plan Revision]`，无计划修订引用 |
| 会话切换 | 无（单会话演示） | 多会话列表、新建、重命名、归档、切换隔离；依赖后端 6 个会话/消息端点 |
| 消息流 | `MessageStreamList` 静态渲染 `DEMO_MESSAGES` | 未调用 `GET/POST messages`；无分页游标、`message.delta` 节流、`message.completed` 覆盖、上滑暂停跟滚与「回到底部」、`clientMessageId` 断网去重、失败重试 |
| 输入框与运行控制 | `ComposerForm`、`DeliveryModeToggle`、`RunningControlsBar`、`PausedResumeBanner`、Visual Edit Chip | 发送与中断/停止/恢复只改本地 state，未调 `instructions` / `interrupt` / `stop` / `resume` API；无附件器；无历史版本基础提示条；无 Paused 新需求三选一弹窗 |
| 终态结果卡 | 无 | 交付成功卡（4 个直达入口等必填项）、失败与手动重试卡 |
| 草稿隔离 | `workspace-page.tsx` 按 `projectId` 读写 `localStorage` | 已实现，保留并由 U0-B 收进草稿 store |

结论：**对话窗口、状态、步骤都在计划内（Stage U2 逐项覆盖），但代码层面目前只有演示壳，尚未真实实现**；其中状态与步骤的真实数据还依赖 Stage U0-A 补齐 `/conversations`、`/messages`、`/operations/:id`、`/steps`、`/retry`、`/revalidate` 等后端端点。

## 3. 目标前端架构

### 3.1 目录规划

```text
apps/app-web/src/
  app/                     # providers（QueryClient / Session / I18n）、router
  lib/                     # api-client、query-keys、sse-reducer、format、error-messages
  stores/                  # zustand：draft（按 projectId）、ui 偏好、visual-edit 引用
  components/ui/           # modal、dropdown、tabs、toast、empty-state、banner、badge、button、card
  components/attachments/  # attachment-tray（点击/拖放/粘贴、用途、逐张重试）
  features/session/        # session-context（bootstrap / preferences 同步）
  features/home/           # 首页 + 恢复码弹窗 + 项目网格
  features/recovery/       # 两步恢复
  features/sharing/        # 公开分享页
  features/workspace/
    workspace-page.tsx     # 路由入口与数据装配
    workspace-shell.tsx    # 顶栏 + 可拖拽左右分栏 + 响应式
    top-bar/               # 标题、版本下拉、管理员、导出、分享、更多菜单
    chat/                  # 会话切换、消息流、步骤卡、HITL 卡、输入框
    right-pane/            # preview/ code/ changes/ quality/
    modals/                # 管理、分享/Remix、删除确认、选区截图确认
    state/                 # SSE 归约器、查询失效映射、纯函数选择器
  i18n/                    # 8 命名空间 + 对等测试
```

### 3.2 状态分层

- **服务端状态**：TanStack Query；`projectId` 变化时取消旧请求并用 `AbortSignal` 丢弃迟到结果；SSE 事件经纯函数归约器写入缓存或触发精准失效（事件 → 失效表写成单测）。
- **SSE**：复用 `subscribeProjectEvents`（`Last-Event-ID`、指数退避、去重、`stream.snapshot_required` 全量刷新）；按 `(operationId, sequence)` 去重，丢弃非当前项目事件；`message.delta` 50–100ms 节流聚合。
- **本地 UI 状态**：Zustand + `localStorage`；草稿按 `projectId` 隔离（`app-builder.draft.<projectId>`），切换项目不串数据；语言切换同步 `localStorage` + `PATCH /api/v1/session/preferences`，不刷新页面。
- **只读视图状态**：`viewingVersionId`（历史版本）与 `currentVersionId` 分离；恢复操作不向聊天插入消息。

### 3.3 API 客户端增强

- 增加 `apiUpload`（`FormData`，不设置 `Content-Type`，自动带 CSRF 语义与幂等键）用于 `POST /assets`；
- 增加 `apiDownload`（`POST .../export` 返回流，触发浏览器下载并处理 JSON 错误信封）；
- 幂等键生成器（`crypto.randomUUID()`）与重试复用策略；
- 统一 `useRateLimitCountdown` / `getErrorMessage(t, code)`；
- 全部请求/响应通过 `packages/contracts` 的 Zod Schema 校验。

## 4. 分阶段实施计划

```mermaid
flowchart LR
    A["U0-A 串行<br/>契约补全 + 32 个后端端点 + --infra 测试"]
    B["U0-B 串行<br/>前端共享底座：Session / UI 原语 / 附件器 / SSE 归约 / i18n 键骨架"]
    U1["U1 · Track 1<br/>首页 / + 恢复 /recover + 公开分享 /s/:shareToken"]
    U2["U2 · Track 2<br/>工作台左栏 chat/**"]
    U3["U3 · Track 3<br/>工作台右栏 right-pane/** + top-bar/** + modals/**"]
    U4["U4 · 串行集成<br/>总装 + 响应式/无障碍 + 全栈 E2E + 文档"]

    A --> B --> U1 --> U4
    B --> U2 --> U4
    B --> U3 --> U4
```

### Stage U0-A（串行）：契约 + 后端 32 个端点

**任务**

1. 在 `packages/contracts` 补齐 §2.2 响应 Schema，并在 `contracts.test.ts` 增加序列化/拒绝样例。
2. 按 §2.1 分组实现端点：
   - `api/routes/conversation-routes.ts`（会话、消息、plans）；
   - 扩展 `project-routes.ts`（requirements）、`operation-routes.ts`（detail、steps、retry、revalidate、artifacts）；
   - `api/routes/version-routes.ts`（versions/tree/file/diff/quality/export/remix）；
   - `api/routes/preview-routes.ts` + `domains/previews/preview-session-service.ts`；
   - `api/routes/app-admin-routes.ts` + `domains/app-admin/app-admin-service.ts`；
   - 扩展 `sharing-routes.ts`（public GET、demo-session/logout、remix-assets、DELETE remix-grant）。
3. 每个分组补 `*.infra.test.ts`：跨空间访问返回 404、无会话 401、幂等冲突 409、`BASE_VERSION_STALE`、`SHARE_REVOKED_OR_EXPIRED` 410、`REMIX_ASSETS_UNAUTHORIZED` 409 等。
4. 更新 `create-api-server.ts` 注册新路由；同步更新 [api-and-events.md](../../spec/code/api-and-events.md) 中实现状态相关说明（如有偏差）。

**出口门禁**：`pnpm check`、`pnpm typecheck`、`pnpm test`、`pnpm test -- --infra`；Reviewer 复核；本地提交 1（`feat(api,contracts): ...`）。

### Stage U0-B（串行）：前端共享底座

**任务**

1. `features/session/session-context.tsx`：挂载时 `POST /session/bootstrap`，缓存 `session`；语言切换触发 `PATCH /session/preferences`；暴露 `user.locale`、恢复码存在状态。
2. `components/ui/`：`modal`（焦点陷阱、`Escape`、回焦、危险态确认）、`dropdown`、`tabs`、`toast`、`empty-state`、`banner`；`global.css` 补焦点环与基础重置。
3. `components/attachments/attachment-tray.tsx`：点击/拖放/粘贴，逐张用途（`style_reference` / `web_asset` / `issue_screenshot`），上传进度、失败态与重试。
4. `lib/`：`query-keys.ts`、`sse-reducer.ts`（纯函数 + 单测）、`error-messages.ts`、`apiUpload` / `apiDownload`、429 Hook。
5. `stores/`：草稿 store（按 `projectId` 隔离）与 UI 偏好 store。
6. `i18n`：先按 4 个页面 + 状态矩阵一次性补齐 8 个命名空间键骨架（`zh-CN` / `en-US` 对等），后续轨道只消费键，新增键集中走主 Agent 合并，避免并行冲突。
7. 替换旧 `workspace-types.ts` 为基于契约类型的共享模型（放在 `features/workspace/types/`），删除 `DEMO_*`。

**出口门禁**：`pnpm check`、`pnpm typecheck`、`pnpm test`、`pnpm test -- --browser`（原 `proj_demo` 用例迁移为注入式测试夹具）；本地提交 2（`feat(app-web): shared frontend foundation ...`）。

### Stage U1（Track 1，独占 `features/{home,recovery,sharing}/**`）：入口与公共页面

| 页面 | 交付内容 | 关键交互与状态 |
|---|---|---|
| `/` 首页 | 顶栏（匿名徽标、恢复码入口、`EN/中文`）、首屏输入卡、项目网格 | 自动 bootstrap；恢复码签发/复制弹窗（明文仅一次）；首次 V1 交付后一次性可关闭引导气泡；`Build / Plan` 切换；附件上传与逐张重试；`POST /projects/submit`；4 条可编辑示例；`最近 / 归档 / 回收站` 3 视图 + 标题关键词筛选 + 卡片菜单（内联重命名、归档、删除确认弹窗明示停任务/撤分享/7 天回收站、回收站恢复与剩余天数徽标）；`429` 倒计时保留草稿 |
| `/recover` | 修正 API 路径为 `/api/v1/workspace/recovery/*`；Step 1 验旧码 → 展示新码并强制勾选已保存 → Step 2 确认；放弃；断网同设备凭据 + 同幂等键「重试领取结果」；成功继承 `users.locale` 并跳转 | 确认前退出不影响旧凭据；失败保留输入；请求中防重复提交 |
| `/s/:shareToken` | `GET /api/v1/public/shares/:shareToken` 真实数据；极简访客顶栏（脱敏标题、版本号、演示说明）；退出 /「重新进入演示」；已授权时「Remix 到我的空间」 | iframe 使用服务端返回的泛域名入口；`410 SHARE_REVOKED_OR_EXPIRED` 失效落地页；`409 BASE_VERSION_STALE` 版本变化确认后刷新；访客演示进入/退出（`/demo-session`、`/demo-session/logout`）；Remix 成功后跳转新项目；未授权不显示 Remix 入口 |

**测试**：`home.browser.test.tsx`、`recovery.browser.test.tsx`、`sharing.browser.test.tsx`；更新 `e2e/mvp-e2e.spec.ts` 的 Home → Recover → Share 路径。

### Stage U2（Track 2，独占 `features/workspace/chat/**`）：工作台左栏（对话窗口、状态反馈与步骤）

1. **会话切换器**：列表、新建、重命名、归档会话；切换时清空上一会话流式态；草稿按 `projectId` 隔离。
2. **活跃 Restore 横幅**：非侵入式写入占用横幅，不插入聊天消息；提供进度与跳转版本历史。
3. **消息流**：`GET messages` 分页与游标；用户上滑暂停自动跟滚 +「回到底部」；`message.delta` 节流；`message.completed` 为准；断网重发按 `clientMessageId` 去重；工具/步骤默认折叠，按需拉 `GET /steps`，展示 `unknown` 态与终态 30 天 `detailPurged` 说明。
4. **进度与状态**：按 [conversation-and-feedback.md](../../spec/code/conversation-and-feedback.md) §2.1 的 `status × phase` 双语映射；长步骤 >15s 基于真实 `started_at` 展示「仍在执行当前步骤（已耗时 Xs）」；禁虚构百分比与虚构角色。
5. **7 类 HITL 卡**：`clarification`、`plan_approval`（含「修改计划」聚焦输入框并附带计划修订引用）、`delivery_confirmation`（公开三选一 / 高影响确认）、`scope_change_confirmation`、`base_version_confirmation`、`screenshot_confirmation`、`external_api_downgrade`；`expired/superseded` 展示「重新校验」并调用 `revalidate`；并发 `INTERACTION_ALREADY_RESOLVED` 后收敛到实际状态。
6. **终态卡片**：交付成功卡（版本号、基础版本、改动摘要与文件数、验收/回归计数、修复次数、外部 API 未验证提示、4 个直达入口）；失败卡（脱敏错误、失败阶段、保留上一可用版本、质量报告入口、手动重试）。
7. **底部输入框**：历史版本基础提示条「基于 Vx 开发 | 切回最新 Vn」；`Steer` / `Append` 模式切换；`Interrupt` + `Stop` 双按钮；附件器；Visual Edit 定位 Chip；Paused 状态下直接输入新需求的三选一弹窗（转向并继续 / 继续原构建 / 停止后开新任务）。

**测试**：`chat-reducer.test.ts`（SSE 归约、去重、草稿隔离）、`chat.browser.test.tsx`（HITL、Steer/Stop、Paused 弹窗、长步骤心跳）。

### Stage U3（Track 3，独占 `features/workspace/{right-pane,top-bar,modals}/**`）：右栏 4 标签与顶栏弹窗

1. **顶栏（52px）**：返回、内联重命名、版本下拉（历史选择、回最新、执行 Restore）、应用管理员入口、导出、分享、更多（归档/删除/Remix）、语言切换。
2. **Preview 11 态**：`Empty`、`Generating`（V0 结构化构建看板：阶段、已确认验收条件、生成文件计数，禁百分比）、`Starting`、`Sleeping`、`Ready`（未设管理员提示初始化）、`Updating`（旧版继续可用）、`Failed`（脱敏分类、重试启动、下载源码）、`Expired`（自动换发 `previews/session` 短期票据）、`Historical`（独立临时演示提示、回到最新版/恢复为此版本）、`VisualEditing`（点选定位 Chip、框选后选区确认弹窗）、`VersionStale`（`409 PREVIEW_VERSION_STALE` 阻断条、保留安全草稿、重新加载新版）。
   - 视口切换（100% / 768px / 390px）、独立窗口、刷新；`<iframe>` 跨标签切换保活（仅隐藏不销毁）；`postMessage` 接收 Visual Edit 定位。
3. **Code**：版本/候选切换；Git 文件树；只读代码展示（语法高亮可轻量实现）；二进制/超大文件给下载替代；明确标注候选临时改动与已交付版本。
4. **Changes**：版本/候选对比选择器；功能变化摘要 + 文件级 Unified Diff。
5. **Quality**：验收总览、逐项条件结果（`passed/failed/not_executed/inconclusive`）、证据、外部 API 未验证标注与影响评估。
6. **弹窗**：应用管理员初始化/重置（重置二次确认并警示撤销旧会话）、分享与 Remix（期限、复制、撤销、素材逐项授权勾选、缺必需授权禁用开启 Remix、逐版本开启/关闭）、删除确认、版本恢复确认。

**测试**：`preview-state.test.ts`（11 态映射）、`right-pane.browser.test.tsx`、`modals.browser.test.tsx`。

### Stage U4（串行）：总装与验收

1. `workspace-shell.tsx`：52px 顶栏 + 可拖拽左栏（默认 400px，限 320–560px）+ 右栏 ≥65%；Tablet 左栏收窄 320px 可折叠；Mobile `<768` 顶部 `Chat / Preview` 双段切换且保留草稿与预览挂载。
2. 全局 SSE 重连横幅、`stream.snapshot_required` 静默全量刷新、切换项目丢弃迟到事件与请求。
3. 无障碍走查（Tab 顺序、焦点陷阱/回焦、`Escape` 关弹窗与退 Visual Edit、`Enter`/`Shift+Enter`）；双语走查（零刷新、不丢草稿/附件/SSE/预览位置）。
4. 全栈 E2E 扩充：真实 API + PostgreSQL + Redis 的 Home → Workspace（Plan/Build、HITL、Preview、Code、Changes、Quality、中断/暂停/恢复）→ Restore → Public Share → Remix。
5. 文档更新：README 当前进度、运维手册命令、LIVE 交接清单本地实测项；清理测试遗留 `tmp/`、`test-results/` 等未跟踪产物。
6. 独立 Reviewer 复核 → 全量门禁 → 最终本地提交（不推送）。

## 5. 测试与门禁

| 层级 | 命令 | 触发时机 |
|---|---|---|
| 静态 | `pnpm check`、`pnpm typecheck` | 每次提交 |
| 单元 | `pnpm test` | 每次提交 |
| 基础设施 | `pnpm test -- --infra` | 改后端路由/契约时（U0-A、U4） |
| 浏览器组件 | `pnpm test -- --browser` | 改前端页面时（U0-B 起每轨） |
| 端到端 | `pnpm test:e2e` | U1、U4 收口 |
| 构建 | `pnpm build` | 每阶段收口 |

测试命名遵循既有约定：`*.test.ts`、`*.infra.test.ts`、`*.browser.test.tsx`、`e2e/*.spec.ts`。

## 6. 并行编排、提交与文档规则

- 继续在 `feat/mvp-delivery` 分支，**不推送远端**；每阶段通过 Reviewer + 门禁后自动本地提交（Conventional Commits 中文或英文摘要均可，保持 `feat(app-web): ...` 前缀）。
- 并行轨道独占目录：U1 `features/{home,recovery,sharing}`；U2 `features/workspace/chat`；U3 `features/workspace/{right-pane,top-bar,modals}`。共享文件（`lib/`、`components/`、`stores/`、`i18n/`、`workspace/types/`、`api-client.ts`）只在 U0-B 修改；轨道如需变更，提交建议给主 Agent 在 U4 统一合并。
- 遵循 [AGENTS.md](../../AGENTS.md)：TS 严格类型、4 空格、kebab-case 文件名、函数 ≤50 行、单文件 ≤500 行；不引入后端内部导入；不在生产代码保留模拟数据（测试夹具可注入）。

## 7. 验收清单（对应规约）

- [ ] 首页：匿名进入、恢复码签发与引导气泡、`Build/Plan`、附件上传与重试、3 视图项目网格、`429` 倒计时（P01、P13、P14、P24、P34、P44）
- [ ] 恢复页：真实 `initiate/confirm/abort`、保存勾选、断网同设备幂等重试领取、旧码失效、locale 继承（P14、P45）
- [ ] 公开分享：真实公开信息、演示环境进入/退出/重新进入、`410`、`409` 重确认、Remix 授权与跳转（P20、P21、P22、P30、P31、P33）
- [ ] 工作台左栏：多会话隔离、消息补读与去重、步骤按需展开、7 类 HITL、过期重验、Steer/Append/Interrupt/Stop/Paused、终态成功/失败卡（P05、P06、P07、P17、P18、P26、P27、P28、P29、P39、P40、P57）
- [ ] 工作台右栏：Preview 11 态（含 V0 看板与 `VersionStale` 阻断）、Visual Edit 选区确认、Code 候选/版本区分、Changes Diff、Quality 报告（P03、P04、P08、P19、P43、P52、P56）
- [ ] 顶栏弹窗：管理员初始化/重置、分享与 Remix 授权、删除确认、版本历史（P23、P36、P49、P50）
- [ ] 响应式与无障碍、双语零刷新对等（P24）
- [ ] 全量门禁与文档更新完成

## 8. 风险与待确认

1. **U0-A 体量最大（32 个端点 + 契约）**：建议拆成 4 个可独立提交的小步（契约；会话/操作/项目；版本源码/导出；预览/管理员/分享），每步过 `--infra` 再继续，避免一次性大改难回滚。
2. **预览会话与应用管理员无现成领域服务**：需要按 [preview-gateway.md](../../spec/code/preview-gateway.md) 与 [api-and-events.md](../../spec/code/api-and-events.md) 新建服务；若沙箱在本地不可用，前端按状态机与 mock 注入测试覆盖，并在 LIVE 清单保留复验项。
3. **工作台并行合并**：`workspace.json` 与共享类型由 U0-B 先建骨架；若轨道实现中发现需要新增键，由主 Agent 在 U4 统一补双语，不并行修改同一语言文件。
4. **代码规模约束**：页面状态多，按子组件与纯函数拆分，避免触及 500 行 / 50 行上限；每轨道收口前先跑 `pnpm check`。
5. **待确认**：
   - 是否按本计划先完成 U0-A 后端 32 个端点再启动前端并行轨道；
   - 是否接受在 U0-A 分 4 个本地提交（不推送）推进；
   - 是否同意 U0-B 阶段一次性补齐 i18n 键骨架，以换取 U1–U3 的并行安全。