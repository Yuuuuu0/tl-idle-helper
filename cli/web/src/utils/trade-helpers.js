/**
 * 商会自动上架与游戏物品清单纯逻辑辅助模块。
 * 提供物品目录索引构建、非绑库存聚合、规则项双向解析以及多行自定义上架清单语法解析。
 */

export const TRADE_MAX_RULES_LIMIT = 200;

/** 原生支持的五大转移大类（需配合指定角色 ID 或玩家名称使用） */
export const TRADE_CATEGORY_OPTIONS = [
  { key: 'gem', name: '宝石', label: '宝石（大类）' },
  { key: 'cotton', name: '棉布', label: '棉布（大类）' },
  { key: 'mithril', name: '秘银', label: '秘银（大类）' },
  { key: 'fragment', name: '残页', label: '残页（大类）' },
  { key: 'book', name: '技能书', label: '技能书（大类）' },
];

const CATEGORY_BY_KEY = new Map(TRADE_CATEGORY_OPTIONS.map((c) => [c.key, c]));
const CATEGORY_BY_LABEL = new Map(TRADE_CATEGORY_OPTIONS.map((c) => [c.label, c.key]));

/**
 * 判断输入值是否为正安全整数（或对应的纯数字字符串）。
 * @param {unknown} val 待检测值
 * @returns {number|null}
 */
export function parsePositiveSafeInt(val) {
  if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) {
    return val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim().replace(/^0+(?=\d)/, '');
    if (/^[1-9]\d*$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * 构建游戏物品清单的高速查找索引。
 * @param {Array<object>} [items=[]] 物品目录数组
 * @returns {{
 *   items: Array<object>,
 *   byId: Map<number, object>,
 *   byName: Map<string, object>,
 *   uniqueIdByName: Map<string, number>
 * }}
 */
export function buildCatalogLookup(items = []) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map();
  const byName = new Map();
  const nameIdCounts = new Map();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim();
    const id = parsePositiveSafeInt(entry.id);
    if (id !== null) {
      byId.set(id, entry);
    }
    if (name && !byName.has(name)) {
      byName.set(name, entry);
    }
    if (name && id !== null) {
      if (!nameIdCounts.has(name)) {
        nameIdCounts.set(name, new Set());
      }
      nameIdCounts.get(name).add(id);
    }
  }

  const uniqueIdByName = new Map();
  for (const [name, idSet] of nameIdCounts.entries()) {
    if (idSet.size === 1) {
      uniqueIdByName.set(name, [...idSet][0]);
    }
  }

  return { items: list, byId, byName, uniqueIdByName };
}

/**
 * 统计当前账号背包与（可选）仓库中的未绑定可上架物品实时数量。
 * @param {object|null} bridgeState controllerProxy.bridge.state() 返回值
 * @param {boolean} [includeWarehouse=true] 是否计入仓库未绑定物品
 * @returns {{
 *   byId: Map<number, { id: number, name: string, bagCount: number, warehouseCount: number, totalCount: number }>,
 *   byName: Map<string, { name: string, bagCount: number, warehouseCount: number, totalCount: number }>
 * }}
 */
export function computeAccountTradableStock(bridgeState, includeWarehouse = true) {
  const byId = new Map();
  const byName = new Map();
  if (!bridgeState || typeof bridgeState !== 'object') {
    return { byId, byName };
  }

  const collect = (rows, field) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || row.isBound) continue;
      const count = Math.floor(Number(row.count) || 0);
      if (count <= 0) continue;
      const id = parsePositiveSafeInt(row.itemId ?? row.itemTmpl?.id);
      const name = String(row.itemTmpl?.name || row.name || '').trim();

      if (id !== null) {
        const rec = byId.get(id) || {
          id,
          name: name || `物品 #${id}`,
          bagCount: 0,
          warehouseCount: 0,
          totalCount: 0,
        };
        if (name && rec.name.startsWith('物品 #')) rec.name = name;
        rec[field] += count;
        rec.totalCount += count;
        byId.set(id, rec);
      }
      if (name) {
        const rec = byName.get(name) || {
          name,
          bagCount: 0,
          warehouseCount: 0,
          totalCount: 0,
        };
        rec[field] += count;
        rec.totalCount += count;
        byName.set(name, rec);
      }
    }
  };

  collect(bridgeState.bagItems, 'bagCount');
  if (includeWarehouse) {
    collect(bridgeState.warehouseItems, 'warehouseCount');
  }
  return { byId, byName };
}

