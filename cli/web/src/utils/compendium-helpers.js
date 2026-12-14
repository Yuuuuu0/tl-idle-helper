/**
 * 全服道具图鉴纯逻辑辅助模块。
 * 负责融合可交易背包道具、全服装备模板（含不可交易/掉落绑定装备）与套装定义，
 * 提供属性中文翻译、交易状态分类、套装关联查询以及高速多维检索筛选。
 */

/** 装备部位编号 -> 中文名称映射（与游戏前端 slotType 定义严格一致） */
export const EQUIP_SLOT_LABELS = {
  1: '武器',
  2: '衣服',
  3: '帽子',
  4: '护腕',
  5: '鞋子',
  6: '项链',
  7: '戒指',
  8: '护符',
  9: '腰带',
  10: '护肩',
  11: '手套',
  12: '暗器',
  13: '时装',
};

/** 装备部位下拉筛选选项 */
export const EQUIP_SLOT_OPTIONS = [
  { value: 0, label: '全部部位' },
  ...Object.entries(EQUIP_SLOT_LABELS).map(([val, label]) => ({
    value: Number(val),
    label,
  })),
];

/** 全服图鉴顶部分类胶囊 */
export const COMPENDIUM_CATEGORY_TABS = [
  { key: 'all', label: '全部图鉴' },
  { key: 'equip_set', label: '套装装备' },
  { key: 'equip', label: '全部装备' },
  { key: 'material', label: '打造材料' },
  { key: 'gem', label: '宝石' },
  { key: 'consumable', label: '消耗道具' },
  { key: 'pet', label: '珍兽用品' },
  { key: 'fragment', label: '秘籍残页' },
  { key: 'other', label: '其他道具' },
];

/** 全服图鉴交易/绑定状态筛选选项 */
export const COMPENDIUM_TRADE_FILTERS = [
  { value: 'all', label: '全部交易状态' },
  { value: 'bound_drop', label: '不可交易 · 掉落绑定' },
  { value: 'bound_equip', label: '装备后绑定（未穿可交易）' },
  { value: 'tradable_bag', label: '可商会自动上架（背包道具）' },
  { value: 'equip_free', label: '未绑装备（可手动商会）' },
];

const BAG_CATEGORY_LABELS = {
  material: '打造材料',
  gem: '宝石',
  consumable: '消耗道具',
  pet: '珍兽用品',
  fragment: '秘籍残页',
  other: '其他道具',
};

const SOURCE_LABELS = {
  game: '游戏服务端模板',
  frontend: '游戏前端静态资源',
  market: '商会挂单采集',
  builtin: '内置基准字典',
};

/** 属性键名 -> 中文展示标签（同时兼容驼峰与下划线命名） */
const STAT_KEY_LABELS = {
  hp: '气血',
  mp: '内力',
  extAtk: '外攻',
  intAtk: '内攻',
  extDef: '外防',
  intDef: '内防',
  precision: '命中',
  avoidance: '闪避',
  critRate: '会心',
  critDef: '会防',
  allAtk: '全属性攻',
  allDef: '全属性抗',
  iceAtk: '冰攻',
  fireAtk: '火攻',
  poisonAtk: '毒攻',
  holyAtk: '玄攻',
  iceDef: '冰抗',
  fireDef: '火抗',
  poisonDef: '毒抗',
  holyDef: '玄抗',
  iceIgnoreDef: '减冰抗',
  fireIgnoreDef: '减火抗',
  poisonIgnoreDef: '减毒抗',
  holyIgnoreDef: '减玄抗',
  str: '力量',
  spr: '灵气',
  con: '体力',
  int: '定力',
  dex: '身法',
};

/**
 * 将蛇形属性名规范化为驼峰键名（如 `ext_atk` -> `extAtk`）。
 *
 * @param {string} rawKey 原始属性键
 * @returns {string} 规范化键名
 */
function normalizeStatKey(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key) return '';
  return key.includes('_')
    ? key.toLowerCase().replace(/_([a-z])/g, (_, ch) => ch.toUpperCase())
    : key;
}

