import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SCRIPT_PATH = path.resolve(__dirname, '../../tl-autopilot.user.js');

const PANEL_MARKER = '  const TLPanel = (() => {';
const AUTO_INIT_MARKER = "\n  if (\n    location.protocol === 'https:' &&";

const headlessScriptCache = new Map();
const browserBundleCache = new Map();

/**
 * 读取原版 tl-autopilot.user.js 源码。
 *
 * @param {string} [scriptPath] 脚本文件路径（默认仓库根目录 tl-autopilot.user.js）
 * @returns {string} 原始脚本源码
 */
function readUserscriptSource(scriptPath = DEFAULT_SCRIPT_PATH) {
  return fs.readFileSync(scriptPath, 'utf8');
}

/**
 * 获取或编译无头 VM 脚本（仅包含 TLPolicy + TLRuntime + TLUpdates，跳过 TLPanel 与自动挂载块）。
 *
 * @param {string} [scriptPath] 脚本路径
 * @returns {vm.Script} 已编译的 VM 脚本对象
 */
function getCompiledHeadlessScript(scriptPath = DEFAULT_SCRIPT_PATH) {
  if (headlessScriptCache.has(scriptPath)) {
    return headlessScriptCache.get(scriptPath);
  }
  const source = readUserscriptSource(scriptPath);
  const panelIdx = source.indexOf(PANEL_MARKER);
  if (panelIdx < 0) {
    throw new Error(`无法在脚本中定位 TLPanel 边界：${scriptPath}`);
  }
  const headlessCode =
    source.slice(0, panelIdx) +
    '\n  globalThis.__TL_HEADLESS_EXPORT__ = { TLPolicy, TLRuntime, TLUpdates };\n})();\n';
  const compiled = new vm.Script(headlessCode, { filename: 'tl-autopilot.headless.js' });
  headlessScriptCache.set(scriptPath, compiled);
  return compiled;
}

/**
 * 生成可安全供管理端浏览器加载的 /vendor/tl-autopilot-browser.js 源码。
 * 暴露 window.__TL_CORE__ 与 window.TLPolicy / TLRuntime / TLUpdates / TLPanel，且移除域名自动启动逻辑。
 *
 * @param {string} [scriptPath] 原版脚本路径
 * @returns {string} 浏览器端可用脚本文本
 */
export function buildBrowserVendorBundle(scriptPath = DEFAULT_SCRIPT_PATH) {
  if (browserBundleCache.has(scriptPath)) {
    return browserBundleCache.get(scriptPath);
  }
  const source = readUserscriptSource(scriptPath);
  const initIdx = source.indexOf(AUTO_INIT_MARKER);
  if (initIdx < 0) {
    throw new Error(`无法在脚本中定位自动挂载入口：${scriptPath}`);
  }
  const bundle =
    source.slice(0, initIdx) +
    '\n  window.__TL_CORE__ = { TLPolicy, TLRuntime, TLUpdates, TLPanel };\n' +
    '  window.TLPolicy = TLPolicy;\n' +
    '  window.TLRuntime = TLRuntime;\n' +
    '  window.TLUpdates = TLUpdates;\n' +
    '  window.TLPanel = TLPanel;\n' +
    '})();\n';
  browserBundleCache.set(scriptPath, bundle);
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
 * @returns {object} 兼容 Controller / TLPanel 的 updates 桩对象
 */
function createUpdatesStub(TLUpdates) {
  const version = '1.6.11';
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
  const compiled = getCompiledHeadlessScript(scriptPath);
  compiled.runInContext(context);

  const exported = sandbox.__TL_HEADLESS_EXPORT__;
  if (!exported?.TLPolicy || !exported?.TLRuntime) {
    throw new Error('初始化无头脚本运行时失败：未导出 TLPolicy 或 TLRuntime');
  }
  const { TLPolicy, TLRuntime, TLUpdates } = exported;

  const controller = new TLRuntime.Controller({ logStore });
  controller.updates = createUpdatesStub(TLUpdates);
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