/**
 * 解析上架规则 rule.item 的可读展示标题（用于规则卡片、列表与表格展示）。
 * @param {number|string} itemValue 规则 item 值
 * @param {object|null} bridgeState 角色状态快照
 * @param {ReturnType<typeof buildCatalogLookup>} [lookup] 物品目录索引
 * @returns {string}
 */
export function resolveSellItemDisplayName(itemValue, bridgeState = null, lookup = null) {
  if (!itemValue) return '请选择物品';
  if (typeof itemValue === 'string') {
    const cat = CATEGORY_BY_KEY.get(itemValue);
    if (cat) return cat.label;
    return itemValue.trim() || '请选择物品';
  }
  const id = parsePositiveSafeInt(itemValue);
  if (id === null) return '请选择物品';

  if (lookup?.byId?.has(id)) {
    return lookup.byId.get(id).name;
  }
  if (bridgeState) {
    const stacks = [
      ...(Array.isArray(bridgeState.bagItems) ? bridgeState.bagItems : []),
      ...(Array.isArray(bridgeState.warehouseItems) ? bridgeState.warehouseItems : []),
    ];
    const hit = stacks.find(
      (b) => parsePositiveSafeInt(b?.itemId ?? b?.itemTmpl?.id) === id && b?.itemTmpl?.name,
    );
    if (hit) return hit.itemTmpl.name;
  }
  return `物品 #${id}`;
}

/**
 * 解析上架规则输入框中显示的文本值。
 * @param {number|string} itemValue 规则 item 值
 * @param {object|null} bridgeState 角色状态快照
 * @param {ReturnType<typeof buildCatalogLookup>} [lookup] 物品目录索引
 * @returns {string}
 */
export function resolveSellItemInputText(itemValue, bridgeState = null, lookup = null) {
  if (!itemValue) return '';
  if (typeof itemValue === 'string') {
    const cat = CATEGORY_BY_KEY.get(itemValue);
    if (cat) return cat.label;
    return itemValue;
  }
  const id = parsePositiveSafeInt(itemValue);
  if (id === null) return '';
  const resolved = resolveSellItemDisplayName(id, bridgeState, lookup);
  return resolved.startsWith('物品 #') ? String(id) : resolved;
}

/**
 * 将用户在输入框或自定义列表中填写的物品标识解析为规范化的 rule.item 值：
 * 1. 大类标签或键名 -> 大类 key（如 'gem'）
 * 2. 正整数字符串 -> 数字 ID（如 5007）
 * 3. 命中物品清单唯一 ID 的精确名称 -> 数字 ID（保持与原版配置 100% 互通）
 * 4. 其他非空物品名 -> 原样精确名称字符串（由增强后的 TLPolicy 按名称匹配上架）
 *
 * @param {string|number} rawInput 原始输入
 * @param {ReturnType<typeof buildCatalogLookup>} [lookup] 物品目录索引
 * @returns {string|number}
 */
export function parseSellItemInput(rawInput, lookup = null) {
  if (typeof rawInput === 'number') {
    return Number.isSafeInteger(rawInput) && rawInput > 0 ? rawInput : 0;
  }
  const text = String(rawInput ?? '').trim();
  if (!text) return 0;
  if (CATEGORY_BY_KEY.has(text)) return text;
  if (CATEGORY_BY_LABEL.has(text)) return CATEGORY_BY_LABEL.get(text);

  const asId = parsePositiveSafeInt(text);
  if (asId !== null) return asId;

  if (lookup?.uniqueIdByName?.has(text)) {
    return lookup.uniqueIdByName.get(text);
  }
  return text;
}

