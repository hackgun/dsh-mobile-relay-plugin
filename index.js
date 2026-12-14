// DSH mobile relay plugin (Host half).
//
// Makes this DSH instance reachable from the phone app through a public relay, without extra
// software on this PC: the plugin runs a loopback HTTP proxy that authenticates requests the way
// the desktop browser does, and keeps an outbound WebSocket tunnel to the relay so the relay can
// pump inbound bytes through it.
//
//   phone --HTTPS--> relay host (nginx) --> relay container --WSS--> this plugin --> DSH web
//
// Authentication uses the official path: `ctx.connection.authenticatedUrl()` yields the
// launch-token URL, one request against it mints the browser cookie this proxy then reuses.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const inject = ['connection', 'webServer'];

const OPEN = 1;
const DATA = 2;
const CLOSE = 3;
const MAX_FRAME = 64 * 1024;
const ACCESS_COOKIE = 'dsh-mobile-key';
const HOP_BY_HOP = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'origin', 'referer', 'cookie',
    'x-forwarded-proto', 'x-forwarded-host'
]);

export function apply(ctx, rawConfig) {
    // The row may carry no config at all on a fresh install, so never assume an object.
    const config = rawConfig ?? {};
    let relayUrl = String(config.relayUrl ?? '');
    let relayToken = String(config.relayToken ?? '');
    let accessKey = String(config.accessKey ?? '');
    let relayHost = String(config.relayHost ?? 'pc1').trim().toLowerCase();
    const log = (message) => ctx.logger?.info?.(`[mobile-relay] ${message}`)
        ?? console.log(`[mobile-relay] ${message}`);

    // Runtime overrides saved from the settings page outrank the patch file, so the relay can be
    // repointed without editing YAML or reinstalling the bundle.
    const settingsFile = path.join(os.homedir(), '.dsh', 'mobile-relay.json');
    try {
        if (fs.existsSync(settingsFile)) {
            const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
            if (typeof saved.relayUrl === 'string' && saved.relayUrl !== '') relayUrl = saved.relayUrl;
            if (typeof saved.relayToken === 'string' && saved.relayToken !== '') relayToken = saved.relayToken;
            if (typeof saved.accessKey === 'string') accessKey = saved.accessKey;
            if (typeof saved.relayHost === 'string' && saved.relayHost !== '') relayHost = saved.relayHost.trim().toLowerCase();
            log(`已加载页面保存的设置（${settingsFile}）`);
        }
    } catch (error) {
        log(`读取 ${settingsFile} 失败：${error instanceof Error ? error.message : String(error)}`);
    }

    // Never return early here: the settings page and its /__relay/config route are the only way to
    // fill these values on a fresh install, so they must exist before any tunnel is configured.
    if (relayUrl === '' || relayToken === '') {
        log('尚未配置中转地址或令牌：设置页已就绪，等待在 设置 → 手机中转 里填写 relayUrl / relayToken');
    } else {
        log(`中转地址 ${relayUrl}，电脑将主动外连（出站 443/WSS，无需开放入站端口）`);
    }

    const origin = new URL(ctx.webServer.getOrigin());
    let browserCookie = '';
    let apiCookie = '';
    /** Exposed at /__relay/state so the operator can see what this plugin actually did. */
    const state = {
        startedAt: new Date().toISOString(),
        mintAttempts: 0,
        mintOk: 0,
        lastMintStatus: 0,
        muxUpgrades: 0,
        muxWithFreshCookie: 0,
        apiCookieLength: 0,
        browserCookieLength: 0,
        lastMuxResult: ''
    };
    let proxyPort = 0;
    let ws;
    let retryTimer;
    let connectGeneration = 0;
    let disposed = false;
    const streams = new Map();

    // ------------------------------------------------------------ DSH authentication

    /** Exchanges the process launch token for the browser cookie the proxy reuses. */
    /**
     * The tokenised URL the Host would open in a browser.
     *
     * Older Hosts exposed it as `connection.authenticatedUrl()`. From 0.3 the token provider owns
     * it and publishes it through the `webserver/entry-url` event, so the event is the portable
     * path; both are tried so one bundle serves either release.
     * @param pathname - path appended to the Host origin before asking.
     * @returns the URL, or undefined when the Host offers none.
     */
    function launchUrl(pathname) {
        const base = `${origin.origin}${pathname}`;
        if (typeof ctx.connection?.authenticatedUrl === 'function') {
            try {
                return ctx.connection.authenticatedUrl(base);
            } catch {
                // Fall through to the event.
            }
        }
        const entries = [];
        try {
            ctx.emit('webserver/entry-url', base, entries);
        } catch {
            return undefined;
        }
        const found = entries.find((entry) => typeof entry?.url === 'string' && entry.url.includes('token='));
        return found?.url;
    }

    function refreshCookie() {
        return new Promise((resolve) => {
            let target;
            try {
                const raw = launchUrl('/');
                if (raw === undefined) {
                    log('Host 未提供带令牌的入口 URL（可能是新版认证插件未加载）');
                    resolve(false);
                    return;
                }
                target = new URL(raw);
            } catch (error) {
                log(`取登录地址失败：${error instanceof Error ? error.message : String(error)}`);
                resolve(false);
                return;
            }
            const request = http.request({
                host: target.hostname,
                port: target.port || 80,
                path: `${target.pathname}${target.search}`,
                method: 'GET'
            }, (response) => {
                const cookies = response.headers['set-cookie'];
                state.lastMintStatus = response.statusCode ?? 0;
                response.resume();
                response.on('end', () => {
                    if (Array.isArray(cookies) && cookies.length > 0) {
                        browserCookie = cookies.map((entry) => entry.split(';')[0]).join('; ');
                        state.browserCookieLength = browserCookie.length;
                        log('已取得 DSH 会话 Cookie');
                        resolve(true);
                    } else {
                        log(`登录地址没有返回 Cookie（HTTP ${response.statusCode}）`);
                        resolve(false);
                    }
                });
            });
            request.on('error', (error) => {
                log(`登录请求失败：${error.message}`);
                resolve(false);
            });
            request.end();
        });
    }

    /**
     * The Remote stream multiplexer (`/api/remote.mux`) only admits an API operator, and that
     * credential is bound to one peer: `/connect` mints a peer, and the peer is released when its
     * mux socket closes. Reusing an old cookie therefore answers 401, so mint a fresh one for every
     * mux upgrade.
     * @returns the cookie pair to send, or '' when the exchange failed.
     */
    function connectApiCookie() {
        state.mintAttempts += 1;
        return new Promise((resolve) => {
            let target;
            try {
                const raw = launchUrl('/');
                if (raw === undefined) {
                    log('Host 未提供带令牌的入口 URL，无法换取操作员凭据');
                    resolve('');
                    return;
                }
                const token = new URL(raw).searchParams.get('token');
                if (token === null) {
                    log('入口 URL 中没有 token 参数');
                    resolve('');
                    return;
                }
                target = new URL(`${origin.origin}/connect`);
                target.searchParams.set('token', token);
            } catch (error) {
                log(`取操作员地址失败：${error instanceof Error ? error.message : String(error)}`);
                resolve('');
                return;
            }
            target.searchParams.set('interactions', 'answer');
            const request = http.request({
                host: target.hostname,
                port: target.port || 80,
                path: `${target.pathname}${target.search}`,
                method: 'GET'
            }, (response) => {
                const cookies = response.headers['set-cookie'];
                state.lastMintStatus = response.statusCode ?? 0;
                response.resume();
                response.on('end', () => {
                    if (Array.isArray(cookies) && cookies.length > 0) {
                        apiCookie = cookies.map((entry) => entry.split(';')[0]).join('; ');
                        state.mintOk += 1;
                        state.apiCookieLength = apiCookie.length;
                        log('已签发 Remote 操作员凭据');
                        resolve(apiCookie);
                    } else {
                        log(`操作员地址没有返回凭据（HTTP ${response.statusCode}）`);
                        resolve('');
                    }
                });
            });
            request.on('error', (error) => {
                log(`操作员请求失败：${error.message}`);
                resolve('');
            });
            request.end();
        });
    }

    // ------------------------------------------------------------ loopback proxy

    function cookieHeader(clientCookie, pathname, override) {
        const credential = override !== undefined
            ? override
            : (pathname.startsWith('/api/remote.mux') && apiCookie !== '' ? apiCookie : browserCookie);
        if (credential === '') return clientCookie ?? '';
        return clientCookie ? `${credential}; ${clientCookie}` : credential;
    }

    function proxyHeaders(headers, keepUpgrade = false, cookieOverride) {
        const pathname = new URL(headers.__path ?? '/', 'http://proxy.invalid').pathname;
        const out = {};
        for (const [key, value] of Object.entries(headers)) {
            const lower = key.toLowerCase();
            if (key === '__path') continue;
            if (HOP_BY_HOP.has(lower)) {
                // An upgrade request must keep these two, or the upstream sees a plain GET.
                if (keepUpgrade && (lower === 'connection' || lower === 'upgrade')) {
                    out[key] = value;
                }
                continue;
            }
            out[key] = value;
        }
        out.host = origin.host;
        out.origin = origin.origin;
        out.referer = `${origin.origin}/`;
        out.cookie = cookieHeader(headers.cookie, pathname, cookieOverride);
        return out;
    }

    /** @returns true when the request was answered here and must not be proxied. */
    /**
     * A browser that arrives without the key gets a form instead of a bare 403: typing the
     * passphrase once appends ?k= and the normal exchange sets the cookie.
     */
    function needKeyPage(req, res, message) {
        if (!String(req.headers.accept ?? '').includes('text/html')) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end(`${message}\n`);
            return;
        }
        const safe = String(message).replace(/[&<>"]/gu, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>需要访问口令</title>
<style>body{font:15px/1.6 -apple-system,"Segoe UI",sans-serif;background:#0b0f14;color:#e6edf3;max-width:520px;margin:0 auto;padding:32px 20px}
h1{font-size:18px;margin:0 0 8px}p{color:#9aa8b8;font-size:13px;margin:0 0 18px}
form{display:flex;gap:8px}input{flex:1;padding:11px 13px;border-radius:9px;border:1px solid #263241;background:#121922;color:#e6edf3;font-size:15px}
button{padding:11px 18px;border:0;border-radius:9px;background:#4c8dff;color:#fff;font-size:15px}</style></head>
<body><h1>需要访问口令</h1><p>${safe}</p>
<form method="get"><input name="k" autofocus autocomplete="off" inputmode="text" placeholder="访问口令"><button>进入</button></form>
</body></html>`);
    }
    /** Compares a browser Origin header's host with the Host the client actually used. */
    function originMatchesHost(req) {
        const origin = req.headers.origin;
        if (origin === undefined) {
            return true;
        }
        try {
            return new URL(origin).host === req.headers.host;
        } catch {
            return false;
        }
    }
    function gate(req, res) {
        if (accessKey === '') return false;
        const url = new URL(req.url ?? '/', 'http://proxy.invalid');
        const provided = url.searchParams.get('k');
        if (provided !== null) {
            if (provided !== accessKey) {
                needKeyPage(req, res, '口令不正确，请重新输入这台电脑的访问口令。');
                return true;
            }
            url.searchParams.delete('k');
            res.writeHead(303, {
                'cache-control': 'no-store',
                'location': `${url.pathname}${url.search}`,
                'set-cookie': `${ACCESS_COOKIE}=${accessKey}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`
            });
            res.end();
            return true;
        }
        const cookie = req.headers.cookie ?? '';
        for (const segment of cookie.split(';')) {
            const at = segment.indexOf('=');
            if (at < 0) continue;
            if (segment.slice(0, at).trim() === ACCESS_COOKIE && segment.slice(at + 1).trim() === accessKey) {
                return false;
            }
        }
        needKeyPage(req, res, '这台电脑要求访问口令；输入一次后会记住一年。');
        return true;
    }

    /**
     * Ask the Host's Connection layer whether this request may proceed. That layer owns the
     * Host/Origin fence and the peer registry; a plugin route must not decide authorization on its
     * own. Returns 403 for an untrusted authority, 401 when no peer is attached, undefined when
     * admitted, and undefined when the Host is too old to expose the fence.
     */
    function hostAdmission(req) {
        const connection = ctx.connection;
        if (connection === undefined || typeof connection.requestRejection !== 'function') {
            return undefined;
        }
        try {
            return connection.requestRejection({ headers: req.headers });
        } catch {
            return undefined;
        }
    }

    /**
     * Writes must be same-origin JSON. A cross-site page can still POST a simple request here
     * (text/plain, no preflight), so authorization alone is not enough: without this a random web
     * page could repoint the relay or set an access key it knows.
     */
    function sameOriginJson(req) {
        const type = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!type.includes('application/json')) {
            return false;
        }
        const origin = req.headers.origin;
        if (origin === undefined) {
            return true; // non-browser clients carry no Origin; admission still applies below
        }
        const host = req.headers.host;
        return host !== undefined && origin === `http://${host}`;
    }

    /** Rejects a write that the Host fence or the same-origin rule refuses. */
    function rejectWrite(req, res, rejection) {
        // Only the Host's own fence is a hard stop here. A 401 means "no browser peer on this
        // hop" — remote clients reach this route through our proxy, so authorization is the
        // access key below, not a peer. Rejecting before reading the body also resets the
        // connection, which surfaces as a 502 through nginx.
        if (rejection === 403) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end('forbidden: the host does not trust this authority\n');
            return true;
        }
        if (!sameOriginJson(req)) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end('forbidden: writes must be same-origin JSON\n');
            return true;
        }
        return false;
    }
    // ------------------------------------------------------------ settings page

    function sendJson(res, status, value) {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(value));
    }

    /** Local loopback is the owner; remote callers must present the phone access key. */
    function routeAllowed(req) {
        const remote = req.socket.remoteAddress ?? '';
        if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') return true;
        if (accessKey === '') return false;
        const reqUrl = new URL(req.url ?? '/', 'http://bridge.invalid');
        if (reqUrl.searchParams.get('k') === accessKey) return true;
        for (const segment of (req.headers.cookie ?? '').split(';')) {
            const at = segment.indexOf('=');
            if (at < 0) continue;
            if (segment.slice(0, at).trim() === ACCESS_COOKIE && segment.slice(at + 1).trim() === accessKey) return true;
        }
        return false;
    }

    function renderSettingsPage() {
        const safe = (value) => String(value ?? '').replace(/[&<>"]/g, (c) => (
            { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>手机中转设置</title>
<style>body{font:15px/1.6 -apple-system,"Segoe UI",sans-serif;background:#0b0f14;color:#e6edf3;max-width:640px;margin:0 auto;padding:24px}
h1{font-size:18px;margin:0 0 6px}p.hint{color:#9aa8b8;font-size:13px;margin:0 0 18px}
label{display:block;font-size:13px;color:#9aa8b8;margin:16px 0 6px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #263241;background:#121922;color:#e6edf3;font-size:14px}
button{margin-top:20px;padding:10px 18px;border:0;border-radius:8px;background:#4c8dff;color:#fff;font-size:14px;cursor:pointer}
button:disabled{opacity:.55}#msg{margin-top:14px;font-size:13px;color:#9aa8b8;white-space:pre-wrap}
.row{display:flex;gap:8px;align-items:center}.row input{flex:1;min-width:0}
button.ghost{margin:0;padding:9px 14px;background:transparent;border:1px solid #263241;color:#e6edf3;flex:0 0 auto}
.link{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
#copyMsg{margin-top:6px;font-size:12px;color:#9aa8b8}code{background:#121922;padding:2px 6px;border-radius:6px}</style>
</head><body>
<h1>手机中转</h1>
<p class="hint">保存后立即用新地址重连，不需要重启 DSH。本机 DSH 端口 <code>${origin.port || 80}</code>。</p>
<label>中转地址 relayUrl</label><input id="f-url" value="${safe(relayUrl)}" placeholder="wss://dsh.example.com/tunnel">
<label>共享令牌 relayToken（与容器 RELAY_TOKEN 一致，≥16 字符）</label><input id="f-token" value="${safe(relayToken)}">
<label>手机访问口令 accessKey（地址里的 ?k=）</label>
<div class="row"><input id="f-key" value="${safe(accessKey)}" placeholder="点右侧「生成」，或自己输入"><button type="button" class="ghost" id="gen">生成</button></div>
<label>主机标识 relayHost（同一中转下唯一，如 pc1 / pc2）</label><input id="f-host" value="${safe(relayHost)}" placeholder="pc1">
<div class="row"><button id="save">保存并重连</button></div>
<div id="msg"></div>
<label>手机访问链接（保存后即可用，复制到手机浏览器或添加到主屏幕）</label>
<div class="row"><input id="f-phone" class="link" readonly><button type="button" class="ghost" id="copy">复制</button></div>
<div id="copyMsg"></div>
<script>
const urlInput = document.getElementById('f-url');
const keyInput = document.getElementById('f-key');
const hostInput = document.getElementById('f-host');
const phoneInput = document.getElementById('f-phone');
const copyMsg = document.getElementById('copyMsg');
const msg = document.getElementById('msg');

function randomKey() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let s = btoa(String.fromCharCode.apply(null, bytes));
  return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function phoneUrl() {
  try {
    const host = new URL(urlInput.value.trim()).host;
    const parts = [];
    const h = hostInput.value.trim();
    const k = keyInput.value.trim();
    if (h) parts.push('h=' + encodeURIComponent(h));
    if (k) parts.push('k=' + encodeURIComponent(k));
    return 'https://' + host + '/' + (parts.length ? '?' + parts.join('&') : '');
  } catch (error) {
    return '';
  }
}
function refresh() {
  const value = phoneUrl();
  phoneInput.value = value === '' ? '先把中转地址填好（形如 wss://域名/tunnel）' : value;
}
[urlInput, keyInput, hostInput].forEach((el) => {
  el.addEventListener('input', refresh);
  el.addEventListener('change', refresh);
});
document.getElementById('gen').onclick = () => {
  keyInput.value = randomKey();
  refresh();
};
document.getElementById('copy').onclick = async () => {
  if (phoneInput.value.indexOf('https://') !== 0) return;
  try {
    await navigator.clipboard.writeText(phoneInput.value);
  } catch (error) {
    phoneInput.select();
    document.execCommand('copy');
  }
  copyMsg.textContent = '已复制，可直接粘到手机浏览器';
  setTimeout(() => { copyMsg.textContent = ''; }, 2000);
};
refresh();
document.getElementById('save').onclick = async () => {
  msg.textContent = '保存中…';
  try {
    const response = await fetch('/__relay/config', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ relayUrl: urlInput.value.trim(), relayToken: document.getElementById('f-token').value.trim(), accessKey: keyInput.value.trim(), relayHost: hostInput.value.trim() }),
    });
    const data = await response.json();
    msg.textContent = response.ok ? '已保存：隧道正在用新地址重连。' : ('保存失败：' + (data.error || response.status));
  } catch (error) { msg.textContent = '保存失败：' + error.message; }
};
</script></body></html>`;
    }
    function pageRoute(req, res) {
        if (hostAdmission(req) === 403) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end('forbidden\n');
            return;
        }
        if (!routeAllowed(req)) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('forbidden\n');
            return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(renderSettingsPage());
    }

    async function configRoute(req, res) {
        const rejection = hostAdmission(req);
        if (rejection === 403) {
            sendJson(res, 403, { error: 'forbidden' });
            return;
        }
        if (!routeAllowed(req)) {
            sendJson(res, 403, { error: 'forbidden' });
            return;
        }
        if (req.method === 'GET') {
            sendJson(res, 200, {
                relayUrl, relayToken, accessKey, relayHost,
                connected: ws !== undefined && ws.readyState === 1,
                origin: origin.origin,
                state
            });
            return;
        }
        if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'method not allowed' });
            return;
        }
        if (rejectWrite(req, res, rejection)) {
            return;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            size += chunk.length;
            if (size > 64 * 1024) {
                sendJson(res, 413, { error: 'request too large' });
                return;
            }
            chunks.push(chunk);
        }
        let body;
        try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
            sendJson(res, 400, { error: 'invalid JSON' });
            return;
        }
        const nextUrl = String(body.relayUrl ?? '').trim();
        const nextToken = String(body.relayToken ?? '').trim();
        const nextKey = String(body.accessKey ?? '').trim();
        const nextHost = String(body.relayHost ?? 'pc1').trim().toLowerCase();
        if (!/^[a-z0-9-]{1,32}$/u.test(nextHost)) {
            sendJson(res, 400, { error: 'relayHost 只能用小写字母、数字、短横线，1-32 位' });
            return;
        }
        if (!/^wss?:\/\/[^\s]+$/u.test(nextUrl)) {
            sendJson(res, 400, { error: 'relayUrl 必须以 wss:// 开头' });
            return;
        }
        if (nextToken.length < 16) {
            sendJson(res, 400, { error: 'relayToken 至少 16 个字符' });
            return;
        }
        relayUrl = nextUrl;
        relayToken = nextToken;
        accessKey = nextKey;
        relayHost = nextHost;
        try {
            fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
            fs.writeFileSync(settingsFile, `${JSON.stringify({
                relayUrl, relayToken, accessKey, relayHost, savedAt: new Date().toISOString()
            }, null, 2)}\n`);
        } catch (error) {
            sendJson(res, 500, { error: `写入 ${settingsFile} 失败：${error instanceof Error ? error.message : String(error)}` });
            return;
        }
        log(`设置已更新：${relayUrl}`);
        sendJson(res, 200, { ok: true, relayUrl });
        // A remote save arrives through the very tunnel this call replaces: closing it before the
        // response drains makes nginx report "upstream prematurely closed connection" (502).
        res.once('finish', () => setTimeout(reconnect, 250));
    }

    function reconnect() {
        connectGeneration += 1;
        if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
        }
        const previous = ws;
        ws = undefined;
        try { previous?.close(); } catch { /* already closed */ }
        closeAllStreams();
        connect();
    }

    const routeDisposers = [];
    try {
        routeDisposers.push(ctx.webServer.register({ kind: 'exact', path: '/__relay', auth: 'anonymous', handler: pageRoute }));
        routeDisposers.push(ctx.webServer.register({
            kind: 'exact',
            path: '/__relay/config',
            auth: 'anonymous',
            // Never let a handler rejection escape: the Host answers 400 for it, but a rejected
            // promise here once took the whole app down.
            handler: (req, res) => {
                void configRoute(req, res).catch((error) => {
                    log(`设置接口异常：${error instanceof Error ? error.message : String(error)}`);
                    try {
                        sendJson(res, 500, { error: 'internal error' });
                    } catch { /* response already sent */ }
                });
            }
        }));
        log('设置页已注册：/__relay');
    } catch (error) {
        log(`注册设置页失败：${error instanceof Error ? error.message : String(error)}`);
    }

    function forward(req, res, retried = false) {
        // A write from another site must never reach the settings route. Checked before proxying
        // because the forwarded request carries our upstream Origin, not the browser's.
        const requestPath = new URL(req.url ?? '/', 'http://proxy.invalid').pathname;
        if (req.method === 'POST' && requestPath.startsWith('/__relay') && !originMatchesHost(req)) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end("forbidden: writes must come from the page's own origin\n");
            return;
        }
        if (requestPath === '/__relay/state') {
            if (gate(req, res)) return;
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ ...state, origin: origin.origin, proxyPort, relay: relayUrl }, null, 2));
            return;
        }
        if (gate(req, res)) return;

        const upstream = http.request({
            host: origin.hostname,
            port: origin.port || 80,
            method: req.method,
            path: req.url,
            headers: proxyHeaders({ ...req.headers, __path: req.url })
        }, (response) => {
            if (response.statusCode === 401 && !retried) {
                // The cookie expired or the process restarted: re-authenticate and retry once.
                response.resume();
                void refreshCookie().then(connectApiCookie).then((minted) => {
                    if (minted !== '') forward(req, res, true);
                    else {
                        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
                        res.end('无法向 DSH 换发登录凭据。\n');
                    }
                });
                return;
            }
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
        });

        upstream.on('error', (error) => {
            if (!res.headersSent) {
                res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            }
            res.end(`插件转发失败：${error.message}\n`);
        });
        req.pipe(upstream);
    }

    function upgradeAllowed(req) {
        if (accessKey === '') return true;
        const cookie = req.headers.cookie ?? '';
        for (const segment of cookie.split(';')) {
            const at = segment.indexOf('=');
            if (at < 0) continue;
            if (segment.slice(0, at).trim() === ACCESS_COOKIE && segment.slice(at + 1).trim() === accessKey) {
                return true;
            }
        }
        return false;
    }

    function upgrade(req, socket, head) {
        if (!upgradeAllowed(req)) {
            socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
            return;
        }
        const pathname = new URL(req.url ?? '/', 'http://proxy.invalid').pathname;
        // A Remote mux connection needs its own freshly minted operator peer; see connectApiCookie.
        const isMux = pathname.startsWith('/api/remote.mux');
        if (isMux) state.muxUpgrades += 1;
        const prepared = isMux ? connectApiCookie() : Promise.resolve('');
        void prepared.then((minted) => {
            if (socket.destroyed) return;
            const override = minted === '' ? undefined : minted;
            if (isMux && override !== undefined) state.muxWithFreshCookie += 1;
            const upstream = net.connect(Number(origin.port || 80), origin.hostname, () => {
                const lines = [`GET ${req.url} HTTP/1.1`];
                for (const [key, value] of Object.entries(
                    proxyHeaders({ ...req.headers, __path: req.url }, true, override))) {
                    if (Array.isArray(value)) {
                        for (const item of value) lines.push(`${key}: ${item}`);
                    } else {
                        lines.push(`${key}: ${value}`);
                    }
                }
                upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
                if (head?.length) upstream.write(head);
                socket.pipe(upstream).pipe(socket);
            });
            upstream.on('error', () => socket.destroy());
            socket.on('error', () => upstream.destroy());
        });
    }

    // ------------------------------------------------------------ tunnel client

    function frame(type, id, payload) {
        const head = Buffer.alloc(5);
        head[0] = type;
        head.writeUInt32BE(id, 1);
        return payload ? Buffer.concat([head, payload]) : head;
    }

    function closeAllStreams() {
        for (const socket of streams.values()) socket.destroy();
        streams.clear();
    }

    function handleFrame(message) {
        if (message.length < 5) return;
        const type = message[0];
        const id = message.readUInt32BE(1);
        const payload = message.subarray(5);

        if (type === OPEN) {
            const socket = net.connect(proxyPort, '127.0.0.1');
            socket.setNoDelay(true);
            streams.set(id, socket);
            socket.on('data', (chunk) => {
                for (let at = 0; at < chunk.length; at += MAX_FRAME) {
                    ws?.send(frame(DATA, id, chunk.subarray(at, at + MAX_FRAME)));
                }
            });
            socket.on('close', () => {
                if (!streams.has(id)) return;
                streams.delete(id);
                ws?.send(frame(CLOSE, id));
            });
            socket.on('error', () => socket.destroy());
            return;
        }

        const socket = streams.get(id);
        if (socket === undefined) return;
        if (type === DATA) socket.write(payload);
        if (type === CLOSE) {
            streams.delete(id);
            socket.end();
        }
    }

    function connect() {
        if (disposed) return;
        if (relayUrl === '' || relayToken === '') {
            log('未配置中转地址/令牌，暂不连接隧道');
            return;
        }
        // Every socket owns a generation: a superseded socket must never schedule another connect,
        // or each reconnect doubles the connection count (the storm that took the app down once).
        const generation = ++connectGeneration;
        if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
        }
        let url;
        try {
            url = new URL(relayUrl);
        } catch (error) {
            log(`relayUrl 无效：${error instanceof Error ? error.message : String(error)}`);
            return;
        }
        url.searchParams.set('token', relayToken);
        url.searchParams.set('host', relayHost);
        let socket;
        try {
            socket = new WebSocket(url);
        } catch (error) {
            log(`建立隧道失败：${error instanceof Error ? error.message : String(error)}`);
            scheduleRetry();
            return;
        }
        ws = socket;
        socket.binaryType = 'arraybuffer';

        socket.addEventListener('open', () => {
            if (generation !== connectGeneration) return;
            log(`已连接中转 ${url.origin}`);
        });
        socket.addEventListener('message', (event) => {
            if (generation !== connectGeneration) return;
            if (typeof event.data === 'string') return;
            handleFrame(Buffer.from(event.data));
        });
        socket.addEventListener('close', () => {
            if (generation !== connectGeneration) return;
            ws = undefined;
            closeAllStreams();
            log('隧道已断开，5 秒后重连');
            scheduleRetry();
        });
        socket.addEventListener('error', () => {
            try { socket.close(); } catch { /* already closed */ }
        });
    }

    function scheduleRetry() {
        if (disposed) return;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
            retryTimer = undefined;
            connect();
        }, 5000);
    }

    const server = http.createServer((req, res) => forward(req, res));
    server.on('upgrade', upgrade);
    server.headersTimeout = 0;
    server.requestTimeout = 0;
    server.keepAliveTimeout = 120_000;

    // ------------------------------------------------------------ lifecycle

    ctx.effect(() => {
        server.listen(0, '127.0.0.1', () => {
            proxyPort = server.address().port;
            log(`本地代理 127.0.0.1:${proxyPort}`);
            void refreshCookie().then(connectApiCookie).then(() => connect());
        });

        return async () => {
            disposed = true;
            if (retryTimer !== undefined) clearTimeout(retryTimer);
            for (const dispose of routeDisposers) {
                try { dispose(); } catch { /* already removed */ }
            }
            try { ws?.close(); } catch { /* already closed */ }
            closeAllStreams();
            await new Promise((resolve) => server.close(resolve));
        };
    });
}