/**
 * 将装备或套装属性映射对象转换为可读的中文属性条目数组。
 *
 * @param {Record<string, number> | string | null | undefined} rawStats 属性对象或 JSON 字符串
 * @returns {Array<{ key: string, label: string, value: number, text: string }>} 属性展示条目
 */
export function formatStatEntries(rawStats) {
  let obj = rawStats;
  if (typeof rawStats === 'string') {
    try {
      obj = JSON.parse(rawStats);
    } catch {
      return [];
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const entries = [];
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const val = Number(rawVal);
    if (!Number.isFinite(val) || val === 0) continue;
    const normKey = normalizeStatKey(rawKey);
    const label = STAT_KEY_LABELS[normKey] || rawKey;
    const displayVal = Number.isInteger(val) ? val : Number(val.toFixed(1));
    entries.push({
      key: normKey,
      label,
      value: displayVal,
      text: `${label} +${displayVal}`,
    });
  }
  return entries;
}

/**
 * 格式化套装展示名称（如 id=6610 或 name="秦武" -> "秦武套装"）。
 *
 * @param {object | null | undefined} eqSet 套装定义
 * @returns {string} 规范化套装名称
 */
export function formatEquipSetDisplayName(eqSet) {
  if (!eqSet) return '';
  if (Number(eqSet.id) === 6610) return '秦武套装';
  const raw = String(eqSet.name || '').trim();
  if (!raw) return '';
  return raw.endsWith('套装') ? raw : `${raw}套装`;
}

/**
 * 获取数据来源可读中文文案。
 *
 * @param {string} source 原始来源标识
 * @returns {string} 中文来源说明
 */
export function getCompendiumSourceLabel(source) {
  return SOURCE_LABELS[source] || '游戏同步';
}

/**
 * 融合可交易道具、全服装备模板与套装定义，构建全服道具图鉴视图模型与索引。
 *
 * @param {object} params 输入数据
 * @param {Array<object>} [params.items=[]] 可交易背包道具列表
 * @param {Array<object>} [params.equipments=[]] 全服装备模板列表（含不可交易/掉落绑定装备）
 * @param {Array<object>} [params.equipSets=[]] 全服套装定义列表
 * @param {{ byId?: Map<number, object>, byName?: Map<string, object> } | null} [params.stock=null] 当前账号非绑背包库存
 * @returns {{
 *   entries: Array<object>,
 *   byEntryKey: Map<string, object>,
 *   equipById: Map<number, object>,
 *   equipSetById: Map<number, object>,
 *   counts: Record<string, number>,
 * }} 图鉴模型
 */
export function buildCompendiumModel({
  items = [],
  equipments = [],
  equipSets = [],
  stock = null,
} = {}) {
  const equipSetById = new Map();
  const equipSetByTmplId = new Map();

  for (const rawSet of Array.isArray(equipSets) ? equipSets : []) {
    if (!rawSet?.id) continue;
    const setId = Number(rawSet.id);
    const displayName = formatEquipSetDisplayName(rawSet);
    const tiers = (Array.isArray(rawSet.bonusTiers) ? rawSet.bonusTiers : []).map((tier) => ({
      pieces: Number(tier.pieces) || 0,
      statEntries: formatStatEntries(tier.effects),
      skill: tier.skill
        ? {
            name: tier.skill.name || displayName,
            finalDamagePercent: Number(tier.skill.finalDamagePercent) || 0,
          }
        : null,
    }));
    const normalizedSet = {
      id: setId,
      name: rawSet.name || displayName,
      displayName,
      equipTmplIds: Array.isArray(rawSet.equipTmplIds) ? rawSet.equipTmplIds.map(Number) : [],
      memberGroups: Array.isArray(rawSet.memberGroups) ? rawSet.memberGroups : [],
      tiers,
      totalEffects: formatStatEntries(rawSet.effects),
    };
    equipSetById.set(setId, normalizedSet);
    for (const tmplId of normalizedSet.equipTmplIds) {
      if (Number.isFinite(tmplId) && tmplId > 0) {
        equipSetByTmplId.set(tmplId, normalizedSet);
      }
    }
  }

  const entries = [];
  const byEntryKey = new Map();
  const equipById = new Map();

  // 1. 全服装备模板（优先保留完整属性、绑定规则与套装归属，含不可交易装备）
  for (const eq of Array.isArray(equipments) ? equipments : []) {
    if (!eq?.id || !eq?.name) continue;
    const id = Number(eq.id);
    const slotType = Number(eq.slotType) || 0;
    const slotLabel = EQUIP_SLOT_LABELS[slotType] || '装备';
    const suitType = Number(eq.suitType) || 0;
    const linkedSet = equipSetByTmplId.get(id) || (suitType > 0 ? equipSetById.get(suitType) : null);
    const setId = linkedSet?.id || (suitType > 0 ? suitType : 0);
    const setName = linkedSet?.displayName || '';
    const isSetPiece = Boolean(linkedSet);
    const statEntries = formatStatEntries(eq.baseStats);
    const bindOnDrop = Boolean(eq.bindOnDrop);
    const bindOnEquip = Boolean(eq.bindOnEquip);

    let tradeStatus = 'equip_free';
    let tradeLabel = '未绑装备';
    if (bindOnDrop) {
      tradeStatus = 'bound_drop';
      tradeLabel = '不可交易 · 掉落绑定';
    } else if (bindOnEquip) {
      tradeStatus = 'bound_equip';
      tradeLabel = '装备后绑定';
    }

    const entryKey = `equip:${id}`;
    const statSummary = statEntries.map((s) => s.text).join(' · ') || eq.statsText || '';
    const record = {
      entryKey,
      kind: 'equip',
      id,
      name: String(eq.name).trim(),
      category: 'equip',
      categoryLabel: slotLabel,
      slotType,
      slotLabel,
      reqLevel: Math.max(1, Number(eq.reqLevel) || 1),
      qualityBase: Math.max(1, Number(eq.qualityBase) || 1),
      gemLevel: 0,
      tradeStatus,
      tradeLabel,
      autoTradeSupported: false,
      bindOnDrop,
      bindOnEquip,
      suitType,
      setId,
      setName,
      isSetPiece,
      statEntries,
      statSummary,
      statsText: eq.statsText || '',
      desc: eq.desc || '',
      skill: eq.skill || '',
      source: eq.source || 'game',
      stockCount: 0,
      itemValue: null,
      searchHaystack: [
        eq.name,
        String(id),
        setName,
        linkedSet?.name || '',
        slotLabel,
        statSummary,
        eq.desc || '',
        eq.skill || '',
        tradeLabel,
      ]
        .join(' ')
        .toLowerCase(),
    };
    entries.push(record);
    byEntryKey.set(entryKey, record);
    equipById.set(id, record);
  }

  // 2. 全服背包堆叠道具（宝石、材料、消耗品、珍兽用品、秘籍残页、其他道具）
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.name) continue;
    const id = item.id != null ? Number(item.id) : null;
    const category = BAG_CATEGORY_LABELS[item.category] ? item.category : 'other';
    const categoryLabel = BAG_CATEGORY_LABELS[category];
    const entryKey = `bag:${item.key || (id != null ? `id:${id}` : `name:${item.name}`)}`;
    const stockCount =
      (id != null && stock?.byId?.get(id)?.totalCount) ||
      stock?.byName?.get(item.name)?.totalCount ||
      0;

    const record = {
      entryKey,
      kind: 'bag',
      id,
      name: String(item.name).trim(),
      category,
      categoryLabel,
      slotType: 0,
      slotLabel: '',
      reqLevel: Math.max(1, Number(item.reqLevel) || 1),
      qualityBase: 1,
      gemLevel: Number(item.gemLevel) || 0,
      tradeStatus: 'tradable_bag',
      tradeLabel: '可上架商会',
      autoTradeSupported: true,
      bindOnDrop: false,
      bindOnEquip: false,
      suitType: 0,
      setId: 0,
      setName: '',
      isSetPiece: false,
      statEntries: [],
      statSummary: '',
      statsText: '',
      desc: item.desc || '',
      skill: '',
      source: item.source || 'builtin',
      stockCount,
      itemValue: id != null ? id : item.name,
      searchHaystack: [
        item.name,
        id != null ? String(id) : '',
        categoryLabel,
        item.gemType || '',
        item.desc || '',
        '可上架商会',
      ]
        .join(' ')
        .toLowerCase(),
    };
    entries.push(record);
    byEntryKey.set(entryKey, record);
  }

  // 统计各胶囊数量
  const counts = {
    all: entries.length,
    equip_set: 0,
    equip: 0,
    material: 0,
    gem: 0,
    consumable: 0,
    pet: 0,
    fragment: 0,
    other: 0,
  };
  for (const row of entries) {
    if (row.kind === 'equip') {
      counts.equip += 1;
      if (row.isSetPiece) counts.equip_set += 1;
    } else if (row.category in counts) {
      counts[row.category] += 1;
    }
  }

  return {
    entries,
    byEntryKey,
    equipById,
    equipSetById,
    counts,
  };
}

