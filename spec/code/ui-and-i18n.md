# UI/UX 详细设计与中英双语体系

本文细化[工作台与用户决策](../product/workspace.md)和[分享体验](../product/sharing.md)的前端工程契约，对接[API 与事件契约](api-and-events.md)、[会话上下文与状态反馈](conversation-and-feedback.md)及[泛域名预览网关](preview-gateway.md)。平台采用浅色简洁现代风，品牌色克制，桌面端将 ≥ 65% 的横向空间留给预览，所有状态均以「图标 + 文字 + 语义色」共同表达。

## 1. Design Tokens（`apps/app-web/src/styles/tokens.css`）

| 类别 | Token | 值 | 用途 |
|---|---|---|---|
| Surface | `--bg-canvas` / `--bg-surface` / `--bg-subtle` | `#F8FAFC` / `#FFFFFF` / `#F1F5F9` | 页面底色 / 卡片与面板 / 次级容器与代码工具栏 |
| Border | `--border-default` / `--border-strong` | `#E2E8F0` / `#CBD5E1` | 面板分割线与输入边框 / 悬停与强调边界 |
| Text | `--text-primary` / `--text-secondary` / `--text-muted` | `#0F172A` / `#475569` / `#64748B` | 正文标题 / 辅助说明 / 时间戳与元信息 |
| Brand | `--accent` / `--accent-hover` / `--accent-subtle` | `#2563EB` / `#1D4ED8` / `#EFF6FF` | 主操作按钮、激活态、焦点环与轻量高亮底 |
| Semantic | `--success` / `--warning` / `--danger` / `--info` | `#16A34A` / `#D97706` / `#DC2626` / `#0284C7` | 验收通过 / 等待确认与降级 / 失败与删除 / 运行中 |
| Typography | `--font-sans` / `--font-mono` | `Inter, "PingFang SC", "Noto Sans SC", system-ui, sans-serif` / `"JetBrains Mono", ui-monospace, monospace` | 界面正文 / 代码、版本号与恢复码 |
| Spacing / Radius | 字号 / 网格 / 圆角 / 控件尺度 | `11 / 12 / 13 / 14 / 15 / 28px`；4px 基数；圆角 `6px` / `8px` / `12px` / `16px`；控件高度阶梯 `xs: 28px` / `sm: 32px` / `md: 36px` | 侧栏紧凑操作 / 顶栏与表单 / 页面主 CTA 统一尺度 |
| Primitives | `components/ui/` | 基于 `@base-ui/react`（`Select`、`Menu`、`Dialog`、`Popover`）+ shadcn 源码级封装，禁用浏览器原生 `<select>` 与双层边框输入框；模式与视图切换使用中性底槽 `SegmentedControl` 或下划线 `Tabs`，全页仅主 CTA 与激活 Tab 指示线使用品牌蓝 | 统一无障碍、Portal 防裁切与克制用色 |

## 2. 页面路由与布局结构

| 路由 | 页面 | 核心内容 |
|---|---|---|
| `/` | 首页 | `max-w-5xl` 56px 顶栏（极简 Logo、右上角「匿名空间 ▾」Popover 收纳状态说明/保存恢复码/找回空间与首次交付 V1 引导气泡、ghost 中/EN 切换）→ `max-w-3xl` 聚焦创作区（无内框一体化输入卡：拖拽/粘贴/上传图片并选用途、中性 `SegmentedControl` 切换 `直接构建 / 先出计划`、全页唯一主蓝提交按钮；4 条分主标题与能力标签的紧凑示例卡）→ `max-w-5xl` 对齐项目区（单行标题 + 下划线 `最近 / 归档 / 回收站` Tabs + 图标搜索框；桌面 3 列网格，卡片操作收纳进 `···` 菜单，空态使用居中 `EmptyState`） |
| `/projects/:projectId` | 项目工作台 | 52px 顶栏（`←` 返回图标、项目名、Base UI `Select` 版本胶囊 `Vn ▾`、应用管理员入口、分享、导出、`···` Menu：重命名/归档/Remix/删除、ghost 语言切换）+ 左右分栏（左 Chat 默认 `400px` 可拖拽 `320–560px`，单行会话头 `[Select ▾] [+] [···]`、一体化底部输入卡含上下文 Chip 与紧凑模式下拉；右工作区占 ≥ 65%，无版本时展示居中 `EmptyState`） |
| `/s/:shareToken` | 公开分享页 | 极简访客顶栏（脱敏标题、当前版本号、演示说明、主动退出后的「重新进入演示」、已授权时展示「Remix 到我的空间」；不暴露对话、源码与历史）+ 全屏泛域名演示 `<iframe>` |
| `/recover` | 空间两步恢复 | Step 1 验旧码并展示待保存新码（勾选已保存）→ Step 2 确认切换；断网提供同设备凭据与幂等键「重试领取结果」入口 |

### 工作台核心模块职责

