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
  4. 若预览处于 `sleeping`，触发按需唤醒并展示加载状态，待目标实例 `/__ab/health` 通过后放行。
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
- 源码导出与独立生产构建不启用该标志，**自动完全剥离定位属性与桥接脚本**。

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