/**
 * 按分类、关键字、交易/绑定状态、装备部位与宝石等级筛选全服图鉴条目。
 *
 * @param {Array<object>} entries 图鉴条目数组
 * @param {object} [filters] 筛选条件
 * @param {string} [filters.category='all'] 顶部分类胶囊键
 * @param {string} [filters.keyword=''] 搜索关键字
 * @param {string} [filters.tradeFilter='all'] 交易/绑定状态过滤
 * @param {number} [filters.slotFilter=0] 装备部位过滤（0 表示全部）
 * @param {number} [filters.gemLevel=0] 宝石等级过滤（0 表示全部）
 * @returns {Array<object>} 匹配并按相关性排序后的图鉴条目
 */
export function filterCompendiumEntries(
  entries,
  {
    category = 'all',
    keyword = '',
    tradeFilter = 'all',
    slotFilter = 0,
    gemLevel = 0,
  } = {},
) {
  const kw = String(keyword || '').trim().toLowerCase();
  const slot = Number(slotFilter) || 0;
  const gemLv = Number(gemLevel) || 0;

  const matched = [];
  for (const row of Array.isArray(entries) ? entries : []) {
    if (category === 'equip_set') {
      if (row.kind !== 'equip' || !row.isSetPiece) continue;
    } else if (category === 'equip') {
      if (row.kind !== 'equip') continue;
    } else if (category !== 'all') {
      if (row.kind !== 'bag' || row.category !== category) continue;
    }

    if (tradeFilter !== 'all' && row.tradeStatus !== tradeFilter) {
      continue;
    }

    if ((category === 'equip' || category === 'equip_set') && slot > 0 && row.slotType !== slot) {
      continue;
    }

    if (category === 'gem' && gemLv > 0 && row.gemLevel !== gemLv) {
      continue;
    }

    if (kw && !row.searchHaystack.includes(kw)) {
      continue;
    }

    matched.push(row);
  }

  if (!kw) {
    return matched;
  }

  // 有搜索词时优先精确名命中 -> 前缀名命中 -> 套装名命中 -> 品质与等级高者在前
  const scoreRow = (row) => {
    const nameLower = row.name.toLowerCase();
    if (nameLower === kw || (row.id != null && String(row.id) === kw)) return 0;
    if (nameLower.startsWith(kw)) return 1;
    if (nameLower.includes(kw)) return 2;
    if (row.setName && row.setName.toLowerCase().includes(kw)) return 3;
    return 4;
  };

  return matched.sort((a, b) => {
    const diff = scoreRow(a) - scoreRow(b);
    if (diff !== 0) return diff;
    if (a.qualityBase !== b.qualityBase) return b.qualityBase - a.qualityBase;
    if (a.reqLevel !== b.reqLevel) return b.reqLevel - a.reqLevel;
    return 0;
  });
}
