/**
 * 动态加载后端提供的 /vendor/tl-autopilot-browser.js 脚本，
 * 将原版 TLPolicy、TLRuntime、TLUpdates、TLPanel 暴露到浏览器环境。
 */

const VENDOR_URL = '/vendor/tl-autopilot-browser.js';
let inflightPromise = null;

/**
 * 检查浏览器全局是否已经加载完整的 TL 核心模块。
 * @returns {{ TLPolicy: object, TLRuntime: object, TLUpdates: object, TLPanel: object } | null}
 */
export function getLoadedTlCore() {
  const core = window.__TL_CORE__;
  if (core?.TLPolicy && core?.TLRuntime && core?.TLPanel) {
    return core;
  }
  if (window.TLPolicy && window.TLRuntime && window.TLPanel) {
    return {
      TLPolicy: window.TLPolicy,
      TLRuntime: window.TLRuntime,
      TLUpdates: window.TLUpdates,
      TLPanel: window.TLPanel,
    };
  }
  return null;
}

/**
 * 动态注入 script 标签加载 /vendor/tl-autopilot-browser.js（支持失败后重试）。
 * @param {{ forceReload?: boolean }} [options] 是否强制重新拉取
 * @returns {Promise<{ TLPolicy: object, TLRuntime: object, TLUpdates: object, TLPanel: object }>}
 */
export function loadTlVendorBundle(options = {}) {
  const existing = getLoadedTlCore();
  if (existing && !options.forceReload) {
    return Promise.resolve(existing);
  }
  if (inflightPromise && !options.forceReload) {
    return inflightPromise;
  }

  inflightPromise = new Promise((resolve, reject) => {
    const oldScript = document.getElementById('tl-vendor-bundle-script');
    if (oldScript) oldScript.remove();

    const script = document.createElement('script');
    script.id = 'tl-vendor-bundle-script';
    script.async = true;
    script.src = options.forceReload ? `${VENDOR_URL}?t=${Date.now()}` : VENDOR_URL;

    script.onload = () => {
      const loaded = getLoadedTlCore();
      if (loaded) {
        resolve(loaded);
      } else {
        inflightPromise = null;
        reject(new Error('脚本已加载，但未检测到 window.TLPanel / window.TLPolicy 导出对象'));
      }
    };

    script.onerror = () => {
      inflightPromise = null;
      reject(new Error('无法加载 /vendor/tl-autopilot-browser.js，请确认后端 CLI 服务已启动'));
    };

    document.head.appendChild(script);
  });

  return inflightPromise;
}
