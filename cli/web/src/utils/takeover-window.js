/**
 * 弹窗接管（Popup Takeover）窗口生命周期管理工具。
 * 负责在用户点击同步调用栈内即时开启防拦截窗口、写入暗黑鎏金过渡加载页、
 * 轮询检测窗口关闭以自动恢复无头挂机托管，并在手动恢复时同步回收窗口引用。
 */

const DEFAULT_POPUP_FEATURES =
  'width=1280,height=860,menubar=no,toolbar=no,location=no,status=no';

/**
 * 转义 HTML 特殊字符，防止账号备注或角色名注入过渡页 DOM。
 * @param {unknown} value 原始文本
 * @returns {string} 转义后的安全字符串
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 生成暗黑鎏金风格的弹窗接管过渡加载页 HTML（无外部依赖、零 Emoji）。
 * @param {{ label?: string, roleName?: string }} [meta] 账号展示元信息
 * @returns {string} 完整 HTML 文档字符串
 */
export function buildTakeoverLoadingHtml(meta = {}) {
  const label = escapeHtml(meta.label || '目标角色');
  const roleName = meta.roleName ? escapeHtml(meta.roleName) : '';
  const identityLine = roleName ? `${label} · ${roleName}` : label;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>正在接管 · ${label}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      background:
        radial-gradient(560px 260px at 50% 34%, rgba(226, 189, 107, 0.14), transparent 72%),
        linear-gradient(180deg, #121318 0%, #0b0c10 100%);
      color: #f2f0ea;
      font-family: 'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .stage {
      width: min(440px, 88vw);
      padding: 36px 32px;
      border-radius: 16px;
      background: linear-gradient(180deg, rgba(28, 30, 38, 0.92) 0%, rgba(18, 19, 24, 0.96) 100%);
      border: 1px solid rgba(226, 189, 107, 0.34);
      box-shadow: 0 28px 80px rgba(0, 0, 0, 0.6), inset 0 1px 0 rgba(242, 211, 138, 0.16);
      text-align: center;
    }
    .orb {
      position: relative;
      width: 58px;
      height: 58px;
      margin: 0 auto 20px;
    }
    .orb-ring {
      position: absolute;
      inset: 0;
      border-radius: 50%;
      border: 2px solid rgba(226, 189, 107, 0.16);
      border-top-color: #f2d38a;
      border-right-color: rgba(226, 189, 107, 0.6);
      animation: spin 1.05s cubic-bezier(0.45, 0.15, 0.55, 0.85) infinite;
    }
    .orb-core {
      position: absolute;
      inset: 14px;
      border-radius: 50%;
      background: radial-gradient(circle, rgba(242, 211, 138, 0.38) 0%, rgba(226, 189, 107, 0.08) 70%);
      border: 1px solid rgba(242, 211, 138, 0.45);
      animation: pulse 1.8s ease-in-out infinite;
    }
    .eyebrow {
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.18em;
      color: #e2bd6b;
      margin-bottom: 8px;
    }
    .title {
      font-size: 16px;
      font-weight: 600;
      color: #f4f2ec;
      line-height: 1.45;
      margin-bottom: 10px;
    }
    .identity {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 999px;
      background: rgba(226, 189, 107, 0.13);
      border: 1px solid rgba(226, 189, 107, 0.28);
      color: #ffe9ad;
      font-size: 12.5px;
      font-weight: 500;
      margin-bottom: 18px;
    }
    .hint {
      font-size: 12px;
      color: #9e9a91;
      line-height: 1.6;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
    @keyframes pulse {
      0%, 100% { transform: scale(0.92); opacity: 0.72; }
      50% { transform: scale(1.06); opacity: 1; }
    }
  </style>
</head>
<body>
  <div class="stage">
    <div class="orb" aria-hidden="true">
      <div class="orb-ring"></div>
      <div class="orb-core"></div>
    </div>
    <div class="eyebrow">TL MATRIX · POPUP TAKEOVER</div>
    <div class="title">正在停战让位并注入会话连接角色…</div>
    <div class="identity">${identityLine}</div>
    <div class="hint">接管期间将暂停无头自动托管，关闭本窗口后系统将自动恢复后台挂机。</div>
  </div>
</body>
</html>`;
}

/**
 * 安全判断弹窗引用是否已关闭。
 * @param {Window|null|undefined} win 浏览器窗口对象
 * @returns {boolean} 是否已关闭或不可用
 */
function isWindowClosed(win) {
  if (!win) return true;
  try {
    return Boolean(win.closed);
  } catch {
    return true;
  }
}

/**
 * 创建弹窗接管窗口管理器。
 * @param {object} options 依赖注入配置
 * @param {(url: string, name: string, features: string) => Window|null} [options.openWindow] 打开弹窗实现
 * @param {(id: string) => Promise<object>} options.startTakeover 启动接管 API
 * @param {(id: string, reason?: string) => Promise<object>} options.closeTakeover 结束接管 API
 * @param {(id: string) => object|null|undefined} [options.getAccount] 读取本地账号摘要
 * @param {(account: object, seq?: number) => void} [options.onAccountUpdated] 同步账号摘要回调
 * @param {(id: string, busy: boolean) => void} [options.setAccountBusy] 切换账号忙碌态回调
 * @param {(type: string, text: string) => void} [options.notify] 全局消息提示函数
 * @param {typeof setInterval} [options.setIntervalFn] 定时器构造器（便于单测注入）
 * @param {typeof clearInterval} [options.clearIntervalFn] 定时器清理器（便于单测注入）
 * @param {number} [options.pollMs=500] 窗口关闭轮询周期（毫秒）
 * @returns {object} 接管管理器实例
 */
export function createTakeoverWindowManager(options) {
  const {
    openWindow = (url, name, features) => window.open(url, name, features),
    startTakeover,
    closeTakeover,
    getAccount = () => null,
    onAccountUpdated = () => {},
    setAccountBusy = () => {},
    notify = () => {},
    setIntervalFn = (...args) => setInterval(...args),
    clearIntervalFn = (timer) => clearInterval(timer),
    pollMs = 500,
  } = options;

  /** @type {Map<string, Window>} 已打开的接管弹窗引用表 */
  const windows = new Map();
  /** @type {Set<string>} 已成功跳转至游戏地址的账号集合 */
  const loadedIds = new Set();
  /** @type {Set<string>} 正在等待 startTakeover 响应的账号集合 */
  const openingIds = new Set();
  let pollTimer = null;

  /**
   * 停止轮询定时器（当没有任何活跃接管窗口时释放计时器）。
   */
  function stopPollingIfIdle() {
    if (windows.size === 0 && pollTimer != null) {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
  }

  /**
   * 通知后端某账号的接管窗口已关闭并同步恢复最新摘要。
   * @param {string} id 账号 ID
   * @param {string} [reason='window_closed'] 关闭原因
   */
  async function notifyWindowClosed(id, reason = 'window_closed') {
    const account = getAccount(id);
    const prefix = account?.label ? `「${account.label}」` : '';
    notify('info', `${prefix}接管窗口已关闭，正在自动恢复挂机托管`);
    try {
      const res = await closeTakeover(id, reason);
      if (res?.account) {
        onAccountUpdated(res.account, res.seq);
      }
    } catch (err) {
      notify('error', `自动恢复托管失败：${err?.message || '未知错误'}`);
    }
  }

  /**
   * 定时扫描已打开的弹窗引用，发现关闭后立即移除记录并触发自动恢复。
   */
  function checkClosedWindows() {
    if (windows.size === 0) {
      stopPollingIfIdle();
      return;
    }
    const closedIds = [];
    for (const [id, win] of windows.entries()) {
      if (openingIds.has(id)) continue;
      if (isWindowClosed(win)) {
        closedIds.push(id);
      }
    }
    for (const id of closedIds) {
      windows.delete(id);
      loadedIds.delete(id);
      void notifyWindowClosed(id, 'window_closed');
    }
    stopPollingIfIdle();
  }

  /**
   * 确保窗口关闭轮询器处于启动状态。
   */
  function ensurePolling() {
    if (pollTimer == null && windows.size > 0) {
      pollTimer = setIntervalFn(checkClosedWindows, pollMs);
    }
  }

  /**
   * 向空白弹窗同步写入暗黑鎏金过渡加载页面。
   * @param {Window} popup 弹窗对象
   * @param {object|null|undefined} account 账号摘要
   */
  function writeLoadingPage(popup, account) {
    try {
      if (!popup?.document) return;
      popup.document.open();
      popup.document.write(
        buildTakeoverLoadingHtml({
          label: account?.label || account?.username || '游戏账号',
          roleName: account?.role?.nickname || '',
        }),
      );
      popup.document.close();
    } catch {
      // 若复用窗口已导航至受限文档，忽略写入异常直接继续跳转
    }
  }

  /**
   * 发起或聚焦指定账号的弹窗接管。
   * 注意：window.open 与 existingWin.focus 必须在同步调用栈内立刻执行以防止浏览器拦截。
   * @param {string} id 账号 ID
   * @returns {Promise<boolean>} 是否成功打开或聚焦弹窗
   */
  async function openForAccount(id) {
    const account = getAccount(id);
    const existingWin = windows.get(id);

    // 1. 若本地已有未关闭的窗口引用，直接同步聚焦复用
    if (existingWin && !isWindowClosed(existingWin)) {
      try {
        existingWin.focus?.();
      } catch {
        // 忽略部分浏览器聚焦限制
      }
      if (account?.connectionState === 'yielded' && account?.takeoverActive && loadedIds.has(id)) {
        notify('info', `已聚焦「${account.label || id}」的游戏接管窗口`);
        return true;
      }
    }

    // 2. 必须在 await 之前同步开启弹窗，避免浏览器拦截异步弹窗
    const popup =
      existingWin && !isWindowClosed(existingWin)
        ? existingWin
        : openWindow('about:blank', `tl_takeover_${id}`, DEFAULT_POPUP_FEATURES);

    if (!popup) {
      notify('error', '浏览器拦截了游戏接管弹窗，请允许本站弹出窗口后重试');
      return false;
    }

    windows.set(id, popup);
    loadedIds.delete(id);
    openingIds.add(id);
    writeLoadingPage(popup, account);
    try {
      popup.focus?.();
    } catch {
      // 忽略聚焦异常
    }
    ensurePolling();

    setAccountBusy(id, true);
    try {
      const res = await startTakeover(id);
      if (res?.account) {
        onAccountUpdated(res.account, res.seq);
      }
      if (!res?.playUrl) {
        throw new Error('服务端未返回有效的游戏接管地址');
      }

      // 若用户在等待接口返回期间已经手动关闭了过渡窗，直接触发恢复托管
      if (isWindowClosed(popup)) {
        if (windows.get(id) === popup) {
          windows.delete(id);
        }
        loadedIds.delete(id);
        openingIds.delete(id);
        stopPollingIfIdle();
        await notifyWindowClosed(id, 'window_closed');
        return false;
      }

      popup.location.replace(res.playUrl);
      loadedIds.add(id);
      try {
        popup.focus?.();
      } catch {
        // 忽略聚焦异常
      }
      notify('success', `已开启「${res?.account?.label || account?.label || id}」弹窗接管，关闭窗口自动恢复托管`);
      return true;
    } catch (err) {
      if (windows.get(id) === popup) {
        windows.delete(id);
      }
      loadedIds.delete(id);
      if (!isWindowClosed(popup)) {
        try {
          popup.close?.();
        } catch {
          // 忽略关闭异常
        }
      }
      notify('error', `弹窗接管失败：${err?.message || '未知错误'}`);
      return false;
    } finally {
      openingIds.delete(id);
      setAccountBusy(id, false);
      stopPollingIfIdle();
    }
  }

  /**
   * 手动恢复托管、断开或删除账号时，同步关闭该账号的本地弹窗并清理引用（不重复触发自动关闭回调）。
   * @param {string} id 账号 ID
   * @returns {boolean} 是否关闭了一个活跃窗口
   */
  function closeForAccount(id) {
    const win = windows.get(id);
    windows.delete(id);
    loadedIds.delete(id);
    openingIds.delete(id);
    stopPollingIfIdle();
    if (!win || isWindowClosed(win)) return false;
    try {
      win.close?.();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 批量清理并关闭多个账号的本地接管窗口。
   * @param {string[]} [ids] 指定账号 ID 列表，不传则关闭全部本地持有窗口
   */
  function closeMany(ids) {
    const targets = Array.isArray(ids) ? ids : [...windows.keys()];
    for (const id of targets) {
      closeForAccount(id);
    }
  }

  /**
   * 销毁管理器定时器与本地引用（组件卸载时不强行关闭已开启的游戏窗口，交由后端宽限期接管）。
   */
  function destroy() {
    if (pollTimer != null) {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
    windows.clear();
    loadedIds.clear();
    openingIds.clear();
  }

  return {
    windows,
    openForAccount,
    closeForAccount,
    closeMany,
    checkClosedWindows,
    destroy,
  };
}
