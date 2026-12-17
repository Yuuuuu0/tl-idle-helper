/**
 * 物品回收模板服务：负责回收模板与执行记录的持久化、可回收物品池维护，
 * 以及按北京时间每日定时对模板生效账号逐个执行自动回收。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  SEED_RECYCLE_ITEMS,
  classifyRecycleItem,
  executeItemRecycle,
  normalizeRecycleTemplate,
} from './item-recycle.mjs';
import { atomicWriteFileSync } from './storage.mjs';

const STATE_VERSION = 1;
const MAX_HISTORY_RECORDS = 300;
const DEFAULT_TICK_MS = 30 * 1000;
/** 定时点错过后（如服务重启）允许补跑的时间窗口 */
const CATCH_UP_WINDOW_MS = 60 * 60 * 1000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
/** 全服物品清单中可能可回收的非宝石物品名称特征（排除发型图、染发剂等无关道具） */
const CATALOG_MATERIAL_RE = /棉布|秘银|万灵石|精华|根骨丹|金刚锉|强化露|神符|符$/;

/**
 * 构造带 HTTP 状态码的业务错误。
 *
 * @param {number} statusCode HTTP 状态码
 * @param {string} message 错误信息
 * @returns {Error} 错误对象
 */
function createHttpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * 将时间戳换算为北京时间的日期与分钟字符串。
 *
 * @param {number} ts 毫秒时间戳
 * @returns {{ day: string, hm: string }} 形如 { day: '2026-12-17', hm: '23:30' }
 */
export function toBeijingClock(ts) {
  const iso = new Date(ts + BEIJING_OFFSET_MS).toISOString();
  return { day: iso.slice(0, 10), hm: iso.slice(11, 16) };
}

/**
 * 物品回收模板与定时调度服务。
 */
export class RecycleService {
  /**
   * @param {object} options 配置项
   * @param {string} options.dataDir 数据目录（状态文件为 recycle.json）
   * @param {(id: string) => import('./account-session.mjs').AccountSession | null} options.getSession 按 ID 取账号会话
   * @param {() => Array<object>} [options.getCatalogItems] 获取全服物品清单（用于补全物品池）
   * @param {(result: object) => void} [options.onAccountDone] 单账号回收完成回调（用于刷新面板）
   * @param {() => number} [options.now] 当前时间函数
   * @param {Function} [options.executor] 单账号回收执行器（测试注入）
   */
  constructor({ dataDir, getSession, getCatalogItems = () => [], onAccountDone = () => {}, now = Date.now, executor = executeItemRecycle }) {
    this.filePath = path.join(dataDir, 'recycle.json');
    this.getSession = getSession;
    this.getCatalogItems = getCatalogItems;
    this.onAccountDone = onAccountDone;
    this.now = now;
    this.executor = executor;
    this.state = { version: STATE_VERSION, templates: [], known: {}, slots: {}, history: [] };
    this.runningAccounts = new Set();
    this._queue = Promise.resolve();
    this._timer = null;
    this._load();
  }

