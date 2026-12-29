import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_GEM_TUPLES, BUILTIN_STANDARD_ITEMS } from './builtin-items.mjs';
import { hasPendingAutopilotActivity } from './gem-synth.mjs';

const DEFAULT_GAME_SERVER_URL = 'https://tl2.jayczee.top:11212';
const CHROME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAVE_DEBOUNCE_MS = 1500;
const FRONTEND_FETCH_TIMEOUT_MS = 10000;
const DEFAULT_PROTOCOL_QUERY_TIMEOUT_MS = 15000;

/** 物品目录标准分类枚举及展示名称 */
export const ITEM_CATALOG_CATEGORIES = [
  { key: 'gem', label: '宝石' },
  { key: 'material', label: '打造材料' },
  { key: 'consumable', label: '消耗道具' },
  { key: 'pet', label: '珍兽用品' },
  { key: 'fragment', label: '秘籍残页' },
  { key: 'other', label: '其他物品' },
];

const VALID_CATEGORY_SET = new Set(ITEM_CATALOG_CATEGORIES.map((c) => c.key));

/** 排除已知非背包交易物品（如重楼兑换装备 ID、初始外观占位 ID） */
const EXCLUDED_ITEM_IDS = new Set([0, 98011, 98012]);

/**
 * 判断值是否为正安全整数。
 *
 * @param {unknown} value 待检测值
 * @returns {number | null} 合法正整数或 null
 */
function toPositiveInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * 清理物品描述文案（合并多余空白并截断过长文本）。
 *
 * @param {unknown} raw 原始描述
 * @param {number} [maxLen=120] 最大字符长度
 * @returns {string} 精简后的单行说明
 */
function sanitizeDesc(raw, maxLen = 120) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * 解析装备基础属性字段（JSON 字符串或键值对象）为干净的数值映射对象。
 *
 * @param {unknown} raw 原始 baseStats / effects 字段
 * @returns {Record<string, number>} 过滤后的数值属性对象
 */
function parseStatsObject(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '{}') return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const result = {};
  for (const [key, val] of Object.entries(obj)) {
    const num = Number(val);
    if (key && Number.isFinite(num) && num !== 0) {
      result[key] = num;
    }
  }
  return result;
}

/**
 * 浅比较两个数值属性对象是否完全一致。
 *
 * @param {Record<string, number>} a 对象 A
 * @param {Record<string, number>} b 对象 B
 * @returns {boolean} 是否等价
 */