/**
 * 判断两条上架规则是否指向同一个物品目标（兼容数字 ID 与对应精确物品名称等价比较）。
 * @param {number|string} itemA 规则 A 的 item
 * @param {number|string} itemB 规则 B 的 item
 * @param {ReturnType<typeof buildCatalogLookup>} [lookup] 物品目录索引
 * @returns {boolean}
 */
export function isSameSellTarget(itemA, itemB, lookup = null) {
  if (!itemA || !itemB) return false;
  const normA = parseSellItemInput(itemA, lookup);
  const normB = parseSellItemInput(itemB, lookup);
  if (normA === normB) return true;
  const nameA = resolveSellItemDisplayName(normA, null, lookup);
  const nameB = resolveSellItemDisplayName(normB, null, lookup);
  return Boolean(nameA && nameB && !nameA.startsWith('物品 #') && nameA === nameB);
}

/**
 * 解析带可选货币后缀的价格词元（如 "50000"、"5金"、"25元宝"、"800铜"）。
 * @param {string} token 价格字符串词元
 * @param {1|2} defaultCurrency 默认币种（1=铜，2=元宝）
 * @returns {{ value: number, currency: 1|2 } | null}
 */
function parsePriceToken(token, defaultCurrency = 1) {
  const raw = String(token || '').trim();
  if (!raw) return null;
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*(元宝|yb|YB|金|银|铜)?$/);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2] || '';
  if (unit === '元宝' || unit.toLowerCase() === 'yb') {
    return { value: num, currency: 2 };
  }
  if (unit === '金') {
    return { value: num * 10000, currency: 1 };
  }
  if (unit === '银') {
    return { value: num * 100, currency: 1 };
  }
  if (unit === '铜') {
    return { value: num, currency: 1 };
  }
  return { value: num, currency: defaultCurrency === 2 ? 2 : 1 };
}

/**
 * 解析多行自定义上架列表文本，生成标准化上架规则草稿数组。
 * 支持格式（空白、逗号、分号或竖线分隔）：
 * - `物品名称或ID`（使用默认价格、币种与数量参数）
 * - `物品名称或ID  价格[铜|金|元宝]  [每单数量]  [保留数量]`
 * - `物品名称或ID  价格  [铜|元宝]  [每单数量]  [保留数量]`
 *
 * @param {string} rawText 多行自定义文本
 * @param {object} [defaults] 默认上架参数
 * @param {'unit'|'lot'} [defaults.priceMode='unit'] 默认计价方式
 * @param {number} [defaults.unitPrice=10000] 默认物品单价
 * @param {number} [defaults.price=10000] 默认每单总价
 * @param {1|2} [defaults.currency=1] 默认币种（1=铜，2=元宝）
 * @param {number} [defaults.count=1] 默认每单数量
 * @param {boolean} [defaults.maxMode=true] 默认是否开启最大个数模式
 * @param {number} [defaults.minCount=1] 默认每单最少个数
 * @param {number} [defaults.keep=0] 默认保留个数
 * @param {string} [defaults.targetName=''] 默认指定买家名称
 * @param {string} [defaults.targetId=''] 默认指定买家角色 ID
 * @param {ReturnType<typeof buildCatalogLookup>} [lookup] 物品目录索引
 * @returns {{ rules: Array<object>, errors: Array<{ line: number, text: string, reason: string }> }}
 */
