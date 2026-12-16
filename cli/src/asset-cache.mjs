import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzipAsync = promisify(zlib.gzip);

/** 默认 VPS 静态资源磁盘缓存总容量上限：1 GB */
export const DEFAULT_ASSET_CACHE_MAX_BYTES = 1024 * 1024 * 1024;

/** 单个静态文件允许进入磁盘缓存的最大字节数（64 MB） */
const MAX_SINGLE_ASSET_CACHE_BYTES = 64 * 1024 * 1024;

/** 触发 Gzip 预压缩的最小原始字节阈值 */
const MIN_GZIP_BYTES = 512;

/** 命中读取时刷新磁盘元数据 mtime 的最小节流间隔（毫秒），兼顾重启后 LRU 顺序与零写放大 */
const TOUCH_MTIME_THROTTLE_MS = 60 * 1000;

/** 缓存元数据版本号 */
const CACHE_META_SCHEMA_VERSION = 1;

/** Vite 构建带哈希资源路径匹配（如 assets/index-kKnMaOB7.js） */
const VITE_HASHED_ASSET_RE = /^assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;

/** 内容哈希命名的美术/模型/音频资源匹配（如 appearance/v1/002dcdb5-4d1719a9d7dc.webp 或 *.json.gz） */
const CONTENT_HASHED_ASSET_RE = /(?:^|\/|-)[0-9a-f]{12,}\.[a-z0-9]+(?:\.gz)?$/i;

/** 稳定命名二进制媒体与字体扩展名匹配 */
const STABLE_MEDIA_EXT_RE =
  /\.(?:avif|webp|png|jpe?g|gif|svg|ico|woff2?|ttf|otf|eot|mp3|wav|ogg|glb|wasm)$/i;

/** 可执行 Gzip 预压缩的资源扩展名匹配 */
const COMPRESSIBLE_EXT_RE = /\.(?:m?js|css|json|svg|ttf|otf|eot|wasm|map|glb)$/i;

/** 可执行 Gzip 预压缩的 MIME 类型匹配 */
const COMPRESSIBLE_MIME_RE =
  /(?:javascript|ecmascript|json|text\/|xml|svg|wasm|font\/(?:ttf|otf)|vnd\.ms-fontobject|gltf)/i;

/**
 * 根据静态资源路径划分浏览器缓存级别与服务端回源校验周期。
 *
 * @param {string} subpath 不含前导斜杠的资源相对路径
 * @returns {{ tier: 'api' | 'immutable' | 'media' | 'mutable', immutable: boolean, browserCacheControl: string, revalidateMs: number }} 缓存策略
 */
export function classifyAssetCachePolicy(subpath) {
  const cleanPath = String(subpath || '').replace(/^\/+/, '');
  if (cleanPath === 'api' || cleanPath.startsWith('api/')) {
    return {
      tier: 'api',
      immutable: false,
      browserCacheControl: 'no-store, no-cache, must-revalidate',
      revalidateMs: 0,
    };
  }
  if (VITE_HASHED_ASSET_RE.test(cleanPath) || CONTENT_HASHED_ASSET_RE.test(cleanPath)) {
    return {
      tier: 'immutable',
      immutable: true,
      browserCacheControl: 'public, max-age=31536000, immutable',
      revalidateMs: Infinity,
    };
  }
  if (STABLE_MEDIA_EXT_RE.test(cleanPath)) {
    return {
      tier: 'media',
      immutable: false,
      browserCacheControl: 'public, max-age=604800, stale-while-revalidate=2592000',
      revalidateMs: 24 * 60 * 60 * 1000,
    };
  }
  return {
    tier: 'mutable',
    immutable: false,
    browserCacheControl: 'public, max-age=3600, stale-while-revalidate=86400',
    revalidateMs: 10 * 60 * 1000,
  };
}

/**
 * 判断资源是否适合做服务端 Gzip 预压缩。
 *
 * @param {string} subpath 资源相对路径
 * @param {string} contentType 响应 Content-Type
 * @returns {boolean} 是否应尝试 Gzip 压缩
 */
export function isCompressibleAsset(subpath, contentType) {
  const cleanPath = String(subpath || '');
  if (/\.gz$/i.test(cleanPath)) return false;
  return COMPRESSIBLE_MIME_RE.test(String(contentType || '')) || COMPRESSIBLE_EXT_RE.test(cleanPath);
}

/**
 * 判断客户端请求头是否支持接收 Gzip 编码响应。
 *
 * @param {import('node:http').IncomingHttpHeaders | undefined} reqHeaders HTTP 请求头
 * @returns {boolean} 是否支持 Gzip
 */
