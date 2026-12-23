# 泛域名预览网关与 Visual Edit 桥接契约

本文细化[交付与预览](delivery.md)和[应用运行](application-runtime.md)中的泛域名同源隔离、网关鉴权、版本过期拦截及 Visual Edit 跨窗口协议，对应表结构见 `project_previews` 与 `demo_sessions`（[交付与运行模型](schema/delivery-and-runtime.md)）。

## 1. 泛域名路由与鉴权架构

采用「单条 Caddy 泛域名规则 + 平台内置 Preview Proxy」结构，新增或销毁预览无需重载 Caddy 配置：

- **主站入口**：`https://app.<domain>` 路由至 `app-web` 与 Platform API。
- **预览入口**：`https://<subdomain_label>.preview.<domain>`（本地开发 `http://<subdomain_label>.localhost:<port>`）由 Caddy 统一反代至平台内部 Preview Proxy，并透传 `Host` 与 `X-Forwarded-*`。预览地址 scheme 跟随 `AB_APP_ORIGIN` 协议：仅当 `AB_APP_ORIGIN` 为 `http:` 时预览生成 `http://` 地址（其余情况为 `https://`，非生产仍附带本地代理端口）。当 `AB_APP_ORIGIN` 为非 `localhost` 的 `http:` 源（无域名显式 HTTP 测试模式）时，主站入口须与预览入口处于同一站点（同 `http` 协议且同一可注册域，如 `http://app.<ip>.sslip.io` 与 `*.<ip>.sslip.io`）以保证 `SameSite=Lax` Cookie 在 iframe 内可发送，且 Caddy 须以纯 `http://` 站点块（主站域与 `*.` 预览泛域）监听 80 端口转发。
- **请求校验链**：
  1. 解析 `Host` 中的 `subdomain_label` 并查询 `project_previews`（极短内存缓存，如 5s，订阅 Redis Pub/Sub 在版本切换、分享撤销或项目删除时即时失效）。
  2. 校验作用域仅限该精确子域的短期预览 Cookie，首次打开通过平台签发的一次性短期换发票据建立该 Cookie；严禁传递平台主站会话或控制令牌。Cookie 属性按 `AB_APP_ORIGIN` 区分：非 `localhost` 的 `http:` 源使用 `HttpOnly; SameSite=Lax`（不含 `Secure`/`Partitioned`，适配纯 HTTP 测试）；其余情况保持原规则（生产或非本地 HTTPS 源为 `SameSite=None; Secure; Partitioned`，本地 localhost 既有规则不变）。
  3. 核对访问权限、分享未撤销且未到期，以及 `preview.runtime_generation = env.runtime_generation`、`preview.version_id = env.active_version_id`（适用于 `owner_current` 与 `share_demo`）。
  4. 若预览处于 `sleeping`，触发按需唤醒并展示加载状态，待目标实例 `/__ab/health` 通过后放行。冷启动构建规则：
     - 预览冷启动沙箱在源码写入后执行带 `AB_PREVIEW_INSTRUMENT=1` 与固定 `NODE_OPTIONS=--max-old-space-size=512` 的 `npm run build`（含 `tsc`），单次构建命令超时 120s（不含并发排队时间）；启动后台 `node dist/server/runtime/server.js` 时不传 `AB_PREVIEW_INSTRUMENT`。
     - **预览 `status` 推进时机**：`sleeping`（及直接重试代理地址的 `failed`）预览未命中健康活跃沙箱复用时，代理先将当前 `project_previews` 行更新为 `starting` 并清除子域内存缓存再进入构建排队，排队与构建期间保持 `starting`（前端每 2s 轮询读取），成功/复用落库为 `ready`，失败置 `failed`；排队复查发现预览已撤销或过期时置回 `revoked`/`expired` 而非卡在 `starting`。首次请求即命中健康沙箱直接复用时直接落库 `ready`，不经过 `starting`。
     - 冷启动构建在单个 `preview-proxy` 进程内受 `AB_PREVIEW_MAX_CONCURRENT_BUILDS`（默认 `1`，FIFO 排队）并发闸门约束。健康活跃沙箱的快速复用不占用构建名额、不排队；拿到构建名额后须重新查询数据库中的环境当前活跃沙箱，若排队期间同环境已有健康沙箱拉起则直接复用并将当前预览行置 `ready`，不重复创建容器。构建失败或启动失败释放名额并沿用单预览行 `failed`、销毁本次临时沙箱的既有语义。该闸门为进程内保护，单机扩容 `preview-proxy` 多副本时按各进程独立计算并发上限。
  5. 若检测到 `runtime_generation` 已过期，写请求直接返回 `409 Conflict`（错误码 `PREVIEW_VERSION_STALE` 及最新版本号），客户端阻断提交、保留安全表单草稿并提示重载，禁止自动重放。

