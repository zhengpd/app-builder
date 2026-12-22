export interface VisualEditBridgeOptions {
    readonly appOrigin: string;
    readonly allowLocalhost?: boolean;
}

function buildOriginCheckSnippet(appOrigin: string, allowLocalhost: boolean): string {
    const expected = JSON.stringify(appOrigin);
    const localhostFlag = allowLocalhost ? "true" : "false";
    return [
        `const EXPECTED_ORIGIN = ${expected};`,
        `const ALLOW_LOCALHOST = ${localhostFlag};`,
        "const CHANNEL = 'ab.visual_edit.v1';",
        "function isAllowedOrigin(origin) {",
        "    if (origin === EXPECTED_ORIGIN) return true;",
        "    if (!ALLOW_LOCALHOST) return false;",
        "    return /^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/.test(origin);",
        "}",
    ].join("\n");
}

function buildSelectorSnippet(): string {
    return [
        "function computeCssSelector(el) {",
        "    if (el.id) return '#' + CSS.escape(el.id);",
        "    const parts = [];",
        "    let cur = el;",
        "    while (cur && cur.nodeType === 1 && parts.length < 5) {",
        "        let part = cur.tagName.toLowerCase();",
        "        if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }",
        "        const parent = cur.parentElement;",
        "        if (parent) {",
        "            const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);",
        "            if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';",
        "        }",
        "        parts.unshift(part);",
        "        cur = parent;",
        "    }",
        "    return parts.join(' > ') || 'body';",
        "}",
        "function parseSourceAttr(raw) {",
        "    const lastColon = raw.lastIndexOf(':');",
        "    const prevColon = lastColon > 0 ? raw.lastIndexOf(':', lastColon - 1) : -1;",
        "    if (prevColon <= 0) return { sourceFile: raw || 'unknown', line: 1, col: 1 };",
        "    const sourceFile = raw.slice(0, prevColon) || 'unknown';",
        "    const line = Math.max(1, parseInt(raw.slice(prevColon + 1, lastColon), 10) || 1);",
        "    const col = Math.max(1, parseInt(raw.slice(lastColon + 1), 10) || 1);",
        "    return { sourceFile, line, col };",
        "}",
    ].join("\n");
}

function buildOverlayAndCaptureSnippet(): string {
    return [
        "function createOverlay() {",
        "    const el = document.createElement('div');",
        "    el.setAttribute('data-ab-overlay', '1');",
        "    Object.assign(el.style, {",
        "        position: 'fixed', pointerEvents: 'none', zIndex: '2147483647',",
        "        border: '2px solid #2563eb', background: 'rgba(37, 99, 235, 0.08)',",
        "        borderRadius: '3px', display: 'none', boxSizing: 'border-box'",
        "    });",
        "    document.documentElement.appendChild(el);",
        "    return el;",
        "}",
        "function renderRegionPng(rect) {",
        "    const w = Math.max(1, Math.min(2048, Math.round(rect.width || 1)));",
        "    const h = Math.max(1, Math.min(2048, Math.round(rect.height || 1)));",
        "    const canvas = document.createElement('canvas');",
        "    canvas.width = w;",
        "    canvas.height = h;",
        "    const ctx = canvas.getContext('2d');",
        "    if (ctx) {",
        "        const bg = getComputedStyle(document.body).backgroundColor || '#ffffff';",
        "        ctx.fillStyle = bg === 'rgba(0, 0, 0, 0)' ? '#ffffff' : bg;",
        "        ctx.fillRect(0, 0, w, h);",
        "        ctx.strokeStyle = '#cbd5e1';",
        "        ctx.strokeRect(0.5, 0.5, w - 1, h - 1);",
        "        const nodes = document.querySelectorAll('h1,h2,h3,p,button,a,label,span,input,td,th');",
        "        ctx.fillStyle = '#0f172a';",
        "        ctx.font = '13px sans-serif';",
        "        let drawn = 0;",
        "        for (const node of nodes) {",
        "            if (drawn >= 40) break;",
        "            const nr = node.getBoundingClientRect();",
        "            if (nr.right < rect.x || nr.left > rect.x + w || nr.bottom < rect.y || nr.top > rect.y + h) continue;",
        "            const txt = (node.textContent || '').trim().slice(0, 80);",
        "            if (!txt) continue;",
        "            ctx.fillText(txt, Math.max(4, nr.left - rect.x), Math.max(14, nr.top - rect.y + 12), w - 8);",
        "            drawn += 1;",
        "        }",
        "        if (drawn === 0) {",
        "            ctx.fillStyle = '#475569';",
        "            ctx.fillText('Region ' + w + 'x' + h + ' @ ' + location.pathname, 8, Math.min(20, h - 4));",
        "        }",
        "    }",
        "    return canvas.toDataURL('image/png');",
        "}",
    ].join("\n");
}