function statsEqual(a, b) {
  const keysA = Object.keys(a || {});
  const keysB = Object.keys(b || {});
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * 根据物品模板字段与名称推断所属目录分类。
 *
 * @param {object} raw 原始物品字段
 * @returns {string} 分类键（gem | material | consumable | pet | fragment | other）
 */
export function inferItemCategory(raw) {
  if (raw?.category && VALID_CATEGORY_SET.has(raw.category)) {
    return raw.category;
  }
  const id = toPositiveInt(raw?.id ?? raw?.itemId) || 0;
  const name = String(raw?.name || '').trim();
  const gemLevel = Number(raw?.gemLevel || 0);
  const gemType = String(raw?.gemType || '').trim();
  const type = Number(raw?.type || 0);
  const useEffect = typeof raw?.useEffect === 'string'
    ? raw.useEffect
    : raw?.useEffect
      ? JSON.stringify(raw.useEffect)
      : '';

  if (
    gemLevel > 0 ||
    gemType.length > 0 ||
    (id >= 4000 && id <= 4199) ||
    (id >= 50100000 && id <= 50999999) ||
    (id >= 98051011 && id <= 98051099) ||
    /(?:冥晶?石|(?:红|黄|蓝|绿|黑)宝石)[(（]\d+级/.test(name)
  ) {
    return 'gem';
  }
  if (
    name.endsWith('技能秘籍残页') ||
    name.startsWith('心法碎片：') ||
    name.startsWith('招式碎片：') ||
    name.startsWith('秘籍：') ||
    name.startsWith('要诀：')
  ) {
    return 'fragment';
  }
  if (
    useEffect.includes('HATCH_PET') ||
    name.startsWith('珍兽技能书·') ||
    name.includes('珍兽') ||
    name.includes('根骨丹') ||
    name.includes('还童') ||
    name.includes('兽魂')
  ) {
    return 'pet';
  }
  if (
    type === 3 ||
    type === 4 ||
    name.includes('棉布') ||
    name.includes('秘银') ||
    name.includes('精铁') ||
    name.includes('强化') ||
    name.includes('神节') ||
    name.includes('神符') ||
    name.includes('神兵符') ||
    name.includes('万灵石') ||
    name.includes('燕弦') ||
    name.includes('兵魄') ||
    name.includes('秦皇珠') ||
    name.includes('镶嵌符') ||
    name.includes('合成符') ||
    name.includes('摘除符') ||
    name.includes('转移符') ||
    name.includes('雕琢符') ||
    name.includes('琢刻') ||
    name.includes('熔炼符') ||
    name.includes('刻铭符') ||
    name.includes('萃取符') ||
    name.includes('载效符') ||
    name.includes('打孔') ||
    name.includes('金刚锉') ||
    name.includes('金刚砂') ||
    name.includes('鉴定')
  ) {
    return 'material';
  }
  if (type === 2 || useEffect.length > 0 || name.endsWith('丹') || name.endsWith('药') || name.endsWith('散') || name.endsWith('令牌')) {
    return 'consumable';
  }
  return 'other';
}

/**
 * 从游戏首页 HTML 中提取主前端脚本候选 URL 列表（兼容 CDN 绝对地址与同源回退地址）。
 *
 * @param {string} html 游戏首页 HTML 文本
 * @param {string} origin 游戏站点 origin
 * @returns {Array<string>} 按优先级去重后的主脚本 URL 列表
 */
export function extractBundleUrlsFromHtml(html, origin = DEFAULT_GAME_SERVER_URL) {
  if (typeof html !== 'string' || !html) return [];
  const candidates = [];
  const seen = new Set();
  const pushUrl = (rawUrl) => {
    try {
      const resolved = new URL(rawUrl, origin).toString();
      if (!seen.has(resolved)) {
        seen.add(resolved);
        candidates.push(resolved);
      }
    } catch {
      // 忽略非法 URL
    }
  };

  const scriptTagRe = /<script\b[^>]*>/gi;
  const assetIndexPathRe = /(?:^|\/)assets\/index-[^/?#]+\.js(?:$|\?)/i;
  let match;
  while ((match = scriptTagRe.exec(html)) !== null) {
    const srcMatch = match[0].match(/\ssrc\s*=\s*["']([^"']+)["']/i);
    if (!srcMatch) continue;
    const src = srcMatch[1].trim();
    if (!assetIndexPathRe.test(src)) continue;
    pushUrl(src);
    // 若主脚本托管在独立 CDN，自动追加游戏源站同路径作为回退
    try {
      const parsed = new URL(src, origin);
      if (parsed.origin !== new URL(origin).origin) {
        pushUrl(`${parsed.pathname}${parsed.search}`);
      }
    } catch {
      // 忽略解析失败
    }
  }

  // 兜底提取内联 onerror 回退路径（如 fallback.src='/assets/index-xxx.js'）
  const fallbackRe = /["'](\/assets\/index-[^"'?#]+\.js(?:\?[^"']*)?)["']/gi;
  while ((match = fallbackRe.exec(html)) !== null) {
    pushUrl(match[1]);
  }

  return candidates;
}

/** 无需扫描物品定义的纯渲染/模型/引擎/UI基础组件分包前缀及 ServiceWorker 脚本 */
const SKIP_SUB_CHUNK_PREFIX_RE =
  /^(?:(?:art|model-viewer|OrbitControls|browserAll|webworkerAll|pet-viewer|leaves|coin-text|game-button|game-meter|game-window|lock-keyhole)-|Icon_|static-cache-sw\.js$)/i;

/**
 * 判断分包文件名在物品提取中的优先级（0 最高，1 次之，2 普通）。
 *
 * @param {string} file 分包文件名
 * @returns {number} 排序权重
 */
function scoreSubChunkFile(file) {
  if (/^(?:utility-sources|items|catalog|data)-/i.test(file)) return 0;
  if (/-(?:sources|panel|window|detail)-/i.test(file)) return 1;
  return 2;
}

/**
 * 从前端 JS bundle 源码中提取 Vite 拆分出的业务子脚本 URL（适配 tlbb-v2 多分包架构）。
 *
 * @param {string} bundleText 脚本源码
 * @param {string} bundleUrl 当前脚本实际拉取成功的完整 URL
 * @param {number} [maxChunks=60] 最大子分包抓取数
 * @returns {Array<string>} 按数据相关性排序后的子分包 URL 列表
 */
export function extractSubChunkUrlsFromBundle(bundleText, bundleUrl, maxChunks = 60) {
  if (typeof bundleText !== 'string' || !bundleText || !bundleUrl) return [];
  let parsedBase;
  let mainFilename = '';
  try {
    parsedBase = new URL(bundleUrl);
    mainFilename = path.posix.basename(parsedBase.pathname);
  } catch {
    return [];
  }

  const chunkEntries = new Map();
  const chunkRe = /["']((?:\.\/|\/)?(?:assets\/)?([A-Za-z0-9_]+-[A-Za-z0-9_-]{6,}\.js))["']/g;
  let match;
  while ((match = chunkRe.exec(bundleText)) !== null) {
    const rawRef = match[1];
    const file = match[2];
    if (!file || file === mainFilename || /^index-/i.test(file)) continue;
    if (SKIP_SUB_CHUNK_PREFIX_RE.test(file)) continue;
    if (chunkEntries.has(file)) continue;
    try {
      const normalizedRef =
        rawRef.startsWith('./') || rawRef.startsWith('/')
          ? rawRef
          : rawRef.startsWith('assets/')
            ? `/${rawRef}`
            : `./${rawRef}`;
      const resolvedUrl = new URL(normalizedRef, parsedBase).toString();
      if (new URL(resolvedUrl).origin === parsedBase.origin) {
        chunkEntries.set(file, resolvedUrl);
      }
    } catch {
      // 忽略异常引用
    }
  }

  return [...chunkEntries.entries()]
    .sort(([a], [b]) => scoreSubChunkFile(a) - scoreSubChunkFile(b) || a.localeCompare(b))
    .slice(0, Math.max(0, maxChunks))
    .map(([, resolvedUrl]) => resolvedUrl);
}

/**
 * 从游戏前端 JS bundle 源码中提取内嵌的物品 JSON 定义。
 *
 * @param {string} bundleText 游戏前端脚本源码
 * @returns {Array<object>} 解析出的原始物品模板数组
 */
export function extractItemsFromFrontendBundle(bundleText) {
  if (typeof bundleText !== 'string' || !bundleText) return [];
  const extracted = [];
  // 匹配游戏前端内嵌的标准 JSON 物品对象（如全量宝石表）
  const jsonItemRe = /\{"id":(\d+),"name":"([^"]+)"[^{}]*?\}/g;
  let match;
  while ((match = jsonItemRe.exec(bundleText)) !== null) {
    try {
      const obj = JSON.parse(match[0]);
      if (obj && obj.id && obj.name && obj.type !== 1 && obj.slotType == null) {
        extracted.push({
          id: obj.id,
          name: obj.name,
          type: obj.type,
          reqLevel: obj.reqLevel || 1,
          gemLevel: obj.gemLevel || 0,
          gemType: obj.gemType || '',
          desc: obj.descTpl || '',
          source: 'frontend',
        });
      }
    } catch {
      // 忽略残缺或非标准片段
    }
  }

  // 收集脚本内唯一绑定的正整数常量（用于解析如 Eu=20310004 与 {id:Eu,name:"秦皇珠",...}）
  const uniqueNumericConsts = new Map();
  const constRe =
    /(?:^|[,;\s{(])([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(\d+(?:e\d+)?)(?=[,;\s})]|$)/g;
  while ((match = constRe.exec(bundleText)) !== null) {
    const val = Number(match[2]);
    if (!Number.isSafeInteger(val) || val < 1000) continue;
    const prev = uniqueNumericConsts.get(match[1]);
    if (prev === undefined) {
      uniqueNumericConsts.set(match[1], val);
    } else if (prev !== val) {
      uniqueNumericConsts.set(match[1], null);
    }
  }

  // 匹配未加键引号的内联道具常量对象：{id:30503155,name:"宝石琢刻符",...} 或 {id:Eu,name:"秦皇珠",...}
  const inlineItemRe =
    /\{\s*id\s*:\s*(\d+|[A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*name\s*:\s*"([^"]+)"[^{}]{0,180}\}/g;
  while ((match = inlineItemRe.exec(bundleText)) !== null) {
    const rawId = match[1];
    const id = /^\d+$/.test(rawId)
      ? toPositiveInt(rawId)
      : toPositiveInt(uniqueNumericConsts.get(rawId));
    const name = match[2].trim();
    const snippet = match[0];
    if (!id || EXCLUDED_ITEM_IDS.has(id) || !name) continue;
    // 排除地图定义（含 monsters / bgImage / region）、外观槽位（含 slot）与装备属性预览卡片（含 stats）
    if (/\b(?:monsters|bgImage|region|stats|slot)\s*:/.test(snippet)) continue;
    extracted.push({
      id,
      name,
      source: 'frontend',
    });
  }

  return extracted;
}

/**
 * 从游戏前端 JS bundle 中提取内嵌的装备模板或特殊装备预览卡片（如重楼戒/重楼玉），供全服图鉴兜底展示。
 *
 * @param {string} bundleText 游戏前端脚本源码
 * @returns {Array<object>} 解析出的装备模板数组
 */
export function extractEquipmentsFromFrontendBundle(bundleText) {
  if (typeof bundleText !== 'string' || !bundleText) return [];
  const extracted = [];
  const iconToSlot = {
    ring: 7,
    jade: 8,
    weapon: 1,
    armor: 2,
    helmet: 3,
    wrist: 4,
    boots: 5,
    necklace: 6,
    amulet: 8,
    belt: 9,
    shoulder: 10,
    gloves: 11,
    hidden: 12,
    fashion: 13,
  };

  // 1. 匹配标准 JSON 装备模板（含 type===1 或 slotType）
  const jsonEquipRe = /\{"id":(\d+),"name":"([^"]+)"[^{}]*?\}/g;
  let match;
  while ((match = jsonEquipRe.exec(bundleText)) !== null) {
    try {
      const obj = JSON.parse(match[0]);
      if (obj && obj.id && obj.name && (Number(obj.type) === 1 || obj.slotType != null)) {
        extracted.push({
          ...obj,
          source: 'frontend',
        });
      }
    } catch {
      // 忽略非标准片段
    }
  }

  // 2. 匹配内联特殊装备卡片（如重楼兑换卡片：{id:98011,name:"重楼戒",icon:"ring",stats:"...",skill:"..."}）
  const cardRe =
    /\{\s*id\s*:\s*(\d+)\s*,\s*name\s*:\s*"([^"]+)"[^{}]{0,260}\bstats\s*:\s*"([^"]+)"[^{}]{0,260}\}/g;
  while ((match = cardRe.exec(bundleText)) !== null) {
    const id = toPositiveInt(match[1]);
    const name = match[2].trim();
    const statsText = sanitizeDesc(match[3], 180);
    const snippet = match[0];
    if (!id || !name) continue;
    const iconMatch = snippet.match(/\bicon\s*:\s*"([^"]+)"/);
    const skillMatch = snippet.match(/\bskill\s*:\s*"([^"]+)"/);
    const slotType = iconMatch ? iconToSlot[iconMatch[1].trim().toLowerCase()] || 0 : 0;
    extracted.push({
      id,
      name,
      slotType,
      reqLevel: id === 98011 || id === 98012 ? 56 : 1,
      qualityBase: id === 98011 || id === 98012 ? 5 : 1,
      bindOnDrop: true,
      bindOnEquip: true,
      statsText,
      skill: skillMatch ? sanitizeDesc(skillMatch[1], 200) : '',
      desc: statsText,
      source: 'frontend',
    });
  }

  return extracted;
}

/**
 * 全矩阵共享的游戏物品清单与全服道具图鉴管理服务。
 * 负责融合内置基准物品、游戏前端静态资源提取、在线协议主动扫描与全服装备/套装模板采集，
 * 并将结果原子持久化至 data/item-catalog.json。
 */
export class ItemCatalog extends EventEmitter {
  /**
   * 创建游戏物品清单实例。
   *
   * @param {object} [options] 初始化选项
   * @param {string | null} [options.filePath=null] 持久化 JSON 文件路径（为 null 时仅内存模式）
   * @param {typeof fetch} [options.fetchImpl=globalThis.fetch] 可注入的 HTTP fetch 实现（方便测试）
   * @param {number} [options.protocolQueryTimeoutMs=15000] 在线协议只读扫描单条超时毫秒
   */
  constructor({
    filePath = null,
    fetchImpl = globalThis.fetch,
    protocolQueryTimeoutMs = DEFAULT_PROTOCOL_QUERY_TIMEOUT_MS,
  } = {}) {
    super();
    this.filePath = filePath ? path.resolve(filePath) : null;
    this.fetchImpl = fetchImpl;
    this.protocolQueryTimeoutMs = Math.max(
      100,
      Number(protocolQueryTimeoutMs) || DEFAULT_PROTOCOL_QUERY_TIMEOUT_MS,
    );

    /** @type {Map<string, object>} 可交易背包道具主存储表（key 为 `id:${id}` 或 `name:${name}`） */
    this._entries = new Map();
    /** @type {Map<number, string>} 物品 ID -> 主表 key 索引 */
    this._idIndex = new Map();
    /** @type {Map<string, Set<string>>} 物品名称 -> 主表 key 集合索引 */
    this._nameIndex = new Map();
    /** @type {Map<number, object>} 全服装备模板表（按装备模板 ID 索引，含掉落绑定/不可交易装备） */
    this._equipments = new Map();
    /** @type {Map<number, object>} 全服套装定义表（按套装 ID 索引） */
    this._equipSets = new Map();

    this.lastSyncedAt = null;
    this.lastSyncSummary = null;
    this._dirty = false;
    this._saveTimer = null;
    this._syncPromise = null;
    this._sortedCache = null;
    this._sortedEquipsCache = null;
    this._sortedSetsCache = null;

    this._loadBuiltinSeeds();
    this._loadFromDisk();
  }

  /**
   * 加载内置基准物品种子数据（全量宝石 + 常用材料/符咒/技能书/残页）。
   */
  _loadBuiltinSeeds() {
    for (const [id, name, gemLevel, gemType, desc] of BUILTIN_GEM_TUPLES) {
      this._upsertOne({
        id,
        name,
        category: 'gem',
        type: 3,
        reqLevel: 1,
        gemLevel,
        gemType,
        desc,
        source: 'builtin',
      });
    }
    for (const item of BUILTIN_STANDARD_ITEMS) {
      this._upsertOne({
        ...item,
        source: 'builtin',
      });
    }
    this._dirty = false;
    this._sortedCache = null;
  }

  /**
   * 从磁盘持久化文件加载历史采集到的物品清单与全服装备/套装图鉴。
   */
  _loadFromDisk() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (raw?.lastSyncedAt) this.lastSyncedAt = raw.lastSyncedAt;
      if (Array.isArray(raw?.items)) {
        for (const item of raw.items) {
          this._upsertOne(item && typeof item === 'object' ? { ...item, category: undefined } : item);
        }
      }
      if (Array.isArray(raw?.equipments)) {
        for (const eq of raw.equipments) {
          this._upsertEquipment(eq);
        }
      }
      if (Array.isArray(raw?.equipSets)) {
        for (const eqSet of raw.equipSets) {
          this._upsertEquipSet(eqSet);
        }
      }
      this._dirty = false;
      this._sortedCache = null;
      this._sortedEquipsCache = null;
      this._sortedSetsCache = null;
    } catch (err) {
      console.warn('[ItemCatalog] 读取本地物品清单缓存失败，将使用内置基准表:', err.message);
    }
  }

  /**
   * 注册名称反向索引。
   *
   * @param {string} name 物品名
   * @param {string} key 条目主键
   */
  _indexName(name, key) {
    if (!name) return;
    let set = this._nameIndex.get(name);
    if (!set) {
      set = new Set();
      this._nameIndex.set(name, set);
    }
    set.add(key);
  }

  /**
   * 移除名称反向索引。
   *
   * @param {string} name 物品名
   * @param {string} key 条目主键
   */
  _unindexName(name, key) {
    const set = this._nameIndex.get(name);
    if (!set) return;
    set.delete(key);
    if (set.size === 0) this._nameIndex.delete(name);
  }

  /**
   * 插入或合并单条物品记录。
   *
   * @param {object} raw 待合并的物品字段
   * @param {Set<string> | null} [equipNames=null] 可选的装备名黑名单（用于过滤无类型掉落物）
   * @returns {boolean} 是否产生了新增或实质字段更新
   */
  _upsertOne(raw, equipNames = null) {
    if (!raw || typeof raw !== 'object') return false;
    // 明确排除装备模板
    if (Number(raw.type) === 1 || raw.slotType != null || raw.equipTmpl != null) {
      return false;
    }

    const id = toPositiveInt(raw.id ?? raw.itemId);
    if (id !== null && EXCLUDED_ITEM_IDS.has(id)) return false;

    const name = String(raw.name || '').trim();
    if (!name || /^物品\s*#\d+$/.test(name)) return false;
    if (id === null && equipNames && equipNames.has(name)) return false;

    const category = inferItemCategory({ ...raw, id, name });
    const type = [2, 3, 4].includes(Number(raw.type))
      ? Number(raw.type)
      : category === 'consumable' || category === 'pet'
        ? 2
        : 3;
    const reqLevel = Math.max(1, Math.floor(Number(raw.reqLevel) || 1));
    const gemLevel = Math.max(0, Math.floor(Number(raw.gemLevel) || 0));
    const gemType = String(raw.gemType || '').trim();
    const desc = sanitizeDesc(raw.desc ?? raw.descTpl ?? '');
    const source = String(raw.source || 'game');

    if (id !== null) {
      const key = `id:${id}`;
      let existing = this._entries.get(key);

      // 若此前存在同名的无 ID 种子条目（如 `name:珍兽技能书·猛击`），自动升级合并为带真实 ID 的条目
      const placeholderKey = `name:${name}`;
      const placeholder = this._entries.get(placeholderKey);
      if (placeholder) {
        this._entries.delete(placeholderKey);
        this._unindexName(placeholder.name, placeholderKey);
        if (!existing) {
          existing = placeholder;
        }
      }

      if (!existing) {
        const created = {
          key,
          id,
          name,
          category,
          type,
          reqLevel,
          gemLevel,
          gemType,
          desc,
          source,
        };
        this._entries.set(key, created);
        this._idIndex.set(id, key);
        this._indexName(name, key);
        this._dirty = true;
        this._sortedCache = null;
        return true;
      }

      let changed = existing.key !== key || existing.id !== id;
      if (existing.name !== name && name) {
        this._unindexName(existing.name, existing.key);
        existing.name = name;
        changed = true;
      }
      existing.key = key;
      existing.id = id;
      if (category !== 'other' && existing.category !== category) {
        existing.category = category;
        changed = true;
      }
      if ([2, 3, 4].includes(Number(raw.type)) && existing.type !== Number(raw.type)) {
        existing.type = Number(raw.type);
        changed = true;
      }
      if (reqLevel > 1 && existing.reqLevel !== reqLevel) {
        existing.reqLevel = reqLevel;
        changed = true;
      }
      if (gemLevel > 0 && existing.gemLevel !== gemLevel) {
        existing.gemLevel = gemLevel;
        changed = true;
      }
      if (gemType && existing.gemType !== gemType) {
        existing.gemType = gemType;
        changed = true;
      }
      if (desc && (!existing.desc || (existing.source === 'builtin' && source !== 'builtin' && existing.desc !== desc))) {
        existing.desc = desc;
        changed = true;
      }
      if (existing.source === 'builtin' && source !== 'builtin') {
        existing.source = source;
        changed = true;
      }

      this._entries.set(key, existing);
      this._idIndex.set(id, key);
      this._indexName(existing.name, key);
      if (changed) {
        this._dirty = true;
        this._sortedCache = null;
      }
      return changed;
    }

    // 无 ID 条目：若同名已有带真实 ID 的条目，则直接跳过，避免重复
    const knownKeys = this._nameIndex.get(name);
    if (knownKeys && knownKeys.size > 0) {
      return false;
    }

    const key = `name:${name}`;
    const created = {
      key,
      id: null,
      name,
      category,
      type,
      reqLevel,
      gemLevel,
      gemType,
      desc,
      source,
    };
    this._entries.set(key, created);
    this._indexName(name, key);
    this._dirty = true;
    this._sortedCache = null;
    return true;
  }

  /**
   * 插入或合并单条全服装备模板记录（用于全服道具图鉴展示，含不可交易/掉落绑定装备）。
   *
   * @param {object} raw 原始装备模板对象
   * @returns {boolean} 是否产生了新增或实质更新
   */
  _upsertEquipment(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const id = toPositiveInt(raw.id ?? raw.tmplId ?? raw.equipTmpl?.id);
    const tmpl = raw.equipTmpl && typeof raw.equipTmpl === 'object' ? { ...raw.equipTmpl, ...raw } : raw;
    const name = String(tmpl.name || '').trim();
    if (!id || !name || /^装备\s*#\d+$/.test(name)) return false;

    const slotType = Math.max(0, Math.floor(Number(tmpl.slotType) || 0));
    const reqLevel = Math.max(1, Math.floor(Number(tmpl.reqLevel) || 1));
    const qualityBase = Math.max(1, Math.floor(Number(tmpl.qualityBase) || 1));
    const baseStats = parseStatsObject(tmpl.baseStats);
    const bindOnDrop = Boolean(tmpl.bindOnDrop);
    const bindOnEquip = Boolean(tmpl.bindOnEquip);
    const suitType = Math.max(0, Math.floor(Number(tmpl.suitType) || 0));
    const desc = sanitizeDesc(tmpl.desc ?? tmpl.descTpl ?? '', 240);
    const statsText = sanitizeDesc(tmpl.statsText ?? '', 180);
    const skill = sanitizeDesc(tmpl.skill ?? '', 200);
    const source = String(tmpl.source || 'game');

    const existing = this._equipments.get(id);
    if (!existing) {
      this._equipments.set(id, {
        id,
        name,
        slotType,
        reqLevel,
        qualityBase,
        baseStats,
        statsText,
        bindOnDrop,
        bindOnEquip,
        suitType,
        desc,
        skill,
        source,
      });
      this._dirty = true;
      this._sortedEquipsCache = null;
      return true;
    }

    let changed = false;
    if (name && existing.name !== name) {
      existing.name = name;
      changed = true;
    }
    if (slotType > 0 && existing.slotType !== slotType) {
      existing.slotType = slotType;
      changed = true;
    }
    if (reqLevel > 1 && existing.reqLevel !== reqLevel) {
      existing.reqLevel = reqLevel;
      changed = true;
    }
    if (qualityBase > existing.qualityBase || (source === 'game' && existing.source !== 'game' && existing.qualityBase !== qualityBase)) {
      existing.qualityBase = qualityBase;
      changed = true;
    }
    if (Object.keys(baseStats).length > 0 && !statsEqual(existing.baseStats, baseStats)) {
      existing.baseStats = baseStats;
      changed = true;
    }
    if (statsText && !existing.statsText) {
      existing.statsText = statsText;
      changed = true;
    }
    if (source === 'game' || existing.source !== 'game') {
      if (existing.bindOnDrop !== bindOnDrop) {
        existing.bindOnDrop = bindOnDrop;
        changed = true;
      }
      if (existing.bindOnEquip !== bindOnEquip) {
        existing.bindOnEquip = bindOnEquip;
        changed = true;
      }
    }
    if (suitType > 0 && existing.suitType !== suitType) {
      existing.suitType = suitType;
      changed = true;
    }
    if (desc && (!existing.desc || (existing.source !== 'game' && source === 'game' && existing.desc !== desc))) {
      existing.desc = desc;
      changed = true;
    }
    if (skill && existing.skill !== skill) {
      existing.skill = skill;
      changed = true;
    }
    if (existing.source !== 'game' && source === 'game') {
      existing.source = source;
      changed = true;
    }

    if (changed) {
      this._dirty = true;
      this._sortedEquipsCache = null;
    }
    return changed;
  }

  /**
   * 插入或合并单条全服套装定义（如秦武套装 6610 及其分档属性与套装技能）。
   *
   * @param {object} raw 原始套装定义
   * @returns {boolean} 是否产生了新增或实质更新
   */
  _upsertEquipSet(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const id = toPositiveInt(raw.id);
    const name = String(raw.name || '').trim();
    if (!id || !name) return false;

    const equipTmplIds = Array.isArray(raw.equipTmplIds)
      ? [...new Set(raw.equipTmplIds.map((v) => toPositiveInt(v)).filter(Boolean))]
      : [];
    const memberGroups = Array.isArray(raw.memberGroups)
      ? raw.memberGroups
          .map((group) =>
            Array.isArray(group) ? group.map((v) => toPositiveInt(v)).filter(Boolean) : [],
          )
          .filter((group) => group.length > 0)
      : [];
    const bonusTiers = Array.isArray(raw.bonusTiers)
      ? raw.bonusTiers
          .map((tier) => {
            const pieces = toPositiveInt(tier?.pieces);
            if (!pieces) return null;
            const entry = {
              pieces,
              effects: parseStatsObject(tier?.effects),
            };
            if (tier?.skill && typeof tier.skill === 'object') {
              entry.skill = {
                id: toPositiveInt(tier.skill.id) || id,
                name: String(tier.skill.name || name).trim(),
                finalDamagePercent: Number(tier.skill.finalDamagePercent) || 0,
              };
            }
            return entry;
          })
          .filter(Boolean)
      : [];
    const effects = parseStatsObject(raw.effects);

    const normalized = {
      id,
      name,
      equipTmplIds,
      memberGroups,
      bonusTiers,
      effects,
    };

    const existing = this._equipSets.get(id);
    if (!existing || JSON.stringify(existing) !== JSON.stringify(normalized)) {
      this._equipSets.set(id, normalized);
      this._dirty = true;
      this._sortedSetsCache = null;
      return true;
    }
    return false;
  }

  /**
   * 批量写入全服装备模板并触发防抖持久化。
   *
   * @param {Array<object>} equipments 装备模板数组
   * @param {object} [options] 选项
   * @param {boolean} [options.flush=false] 是否立即同步落盘
   * @returns {number} 本次新增或实质更新的条目数
   */
  ingestEquipments(equipments, { flush = false } = {}) {
    if (!Array.isArray(equipments) || equipments.length === 0) return 0;
    let updatedCount = 0;
    for (const eq of equipments) {
      if (this._upsertEquipment(eq)) {
        updatedCount += 1;
      }
    }
    if (updatedCount > 0) {
      if (flush) this.flushSync();
      else this._scheduleSave();
      this.emit('updated', {
        updatedCount,
        total: this._entries.size,
        equipmentCount: this._equipments.size,
      });
    }
    return updatedCount;
  }

  /**
   * 批量写入全服套装定义并触发防抖持久化。
   *
   * @param {Array<object>} equipSets 套装定义数组
   * @param {object} [options] 选项
   * @param {boolean} [options.flush=false] 是否立即同步落盘
   * @returns {number} 本次新增或实质更新的条目数
   */
  ingestEquipSets(equipSets, { flush = false } = {}) {
    if (!Array.isArray(equipSets) || equipSets.length === 0) return 0;
    let updatedCount = 0;
    for (const eqSet of equipSets) {
      if (this._upsertEquipSet(eqSet)) {
        updatedCount += 1;
      }
    }
    if (updatedCount > 0) {
      if (flush) this.flushSync();
      else this._scheduleSave();
    }
    return updatedCount;
  }

  /**
   * 批量写入物品列表并触发防抖持久化。
   *
   * @param {Array<object>} items 原始物品记录数组
   * @param {object} [options] 选项
   * @param {Set<string> | null} [options.equipNames=null] 装备名称过滤集
   * @param {boolean} [options.flush=false] 是否立即同步落盘
   * @returns {number} 本次新增或实质更新的条目数
   */
  ingestItems(items, { equipNames = null, flush = false } = {}) {
    if (!Array.isArray(items) || items.length === 0) return 0;
    let updatedCount = 0;
    for (const item of items) {
      if (this._upsertOne(item, equipNames)) {
        updatedCount += 1;
      }
    }
    if (updatedCount > 0) {
      if (flush) this.flushSync();
      else this._scheduleSave();
      this.emit('updated', { updatedCount, total: this._entries.size });
    }
    return updatedCount;
  }

  /**
   * 从角色状态仓库（CharacterStore / ShopStore）中静默提取可交易物品、全服装备模板与套装定义。
   *
   * @param {import('./character-store.mjs').CharacterStore} characterStore 角色仓库
   * @returns {number} 新增或更新条目数
   */
  ingestFromCharacterStore(characterStore) {
    if (!characterStore) return 0;
    const candidates = [];
    const equipCandidates = [];

    if (characterStore.gemInfos instanceof Map) {
      for (const gem of characterStore.gemInfos.values()) {
        if (gem?.id && gem?.name) {
          candidates.push({ ...gem, source: 'game' });
        }
      }
    }

    const shopItems = characterStore.shopStore?.items;
    if (Array.isArray(shopItems)) {
      for (const offer of shopItems) {
        if (!offer) continue;
        if (Number(offer.type) === 1 || offer.equipTmpl) {
          const eqTmpl = offer.equipTmpl || offer;
          const eqId = toPositiveInt(offer.equipTmplId ?? offer.itemId ?? eqTmpl?.id ?? offer.id);
          if (eqId && eqTmpl?.name) {
            equipCandidates.push({ ...eqTmpl, id: eqId, source: 'game' });
          }
          continue;
        }
        const itemId = toPositiveInt(offer.itemId ?? offer.itemTmpl?.id ?? offer.id);
        const tmpl = offer.itemTmpl || offer;
        if (itemId && tmpl?.name) {
          candidates.push({
            id: itemId,
            name: tmpl.name,
            type: offer.type ?? tmpl.type ?? 2,
            reqLevel: tmpl.reqLevel ?? offer.reqLevel ?? 1,
            desc: tmpl.descTpl ?? offer.descTpl ?? '',
            source: 'game',
          });
        }
      }
    }

    for (const list of [characterStore.bagItems, characterStore.warehouseItems]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        const tmpl = entry?.itemTmpl;
        const itemId = toPositiveInt(entry?.itemId ?? tmpl?.id);
        if (itemId && tmpl?.name) {
          candidates.push({
            ...tmpl,
            id: itemId,
            source: 'game',
          });
        }
      }
    }

    if (characterStore.allEquipTemplates instanceof Map) {
      for (const eqTmpl of characterStore.allEquipTemplates.values()) {
        if (eqTmpl?.id && eqTmpl?.name) {
          equipCandidates.push({ ...eqTmpl, source: 'game' });
        }
      }
    }

    for (const list of [characterStore.equipments, characterStore.warehouseEquipments]) {
      if (!Array.isArray(list)) continue;
      for (const eq of list) {
        const tmpl = eq?.equipTmpl;
        const eqId = toPositiveInt(eq?.tmplId ?? tmpl?.id);
        if (eqId && tmpl?.name) {
          equipCandidates.push({ ...tmpl, id: eqId, source: 'game' });
        }
      }
    }

    const updatedItems = this.ingestItems(candidates);
    const updatedEquips = this.ingestEquipments(equipCandidates);
    const updatedSets = Array.isArray(characterStore.equipSets)
      ? this.ingestEquipSets(characterStore.equipSets)
      : 0;
    return updatedItems + updatedEquips + updatedSets;
  }

  /**
   * 从服务端推送的协议数据包中实时采集物品模板（支持药品、珍兽技能书、商会列表与抽奖奖池）。
   *
   * @param {object} packet 服务端协议包
   * @param {import('./character-store.mjs').CharacterStore} [characterStore] 关联的角色仓库（用于排除掉落装备名）
   * @returns {number} 新增或更新条目数
   */
  ingestFromPacket(packet, characterStore = null) {
    if (!packet || typeof packet.type !== 'string') return 0;
    const { type, success, data } = packet;
    if (success === false || !data) return 0;

    const candidates = [];
    const equipCandidates = [];

    if (
      type === 'ENTER_GAME_RESPONSE' ||
      type === 'ROLE_SYNC_RESPONSE' ||
      type === 'INVENTORY_UPDATED' ||
      type === 'GET_DISPLAY_DATA_RESPONSE'
    ) {
      if (characterStore) {
        return this.ingestFromCharacterStore(characterStore);
      }
    }

    if (type === 'QINWU_RESPONSE' && data?.panel) {
      if (Array.isArray(data.panel.catalog)) {
        for (const entry of data.panel.catalog) {
          const tmpl = entry?.equipTmpl;
          const eqId = toPositiveInt(entry?.tmplId ?? tmpl?.id);
          if (eqId && tmpl?.name) {
            equipCandidates.push({
              ...tmpl,
              id: eqId,
              bindOnDrop: tmpl.bindOnDrop ?? true,
              bindOnEquip: tmpl.bindOnEquip ?? true,
              source: 'game',
            });
          }
        }
      }
      if (data.panel.equipSet) {
        this.ingestEquipSets([data.panel.equipSet]);
      }
    }

    if (type === 'GET_POTION_LIST_RESPONSE' && Array.isArray(data)) {
      for (const tmpl of data) {
        if (tmpl?.id && tmpl?.name) {
          candidates.push({ ...tmpl, category: 'consumable', type: tmpl.type || 2, source: 'game' });
        }
      }
    }

    if (type === 'PET_RESPONSE' && Array.isArray(data?.state?.books)) {
      for (const book of data.state.books) {
        const itemId = toPositiveInt(book?.itemId ?? book?.id);
        const skillName = String(book?.skill || '').trim();
        const name = String(book?.name || (skillName ? `珍兽技能书·${skillName}` : '')).trim();
        if (itemId && name) {
          candidates.push({
            id: itemId,
            name,
            category: 'pet',
            type: 2,
            reqLevel: 1,
            desc: skillName ? `珍兽领悟技能「${skillName}」` : '',
            source: 'game',
          });
        }
      }
    }

    if ((type === 'ONLINE_LOTTERY_STATE' || type === 'ONLINE_LOTTERY_RESPONSE') && data?.pool) {
      const poolItems = data.pool.items || data.pool.rewards || [];
      if (Array.isArray(poolItems)) {
        for (const item of poolItems) {
          const tmpl = item?.itemTmpl || item?.equipTmpl || item;
          const itemId = toPositiveInt(item?.itemId ?? item?.tmplId ?? tmpl?.id);
          if (tmpl?.name && (Number(tmpl?.type) === 1 || tmpl?.slotType != null || item?.equipTmpl)) {
            if (itemId) {
              equipCandidates.push({ ...tmpl, id: itemId, source: 'game' });
            }
          } else if (tmpl?.name) {
            candidates.push({
              ...tmpl,
              id: itemId,
              source: 'game',
            });
          }
        }
      }
    }

    if (type === 'MARKET_RESPONSE') {
      const assets = [];
      if (Array.isArray(data.assets)) assets.push(...data.assets);
      if (Array.isArray(data.items)) {
        for (const row of data.items) {
          if (Array.isArray(row?.assets)) assets.push(...row.assets);
        }
      }
      if (Array.isArray(data.listings)) {
        for (const row of data.listings) {
          if (Array.isArray(row?.assets)) assets.push(...row.assets);
        }
      }
      if (Array.isArray(data.claims)) {
        for (const claim of data.claims) {
          if (Array.isArray(claim?.assets)) assets.push(...claim.assets);
        }
      }
      if (Array.isArray(data.records)) {
        for (const rec of data.records) {
          if (Array.isArray(rec?.details?.give)) assets.push(...rec.details.give);
        }
      }
      for (const asset of assets) {
        if (asset?.kind === 'EQUIP') {
          const eqTmpl = asset.equip?.equipTmpl || asset.display?.equipTmpl;
          const eqId = toPositiveInt(asset.equip?.tmplId ?? eqTmpl?.id);
          if (eqId && eqTmpl?.name) {
            equipCandidates.push({ ...eqTmpl, id: eqId, source: 'market' });
          }
          continue;
        }
        if (asset?.kind !== 'BAG') continue;
        const tmpl = asset.display?.itemTmpl;
        const itemId = toPositiveInt(asset.bag?.itemId ?? tmpl?.id);
        const name = String(tmpl?.name || asset.display?.itemName || '').trim();
        if (name) {
          candidates.push({
            ...(tmpl || {}),
            id: itemId,
            name,
            source: 'market',
          });
        }
      }
    }

    if (type === 'GET_MONSTER_TMPL_RESPONSE' && Array.isArray(data)) {
      const equipNames = new Set();
      if (characterStore?.allEquipTemplates instanceof Map) {
        for (const eq of characterStore.allEquipTemplates.values()) {
          if (eq?.name) equipNames.add(String(eq.name).trim());
        }
      }
      for (const entry of data) {
        const drops = entry?.template?.drops;
        if (!Array.isArray(drops)) continue;
        for (const drop of drops) {
          const itemId = toPositiveInt(drop?.itemId ?? drop?.id);
          const name = String(drop?.name || '').trim();
          if (!name || equipNames.has(name)) continue;
          candidates.push({
            id: itemId,
            name,
            desc: entry.template?.name ? `怪物「${entry.template.name}」可能掉落` : '',
            source: 'game',
          });
        }
      }
      return this.ingestItems(candidates, { equipNames });
    }

    const updatedItems = this.ingestItems(candidates);
    const updatedEquips = this.ingestEquipments(equipCandidates);
    return updatedItems + updatedEquips;
  }

  /**
   * 从游戏前端站点拉取最新主脚本 bundle 并解析内嵌物品模板。
   *
   * @param {string} [serverUrl=DEFAULT_GAME_SERVER_URL] 游戏站点根地址
   * @returns {Promise<{ fetched: boolean, extractedCount: number, updatedCount: number, error?: string }>} 拉取结果
   */
  async syncFromGameFrontend(serverUrl = DEFAULT_GAME_SERVER_URL) {
    if (typeof this.fetchImpl !== 'function') {
      return { fetched: false, extractedCount: 0, updatedCount: 0, error: '当前环境不支持 fetch' };
    }
    let origin;
    try {
      origin = new URL(serverUrl || DEFAULT_GAME_SERVER_URL).origin;
    } catch {
      origin = DEFAULT_GAME_SERVER_URL;
    }

    try {
      const htmlRes = await this.fetchImpl(`${origin}/`, {
        headers: { 'User-Agent': CHROME_USER_AGENT },
        signal: AbortSignal.timeout(FRONTEND_FETCH_TIMEOUT_MS),
      });
      if (!htmlRes.ok) {
        return {
          fetched: false,
          extractedCount: 0,
          updatedCount: 0,
          error: `访问游戏前端首页返回 HTTP ${htmlRes.status}`,
        };
      }
      const html = await htmlRes.text();
      const bundleUrls = extractBundleUrlsFromHtml(html, origin);
      if (bundleUrls.length === 0) {
        return {
          fetched: false,
          extractedCount: 0,
          updatedCount: 0,
          error: '未在游戏首页定位到主资源 bundle',
        };
      }

      let bundleText = '';
      let activeBundleUrl = '';
      let lastError = '';
      for (const bundleUrl of bundleUrls) {
        try {
          const jsRes = await this.fetchImpl(bundleUrl, {
            headers: { 'User-Agent': CHROME_USER_AGENT },
            signal: AbortSignal.timeout(FRONTEND_FETCH_TIMEOUT_MS),
          });
          if (jsRes.ok) {
            bundleText = await jsRes.text();
            activeBundleUrl = bundleUrl;
            break;
          }
          lastError = `拉取游戏前端脚本返回 HTTP ${jsRes.status}`;
        } catch (err) {
          lastError = err?.message || '拉取游戏前端脚本失败';
        }
      }

      if (!bundleText) {
        return {
          fetched: false,
          extractedCount: 0,
          updatedCount: 0,
          error: lastError || '拉取游戏前端脚本失败',
        };
      }

      const items = [...extractItemsFromFrontendBundle(bundleText)];
      const equips = [...extractEquipmentsFromFrontendBundle(bundleText)];

      const MAX_TOTAL_SUB_CHUNKS = 60;
      const FETCH_BATCH_SIZE = 8;
      const seenChunkUrls = new Set([activeBundleUrl]);
      const fetchChunkBatch = async (urls) => {
        const fetchedEntries = [];
        for (let i = 0; i < urls.length; i += FETCH_BATCH_SIZE) {
          const slice = urls.slice(i, i + FETCH_BATCH_SIZE);
          const batchRes = await Promise.all(
            slice.map(async (chunkUrl) => {
              try {
                const res = await this.fetchImpl(chunkUrl, {
                  headers: { 'User-Agent': CHROME_USER_AGENT },
                  signal: AbortSignal.timeout(FRONTEND_FETCH_TIMEOUT_MS),
                });
                return { chunkUrl, text: res.ok ? await res.text() : '' };
              } catch {
                return { chunkUrl, text: '' };
              }
            }),
          );
          fetchedEntries.push(...batchRes);
        }
        return fetchedEntries;
      };

      const level1Urls = extractSubChunkUrlsFromBundle(
        bundleText,
        activeBundleUrl,
        MAX_TOTAL_SUB_CHUNKS,
      ).filter((u) => !seenChunkUrls.has(u));
      for (const u of level1Urls) seenChunkUrls.add(u);

      if (level1Urls.length > 0) {
        const level1Results = await fetchChunkBatch(level1Urls);
        const level2Candidates = [];
        for (const { chunkUrl, text } of level1Results) {
          if (!text) continue;
          items.push(...extractItemsFromFrontendBundle(text));
          equips.push(...extractEquipmentsFromFrontendBundle(text));
          const file = path.posix.basename(new URL(chunkUrl).pathname);
          if (scoreSubChunkFile(file) <= 1) {
            for (const nestedUrl of extractSubChunkUrlsFromBundle(text, chunkUrl, MAX_TOTAL_SUB_CHUNKS)) {
              if (!seenChunkUrls.has(nestedUrl)) {
                seenChunkUrls.add(nestedUrl);
                level2Candidates.push(nestedUrl);
              }
            }
          }
        }
        const remainingBudget = Math.max(0, MAX_TOTAL_SUB_CHUNKS - level1Urls.length);
        const level2Urls = level2Candidates.slice(0, remainingBudget);
        if (level2Urls.length > 0) {
          const level2Results = await fetchChunkBatch(level2Urls);
          for (const { text } of level2Results) {
            if (!text) continue;
            items.push(...extractItemsFromFrontendBundle(text));
            equips.push(...extractEquipmentsFromFrontendBundle(text));
          }
        }
      }

      const updatedCount = this.ingestItems(items);
      const updatedEquipCount = this.ingestEquipments(equips);
      return {
        fetched: true,
        extractedCount: items.length,
        updatedCount,
        extractedEquipCount: equips.length,
        updatedEquipCount,
      };
    } catch (err) {
      return {
        fetched: false,
        extractedCount: 0,
        updatedCount: 0,
        error: err?.message || '拉取游戏前端静态资源失败',
      };
    }
  }

  /**
   * 通过单个在线账号发送安全只读查询（药品、珍兽书、商会分类在售列表）补充真实服务端模板。
   *
   * @param {import('./account-session.mjs').AccountSession} session 在线账号会话
   * @returns {Promise<{ queried: boolean, updatedCount: number }>} 协议扫描结果
   */
  async _queryOnlineSession(session) {
    if (!session || session.connectionState !== 'online' || !session.gameClient?.isConnected) {
      return { queried: false, updatedCount: 0 };
    }
    const beforeTotal = this._entries.size;
    const client = session.gameClient;
    const store = session.characterStore;

    /**
     * 发送带独立 requestId 的只读指令并等待匹配响应（与挂机主循环完全隔离）。
     */
    const requestById = (type, responseType, payload) =>
      new Promise((resolve) => {
        if (!client.isConnected) return resolve(null);
        const requestId = `catalog_${crypto.randomUUID()}`;
        let settled = false;
        const cleanup = () => {
          settled = true;
          clearTimeout(timer);
          client.off('packet', onPacket);
        };
        const onPacket = (pkt) => {
          if (settled || !pkt) return;
          const pktReqId = pkt.data?.requestId ?? pkt.requestId;
          if (pkt.type === 'ERROR') {
            if (pktReqId === requestId) {
              cleanup();
              resolve(null);
            }
            return;
          }
          if (pkt.type !== responseType) return;
          if (pktReqId === requestId) {
            cleanup();
            this.ingestFromPacket(pkt, store);
            resolve(pkt);
          }
        };
        const timer = setTimeout(() => {
          if (!settled) {
            cleanup();
            resolve(null);
          }
        }, this.protocolQueryTimeoutMs);
        timer.unref?.();
        client.on('packet', onPacket);
        if (!client.send(type, { ...payload, requestId })) {
          cleanup();
          resolve(null);
        }
      });

    // 1. 仅当药品缓存为空且挂机未在等待 GET_POTION_LIST 时请求一次药品表
    const cachedPotions = session.bridge?.cache?.potions;
    if (Array.isArray(cachedPotions) && cachedPotions.length > 0) {
      this.ingestFromPacket({ type: 'GET_POTION_LIST_RESPONSE', success: true, data: cachedPotions }, store);
    } else if (session.bridge?.waiter?.type !== 'GET_POTION_LIST') {
      await new Promise((resolve) => {
        let settled = false;
        const cleanup = () => {
          settled = true;
          clearTimeout(timer);
          client.off('packet', onPacket);
        };
        const onPacket = (pkt) => {
          if (!settled && pkt?.type === 'GET_POTION_LIST_RESPONSE') {
            cleanup();
            this.ingestFromPacket(pkt, store);
            resolve(pkt);
          }
        };
        const timer = setTimeout(() => {
          if (!settled) {
            cleanup();
            resolve(null);
          }
        }, this.protocolQueryTimeoutMs);
        timer.unref?.();
        client.on('packet', onPacket);
        if (!client.send('GET_POTION_LIST', {})) {
          cleanup();
          resolve(null);
        }
      });
    }

    // 2. 拉取珍兽技能书字典（PET_COMMAND list）
    await requestById('PET_COMMAND', 'PET_RESPONSE', { action: 'list', petId: '' });

    // 3. 扫描商会各分类首页最新挂单，提取玩家在售商品的完整官方 itemTmpl
    const marketQueries = [
      { category: 'material', subcategory: '' },
      { category: 'consumable', subcategory: '' },
      { category: 'pet', subcategory: 'egg' },
      { category: 'pet', subcategory: 'book' },
      { category: 'pet', subcategory: 'supply' },
      { category: 'other', subcategory: '' },
    ];
    for (const q of marketQueries) {
      if (!client.isConnected) break;
      await requestById('MARKET_COMMAND', 'MARKET_RESPONSE', {
        action: 'list',
        mode: 'SALE',
        category: q.category,
        subcategory: q.subcategory,
        keyword: '',
        currency: 0,
        sort: 'newest',
        suitable: false,
        page: 1,
      });
    }

    return {
      queried: true,
      updatedCount: Math.max(0, this._entries.size - beforeTotal),
    };
  }

  /**
   * 执行一次全渠道物品清单拉取同步（前端静态表 + 所有账号内存仓库 + 在线协议扫描），并立即落盘。
   * 并发调用会自动复用同一个进行中的 Promise。
   *
   * @param {object} [options] 同步上下文
   * @param {Array<import('./account-session.mjs').AccountSession>} [options.sessions=[]] 当前全部账号会话
   * @param {string} [options.accountId] 优先指定用于协议查询的在线账号 ID
   * @param {string} [options.serverUrl] 游戏服务端 URL
   * @param {boolean} [options.skipFrontend=false] 是否跳过拉取游戏前端静态 bundle
   * @returns {Promise<object>} 同步结果摘要与最新完整物品清单快照
   */
  async sync({
    sessions = [],
    accountId = '',
    serverUrl = '',
    skipFrontend = false,
  } = {}) {
    if (this._syncPromise) {
      return this._syncPromise;
    }

    this._syncPromise = (async () => {
      const beforeCount = this._entries.size;
      const beforeEquipCount = this._equipments.size;
      const sessionList = Array.isArray(sessions) ? sessions : [];

      // 1. 先聚合所有会话内存中已有的商店、宝石、背包、仓库与药品缓存
      for (const s of sessionList) {
        if (s?.characterStore) {
          this.ingestFromCharacterStore(s.characterStore);
        }
        const potions = s?.bridge?.cache?.potions;
        if (Array.isArray(potions) && potions.length > 0) {
          this.ingestFromPacket(
            { type: 'GET_POTION_LIST_RESPONSE', success: true, data: potions },
            s.characterStore,
          );
        }
      }

      // 2. 挑选目标在线会话与游戏服地址（优先避开正在执行归集/合宝石/回收或存在挂机在途请求的大号连接，减轻主号队头阻塞）
      const isOnlineSession = (s) =>
        Boolean(s && s.connectionState === 'online' && s.gameClient?.isConnected);
      const isBatchBusySession = (s) =>
        Boolean(s?.yuanbaoTransferBusy || s?.itemTransferBusy || s?.gemSynthBusy || s?.recycleBusy);
      const onlineCandidates = sessionList.filter(
        (s) => isOnlineSession(s) && !isBatchBusySession(s),
      );
      const explicitOnline =
        accountId &&
        onlineCandidates.find((s) => s.config?.id === accountId);
      const preferredOnline =
        explicitOnline ||
        onlineCandidates.find(
          (s) => s.config?.roleTag === 'alt' && !hasPendingAutopilotActivity(s),
        ) ||
        onlineCandidates.find((s) => !hasPendingAutopilotActivity(s)) ||
        onlineCandidates.find((s) => s.config?.roleTag === 'alt') ||
        onlineCandidates[0] ||
        null;

      const resolvedServerUrl =
        serverUrl ||
        preferredOnline?.config?.serverUrl ||
        sessionList[0]?.config?.serverUrl ||
        DEFAULT_GAME_SERVER_URL;

      // 3. 从游戏前端静态 bundle 提取全量内嵌模板
      let frontendResult = { fetched: false, extractedCount: 0, updatedCount: 0 };
      if (!skipFrontend) {
        frontendResult = await this.syncFromGameFrontend(resolvedServerUrl);
      }

      // 4. 若存在在线账号，执行无损只读协议扫描
      let onlineResult = { queried: false, updatedCount: 0 };
      if (preferredOnline) {
        onlineResult = await this._queryOnlineSession(preferredOnline);
      }

      this.lastSyncedAt = Date.now();
      this._dirty = true;
      this.flushSync();

      const addedCount = Math.max(0, this._entries.size - beforeCount);
      const equipmentAddedCount = Math.max(0, this._equipments.size - beforeEquipCount);
      this.lastSyncSummary = {
        syncedAt: this.lastSyncedAt,
        addedCount,
        totalCount: this._entries.size,
        equipmentAddedCount,
        equipmentCount: this._equipments.size,
        equipSetCount: this._equipSets.size,
        compendiumCount: this._entries.size + this._equipments.size,
        onlineQueried: onlineResult.queried,
        onlineAccountLabel: preferredOnline?.config?.label || preferredOnline?.characterStore?.role?.nickname || '',
        frontendFetched: frontendResult.fetched,
        frontendError: frontendResult.error || '',
      };

      return {
        ok: true,
        summary: this.lastSyncSummary,
        ...this.getSnapshot(),
      };
    })();

    try {
      return await this._syncPromise;
    } finally {
      this._syncPromise = null;
    }
  }

  /**
   * 获取按分类与等级/ID 稳定排序后的完整物品列表副本。
   *
   * @returns {Array<object>} 排序后的物品数组
   */
  getItems() {
    if (this._sortedCache) {
      return this._sortedCache;
    }
    const categoryOrder = {
      material: 1,
      consumable: 2,
      pet: 3,
      fragment: 4,
      gem: 5,
      other: 6,
    };
    const sorted = Array.from(this._entries.values()).sort((a, b) => {
      const catDiff = (categoryOrder[a.category] || 99) - (categoryOrder[b.category] || 99);
      if (catDiff !== 0) return catDiff;
      if (a.category === 'gem' && b.category === 'gem') {
        if (a.gemLevel !== b.gemLevel) return a.gemLevel - b.gemLevel;
        if (a.id != null && b.id != null && a.id !== b.id) return a.id - b.id;
      }
      if (a.id != null && b.id == null) return -1;
      if (a.id == null && b.id != null) return 1;
      if (a.id != null && b.id != null && a.id !== b.id) return a.id - b.id;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    this._sortedCache = sorted;
    return sorted;
  }

  /**
   * 获取按品质、等级与套装稳定排序后的全服装备模板列表（用于全服道具图鉴）。
   *
   * @returns {Array<object>} 排序后的装备模板数组
   */
  getEquipments() {
    if (this._sortedEquipsCache) {
      return this._sortedEquipsCache;
    }
    const sorted = Array.from(this._equipments.values()).sort((a, b) => {
      if (a.qualityBase !== b.qualityBase) return b.qualityBase - a.qualityBase;
      if (a.reqLevel !== b.reqLevel) return b.reqLevel - a.reqLevel;
      const aHasSet = a.suitType > 0 ? 1 : 0;
      const bHasSet = b.suitType > 0 ? 1 : 0;
      if (aHasSet !== bHasSet) return bHasSet - aHasSet;
      if (a.slotType !== b.slotType) return a.slotType - b.slotType;
      return a.id - b.id;
    });
    this._sortedEquipsCache = sorted;
    return sorted;
  }

  /**
   * 获取稳定排序后的全服套装定义列表。
   *
   * @returns {Array<object>} 排序后的套装定义数组
   */
  getEquipSets() {
    if (this._sortedSetsCache) {
      return this._sortedSetsCache;
    }
    const sorted = Array.from(this._equipSets.values()).sort((a, b) => b.id - a.id);
    this._sortedSetsCache = sorted;
    return sorted;
  }

  /**
   * 构造供 REST API 返回的完整目录与全服图鉴快照。
   *
   * @returns {{ items: Array<object>, equipments: Array<object>, equipSets: Array<object>, categories: Array<object>, totalCount: number, equipmentCount: number, equipSetCount: number, compendiumCount: number, lastSyncedAt: number | null }} 目录与图鉴快照
   */
  getSnapshot() {
    const items = this.getItems();
    const equipments = this.getEquipments();
    const equipSets = this.getEquipSets();
    const counts = {};
    for (const cat of ITEM_CATALOG_CATEGORIES) counts[cat.key] = 0;
    for (const item of items) {
      counts[item.category] = (counts[item.category] || 0) + 1;
    }
    return {
      items,
      equipments,
      equipSets,
      categories: ITEM_CATALOG_CATEGORIES.map((c) => ({
        ...c,
        count: counts[c.key] || 0,
      })),
      totalCount: items.length,
      equipmentCount: equipments.length,
      equipSetCount: equipSets.length,
      compendiumCount: items.length + equipments.length,
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  /**
   * 安排一次防抖异步落盘。
   */
  _scheduleSave() {
    if (!this.filePath || this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushSync();
    }, SAVE_DEBOUNCE_MS);
    this._saveTimer.unref?.();
  }

  /**
   * 立即将当前物品清单与全服装备/套装图鉴原子写入磁盘。
   */
  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this.filePath || !this._dirty) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      // 仅持久化动态学习到或已补充服务端属性的条目，内置纯净未变条目启动时由种子自动恢复，减小磁盘文件体积
      const persistedItems = Array.from(this._entries.values()).filter(
        (entry) => entry.source !== 'builtin',
      );
      const payload = JSON.stringify({
        version: 2,
        lastSyncedAt: this.lastSyncedAt,
        items: persistedItems,
        equipments: Array.from(this._equipments.values()),
        equipSets: Array.from(this._equipSets.values()),
      });
      const tmpPath = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
      this._dirty = false;
    } catch (err) {
      console.error('[ItemCatalog] 保存物品清单失败:', err.message);
    }
  }
}
