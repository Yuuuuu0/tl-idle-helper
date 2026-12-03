import fs from 'node:fs';
import path from 'node:path';

let tmpSeq = 0;

/**
 * 原子写入文本文件：先写入同目录临时文件再 rename 替换，避免崩溃导致数据损坏。
 *
 * @param {string} filePath 目标文件绝对路径
 * @param {string} content 待写入 UTF-8 内容
 * @param {{ mode?: number }} [options] 可选文件权限配置（如 0o600）
 */
export function atomicWriteFileSync(filePath, content, { mode } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpSeq}`;
  fs.writeFileSync(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  fs.renameSync(tmpPath, filePath);
  if (mode !== undefined) {
    fs.chmodSync(filePath, mode);
  }
}

/**
 * 判断日志条目对指定角色 ID 是否可见（与 TLRuntime visibleLog 保持一致）。
 *
 * @param {object} entry 日志条目
 * @param {number} role 当前角色 ID（0 表示全部可见）
 * @returns {boolean} 是否可见
 */
function isVisibleLog(entry, role) {
  return !role || !entry?.role || entry.role === role;
}

/**
 * 内存型 Web Storage 实现，供每个账号独立 VM 上下文的 sessionStorage 使用。
 */
export class MemoryStorage {
  constructor() {
    this._map = new Map();
  }

  /**
   * 获取当前存储的键数量。
   *
   * @returns {number} 键数量
   */
  get length() {
    return this._map.size;
  }

  /**
   * 读取指定键的值。
   *
   * @param {string} key 键名
   * @returns {string | null} 存储值，不存在返回 null
   */
  getItem(key) {
    const k = String(key);
    return this._map.has(k) ? this._map.get(k) : null;
  }

  /**
   * 写入指定键的值。
   *
   * @param {string} key 键名
   * @param {unknown} value 值（按 Web Storage 规范转为字符串）
   */
  setItem(key, value) {
    this._map.set(String(key), String(value));
  }

  /**
   * 删除指定键。
   *
   * @param {string} key 键名
   */
  removeItem(key) {
    this._map.delete(String(key));
  }

  /**
   * 清空全部存储项。
   */
  clear() {
    this._map.clear();
  }

  /**
   * 按索引返回对应键名。
   *
   * @param {number} index 键索引
   * @returns {string | null} 键名，越界返回 null
   */
  key(index) {
    const keys = Array.from(this._map.keys());
    return index >= 0 && index < keys.length ? keys[index] : null;
  }
}

/**
 * 基于本地 JSON 文件的单账号隔离 Storage 实现（实现完整 localStorage 接口，支持防抖与原子落盘）。
 */
export class FileLocalStorage {
  /**
   * 创建文件持久化 LocalStorage 实例并加载已有数据。
   *
   * @param {string} filePath 持久化 JSON 文件路径
   * @param {object} [options] 可选配置
   * @param {number} [options.debounceMs=150] 写入防抖间隔（毫秒）
   */
  constructor(filePath, { debounceMs = 150 } = {}) {
    this.filePath = filePath;
    this.debounceMs = debounceMs;
    this._map = new Map();
    this.version = 0;
    this._dirty = false;
    this._timer = null;
    this._loadSync();
  }

  /**
   * 从磁盘同步加载既有键值对，文件不存在或损坏时安全回退为空表。
   */
  _loadSync() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') {
            this._map.set(k, v);
          }
        }
      }
    } catch {
      // 文件损坏时保持空存储，避免阻断账号启动
    }
  }

  /**
   * 标记数据变更并调度防抖落盘。
   */
  _scheduleFlush() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flushSync();
    }, this.debounceMs);
    this._timer.unref?.();
  }

  /**
   * 获取当前存储的键总数。
   *
   * @returns {number} 键数量
   */
  get length() {
    return this._map.size;
  }

  /**
   * 读取指定键对应的字符串值。
   *
   * @param {string} key 键名
   * @returns {string | null} 值或 null
   */
  getItem(key) {
    const k = String(key);
    return this._map.has(k) ? this._map.get(k) : null;
  }

  /**
   * 判断键名是否为仅用于单进程内存租约心跳的临时键（无需落盘与触发快照推送）。
   *
   * @param {string} key 存储键名
   * @returns {boolean} 是否为临时租约键
   */
  _isEphemeralKey(key) {
    return key.includes(':lease:');
  }

  /**
   * 写入指定键值对并触发防抖落盘（租约心跳键仅保留在内存中）。
   *
   * @param {string} key 键名
   * @param {unknown} value 值（转为字符串保存）
   */
  setItem(key, value) {
    const k = String(key);
    const v = String(value);
    if (this._map.get(k) === v) return;
    this._map.set(k, v);
    if (this._isEphemeralKey(k)) return;
    this.version += 1;
    this._scheduleFlush();
  }

  /**
   * 移除指定键并触发防抖落盘。
   *
   * @param {string} key 键名
   */
  removeItem(key) {
    const k = String(key);
    if (!this._map.has(k)) return;
    this._map.delete(k);
    if (this._isEphemeralKey(k)) return;
    this.version += 1;
    this._scheduleFlush();
  }

  /**
   * 清空全部键值并触发防抖落盘。
   */
  clear() {
    if (this._map.size === 0) return;
    this._map.clear();
    this.version += 1;
    this._scheduleFlush();
  }

  /**
   * 按插入顺序索引获取键名。
   *
   * @param {number} index 索引位置
   * @returns {string | null} 键名，越界返回 null
   */
  key(index) {
    const keys = Array.from(this._map.keys());
    return index >= 0 && index < keys.length ? keys[index] : null;
  }

  /**
   * 立即同步将未落盘数据原子写入磁盘，适用于退出或导入前刷盘（过滤内存租约键）。
   */
  flushSync() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._dirty) return;
    const obj = {};
    for (const [k, v] of this._map.entries()) {
      if (!this._isEphemeralKey(k)) {
        obj[k] = v;
      }
    }
    atomicWriteFileSync(this.filePath, JSON.stringify(obj, null, 2));
    this._dirty = false;
  }

  /**
   * 释放定时器资源并同步落盘。
   */
  dispose() {
    this.flushSync();
  }
}

/**
 * 基于本地 JSON 文件的单账号日志库实现，兼容 TLRuntime createLogStore 异步接口。
 */
export class FileLogStore {
  /**
   * 创建文件日志存储实例。
   *
   * @param {string} filePath 日志文件绝对路径
   * @param {object} [options] 可选配置
   * @param {number} [options.debounceMs=200] 写入防抖间隔（毫秒）
   */
  constructor(filePath, { debounceMs = 200 } = {}) {
    this.filePath = filePath;
    this.debounceMs = debounceMs;
    this.supported = true;
    this._opened = false;
    this._entries = [];
    this._dirty = false;
    this._timer = null;
  }

  /**
   * 确保磁盘历史日志已加载到内存。
   */
  _ensureLoaded() {
    if (this._opened) return;
    this._opened = true;
    if (!fs.existsSync(this.filePath)) {
      this._entries = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this._entries = parsed.filter((entry) => entry && typeof entry === 'object');
      } else {
        this._entries = [];
      }
    } catch {
      this._entries = [];
    }
  }

  /**
   * 标记日志变更并调度防抖落盘。
   */
  _scheduleFlush() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.flushSync();
    }, this.debounceMs);
    this._timer.unref?.();
  }

  /**
   * 打开日志库并加载磁盘数据。
   *
   * @returns {Promise<void>}
   */
  async open() {
    this._ensureLoaded();
  }

  /**
   * 批量追加日志条目。
   *
   * @param {Array<object>} entries 待写入日志条目数组
   * @returns {Promise<void>}
   */
  async append(entries) {
    this._ensureLoaded();
    if (!Array.isArray(entries) || entries.length === 0) return;
    for (const entry of entries) {
      if (entry && typeof entry === 'object') {
        this._entries.push({ ...entry });
      }
    }
    this._scheduleFlush();
  }

  /**
   * 按时间倒序读取指定角色可见的日志条目。
   *
   * @param {number} [limit=Infinity] 最大返回条数
   * @param {number} [role=0] 角色 ID（0 表示不过滤角色）
   * @returns {Promise<Array<object>>} 倒序排列的日志列表
   */
  async read(limit = Infinity, role = 0) {
    this._ensureLoaded();
    const visible = this._entries
      .filter((entry) => isVisibleLog(entry, role))
      .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    const max = Number.isFinite(limit) ? Math.max(0, limit) : visible.length;
    return visible.slice(0, max).map((entry) => ({ ...entry }));
  }

  /**
   * 计算日志库当前总条数及 JSON UTF-8 字节占用（与 TLPolicy.logSummary 对齐）。
   *
   * @returns {Promise<{ count: number, bytes: number }>} 占用统计
   */
  async summary() {
    this._ensureLoaded();
    const count = this._entries.length;
    const bytes = count === 0 ? 2 : Buffer.byteLength(JSON.stringify(this._entries), 'utf8');
    return { count, bytes };
  }

  /**
   * 清理早于截止时间戳的过期日志。
   *
   * @param {number} cutoff 截止时间戳（毫秒，严格小于该值的条目将被删除）
   * @returns {Promise<void>}
   */
  async prune(cutoff) {
    this._ensureLoaded();
    const before = this._entries.length;
    this._entries = this._entries.filter((entry) => !(Number(entry?.at) < cutoff));
    if (this._entries.length !== before) {
      this._scheduleFlush();
    }
  }

  /**
   * 清空全部或指定角色可见的日志记录。
   *
   * @param {number} [role=0] 角色 ID（0 表示清空全部）
   * @returns {Promise<void>}
   */
  async clear(role = 0) {
    this._ensureLoaded();
    const before = this._entries.length;
    if (!role) {
      this._entries = [];
    } else {
      this._entries = this._entries.filter((entry) => !isVisibleLog(entry, role));
    }
    if (this._entries.length !== before) {
      this._scheduleFlush();
    }
  }

  /**
   * 立即同步将日志原子落盘到磁盘。
   */
  flushSync() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._dirty) return;
    atomicWriteFileSync(this.filePath, JSON.stringify(this._entries));
    this._dirty = false;
  }

  /**
   * 释放定时器资源并同步落盘。
   */
  dispose() {
    this.flushSync();
  }
}