- **左侧 Chat 面板**：会话切换器（支持重命名/归档会话，草稿按 `projectId` 隔离持久于 `localStorage`）；活跃 `Restore` 期间顶栏展示非侵入式写入占用横幅（不插入聊天消息）；消息流（上滑自动暂停跟滚并显示「回到底部」，断网重发按 `clientMessageId` 精确去重）；真实 Agent 角色与步骤卡（点击展开按需调用 `/steps` 查看脱敏工具明细，终态超 30 天显示 `detailPurged` 清理说明，禁止虚构百分比）；内联 HITL 卡片（计划修订——点「修改计划」聚焦输入框带计划修订引用对话修改、澄清、公开/高影响合并审批、范围变更确认、版本变化重确认）；底部输入框（查看历史版本时常驻「基于 Vx 开发 \| 切回最新 Vn」基础版本提示条、附件逐张重试、Visual Edit 元素引用 Chip；Build 运行中默认「立即转向（Steer）」，可选「安全点追加」，执行控制精简为「打断（Interrupt）」与「停止（Stop）」两个按钮）。
- **右侧 4 标签工作区**：
  - `Preview`：刷新、桌面 `100%` / 平板 `768px` / 手机 `390px` 视口切换、独立窗口、Visual Edit 点选与框选开关、版本徽标 + **始终保活挂载的泛域名 `<iframe>`**（切换标签仅隐藏不销毁 DOM）。
  - `Code`：左 Git 文件树 + 右只读语法高亮（二进制或超大文件给下载替代操作）。
  - `Changes`：功能变化摘要 + 文件级 Unified Diff（支持任意版本或候选对比）。
  - `Quality`：验收总览、逐项条件结果（`passed` / `failed` / `not_executed` / `inconclusive`）、证据截图/Trace、外部 API 未验证标注与影响评估报告。

## 3. 全视图交互状态矩阵

### `Preview` 11 态

| 状态 | 用户可见表现与动作 |
|---|---|
| `Empty` / `Generating` | 无版本引导首次 Build / V0 首次构建期间右侧主区展示实时结构化构建看板（阶段、已确认验收条件清单、实时生成文件计数，禁虚构百分比），首个候选就绪后自动切入 `Preview` |
| `Starting` / `Sleeping` | 统一显示「预览启动中」与「正在构建并启动应用，通常需要 1–2 分钟，请稍候」加载提示（非虚构百分比）；`Sleeping` 为前端发起自动唤醒前的极短过渡态，不出现「预览已休眠 + 转圈」 |
| `Ready` / `Updating` | 正常交互（需认证且无管理员时提示初始化）/ 构建新版期间旧版继续可用并显示轻量提示条 |
| `Failed` / `Expired` / `Revoked` | `Failed` 显示「预览启动失败」、恢复指引及「重试启动」与导出源码；`Expired` 先自动调 `/previews/session` 换发短期票据并显示「正在刷新预览票据…」，换发后仍过期时去掉转圈并提供手动「刷新预览」；`Revoked` 显示「预览已失效，无法继续访问」且不显示启动重试 |
| `Historical` | 顶部提示「历史版本 Vx（独立临时演示数据，不影响当前真实数据）」，提供「回到最新版」与「恢复为此版本」 |
| `VisualEditing` | 预览边框高亮；点击生成源码定位 Chip；框选后弹**选区确认弹窗**（确认上传 / 取消丢弃） |
| `VersionStale` | 收到 `409 PREVIEW_VERSION_STALE` 顶部阻断条提示已切新版、保留非敏感表单草稿并提供「重新加载新版」 |

### 全局横幅与高危弹窗

- **Paused（已打断暂停）横幅**：展示原任务、基础版本、已完成进度与「继续构建 / 停止」；直接输入新需求时弹明确三选一（作为转向指令合并并继续 / 继续原构建 / 停止原构建开新任务）。
- **RateLimited / SSE Reconnecting**：`429` 展示倒计时并保留输入与附件（免验证码）；断线显示重连态，重连后按 `Last-Event-ID` 补读或收到 `stream.snapshot_required` 静默全量刷新。
- **管理员重置 / 分享与 Remix / 删除弹窗**：重置管理员须二次确认并警示撤销旧会话；分享弹窗管理单链接期限、复制与素材逐项再分发勾选（缺必需授权禁用开启 Remix）；删除弹窗明示立即停任务、撤分享与 7 天回收站边界。

## 4. 状态隔离、响应式与无障碍

- **前端状态分层**：服务端状态由 TanStack Query 管理并由 SSE 增量更新（按 `(operationId, sequence)` 去重，切换项目立即丢弃旧 `projectId` 的迟到事件与请求）；纯 UI 状态与按 `projectId` 隔离的草稿存于轻量 Store 与 `localStorage`。项目卡片真实缩略图（`projects.thumbnail_asset_id`）在每次正式版本交付时由 QA 桌面首屏截图或异步后台任务更新，不阻塞版本提交事务。
- **响应式断点**：Desktop `>= 1024px` 左右分栏；Tablet `768px–1023px` 左栏收窄至 `320px` 可折叠；Mobile `< 768px` 顶部双段切换 `Chat / Preview` 并保留草稿与预览挂载。
- **无障碍**：全控件键盘可达、焦点环 `2px solid var(--accent)`、`Escape` 关闭弹窗或退出 Visual Edit、`Enter` 发送 / `Shift+Enter` 换行，弹窗管理焦点陷阱与回焦。

## 5. 中英双语 i18n 体系

- 字典目录：`apps/app-web/src/i18n/locales/{zh-CN,en-US}/`，分 8 个平铺命名空间（`common`、`home`、`workspace`、`preview`、`versions`、`sharing`、`recovery`、`errors`）。
- 编译期强类型校验：以 `zh-CN` 为基准，`en-US` 键集合必须 100% 对等，缺失或多余键在 `typecheck` 阶段报错。
- 术语与错误码：界面导航、Tab（如中文「预览 / 代码 / 变更 / 质量」「可视化编辑」）、Agent 角色名与消息时间戳均随当前 `locale` 完整本地化，仅保留 `Remix`、`Diff` 等产品专有名词；`errors.json` 覆盖[API 契约](api-and-events.md)全部稳定 `error.code`。
- 无感持久化：切换语言同步更新本地状态、`localStorage` 与 `PATCH /api/v1/session/preferences`，**不整页刷新、不丢失草稿/附件/SSE 连接与预览位置**；恢复空间到新设备自动继承 `users.locale`。
