import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DEFAULT_ASSET_CACHE_MAX_BYTES,
  GameAssetCache,
  clientAcceptsGzip,
  isCompressibleAsset,
} from './asset-cache.mjs';
import { buildBrowserVendorBundle } from './runtime-loader.mjs';
import { ScriptUpdater } from './script-updater.mjs';
import { parseTagged, stringifyTagged } from './serializer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_WEB_DIST_DIR = path.resolve(__dirname, '../web/dist');
const MAX_BODY_BYTES = 20 * 1024 * 1024;
/** 单连接 WebSocket 发送缓冲背压阈值（超过则跳过周期性快照/心跳推送，防止慢速隧道积压旧帧） */
const WS_BACKPRESSURE_LIMIT_BYTES = 256 * 1024;
const CHROME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TAKEOVER_PASSWORD_PROXY_TOKEN = '__CLI_PASSWORD_PROXY__';
const TAKEOVER_LOGIN_SENTINEL = '__TL_TAKEOVER_LOGIN__';
const UPSTREAM_FETCH_TIMEOUT_MS = 15000;
const PLAY_HTML_CACHE_TTL_MS = 15000;
const MAX_PENDING_PROXY_MESSAGES = 256;
const DEFAULT_GAME_SERVER_URL = 'https://gjtl.jayczee.top';
/** CLI 管理端自有 `/api/*` 保留路由前缀（排除后其余同源 `/api/*` 请求在弹窗接管下均归属上游游戏服务端接口） */
const CLI_RESERVED_API_PREFIX_RE =
  /^\/api\/(?:accounts|script|item-catalog|matrix|ws|play-assets|play-api|play-proxy|play-ws)(?:\/|\?|#|$)/;
/** 弹窗接管游戏 HTTP 接口代理允许透传的请求方法集合 */
const GAME_API_ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

const GAME_ASSET_PREFIXES = [
  '/appearance/',
  '/gems/',
  '/skill-hits/',
  '/fonts/',
  '/battlefield/',
  '/src/',
  '/models/',
  '/audio/',
  '/assets/',
  '/maps/',
  '/online-lottery/',
];

const GAME_ASSET_EXACT_PATHS = new Set([
  '/art-manifest.json',
  '/favicon.png',
  '/favicon.ico',
]);

const GAME_ASSET_EXT_RE =
  /\.(?:avif|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|otf|eot|css|m?js|json|mp3|wav|ogg|glb|wasm|gz)$/i;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
  '.map': 'application/json; charset=utf-8',
};

