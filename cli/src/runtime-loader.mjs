import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
/** 运行期挂机脚本默认保存路径（位于 cli/data/ 下，不纳入 Git 追踪） */
export const DEFAULT_SCRIPT_PATH = path.resolve(__dirname, '../data/tl-autopilot.user.js');
/** 历史版本仓库根目录脚本路径（仅用于旧部署一次性平滑迁移） */
export const LEGACY_REPO_SCRIPT_PATH = path.resolve(__dirname, '../../tl-autopilot.user.js');

const PANEL_MARKER_RE = /\r?\n[ \t]*const TLPanel\s*=\s*\(\(\)\s*=>\s*\{/;
const AUTO_INIT_MARKER_RE = /\r?\n[ \t]*if\s*\(\s*location\.protocol\s*===\s*'https:'\s*&&/;
const MIN_USERSCRIPT_BYTES = 50000;

/** 商会自定义上架与采购规则列表扩容后的最大条数 */
export const TRADE_MAX_RULES = 200;

/**
 * 在不改动磁盘原版脚本文件的前提下，动态增强 TLPolicy 与 TLPanel 的商会交易规则能力：
 * 1. 将自动上架/采购规则条数上限由 10 条扩容至 200 条；
 * 2. 允许上架规则（sell）除物品 ID 与大类外，直接使用精确物品名称配置（无需背包中先持有该物品）；
 * 3. 同轮上架规划按规则先后顺序对同一物品 ID 去重，支持“特定物品规则优先、大类规则兜底”组合。
 *
 * @param {string} source 原始脚本切片源码
 * @returns {string} 增强后的源码
 */
export function enhanceUserscriptTradeSource(source) {
  let out = String(source || '');

  out = out.replace(
    /const item = tradeCategoryKey\(rule\.item\)\s*\?\s*rule\.item\s*:\s*tradePositiveId\(rule\.item\)\s*&&\s*Number\.isSafeInteger\(Number\(rule\.item\)\)\s*\?\s*Number\(rule\.item\)\s*:\s*0;/,
    "const item = tradeCategoryKey(rule.item) ? rule.item : tradePositiveId(rule.item) && Number.isSafeInteger(Number(rule.item)) ? Number(rule.item) : typeof rule.item === 'string' && rule.item.trim() ? rule.item.trim() : 0;",
  );

  out = out.replace(
    /function tradeRuleList\(value,\s*kind\)\s*\{\s*const rules = array\(value\)\.slice\(0,\s*10\),/,
    `function tradeRuleList(value, kind) {\n      const rules = array(value).slice(0, ${TRADE_MAX_RULES}),`,
  );

  out = out.replace(
    /const tradeSellMatches = \(rule,\s*entry\)\s*=>\s*typeof rule\.item === 'number'\s*\?\s*rule\.item === entry\.id\s*:\s*rule\.item === tradeCategory\(entry\.template\);/,
    "const tradeSellMatches = (rule, entry) => typeof rule.item === 'number' ? rule.item === entry.id : tradeCategoryKey(rule.item) ? rule.item === tradeCategory(entry.template) : Boolean(rule.item) && tradeNameMatches(rule.item, entry);",
  );

  out = out.replace(
    /return active\.flatMap\(rule => items\.map\(item => tradeSellPlan\(rule,\s*item,\s*warehouse\?\.get\(item\.id\)\)\)\.filter\(Boolean\)\)\s*\.slice\(0,\s*room\);/,
    'const claimedSellItemIds = new Set(); return active.flatMap(rule => items.map(item => { if (claimedSellItemIds.has(item.id)) return null; const plan = tradeSellPlan(rule, item, warehouse?.get(item.id)); if (plan) claimedSellItemIds.add(item.id); return plan; }).filter(Boolean)).slice(0, room);',
  );

  out = out.replace(
    /if\s*\(action === 'tradeAdd'\s*&&\s*rules\.length < 10\)/,
    `if (action === 'tradeAdd' && rules.length < ${TRADE_MAX_RULES})`,
  );

  out = out.replace(
    /const add = rules\.length < 10 \?/,
    `const add = rules.length < ${TRADE_MAX_RULES} ?`,
  );

  return out;
}

const headlessScriptCache = new Map();
const browserBundleCache = new Map();
const scriptVersionCache = new Map();

/**
 * 解析油猴脚本头部的 ==UserScript== 元数据（@version / @name / @description / @downloadURL 等）。
 *
 * @param {string} source 脚本源码文本
 * @returns {{ name: string, version: string, description: string, downloadURL: string, updateURL: string, author: string }} 解析后的元数据
 */
export function parseScriptMetadata(source) {
  const text = String(source || '');
  const meta = {
    name: '',
    version: '',
    description: '',
    downloadURL: '',
    updateURL: '',
    author: '',
  };
  const headerMatch = text.match(/\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/);
  if (!headerMatch) return meta;
  const lines = headerMatch[1].split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*\/\/\s*@([A-Za-z0-9_-]+)\s+(.+?)\s*$/);
    if (!m) continue;
    const [, key, val] = m;
    if (key in meta && !meta[key]) {
      meta[key] = val.trim();
    }
  }
  return meta;
}

/**
 * 依据脚本源码生成无头 VM 切片代码。
 *
 * @param {string} source 完整脚本源码
 * @param {string} [label='tl-autopilot.user.js'] 错误提示标识
 * @returns {string} 无头 VM 代码字符串
 */
function sliceHeadlessSource(source, label = 'tl-autopilot.user.js') {
  const match = PANEL_MARKER_RE.exec(source);
  if (!match) {
    throw new Error(`无法在脚本中定位 TLPanel 边界：${label}`);
  }
  return (
    enhanceUserscriptTradeSource(source.slice(0, match.index)) +
    `\n  TLPolicy.TRADE_MAX_RULES = ${TRADE_MAX_RULES};\n` +
    '  globalThis.__TL_HEADLESS_EXPORT__ = { TLPolicy, TLRuntime, TLUpdates };\n})();\n'
  );
}

/**
 * 依据脚本源码生成供 Web 控制台浏览器端加载的内核脚本源码。
 *
 * @param {string} source 完整脚本源码
 * @param {string} [label='tl-autopilot.user.js'] 错误提示标识
 * @returns {string} 浏览器端可用代码字符串
 */
function sliceBrowserBundleSource(source, label = 'tl-autopilot.user.js') {
  const match = AUTO_INIT_MARKER_RE.exec(source);
  if (!match) {
    throw new Error(`无法在脚本中定位自动挂载入口：${label}`);
  }
  return (
    enhanceUserscriptTradeSource(source.slice(0, match.index)) +
    `\n  TLPolicy.TRADE_MAX_RULES = ${TRADE_MAX_RULES};\n` +
    '  window.__TL_CORE__ = { TLPolicy, TLRuntime, TLUpdates, TLPanel };\n' +
    '  window.TLPolicy = TLPolicy;\n' +
    '  window.TLRuntime = TLRuntime;\n' +
    '  window.TLUpdates = TLUpdates;\n' +
    '  window.TLPanel = TLPanel;\n' +
    '})();\n'
  );
}

/**
 * 校验下载或待恢复的 tl-autopilot.user.js 源码结构、元数据与 JS 语法完整性。
 * 只有通过全部边界识别与 vm.Script 编译校验的脚本才允许落盘，防止损坏现有运行环境。
 *
 * @param {string} source 待校验的脚本源码
 * @param {string} [label='remote'] 来源标签
 * @returns {{ valid: true, meta: object, size: number }} 校验通过的元数据与字节数
 */
export function validateUserscriptSource(source, label = 'remote') {
  if (typeof source !== 'string' || !source.trim()) {
    throw new Error('脚本内容为空，无法通过安全校验');
  }
  const size = Buffer.byteLength(source, 'utf8');
  if (size < MIN_USERSCRIPT_BYTES) {
    throw new Error(`脚本体积异常偏小（${size} 字节），疑似下载不完整或命中错误页面`);
  }
  const meta = parseScriptMetadata(source);
  if (!meta.version) {
    throw new Error('脚本缺少有效的 ==UserScript== @version 头信息，已拒绝写入');
  }
  const headlessCode = sliceHeadlessSource(source, label);
  const browserCode = sliceBrowserBundleSource(source, label);
  try {
    new vm.Script(headlessCode, { filename: 'tl-autopilot.headless.validate.js' });
    new vm.Script(browserCode, { filename: 'tl-autopilot.browser.validate.js' });
  } catch (err) {
    throw new Error(`脚本语法校验失败：${err.message}`);
  }
  return { valid: true, meta, size };
}

/**
 * 清除指定或全部路径的已编译无头脚本与浏览器内核缓存（脚本更新或回滚后调用）。
 *
 * @param {string | null} [scriptPath=null] 可选脚本路径；为空时清空全部缓存
 */
export function clearRuntimeScriptCache(scriptPath = null) {
  if (!scriptPath) {
    headlessScriptCache.clear();
    browserBundleCache.clear();
    scriptVersionCache.clear();
    return;
  }
  const resolved = path.resolve(scriptPath);
  for (const key of [scriptPath, resolved]) {
    headlessScriptCache.delete(key);
    browserBundleCache.delete(key);
    scriptVersionCache.delete(key);
  }
}

/**
 * 读取本地运行期 tl-autopilot.user.js 源码。
 *
 * @param {string} [scriptPath] 脚本文件路径（默认 cli/data/tl-autopilot.user.js）
 * @returns {string} 原始脚本源码
 */
function readUserscriptSource(scriptPath = DEFAULT_SCRIPT_PATH) {
  const resolved = path.resolve(scriptPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`未找到挂机核心脚本文件：${resolved}（请启动服务自动下载或在控制台点击更新脚本）`);
  }
  return fs.readFileSync(resolved, 'utf8');
}

/**
 * 获取或编译无头 VM 脚本（仅包含 TLPolicy + TLRuntime + TLUpdates，跳过 TLPanel 与自动挂载块）。
 *
 * @param {string} [scriptPath] 脚本路径
 * @returns {{ compiled: vm.Script, version: string }} 已编译的 VM 脚本对象与版本号
 */
function getCompiledHeadlessScript(scriptPath = DEFAULT_SCRIPT_PATH) {
  const cacheKey = path.resolve(scriptPath);
  if (headlessScriptCache.has(cacheKey)) {
    return {
      compiled: headlessScriptCache.get(cacheKey),
      version: scriptVersionCache.get(cacheKey) || '0.0.0',
    };
  }
  const source = readUserscriptSource(cacheKey);
  const meta = parseScriptMetadata(source);
  const headlessCode = sliceHeadlessSource(source, cacheKey);
  const compiled = new vm.Script(headlessCode, { filename: 'tl-autopilot.headless.js' });
  const version = meta.version || '0.0.0';
  headlessScriptCache.set(cacheKey, compiled);
  scriptVersionCache.set(cacheKey, version);
  return { compiled, version };
}

/**
 * 生成可安全供管理端浏览器加载的 /vendor/tl-autopilot-browser.js 源码。
 * 暴露 window.__TL_CORE__ 与 window.TLPolicy / TLRuntime / TLUpdates / TLPanel，且移除域名自动启动逻辑。
 *
 * @param {string} [scriptPath] 原版脚本路径
 * @returns {string} 浏览器端可用脚本文本
 */
export function buildBrowserVendorBundle(scriptPath = DEFAULT_SCRIPT_PATH) {
  const cacheKey = path.resolve(scriptPath);
  if (browserBundleCache.has(cacheKey)) {
    return browserBundleCache.get(cacheKey);
  }
  const source = readUserscriptSource(cacheKey);
  const bundle = sliceBrowserBundleSource(source, cacheKey);
  browserBundleCache.set(cacheKey, bundle);
  return bundle;
}

/**
 * 依据账号 serverUrl 构造模拟的 window.location 对象，并将 location.reload 安全重定向至重连回调。
 *
 * @param {string} serverUrl 游戏服务端地址
 * @param {Function} [onReloadRequest] 触发刷新时的回调函数
 * @returns {object} 轻量 location 对象
 */
function createLocationStub(serverUrl, onReloadRequest) {
  let parsed;
  try {
    parsed = new URL(serverUrl || 'https://tl2.jayczee.top:11212');
  } catch {
    parsed = new URL('https://tl2.jayczee.top:11212');
  }
  return {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port,
    host: parsed.host,
    origin: parsed.origin,
    href: parsed.href,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: '',
    reload() {
      onReloadRequest?.();
    },
  };
}

/**
 * 构造无头模式下的轻量更新检查桩对象，避免 headless CLI 发起外网检查或自动刷新。
 *
 * @param {object} TLUpdates VM 内导出的 TLUpdates 模块
 * @param {string} [scriptVersion='1.6.11'] 当前已加载脚本的 @version 版本号
 * @returns {object} 兼容 Controller / TLPanel 的 updates 桩对象
 */
function createUpdatesStub(TLUpdates, scriptVersion = '1.6.11') {
  const version = scriptVersion || '1.6.11';
  const page = TLUpdates?.PAGE || 'https://github.com/YatsukiRenka/tl-idle-helper/releases';
  const installUrl =
    TLUpdates?.INSTALL ||
    'https://raw.githubusercontent.com/YatsukiRenka/tl-idle-helper/main/tl-autopilot.user.js';
  const greasyForkPage =
    typeof TLUpdates?.greasyForkPage === 'function'
      ? TLUpdates.greasyForkPage(TLUpdates.GREASYFORK_ID || 606230)
      : '';
  return {
    currentVersion: version,
    busy: false,
    onChange() {},
    start() {},
    stop() {},
    dismiss() {},
    closeDialog() {},
    markApply() {},
    async check() {
      return this.status();
    },
    status() {
      return {
        busy: false,
        currentVersion: version,
        latestVersion: null,
        checkedAt: null,
        nextCheckAt: null,
        daily: false,
        newer: false,
        important: false,
        dialog: false,
        notes: null,
        error: '',
        dismissed: false,
        page,
        greasyForkPage,
        installUrl,
        apply: { tries: 0, lastAt: null, exhausted: false },
      };
    },
  };
}

/**
 * 为单个账号创建完全隔离的 node:vm 运行环境，加载 TLPolicy + TLRuntime，
 * 实例化 Controller 并注入无头 Bridge 桥接钩子。
 *
 * @param {object} options 运行时依赖配置
 * @param {string} [options.serverUrl] 游戏服务端 URL
 * @param {object} options.localStorage 单账号隔离 FileLocalStorage 实例
 * @param {object} options.sessionStorage 单账号隔离 MemoryStorage 实例
 * @param {object} options.logStore 单账号隔离 FileLogStore 实例
 * @param {import('./character-store.mjs').CharacterStore} options.characterStore 角色状态仓库
 * @param {import('./character-store.mjs').ShopStore} options.shopStore 商店状态仓库
 * @param {Function} options.getBattleState 获取战斗快照回调
 * @param {Function} options.setBattle 启停战斗回调
 * @param {Function} [options.onReloadRequest] 策略触发 location.reload 时的重连回调
 * @param {Function} [options.onPaint] Controller.paint 触发时的通知回调
 * @param {string} [options.scriptPath] 可选脚本路径（默认仓库根 tl-autopilot.user.js）
 * @returns {{ TLPolicy: object, TLRuntime: object, TLUpdates: object, controller: object, bridge: object, dispose: Function }} 运行时句柄
 */
export function createHeadlessRuntime({
  serverUrl = 'https://tl2.jayczee.top:11212',
  localStorage,
  sessionStorage,
  logStore,
  characterStore,
  shopStore,
  getBattleState,
  setBattle,
  onReloadRequest,
  onPaint,
  scriptPath = DEFAULT_SCRIPT_PATH,
}) {
  const activeTimeouts = new Set();
  const activeIntervals = new Set();
  const windowListeners = new Map();
  let disposed = false;

  const trackedSetTimeout = (fn, ms, ...args) => {
    if (disposed) return 0;
    const handle = setTimeout(() => {
      activeTimeouts.delete(handle);
      if (!disposed) fn(...args);
    }, ms);
    handle.unref?.();
    activeTimeouts.add(handle);
    return handle;
  };

  const trackedClearTimeout = (handle) => {
    activeTimeouts.delete(handle);
    clearTimeout(handle);
  };

  const trackedSetInterval = (fn, ms, ...args) => {
    if (disposed) return 0;
    const handle = setInterval(() => {
      if (!disposed) fn(...args);
    }, ms);
    handle.unref?.();
    activeIntervals.add(handle);
    return handle;
  };

  const trackedClearInterval = (handle) => {
    activeIntervals.delete(handle);
    clearInterval(handle);
  };

  /** 供 Bridge.installSocketHook() 挂钩的轻量 WebSocket 占位类 */
  class StubWebSocket {
    constructor(url) {
      this.url = String(url || '');
      this.readyState = 3;
    }
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  }

  const locationStub = createLocationStub(serverUrl, onReloadRequest);
  const documentStub = {
    hidden: false,
    documentElement: null,
    head: null,
    body: null,
    baseURI: locationStub.href,
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getElementById() {
      return null;
    },
  };

  const sandbox = {
    // 与宿主共享 Map / Set 构造函数，避免跨 VM instanceof Map 判定失效
    Map,
    Set,
    WeakMap,
    WeakSet,
    URL,
    Date,
    Intl,
    crypto,
    performance,
    console,
    structuredClone,
    queueMicrotask,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    localStorage,
    sessionStorage,
    location: locationStub,
    document: documentStub,
    navigator: {},
    WebSocket: StubWebSocket,
    Worker: undefined,
    MutationObserver: undefined,
    indexedDB: undefined,
    addEventListener(type, fn) {
      if (typeof fn !== 'function') return;
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    reportError(err) {
      console.error('[TLRuntime]', err);
    },
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  const { compiled, version: scriptVersion } = getCompiledHeadlessScript(scriptPath);
  compiled.runInContext(context);

  const exported = sandbox.__TL_HEADLESS_EXPORT__;
  if (!exported?.TLPolicy || !exported?.TLRuntime) {
    throw new Error('初始化无头脚本运行时失败：未导出 TLPolicy 或 TLRuntime');
  }
  const { TLPolicy, TLRuntime, TLUpdates } = exported;

  const controller = new TLRuntime.Controller({ logStore });
  controller.updates = createUpdatesStub(TLUpdates, scriptVersion);
  controller.panel = {
    paint() {
      if (!disposed) onPaint?.();
    },
  };

  const storeMap = new Map([
    ['character', characterStore],
    ['shop', shopStore],
  ]);

  const bridge = controller.bridge;
  bridge.character = () => characterStore;
  bridge.stores = () => storeMap;
  bridge.battle = () => getBattleState();
  bridge.setBattle = (start) => setBattle(start);
  bridge.nativeNpc = () => true;
  bridge.closeOwnedWindows = () => {};
  bridge.closeArenaResult = () => false;
  bridge.reconnectVisible = () => false;

  /**
   * 销毁当前账号的 VM 托管运行时：刷新统计与日志并彻底回收所有定时器。
   */
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      controller.timer?.stop();
    } catch {
      // 忽略停止异常
    }
    try {
      if (controller.logPruneTimer) trackedClearInterval(controller.logPruneTimer);
    } catch {
      // 忽略清理异常
    }
    try {
      controller.stats?.flush();
      controller.mapRates?.flush();
      controller.pendingMapRates?.forEach((rates) => rates.flush());
      const flushResult = controller.flushLogs?.();
      if (flushResult && typeof flushResult.catch === 'function') {
        flushResult.catch(() => {});
      }
    } catch {
      // 忽略退出刷盘异常
    }
    for (const handle of activeTimeouts) clearTimeout(handle);
    for (const handle of activeIntervals) clearInterval(handle);
    activeTimeouts.clear();
    activeIntervals.clear();
    controller.panel = null;
  };

  return {
    TLPolicy,
    TLRuntime,
    TLUpdates,
    controller,
    bridge,
    dispose,
  };
}
