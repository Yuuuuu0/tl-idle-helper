/**
 * 挂机核心脚本更新状态管理组合式函数（Composable）。
 * 统一协调开页静默自动检查、sessionStorage 通知去重、顶栏状态摘要、
 * 弹窗手动检查/更新/回滚以及 WebSocket SCRIPT_UPDATED 跨标签页闭环同步。
 */
import { computed, markRaw, ref } from 'vue';
import {
  applyScriptUpdate as apiApplyScriptUpdate,
  checkScriptUpdate as apiCheckScriptUpdate,
  fetchScriptStatus as apiFetchScriptStatus,
  rollbackScriptUpdate as apiRollbackScriptUpdate,
} from '../services/api.js';

/** 默认加速更新地址（通过 GitHub 加速代理拉取上游脚本） */
export const DEFAULT_UPSTREAM_URL =
  'https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

/** 上游 GitHub 源码页地址 */
export const UPSTREAM_GITHUB_URL =
  'https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

/** 上游 GitHub Releases 页面地址 */
export const UPSTREAM_RELEASES_URL =
  'https://github.com/YatsukiRenka/tl-idle-helper/releases';

/** 同标签会话内通知去重存储键（记录已提示过的 remoteSha256） */
export const NOTIFIED_SHA_STORAGE_KEY = 'tl-matrix:notified-script-sha';

/** 开页新版本轻提示的固定 Notification 键名 */
export const UPDATE_NOTIFICATION_KEY = 'tl-matrix:script-update-notice';

/**
 * 截断过长单行文本，保证通知摘要紧凑清晰。
 * @param {string} text 原始文本
 * @param {number} [maxLen=72] 最大字符数
 * @returns {string} 截断后的文本
 */
function truncateText(text, maxLen = 72) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * 从检查结果的 releases 数组中提取最具代表性的一条变更摘要，优先展示标记为【重要】的条目。
 * @param {object | null} checkRes 检查结果对象
 * @returns {{ text: string, sectionTitle: string, tagName: string, important: boolean } | null}
 */
export function extractUpdateHighlight(checkRes) {
  const releases = Array.isArray(checkRes?.releases) ? checkRes.releases : [];
  if (releases.length === 0) return null;

  if (checkRes?.hasImportantUpdate) {
    for (const rel of releases) {
      const sections = Array.isArray(rel?.sections) ? rel.sections : [];
      for (const sec of sections) {
        const items = Array.isArray(sec?.items) ? sec.items : [];
        for (const item of items) {
          if (item?.important && item?.text) {
            return {
              text: truncateText(item.text),
              sectionTitle: sec.title || '更新说明',
              tagName: rel.tagName || rel.name || '',
              important: true,
            };
          }
        }
      }
    }
  }

  for (const rel of releases) {
    const sections = Array.isArray(rel?.sections) ? rel.sections : [];
    for (const sec of sections) {
      const items = Array.isArray(sec?.items) ? sec.items : [];
      for (const item of items) {
        if (item?.text) {
          return {
            text: truncateText(item.text),
            sectionTitle: sec.title || '更新说明',
            tagName: rel.tagName || rel.name || '',
            important: Boolean(item.important),
          };
        }
      }
    }
    const rawBody = String(rel?.body || '');
    const firstLine = rawBody
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*+]\s+/, '').trim())
      .find(Boolean);
    if (firstLine) {
      return {
        text: truncateText(firstLine),
        sectionTitle: '更新说明',
        tagName: rel.tagName || rel.name || '',
        important: Boolean(rel?.important),
      };
    }
  }

  return null;
}

/**
 * 构建开页自动发现更新时的轻提示数据结构。
 * @param {object} checkRes 检查结果对象
 * @returns {{
 *   remoteVersion: string,
 *   localVersion: string,
 *   comparison: number,
 *   hasImportantUpdate: boolean,
 *   releaseCount: number,
 *   highlight: { text: string, sectionTitle: string, tagName: string, important: boolean } | null,
 *   versionRangeText: string,
 * }}
 */
