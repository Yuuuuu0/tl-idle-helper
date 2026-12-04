import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearRuntimeScriptCache,
  DEFAULT_SCRIPT_PATH,
  LEGACY_REPO_SCRIPT_PATH,
  parseScriptMetadata,
  validateUserscriptSource,
} from './runtime-loader.mjs';
import { atomicWriteFileSync } from './storage.mjs';

/** 上游原版挂机脚本 GitHub 仓库源码页地址（用于浏览器查看源码） */
export const UPSTREAM_GITHUB_PAGE_URL =
  'https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

/** 默认加速更新链接（通过 GitHub 加速代理直连上游仓库） */
export const DEFAULT_UPSTREAM_PAGE_URL =
  'https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

/** 默认加速代理对应的 Raw 直链 */
export const DEFAULT_UPSTREAM_PROXY_RAW_URL =
  'https://v4.gh-proxy.org/https://raw.githubusercontent.com/YatsukiRenka/tl-idle-helper/main/tl-autopilot.user.js';

/** 上游原版挂机脚本 GitHub Raw 直链地址（三级兜底） */
export const DEFAULT_UPSTREAM_RAW_URL =
  'https://raw.githubusercontent.com/YatsukiRenka/tl-idle-helper/main/tl-autopilot.user.js';

/** jsDelivr CDN 备用镜像地址（二级兜底） */
export const FALLBACK_CDN_URL =
  'https://cdn.jsdelivr.net/gh/YatsukiRenka/tl-idle-helper@main/tl-autopilot.user.js';

/**
 * 创建带 HTTP 状态码的业务错误对象。
 *
 * @param {number} statusCode HTTP 状态码
 * @param {string} message 中文错误提示
 * @returns {Error} 附带 statusCode 的错误对象
 */
function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * 计算文本内容的 SHA-256 十六进制摘要。
 *
 * @param {string} text 输入文本
 * @returns {string} 64 位小写 hex 哈希
 */
function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * 将 github.com 的 `/blob/` 或 `/raw/` 路径转换为 `raw.githubusercontent.com` 直链。
 *
 * @param {string} urlStr 原始 GitHub URL
 * @returns {string} 转换后的 URL（非 GitHub 网页路径原样返回）
 */
function convertGitHubBlobToRaw(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return urlStr;
  }
  if (parsed.hostname !== 'github.com') return parsed.toString();
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/([^/]+)\/(.+)$/);
  if (!match) return parsed.toString();
  const [, owner, repo, ref, filePath] = match;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
}

/**
 * 规范化用户提供的上游脚本地址：
 * 1. 自动将直接的或带代理前缀的 GitHub `/blob/<ref>/<path>` 链接转换为 `raw.githubusercontent.com` 直链；
 * 2. 若命中默认上游脚本，自动构建 `gh-proxy 加速 → jsDelivr 镜像 → GitHub Raw` 多级回退链。
 *
 * @param {string} [rawUrl] 用户输入的上游地址（留空使用默认加速地址）
 * @returns {{ displayUrl: string, primaryUrl: string, candidateUrls: Array<string> }} 规范化后的拉取方案
 */
export function normalizeUpstreamUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  const inputUrl = trimmed || DEFAULT_UPSTREAM_PAGE_URL;
  let parsed;
  try {
    parsed = new URL(inputUrl);
  } catch {
    throw createHttpError(400, '上游脚本地址格式无效，请填写有效的 http 或 https 链接');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createHttpError(400, '上游脚本地址仅支持 http 或 https 协议');
  }

  let primaryUrl = parsed.toString();
  if (parsed.hostname === 'github.com') {
    primaryUrl = convertGitHubBlobToRaw(primaryUrl);
  } else {
    // 兼容形如 https://v4.gh-proxy.org/https://github.com/<owner>/<repo>/blob/<ref>/<path> 的代理前缀链接
    const proxyEmbeddedMatch = parsed.pathname.match(/^\/(https?:\/\/.+)$/);
    if (proxyEmbeddedMatch) {
      const convertedTarget = convertGitHubBlobToRaw(proxyEmbeddedMatch[1]);
      primaryUrl = `${parsed.origin}/${convertedTarget}`;
    }
  }

  let candidateUrls = [primaryUrl];
  if (primaryUrl === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
    candidateUrls = [DEFAULT_UPSTREAM_PROXY_RAW_URL, FALLBACK_CDN_URL, DEFAULT_UPSTREAM_RAW_URL];
  } else if (primaryUrl === DEFAULT_UPSTREAM_RAW_URL) {
    candidateUrls = [DEFAULT_UPSTREAM_RAW_URL, DEFAULT_UPSTREAM_PROXY_RAW_URL, FALLBACK_CDN_URL];
  }

  return {
    displayUrl: inputUrl,
    primaryUrl,
    candidateUrls,
  };
}