const FALLBACK_NOT_BUILT_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>TL挂机助手 CLI 后端服务</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1016; color: #e8dec5; display: grid; place-items: center; min-height: 100vh; }
    main { max-width: 560px; padding: 32px; background: #151a24; border: 1px solid #3c3322; border-radius: 10px; line-height: 1.7; }
    h1 { margin: 0 0 12px; font-size: 20px; color: #f0d684; }
    code { background: #0d1016; padding: 2px 6px; border-radius: 4px; color: #ffd54f; }
    ul { padding-left: 20px; }
  </style>
</head>
<body>
  <main>
    <h1>TL挂机助手 CLI 后端已就绪</h1>
    <p>当前尚未检测到前端静态构建产物（<code>cli/web/dist/index.html</code>），但后端 REST API、实时流与原版配置脚本均可正常使用：</p>
    <ul>
      <li>REST 接口：<code>GET /api/accounts</code></li>
      <li>实时推送流：<code>WS /api/ws</code></li>
      <li>浏览器配置内核：<code>GET /vendor/tl-autopilot-browser.js</code></li>
    </ul>
    <p>请在 <code>cli/</code> 目录下执行 <code>npm run build:web</code> 构建控制台界面，或启动 Vite 开发服务。</p>
  </main>
</body>
</html>`;

/**
 * 发送标准 JSON 响应。
 *
 * @param {http.ServerResponse} res HTTP 响应对象
 * @param {number} statusCode 状态码
 * @param {unknown} payload JSON 响应负载
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 发送支持按需 Gzip 压缩的 JSON 响应（供全服图鉴等大体积快照使用，显著减少传输带宽）。
 *
 * @param {http.IncomingMessage} req HTTP 请求对象
 * @param {http.ServerResponse} res HTTP 响应对象
 * @param {number} statusCode 状态码
 * @param {unknown} payload JSON 响应负载
 */
function sendJsonCompressed(req, res, statusCode, payload) {
  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  if (bodyBuf.length >= 2048 && clientAcceptsGzip(req?.headers)) {
    const gzipped = zlib.gzipSync(bodyBuf, { level: zlib.constants.Z_BEST_SPEED });
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      'Content-Length': String(gzipped.length),
      Vary: 'Accept-Encoding',
    });
    res.end(gzipped);
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(bodyBuf.length),
  });
  res.end(bodyBuf);
}

/**
 * 读取原始二进制请求体（带大小上限保护，供上游游戏 HTTP 接口透明转发使用）。
 *
 * @param {http.IncomingMessage} req HTTP 请求对象
 * @returns {Promise<Buffer>} 完整请求体字节缓冲
 */
function readRawRequestBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体超过允许大小上限');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0)));
    req.on('error', (err) => reject(err));
  });
}

/**
 * 读取可选 JSON 或纯文本请求体（兼容空体与 navigator.sendBeacon 的 text/plain 负载）。
 *
 * @param {http.IncomingMessage} req HTTP 请求对象
 * @returns {Promise<object>} 解析后的对象
 */
function readOptionalJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体超过允许大小上限');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return resolve(parsed);
        }
        return resolve({ reason: String(parsed ?? '') });
      } catch {
        return resolve({ reason: text });
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * 判断 WebSocket 关闭码是否可安全主动发送（排除 1005/1006/1015 等协议保留状态码）。
 *
 * @param {number} code WebSocket 关闭状态码
 * @returns {boolean} 是否可传入 ws.close(code)
 */
function isValidWsCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code === 1000) return true;
  if (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

/**
 * 安全关闭 WebSocket 连接，规避非法 close code 或超长 reason 导致抛出异常。
 *
 * @param {import('ws').WebSocket} ws 目标连接
 * @param {number} [code] 原始关闭码
 * @param {string} [reason=''] 关闭说明
 */
function safeCloseWs(ws, code, reason = '') {
  if (!ws || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) return;
  try {
    if (isValidWsCloseCode(code)) {
      let reasonText = typeof reason === 'string' ? reason : '';
      if (Buffer.byteLength(reasonText, 'utf8') > 120) {
        reasonText = Buffer.from(reasonText, 'utf8').subarray(0, 120).toString('utf8');
      }
      ws.close(code, reasonText);
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // 忽略终止异常
    }
  }
}

/**
 * 转义内联 `<script>` 中的 JSON 字符串，防止 `</script>` 注入。
 *
 * @param {unknown} value 待序列化值
 * @returns {string} 安全 JSON 文本
 */
function safeJsonForInlineScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 对 HTML 文本做基础实体转义。
 *
 * @param {string} text 原始文本
 * @returns {string} 转义后的安全 HTML 文本
 */
function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 生成深色风格的弹窗接管友好提示页（用于票据失效或上游拉取异常）。
 *
 * @param {string} title 标题文案
 * @param {string} description 详细提示文案
 * @returns {string} 完整 HTML 页面
 */
function buildTakeoverErrorHtml(title, description) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0d1016; color: #e8dec5; display: grid; place-items: center; min-height: 100vh; }
    main { max-width: 460px; padding: 28px 30px; background: #151a24; border: 1px solid #3c3322; border-radius: 10px; line-height: 1.7; text-align: center; }
    h1 { margin: 0 0 12px; font-size: 19px; color: #f0d684; }
    p { margin: 0 0 20px; color: #c7bda6; font-size: 14px; }
    button { background: #c59b43; color: #12151d; border: none; border-radius: 6px; padding: 8px 20px; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #d9b056; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(description)}</p>
    <button type="button" onclick="window.close()">关闭窗口</button>
  </main>
</body>
</html>`;
}

/**
 * 生成指定账号专属的接管票据 Cookie 名称（仅含 ASCII 安全字符，供弹窗 F5 刷新在已清理 URL 查询串后鉴权）。
 *
 * @param {string} accountId 账号 ID
 * @returns {string} Cookie 键名
 */
function getTakeoverCookieName(accountId) {
  const hex = Buffer.from(String(accountId || ''), 'utf8').toString('hex').slice(0, 32);
  return `tl_tk_${hex || 'default'}`;
}

/**
 * 从 HTTP Cookie 请求头中提取指定键的值。
 *
 * @param {string | undefined} cookieHeader 原始 Cookie 请求头
 * @param {string} targetName 目标 Cookie 名
 * @returns {string} 解码后的 Cookie 值（不存在时返回空字符串）
 */
function readCookieValue(cookieHeader, targetName) {
  if (!cookieHeader || typeof cookieHeader !== 'string' || !targetName) return '';
  const pairs = cookieHeader.split(';');
  for (const rawPair of pairs) {
    const eqIdx = rawPair.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = rawPair.slice(0, eqIdx).trim();
    if (key !== targetName) continue;
    const rawVal = rawPair.slice(eqIdx + 1).trim();
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return '';
}

/**
 * 从 URL 查询参数（优先 `tk`，兼容 `ticket`）或同路径 HttpOnly Cookie 中提取弹窗接管票据。
 *
 * @param {URLSearchParams} searchParams 查询参数对象
 * @param {http.IncomingMessage | undefined} req HTTP 请求对象
 * @param {string} accountId 账号 ID
 * @returns {string} 提取到的票据字符串
 */
function extractTakeoverTicket(searchParams, req, accountId) {
  const fromQuery = searchParams.get('tk') || searchParams.get('ticket');
  if (fromQuery) return fromQuery;
  return readCookieValue(req?.headers?.cookie, getTakeoverCookieName(accountId));
}

/**
 * 判断本地未命中的静态路径是否属于上游游戏客户端资源（纹理、图标、字体、脚本、样式或清单）。
 *
 * @param {string} decodedPath 已解码的请求路径
 * @returns {boolean} 是否应回源代理至游戏服务器
 */
function isProxyableGameAssetPath(decodedPath) {
  if (
    !decodedPath ||
    decodedPath === '/' ||
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.includes('://') ||
    decodedPath.split('/').some((seg) => seg === '..')
  ) {
    return false;
  }
  if (GAME_ASSET_EXACT_PATHS.has(decodedPath)) return true;
  if (GAME_ASSET_PREFIXES.some((prefix) => decodedPath.startsWith(prefix))) return true;
  return GAME_ASSET_EXT_RE.test(decodedPath);
}

/**
 * 根据区服源站生成确定性短哈希键，使同区服多账号共享同一浏览器静态缓存路径并杜绝任意源站 SSRF。
 *
 * @param {string} serverOrigin 规范化区服源站（如 https://gjtl.jayczee.top）
 * @returns {string} 16 位十六进制区服静态资源键
 */
export function getServerAssetKey(serverOrigin) {
  return crypto
    .createHash('sha256')
    .update(String(serverOrigin || '').replace(/\/+$/, ''))
    .digest('hex')
    .slice(0, 16);
}

/**
 * 从上游游戏首页 HTML 的 `<meta name="tlbb-static-cdn">` 中提取官方静态 CDN 源站地址。
 *
 * @param {string} rawHtml 上游原始 HTML
 * @param {string} fallbackOrigin 未配置 CDN 时的游戏服源站地址
 * @returns {string} 静态资源直连源站（无末尾斜杠）
 */
function extractStaticCdnOrigin(rawHtml, fallbackOrigin) {
  const html = String(rawHtml || '');
  const match =
    /<meta\b[^>]*\bname=["']tlbb-static-cdn["'][^>]*\bcontent=["']([^"']+)["']/i.exec(html) ||
    /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']tlbb-static-cdn["']/i.exec(html);
  if (match && match[1]) {
    try {
      const parsed = new URL(match[1].trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // 忽略异常 meta，回退至游戏服源站
    }
  }
  return String(fallbackOrigin || '').replace(/\/+$/, '');
}

/**
 * 构造注入游戏首页 `<head>` 顶部的纯本地直连引导脚本：
 * 1. 预置免登会话并强制切至 `#/` 游戏主界面（规避登录页 OAuth 回调误判）；
 * 2. 将游戏内根路径静态资源重写至官方 CDN / 游戏服源站由本地浏览器直连加载（全账号共享同一份浏览器缓存、零服务器流量）；
 * 3. 将 `/ws` 直接重写至目标游戏服 `wss://.../ws` 由本地浏览器直连通信（零中转延迟），并在 token 轮换或关窗时异步通知控制端。
 *
 * @param {object} params 引导参数
 * @param {string} params.accountId 账号 ID
 * @param {string} params.ticket 接管票据
 * @param {string} params.username 登录用户名
 * @param {string} params.sessionToken 会话令牌或密码代理占位符
 * @param {string} params.label 账号备注名
 * @param {string} [params.proxyOrigin] 同源区服静态资源代理前缀（如 /api/play-assets/:serverKey）
 * @param {string} [params.apiProxyOrigin] 同源区服游戏动态 API 实时无缓存代理前缀（如 /api/play-api/:serverKey）
 * @param {string} [params.assetOrigin] 静态资源直连源站（优先官方 CDN）
 * @param {string} [params.directWsBaseUrl] 游戏服 WebSocket 直连地址（如 wss://gjtl.jayczee.top/ws）
 * @returns {string} `<script>` HTML 标签文本
 */
function buildTakeoverBootstrapScript({
  accountId,
  ticket,
  username,
  sessionToken,
  label,
  proxyOrigin = '',
  apiProxyOrigin = '',
  assetOrigin = '',
  directWsBaseUrl = '',
}) {
  const encodedId = encodeURIComponent(accountId);
  const titleText = `[接管中] ${label || username || accountId}`;
  const effectiveToken = sessionToken || TAKEOVER_PASSWORD_PROXY_TOKEN;
  const sessionPayload = {
    username: username || '',
    sessionToken: effectiveToken,
  };
  const credsPayload = { username: username || '' };
  const tabMetaPayload = { title: titleText };
  const cleanProxyOrigin = String(proxyOrigin || '').replace(/\/+$/, '');
  const cleanApiProxyOrigin = String(apiProxyOrigin || cleanProxyOrigin).replace(/\/+$/, '');
  const cleanAssetOrigin = String(assetOrigin || '').replace(/\/+$/, '');
  const cleanDirectWs =
    effectiveToken !== TAKEOVER_PASSWORD_PROXY_TOKEN ? String(directWsBaseUrl || '').trim() : '';

  return `<script data-tl-takeover-bootstrap="1">(function(){var titleText=${safeJsonForInlineScript(titleText)};var accountIdEnc=${safeJsonForInlineScript(encodedId)};var ticketVal=${safeJsonForInlineScript(ticket)};var usernameVal=${safeJsonForInlineScript(username || '')};var loginSentinel=${safeJsonForInlineScript(TAKEOVER_LOGIN_SENTINEL)};var initTokenVal=${safeJsonForInlineScript(effectiveToken)};var apiProxyOriginVal=${safeJsonForInlineScript(cleanApiProxyOrigin)};var assetOriginVal=${safeJsonForInlineScript(cleanAssetOrigin)};var directWsVal=${safeJsonForInlineScript(cleanDirectWs)};try{sessionStorage.setItem('game_session',${safeJsonForInlineScript(JSON.stringify(sessionPayload))});if(typeof sessionStorage.removeItem==='function'){sessionStorage.removeItem('account_logout_notice');}if(typeof localStorage.removeItem==='function'){localStorage.removeItem('tlbb-static-cache-enabled');}localStorage.setItem('game_creds',${safeJsonForInlineScript(JSON.stringify(credsPayload))});localStorage.setItem('tlbb_custom_tab_meta',${safeJsonForInlineScript(JSON.stringify(tabMetaPayload))});document.title=titleText;if(!window.location.hash||window.location.hash.indexOf('#/login')!==-1||window.location.search){if(window.history&&typeof window.history.replaceState==='function'){window.history.replaceState(null,titleText,window.location.pathname+'#/');}else{window.location.hash='#/';}}}catch(e){}var assetPrefixRe=/^\\/(?:appearance|gems|skill-hits|fonts|battlefield|models|audio|assets|src|maps|online-lottery)\\//;var assetExactRe=/^\\/(?:art-manifest\\.json|favicon\\.png|favicon\\.ico)(?:\\?|#|$)/;var cliApiPrefixRe=/^\\/api\\/(?:accounts|script|item-catalog|matrix|ws|play-assets|play-api|play-proxy|play-ws)(?:\\/|\\?|#|$)/;function getSameOriginPath(raw){if(typeof raw!=='string'||!raw)return null;if(raw.charAt(0)==='/'&&raw.charAt(1)!=='/')return raw;if(raw.indexOf('://')!==-1){try{var curOrigin=window.location.origin||(window.location.protocol+'//'+window.location.host);var u=new URL(raw,window.location.href);if(u.origin===curOrigin)return u.pathname+u.search+u.hash;}catch(e){}}return null;}function rewriteAssetUrl(raw){if(typeof raw!=='string'||!assetOriginVal)return raw;var samePath=getSameOriginPath(raw);if(!samePath)return raw;if(assetPrefixRe.test(samePath)||assetExactRe.test(samePath)){return assetOriginVal+samePath;}return raw;}function resolveRequestTarget(raw){if(typeof raw!=='string')return{url:raw,isGameApi:false};var samePath=getSameOriginPath(raw);if(samePath&&apiProxyOriginVal&&samePath.indexOf('/api/')===0&&!cliApiPrefixRe.test(samePath)){return{url:apiProxyOriginVal+samePath,isGameApi:true};}return{url:rewriteAssetUrl(raw),isGameApi:false};}function rebuildRequest(reqObj,nextUrl,overrideInit){if(typeof Request==='undefined')return nextUrl;var absUrl=nextUrl.charAt(0)==='/'?new URL(nextUrl,window.location.href).toString():nextUrl;var rInit={method:reqObj.method,headers:reqObj.headers,credentials:reqObj.credentials,cache:reqObj.cache,redirect:reqObj.redirect,referrer:reqObj.referrer,referrerPolicy:reqObj.referrerPolicy,integrity:reqObj.integrity,keepalive:reqObj.keepalive,signal:reqObj.signal};if(reqObj.mode&&reqObj.mode!=='navigate'){var isSameDest=getSameOriginPath(absUrl)!==null;if(isSameDest||reqObj.mode!=='same-origin')rInit.mode=reqObj.mode;}var m=String(reqObj.method||'GET').toUpperCase();if(m!=='GET'&&m!=='HEAD'&&reqObj.body!=null&&!(overrideInit&&'body' in overrideInit)){rInit.body=reqObj.body;rInit.duplex='half';}return new Request(absUrl,rInit);}if(assetOriginVal||apiProxyOriginVal){if(typeof window.fetch==='function'){var nativeFetch=window.fetch;window.fetch=function(input,init){var rawUrl=null;var isReqObj=false;if(typeof input==='string'){rawUrl=input;}else if(input&&typeof input==='object'){if(typeof Request!=='undefined'&&input instanceof Request){rawUrl=input.url;isReqObj=true;}else if((typeof URL!=='undefined'&&input instanceof URL)||(typeof input.href==='string'&&typeof input.pathname==='string')){rawUrl=input.href;}else if(typeof input.url==='string'&&typeof input.clone==='function'){rawUrl=input.url;isReqObj=true;}}if(rawUrl===null){return arguments.length>1?nativeFetch.call(this,input,init):nativeFetch.call(this,input);}var resolved=resolveRequestTarget(rawUrl);var nextInput=input;if(resolved.url!==rawUrl){nextInput=isReqObj?rebuildRequest(input,resolved.url,init):resolved.url;}if(resolved.isGameApi&&(!init||!init.cache)){var nextInit=init?Object.assign({},init,{cache:'no-store'}):{cache:'no-store'};return nativeFetch.call(this,nextInput,nextInit);}return arguments.length>1?nativeFetch.call(this,nextInput,init):nativeFetch.call(this,nextInput);};}if(typeof XMLHttpRequest!=='undefined'&&XMLHttpRequest.prototype&&typeof XMLHttpRequest.prototype.open==='function'){var nativeXhrOpen=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var args=Array.prototype.slice.call(arguments);if(typeof u==='string'){args[1]=resolveRequestTarget(u).url;}else if(u&&typeof u==='object'&&typeof u.href==='string'){args[1]=resolveRequestTarget(u.href).url;}return nativeXhrOpen.apply(this,args);};}}if(assetOriginVal){if(typeof Element!=='undefined'&&Element.prototype&&typeof Element.prototype.setAttribute==='function'){var nativeSetAttr=Element.prototype.setAttribute;Element.prototype.setAttribute=function(name,val){var nextVal=(name==='src'||name==='href')&&typeof val==='string'?rewriteAssetUrl(val):val;return nativeSetAttr.call(this,name,nextVal);};}function hookUrlProp(Ctor,prop){if(!Ctor||!Ctor.prototype)return;var desc=Object.getOwnPropertyDescriptor(Ctor.prototype,prop);if(desc&&typeof desc.set==='function'){try{Object.defineProperty(Ctor.prototype,prop,{configurable:true,enumerable:desc.enumerable,get:desc.get,set:function(v){return desc.set.call(this,typeof v==='string'?rewriteAssetUrl(v):v);}});}catch(e){}}}if(typeof HTMLImageElement!=='undefined')hookUrlProp(HTMLImageElement,'src');if(typeof HTMLMediaElement!=='undefined')hookUrlProp(HTMLMediaElement,'src');if(typeof HTMLScriptElement!=='undefined')hookUrlProp(HTMLScriptElement,'src');if(typeof HTMLSourceElement!=='undefined')hookUrlProp(HTMLSourceElement,'src');if(typeof HTMLLinkElement!=='undefined')hookUrlProp(HTMLLinkElement,'href');}if(typeof window.addEventListener==='function'){var hadPageHide=false;window.addEventListener('pagehide',function(){hadPageHide=true;try{if(typeof navigator!=='undefined'&&typeof navigator.sendBeacon==='function'){navigator.sendBeacon('/api/accounts/'+accountIdEnc+'/takeover/unload?tk='+encodeURIComponent(ticketVal),'pagehide');}}catch(e){}});window.addEventListener('pageshow',function(ev){if(!(hadPageHide||(ev&&ev.persisted)))return;hadPageHide=false;try{if(typeof window.fetch==='function'){window.fetch('/api/accounts/'+accountIdEnc+'/takeover/keepalive?tk='+encodeURIComponent(ticketVal),{method:'POST',keepalive:true}).catch(function(){});}}catch(e){}});}var NativeWebSocket=window.WebSocket;if(typeof NativeWebSocket!=='function')return;function rewriteWsUrl(rawUrl){try{var parsed=new URL(String(rawUrl),window.location.href);if(parsed.pathname==='/ws'){if(directWsVal){var directTarget=new URL(directWsVal);parsed.searchParams.forEach(function(val,key){if(key!=='tk'&&key!=='ticket')directTarget.searchParams.append(key,val);});return{url:directTarget.toString(),isGameWs:true};}var proto=window.location.protocol==='https:'?'wss:':'ws:';var proxyTarget=new URL(proto+'//'+window.location.host+'/api/play-ws/'+accountIdEnc);parsed.searchParams.forEach(function(val,key){if(key!=='tk'&&key!=='ticket')proxyTarget.searchParams.append(key,val);});proxyTarget.searchParams.set('tk',ticketVal);return{url:proxyTarget.toString(),isGameWs:true};}}catch(e){}return{url:rawUrl,isGameWs:false};}function ProxyWebSocket(url,protocols){var resolved=rewriteWsUrl(url);var rewritten=resolved.url;var sock=arguments.length>1?new NativeWebSocket(rewritten,protocols):new NativeWebSocket(rewritten);var isPrimaryGameWs=Boolean(resolved.isGameWs&&String(rewritten).indexOf('lane=')===-1);if(isPrimaryGameWs&&typeof sock.send==='function'){var rawSockSend=sock.send;sock.send=function(data){if(typeof data==='string'&&data.indexOf(loginSentinel)!==-1){try{var outPkt=JSON.parse(data);if(outPkt&&outPkt.type==='LOGIN'&&outPkt.payload&&outPkt.payload.password===loginSentinel){var nextOut=Object.assign({},outPkt,{payload:{username:usernameVal||outPkt.payload.username||'',password:'',sessionToken:initTokenVal}});return rawSockSend.call(this,JSON.stringify(nextOut));}}catch(e){}}return rawSockSend.apply(this,arguments);};}if(directWsVal&&isPrimaryGameWs&&typeof sock.addEventListener==='function'){var onAuthMsg=function(ev){if(!ev||typeof ev.data!=='string')return;if(ev.data.indexOf('LOGIN_RESPONSE')===-1&&ev.data.indexOf('RECONNECT_RESPONSE')===-1)return;try{var pkt=JSON.parse(ev.data);if(pkt&&(pkt.type==='LOGIN_RESPONSE'||pkt.type==='RECONNECT_RESPONSE')&&pkt.success!==false){var nextTok=pkt.data&&typeof pkt.data.sessionToken==='string'?pkt.data.sessionToken.trim():'';if(nextTok&&nextTok!==initTokenVal&&typeof window.fetch==='function'){initTokenVal=nextTok;window.fetch('/api/accounts/'+accountIdEnc+'/takeover/sync-token?tk='+encodeURIComponent(ticketVal),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionToken:nextTok})}).catch(function(){});}}}catch(e){}};sock.addEventListener('message',onAuthMsg);}return sock;}ProxyWebSocket.prototype=NativeWebSocket.prototype;ProxyWebSocket.CONNECTING=NativeWebSocket.CONNECTING;ProxyWebSocket.OPEN=NativeWebSocket.OPEN;ProxyWebSocket.CLOSING=NativeWebSocket.CLOSING;ProxyWebSocket.CLOSED=NativeWebSocket.CLOSED;try{Object.setPrototypeOf(ProxyWebSocket,NativeWebSocket);}catch(e){}window.WebSocket=ProxyWebSocket;var v2AutoLogged=false;function tryAutoLoginV2(){if(v2AutoLogged||typeof document==='undefined'||!document)return false;try{if(document.title!==titleText)document.title=titleText;var appEl=typeof document.getElementById==='function'?document.getElementById('app'):null;var vueApp=appEl&&appEl.__vue_app__;var pinia=vueApp&&vueApp.config&&vueApp.config.globalProperties&&vueApp.config.globalProperties.$pinia;var sess=pinia&&pinia._s&&typeof pinia._s.get==='function'?pinia._s.get('session'):null;if(sess&&typeof sess.login==='function'){var viewState=sess.view&&typeof sess.view==='object'&&'value' in sess.view?sess.view.value:sess.view;if(viewState&&viewState.phase&&viewState.phase!=='offline'){v2AutoLogged=true;return true;}v2AutoLogged=true;sess.login({username:usernameVal||'__tl_takeover__',password:loginSentinel});return true;}if(pinia&&pinia._s&&typeof pinia._s.has==='function'&&pinia._s.has('character')){v2AutoLogged=true;return true;}if(typeof document.querySelector==='function'){var formEl=document.querySelector('form.login[aria-label="账号登录"]');var userInp=formEl&&formEl.querySelector('input[aria-label="账号"]');var passInp=formEl&&formEl.querySelector('input[aria-label="密码"]');if(formEl&&userInp&&passInp&&!userInp.disabled&&!passInp.disabled){v2AutoLogged=true;var setNativeVal=function(el,val){var proto=typeof HTMLInputElement!=='undefined'&&HTMLInputElement.prototype;var desc=proto&&Object.getOwnPropertyDescriptor(proto,'value');if(desc&&typeof desc.set==='function')desc.set.call(el,val);else el.value=val;if(typeof Event==='function')el.dispatchEvent(new Event('input',{bubbles:true}));};setNativeVal(userInp,usernameVal||'__tl_takeover__');setNativeVal(passInp,loginSentinel);if(typeof formEl.requestSubmit==='function')formEl.requestSubmit();else if(typeof Event==='function')formEl.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));return true;}}}catch(e){}return false;}if(typeof document!=='undefined'&&document&&typeof document.getElementById==='function'){if(!tryAutoLoginV2()){var v2Obs=null;var v2Timer=null;var stopV2Watch=function(){if(v2Obs){try{v2Obs.disconnect();}catch(e){}v2Obs=null;}if(v2Timer){clearInterval(v2Timer);v2Timer=null;}};var checkV2=function(){if(tryAutoLoginV2())stopV2Watch();};if(typeof MutationObserver==='function'&&document.documentElement){try{v2Obs=new MutationObserver(checkV2);v2Obs.observe(document.documentElement,{childList:true,subtree:true});}catch(e){}}if(typeof window.addEventListener==='function'){window.addEventListener('DOMContentLoaded',checkV2,{once:true});window.addEventListener('load',checkV2,{once:true});}if(typeof setInterval==='function'&&typeof setTimeout==='function'){v2Timer=setInterval(checkV2,60);setTimeout(stopV2Watch,20000);}}}})();</script>`;
}

/**
 * 重写游戏首页 HTML：将根路径 `/assets/` 直接指向官方静态 CDN / 游戏源站（不经 CLI 服务器中转），并在 `<head>` 最前面注入纯直连引导脚本。
 *
 * @param {string} rawHtml 上游原始 HTML
 * @param {object} params 引导注入参数
 * @returns {string} 重写后的 HTML
 */
function rewritePlayHtml(rawHtml, params) {
  const encodedId = encodeURIComponent(params.accountId);
  const serverOrigin = String(params.serverOrigin || '').replace(/\/+$/, '');
  const proxyOrigin = String(params.proxyOrigin || `/api/play-proxy/${encodedId}`).replace(
    /\/+$/,
    '',
  );
  const apiProxyOrigin = String(params.apiProxyOrigin || proxyOrigin).replace(/\/+$/, '');
  const assetOrigin = String(params.assetOrigin || serverOrigin).replace(/\/+$/, '');
  const sameOriginProxyAssets = `${proxyOrigin}/assets/`;
  let rewritten = String(rawHtml || '')
    .replace(
      /data-tlbb-fallback=(["'])\/assets\//g,
      (_match, quote) => `data-tlbb-fallback=${quote}${sameOriginProxyAssets}`,
    )
    .replace(
      /(\.src\s*=\s*)(["'])\/assets\//g,
      (_match, lhs, quote) => `${lhs}${quote}${sameOriginProxyAssets}`,
    );
  if (assetOrigin) {
    rewritten = rewritten.replace(
      /(["'])\/assets\//g,
      (_match, quote) => `${quote}${assetOrigin}/assets/`,
    );
  }
  const bootstrapScript =
    '<meta name="referrer" content="same-origin" />' +
    buildTakeoverBootstrapScript({
      ...params,
      proxyOrigin,
      apiProxyOrigin,
      assetOrigin,
    });
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(rewritten);
  if (headMatch) {
    const insertPos = headMatch.index + headMatch[0].length;
    rewritten = rewritten.slice(0, insertPos) + bootstrapScript + rewritten.slice(insertPos);
  } else {
    rewritten = bootstrapScript + rewritten;
  }
  return rewritten;
}

/**
 * 读取并解析 JSON 请求体（带大小上限保护）。
 *
 * @param {http.IncomingMessage} req HTTP 请求对象
 * @returns {Promise<object>} 解析后的对象
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('请求体超过允许大小上限');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        const err = new Error('请求体 JSON 格式无效');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

/**
 * 本地管理 HTTP + WebSocket 服务器：提供 REST 接口、/vendor 浏览器脚本、/api/ws 实时推送与静态站点托管。
 */
export class ControlServer {
  /**
   * 创建本地管理服务器实例。
   *
   * @param {object} options 配置项
   * @param {import('./account-manager.mjs').AccountManager} options.accountManager 多账号管理器
   * @param {string} [options.webDistDir] 前端静态构建目录（默认 cli/web/dist）
   * @param {string} [options.scriptPath] 可选原版脚本路径
   * @param {import('./script-updater.mjs').ScriptUpdater} [options.scriptUpdater] 可选脚本更新器实例
   * @param {number} [options.snapshotIntervalMs=2000] 全量账号摘要推送周期（毫秒）
   * @param {number} [options.panelTickIntervalMs=1000] 订阅账号详情增量推送周期（毫秒）
   * @param {string} [options.assetCacheDir] 静态资源磁盘缓存目录（默认 `<dataDir>/asset-cache`）
   * @param {number} [options.assetCacheMaxBytes=DEFAULT_ASSET_CACHE_MAX_BYTES] 静态资源磁盘缓存总容量上限（默认 1 GB）
   * @param {GameAssetCache} [options.assetCache] 可选注入自定义静态资源缓存实例
   */
  constructor({
    accountManager,
    webDistDir = DEFAULT_WEB_DIST_DIR,
    scriptPath,
    scriptUpdater,
    snapshotIntervalMs = 2000,
    panelTickIntervalMs = 1000,
    assetCacheDir,
    assetCacheMaxBytes = DEFAULT_ASSET_CACHE_MAX_BYTES,
    assetCache,
  }) {
    this.accountManager = accountManager;
    this.webDistDir = path.resolve(webDistDir);
    this.scriptPath = scriptPath || accountManager?.scriptPath;
    this.scriptUpdater =
      scriptUpdater ||
      new ScriptUpdater({
        scriptPath: this.scriptPath,
        onUpdated: () => this.accountManager.reloadAllRuntimes(),
      });
    this.snapshotIntervalMs = snapshotIntervalMs;
    this.panelTickIntervalMs = panelTickIntervalMs;

    this.httpServer = http.createServer((req, res) => {
      this._handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
          sendJson(res, code, { error: err?.message || '服务器内部错误' });
        }
      });
    });

    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        threshold: 1024,
      },
    });
    this.playWss = new WebSocketServer({
      noServer: true,
    });
    this.clients = new Set();
    this.playProxyPairs = new Set();
    const resolvedAssetCacheDir =
      assetCacheDir !== undefined
        ? assetCacheDir
        : accountManager?.dataDir
          ? path.join(accountManager.dataDir, 'asset-cache')
          : '';
    this.assetCache =
      assetCache ||
      new GameAssetCache({
        cacheDir: resolvedAssetCacheDir,
        maxBytes: assetCacheMaxBytes,
        upstreamTimeoutMs: UPSTREAM_FETCH_TIMEOUT_MS,
        userAgent: CHROME_USER_AGENT,
      });
    this._serverOriginByAssetKey = new Map();
    this._playHtmlCache = new Map();
    this._cdnOriginByServerOrigin = new Map();
    this._stateSeq = 0;
    this._snapshotTimer = null;
    this._panelTimer = null;
    this._snapshotThrottleTimer = null;
    this._panelThrottleTimers = new Map();

    this._setupWebSocketUpgrade();
    this._bindManagerEvents();
  }

  /**
   * 配置 `/api/ws` 与 `/api/play-ws/:id` 路径的 WebSocket 升级处理与消息监听。
   */
  _setupWebSocketUpgrade() {
    this.httpServer.on('upgrade', (req, socket, head) => {
      let parsedUrl;
      try {
        parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        socket.destroy();
        return;
      }
      const pathname = parsedUrl.pathname;

      if (pathname === '/api/ws') {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.wss.emit('connection', ws, req);
        });
        return;
      }

      const playWsMatch = pathname.match(/^\/api\/play-ws\/([^/]+)$/);
      if (playWsMatch) {
        let accountId;
        try {
          accountId = decodeURIComponent(playWsMatch[1]);
        } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const ticket = extractTakeoverTicket(parsedUrl.searchParams, req, accountId);
        const session = this.accountManager.getSession(accountId);
        if (!session || !session.isValidTakeoverTicket(ticket)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        this.playWss.handleUpgrade(req, socket, head, (ws) => {
          this._handlePlayWsConnection(ws, session, parsedUrl);
        });
        return;
      }

      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    });

    this.wss.on('connection', (ws) => {
      const client = {
        ws,
        subscribedAccountId: null,
        lastStaticFingerprint: '',
        sentSharedStaticKeys: new Set(),
        lastSnapshotBody: '',
        tickCache: null,
      };
      this.clients.add(client);

      // 建立连接后立即发送一次全量账号矩阵摘要
      const initialAccounts = this.accountManager.listSummaries();
      client.lastSnapshotBody = stringifyTagged(initialAccounts);
      this._sendTagged(ws, {
        type: 'ACCOUNTS_SNAPSHOT',
        seq: this._stateSeq,
        accounts: initialAccounts,
      });

      ws.on('message', (raw) => {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        let msg;
        try {
          msg = parseTagged(text);
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        this._handleWsMessage(client, msg);
      });

      ws.on('close', () => {
        this.clients.delete(client);
      });

      ws.on('error', () => {
        this.clients.delete(client);
      });
    });
  }

  /**
   * 绑定 AccountManager 事件，驱动节流全量推送与订阅账号实时更新。
   */
  _bindManagerEvents() {
    this._onAccountsChanged = () => this._scheduleSnapshotBroadcast();
    this._onAccountPanelUpdate = (accountId) => this._schedulePanelTick(accountId);
    this._onAccountStaticUpdate = (accountId) => this._pushStaticToSubscribers(accountId);

    this.accountManager.on('accountsChanged', this._onAccountsChanged);
    this.accountManager.on('accountPanelUpdate', this._onAccountPanelUpdate);
    this.accountManager.on('accountStaticUpdate', this._onAccountStaticUpdate);
    this._onRecycleProgress = (record) => {
      this._scheduleSnapshotBroadcast();
      this._schedulePanelTick(record.accountId);
      for (const client of this.clients) {
        if (client.ws.readyState === 1) {
          this._sendTagged(client.ws, { type: 'RECYCLE_PROGRESS', record });
        }
      }
    };
    this.accountManager.on('recycleProgress', this._onRecycleProgress);

    this._lastItemTransferProgressPhase = new Map();
    this._onItemTransferProgress = (progress) => {
      if (!progress || typeof progress !== 'object') return;
      const transferId = String(progress.transferId || '');
      const prevPhase = this._lastItemTransferProgressPhase.get(transferId);
      const isPhaseStart = prevPhase !== progress.phase;
      const isTerminal =
        progress.phase === 'done' || progress.status === 'done' || progress.status === 'error';
      if (isTerminal) {
        this._lastItemTransferProgressPhase.delete(transferId);
      } else if (transferId) {
        this._lastItemTransferProgressPhase.set(transferId, progress.phase);
      }
      const mustSend = isPhaseStart || isTerminal;
      for (const client of this.clients) {
        if (client.ws.readyState !== 1) continue;
        if (!mustSend && client.ws.bufferedAmount > WS_BACKPRESSURE_LIMIT_BYTES) continue;
        this._sendTagged(client.ws, { type: 'ITEM_TRANSFER_PROGRESS', progress });
      }
    };
    this.accountManager.on('itemTransferProgress', this._onItemTransferProgress);
  }

  /**
   * 递增并返回全局单调状态版本号，用于前端屏蔽滞后的旧 WS 快照。
   *
   * @returns {number} 最新状态序列号
   */
  _bumpSeq() {
    this._stateSeq += 1;
    return this._stateSeq;
  }

  /**
   * 处理客户端发来的 `/api/ws` 控制消息（SUBSCRIBE_ACCOUNT / REQUEST_PREVIEW）。
   *
   * @param {object} client 连接上下文对象
   * @param {object} msg 已反序列化消息体
   */
  _handleWsMessage(client, msg) {
    if (msg.type === 'SUBSCRIBE_ACCOUNT') {
      const accountId = msg.accountId ? String(msg.accountId) : null;
      client.subscribedAccountId = accountId;
      client.lastStaticFingerprint = '';
      client.tickCache = null;
      if (!accountId) return;
      const session = this.accountManager.getSession(accountId);
      if (!session) return;
      const sharedKey = session.getSharedStaticKey();
      const omitSharedStatic = Boolean(sharedKey && client.sentSharedStaticKeys.has(sharedKey));
      const { payload, cacheSeed } = session.buildPanelInitBundle({
        omitSharedStatic,
        seq: this._stateSeq,
      });
      client.lastStaticFingerprint = session.getStaticFingerprint();
      client.tickCache = cacheSeed;
      if (sharedKey) {
        client.sentSharedStaticKeys.add(sharedKey);
      }
      this._sendTagged(client.ws, payload);
      return;
    }

    if (msg.type === 'REQUEST_PREVIEW') {
      const accountId = msg.accountId ? String(msg.accountId) : client.subscribedAccountId;
      if (!accountId) return;
      const session = this.accountManager.getSession(accountId);
      const plans = session ? session.preview() : [];
      this._sendTagged(client.ws, {
        type: 'ACCOUNT_PREVIEW_RESULT',
        accountId,
        plans,
      });
    }
  }

  /**
   * 以 Tagged JSON 格式向单个管理端 WebSocket 发送消息。
   *
   * @param {import('ws').WebSocket} ws 目标连接
   * @param {object} payload 消息对象
   */
  _sendTagged(ws, payload) {
    if (ws.readyState !== 1) return;
    try {
      ws.send(stringifyTagged(payload));
    } catch {
      // 忽略单连接发送失败
    }
  }

  /**
   * 节流广播全量账号矩阵摘要（1000ms 合并窗口，避免高频状态变化冲击慢速隧道）。
   */
  _scheduleSnapshotBroadcast() {
    if (this.clients.size === 0 || this._snapshotThrottleTimer) return;
    this._snapshotThrottleTimer = setTimeout(() => {
      this._snapshotThrottleTimer = null;
      this.broadcastAccountsSnapshot();
    }, 1000);
    this._snapshotThrottleTimer.unref?.();
  }

  /**
   * 向全部已连接客户端广播 ACCOUNTS_SNAPSHOT（常规周期推送带背压与内容去重，关键写操作可 force 强推）。
   *
   * @param {{ force?: boolean }} [options] 推送选项
   */
  broadcastAccountsSnapshot({ force = false } = {}) {
    if (this.clients.size === 0) return;
    const accounts = this.accountManager.listSummaries();
    const accountsBody = stringifyTagged(accounts);
    const encoded = stringifyTagged({
      type: 'ACCOUNTS_SNAPSHOT',
      seq: this._stateSeq,
      accounts,
    });
    for (const client of this.clients) {
      if (client.ws.readyState !== 1) continue;
      if (!force && client.ws.bufferedAmount > WS_BACKPRESSURE_LIMIT_BYTES) continue;
      if (!force && client.lastSnapshotBody === accountsBody) continue;
      client.lastSnapshotBody = accountsBody;
      try {
        client.ws.send(encoded);
      } catch {
        // 忽略异常连接
      }
    }
  }

  /**
   * 节流推送指定账号的 ACCOUNT_PANEL_TICK 给所有订阅它的客户端（无订阅者时直接跳过）。
   *
   * @param {string} accountId 账号 ID
   */
  _schedulePanelTick(accountId) {
    if (!accountId || this._panelThrottleTimers.has(accountId)) return;
    let hasSubscriber = false;
    for (const client of this.clients) {
      if (client.subscribedAccountId === accountId && client.ws.readyState === 1) {
        hasSubscriber = true;
        break;
      }
    }
    if (!hasSubscriber) return;
    const timer = setTimeout(() => {
      this._panelThrottleTimers.delete(accountId);
      this.pushPanelTick(accountId);
    }, 1000);
    timer.unref?.();
    this._panelThrottleTimers.set(accountId, timer);
  }

  /**
   * 立即向所有订阅指定账号的客户端推送 ACCOUNT_PANEL_STATIC。
   *
   * @param {string} accountId 账号 ID
   */
  _pushStaticToSubscribers(accountId) {
    const session = this.accountManager.getSession(accountId);
    if (!session) return;
    const subscribers = [...this.clients].filter(
      (c) => c.subscribedAccountId === accountId && c.ws.readyState === 1,
    );
    if (subscribers.length === 0) return;
    const fingerprint = session.getStaticFingerprint();
    const sharedKey = session.getSharedStaticKey();
    let fullEncoded = null;
    let partialEncoded = null;
    for (const client of subscribers) {
      const omitSharedStatic = Boolean(sharedKey && client.sentSharedStaticKeys.has(sharedKey));
      client.lastStaticFingerprint = fingerprint;
      if (sharedKey) {
        client.sentSharedStaticKeys.add(sharedKey);
      }
      try {
        if (omitSharedStatic) {
          partialEncoded ??= stringifyTagged(
            session.getPanelStaticPayload({ omitSharedStatic: true }),
          );
          client.ws.send(partialEncoded);
        } else {
          fullEncoded ??= stringifyTagged(
            session.getPanelStaticPayload({ omitSharedStatic: false }),
          );
          client.ws.send(fullEncoded);
        }
      } catch {
        // 忽略异常连接
      }
    }
  }

  /**
   * 向订阅指定账号的客户端推送 ACCOUNT_PANEL_TICK（带背压保护、静态表缓存复用及字段增量去重）。
   *
   * @param {string} accountId 账号 ID
   * @param {{ force?: boolean }} [options] 推送选项
   */
  pushPanelTick(accountId, { force = false } = {}) {
    const session = this.accountManager.getSession(accountId);
    if (!session) return;
    const subscribers = [...this.clients].filter(
      (c) =>
        c.subscribedAccountId === accountId &&
        c.ws.readyState === 1 &&
        (force || c.ws.bufferedAmount <= WS_BACKPRESSURE_LIMIT_BYTES),
    );
    if (subscribers.length === 0) return;

    const fingerprint = session.getStaticFingerprint();
    const sharedKey = session.getSharedStaticKey();
    let fullStaticEncoded = null;
    let partialStaticEncoded = null;

    for (const client of subscribers) {
      try {
        if (client.lastStaticFingerprint !== fingerprint) {
          const omitSharedStatic = Boolean(sharedKey && client.sentSharedStaticKeys.has(sharedKey));
          if (omitSharedStatic) {
            partialStaticEncoded ??= stringifyTagged(
              session.getPanelStaticPayload({ omitSharedStatic: true }),
            );
            client.ws.send(partialStaticEncoded);
          } else {
            fullStaticEncoded ??= stringifyTagged(
              session.getPanelStaticPayload({ omitSharedStatic: false }),
            );
            client.ws.send(fullStaticEncoded);
          }
          client.lastStaticFingerprint = fingerprint;
          if (sharedKey) {
            client.sentSharedStaticKeys.add(sharedKey);
          }
        }
        client.tickCache ??= { accountId };
        const tickEncoded = stringifyTagged(
          session.getPanelTickPayload(client.tickCache, { seq: this._stateSeq }),
        );
        client.ws.send(tickEncoded);
      } catch {
        // 忽略异常连接
      }
    }
  }

  /**
   * 启动定时广播器（全量摘要每 2 秒，订阅面板每 1 秒）。
   */
  _startBroadcastTimers() {
    this._stopBroadcastTimers();
    this._snapshotTimer = setInterval(() => {
      this.broadcastAccountsSnapshot();
    }, this.snapshotIntervalMs);
    this._snapshotTimer.unref?.();

    this._panelTimer = setInterval(() => {
      if (this.clients.size === 0) return;
      const subscribedIds = new Set();
      for (const client of this.clients) {
        if (client.subscribedAccountId && client.ws.readyState === 1) {
          subscribedIds.add(client.subscribedAccountId);
        }
      }
      for (const accountId of subscribedIds) {
        this.pushPanelTick(accountId);
      }
    }, this.panelTickIntervalMs);
    this._panelTimer.unref?.();
  }

  /**
   * 停止所有周期广播与节流定时器。
   */
  _stopBroadcastTimers() {
    if (this._snapshotTimer) {
      clearInterval(this._snapshotTimer);
      this._snapshotTimer = null;
    }
    if (this._panelTimer) {
      clearInterval(this._panelTimer);
      this._panelTimer = null;
    }
    if (this._snapshotThrottleTimer) {
      clearTimeout(this._snapshotThrottleTimer);
      this._snapshotThrottleTimer = null;
    }
    for (const timer of this._panelThrottleTimers.values()) {
      clearTimeout(timer);
    }
    this._panelThrottleTimers.clear();
  }

  /**
   * 脚本更新或回滚完成热重载后，刷新全部 WS 客户端的账号快照与已订阅面板初始化包。
   *
   * @param {object} result 更新或回滚结果对象
   * @returns {number} 最新状态序列号
   */
  _broadcastScriptReloaded(result) {
    const seq = this._bumpSeq();
    this.broadcastAccountsSnapshot({ force: true });
    for (const client of this.clients) {
      if (client.ws.readyState !== 1) continue;
      client.lastStaticFingerprint = '';
      client.sentSharedStaticKeys.clear();
      client.tickCache = null;
      this._sendTagged(client.ws, {
        type: 'SCRIPT_UPDATED',
        seq,
        previousVersion: result.previousVersion || '',
        currentVersion: result.currentVersion || '',
        reloadedCount: result.reloadedCount ?? 0,
      });
      if (client.subscribedAccountId) {
        const session = this.accountManager.getSession(client.subscribedAccountId);
        if (session) {
          const sharedKey = session.getSharedStaticKey();
          const { payload, cacheSeed } = session.buildPanelInitBundle({
            omitSharedStatic: false,
            seq,
          });
          client.lastStaticFingerprint = session.getStaticFingerprint();
          client.tickCache = cacheSeed;
          if (sharedKey) client.sentSharedStaticKeys.add(sharedKey);
          this._sendTagged(client.ws, payload);
        }
      }
    }
    return seq;
  }

  /**
   * 处理单条弹窗接管 `/api/play-ws/:id` 代理连接：双向转发消息、替换密码占位符并实时同步最新 sessionToken。
   *
   * @param {import('ws').WebSocket} clientWs 浏览器弹窗侧 WebSocket
   * @param {import('./account-session.mjs').AccountSession} session 对应账号会话
   * @param {URL} parsedUrl 请求 URL（含原始查询参数）
   */
  _handlePlayWsConnection(clientWs, session, parsedUrl) {
    let serverParsed;
    try {
      serverParsed = new URL(session.config.serverUrl);
    } catch {
      safeCloseWs(clientWs, 1011, 'invalid_server_url');
      return;
    }

    const wsProto = serverParsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const upstreamUrl = new URL(`${wsProto}//${serverParsed.host}/ws`);
    for (const [key, val] of parsedUrl.searchParams.entries()) {
      if (key === 'tk' || key === 'ticket') continue;
      upstreamUrl.searchParams.append(key, val);
    }

    const pendingMessages = [];
    let upstreamWs = null;
    let pair = null;
    let closed = false;

    const teardown = (fromSide, code, reasonBuf) => {
      if (closed) return;
      closed = true;
      pendingMessages.length = 0;
      if (pair) {
        this.playProxyPairs.delete(pair);
      }
      session.unregisterTakeoverSocket(clientWs);
      const reasonText = Buffer.isBuffer(reasonBuf)
        ? reasonBuf.toString('utf8')
        : String(reasonBuf || '');
      if (fromSide === 'client') {
        if (upstreamWs) safeCloseWs(upstreamWs, code, reasonText);
      } else if (fromSide === 'upstream') {
        safeCloseWs(clientWs, code, reasonText);
      } else {
        safeCloseWs(clientWs, code, reasonText);
        if (upstreamWs) safeCloseWs(upstreamWs, code, reasonText);
      }
    };

    if (!session.registerTakeoverSocket(clientWs, () => teardown('server', 1000, 'takeover_closed'))) {
      safeCloseWs(clientWs, 1008, 'takeover_inactive');
      return;
    }

    upstreamWs = new WebSocket(upstreamUrl.toString(), {
      headers: {
        Origin: serverParsed.origin,
        'User-Agent': CHROME_USER_AGENT,
      },
    });
    pair = { clientWs, upstreamWs };
    this.playProxyPairs.add(pair);

    upstreamWs.on('open', () => {
      if (closed) {
        safeCloseWs(upstreamWs, 1000, 'takeover_closed');
        return;
      }
      while (pendingMessages.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
        const item = pendingMessages.shift();
        try {
          upstreamWs.send(item.data, { binary: item.isBinary });
        } catch {
          break;
        }
      }
    });

    clientWs.on('message', (raw, isBinary) => {
      if (closed) return;
      let outgoing = raw;
      if (!isBinary) {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        outgoing = text;
        try {
          const packet = JSON.parse(text);
          if (
            packet &&
            packet.type === 'LOGIN' &&
            packet.payload &&
            (packet.payload.sessionToken === TAKEOVER_PASSWORD_PROXY_TOKEN ||
              packet.payload.password === TAKEOVER_LOGIN_SENTINEL)
          ) {
            if (session.config.password) {
              outgoing = JSON.stringify({
                ...packet,
                payload: {
                  username: session.config.username,
                  password: session.config.password,
                },
              });
            } else if (session.config.sessionToken) {
              outgoing = JSON.stringify({
                ...packet,
                payload: {
                  username: session.config.username,
                  password: '',
                  sessionToken: session.config.sessionToken,
                },
              });
            }
          }
        } catch {
          // 非 JSON 帧直接透传
        }
      }

      if (upstreamWs.readyState === WebSocket.OPEN) {
        try {
          upstreamWs.send(outgoing, { binary: Boolean(isBinary) });
        } catch {
          teardown('upstream', 1011, 'upstream_send_failed');
        }
      } else if (
        upstreamWs.readyState === WebSocket.CONNECTING &&
        pendingMessages.length < MAX_PENDING_PROXY_MESSAGES
      ) {
        pendingMessages.push({ data: outgoing, isBinary: Boolean(isBinary) });
      }
    });

    upstreamWs.on('message', (raw, isBinary) => {
      if (closed) return;
      if (!isBinary) {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        try {
          const packet = JSON.parse(text);
          if (
            packet &&
            (packet.type === 'LOGIN_RESPONSE' || packet.type === 'RECONNECT_RESPONSE') &&
            packet.success !== false &&
            typeof packet.data?.sessionToken === 'string' &&
            packet.data.sessionToken
          ) {
            session.syncTakeoverToken(packet.data.sessionToken);
          }
        } catch {
          // 忽略非 JSON 消息
        }
      }

      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.send(raw, { binary: Boolean(isBinary) });
        } catch {
          teardown('client', 1011, 'client_send_failed');
        }
      }
    });

    clientWs.on('close', (code, reasonBuf) => teardown('client', code, reasonBuf));
    clientWs.on('error', () => teardown('client', 1011, 'client_error'));
    upstreamWs.on('close', (code, reasonBuf) => teardown('upstream', code, reasonBuf));
    upstreamWs.on('error', () => teardown('upstream', 1011, 'upstream_error'));
  }

  /**
   * 渲染弹窗接管免登入口页面 `/play/:id?tk=...#/`：校验票据、写入同路径刷新 Cookie、拉取游戏首页 HTML 并注入免登与 WS 代理脚本。
   *
   * @param {string} accountId 账号 ID
   * @param {URLSearchParams} searchParams 查询参数
   * @param {boolean} headOnly 是否仅响应头
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _handlePlayPage(accountId, searchParams, headOnly, req, res) {
    const ticket = extractTakeoverTicket(searchParams, req, accountId);
    const session = this.accountManager.getSession(accountId);
    if (!session || !session.isValidTakeoverTicket(ticket)) {
      const html = buildTakeoverErrorHtml(
        '接管会话已失效',
        '当前游戏接管票据无效或已结束（可能已恢复自动托管）。请关闭此窗口，并在控制台重新点击接管进入游戏。',
      );
      res.writeHead(403, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      if (!headOnly) res.end(html);
      else res.end();
      return;
    }

    let serverParsed;
    let upstreamUrl;
    try {
      serverParsed = new URL(session.config.serverUrl);
      upstreamUrl = new URL('/', serverParsed).toString();
    } catch {
      const html = buildTakeoverErrorHtml('区服地址无效', '当前账号配置的区服地址格式无效，请检查账号设置。');
      res.writeHead(502, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      if (!headOnly) res.end(html);
      else res.end();
      return;
    }

    session.markTakeoverPageLoaded();

    let upstreamHtml;
    const reqCacheControl = String(req.headers?.['cache-control'] || '');
    const reqPragma = String(req.headers?.pragma || '');
    const forceRefreshHtml =
      /\b(?:no-cache|no-store|max-age=0)\b/i.test(reqCacheControl) ||
      /\bno-cache\b/i.test(reqPragma);
    const cachedPlayHtml = !forceRefreshHtml ? this._playHtmlCache.get(upstreamUrl) : null;
    if (cachedPlayHtml && Date.now() - cachedPlayHtml.at < PLAY_HTML_CACHE_TTL_MS) {
      upstreamHtml = cachedPlayHtml.html;
    } else {
      try {
        const upstreamRes = await fetch(upstreamUrl, {
          method: 'GET',
          headers: {
            'User-Agent': CHROME_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
          signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
        });
        if (!upstreamRes.ok) {
          throw new Error(`上游返回状态码 ${upstreamRes.status}`);
        }
        upstreamHtml = await upstreamRes.text();
        this._playHtmlCache.set(upstreamUrl, { html: upstreamHtml, at: Date.now() });
      } catch (err) {
        const html = buildTakeoverErrorHtml(
          '无法加载游戏页面',
          `拉取目标区服首页失败（${err?.message || '网络异常'}），请检查区服连通性后关闭并重试。`,
        );
        res.writeHead(502, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        if (!headOnly) res.end(html);
        else res.end();
        return;
      }
    }

    const serverOrigin = serverParsed.origin;
    const encodedId = encodeURIComponent(accountId);
    const { proxyOrigin, apiProxyOrigin } = this._registerServerAssetOrigin(serverOrigin);
    // 仅官方 CDN 提供 CORS 响应头可供浏览器直连；游戏服源站不带 CORS，crossorigin 模块脚本与 fetch 直连会被拦截，故无 CDN 时回退跨账号共享同源缓存代理
    const cdnOrigin = extractStaticCdnOrigin(upstreamHtml, '');
    let assetOrigin;
    if (cdnOrigin) {
      assetOrigin = cdnOrigin;
      this._cdnOriginByServerOrigin.set(serverOrigin, cdnOrigin);
    } else {
      assetOrigin = proxyOrigin;
      this._cdnOriginByServerOrigin.delete(serverOrigin);
    }
    const wsProto = serverParsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const directWsBaseUrl = `${wsProto}//${serverParsed.host}/ws`;

    // startTakeover() 已为账密与 Session 账号备妥最新有效 sessionToken，优先注入真实 token 实现本地浏览器纯直连；仅当无 token 时回退密码代理
    const effectiveSessionToken = session.config.sessionToken || TAKEOVER_PASSWORD_PROXY_TOKEN;

    const html = rewritePlayHtml(upstreamHtml, {
      accountId,
      ticket,
      username: session.config.username,
      sessionToken: effectiveSessionToken,
      label: session.config.label,
      serverOrigin,
      proxyOrigin,
      apiProxyOrigin,
      assetOrigin,
      directWsBaseUrl,
    });
    const cookieHeader = `${getTakeoverCookieName(accountId)}=${encodeURIComponent(ticket)}; Path=/play/${encodedId}; HttpOnly; SameSite=Lax`;
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'same-origin',
      'Set-Cookie': cookieHeader,
    });
    if (!headOnly) res.end(html);
    else res.end();
  }

  /**
   * 登记区服源站并返回跨账号共享的同源静态资源前缀 `/api/play-assets/:serverKey` 与动态游戏 API 前缀 `/api/play-api/:serverKey`。
   *
   * @param {string} serverUrl 区服地址
   * @returns {{ key: string, origin: string, proxyOrigin: string, apiProxyOrigin: string }} 登记结果
   */
  _registerServerAssetOrigin(serverUrl) {
    const origin = new URL(serverUrl).origin;
    const key = getServerAssetKey(origin);
    this._serverOriginByAssetKey.set(key, origin);
    return {
      key,
      origin,
      proxyOrigin: `/api/play-assets/${key}`,
      apiProxyOrigin: `/api/play-api/${key}`,
    };
  }

  /**
   * 根据 16 位区服静态标识解析已配置的合法区服源站（仅匹配已配置账号或默认区服，防止任意源站 SSRF）。
   *
   * @param {string} assetKey 区服静态资源标识
   * @returns {string | null} 匹配到的区服源站，未命中返回 null
   */
  _resolveServerOriginByAssetKey(assetKey) {
    if (!assetKey || !/^[0-9a-f]{16}$/.test(assetKey)) return null;
    const cached = this._serverOriginByAssetKey.get(assetKey);
    if (cached) return cached;

    if (this.accountManager?.sessions) {
      for (const session of this.accountManager.sessions.values()) {
        if (!session?.config?.serverUrl) continue;
        try {
          const origin = new URL(session.config.serverUrl).origin;
          if (getServerAssetKey(origin) === assetKey) {
            this._serverOriginByAssetKey.set(assetKey, origin);
            return origin;
          }
        } catch {
          // 忽略异常区服配置
        }
      }
    }

    try {
      const defaultOrigin = new URL(DEFAULT_GAME_SERVER_URL).origin;
      if (getServerAssetKey(defaultOrigin) === assetKey) {
        this._serverOriginByAssetKey.set(assetKey, defaultOrigin);
        return defaultOrigin;
      }
    } catch {
      // 忽略异常默认地址
    }
    return null;
  }

  /**
   * 判断 HTTP 请求的 Referer 是否来自当前服务同源的弹窗接管页面或接管代理上下文。
   *
   * @param {http.IncomingMessage} req HTTP 请求
   * @returns {boolean} 是否属于同源弹窗接管上下文发出的请求
   */
  _isTakeoverContextReferer(req) {
    const referer = typeof req.headers?.referer === 'string' ? req.headers.referer.trim() : '';
    if (!referer) return false;
    try {
      const forwardedHostRaw = req.headers?.['x-forwarded-host'];
      const expectedHost = String(
        (typeof forwardedHostRaw === 'string' && forwardedHostRaw.split(',')[0].trim()) ||
          req.headers?.host ||
          '127.0.0.1',
      )
        .trim()
        .toLowerCase();
      const refUrl = new URL(referer, `http://${expectedHost}`);
      if (referer.includes('://') && refUrl.host.toLowerCase() !== expectedHost) {
        return false;
      }
      return (
        /^\/play\/[^/?#]+/.test(refUrl.pathname) ||
        /^\/api\/play-(?:assets|api)\/[0-9a-f]{16}(?:\/|$)/.test(refUrl.pathname) ||
        /^\/api\/play-proxy\/[^/?#]+\//.test(refUrl.pathname)
      );
    } catch {
      return false;
    }
  }

  /**
   * 根据请求 Referer 或当前活跃账号解析回源游戏静态资源或接口的区服地址。
   *
   * @param {http.IncomingMessage} req HTTP 请求
   * @returns {string} 区服基础 URL
   */
  _resolveGameServerUrlForAsset(req) {
    const referer = typeof req.headers?.referer === 'string' ? req.headers.referer : '';
    if (referer) {
      try {
        const refUrl = new URL(referer, 'http://127.0.0.1');
        const sharedAssetMatch = refUrl.pathname.match(
          /^\/api\/play-(?:assets|api)\/([0-9a-f]{16})(?:\/|$)/,
        );
        if (sharedAssetMatch) {
          const resolvedOrigin = this._resolveServerOriginByAssetKey(sharedAssetMatch[1]);
          if (resolvedOrigin) return resolvedOrigin;
        }
        const playRefMatch =
          refUrl.pathname.match(/^\/play\/([^/?#]+)/) ||
          refUrl.pathname.match(/^\/api\/play-proxy\/([^/?#]+)\//);
        if (playRefMatch) {
          const refAccountId = decodeURIComponent(playRefMatch[1]);
          const refSession = this.accountManager.getSession(refAccountId);
          if (refSession?.config?.serverUrl) {
            return refSession.config.serverUrl;
          }
        }
      } catch {
        // 忽略异常 Referer，继续走会话兜底
      }
    }

    if (this.accountManager?.sessions) {
      for (const session of this.accountManager.sessions.values()) {
        if (session?.takeoverActive && session.config?.serverUrl) {
          return session.config.serverUrl;
        }
      }
      for (const session of this.accountManager.sessions.values()) {
        if (session?.config?.serverUrl) {
          return session.config.serverUrl;
        }
      }
    }
    return DEFAULT_GAME_SERVER_URL;
  }

  /**
   * 向上游游戏区服透明代理单个静态资源（带同源校验、磁盘持久化 LRU 缓存、Gzip 预压缩与 304 协商校验）。
   *
   * @param {string} serverUrl 目标游戏区服地址
   * @param {string} subpath 不含前导斜杠的相对路径
   * @param {string} rawSearch 原始查询串
   * @param {string} method HTTP 方法（GET 或 HEAD）
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _proxyUpstreamGameAsset(serverUrl, subpath, rawSearch, method, req, res) {
    let decodedSubpath;
    try {
      decodedSubpath = decodeURIComponent(subpath);
    } catch {
      sendJson(res, 400, { error: '静态资源路径编码无效' });
      return;
    }
    if (
      !decodedSubpath ||
      decodedSubpath.includes('\0') ||
      decodedSubpath.includes('\\') ||
      decodedSubpath.startsWith('/') ||
      decodedSubpath.includes('://') ||
      decodedSubpath.split('/').some((seg) => seg === '..')
    ) {
      sendJson(res, 400, { error: '静态资源路径不合法' });
      return;
    }

    let serverOrigin;
    let targetUrl;
    try {
      const serverParsed = new URL(serverUrl);
      serverOrigin = serverParsed.origin;
      targetUrl = new URL(`/${subpath}${rawSearch || ''}`, serverOrigin);
    } catch {
      sendJson(res, 400, { error: '上游区服静态资源地址无效' });
      return;
    }
    if (targetUrl.origin !== serverOrigin) {
      sendJson(res, 400, { error: '禁止跨源代理静态资源' });
      return;
    }

    await this.assetCache.serve({
      targetUrl,
      subpath: decodedSubpath,
      method,
      req,
      res,
      sendError: sendJson,
    });
  }

  /**
   * 向上游游戏区服实时无缓存透明转发游戏动态 HTTP 接口（彻底隔离静态资源缓存，杜绝游戏更新后新前端读到旧 JSON 结构）。
   *
   * @param {string} serverUrl 目标游戏区服地址
   * @param {string} subpath 不含前导斜杠的接口相对路径（如 api/crafting/catalog）
   * @param {string} rawSearch 原始查询串
   * @param {string} method HTTP 方法
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _proxyUpstreamGameApi(serverUrl, subpath, rawSearch, method, req, res) {
    if (!GAME_API_ALLOWED_METHODS.has(method)) {
      sendJson(res, 405, { error: '游戏接口代理不支持该请求方法' });
      return;
    }

    let decodedSubpath;
    try {
      decodedSubpath = decodeURIComponent(subpath);
    } catch {
      sendJson(res, 400, { error: '游戏接口路径编码无效' });
      return;
    }
    if (
      !decodedSubpath ||
      decodedSubpath.includes('\0') ||
      decodedSubpath.includes('\\') ||
      decodedSubpath.startsWith('/') ||
      decodedSubpath.includes('://') ||
      decodedSubpath.split('/').some((seg) => seg === '..')
    ) {
      sendJson(res, 400, { error: '游戏接口路径不合法' });
      return;
    }

    let serverOrigin;
    let targetUrl;
    try {
      const serverParsed = new URL(serverUrl);
      serverOrigin = serverParsed.origin;
      targetUrl = new URL(`/${subpath}${rawSearch || ''}`, serverOrigin);
    } catch {
      sendJson(res, 400, { error: '上游区服游戏接口地址无效' });
      return;
    }
    if (targetUrl.origin !== serverOrigin) {
      sendJson(res, 400, { error: '禁止跨源代理游戏接口' });
      return;
    }
    if (targetUrl.pathname !== '/api' && !targetUrl.pathname.startsWith('/api/')) {
      sendJson(res, 400, { error: '游戏接口代理仅允许访问 /api/* 路径' });
      return;
    }

    // 仅透传安全的内容协商与负载描述头，严禁透传 Cookie 或 Authorization（防止反向代理 Basic Auth 凭证或本地票据外泄）
    const upstreamHeaders = {
      'User-Agent': CHROME_USER_AGENT,
    };
    for (const headerName of ['accept', 'content-type', 'x-requested-with']) {
      const val = req.headers?.[headerName];
      if (typeof val === 'string' && val.trim()) {
        upstreamHeaders[headerName] = val;
      }
    }

    let reqBodyBuf = null;
    if (method !== 'GET' && method !== 'HEAD') {
      reqBodyBuf = await readRawRequestBody(req);
    }

    let upstreamRes;
    let rawBuf;
    try {
      upstreamRes = await fetch(targetUrl, {
        method,
        redirect: 'manual',
        headers: upstreamHeaders,
        body: reqBodyBuf && reqBodyBuf.length > 0 ? reqBodyBuf : undefined,
        signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS),
      });
      rawBuf = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await upstreamRes.arrayBuffer());
    } catch (err) {
      sendJson(res, 502, { error: `代理上游游戏接口失败：${err?.message || '网络异常'}` });
      return;
    }

    const upstreamContentType = upstreamRes.headers.get('content-type');
    const responseHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      'X-TL-Api-Proxy': 'DIRECT',
    };
    const locationHeader = upstreamRes.headers.get('location');
    if (locationHeader && upstreamRes.status >= 300 && upstreamRes.status < 400) {
      responseHeaders.Location = locationHeader;
    }

    if (upstreamRes.status === 204 || upstreamRes.status === 304) {
      if (upstreamContentType) responseHeaders['Content-Type'] = upstreamContentType;
      res.writeHead(upstreamRes.status, responseHeaders);
      res.end();
      return;
    }

    const contentType = upstreamContentType || 'application/json; charset=utf-8';
    responseHeaders['Content-Type'] = contentType;

    if (method === 'HEAD') {
      const upstreamLen = upstreamRes.headers.get('content-length');
      if (upstreamLen) responseHeaders['Content-Length'] = upstreamLen;
      res.writeHead(upstreamRes.status, responseHeaders);
      res.end();
      return;
    }

    if (
      rawBuf.length >= 1024 &&
      isCompressibleAsset(decodedSubpath, contentType) &&
      clientAcceptsGzip(req.headers)
    ) {
      const gzipped = zlib.gzipSync(rawBuf, { level: zlib.constants.Z_BEST_SPEED });
      responseHeaders['Content-Encoding'] = 'gzip';
      responseHeaders['Content-Length'] = String(gzipped.length);
      responseHeaders.Vary = 'Accept-Encoding';
      res.writeHead(upstreamRes.status, responseHeaders);
      res.end(gzipped);
      return;
    }

    responseHeaders['Content-Length'] = String(rawBuf.length);
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(rawBuf);
  }

  /**
   * 代理目标区服动态游戏 HTTP 接口 `/api/play-api/:serverKey/*`（实时无缓存透传，支持全 HTTP 方法）。
   *
   * @param {string} assetKey 16 位区服标识
   * @param {string} subpath 接口相对路径
   * @param {string} rawSearch 原始查询串
   * @param {string} method HTTP 方法
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _handleSharedPlayApiProxy(assetKey, subpath, rawSearch, method, req, res) {
    const serverOrigin = this._resolveServerOriginByAssetKey(assetKey);
    if (!serverOrigin) {
      sendJson(res, 404, { error: '未知的区服标识' });
      return;
    }
    await this._proxyUpstreamGameApi(serverOrigin, subpath, rawSearch, method, req, res);
  }

  /**
   * 跨账号共享透明代理目标区服静态资源 `/api/play-assets/:serverKey/*`（同服所有账号共用同一浏览器与磁盘缓存）。
   *
   * @param {string} assetKey 16 位区服静态标识
   * @param {string} subpath 资源相对路径
   * @param {string} rawSearch 原始查询串
   * @param {string} method HTTP 方法
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _handleSharedPlayAssetProxy(assetKey, subpath, rawSearch, method, req, res) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: '静态资源代理仅支持 GET 或 HEAD 请求' });
      return;
    }
    const serverOrigin = this._resolveServerOriginByAssetKey(assetKey);
    if (!serverOrigin) {
      sendJson(res, 404, { error: '未知的区服静态资源标识' });
      return;
    }
    await this._proxyUpstreamGameAsset(serverOrigin, subpath, rawSearch, method, req, res);
  }

  /**
   * 安全透明代理上游区服静态资源 `/api/play-proxy/:id/*`（仅允许 GET / HEAD，带同源与超时保护）。
   *
   * @param {string} accountId 账号 ID
   * @param {string} subpath 资源相对路径
   * @param {string} rawSearch 原始查询串
   * @param {string} method HTTP 方法
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _handlePlayAssetProxy(accountId, subpath, rawSearch, method, req, res) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: '静态资源代理仅支持 GET 或 HEAD 请求' });
      return;
    }
    const session = this.accountManager.requireSession(accountId);
    await this._proxyUpstreamGameAsset(session.config.serverUrl, subpath, rawSearch, method, req, res);
  }

  /**
   * 路由分发所有 HTTP 请求：/vendor、/play/:id、/api/* 与静态资源服务。
   *
   * @param {http.IncomingMessage} req 请求对象
   * @param {http.ServerResponse} res 响应对象
   * @returns {Promise<void>}
   */
  async _handleHttpRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // 1. 浏览器配置面板内核脚本
    if (method === 'GET' && pathname === '/vendor/tl-autopilot-browser.js') {
      const bundle = buildBrowserVendorBundle(this.scriptPath);
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(bundle);
      return;
    }

    // 2. 弹窗接管免登入口页面 GET /play/:id?tk=...#/
    const playMatch = pathname.match(/^\/play\/([^/]+)\/?$/);
    if (playMatch && (method === 'GET' || method === 'HEAD')) {
      let accountId;
      try {
        accountId = decodeURIComponent(playMatch[1]);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        if (method !== 'HEAD') res.end(buildTakeoverErrorHtml('参数无效', '账号 ID 编码无效。'));
        else res.end();
        return;
      }
      await this._handlePlayPage(accountId, parsedUrl.searchParams, method === 'HEAD', req, res);
      return;
    }

    // 3. REST API 与静态资源代理路由
    if (pathname.startsWith('/api/')) {
      await this._handleApiRequest(method, pathname, parsedUrl.searchParams, parsedUrl.search, req, res);
      return;
    }

    // 4. 前端静态构建产物托管、游戏根路径静态资源回源代理与 SPA fallback
    if (method === 'GET' || method === 'HEAD') {
      await this._serveStatic(pathname, parsedUrl.search, method, req, res);
      return;
    }

    sendJson(res, 405, { error: '不支持的请求方法' });
  }

  /**
   * 分发 `/api/...` REST 契约接口与 `/api/play-proxy/:id/*` 静态代理。
   *
   * @param {string} method HTTP 方法
   * @param {string} pathname 请求路径
   * @param {URLSearchParams} searchParams 查询参数
   * @param {string} rawSearch 原始查询字符串
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _handleApiRequest(method, pathname, searchParams, rawSearch, req, res) {
    // GET/HEAD /api/play-assets/:serverKey/*（跨账号共享区服静态资源缓存代理）
    const sharedAssetMatch = pathname.match(/^\/api\/play-assets\/([^/]+)\/(.+)$/);
    if (sharedAssetMatch) {
      await this._handleSharedPlayAssetProxy(
        sharedAssetMatch[1],
        sharedAssetMatch[2],
        rawSearch,
        method,
        req,
        res,
      );
      return;
    }
    // ALL /api/play-api/:serverKey/*（弹窗接管动态游戏 HTTP 接口实时无缓存透传代理）
    const sharedApiMatch = pathname.match(/^\/api\/play-api\/([^/]+)\/(.+)$/);
    if (sharedApiMatch) {
      await this._handleSharedPlayApiProxy(
        sharedApiMatch[1],
        sharedApiMatch[2],
        rawSearch,
        method,
        req,
        res,
      );
      return;
    }
    // GET/HEAD /api/play-proxy/:id/*（兼容按账号透明代理目标区服静态资源）
    const playProxyMatch = pathname.match(/^\/api\/play-proxy\/([^/]+)\/(.+)$/);
    if (playProxyMatch) {
      let proxyAccountId;
      try {
        proxyAccountId = decodeURIComponent(playProxyMatch[1]);
      } catch {
        sendJson(res, 400, { error: '账号 ID 编码无效' });
        return;
      }
      await this._handlePlayAssetProxy(proxyAccountId, playProxyMatch[2], rawSearch, method, req, res);
      return;
    }
    // 弹窗接管上下文下所有非 CLI 保留前缀的同源 /api/* 请求（如 /api/crafting/* 及未来新增游戏 HTTP 接口）统一实时无缓存透传
    if (
      !CLI_RESERVED_API_PREFIX_RE.test(pathname) &&
      (pathname.startsWith('/api/crafting/') || this._isTakeoverContextReferer(req))
    ) {
      const serverUrl = this._resolveGameServerUrlForAsset(req);
      await this._proxyUpstreamGameApi(serverUrl, pathname.slice(1), rawSearch, method, req, res);
      return;
    }

    // GET /api/script/status（查询本地挂机脚本版本、体积与备份状态）
    if (method === 'GET' && pathname === '/api/script/status') {
      sendJson(res, 200, this.scriptUpdater.getStatus());
      return;
    }

    // POST /api/script/check（在线检查上游挂机脚本最新版本，不修改本地文件）
    if (method === 'POST' && pathname === '/api/script/check') {
      const body = await readJsonBody(req);
      const result = await this.scriptUpdater.checkForUpdate({
        sourceUrl: body?.sourceUrl,
        auto: Boolean(body?.auto),
      });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/script/update（下载校验上游挂机脚本、自动备份并无感热重载全部账号）
    if (method === 'POST' && pathname === '/api/script/update') {
      const body = await readJsonBody(req);
      const result = await this.scriptUpdater.applyUpdate({
        sourceUrl: body?.sourceUrl,
        force: Boolean(body?.force),
      });
      const seq = result.updated ? this._broadcastScriptReloaded(result) : this._stateSeq;
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // POST /api/script/rollback（回滚至更新前备份版本并无感热重载全部账号）
    if (method === 'POST' && pathname === '/api/script/rollback') {
      const result = await this.scriptUpdater.rollback();
      const seq = this._broadcastScriptReloaded(result);
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // GET /api/item-catalog（获取全矩阵共享的游戏物品清单与全服装备/套装图鉴）
    if (method === 'GET' && pathname === '/api/item-catalog') {
      sendJsonCompressed(req, res, 200, this.accountManager.getItemCatalog());
      return;
    }

    // POST /api/item-catalog/sync（主动从游戏前端与在线账号拉取同步最新物品清单与全服图鉴）
    if (method === 'POST' && pathname === '/api/item-catalog/sync') {
      const body = await readOptionalJsonBody(req);
      const result = await this.accountManager.syncItemCatalog({
        accountId: typeof body?.accountId === 'string' ? body.accountId.trim() : '',
        serverUrl: typeof body?.serverUrl === 'string' ? body.serverUrl.trim() : '',
        skipFrontend: Boolean(body?.skipFrontend),
      });
      for (const client of this.clients) {
        if (client.ws.readyState === 1) {
          this._sendTagged(client.ws, {
            type: 'ITEM_CATALOG_UPDATED',
            totalCount: result.totalCount,
            equipmentCount: result.equipmentCount,
            equipSetCount: result.equipSetCount,
            lastSyncedAt: result.lastSyncedAt,
            summary: result.summary,
          });
        }
      }
      sendJsonCompressed(req, res, 200, result);
      return;
    }

    // GET /api/accounts
    if (method === 'GET' && pathname === '/api/accounts') {
      sendJson(res, 200, { accounts: this.accountManager.listSummaries(), seq: this._stateSeq });
      return;
    }

    // POST /api/accounts
    if (method === 'POST' && pathname === '/api/accounts') {
      const body = await readJsonBody(req);
      const account = this.accountManager.createAccount(body);
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      sendJson(res, 201, { account, seq });
      return;
    }

    // POST /api/accounts/clone-config（必须在 /api/accounts/:id 之前匹配）
    if (method === 'POST' && pathname === '/api/accounts/clone-config') {
      const body = await readJsonBody(req);
      const result = this.accountManager.cloneConfig(body);
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      for (const updatedId of result.updatedIds) {
        this.pushPanelTick(updatedId, { force: true });
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // POST /api/accounts/batch-action（全矩阵或指定子集批量启停/连接/让位/断开）
    if (method === 'POST' && pathname === '/api/accounts/batch-action') {
      const body = await readJsonBody(req);
      const result = await this.accountManager.batchAction(body || {});
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      for (const id of result.affectedIds) {
        this.pushPanelTick(id, { force: true });
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // POST /api/accounts/transfer-yuanbao（必须在 /api/accounts/:id 之前匹配）
    if (method === 'POST' && pathname === '/api/accounts/transfer-yuanbao') {
      const body = await readJsonBody(req);
      const result = await this.accountManager.transferYuanbao(body || {});
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(result.mainAccountId, { force: true });
      for (const item of result.results || []) {
        if (item?.accountId) {
          this.pushPanelTick(item.accountId, { force: true });
        }
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // GET /api/accounts/transfer-items/preview?mainAccountId=<optional>（必须在 /api/accounts/:id 之前匹配）
    if (method === 'GET' && pathname === '/api/accounts/transfer-items/preview') {
      const rawMainId = searchParams.get('mainAccountId') || '';
      const result = this.accountManager.previewItemTransfer({
        mainAccountId: rawMainId.trim() || undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/accounts/transfer-items（必须在 /api/accounts/:id 之前匹配）
    if (method === 'POST' && pathname === '/api/accounts/transfer-items') {
      const body = await readJsonBody(req);
      const result = await this.accountManager.transferItems(body || {});
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(result.mainAccountId, { force: true });
      for (const accRes of result.accountResults || []) {
        if (accRes?.accountId) {
          this.pushPanelTick(accRes.accountId, { force: true });
        }
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // GET /api/matrix/recycle（物品回收模板、可回收物品池与最近执行记录）
    if (method === 'GET' && pathname === '/api/matrix/recycle') {
      sendJsonCompressed(req, res, 200, this.accountManager.recycle.getView());
      return;
    }

    // PUT /api/matrix/recycle/templates（新增或更新回收模板）
    if (method === 'PUT' && pathname === '/api/matrix/recycle/templates') {
      const body = await readJsonBody(req);
      const template = this.accountManager.recycle.saveTemplate(body || {});
      sendJson(res, 200, { template, templates: this.accountManager.recycle.state.templates });
      return;
    }

    // DELETE /api/matrix/recycle/templates/:id（删除回收模板）
    const recycleTplMatch = pathname.match(/^\/api\/matrix\/recycle\/templates\/([^/]+)$/);
    if (method === 'DELETE' && recycleTplMatch) {
      this.accountManager.recycle.deleteTemplate(decodeURIComponent(recycleTplMatch[1]));
      sendJson(res, 200, { templates: this.accountManager.recycle.state.templates });
      return;
    }

    // POST /api/matrix/recycle/run（按模板立即执行或预览回收）
    if (method === 'POST' && pathname === '/api/matrix/recycle/run') {
      const body = await readJsonBody(req);
      const result = await this.accountManager.recycle.run({
        templateId: String(body?.templateId || ''),
        accountIds: Array.isArray(body?.accountIds) ? body.accountIds : undefined,
        dryRun: Boolean(body?.dryRun),
      });
      sendJson(res, 200, { ...result, view: this.accountManager.recycle.getView() });
      return;
    }

    // DELETE /api/matrix/recycle/history（清空回收执行记录）
    if (method === 'DELETE' && pathname === '/api/matrix/recycle/history') {
      this.accountManager.recycle.clearHistory();
      sendJson(res, 200, { ok: true });
      return;
    }

    // GET /api/matrix/export?includeCredentials=1
    if (method === 'GET' && pathname === '/api/matrix/export') {
      const raw = searchParams.get('includeCredentials');
      const includeCredentials = raw === '1' || raw === 'true';
      const data = this.accountManager.exportMatrix({ includeCredentials });
      sendJson(res, 200, { data });
      return;
    }

    // POST /api/matrix/import
    if (method === 'POST' && pathname === '/api/matrix/import') {
      const body = await readJsonBody(req);
      const result = this.accountManager.importMatrix({
        bundle: body?.bundle ?? body,
        mode: body?.mode || 'merge',
      });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      for (const updatedId of result.updatedIds) {
        this.pushPanelTick(updatedId, { force: true });
      }
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // 匹配 /api/accounts/:id、/api/accounts/:id/<subroute> 或 /api/accounts/:id/<subroute>/<subsub>
    const match = pathname.match(/^\/api\/accounts\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/);
    if (!match) {
      sendJson(res, 404, { error: '接口不存在' });
      return;
    }

    let accountId;
    try {
      accountId = decodeURIComponent(match[1]);
    } catch {
      sendJson(res, 400, { error: '账号 ID 编码无效' });
      return;
    }
    const subRoute = match[2] ? (match[3] ? `${match[2]}/${match[3]}` : match[2]) : '';

    // PATCH /api/accounts/:id
    if (method === 'PATCH' && !subRoute) {
      const body = await readJsonBody(req);
      const account = this.accountManager.updateAccount(accountId, body);
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { account, seq });
      return;
    }

    // DELETE /api/accounts/:id
    if (method === 'DELETE' && !subRoute) {
      const keepData = searchParams.get('keepData') === 'true';
      this.accountManager.deleteAccount(accountId, { keepData });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      sendJson(res, 200, { ok: true, seq });
      return;
    }

    // POST /api/accounts/:id/takeover
    if (method === 'POST' && subRoute === 'takeover') {
      const session = this.accountManager.requireSession(accountId);
      await readOptionalJsonBody(req);
      const { ticket } = await session.startTakeover();
      const playUrl = `/play/${encodeURIComponent(accountId)}?tk=${encodeURIComponent(ticket)}#/`;
      const account = session.getSummary();
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, playUrl, ticket, account, seq });
      return;
    }

    // POST /api/accounts/:id/takeover/sync-token（直连模式下弹窗收到新 sessionToken 后异步同步回后端）
    if (method === 'POST' && subRoute === 'takeover/sync-token') {
      const session = this.accountManager.requireSession(accountId);
      const ticket = extractTakeoverTicket(searchParams, req, accountId);
      if (!session.isValidTakeoverTicket(ticket)) {
        sendJson(res, 403, { error: '接管票据无效或已过期' });
        return;
      }
      session.markTakeoverPageLoaded();
      const body = await readOptionalJsonBody(req);
      const nextToken = typeof body?.sessionToken === 'string' ? body.sessionToken.trim() : '';
      if (nextToken && nextToken !== TAKEOVER_PASSWORD_PROXY_TOKEN) {
        session.syncTakeoverToken(nextToken);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /api/accounts/:id/takeover/keepalive（弹窗 BFCache 恢复或活跃保活：取消 pagehide 触发的误恢复倒计时）
    if (method === 'POST' && subRoute === 'takeover/keepalive') {
      const session = this.accountManager.requireSession(accountId);
      const ticket = extractTakeoverTicket(searchParams, req, accountId);
      if (!session.isValidTakeoverTicket(ticket)) {
        sendJson(res, 403, { error: '接管票据无效或已过期' });
        return;
      }
      await readOptionalJsonBody(req);
      session.markTakeoverPageLoaded();
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /api/accounts/:id/takeover/unload（弹窗 pagehide 信标：启动 F5 安全的断连宽限期，若未刷新则自动恢复托管）
    if (method === 'POST' && subRoute === 'takeover/unload') {
      const session = this.accountManager.requireSession(accountId);
      const ticket = extractTakeoverTicket(searchParams, req, accountId);
      if (!session.isValidTakeoverTicket(ticket)) {
        sendJson(res, 403, { error: '接管票据无效或已过期' });
        return;
      }
      await readOptionalJsonBody(req);
      session.scheduleTakeoverUnloadGrace();
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /api/accounts/:id/takeover/close
    if (method === 'POST' && subRoute === 'takeover/close') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readOptionalJsonBody(req);
      const reasonText =
        typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'window_closed';
      const changed = session.finishTakeover(`弹窗接管已关闭（${reasonText}），正在恢复无头托管`);
      const account = session.getSummary();
      const seq = changed ? this._bumpSeq() : this._stateSeq;
      if (changed) {
        this.broadcastAccountsSnapshot({ force: true });
        this.pushPanelTick(accountId, { force: true });
      }
      sendJson(res, 200, { ok: true, account, seq });
      return;
    }

    // POST /api/accounts/:id/action
    if (method === 'POST' && subRoute === 'action') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readJsonBody(req);
      if (!body || typeof body.action !== 'string' || !body.action) {
        sendJson(res, 400, { error: '缺少必填字段 action' });
        return;
      }
      await session.performAction(body.action, body.payload || {});
      const account = session.getSummary();
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, account, seq });
      return;
    }

    // POST /api/accounts/:id/config
    if (method === 'POST' && subRoute === 'config') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readJsonBody(req);
      if (!body || typeof body.config !== 'object' || body.config === null) {
        sendJson(res, 400, { error: '缺少有效的 config 配置对象' });
        return;
      }
      const prefs = session.updateControllerConfig(body.config, {
        preserveData: Boolean(body.preserveData),
      });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, prefs, seq });
      return;
    }

    // GET /api/accounts/:id/export?kind=full|config|logs
    if (method === 'GET' && subRoute === 'export') {
      const session = this.accountManager.requireSession(accountId);
      const kind = searchParams.get('kind') || 'config';
      if (kind === 'logs') {
        const text = await session.exportLogs();
        sendJson(res, 200, { text });
        return;
      }
      if (kind === 'full') {
        const data = await session.exportFullData();
        sendJson(res, 200, { data });
        return;
      }
      if (kind === 'config') {
        sendJson(res, 200, { data: session.getPrefs() });
        return;
      }
      sendJson(res, 400, { error: `不支持的导出类型：${kind}` });
      return;
    }

    // GET /api/accounts/:id/gem-synth/preview（获取背包 3 级以上宝石一键最优合成预览）
    if (method === 'GET' && subRoute === 'gem-synth/preview') {
      const preview = this.accountManager.previewGemSynth(accountId);
      sendJson(res, 200, preview);
      return;
    }

    // PUT|POST /api/accounts/:id/gem-synth/config（保存单账号宝石合成勾选与补符偏好）
    if ((method === 'PUT' || method === 'POST') && subRoute === 'gem-synth/config') {
      const body = await readJsonBody(req);
      const result = this.accountManager.saveGemSynthConfig(accountId, body || {});
      sendJson(res, 200, result);
      return;
    }

    // GET /api/accounts/:id/gem-synth/history（获取累计合成记录与数学期望统计）
    if (method === 'GET' && subRoute === 'gem-synth/history') {
      const history = this.accountManager.getGemSynthHistory(accountId);
      sendJson(res, 200, history);
      return;
    }

    // DELETE /api/accounts/:id/gem-synth/history（清空累计合成记录与期望统计）
    if (method === 'DELETE' && subRoute === 'gem-synth/history') {
      const history = this.accountManager.clearGemSynthHistory(accountId);
      sendJson(res, 200, history);
      return;
    }

    // POST /api/accounts/:id/gem-synth/execute（一键按数学最优策略合成背包 3 级及以上宝石）
    if (method === 'POST' && subRoute === 'gem-synth/execute') {
      const body = await readOptionalJsonBody(req);
      const result = await this.accountManager.executeGemSynth(accountId, body || {});
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ...result, seq });
      return;
    }

    // POST /api/accounts/:id/import
    if (method === 'POST' && subRoute === 'import') {
      const session = this.accountManager.requireSession(accountId);
      const body = await readJsonBody(req);
      await session.importData({
        config: body.config,
        data: body.data,
        logs: body.logs,
        preserveData: body.preserveData !== undefined ? Boolean(body.preserveData) : true,
      });
      const seq = this._bumpSeq();
      this.broadcastAccountsSnapshot({ force: true });
      this._pushStaticToSubscribers(accountId);
      this.pushPanelTick(accountId, { force: true });
      sendJson(res, 200, { ok: true, seq });
      return;
    }

    sendJson(res, 404, { error: '接口不存在' });
  }

  /**
   * 托管前端静态文件（带目录穿越防护）；若本地构建产物不存在且匹配游戏根路径静态资源（如 `/appearance/*`、`/gems/*`、`/fonts/*` 等），
   * 自动回源代理至对应游戏服务器，否则按 SPA 规则回退至 `index.html` 或未构建提示页。
   *
   * @param {string} pathname URL 路径
   * @param {string} rawSearch 原始查询字符串
   * @param {string} method HTTP 方法（GET 或 HEAD）
   * @param {http.IncomingMessage} req HTTP 请求
   * @param {http.ServerResponse} res HTTP 响应
   * @returns {Promise<void>}
   */
  async _serveStatic(pathname, rawSearch, method, req, res) {
    const headOnly = method === 'HEAD';
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { error: '请求路径无效' });
      return;
    }
    if (decodedPath.includes('\0')) {
      sendJson(res, 400, { error: '请求路径无效' });
      return;
    }

    // 显式拦截上游根域 Service Worker 注册请求，防止接管弹窗在本地控制域安装根级 SW 劫持控制台
    const swHeader = String(req.headers?.['service-worker'] || '').toLowerCase();
    const fetchDest = String(req.headers?.['sec-fetch-dest'] || '').toLowerCase();
    if (
      decodedPath === '/static-cache-sw.js' ||
      swHeader === 'script' ||
      fetchDest === 'serviceworker'
    ) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      if (!headOnly) res.end('Not Found');
      else res.end();
      return;
    }

    const relative = decodedPath.replace(/^\/+/, '');
    const safePrefix = this.webDistDir.endsWith(path.sep)
      ? this.webDistDir
      : this.webDistDir + path.sep;

    if (relative) {
      const candidate = path.resolve(this.webDistDir, relative);
      if (
        (candidate === this.webDistDir || candidate.startsWith(safePrefix)) &&
        fs.existsSync(candidate) &&
        fs.statSync(candidate).isFile()
      ) {
        const ext = path.extname(candidate).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const content = fs.readFileSync(candidate);
        const cacheControl =
          ext === '.html'
            ? 'no-cache, no-store, must-revalidate'
            : relative.startsWith('assets/')
              ? 'public, max-age=31536000, immutable'
              : 'no-cache';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': content.length,
          'Cache-Control': cacheControl,
        });
        if (!headOnly) res.end(content);
        else res.end();
        return;
      }

      // 本地构建目录未命中时，若属于游戏静态资源路径（如内联 CSS url(/appearance/...) 漏网请求），直接 302 重定向至官方 CDN / 游戏源站由本地浏览器直连拉取（零服务器字节中转）
      if (isProxyableGameAssetPath(decodedPath)) {
        const serverUrl = this._resolveGameServerUrlForAsset(req);
        let serverOrigin = '';
        try {
          serverOrigin = new URL(serverUrl).origin;
        } catch {
          sendJson(res, 400, { error: '上游区服静态资源地址无效' });
          return;
        }
        const redirectOrigin = this._cdnOriginByServerOrigin.get(serverOrigin);
        // 无官方 CDN 时游戏服源站不带 CORS，302 跨源会导致字体等 CORS 资源加载失败，改为同源透明代理
        if (!redirectOrigin) {
          await this._proxyUpstreamGameAsset(serverUrl, pathname.replace(/^\/+/, ''), rawSearch, method, req, res);
          return;
        }
        let redirectTarget;
        try {
          redirectTarget = new URL(`/${pathname.replace(/^\/+/, '')}${rawSearch || ''}`, redirectOrigin);
        } catch {
          sendJson(res, 400, { error: '静态资源重定向地址无效' });
          return;
        }
        if (redirectTarget.origin !== redirectOrigin) {
          sendJson(res, 400, { error: '禁止跨源重定向静态资源' });
          return;
        }
        res.writeHead(302, {
          Location: redirectTarget.toString(),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
    }

    const indexPath = path.join(this.webDistDir, 'index.html');
    if (!fs.existsSync(indexPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (!headOnly) res.end(FALLBACK_NOT_BUILT_HTML);
      else res.end();
      return;
    }

    const content = fs.readFileSync(indexPath);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': content.length,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
    });
    if (!headOnly) res.end(content);
    else res.end();
  }

  /**
   * 启动 HTTP 与 WebSocket 监听。
   *
   * @param {object} [options] 监听地址选项
   * @param {string} [options.host='127.0.0.1'] 监听主机
   * @param {number} [options.port=3210] 监听端口（支持 0 随机端口）
   * @returns {Promise<{ host: string, port: number, url: string }>} 实际监听信息
   */
  listen({ host = '127.0.0.1', port = 3210 } = {}) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer.off('error', onError);
        const addr = this.httpServer.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const actualHost = typeof addr === 'object' && addr ? addr.address : host;
        this._startBroadcastTimers();
        resolve({
          host: actualHost,
          port: actualPort,
          url: `http://${host}:${actualPort}`,
        });
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(port, host);
    });
  }

  /**
   * 停止广播定时器、关闭所有客户端连接并释放监听端口。
   *
   * @returns {Promise<void>}
   */
  async close() {
    this._stopBroadcastTimers();
    this.accountManager.off('accountsChanged', this._onAccountsChanged);
    this.accountManager.off('accountPanelUpdate', this._onAccountPanelUpdate);
    this.accountManager.off('accountStaticUpdate', this._onAccountStaticUpdate);
    this.accountManager.off('recycleProgress', this._onRecycleProgress);
    this.accountManager.off('itemTransferProgress', this._onItemTransferProgress);
    this._lastItemTransferProgressPhase?.clear();

    for (const client of [...this.clients]) {
      try {
        client.ws.terminate();
      } catch {
        // 忽略关闭异常
      }
    }
    this.clients.clear();

    for (const pair of [...this.playProxyPairs]) {
      try {
        pair.clientWs.terminate();
      } catch {
        // 忽略关闭异常
      }
      try {
        pair.upstreamWs.terminate();
      } catch {
        // 忽略关闭异常
      }
    }
    this.playProxyPairs.clear();

    await new Promise((resolve) => this.playWss.close(() => resolve()));
    await new Promise((resolve) => this.wss.close(() => resolve()));
    if (this.httpServer.listening) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
    }
  }
}