## 2. 浏览器安全头与 `iframe` 沙箱约束

Preview Proxy 对所有预览响应强制注入以下安全头，与容器断外网共同封锁预览期外部 API 调用：

| 响应头 / 属性 | 强制配置 | 保护目标 |
|---|---|---|
| `Content-Security-Policy` | `default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors https://app.<domain>;`（本地允许 `http://localhost:*`） | 浏览器侧阻断外部 API 请求，限制仅平台工作台可嵌入 |
| `X-Content-Type-Options` / `Referrer-Policy` | `nosniff` / `no-referrer` | 防止 MIME 嗅探与来源泄露 |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=()` | 禁用敏感浏览器硬件与支付权限 |
| 工作台 `<iframe>` 属性 | `sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"` | 显式禁止 `allow-top-navigation` 与逃逸弹窗 |

工作台在 `Preview / Code / Changes / Quality` 标签间切换时保持 `<iframe>` DOM 挂载不销毁，尽量保留内部路由与滚动位置。

## 3. Visual Edit 源码定位与跨窗口通信协议

### 构建期源码标记与导出剥离

- 仅在平台内部构建预览产物时传入 `AB_PREVIEW_INSTRUMENT=1`，由受控 Vite 插件在编译期为 JSX 元素注入 `data-ab-source="<relativePath>:<line>:<col>"` 并加载受控 `/__ab/visual-edit-bridge.js`。
- 受控插件按 TSX 与 JSX 语法树识别真实元素，定位坐标来自注入前的源码。定位属性插入在已有属性和 `{...spread}` 之后，避免外层透传 props 覆盖内层元素坐标；已有显式 `data-ab-source` 时跳过。TypeScript 泛型、字符串和注释保持原样。
- 内部 Build 种子、检查点恢复、预览冷启动与 Restore 新提交读取原始过滤后的 Git 文件内容（仅排除敏感/数据文件），不在源码读取阶段做字符串替换。受控模板兼容在写入沙箱时执行，历史 Git 提交保持不可变。
- 受控模板兼容覆盖仓库全部已知历史受控模板（含/不含 tailwindcss 两代，原始形态及旧导出剥离形态）。命中后替换为当前受控配置且幂等；自定义配置保留原字节。含 Visual Edit 特征但摘要未命中的配置不自动替换，记录明确警告诊断并在构建失败信息中标注。
- 带注入构建失败且诊断指向注入时，可在同一隔离工作副本运行一次关闭注入的对照构建（受剩余有效执行时间与中止信号约束）。仅当对照构建退出码为 0 时归类为平台注入故障（`PLATFORM_INSTRUMENTATION_FAILED`）并停止应用源码自动修复；对照构建也失败时按应用构建失败处理。验证记录 `summary.controlBuild` 保存对照构建退出码、耗时与摘要，失败摘要同时保留首次 QA 关键信息。正式交付仍须通过正常启用注入的验证。
- 外部 zip 源码导出与独立生产构建不启用定位标志；导出剥离只对真实 JSX `data-ab-source` 属性做语法树删除、并移除 HTML 中的桥接 `<script>` 标签，不改动源码字符串字面量或 `vite.config.ts` 模板字面量。独立生产产物不含定位属性与桥接脚本。

### `postMessage` 信封与选区截图确认

工作台父窗口与跨 Origin 预览 `<iframe>` 仅通过严格校验的 `window.postMessage` 通信：

| 字段 | 约束 |
|---|---|
| `channel` | 固定 `"ab.visual_edit.v1"` |
| `previewId` / `nonce` | 绑定当前预览标识与本次加载握手随机数（非平台会话令牌） |
| `type` | `ab:toggle_select_mode`、`ab:element_selected`、`ab:request_region_capture`、`ab:region_capture_result`、`ab:route_changed` |
| `payload` | 按 `type` 经 Zod 严格校验；双方同时校验 `event.origin === expectedOrigin` 与 `event.source === targetWindow` |

- **元素点选**：开启选择模式后桥接脚本拦截点击并回传 `route`、`versionId`、`sourceFile`、`line`、`col`、`componentName`、`selector`、`textPreview`、`rect`，工作台生成结构化引用；版本更新后原引用标示失效，要求重新定位。
- **跨 Origin 选区截图**：用户框选区域后，父窗口通过 `ab:request_region_capture` 发送相对视口坐标，由同源桥接脚本在预览页内完成当前实时 DOM 选区渲染为 PNG Data URL 回传父窗口（受同源 CSP 约束无跨域 canvas 污染）。父窗口向用户展示本次确切选区图，**仅在用户明确点击确认后**才上传为 `assets(source = 'preview_screenshot')` 并记录 `screenshot_confirmation` 交互；拒绝则立即丢弃，绝不上传或发给模型。