export function buildUpdateNoticePreview(checkRes) {
  const remoteVersion = String(checkRes?.remoteVersion || '').trim();
  const localVersion = String(checkRes?.localVersion || '').trim();
  const comparison = Number(checkRes?.comparison) || 0;
  const releases = Array.isArray(checkRes?.releases) ? checkRes.releases : [];
  const releaseCount = releases.length;
  const hasImportantUpdate = Boolean(checkRes?.hasImportantUpdate);
  const highlight = extractUpdateHighlight(checkRes);

  let versionRangeText = '';
  if (comparison > 0 && localVersion && remoteVersion) {
    versionRangeText = `当前 v${localVersion} -> v${remoteVersion}`;
  } else if (remoteVersion) {
    versionRangeText = `同版本 v${remoteVersion} 存在上游修订`;
  }
  if (releaseCount > 1) {
    versionRangeText = versionRangeText
      ? `${versionRangeText} · 共 ${releaseCount} 个版本变更`
      : `共 ${releaseCount} 个版本变更`;
  }

  return {
    remoteVersion,
    localVersion,
    comparison,
    hasImportantUpdate,
    releaseCount,
    highlight,
    versionRangeText,
  };
}

/**
 * 为单条 Release 生成稳定的唯一展示键。
 * @param {object} release Release 对象
 * @param {number} index 列表索引
 * @returns {string} 唯一键
 */
export function getReleaseKey(release, index) {
  return String(release?.tagName || release?.version || release?.name || `release-${index}`);
}

/**
 * 计算默认应展开的 Release 键集合：
 * - 2 个及以下版本全部展开；
 * - 超过 2 个版本时，默认展开最新版本与所有含【重要】标记的版本，其余历史版本支持按需展开。
 * @param {Array<object>} releases 按版本倒序排列的 Release 列表
 * @returns {Array<string>} 默认展开键数组
 */
export function computeDefaultExpandedReleaseKeys(releases) {
  const list = Array.isArray(releases) ? releases : [];
  if (list.length <= 2) {
    return list.map((rel, idx) => getReleaseKey(rel, idx));
  }
  const expanded = [];
  list.forEach((rel, idx) => {
    if (idx === 0 || rel?.important) {
      expanded.push(getReleaseKey(rel, idx));
    }
  });
  return expanded;
}

/**
 * 统计单个 Release 下的结构化变更条目总数（用于折叠态摘要提示）。
 * @param {object} release Release 对象
 * @returns {number} 变更条目数
 */
export function countReleaseChanges(release) {
  const sections = Array.isArray(release?.sections) ? release.sections : [];
  let total = 0;
  for (const sec of sections) {
    if (Array.isArray(sec?.items)) {
      total += sec.items.length;
    }
  }
  return total;
}

/**
 * 创建挂机脚本更新全局状态与操作实例。
 * @param {object} [options] 依赖注入与回调选项
 * @param {object} [options.api] 可注入的 REST 接口实现（便于单测）
 * @param {Storage | null} [options.storage] 会话去重存储实现（默认 window.sessionStorage）
 * @param {() => boolean} [options.isModalOpen] 查询更新弹窗当前是否已打开
 * @param {(checkResult: object, preview: object) => void} [options.onUpdateAvailable] 开页首次发现新版本时的提醒回调
 * @param {(key: string) => void} [options.onDismissNotification] 关闭更新轻提示的回调
 * @param {(result: object) => void} [options.onScriptChanged] 更新或回滚成功后的全局联动回调
 * @returns {object} 响应式状态与脚本更新控制方法集合
 */