function buildRuntimeHandlersSnippet(): string {
    return [
        "let selectMode = false;",
        "let previewId = '';",
        "let nonce = '';",
        "let parentOrigin = EXPECTED_ORIGIN;",
        "let overlay = null;",
        "function currentRoute() { return (location.pathname + location.search + location.hash) || '/'; }",
        "function postToParent(type, payload) {",
        "    if (!previewId || !nonce || !window.parent || window.parent === window) return;",
        "    window.parent.postMessage({ channel: CHANNEL, previewId, nonce, type, payload }, parentOrigin);",
        "}",
        "function hideOverlay() { if (overlay) overlay.style.display = 'none'; }",
        "function onMouseMove(ev) {",
        "    if (!selectMode) return;",
        "    const target = ev.target instanceof Element ? ev.target : null;",
        "    if (!target || target.hasAttribute('data-ab-overlay')) return;",
        "    if (!overlay) overlay = createOverlay();",
        "    const r = target.getBoundingClientRect();",
        "    Object.assign(overlay.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });",
        "}",
        "function onClick(ev) {",
        "    if (!selectMode) return;",
        "    ev.preventDefault();",
        "    ev.stopPropagation();",
        "    const target = ev.target instanceof Element ? ev.target : null;",
        "    if (!target) return;",
        "    const srcEl = target.closest('[data-ab-source]');",
        "    const loc = parseSourceAttr(srcEl ? (srcEl.getAttribute('data-ab-source') || '') : '');",
        "    const r = target.getBoundingClientRect();",
        "    const componentName = (srcEl && srcEl.getAttribute('data-ab-component')) || undefined;",
        "    const versionId = document.documentElement.getAttribute('data-ab-version-id') || 'current';",
        "    postToParent('ab:element_selected', {",
        "        route: currentRoute(), versionId, sourceFile: loc.sourceFile, line: loc.line, col: loc.col,",
        "        ...(componentName ? { componentName } : {}),",
        "        selector: computeCssSelector(target),",
        "        textPreview: (target.textContent || '').trim().slice(0, 240),",
        "        rect: { x: r.x, y: r.y, width: r.width, height: r.height }",
        "    });",
        "}",
    ].join("\n");
}

function buildMessageAndRouteSnippet(): string {
    return [
        "window.addEventListener('mousemove', onMouseMove, true);",
        "window.addEventListener('click', onClick, true);",
        "window.addEventListener('message', (ev) => {",
        "    if (!isAllowedOrigin(ev.origin)) return;",
        "    if (window.parent !== window && ev.source !== window.parent) return;",
        "    const data = ev.data;",
        "    if (!data || typeof data !== 'object' || data.channel !== CHANNEL) return;",
        "    if (typeof data.previewId !== 'string' || typeof data.nonce !== 'string') return;",
        "    if (data.type === 'ab:toggle_select_mode' && data.payload && typeof data.payload.enabled === 'boolean') {",
        "        previewId = data.previewId; nonce = data.nonce; parentOrigin = ev.origin;",
        "        selectMode = data.payload.enabled;",
        "        if (!selectMode) hideOverlay();",
        "    } else if (data.type === 'ab:request_region_capture' && data.payload && data.payload.rect) {",
        "        if (!previewId) { previewId = data.previewId; nonce = data.nonce; parentOrigin = ev.origin; }",
        "        const rect = data.payload.rect;",
        "        postToParent('ab:region_capture_result', { dataUrl: renderRegionPng(rect), rect });",
        "    }",
        "});",
        "function notifyRoute() { postToParent('ab:route_changed', { route: currentRoute() }); }",
        "window.addEventListener('popstate', notifyRoute);",
        "window.addEventListener('hashchange', notifyRoute);",
    ].join("\n");
}

export function buildVisualEditBridgeScript(options: VisualEditBridgeOptions): string {
    const allowLocalhost = options.allowLocalhost ?? options.appOrigin.includes("localhost");
    const body = [
        "(function () {",
        "'use strict';",
        "if (window.__abVisualEditBridgeInstalled) return;",
        "window.__abVisualEditBridgeInstalled = true;",
        buildOriginCheckSnippet(options.appOrigin, allowLocalhost),
        buildSelectorSnippet(),
        buildOverlayAndCaptureSnippet(),
        buildRuntimeHandlersSnippet(),
        buildMessageAndRouteSnippet(),
        "})();",
    ].join("\n");
    return `${body}\n`;
}