export function clientAcceptsGzip(reqHeaders) {
  const raw = String(reqHeaders?.['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(raw)) return false;
  if (/\bgzip\s*;\s*q=0(?:\.0+)?\b/i.test(raw)) return false;
  return true;
}

/**
 * 生成供浏览器端强/弱校验通用的弱 ETag（兼容 identity 与 gzip 双编码变体）。
 *
 * @param {string} upstreamEtag 上游原始 ETag（可为空）
 * @param {Buffer} rawBuf 原始响应字节
 * @returns {string} 规范化弱 ETag
 */
function buildServeEtag(upstreamEtag, rawBuf) {
  const trimmed = String(upstreamEtag || '').trim();
  if (trimmed) {
    if (/^W\//i.test(trimmed)) {
      return `W/${trimmed.slice(2)}`;
    }
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return `W/${trimmed}`;
    }
  }
  const digest = crypto.createHash('sha256').update(rawBuf).digest('hex').slice(0, 20);
  return `W/"${digest}-${rawBuf.length.toString(16)}"`;
}

/**
 * 剥离弱校验前缀 `W/`，提取用于 RFC 9110 弱比较的裸 ETag 标签。
 *
 * @param {string} tag 单个 ETag 文本
 * @returns {string} 去前缀后的引号标签
 */
function stripWeakPrefix(tag) {
  const trimmed = String(tag || '').trim();
  return /^W\//i.test(trimmed) ? trimmed.slice(2).trim() : trimmed;
}

/**
 * 按 RFC 9110 弱比较规则判断 `If-None-Match` 请求头是否命中当前 ETag。
 *
 * @param {string | undefined} ifNoneMatchHeader 客户端 If-None-Match 请求头
 * @param {string | undefined} currentEtag 当前缓存项 ETag
 * @returns {boolean} 是否匹配
 */
export function matchesIfNoneMatch(ifNoneMatchHeader, currentEtag) {
  if (!ifNoneMatchHeader || !currentEtag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (!raw) return false;
  if (raw === '*') return true;

  const target = stripWeakPrefix(currentEtag);
  if (!target) return false;

  const tokenRe = /(?:W\/)?"[^"]*"/gi;
  let match;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (stripWeakPrefix(match[0]) === target) {
      return true;
    }
  }
  return false;
}

/**
 * 判断客户端条件请求头（If-None-Match 优先，其次 If-Modified-Since）是否可直返 304 Not Modified。
 *
 * @param {import('node:http').IncomingHttpHeaders | undefined} reqHeaders 客户端请求头
 * @param {{ etag?: string, lastModified?: string }} meta 缓存项元数据
 * @returns {boolean} 资源未变更可返回 304 时为 true
 */
export function isConditionalRequestFresh(reqHeaders, meta) {
  if (!reqHeaders || !meta) return false;
  const inm = reqHeaders['if-none-match'];
  if (typeof inm === 'string' && inm.trim()) {
    return matchesIfNoneMatch(inm, meta.etag);
  }
  const ims = reqHeaders['if-modified-since'];
  if (typeof ims === 'string' && ims.trim() && meta.lastModified) {
    const imsMs = Date.parse(ims);
    const lmMs = Date.parse(meta.lastModified);
    if (Number.isFinite(imsMs) && Number.isFinite(lmMs)) {
      return Math.floor(lmMs / 1000) <= Math.floor(imsMs / 1000);
    }
  }
  return false;
}

/**
 * 判断上游 Cache-Control 是否显式禁止共享持久化缓存。
 *
 * @param {string} upstreamCacheControl 上游原始 Cache-Control
 * @returns {boolean} 是否禁止持久化缓存
 */
function isUncacheableCacheControl(upstreamCacheControl) {
  return /\b(?:no-store|private)\b/i.test(String(upstreamCacheControl || ''));
}

/**
 * 游戏静态资源持久化磁盘 LRU 缓存器：
 * 支持进程重启恢复、1GB 容量上限自动淘汰、可压缩资源 Gzip 预压缩落盘、
 * 并发回源合并（Singleflight）、上游 ETag 条件续期及浏览器 304 秒回。
 */