/**
 * 按点分数字段比较两个油猴脚本版本号（如 `1.6.11.2` 与 `1.6.12`）。
 *
 * @param {string} versionA 版本号 A
 * @param {string} versionB 版本号 B
 * @returns {number} A > B 返回 1，相等返回 0，A < B 返回 -1
 */
export function compareVersions(versionA, versionB) {
  const partsA = String(versionA || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((seg) => Number.parseInt(seg, 10) || 0);
  const partsB = String(versionB || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((seg) => Number.parseInt(seg, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const a = partsA[i] ?? 0;
    const b = partsB[i] ?? 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

/**
 * 挂机脚本在线检查更新、安全校验、备份回滚与热重载管理器。
 */
export class ScriptUpdater {
  /**
   * 创建脚本更新管理器实例。
   *
   * @param {object} [options] 配置项
   * @param {string} [options.scriptPath] 本地 tl-autopilot.user.js 文件路径
   * @param {Function} [options.onUpdated] 脚本落盘并清理缓存后的热重载回调
   * @param {Function} [options.fetchImpl] 可注入的 fetch 实现（便于单元测试）
   * @param {number} [options.timeoutMs=15000] 单次上游下载超时毫秒数
   */
  constructor({
    scriptPath = DEFAULT_SCRIPT_PATH,
    onUpdated = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
  } = {}) {
    this.scriptPath = path.resolve(scriptPath || DEFAULT_SCRIPT_PATH);
    this.backupPath = `${this.scriptPath}.bak`;
    this.onUpdated = typeof onUpdated === 'function' ? onUpdated : null;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.busy = false;
    this.lastCheck = null;
  }

  /**
   * 读取本地脚本与备份文件的当前版本、体积、哈希和更新时间状态。
   *
   * @returns {object} 本地脚本状态摘要
   */
  getStatus() {
    const localInfo = this._readFileInfo(this.scriptPath);
    const backupInfo = this._readFileInfo(this.backupPath);
    return {
      scriptPath: this.scriptPath,
      currentVersion: localInfo?.version || '未知',
      name: localInfo?.name || 'tl-autopilot.user.js',
      size: localInfo?.size || 0,
      updatedAt: localInfo?.updatedAt || null,
      sha256: localInfo?.sha256 || '',
      hasBackup: Boolean(backupInfo),
      backupVersion: backupInfo?.version || null,
      backupUpdatedAt: backupInfo?.updatedAt || null,
      defaultSourceUrl: DEFAULT_UPSTREAM_PAGE_URL,
      upstreamRepoUrl: UPSTREAM_GITHUB_PAGE_URL,
      defaultRawUrl: DEFAULT_UPSTREAM_PROXY_RAW_URL,
      busy: this.busy,
      lastCheck: this.lastCheck,
    };
  }

  /**
   * 确保运行期本地脚本文件已就绪（供 CLI 启动或全新环境冷启动调用）：
   * 1. 若目标路径已存在合法脚本，直接复用；
   * 2. 若旧版仓库根目录遗留有效脚本，自动平滑迁移拷贝到数据目录；
   * 3. 否则通过默认加速源自动下载并校验写入。
   *
   * @param {{ legacyPath?: string | null, sourceUrl?: string }} [options] 初始化选项
   * @returns {Promise<{ ready: true, action: 'existing' | 'migrated' | 'downloaded', version: string, scriptPath: string, resolvedUrl?: string }>}
   */
  async ensureScriptReady({ legacyPath = LEGACY_REPO_SCRIPT_PATH, sourceUrl } = {}) {
    fs.mkdirSync(path.dirname(this.scriptPath), { recursive: true });

    const existing = this._readFileInfo(this.scriptPath);
    if (existing?.source) {
      try {
        validateUserscriptSource(existing.source, this.scriptPath);
        return {
          ready: true,
          action: 'existing',
          version: existing.version || '未知',
          scriptPath: this.scriptPath,
        };
      } catch {
        // 本地脚本损坏时继续尝试迁移或重新下载
      }
    }

    if (legacyPath) {
      const resolvedLegacy = path.resolve(legacyPath);
      if (resolvedLegacy !== this.scriptPath && fs.existsSync(resolvedLegacy)) {
        const legacyInfo = this._readFileInfo(resolvedLegacy);
        if (legacyInfo?.source) {
          try {
            validateUserscriptSource(legacyInfo.source, resolvedLegacy);
            atomicWriteFileSync(this.scriptPath, legacyInfo.source);
            clearRuntimeScriptCache(this.scriptPath);
            return {
              ready: true,
              action: 'migrated',
              version: legacyInfo.version || '未知',
              scriptPath: this.scriptPath,
            };
          } catch {
            // 历史文件异常则降级为在线下载
          }
        }
      }
    }

    const remote = await this._fetchRemoteSource(sourceUrl);
    atomicWriteFileSync(this.scriptPath, remote.source);
    clearRuntimeScriptCache(this.scriptPath);
    return {
      ready: true,
      action: 'downloaded',
      version: remote.meta.version,
      scriptPath: this.scriptPath,
      resolvedUrl: remote.resolvedUrl,
    };
  }

  /**
   * 读取指定脚本文件的基础信息；不存在时返回 null。
   *
   * @param {string} filePath 文件绝对路径
   * @returns {{ version: string, name: string, size: number, updatedAt: string, sha256: string, source: string } | null}
   */
  _readFileInfo(filePath) {
    if (!fs.existsSync(filePath)) return null;
    try {
      const source = fs.readFileSync(filePath, 'utf8');
      const stat = fs.statSync(filePath);
      const meta = parseScriptMetadata(source);
      return {
        version: meta.version || '',
        name: meta.name || path.basename(filePath),
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
        sha256: sha256Text(source),
        source,
      };
    } catch {
      return null;
    }
  }

  /**
   * 从上游主地址与备用镜像拉取并严格校验挂机脚本源码。
   *
   * @param {string} [sourceUrl] 上游地址
   * @returns {Promise<{ source: string, meta: object, size: number, sha256: string, resolvedUrl: string, displayUrl: string }>}
   */
  async _fetchRemoteSource(sourceUrl) {
    const { displayUrl, candidateUrls } = normalizeUpstreamUrl(sourceUrl);
    const errors = [];

    for (const url of candidateUrls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            Accept: 'text/plain, application/javascript, */*',
            'Cache-Control': 'no-cache',
            'User-Agent': 'tl-idle-helper-cli-updater/1.0',
          },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        }
        const source = await res.text();
        const validated = validateUserscriptSource(source, url);
        return {
          source,
          meta: validated.meta,
          size: validated.size,
          sha256: sha256Text(source),
          resolvedUrl: url,
          displayUrl,
        };
      } catch (err) {
        const msg = err?.name === 'AbortError' ? `请求超时（>${Math.round(this.timeoutMs / 1000)}秒）` : err?.message || '网络请求失败';
        errors.push(`${url} -> ${msg}`);
      } finally {
        clearTimeout(timer);
      }
    }

    throw createHttpError(502, `拉取或校验上游脚本失败：${errors.join('；')}`);
  }

  /**
   * 在线检查上游挂机脚本是否有新版本或内容变更（仅拉取比对，不修改本地文件）。
   *
   * @param {{ sourceUrl?: string }} [options] 检查选项
   * @returns {Promise<object>} 检查对比结果与最新状态
   */
  async checkForUpdate({ sourceUrl } = {}) {
    const remote = await this._fetchRemoteSource(sourceUrl);
    const local = this._readFileInfo(this.scriptPath);
    const localVersion = local?.version || '0.0.0';
    const comparison = compareVersions(remote.meta.version, localVersion);
    const contentChanged = !local || remote.sha256 !== local.sha256;
    const hasUpdate = comparison > 0 || (comparison === 0 && contentChanged);

    const checkResult = {
      checkedAt: new Date().toISOString(),
      sourceUrl: remote.displayUrl,
      resolvedUrl: remote.resolvedUrl,
      localVersion,
      remoteVersion: remote.meta.version,
      remoteSize: remote.size,
      remoteSha256: remote.sha256,
      comparison,
      contentChanged,
      hasUpdate,
    };
    this.lastCheck = checkResult;

    return {
      ok: true,
      ...checkResult,
      status: this.getStatus(),
    };
  }

  /**
   * 拉取上游脚本、完成安全编译校验、备份旧版、原子写入并无感热重载所有在线账号运行时。
   *
   * @param {{ sourceUrl?: string, force?: boolean }} [options] 更新选项
   * @returns {Promise<object>} 更新与热重载结果
   */
  async applyUpdate({ sourceUrl, force = false } = {}) {
    if (this.busy) {
      throw createHttpError(409, '脚本正在更新或回滚中，请稍候');
    }
    this.busy = true;
    try {
      const remote = await this._fetchRemoteSource(sourceUrl);
      const local = this._readFileInfo(this.scriptPath);
      const previousVersion = local?.version || '0.0.0';
      const comparison = compareVersions(remote.meta.version, previousVersion);
      const contentChanged = !local || remote.sha256 !== local.sha256;

      this.lastCheck = {
        checkedAt: new Date().toISOString(),
        sourceUrl: remote.displayUrl,
        resolvedUrl: remote.resolvedUrl,
        localVersion: previousVersion,
        remoteVersion: remote.meta.version,
        remoteSize: remote.size,
        remoteSha256: remote.sha256,
        comparison,
        contentChanged,
        hasUpdate: comparison > 0 || (comparison === 0 && contentChanged),
      };

      if (!force && !contentChanged) {
        return {
          ok: true,
          updated: false,
          alreadyLatest: true,
          previousVersion,
          currentVersion: previousVersion,
          resolvedUrl: remote.resolvedUrl,
          reloadedCount: 0,
          resumedCount: 0,
          status: this.getStatus(),
        };
      }

      if (local?.source) {
        atomicWriteFileSync(this.backupPath, local.source);
      }

      atomicWriteFileSync(this.scriptPath, remote.source);
      clearRuntimeScriptCache(this.scriptPath);

      let reloadStats = { total: 0, reloadedCount: 0, resumedCount: 0 };
      if (this.onUpdated) {
        try {
          reloadStats = (await this.onUpdated({
            previousVersion,
            currentVersion: remote.meta.version,
          })) || reloadStats;
        } catch (reloadErr) {
          // 热重载失败时自动回退旧脚本，避免账号全部停摆
          if (local?.source) {
            atomicWriteFileSync(this.scriptPath, local.source);
            clearRuntimeScriptCache(this.scriptPath);
            await this.onUpdated({
              previousVersion: remote.meta.version,
              currentVersion: previousVersion,
            }).catch(() => {});
          }
          throw createHttpError(500, `新版脚本热重载失败，已自动回滚至 v${previousVersion}：${reloadErr.message}`);
        }
      }

      this.lastCheck = {
        ...this.lastCheck,
        localVersion: remote.meta.version,
        comparison: 0,
        contentChanged: false,
        hasUpdate: false,
      };

      return {
        ok: true,
        updated: true,
        alreadyLatest: false,
        previousVersion,
        currentVersion: remote.meta.version,
        resolvedUrl: remote.resolvedUrl,
        reloadedCount: reloadStats.reloadedCount ?? 0,
        resumedCount: reloadStats.resumedCount ?? 0,
        status: this.getStatus(),
      };
    } finally {
      this.busy = false;
    }
  }

  /**
   * 将本地脚本回滚至最近一次更新前自动保存的 `.bak` 备份版本，并无感热重载全部账号。
   *
   * @returns {Promise<object>} 回滚结果与最新状态
   */
  async rollback() {
    if (this.busy) {
      throw createHttpError(409, '脚本正在更新或回滚中，请稍候');
    }
    this.busy = true;
    try {
      const backup = this._readFileInfo(this.backupPath);
      if (!backup) {
        throw createHttpError(400, '尚未找到可回滚的历史备份版本');
      }
      validateUserscriptSource(backup.source, this.backupPath);
      const local = this._readFileInfo(this.scriptPath);
      const previousVersion = local?.version || '未知';

      atomicWriteFileSync(this.scriptPath, backup.source);
      clearRuntimeScriptCache(this.scriptPath);

      const reloadStats = this.onUpdated
        ? (await this.onUpdated({
            previousVersion,
            currentVersion: backup.version,
            rollback: true,
          })) || {}
        : {};

      this.lastCheck = null;

      return {
        ok: true,
        rolledBack: true,
        previousVersion,
        currentVersion: backup.version,
        reloadedCount: reloadStats.reloadedCount ?? 0,
        resumedCount: reloadStats.resumedCount ?? 0,
        status: this.getStatus(),
      };
    } finally {
      this.busy = false;
    }
  }
}