export function parseCustomSellTextLines(rawText, defaults = {}, lookup = null) {
  const priceMode = defaults.priceMode === 'lot' ? 'lot' : 'unit';
  const defaultCurrency = Number(defaults.currency) === 2 ? 2 : 1;
  const defaultUnitPrice = Math.max(0.01, Number(defaults.unitPrice) || 1);
  const defaultLotPrice = Math.max(1, Math.floor(Number(defaults.price) || 1));
  const defaultCount = Math.max(1, Math.min(9999999, Math.floor(Number(defaults.count) || 1)));
  const defaultMaxMode = Boolean(defaults.maxMode);
  const defaultMinCount = Math.max(1, Math.min(defaultCount, Math.floor(Number(defaults.minCount) || 1)));
  const defaultKeep = Math.max(0, Math.floor(Number(defaults.keep) || 0));
  const targetName = String(defaults.targetName || '').trim();
  const targetId = targetName ? '' : String(defaults.targetId || '').trim();

  const rules = [];
  const errors = [];
  const lines = String(rawText || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i].trim();
    if (!lineText || lineText.startsWith('#') || lineText.startsWith('//')) {
      continue;
    }

    const tokens = lineText
      .split(/[\s,，;；|]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) continue;

    const itemToken = tokens[0];
    const parsedItem = parseSellItemInput(itemToken, lookup);
    if (!parsedItem) {
      errors.push({ line: i + 1, text: lineText, reason: '无法识别物品名称或模板 ID' });
      continue;
    }

    let cursor = 1;
    let currency = defaultCurrency;
    let priceVal = priceMode === 'unit' ? defaultUnitPrice : defaultLotPrice;

    if (cursor < tokens.length) {
      const priceParsed = parsePriceToken(tokens[cursor], defaultCurrency);
      if (!priceParsed) {
        errors.push({ line: i + 1, text: lineText, reason: `价格格式无效：「${tokens[cursor]}」` });
        continue;
      }
      priceVal = priceParsed.value;
      currency = priceParsed.currency;
      cursor += 1;

      // 兼容第 3 列单独写币种："棉布碎片 50000 铜 10" 或 "红晶石(3级) 25 元宝"
      if (cursor < tokens.length) {
        const nextTok = tokens[cursor];
        if (nextTok === '元宝' || nextTok.toLowerCase() === 'yb') {
          currency = 2;
          cursor += 1;
        } else if (nextTok === '铜' || nextTok === '金币' || nextTok === '铜币') {
          currency = 1;
          cursor += 1;
        } else if (nextTok === '金') {
          currency = 1;
          priceVal *= 10000;
          cursor += 1;
        }
      }
    }

    let count = defaultCount;
    if (cursor < tokens.length) {
      const parsedCount = parsePositiveSafeInt(tokens[cursor]);
      if (parsedCount === null) {
        errors.push({ line: i + 1, text: lineText, reason: `每单数量需为正整数：「${tokens[cursor]}」` });
        continue;
      }
      count = Math.min(9999999, parsedCount);
      cursor += 1;
    }

    let keep = defaultKeep;
    if (cursor < tokens.length) {
      const rawKeep = Number(tokens[cursor]);
      if (!Number.isInteger(rawKeep) || rawKeep < 0) {
        errors.push({ line: i + 1, text: lineText, reason: `保留数量需为非负整数：「${tokens[cursor]}」` });
        continue;
      }
      keep = rawKeep;
    }

    rules.push({
      on: true,
      item: parsedItem,
      currency,
      priceMode,
      unitPrice: priceMode === 'unit' ? Math.max(0.01, Number(priceVal.toFixed(2))) : defaultUnitPrice,
      price: priceMode === 'lot' ? Math.min(2000000000, Math.max(1, Math.round(priceVal))) : defaultLotPrice,
      count,
      maxMode: defaultMaxMode,
      minCount: Math.min(count, defaultMinCount),
      keep,
      targetName,
      targetId,
    });
  }

  return { rules, errors };
}

/**
 * 将当前上架规则数组导出为多行可读自定义列表文本，方便用户批量编辑或复制备份。
 * @param {Array<object>} [rules=[]] 上架规则列表
 * @param {object|null} [bridgeState=null] 角色状态快照
 * @param {ReturnType<typeof buildCatalogLookup>} [lookup=null] 物品目录索引
 * @returns {string}
 */
export function formatCustomSellTextLines(rules = [], bridgeState = null, lookup = null) {
  if (!Array.isArray(rules) || rules.length === 0) return '';
  return rules
    .filter((r) => r && r.item)
    .map((r) => {
      const name = resolveSellItemInputText(r.item, bridgeState, lookup) || String(r.item);
      const val = r.priceMode === 'unit' ? r.unitPrice : r.price;
      const curLabel = Number(r.currency) === 2 ? '元宝' : '铜';
      const base = `${name} ${val} ${curLabel} ${r.count}`;
      return Number(r.keep) > 0 ? `${base} ${r.keep}` : base;
    })
    .join('\n');
}