export class GameAssetCache {
  /**
   * 创建静态资源缓存器实例。
   *
   * @param {object} [options] 缓存配置
   * @param {string} [options.cacheDir] 磁盘缓存目录（为空时仅透传不落盘）
   * @param {number} [options.maxBytes=DEFAULT_ASSET_CACHE_MAX_BYTES] 磁盘缓存总字节上限（默认 1 GB）
   * @param {number} [options.upstreamTimeoutMs=15000] 回源超时毫秒数
   * @param {string} [options.userAgent] 回源请求 User-Agent
   * @param {typeof fetch} [options.fetchImpl=globalThis.fetch] 可选注入 fetch 实现（供单测使用）
   * @param {() => number} [options.nowFn=Date.now] 可选注入时钟函数（供单测使用）
   */
  constructor({
    cacheDir = '',
    maxBytes = DEFAULT_ASSET_CACHE_MAX_BYTES,
    upstreamTimeoutMs = 15000,
    userAgent = '',
    fetchImpl = globalThis.fetch,
    nowFn = () => Date.now(),
  } = {}) {
    this.cacheDir = cacheDir ? path.resolve(cacheDir) : '';
    this.maxBytes =
      Number.isFinite(maxBytes) && maxBytes >= 0
        ? Math.floor(maxBytes)
        : DEFAULT_ASSET_CACHE_MAX_BYTES;
    this.upstreamTimeoutMs = upstreamTimeoutMs;
    this.userAgent = userAgent;
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;

    /** @type {Map<string, object>} 按 LRU 顺序排列的缓存索引表（最久未访问在前，最近访问在后） */
    this._entries = new Map();
    /** @type {Map<string, Promise<object>>} 并发回源合并 Promise 表 */
    this._inflight = new Map();
    this._totalBytes = 0;
    this._initPromise = null;
    this._initialized = false;
    this._tmpSeq = 0;
  }

  /**
   * 获取当前磁盘缓存统计快照（条目数与总占用字节）。
   *
   * @returns {{ entries: number, totalBytes: number, maxBytes: number, cacheDir: string }} 统计对象
   */
  getStats() {
    return {
      entries: this._entries.size,
      totalBytes: this._totalBytes,
      maxBytes: this.maxBytes,
      cacheDir: this.cacheDir,
    };
  }

  /**
   * 确保磁盘既有缓存目录已扫描并恢复内存 LRU 索引（幂等）。
   *
   * @returns {Promise<void>}
   */
  async init() {
    if (this._initialized) return;
    if (!this._initPromise) {
      this._initPromise = this._scanDiskIndex().finally(() => {
        this._initialized = true;
      });
    }
    await this._initPromise;
  }

  /**
   * 扫描磁盘分片目录，清理残余临时文件、恢复有效缓存元数据并执行一次容量收敛。
   *
   * @returns {Promise<void>}
   */
  async _scanDiskIndex() {
    if (!this.cacheDir || this.maxBytes <= 0) return;
    let shardEntries;
    try {
      await fs.promises.mkdir(this.cacheDir, { recursive: true });
      shardEntries = await fs.promises.readdir(this.cacheDir, { withFileTypes: true });
    } catch {
      return;
    }

    const loaded = [];
    for (const dirent of shardEntries) {
      if (!dirent.isDirectory()) continue;
      const shardDir = path.join(this.cacheDir, dirent.name);
      let files;
      try {
        files = await fs.promises.readdir(shardDir);
      } catch {
        continue;
      }
      const fileSet = new Set(files);
      for (const name of files) {
        if (name.includes('.tmp.')) {
          await fs.promises.unlink(path.join(shardDir, name)).catch(() => {});
          fileSet.delete(name);
        }
      }
      for (const name of files) {
        if (!name.endsWith('.json') || name.includes('.tmp.')) continue;
        const hash = name.slice(0, -'.json'.length);
        const metaPath = path.join(shardDir, name);
        const rawName = `${hash}.bin`;
        const gzipName = `${hash}.gz`;
        const rawPath = path.join(shardDir, rawName);
        const gzipPath = path.join(shardDir, gzipName);

        try {
          const [metaRaw, metaStat, rawStat] = await Promise.all([
            fs.promises.readFile(metaPath, 'utf8'),
            fs.promises.stat(metaPath),
            fileSet.has(rawName) ? fs.promises.stat(rawPath) : Promise.resolve(null),
          ]);
          const parsed = JSON.parse(metaRaw);
          if (
            !parsed ||
            parsed.schemaVersion !== CACHE_META_SCHEMA_VERSION ||
            typeof parsed.cacheKey !== 'string' ||
            !parsed.cacheKey ||
            !rawStat ||
            !rawStat.isFile()
          ) {
            throw new Error('invalid_cache_entry');
          }
          let cachedPathname = '';
          try {
            cachedPathname = new URL(parsed.cacheKey).pathname;
          } catch {
            throw new Error('invalid_cache_url');
          }
          if (classifyAssetCachePolicy(cachedPathname).tier === 'api') {
            throw new Error('uncacheable_api_entry');
          }

          let gzipStat = null;
          if (parsed.hasGzip && fileSet.has(gzipName)) {
            gzipStat = await fs.promises.stat(gzipPath).catch(() => null);
          }
          const hasGzip = Boolean(parsed.hasGzip && gzipStat && gzipStat.isFile());
          const rawSize = rawStat.size;
          const gzipSize = hasGzip ? gzipStat.size : 0;
          const metaSize = metaStat.size;
          const entryBytes = rawSize + gzipSize + metaSize;
          const lastAccessedAt = Math.max(
            Number(parsed.lastAccessedAt) || 0,
            Math.floor(metaStat.mtimeMs || 0),
          );

          loaded.push({
            cacheKey: parsed.cacheKey,
            hash,
            rawPath,
            gzipPath,
            metaPath,
            contentType: String(parsed.contentType || 'application/octet-stream'),
            cacheControl: String(parsed.cacheControl || 'public, max-age=86400'),
            etag: String(parsed.etag || ''),
            upstreamEtag: String(parsed.upstreamEtag || ''),
            lastModified: String(parsed.lastModified || ''),
            immutable: Boolean(parsed.immutable),
            revalidateMs: parsed.immutable
              ? Infinity
              : Number.isFinite(parsed.revalidateMs) && parsed.revalidateMs > 0
                ? parsed.revalidateMs
                : 10 * 60 * 1000,
            rawSize,
            gzipSize,
            metaSize,
            entryBytes,
            hasGzip,
            cachedAt: Number(parsed.cachedAt) || lastAccessedAt,
            validatedAt: Number(parsed.validatedAt) || lastAccessedAt,
            lastAccessedAt,
            lastDiskTouchAt: lastAccessedAt,
          });
        } catch {
          await Promise.all([
            fs.promises.unlink(metaPath).catch(() => {}),
            fs.promises.unlink(rawPath).catch(() => {}),
            fs.promises.unlink(gzipPath).catch(() => {}),
          ]);
        }
      }
    }

    loaded.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    this._entries.clear();
    this._totalBytes = 0;
    for (const entry of loaded) {
      this._entries.set(entry.cacheKey, entry);
      this._totalBytes += entry.entryBytes;
    }
    await this._evictIfNeeded();
  }