  /**
   * 从磁盘恢复模板、物品池、已执行时间点与执行记录。
   */
  _load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.state.templates = (Array.isArray(parsed.templates) ? parsed.templates : []).map(normalizeRecycleTemplate);
      this.state.known = parsed.known && typeof parsed.known === 'object' ? parsed.known : {};
      this.state.slots = parsed.slots && typeof parsed.slots === 'object' ? parsed.slots : {};
      this.state.history = Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY_RECORDS) : [];
    } catch {
      // 状态文件损坏时以空状态启动
    }
  }

  /**
   * 原子写入状态文件。
   */
  _save() {
    atomicWriteFileSync(this.filePath, JSON.stringify(this.state, null, 2));
  }

  /**
   * 返回控制台所需的完整视图：模板、物品池、最近执行记录与执行中账号。
   *
   * @returns {{ templates: Array<object>, pool: Array<object>, history: Array<object>, runningAccountIds: string[] }}
   */
  getView() {
    return {
      templates: this.state.templates,
      pool: this.getPool(),
      history: this.state.history.slice(0, 100),
      runningAccountIds: [...this.runningAccounts],
    };
  }

  /**
   * 合并实测种子、运行期见过的可回收物品与全服物品清单中的宝石/相关材料，生成带菜单分类的模板可选物品池。
   *
   * @returns {Array<{ group: string, id: number, name: string, category: string, kind: string, family?: string, level?: number, unit: number | null, reward: string, confirmed: boolean }>}
   */
  getPool() {
    const pool = new Map();
    const put = (entry) => {
      const cls = classifyRecycleItem(entry.name, entry.category);
      if (cls.kind === 'gem' && !(cls.level > 0)) return;
      pool.set(entry.group, { ...pool.get(entry.group), ...entry, ...cls, id: Number(entry.group.slice(4)) });
    };
    for (const item of this.getCatalogItems() || []) {
      if (item?.id == null || !item.name) continue;
      const isGem = item.category === 'gem';
      if (!isGem && !CATALOG_MATERIAL_RE.test(item.name)) continue;
      put({ group: `item${item.id}`, name: item.name, category: isGem ? '宝石' : '材料', unit: null, reward: '', confirmed: false });
    }
    for (const [id, name, category, , unit] of SEED_RECYCLE_ITEMS) {
      put({ group: `item${id}`, name, category, unit, reward: '赠送元宝', confirmed: true });
    }
    for (const known of Object.values(this.state.known)) {
      put({ ...known, confirmed: true });
    }
    return [...pool.values()].sort((a, b) => a.id - b.id);
  }

  /**
   * 记录回收面板中出现过的非装备物品，作为已确认可回收的物品池。
   *
   * @param {Array<object>} rows RECYCLE list 返回的面板行
   */
  _rememberRows(rows) {
    for (const row of rows || []) {
      if (!/^item\d+$/.test(String(row?.group)) || row.category === '装备') continue;
      this.state.known[row.group] = {
        group: row.group,
        name: row.name,
        category: row.category,
        level: Number(row.level) || 0,
        unit: Number(row.unit) || 0,
        reward: row.reward || '',
        icon: row.icon || '',
      };
    }
  }

  /**
   * 新增或更新回收模板；同一账号只能属于一个模板。
   *
   * @param {object} raw 模板数据（无 id 时新建）
   * @returns {object} 规范化后的模板
   */
  saveTemplate(raw) {
    const existing = this.state.templates.find((t) => t.id === raw?.id);
    const template = normalizeRecycleTemplate({
      ...raw,
      createdAt: existing?.createdAt,
      updatedAt: this.now(),
    });
    for (const other of this.state.templates) {
      if (other.id === template.id) continue;
      const conflict = template.accountIds.find((id) => other.accountIds.includes(id));
      if (conflict) {
        const label = this.getSession(conflict)?.config?.label || conflict;
        throw createHttpError(400, `账号「${label}」已在模板「${other.name}」中生效，一个账号只能属于一个模板`);
      }
    }
    if (existing) {
      this.state.templates = this.state.templates.map((t) => (t.id === template.id ? template : t));
    } else {
      this.state.templates.push(template);
    }
    this._save();
    return template;
  }

  /**
   * 删除回收模板。
   *
   * @param {string} id 模板 ID
   */
  deleteTemplate(id) {
    const before = this.state.templates.length;
    this.state.templates = this.state.templates.filter((t) => t.id !== id);
    if (this.state.templates.length === before) {
      throw createHttpError(404, '回收模板不存在');
    }
    this._save();
  }

  /**
   * 清空执行记录。
   */
  clearHistory() {
    this.state.history = [];
    this._save();
  }

  /**
   * 按模板对生效账号（或其子集）逐个执行回收；所有执行串行排队，避免同一账号并发操作。
   *
   * @param {object} params 执行参数
   * @param {string} params.templateId 模板 ID
   * @param {string[]} [params.accountIds] 仅执行这些账号（须属于模板）
   * @param {boolean} [params.dryRun=false] 仅预览收益
   * @param {'manual' | 'schedule'} [params.trigger='manual'] 触发来源
   * @returns {Promise<{ results: Array<object> }>} 各账号执行结果
   */
  run({ templateId, accountIds, dryRun = false, trigger = 'manual' }) {
    const template = this.state.templates.find((t) => t.id === templateId);
    if (!template) {
      return Promise.reject(createHttpError(404, '回收模板不存在'));
    }
    const targets = Array.isArray(accountIds)
      ? template.accountIds.filter((id) => accountIds.includes(id))
      : template.accountIds;
    if (targets.length === 0) {
      return Promise.reject(createHttpError(400, '模板没有可执行的生效账号'));
    }
    const job = this._queue.then(() => this._runTargets(template, targets, dryRun, trigger));
    this._queue = job.catch(() => {});
    return job;
  }

  /**
   * 串行执行模板下的目标账号并写入执行记录。
   *
   * @param {object} template 回收模板
   * @param {string[]} targets 目标账号 ID
   * @param {boolean} dryRun 是否仅预览
   * @param {string} trigger 触发来源
   * @returns {Promise<{ results: Array<object> }>} 执行结果
   */
  async _runTargets(template, targets, dryRun, trigger) {
    const results = [];
    for (const accountId of targets) {
      const session = this.getSession(accountId);
      let result;
      if (!session) {
        result = { accountId, status: 'skipped', message: '账号不存在', lines: [], receipt: null, rows: [] };
      } else {
        this.runningAccounts.add(accountId);
        try {
          result = await this.executor({ session, template, dryRun });
        } finally {
          this.runningAccounts.delete(accountId);
        }
      }
      this._rememberRows(result.rows);
      const record = {
        at: this.now(),
        trigger,
        dryRun,
        templateId: template.id,
        templateName: template.name,
        accountId,
        label: session?.config?.label || accountId,
        status: result.status,
        message: result.message,
        receipt: result.receipt,
        lines: result.lines,
      };
      results.push(record);
      if (!dryRun) {
        this.state.history.unshift(record);
        this.state.history.length = Math.min(this.state.history.length, MAX_HISTORY_RECORDS);
      }
      this._save();
      this.onAccountDone(record);
    }
    return { results };
  }

  /**
   * 定时巡检：对已到点且今天未执行过的模板时间点触发回收（错过时间点在 1 小时窗口内补跑）。
   */
  tick() {
    const nowTs = this.now();
    const { day } = toBeijingClock(nowTs);
    for (const template of this.state.templates) {
      if (!template.enabled || template.accountIds.length === 0) continue;
      for (const hm of template.times) {
        const slotKey = `${template.id}@${hm}`;
        if (this.state.slots[slotKey] === day) continue;
        const slotTs = Date.parse(`${day}T${hm}:00+08:00`);
        if (nowTs < slotTs || nowTs - slotTs > CATCH_UP_WINDOW_MS) continue;
        this.state.slots[slotKey] = day;
        this._save();
        this.run({ templateId: template.id, trigger: 'schedule' }).catch(() => {});
      }
    }
  }

  /**
   * 启动定时巡检。
   *
   * @param {number} [tickMs=30000] 巡检间隔毫秒
   */
  start(tickMs = DEFAULT_TICK_MS) {
    this.stop();
    this._timer = setInterval(() => this.tick(), tickMs);
    this._timer.unref?.();
  }

  /**
   * 停止定时巡检。
   */
  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}