export function useScriptUpdater(options = {}) {
  const api = {
    fetchScriptStatus: options.api?.fetchScriptStatus || apiFetchScriptStatus,
    checkScriptUpdate: options.api?.checkScriptUpdate || apiCheckScriptUpdate,
    applyScriptUpdate: options.api?.applyScriptUpdate || apiApplyScriptUpdate,
    rollbackScriptUpdate: options.api?.rollbackScriptUpdate || apiRollbackScriptUpdate,
  };

  const getStorage = () => {
    if ('storage' in options) return options.storage;
    try {
      return globalThis.sessionStorage || null;
    } catch {
      return null;
    }
  };

  const status = ref(null);
  const checkResult = ref(null);
  const sourceUrl = ref(DEFAULT_UPSTREAM_URL);
  const loadingStatus = ref(false);
  const checking = ref(false);
  const updating = ref(false);
  const rollingBack = ref(false);
  const errorMessage = ref('');
  const autoCheckError = ref('');
  const lastActionBanner = ref(null);

  let checkRequestSeq = 0;
  let activeCheckCount = 0;
  let inFlightAutoCheckPromise = null;

  const anyBusy = computed(
    () => loadingStatus.value || checking.value || updating.value || rollingBack.value,
  );

  const releasesUrl = computed(
    () =>
      checkResult.value?.releasesUrl ||
      status.value?.releasesUrl ||
      UPSTREAM_RELEASES_URL,
  );

  const upstreamRepoUrl = computed(
    () => status.value?.upstreamRepoUrl || UPSTREAM_GITHUB_URL,
  );

  /** 供顶栏 MatrixHeader 展示的紧凑状态摘要 */
  const headerSummary = computed(() => {
    const res = checkResult.value;
    const hasUpdate = Boolean(res?.hasUpdate);
    const releases = Array.isArray(res?.releases) ? res.releases : [];
    return {
      checking: checking.value,
      hasUpdate,
      currentVersion: status.value?.currentVersion || res?.localVersion || '',
      remoteVersion: res?.remoteVersion || '',
      hasImportantUpdate: Boolean(hasUpdate && res?.hasImportantUpdate),
      releaseCount: releases.length,
      comparison: Number(res?.comparison) || 0,
      checkedAt: res?.checkedAt || null,
    };
  });

  /**
   * 尝试关闭正在显示的开页更新轻提示。
   */
  function dismissNotification() {
    if (typeof options.onDismissNotification === 'function') {
      try {
        options.onDismissNotification(UPDATE_NOTIFICATION_KEY);
      } catch {
        // 忽略关闭通知回调异常
      }
    }
  }

  /**
   * 基于 sessionStorage 的同会话去重逻辑：同一 remoteSha256 在当前浏览器标签会话内仅主动提醒一次。
   * @param {object} res 检查结果对象
   * @returns {boolean} 本次是否实际触发了新版本提醒
   */
  function maybeNotifyUpdate(res) {
    if (!res?.hasUpdate) return false;
    if (typeof options.isModalOpen === 'function' && options.isModalOpen()) {
      return false;
    }
    const dedupeKey = String(res.remoteSha256 || res.remoteVersion || '').trim();
    const storage = getStorage();
    if (dedupeKey && storage) {
      try {
        const previous = storage.getItem(NOTIFIED_SHA_STORAGE_KEY);
        if (previous === dedupeKey) {
          return false;
        }
        storage.setItem(NOTIFIED_SHA_STORAGE_KEY, dedupeKey);
      } catch {
        // 忽略隐私模式或配额受限导致的 storage 读写异常
      }
    }
    if (typeof options.onUpdateAvailable === 'function') {
      options.onUpdateAvailable(res, buildUpdateNoticePreview(res));
      return true;
    }
    return false;
  }

  /**
   * 读取本地挂机脚本的当前版本、文件指纹与备份状态。
   * @param {{ silent?: boolean, forceAdoptLastCheck?: boolean }} [opts] 读取控制选项
   * @returns {Promise<object | null>} 本地状态对象，失败时返回 null
   */
  async function loadStatus({ silent = false, forceAdoptLastCheck = false } = {}) {
    loadingStatus.value = true;
    if (!silent) {
      errorMessage.value = '';
    }
    try {
      const data = await api.fetchScriptStatus();
      status.value = data;
      if (!sourceUrl.value.trim() && data?.defaultSourceUrl) {
        sourceUrl.value = data.defaultSourceUrl;
      }
      if (forceAdoptLastCheck) {
        checkResult.value = data?.lastCheck || null;
      } else if (data?.lastCheck && !checkResult.value) {
        checkResult.value = data.lastCheck;
      }
      return data;
    } catch (err) {
      if (!silent) {
        errorMessage.value = `读取本地脚本状态失败：${err?.message || '未知错误'}`;
      }
      return null;
    } finally {
      loadingStatus.value = false;
    }
  }

  /**
   * 执行上游挂机脚本版本与 GitHub Releases 变更说明检查。
   * - `auto: true` 为开页/静默检测：命中后端缓存、复用并发请求、网络失败静默记录不弹错；
   * - `auto: false` 为用户手动检查：强制实时拉取最新结果，失败写入 `errorMessage`。
   * @param {{ sourceUrl?: string, auto?: boolean, suppressNotification?: boolean }} [opts] 检查参数
   * @returns {Promise<object | null>} 检查结果对象，失败返回 null
   */
  async function checkUpdate({
    sourceUrl: customSourceUrl,
    auto = false,
    suppressNotification = false,
  } = {}) {
    const isAuto = Boolean(auto);
    const trimmedUrl =
      typeof customSourceUrl === 'string'
        ? customSourceUrl.trim()
        : !isAuto
          ? sourceUrl.value.trim()
          : '';

    if (isAuto && !trimmedUrl && inFlightAutoCheckPromise) {
      return inFlightAutoCheckPromise;
    }

    const mySeq = ++checkRequestSeq;
    activeCheckCount += 1;
    checking.value = true;
    if (!isAuto) {
      errorMessage.value = '';
    }

    const payload = { auto: isAuto };
    if (trimmedUrl) {
      payload.sourceUrl = trimmedUrl;
    }

    const task = (async () => {
      try {
        const res = await api.checkScriptUpdate(payload);
        if (mySeq === checkRequestSeq) {
          checkResult.value = res;
          if (res?.status) {
            status.value = res.status;
          }
          if (!sourceUrl.value.trim() && res?.status?.defaultSourceUrl) {
            sourceUrl.value = res.status.defaultSourceUrl;
          }
          if (isAuto) {
            autoCheckError.value = '';
            if (res?.hasUpdate && !suppressNotification) {
              maybeNotifyUpdate(res);
            }
          } else {
            errorMessage.value = '';
            autoCheckError.value = '';
          }
        }
        return res;
      } catch (err) {
        if (mySeq === checkRequestSeq) {
          const msg = err?.message || '检查上游更新失败';
          if (isAuto) {
            autoCheckError.value = msg;
          } else {
            errorMessage.value = msg;
          }
        }
        return null;
      } finally {
        activeCheckCount = Math.max(0, activeCheckCount - 1);
        checking.value = activeCheckCount > 0;
        if (inFlightAutoCheckPromise === task) {
          inFlightAutoCheckPromise = null;
        }
      }
    })();

    if (isAuto && !trimmedUrl) {
      inFlightAutoCheckPromise = task;
    }
    return task;
  }

  /**
   * 页面挂载后的非阻塞静默自动检查入口；若网络失败则静默补读本地状态，绝不打扰用户。
   * @returns {Promise<object | null>} 检查结果或 null
   */
  async function autoCheckOnMount() {
    const res = await checkUpdate({ auto: true });
    if (!res && !status.value) {
      await loadStatus({ silent: true });
    }
    return res;
  }

  /**
   * 打开更新弹窗时的就绪同步逻辑：
   * - 已有 status 与 checkResult 时直接复用展示，无需再次等待；
   * - 缺失 status 时补读本地状态；
   * - 缺失 checkResult 且未在检查中时自动触发一次静默检测。
   * @returns {Promise<void>}
   */
  async function ensureModalReady() {
    errorMessage.value = '';
    lastActionBanner.value = null;
    if (!sourceUrl.value.trim()) {
      sourceUrl.value = status.value?.defaultSourceUrl || DEFAULT_UPSTREAM_URL;
    }

    const tasks = [];
    if (!status.value) {
      tasks.push(loadStatus({ silent: Boolean(checking.value) }));
    }
    if (!checkResult.value && !checking.value) {
      tasks.push(checkUpdate({ auto: true, suppressNotification: true }));
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  /**
   * 下载并校验上游脚本、自动备份旧版并热重载全部运行中账号。
   * @param {{ sourceUrl?: string, force?: boolean }} [opts] 更新选项
   * @returns {Promise<object | null>} 更新响应对象，失败返回 null
   */
  async function applyUpdate({ sourceUrl: customSourceUrl, force = false } = {}) {
    updating.value = true;
    errorMessage.value = '';
    lastActionBanner.value = null;
    const effectiveUrl =
      typeof customSourceUrl === 'string' ? customSourceUrl.trim() : sourceUrl.value.trim();

    try {
      const res = await api.applyScriptUpdate({
        sourceUrl: effectiveUrl || undefined,
        force,
      });
      // 作废早于本次更新落盘的慢速飞行中检查请求，防止过期检查结果回写状态
      checkRequestSeq += 1;
      inFlightAutoCheckPromise = null;
      if (res?.status) {
        status.value = res.status;
      }
      if (res?.status?.lastCheck) {
        checkResult.value = res.status.lastCheck;
      } else {
        checkResult.value = {
          ...(checkResult.value || {}),
          localVersion: res?.currentVersion || status.value?.currentVersion || '',
          remoteVersion: res?.currentVersion || checkResult.value?.remoteVersion || '',
          comparison: 0,
          contentChanged: false,
          hasUpdate: false,
          hasImportantUpdate: false,
          releases: [],
          releasesError: null,
        };
      }

      dismissNotification();

      if (!res?.alreadyLatest) {
        lastActionBanner.value = {
          type: 'updated',
          text: `已成功更新至 v${res.currentVersion}（原 v${res.previousVersion}），已无感热重载 ${res.reloadedCount} 个账号运行时（保持在线不断线）。`,
        };
        if (typeof options.onScriptChanged === 'function') {
          options.onScriptChanged(res);
        }
      }
      return res;
    } catch (err) {
      errorMessage.value = err?.message || '更新脚本失败';
      return null;
    } finally {
      updating.value = false;
    }
  }

  /**
   * 回滚本地脚本至最近一次备份版本并无感热重载，随后后台重新同步检查状态。
   * @returns {Promise<object | null>} 回滚响应对象，失败返回 null
   */
  async function rollback() {
    rollingBack.value = true;
    errorMessage.value = '';
    lastActionBanner.value = null;
    try {
      const res = await api.rollbackScriptUpdate();
      // 作废回滚前的飞行中检查请求，随后发起全新的静默重检
      checkRequestSeq += 1;
      inFlightAutoCheckPromise = null;
      if (res?.status) {
        status.value = res.status;
      }
      checkResult.value = null;
      dismissNotification();

      lastActionBanner.value = {
        type: 'rollback',
        text: `已回滚至备份版本 v${res.currentVersion}，并无感热重载 ${res.reloadedCount} 个账号运行时。`,
      };
      if (typeof options.onScriptChanged === 'function') {
        options.onScriptChanged(res);
      }

      // 回滚后后台重新同步上游检查状态（不重复弹出桌面通知）
      void checkUpdate({ auto: true, suppressNotification: true });
      return res;
    } catch (err) {
      errorMessage.value = err?.message || '回滚脚本失败';
      return null;
    } finally {
      rollingBack.value = false;
    }
  }

  /**
   * 处理服务端 WebSocket 广播的 SCRIPT_UPDATED 消息，保障多标签页状态闭环一致。
   * @param {{ type?: string, seq?: number, previousVersion?: string, currentVersion?: string, reloadedCount?: number }} msg 广播消息
   * @returns {Promise<void>}
   */
  async function handleRemoteScriptUpdated(msg) {
    dismissNotification();

    // 本标签页正在执行更新/回滚时，由自身请求响应收尾即可，避免竞态覆盖横幅
    if (updating.value || rollingBack.value) {
      return;
    }

    // 作废早于远端更新广播的慢速检查请求
    checkRequestSeq += 1;
    inFlightAutoCheckPromise = null;

    const nextVersion = String(msg?.currentVersion || '').trim();
    if (nextVersion) {
      if (status.value) {
        status.value = { ...status.value, currentVersion: nextVersion };
      }
      if (checkResult.value?.hasUpdate && checkResult.value.remoteVersion === nextVersion) {
        checkResult.value = {
          ...checkResult.value,
          localVersion: nextVersion,
          comparison: 0,
          contentChanged: false,
          hasUpdate: false,
          hasImportantUpdate: false,
          releases: [],
        };
      }
    }

    const latestStatus = await loadStatus({ silent: true, forceAdoptLastCheck: true });
    if (!latestStatus) return;

    const adopted = latestStatus.lastCheck;
    const versionMismatch =
      adopted &&
      latestStatus.currentVersion &&
      adopted.localVersion &&
      adopted.localVersion !== latestStatus.currentVersion;

    if (!adopted || versionMismatch) {
      checkResult.value = null;
      await checkUpdate({ auto: true, suppressNotification: true });
    }
  }

  /**
   * 将上游地址输入框恢复为默认加速地址。
   */
  function resetDefaultUrl() {
    sourceUrl.value = status.value?.defaultSourceUrl || DEFAULT_UPSTREAM_URL;
  }

  return markRaw({
    status,
    checkResult,
    sourceUrl,
    loadingStatus,
    checking,
    updating,
    rollingBack,
    errorMessage,
    autoCheckError,
    lastActionBanner,
    anyBusy,
    releasesUrl,
    upstreamRepoUrl,
    headerSummary,
    loadStatus,
    checkUpdate,
    autoCheckOnMount,
    ensureModalReady,
    applyUpdate,
    rollback,
    handleRemoteScriptUpdated,
    resetDefaultUrl,
    dismissNotification,
  });
}