  /**
   * 计算指定缓存键在磁盘上的分片文件路径。
   *
   * @param {string} cacheKey 完整上游资源 URL
   * @returns {{ hash: string, shardDir: string, rawPath: string, gzipPath: string, metaPath: string }} 路径集合
   */
  _resolvePaths(cacheKey) {
    const hash = crypto.createHash('sha256').update(cacheKey).digest('hex');
    const shardDir = path.join(this.cacheDir, hash.slice(0, 2));
    return {
      hash,
      shardDir,
      rawPath: path.join(shardDir, `${hash}.bin`),
      gzipPath: path.join(shardDir, `${hash}.gz`),
      metaPath: path.join(shardDir, `${hash}.json`),
    };
  }

  /**
   * 原子写入二进制或文本文件（先写同目录临时文件再 rename 替换）。
   *
   * @param {string} filePath 目标文件路径
   * @param {Buffer | string} content 写入内容
   * @returns {Promise<void>}
   */
  async _writeAtomic(filePath, content) {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${++this._tmpSeq}`;
    await fs.promises.writeFile(tmpPath, content);
    await fs.promises.rename(tmpPath, filePath);
  }

  /**
   * 刷新缓存项在内存 LRU 中的访问次序，并按节流周期异步更新元数据文件 mtime。
   *
   * @param {object} entry 缓存索引项
   * @param {number} now 当前时间戳
   */
  _touchEntry(entry, now) {
    entry.lastAccessedAt = now;
    this._entries.delete(entry.cacheKey);
    this._entries.set(entry.cacheKey, entry);
    if (now - (entry.lastDiskTouchAt || 0) >= TOUCH_MTIME_THROTTLE_MS) {
      entry.lastDiskTouchAt = now;
      const sec = now / 1000;
      fs.promises.utimes(entry.metaPath, sec, sec).catch(() => {});
    }
  }

  /**
   * 从内存索引与磁盘中彻底移除单个缓存条目。
   *
   * @param {string} cacheKey 缓存键
   * @returns {Promise<void>}
   */
  async _removeEntry(cacheKey) {
    const existing = this._entries.get(cacheKey);
    if (!existing) return;
    this._entries.delete(cacheKey);
    this._totalBytes = Math.max(0, this._totalBytes - existing.entryBytes);
    await Promise.all([
      fs.promises.unlink(existing.metaPath).catch(() => {}),
      fs.promises.unlink(existing.rawPath).catch(() => {}),
      fs.promises.unlink(existing.gzipPath).catch(() => {}),
    ]);
  }

  /**
   * 按 LRU 顺序淘汰最久未使用的磁盘缓存条目，直到总占用不超过 `maxBytes`。
   *
   * @returns {Promise<void>}
   */
  async _evictIfNeeded() {
    const unlinkTasks = [];
    while (this._totalBytes > this.maxBytes && this._entries.size > 0) {
      const oldest = this._entries.entries().next().value;
      if (!oldest) break;
      const [oldestKey, oldestEntry] = oldest;
      this._entries.delete(oldestKey);
      this._totalBytes = Math.max(0, this._totalBytes - oldestEntry.entryBytes);
      unlinkTasks.push(
        fs.promises.unlink(oldestEntry.metaPath).catch(() => {}),
        fs.promises.unlink(oldestEntry.rawPath).catch(() => {}),
        fs.promises.unlink(oldestEntry.gzipPath).catch(() => {}),
      );
    }
    if (unlinkTasks.length > 0) {
      await Promise.all(unlinkTasks);
    }
  }

  /**
   * 将新拉取的资源字节（含可选预压缩 Gzip 变体）原子写入磁盘并更新 LRU 索引。
   *
   * @param {object} params 落盘参数
   * @param {string} params.cacheKey 完整资源 URL
   * @param {string} params.subpath 资源相对路径
   * @param {Buffer} params.rawBuf 原始响应体
   * @param {string} params.contentType Content-Type
   * @param {string} params.cacheControl 最终下发给浏览器的 Cache-Control
   * @param {string} params.etag 最终下发给浏览器的弱 ETag
   * @param {string} params.upstreamEtag 上游原始 ETag
   * @param {string} params.lastModified 上游 Last-Modified
   * @param {{ immutable: boolean, revalidateMs: number }} params.policy 缓存分级策略
   * @returns {Promise<{ entry: object, gzipBuf: Buffer | null } | null>} 落盘结果（超限或禁用时返回 null）
   */
  async _storeEntry({
    cacheKey,
    subpath,
    rawBuf,
    contentType,
    cacheControl,
    etag,
    upstreamEtag,
    lastModified,
    policy,
  }) {
    const singleCap = Math.min(MAX_SINGLE_ASSET_CACHE_BYTES, Math.floor(this.maxBytes / 2));
    if (!this.cacheDir || this.maxBytes <= 0 || rawBuf.length === 0 || rawBuf.length > singleCap) {
      return null;
    }

    let gzipBuf = null;
    if (rawBuf.length >= MIN_GZIP_BYTES && isCompressibleAsset(subpath, contentType)) {
      try {
        const candidate = await gzipAsync(rawBuf, { level: zlib.constants.Z_DEFAULT_COMPRESSION });
        if (candidate.length < rawBuf.length * 0.95) {
          gzipBuf = candidate;
        }
      } catch {
        gzipBuf = null;
      }
    }

    const candidateBytes = rawBuf.length + (gzipBuf ? gzipBuf.length : 0);
    if (candidateBytes > singleCap) {
      return null;
    }

    const now = this.nowFn();
    const paths = this._resolvePaths(cacheKey);
    const hasGzip = Boolean(gzipBuf);
    const metaPayload = {
      schemaVersion: CACHE_META_SCHEMA_VERSION,
      cacheKey,
      hash: paths.hash,
      contentType,
      cacheControl,
      etag,
      upstreamEtag,
      lastModified,
      immutable: policy.immutable,
      revalidateMs: Number.isFinite(policy.revalidateMs) ? policy.revalidateMs : null,
      rawSize: rawBuf.length,
      gzipSize: hasGzip ? gzipBuf.length : 0,
      hasGzip,
      cachedAt: now,
      validatedAt: now,
      lastAccessedAt: now,
    };
    const metaJson = JSON.stringify(metaPayload);
    const metaBuf = Buffer.from(metaJson, 'utf8');

    await this._writeAtomic(paths.rawPath, rawBuf);
    if (hasGzip) {
      await this._writeAtomic(paths.gzipPath, gzipBuf);
    } else {
      await fs.promises.unlink(paths.gzipPath).catch(() => {});
    }
    await this._writeAtomic(paths.metaPath, metaBuf);

    const prev = this._entries.get(cacheKey);
    if (prev) {
      this._entries.delete(cacheKey);
      this._totalBytes = Math.max(0, this._totalBytes - prev.entryBytes);
    }

    const entryBytes = rawBuf.length + (hasGzip ? gzipBuf.length : 0) + metaBuf.length;
    const entry = {
      ...metaPayload,
      ...paths,
      revalidateMs: policy.revalidateMs,
      metaSize: metaBuf.length,
      entryBytes,
      lastDiskTouchAt: now,
    };
    this._entries.set(cacheKey, entry);
    this._totalBytes += entryBytes;
    await this._evictIfNeeded();
    return { entry, gzipBuf };
  }

  /**
   * 在上游返回 304 Not Modified 时续期本地磁盘缓存条目的 `validatedAt` 时间戳。
   *
   * @param {object} entry 既有缓存项
   * @returns {Promise<void>}
   */
  async _refreshValidatedAt(entry) {
    const now = this.nowFn();
    entry.validatedAt = now;
    entry.lastAccessedAt = now;
    entry.lastDiskTouchAt = now;
    this._entries.delete(entry.cacheKey);
    this._entries.set(entry.cacheKey, entry);

    const metaPayload = {
      schemaVersion: CACHE_META_SCHEMA_VERSION,
      cacheKey: entry.cacheKey,
      hash: entry.hash,
      contentType: entry.contentType,
      cacheControl: entry.cacheControl,
      etag: entry.etag,
      upstreamEtag: entry.upstreamEtag,
      lastModified: entry.lastModified,
      immutable: entry.immutable,
      revalidateMs: Number.isFinite(entry.revalidateMs) ? entry.revalidateMs : null,
      rawSize: entry.rawSize,
      gzipSize: entry.gzipSize,
      hasGzip: entry.hasGzip,
      cachedAt: entry.cachedAt,
      validatedAt: now,
      lastAccessedAt: now,
    };
    const metaBuf = Buffer.from(JSON.stringify(metaPayload), 'utf8');
    const delta = metaBuf.length - entry.metaSize;
    entry.metaSize = metaBuf.length;
    entry.entryBytes += delta;
    this._totalBytes = Math.max(0, this._totalBytes + delta);
    await this._writeAtomic(entry.metaPath, metaBuf).catch(() => {});
  }

  /**
   * 向上游区服拉取或条件校验单个静态资源（由 Singleflight 合并并发调用）。
   *
   * @param {string} cacheKey 完整上游 URL
   * @param {string} subpath 资源相对路径
   * @param {object | undefined} staleEntry 待续期校验的既有磁盘缓存项
   * @param {string | undefined} acceptHeader 客户端 Accept 头
   * @returns {Promise<object>} 回源结果
   */
  async _fetchOrRevalidate(cacheKey, subpath, staleEntry, acceptHeader) {
    const reqHeaders = {};
    if (this.userAgent) reqHeaders['User-Agent'] = this.userAgent;
    if (acceptHeader) reqHeaders.Accept = acceptHeader;
    if (staleEntry) {
      if (staleEntry.upstreamEtag) {
        reqHeaders['If-None-Match'] = staleEntry.upstreamEtag;
      } else if (staleEntry.lastModified) {
        reqHeaders['If-Modified-Since'] = staleEntry.lastModified;
      }
    }

    let upstreamRes;
    try {
      upstreamRes = await this.fetchImpl(cacheKey, {
        method: 'GET',
        redirect: 'manual',
        headers: reqHeaders,
        signal: AbortSignal.timeout(this.upstreamTimeoutMs),
      });
    } catch (err) {
      if (staleEntry) {
        const fallbackRaw = await fs.promises.readFile(staleEntry.rawPath).catch(() => null);
        if (fallbackRaw) {
          return {
            kind: 'cached',
            entry: staleEntry,
            rawBuf: fallbackRaw,
            gzipBuf: null,
            cacheStatus: 'STALE',
          };
        }
      }
      return {
        kind: 'error',
        message: `代理上游静态资源失败：${err?.message || '网络异常'}`,
      };
    }

    if (upstreamRes.status === 304 && staleEntry) {
      await this._refreshValidatedAt(staleEntry);
      return {
        kind: 'cached',
        entry: staleEntry,
        rawBuf: null,
        gzipBuf: null,
        cacheStatus: 'REVALIDATED',
      };
    }

    const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
    const upstreamCacheControl = upstreamRes.headers.get('cache-control') || '';
    const upstreamEtag = upstreamRes.headers.get('etag') || '';
    const lastModified = upstreamRes.headers.get('last-modified') || '';
    const isHtmlPayload = contentType.toLowerCase().includes('text/html');
    const policy = classifyAssetCachePolicy(subpath);

    let rawBuf;
    try {
      rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
    } catch (err) {
      return {
        kind: 'error',
        message: `读取上游静态资源响应体失败：${err?.message || '流中断'}`,
      };
    }

    const canPersist =
      upstreamRes.status === 200 &&
      !isHtmlPayload &&
      policy.tier !== 'api' &&
      rawBuf.length > 0 &&
      !isUncacheableCacheControl(upstreamCacheControl);

    const browserCacheControl =
      policy.tier === 'api'
        ? policy.browserCacheControl
        : upstreamRes.status === 200 && !isHtmlPayload
          ? policy.immutable && !isUncacheableCacheControl(upstreamCacheControl)
            ? policy.browserCacheControl
            : upstreamCacheControl || policy.browserCacheControl
          : upstreamCacheControl;

    if (!canPersist) {
      if (staleEntry) {
        await this._removeEntry(cacheKey);
      }
      const passthroughHeaders = { 'content-type': contentType };
      if (browserCacheControl) passthroughHeaders['cache-control'] = browserCacheControl;
      if (upstreamEtag) passthroughHeaders.etag = upstreamEtag;
      if (lastModified) passthroughHeaders['last-modified'] = lastModified;
      return {
        kind: 'uncached',
        status: upstreamRes.status,
        headers: passthroughHeaders,
        rawBuf,
      };
    }

    const serveEtag = buildServeEtag(upstreamEtag, rawBuf);
    const stored = await this._storeEntry({
      cacheKey,
      subpath,
      rawBuf,
      contentType,
      cacheControl: browserCacheControl,
      etag: serveEtag,
      upstreamEtag,
      lastModified,
      policy,
    });

    if (stored) {
      return {
        kind: 'cached',
        entry: stored.entry,
        rawBuf,
        gzipBuf: stored.gzipBuf,
        cacheStatus: 'MISS',
      };
    }

    // 单文件超出磁盘缓存阈值或未启用磁盘目录时，仍按需临时压缩并附带分级缓存头返回给浏览器
    let transientGzip = null;
    if (rawBuf.length >= MIN_GZIP_BYTES && isCompressibleAsset(subpath, contentType)) {
      transientGzip = await gzipAsync(rawBuf).catch(() => null);
      if (transientGzip && transientGzip.length >= rawBuf.length * 0.95) {
        transientGzip = null;
      }
    }
    return {
      kind: 'transient',
      meta: {
        contentType,
        cacheControl: browserCacheControl,
        etag: serveEtag,
        lastModified,
        hasGzip: Boolean(transientGzip),
      },
      rawBuf,
      gzipBuf: transientGzip,
    };
  }

  /**
   * 向浏览器写出命中缓存项的 HTTP 响应（自动处理 304 协商、HEAD 请求及 Gzip 编码选择）。
   *
   * @param {object} params 响应参数
   * @param {object} params.entry 缓存元数据项
   * @param {Buffer | null} [params.rawBuf] 可选内存中的原始字节（避免刚落盘又读盘）
   * @param {Buffer | null} [params.gzipBuf] 可选内存中的 Gzip 字节
   * @param {string} params.method HTTP 方法（GET 或 HEAD）
   * @param {import('node:http').IncomingMessage} params.req HTTP 请求
   * @param {import('node:http').ServerResponse} params.res HTTP 响应
   * @param {string} params.cacheStatus 缓存命中状态标识（HIT / MISS / REVALIDATED / STALE）
   * @returns {Promise<boolean>} 若磁盘文件不存在需回源重试则返回 false，已发送响应返回 true
   */
  async _respondFromEntry({ entry, rawBuf = null, gzipBuf = null, method, req, res, cacheStatus }) {
    if (isConditionalRequestFresh(req.headers, entry)) {
      const headers304 = {
        'cache-control': entry.cacheControl,
        etag: entry.etag,
        'x-tl-asset-cache': cacheStatus,
      };
      if (entry.lastModified) headers304['last-modified'] = entry.lastModified;
      if (entry.hasGzip) headers304.vary = 'Accept-Encoding';
      res.writeHead(304, headers304);
      res.end();
      return true;
    }

    const useGzip = Boolean(entry.hasGzip && clientAcceptsGzip(req.headers));
    const headers = {
      'content-type': entry.contentType,
      'cache-control': entry.cacheControl,
      etag: entry.etag,
      'x-tl-asset-cache': cacheStatus,
    };
    if (entry.lastModified) headers['last-modified'] = entry.lastModified;
    if (entry.hasGzip) headers.vary = 'Accept-Encoding';
    if (useGzip) headers['content-encoding'] = 'gzip';

    if (method === 'HEAD') {
      headers['content-length'] = useGzip ? entry.gzipSize : entry.rawSize;
      res.writeHead(200, headers);
      res.end();
      return true;
    }

    let body = useGzip ? gzipBuf : rawBuf;
    if (!body) {
      const targetPath = useGzip ? entry.gzipPath : entry.rawPath;
      try {
        body = await fs.promises.readFile(targetPath);
      } catch {
        return false;
      }
    }

    headers['content-length'] = body.length;
    res.writeHead(200, headers);
    res.end(body);
    return true;
  }

  /**
   * 代理并缓存单个上游游戏静态资源请求。
   *
   * @param {object} params 请求上下文
   * @param {URL} params.targetUrl 已校验同源的上游完整 URL
   * @param {string} params.subpath 资源相对路径（不含前导斜杠）
   * @param {'GET' | 'HEAD'} params.method HTTP 请求方法
   * @param {import('node:http').IncomingMessage} params.req HTTP 请求对象
   * @param {import('node:http').ServerResponse} params.res HTTP 响应对象
   * @param {(res: import('node:http').ServerResponse, code: number, payload: object) => void} params.sendError 错误 JSON 响应回调
   * @returns {Promise<void>}
   */
  async serve({ targetUrl, subpath, method, req, res, sendError }) {
    await this.init();

    const cacheKey = targetUrl.toString();
    const now = this.nowFn();
    const policy = classifyAssetCachePolicy(subpath);
    let existing = this._entries.get(cacheKey);
    if (existing && policy.tier === 'api') {
      await this._removeEntry(cacheKey);
      existing = undefined;
    }
    const isFresh =
      existing &&
      (existing.immutable ||
        (existing.revalidateMs > 0 && now - existing.validatedAt <= existing.revalidateMs));

    if (isFresh) {
      this._touchEntry(existing, now);
      const served = await this._respondFromEntry({
        entry: existing,
        method,
        req,
        res,
        cacheStatus: 'HIT',
      });
      if (served) return;
      // 磁盘文件被外部清理，移除失效索引后自动走下方回源
      await this._removeEntry(cacheKey);
    }

    // 未命中缓存时的 HEAD 请求直接轻量回源 HEAD，避免阻塞下载完整大文件
    if (method === 'HEAD' && !this._entries.has(cacheKey)) {
      let headRes;
      try {
        headRes = await this.fetchImpl(cacheKey, {
          method: 'HEAD',
          redirect: 'manual',
          headers: {
            ...(this.userAgent ? { 'User-Agent': this.userAgent } : {}),
            ...(req.headers?.accept ? { Accept: req.headers.accept } : {}),
          },
          signal: AbortSignal.timeout(this.upstreamTimeoutMs),
        });
      } catch (err) {
        sendError(res, 502, { error: `代理上游静态资源失败：${err?.message || '网络异常'}` });
        return;
      }
      const headers = {};
      for (const key of ['content-type', 'cache-control', 'etag', 'last-modified', 'content-length']) {
        const val = headRes.headers.get(key);
        if (val) headers[key] = val;
      }
      const contentType = String(headers['content-type'] || '').toLowerCase();
      if (policy.tier === 'api') {
        headers['cache-control'] = policy.browserCacheControl;
      } else if (
        headRes.status === 200 &&
        !contentType.includes('text/html') &&
        !headers['cache-control']
      ) {
        headers['cache-control'] = policy.browserCacheControl;
      }
      res.writeHead(headRes.status, headers);
      res.end();
      return;
    }

    const staleEntry = this._entries.get(cacheKey);
    let pending = this._inflight.get(cacheKey);
    if (!pending) {
      pending = this._fetchOrRevalidate(
        cacheKey,
        subpath,
        staleEntry,
        req.headers?.accept,
      ).finally(() => {
        this._inflight.delete(cacheKey);
      });
      this._inflight.set(cacheKey, pending);
    }

    const outcome = await pending;
    if (outcome.kind === 'error') {
      sendError(res, 502, { error: outcome.message });
      return;
    }

    if (outcome.kind === 'uncached') {
      const headers = { ...outcome.headers, 'x-tl-asset-cache': 'BYPASS' };
      if (method === 'HEAD') {
        headers['content-length'] = outcome.rawBuf.length;
        res.writeHead(outcome.status, headers);
        res.end();
        return;
      }
      headers['content-length'] = outcome.rawBuf.length;
      res.writeHead(outcome.status, headers);
      res.end(outcome.rawBuf);
      return;
    }

    if (outcome.kind === 'transient') {
      if (isConditionalRequestFresh(req.headers, outcome.meta)) {
        const headers304 = {
          'cache-control': outcome.meta.cacheControl,
          etag: outcome.meta.etag,
          'x-tl-asset-cache': 'BYPASS',
        };
        if (outcome.meta.lastModified) headers304['last-modified'] = outcome.meta.lastModified;
        if (outcome.meta.hasGzip) headers304.vary = 'Accept-Encoding';
        res.writeHead(304, headers304);
        res.end();
        return;
      }
      const useGzip = Boolean(outcome.gzipBuf && clientAcceptsGzip(req.headers));
      const body = useGzip ? outcome.gzipBuf : outcome.rawBuf;
      const headers = {
        'content-type': outcome.meta.contentType,
        'cache-control': outcome.meta.cacheControl,
        etag: outcome.meta.etag,
        'content-length': body.length,
        'x-tl-asset-cache': 'BYPASS',
      };
      if (outcome.meta.lastModified) headers['last-modified'] = outcome.meta.lastModified;
      if (outcome.meta.hasGzip) headers.vary = 'Accept-Encoding';
      if (useGzip) headers['content-encoding'] = 'gzip';
      res.writeHead(200, headers);
      if (method === 'HEAD') res.end();
      else res.end(body);
      return;
    }

    const served = await this._respondFromEntry({
      entry: outcome.entry,
      rawBuf: outcome.rawBuf,
      gzipBuf: outcome.gzipBuf,
      method,
      req,
      res,
      cacheStatus: outcome.cacheStatus,
    });
    if (!served) {
      await this._removeEntry(cacheKey);
      sendError(res, 502, { error: '读取本地静态资源缓存失败' });
    }
  }
}
