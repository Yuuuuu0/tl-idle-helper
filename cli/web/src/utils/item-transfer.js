/**
 * 小号未绑定物品一键归集（1 铜币九州商会定向交易）前端纯函数计算与筛选工具。
 * 涵盖目标账号排序、默认来源与推荐/高价值选品、增量刷新状态保留、
 * 多等级材料与宝石元数据兜底解析、细分子类与多等级二维筛选统计、提交载荷构造及执行结果摘要归类。
 */
import { isAccountOnlineReady, pickDefaultMainAccountId } from './yuanbao-transfer.js';

export { isAccountOnlineReady, pickDefaultMainAccountId };

/** 物品归集全部分类选项定义（与后端 preview.categories 顺序与键值严格一致） */
export const ITEM_TRANSFER_CATEGORIES = [
  { key: 'all', label: '全部' },
  { key: 'material', label: '打造材料' },
  { key: 'gem', label: '宝石' },
  { key: 'fragment', label: '秘籍残页' },
  { key: 'pet', label: '珍兽用品' },
  { key: 'consumable', label: '消耗道具' },
  { key: 'equip', label: '未绑装备' },
  { key: 'other', label: '其他物品' },
];

const KNOWN_CATEGORY_KEYS = new Set(
  ITEM_TRANSFER_CATEGORIES.filter((c) => c.key !== 'all').map((c) => c.key),
);

const CATEGORY_ORDER_MAP = Object.fromEntries(
  ITEM_TRANSFER_CATEGORIES.filter((c) => c.key !== 'all').map((item, idx) => [item.key, idx]),
);

/** 各分类的默认展示名映射 */
export const ITEM_CATEGORY_LABEL_MAP = {
  material: '打造材料',
  gem: '宝石',
  fragment: '秘籍残页',
  pet: '珍兽用品',
  consumable: '消耗道具',
  equip: '未绑装备',
  other: '其他物品',
};

/** 细分子类中文名称映射（与后端 ITEM_SUB_KIND_LABEL_MAP 保持一致） */
export const ITEM_SUB_KIND_LABEL_MAP = {
  cotton: '棉布',
  mithril: '秘银',
  iron: '精铁',
  gem_charm: '宝石道具',
  wanling: '万灵石',
  enhance_charm: '强化·进阶',
  other_mat: '杂项材料',
  mingjing: '冥晶石',
  pure_gem: '纯净宝石',
  mingshi: '冥石',
  normal_gem: '普通宝石',
  manual: '秘籍·要诀',
  skill_frag: '绝学碎片',
  sect_page: '门派残页',
  pet_book: '珍兽技能书',
  pet_item: '珍兽养成',
  equip: '未绑装备',
  consumable: '消耗道具',
  other: '其他物品',
};

/** 细分子类排序权重（与后端 SUB_KIND_ORDER_MAP 严格一致） */
const SUB_KIND_ORDER_MAP = {
  cotton: 10,
  mithril: 11,
  iron: 12,
  gem_charm: 13,
  wanling: 14,
  enhance_charm: 15,
  other_mat: 19,
  mingjing: 20,
  pure_gem: 21,
  mingshi: 22,
  normal_gem: 23,
  manual: 30,
  skill_frag: 31,
  sect_page: 32,
  pet_book: 40,
  pet_item: 41,
  equip: 50,
  consumable: 60,
  other: 70,
};

/** 等级筛选胶囊选项定义 */
export const ITEM_TIER_FILTER_OPTIONS = [
  { key: 'all', label: '全部等级', group: 'all' },
  { key: 'gte2', label: '≥2级', group: 'range' },
  { key: 'gte3', label: '≥3级', group: 'range' },
  { key: 'gte4', label: '≥4级', group: 'range' },
  { key: 'piece', label: '碎片', group: 'exact' },
  { key: 'lv1', label: '1级', group: 'exact' },
  { key: 'lv2', label: '2级', group: 'exact' },
  { key: 'lv3', label: '3级', group: 'exact' },
  { key: 'lv4', label: '4级', group: 'exact' },
  { key: 'lv5plus', label: '5级+', group: 'exact' },
];

/** 宝石操作道具关键字（与后端 GEM_OP_KEYWORDS 严格一致） */
const GEM_OP_KEYWORDS = [
  '镶嵌符',
  '合成符',
  '摘除符',
  '雕琢符',
  '琢刻',
  '熔炼符',
  '打孔',
  '金刚锉',
  '金刚砂',
];

const ENHANCE_CHARM_KEYWORDS = [
  '强化',
  '神节',
  '神符',
  '神兵符',
  '燕弦',
  '兵魄',
  '刻铭符',
  '鉴定',
];

const PIECE_CAPABLE_SUB_KINDS = new Set(['cotton', 'mithril', 'iron']);

const INHERENT_TIERED_SUB_KINDS = new Set([
  'cotton',
  'mithril',
  'iron',
  'wanling',
  'mingjing',
  'pure_gem',
  'mingshi',
  'normal_gem',
]);

const SUB_KIND_CONFIG_BY_CATEGORY = {
  material: {
    allLabel: '全部材料',
    keys: ['cotton', 'mithril', 'iron', 'gem_charm', 'wanling', 'enhance_charm', 'other_mat'],
    optionalWhenEmpty: new Set(['iron']),
  },
  gem: {
    allLabel: '全部宝石',
    keys: ['normal_gem', 'pure_gem', 'mingshi', 'mingjing'],
    optionalWhenEmpty: new Set(),
  },
  fragment: {
    allLabel: '全部残页',
    keys: ['manual', 'skill_frag', 'sect_page'],
    optionalWhenEmpty: new Set(),
  },
  pet: {
    allLabel: '全部珍兽',
    keys: ['pet_book', 'pet_item'],
    optionalWhenEmpty: new Set(),
  },
};

const ALL_CATEGORY_HIGH_FREQ_SUB_KINDS = [
  'cotton',
  'mithril',
  'iron',
  'gem_charm',
  'wanling',
  'enhance_charm',
  'normal_gem',
  'pure_gem',
  'mingshi',
  'mingjing',
  'manual',
  'skill_frag',
  'sect_page',
  'pet_book',
];

/**
 * 归一化物品分类键，未识别分类统一归入 other 保证计数与筛选闭环。
 * @param {string|null|undefined} category 原始分类键
 * @returns {string} 归一化后的分类键
 */
export function normalizeItemCategory(category) {
  const key = typeof category === 'string' ? category.trim() : '';
  return KNOWN_CATEGORY_KEYS.has(key) ? key : 'other';
}

/**
 * 在缺少后端预解析字段时，按与后端一致的规则从基础属性推导细分子类与等级元数据。
 * @param {object} raw 物品记录
 * @returns {{
 *   shortName: string,
 *   subKind: string,
 *   subKindLabel: string,
 *   tierLevel: number,
 *   subTierLevel: number,
 *   isPiece: boolean,
 *   hasTier: boolean,
 *   tierBadge: string,
 *   highValue: boolean,
 * }} 推导后的元数据
 */
function inferFallbackItemTierMeta(raw = {}) {
  const name = String(raw?.name || '').trim();
  const category = normalizeItemCategory(raw?.category);
  const rawGemLevel = Math.max(0, Math.floor(Number(raw?.gemLevel) || 0));
  const reqLevel = Math.max(1, Math.floor(Number(raw?.reqLevel) || 1));
  const starLevel = Math.max(0, Math.floor(Number(raw?.starLevel) || 0));
  const isTradable = raw?.tradable !== false;

  if (category === 'gem') {
    const dualMatch = name.match(/^(.+?)[(（](\d+)级[·.](\d+)级[)）]$/);
    if (dualMatch) {
      const mainLv = rawGemLevel > 0 ? rawGemLevel : Number(dualMatch[2]);
      const subLv = Number(dualMatch[3]);
      return {
        subKind: 'mingjing',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.mingjing,
        tierLevel: mainLv,
        subTierLevel: subLv,
        isPiece: false,
        hasTier: mainLv > 0,
        tierBadge: `${Number(dualMatch[2])}·${subLv}级`,
        shortName: dualMatch[1].trim(),
        highValue: isTradable && mainLv >= 2,
      };
    }

    const gemMatch = name.match(/^(.+?)[(（](\d+)级[)）]$/);
    const parsedLv = gemMatch ? Number(gemMatch[2]) : 0;
    const tierLevel = rawGemLevel > 0 ? rawGemLevel : parsedLv;
    const baseName = gemMatch ? gemMatch[1].trim() : name;
    let subKind = 'normal_gem';
    if (baseName.includes('冥晶石')) {
      subKind = 'mingjing';
    } else if (baseName.includes('冥石')) {
      subKind = 'mingshi';
    } else if (baseName.startsWith('纯净')) {
      subKind = 'pure_gem';
    }
    return {
      subKind,
      subKindLabel: ITEM_SUB_KIND_LABEL_MAP[subKind],
      tierLevel,
      subTierLevel: 0,
      isPiece: false,
      hasTier: tierLevel > 0,
      tierBadge: tierLevel > 0 ? `${tierLevel}级` : '',
      shortName: baseName || name,
      highValue: isTradable && tierLevel >= 2,
    };
  }

  if (category === 'material') {
    if (name === '棉布碎片') {
      return {
        subKind: 'cotton',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.cotton,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: true,
        hasTier: true,
        tierBadge: '碎片',
        shortName: '棉布',
        highValue: false,
      };
    }
    const cottonMatch = name.match(/^(\d+)级棉布$/);
    if (cottonMatch) {
      const lv = Number(cottonMatch[1]);
      return {
        subKind: 'cotton',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.cotton,
        tierLevel: lv,
        subTierLevel: 0,
        isPiece: false,
        hasTier: true,
        tierBadge: `${lv}级`,
        shortName: '棉布',
        highValue: isTradable && lv >= 2,
      };
    }

    if (name === '秘银碎片') {
      return {
        subKind: 'mithril',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.mithril,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: true,
        hasTier: true,
        tierBadge: '碎片',
        shortName: '秘银',
        highValue: false,
      };
    }
    const mithrilMatch = name.match(/^(\d+)级秘银$/);
    if (mithrilMatch) {
      const lv = Number(mithrilMatch[1]);
      return {
        subKind: 'mithril',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.mithril,
        tierLevel: lv,
        subTierLevel: 0,
        isPiece: false,
        hasTier: true,
        tierBadge: `${lv}级`,
        shortName: '秘银',
        highValue: isTradable && lv >= 2,
      };
    }

    if (name === '精铁碎片') {
      return {
        subKind: 'iron',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.iron,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: true,
        hasTier: true,
        tierBadge: '碎片',
        shortName: '精铁',
        highValue: false,
      };
    }
    const ironMatch = name.match(/^(\d+)级精铁$/);
    if (ironMatch) {
      const lv = Number(ironMatch[1]);
      return {
        subKind: 'iron',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.iron,
        tierLevel: lv,
        subTierLevel: 0,
        isPiece: false,
        hasTier: true,
        tierBadge: `${lv}级`,
        shortName: '精铁',
        highValue: false,
      };
    }

    const wanlingMatch = name.match(/^万灵石(\d+)级$/) || name.match(/^(\d+)级万灵石$/);
    if (wanlingMatch) {
      const lv = Number(wanlingMatch[1]);
      return {
        subKind: 'wanling',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.wanling,
        tierLevel: lv,
        subTierLevel: 0,
        isPiece: false,
        hasTier: true,
        tierBadge: `${lv}级`,
        shortName: '万灵石',
        highValue: false,
      };
    }

    if (GEM_OP_KEYWORDS.some((kw) => name.includes(kw))) {
      const rankPrefixMatch = name.match(/^(低级|中级|高级)(.+)$/);
      if (rankPrefixMatch && rankPrefixMatch[2].trim()) {
        return {
          subKind: 'gem_charm',
          subKindLabel: ITEM_SUB_KIND_LABEL_MAP.gem_charm,
          tierLevel: 0,
          subTierLevel: 0,
          isPiece: false,
          hasTier: false,
          tierBadge: rankPrefixMatch[1],
          shortName: rankPrefixMatch[2].trim(),
          highValue: isTradable,
        };
      }
      return {
        subKind: 'gem_charm',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.gem_charm,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: '',
        shortName: name,
        highValue: isTradable,
      };
    }

    if (ENHANCE_CHARM_KEYWORDS.some((kw) => name.includes(kw))) {
      const essenceMatch = name.match(/^(地煞|天罡|至尊)(强化精华)$/);
      if (essenceMatch) {
        return {
          subKind: 'enhance_charm',
          subKindLabel: ITEM_SUB_KIND_LABEL_MAP.enhance_charm,
          tierLevel: 0,
          subTierLevel: 0,
          isPiece: false,
          hasTier: false,
          tierBadge: essenceMatch[1],
          shortName: essenceMatch[2],
          highValue: false,
        };
      }
      const rankPrefixMatch = name.match(/^(低级|中级|高级)(.+)$/);
      if (rankPrefixMatch && rankPrefixMatch[2].trim()) {
        return {
          subKind: 'enhance_charm',
          subKindLabel: ITEM_SUB_KIND_LABEL_MAP.enhance_charm,
          tierLevel: 0,
          subTierLevel: 0,
          isPiece: false,
          hasTier: false,
          tierBadge: rankPrefixMatch[1],
          shortName: rankPrefixMatch[2].trim(),
          highValue: false,
        };
      }
      return {
        subKind: 'enhance_charm',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.enhance_charm,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: '',
        shortName: name,
        highValue: false,
      };
    }

    const genericTierPre = name.match(/^(\d+)级(.+)$/);
    const genericTierPost = !genericTierPre
      ? name.match(/^(.+?)[(（]?(\d+)级[)）]?$/)
      : null;
    if (genericTierPre && genericTierPre[2].trim()) {
      const lv = Number(genericTierPre[1]);
      return {
        subKind: 'other_mat',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.other_mat,
        tierLevel: lv,
        subTierLevel: 0,
        isPiece: false,
        hasTier: lv >= 1 && lv <= 9,
        tierBadge: `${lv}级`,
        shortName: genericTierPre[2].trim(),
        highValue: false,
      };
    }
    if (genericTierPost && genericTierPost[1].trim()) {
      const lv = Number(genericTierPost[2]);
      return {
        subKind: 'other_mat',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.other_mat,
        tierLevel: lv,
        subTierLevel: 0,
        isPiece: false,
        hasTier: lv >= 1 && lv <= 9,
        tierBadge: `${lv}级`,
        shortName: genericTierPost[1].trim(),
        highValue: false,
      };
    }

    return {
      subKind: 'other_mat',
      subKindLabel: ITEM_SUB_KIND_LABEL_MAP.other_mat,
      tierLevel: 0,
      subTierLevel: 0,
      isPiece: false,
      hasTier: false,
      tierBadge: '',
      shortName: name,
      highValue: false,
    };
  }

  if (category === 'fragment') {
    if (name.startsWith('秘籍：') || name.startsWith('要诀：')) {
      const badge = name.slice(0, 2);
      const clean = name.slice(3).trim() || name;
      return {
        subKind: 'manual',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.manual,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: badge,
        shortName: clean,
        highValue: false,
      };
    }
    if (name.startsWith('心法碎片：') || name.startsWith('招式碎片：')) {
      const badge = name.slice(0, 2);
      const clean = name.slice(5).trim() || name;
      return {
        subKind: 'skill_frag',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.skill_frag,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: badge,
        shortName: clean,
        highValue: false,
      };
    }
    const sectMatch = name.match(/^(.+)技能秘籍残页$/);
    if (sectMatch) {
      return {
        subKind: 'sect_page',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.sect_page,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: '残页',
        shortName: `${sectMatch[1]}残页`,
        highValue: false,
      };
    }
    return {
      subKind: 'sect_page',
      subKindLabel: ITEM_SUB_KIND_LABEL_MAP.sect_page,
      tierLevel: 0,
      subTierLevel: 0,
      isPiece: false,
      hasTier: false,
      tierBadge: '残页',
      shortName: name,
      highValue: false,
    };
  }

  if (category === 'pet') {
    if (name.startsWith('珍兽技能书·')) {
      return {
        subKind: 'pet_book',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.pet_book,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: '技能书',
        shortName: name.slice(6).trim() || name,
        highValue: false,
      };
    }
    const rankMatch = name.match(/^(低级|中级|高级)(.+)$/);
    if (rankMatch && rankMatch[2].trim()) {
      return {
        subKind: 'pet_item',
        subKindLabel: ITEM_SUB_KIND_LABEL_MAP.pet_item,
        tierLevel: 0,
        subTierLevel: 0,
        isPiece: false,
        hasTier: false,
        tierBadge: rankMatch[1],
        shortName: rankMatch[2].trim(),
        highValue: false,
      };
    }
    return {
      subKind: 'pet_item',
      subKindLabel: ITEM_SUB_KIND_LABEL_MAP.pet_item,
      tierLevel: 0,
      subTierLevel: 0,
      isPiece: false,
      hasTier: false,
      tierBadge: '',
      shortName: name,
      highValue: false,
    };
  }

  if (category === 'equip') {
    return {
      subKind: 'equip',
      subKindLabel: ITEM_SUB_KIND_LABEL_MAP.equip,
      tierLevel: reqLevel,
      subTierLevel: starLevel,
      isPiece: false,
      hasTier: false,
      tierBadge: `${reqLevel}级`,
      shortName: name,
      highValue: false,
    };
  }

  const fallbackKind = category === 'consumable' ? 'consumable' : 'other';
  return {
    subKind: fallbackKind,
    subKindLabel: ITEM_SUB_KIND_LABEL_MAP[fallbackKind],
    tierLevel: 0,
    subTierLevel: 0,
    isPiece: false,
    hasTier: false,
    tierBadge: '',
    shortName: name,
    highValue: false,
  };
}

/**
 * 解析单件物品的分级、子类与高价值元数据。
 * 优先复用后端预览返回的字段；若缺失则自动按同等规则兜底解析。
 * @param {object} item 物品记录
 * @returns {{
 *   shortName: string,
 *   subKind: string,
 *   subKindLabel: string,
 *   tierLevel: number,
 *   subTierLevel: number,
 *   isPiece: boolean,
 *   hasTier: boolean,
 *   tierBadge: string,
 *   highValue: boolean,
 * }} 统一的分级展示与筛选元数据
 */
export function resolveItemTierMeta(item = {}) {
  const fallback = inferFallbackItemTierMeta(item);
  const subKind =
    typeof item?.subKind === 'string' && item.subKind.trim()
      ? item.subKind.trim()
      : fallback.subKind;
  const subKindLabel =
    typeof item?.subKindLabel === 'string' && item.subKindLabel.trim()
      ? item.subKindLabel.trim()
      : ITEM_SUB_KIND_LABEL_MAP[subKind] || fallback.subKindLabel;
  const shortName =
    typeof item?.shortName === 'string' && item.shortName.trim()
      ? item.shortName.trim()
      : fallback.shortName;
  const tierLevel =
    item?.tierLevel !== undefined && item?.tierLevel !== null && Number.isFinite(Number(item.tierLevel))
      ? Math.max(0, Math.floor(Number(item.tierLevel)))
      : fallback.tierLevel;
  const subTierLevel =
    item?.subTierLevel !== undefined &&
    item?.subTierLevel !== null &&
    Number.isFinite(Number(item.subTierLevel))
      ? Math.max(0, Math.floor(Number(item.subTierLevel)))
      : fallback.subTierLevel;
  const isPiece = typeof item?.isPiece === 'boolean' ? item.isPiece : fallback.isPiece;
  const hasTier = typeof item?.hasTier === 'boolean' ? item.hasTier : fallback.hasTier;
  const tierBadge = typeof item?.tierBadge === 'string' ? item.tierBadge : fallback.tierBadge;
  const rawHighValue = typeof item?.highValue === 'boolean' ? item.highValue : fallback.highValue;
  const highValue = item?.tradable === false ? false : rawHighValue;

  return {
    shortName,
    subKind,
    subKindLabel,
    tierLevel,
    subTierLevel,
    isPiece,
    hasTier,
    tierBadge,
    highValue,
  };
}

/**
 * 判断物品的分级元数据是否命中指定的等级筛选条件。
 * 数值等级筛选仅匹配 `hasTier === true && !isPiece` 的系列物品，不误伤装备需求等级或无等级道具。
 * @param {object} meta `resolveItemTierMeta` 返回的元数据
 * @param {string} [tierFilter='all'] 等级筛选键
 * @returns {boolean} 是否匹配
 */
function matchesTierFilter(meta, tierFilter = 'all') {
  if (!tierFilter || tierFilter === 'all') return true;
  if (tierFilter === 'piece') {
    return meta.isPiece === true;
  }
  if (!meta.hasTier || meta.isPiece) {
    return false;
  }
  switch (tierFilter) {
    case 'gte2':
      return meta.tierLevel >= 2;
    case 'gte3':
      return meta.tierLevel >= 3;
    case 'gte4':
      return meta.tierLevel >= 4;
    case 'lv1':
      return meta.tierLevel === 1;
    case 'lv2':
      return meta.tierLevel === 2;
    case 'lv3':
      return meta.tierLevel === 3;
    case 'lv4':
      return meta.tierLevel === 4;
    case 'lv5plus':
      return meta.tierLevel >= 5;
    default:
      return true;
  }
}

/**
 * 为目标接收账号下拉框排序：大号优先、在线就绪优先，其余保持原序。
 * @param {Array<object>} accounts 全部账号摘要列表
 * @returns {Array<object>} 排序后的接收账号候选列表
 */
export function sortReceiverAccounts(accounts = []) {
  if (!Array.isArray(accounts)) return [];
  return [...accounts].sort((a, b) => {
    if (a?.roleTag !== b?.roleTag) return a?.roleTag === 'main' ? -1 : 1;
    const aReady = isAccountOnlineReady(a);
    const bReady = isAccountOnlineReady(b);
    if (aReady !== bReady) return aReady ? -1 : 1;
    return 0;
  });
}

/**
 * 提取预览结果中默认选中的同区服可用来源账号 ID 列表。
 * @param {Array<object>} sourceAccounts 预览返回的同区服来源账号列表
 * @returns {string[]} 默认勾选的来源账号 ID 列表
 */
export function pickInitialSourceAccountIds(sourceAccounts = []) {
  if (!Array.isArray(sourceAccounts)) return [];
  const ids = [];
  for (const acc of sourceAccounts) {
    if (acc?.accountId && acc.eligible && acc.defaultSelected === true) {
      ids.push(acc.accountId);
    }
  }
  return ids;
}

/**
 * 为当前已选来源账号生成「推荐勾选（排除消耗品）」的物品 uid 列表。
 * 仅选中 `tradable === true` 且 `defaultChecked === true` 的物品。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>|Set<string>} selectedSourceIds 当前已勾选的来源账号 ID 集合
 * @returns {string[]} 推荐勾选的物品 uid 列表
 */
export function pickRecommendedItemUids(sourceAccounts = [], selectedSourceIds = []) {
  if (!Array.isArray(sourceAccounts)) return [];
  const sourceSet = new Set(selectedSourceIds || []);
  const uids = [];
  const seen = new Set();

  for (const acc of sourceAccounts) {
    if (!acc?.eligible || !sourceSet.has(acc.accountId)) continue;
    const items = Array.isArray(acc.items) ? acc.items : [];
    for (const item of items) {
      if (!item?.uid || !item.tradable || item.defaultChecked !== true) continue;
      if (!seen.has(item.uid)) {
        seen.add(item.uid);
        uids.push(item.uid);
      }
    }
  }
  return uids;
}

/**
 * 一键筛选所有已选小号中可交易且属于高价值的物品 uid 列表
 * （2级及以上宝石、宝石操作道具、2级及以上棉布与秘银）。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>|Set<string>} selectedSourceIds 当前已勾选的来源账号 ID 集合
 * @returns {string[]} 高价值精选物品 uid 列表
 */
export function pickHighValueItemUids(sourceAccounts = [], selectedSourceIds = []) {
  if (!Array.isArray(sourceAccounts)) return [];
  const sourceSet = new Set(selectedSourceIds || []);
  const uids = [];
  const seen = new Set();

  for (const acc of sourceAccounts) {
    if (!acc?.eligible || !sourceSet.has(acc.accountId)) continue;
    const items = Array.isArray(acc.items) ? acc.items : [];
    for (const item of items) {
      if (!item?.uid || !item.tradable) continue;
      const meta = resolveItemTierMeta(item);
      if (meta.highValue !== true) continue;
      if (!seen.has(item.uid)) {
        seen.add(item.uid);
        uids.push(item.uid);
      }
    }
  }
  return uids;
}

/**
 * 手动刷新背包预览后，在最新数据上保留用户此前已勾选且依然有效/可交易的账号与物品 uid。
 * @param {Array<object>} nextSourceAccounts 刷新后最新的来源账号列表
 * @param {Array<string>} prevSourceIds 刷新前用户已勾选的来源账号 ID 列表
 * @param {Array<string>} prevItemUids 刷新前用户已勾选的物品 uid 列表
 * @returns {{ sourceIds: string[], itemUids: string[] }} 保留并清理失效项后的勾选集合
 */
export function reconcileSelectionOnRefresh(
  nextSourceAccounts = [],
  prevSourceIds = [],
  prevItemUids = [],
) {
  const list = Array.isArray(nextSourceAccounts) ? nextSourceAccounts : [];
  const eligibleMap = new Map();
  for (const acc of list) {
    if (acc?.accountId && acc.eligible) {
      eligibleMap.set(acc.accountId, acc);
    }
  }

  const keptSourceIds = [];
  const keptSourceSet = new Set();
  for (const id of Array.isArray(prevSourceIds) ? prevSourceIds : []) {
    if (eligibleMap.has(id) && !keptSourceSet.has(id)) {
      keptSourceSet.add(id);
      keptSourceIds.push(id);
    }
  }

  const validTradableUids = new Set();
  for (const id of keptSourceIds) {
    const acc = eligibleMap.get(id);
    const items = Array.isArray(acc?.items) ? acc.items : [];
    for (const item of items) {
      if (item?.uid && item.tradable) {
        validTradableUids.add(item.uid);
      }
    }
  }

  const keptItemUids = [];
  const seenUids = new Set();
  for (const uid of Array.isArray(prevItemUids) ? prevItemUids : []) {
    if (validTradableUids.has(uid) && !seenUids.has(uid)) {
      seenUids.add(uid);
      keptItemUids.push(uid);
    }
  }

  return {
    sourceIds: keptSourceIds,
    itemUids: keptItemUids,
  };
}

/**
 * 批量切换来源账号集合：保留存量账号的手动物品勾选，剔除取消账号的物品，
 * 并按 `autoSelectMode` 为新加入的来源账号自动带入勾选物品。
 * @param {object} params 切换参数
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.prevSourceIds 原已选来源账号 ID 列表
 * @param {Array<string>} params.prevItemUids 原已选物品 uid 列表
 * @param {Array<string>} params.nextSourceIds 目标来源账号 ID 列表
 * @param {boolean} [params.autoSelectRecommended=true] 兼容旧参数：当未指定 autoSelectMode 时控制是否按推荐策略带入
 * @param {'highValue'|'recommended'|'none'} [params.autoSelectMode='recommended'] 新增账号自动勾选模式
 * @returns {{ sourceIds: string[], itemUids: string[] }} 更新后的账号与物品勾选集合
 */
export function setSourceAccountsSelection({
  sourceAccounts = [],
  prevSourceIds = [],
  prevItemUids = [],
  nextSourceIds = [],
  autoSelectRecommended = true,
  autoSelectMode,
}) {
  const list = Array.isArray(sourceAccounts) ? sourceAccounts : [];
  const eligibleMap = new Map();
  for (const acc of list) {
    if (acc?.accountId && acc.eligible) {
      eligibleMap.set(acc.accountId, acc);
    }
  }

  const prevSourceSet = new Set(Array.isArray(prevSourceIds) ? prevSourceIds : []);
  const finalSourceIds = [];
  const finalSourceSet = new Set();
  for (const id of Array.isArray(nextSourceIds) ? nextSourceIds : []) {
    if (eligibleMap.has(id) && !finalSourceSet.has(id)) {
      finalSourceSet.add(id);
      finalSourceIds.push(id);
    }
  }

  // 先保留仍处于勾选集合中的账号下原本勾选的有效可交易物品
  const keptValidUids = new Set();
  for (const id of finalSourceIds) {
    const acc = eligibleMap.get(id);
    for (const item of Array.isArray(acc?.items) ? acc.items : []) {
      if (item?.uid && item.tradable) {
        keptValidUids.add(item.uid);
      }
    }
  }

  const nextItemUids = [];
  const seenUidSet = new Set();
  for (const uid of Array.isArray(prevItemUids) ? prevItemUids : []) {
    if (keptValidUids.has(uid) && !seenUidSet.has(uid)) {
      seenUidSet.add(uid);
      nextItemUids.push(uid);
    }
  }

  const effectiveMode =
    autoSelectMode !== undefined
      ? autoSelectMode
      : autoSelectRecommended === false
        ? 'none'
        : 'recommended';

  // 对新勾选进来的来源账号按指定模式自动附加勾选物品
  if (effectiveMode !== 'none') {
    for (const id of finalSourceIds) {
      if (prevSourceSet.has(id)) continue;
      const acc = eligibleMap.get(id);
      for (const item of Array.isArray(acc?.items) ? acc.items : []) {
        if (!item?.uid || !item.tradable) continue;
        const shouldSelect =
          effectiveMode === 'highValue'
            ? resolveItemTierMeta(item).highValue === true
            : item.defaultChecked === true;
        if (!shouldSelect) continue;
        if (!seenUidSet.has(item.uid)) {
          seenUidSet.add(item.uid);
          nextItemUids.push(item.uid);
        }
      }
    }
  }

  return {
    sourceIds: finalSourceIds,
    itemUids: nextItemUids,
  };
}

/**
 * 切换单个来源账号的选中状态，并同步增删该账号下的物品勾选集合。
 * @param {object} params 切换参数
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.selectedSourceIds 当前已选来源账号 ID 列表
 * @param {Array<string>} params.selectedItemUids 当前已选物品 uid 列表
 * @param {string} params.accountId 目标切换的来源账号 ID
 * @param {boolean} [params.autoSelectRecommended=true] 兼容旧参数：未指定 autoSelectMode 时控制是否自动勾选推荐物品
 * @param {'highValue'|'recommended'|'none'} [params.autoSelectMode='recommended'] 勾选账号时的自动选品模式
 * @returns {{ sourceIds: string[], itemUids: string[] }} 更新后的账号与物品勾选集合
 */
export function toggleSourceAccountSelection({
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
  accountId,
  autoSelectRecommended = true,
  autoSelectMode,
}) {
  const prev = Array.isArray(selectedSourceIds) ? selectedSourceIds : [];
  const nextSourceIds = prev.includes(accountId)
    ? prev.filter((id) => id !== accountId)
    : [...prev, accountId];
  return setSourceAccountsSelection({
    sourceAccounts,
    prevSourceIds: prev,
    prevItemUids: selectedItemUids,
    nextSourceIds,
    autoSelectRecommended,
    autoSelectMode,
  });
}

/**
 * 判断单件物品是否匹配当前分类、细分子类、等级与关键字筛选条件。
 * 保持 2/3 参数调用向后兼容，第 4 参数支持细分子类与多等级联动过滤。
 * @param {object} item 物品记录
 * @param {string} [category='all'] 一级分类筛选键
 * @param {string} [keyword=''] 搜索关键字
 * @param {{ subKind?: string, tierFilter?: string }} [extra={}] 细分子类与等级扩展筛选条件
 * @returns {boolean} 是否匹配
 */
export function matchesItemFilter(item, category = 'all', keyword = '', extra = {}) {
  if (!item) return false;
  const normalizedCat = normalizeItemCategory(item.category);
  if (category && category !== 'all' && normalizedCat !== category) {
    return false;
  }

  const meta = resolveItemTierMeta(item);
  const subKind = extra?.subKind || 'all';
  const tierFilter = extra?.tierFilter || 'all';

  if (subKind !== 'all' && meta.subKind !== subKind) {
    return false;
  }
  if (tierFilter !== 'all' && !matchesTierFilter(meta, tierFilter)) {
    return false;
  }

  const q = String(keyword || '').trim().toLowerCase();
  if (!q) return true;

  const fields = [
    item.name,
    meta.shortName,
    item.categoryLabel || ITEM_CATEGORY_LABEL_MAP[normalizedCat],
    meta.subKindLabel,
    meta.tierBadge,
    item.subtitle,
    normalizedCat,
    meta.subKind,
    item.itemId != null ? String(item.itemId) : '',
  ];
  return fields.some((val) => String(val || '').toLowerCase().includes(q));
}

/**
 * 动态统计当前已选来源账号下各分类的可选未绑定物品格数与总件数。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>} selectedSourceIds 当前已选来源账号 ID 列表
 * @returns {Array<{ key: string, label: string, slotCount: number, totalSlotCount: number, unitCount: number }>} 各分类统计数组
 */
export function buildCategoryCounts(sourceAccounts = [], selectedSourceIds = []) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const counter = new Map(
    ITEM_TRANSFER_CATEGORIES.map((c) => [
      c.key,
      { key: c.key, label: c.label, slotCount: 0, totalSlotCount: 0, unitCount: 0 },
    ]),
  );
  const allBucket = counter.get('all');

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      const cat = normalizeItemCategory(item?.category);
      const bucket = counter.get(cat) || counter.get('other');
      bucket.totalSlotCount += 1;
      allBucket.totalSlotCount += 1;
      if (item?.tradable) {
        const qty = Math.max(1, Math.floor(Number(item.count) || 1));
        bucket.slotCount += 1;
        bucket.unitCount += qty;
        allBucket.slotCount += 1;
        allBucket.unitCount += qty;
      }
    }
  }

  return ITEM_TRANSFER_CATEGORIES.map((c) => counter.get(c.key));
}

/**
 * 按当前一级分类动态构建细分子类胶囊计数列表（如棉布/秘银/万灵石、冥晶石/纯净宝石等）。
 * 无二级子类拆分的分类（装备、消耗品、其他）返回空数组。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>} selectedSourceIds 当前已选来源账号 ID 列表
 * @param {string} [category='all'] 当前一级分类键
 * @returns {Array<{ key: string, label: string, slotCount: number, totalSlotCount: number, unitCount: number, hasTier: boolean }>} 细分子类统计列表
 */
export function buildSubKindCounts(sourceAccounts = [], selectedSourceIds = [], category = 'all') {
  const catKey = category || 'all';
  if (catKey !== 'all' && !SUB_KIND_CONFIG_BY_CATEGORY[catKey]) {
    return [];
  }

  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const config = SUB_KIND_CONFIG_BY_CATEGORY[catKey];
  const candidateKeys = config ? config.keys : ALL_CATEGORY_HIGH_FREQ_SUB_KINDS;
  const allLabel = config ? config.allLabel : '全部种类';

  const allBucket = {
    key: 'all',
    label: allLabel,
    slotCount: 0,
    totalSlotCount: 0,
    unitCount: 0,
    hasTier: false,
  };
  const bucketMap = new Map(
    candidateKeys.map((key) => [
      key,
      {
        key,
        label: ITEM_SUB_KIND_LABEL_MAP[key] || key,
        slotCount: 0,
        totalSlotCount: 0,
        unitCount: 0,
        hasTier: INHERENT_TIERED_SUB_KINDS.has(key),
      },
    ]),
  );

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      const normalizedCat = normalizeItemCategory(item?.category);
      if (catKey !== 'all' && normalizedCat !== catKey) continue;
      const meta = resolveItemTierMeta(item);
      const qty = Math.max(1, Math.floor(Number(item?.count) || 1));

      allBucket.totalSlotCount += 1;
      if (meta.hasTier) allBucket.hasTier = true;
      if (item?.tradable) {
        allBucket.slotCount += 1;
        allBucket.unitCount += qty;
      }

      const bucket = bucketMap.get(meta.subKind);
      if (bucket) {
        bucket.totalSlotCount += 1;
        if (meta.hasTier) bucket.hasTier = true;
        if (item?.tradable) {
          bucket.slotCount += 1;
          bucket.unitCount += qty;
        }
      }
    }
  }

  if (catKey === 'all') {
    const present = candidateKeys
      .map((key) => bucketMap.get(key))
      .filter((bucket) => bucket.totalSlotCount > 0);
    return present.length > 0 ? [allBucket, ...present] : [];
  }

  const subBuckets = candidateKeys
    .map((key) => bucketMap.get(key))
    .filter(
      (bucket) => !config.optionalWhenEmpty.has(bucket.key) || bucket.totalSlotCount > 0,
    );
  return [allBucket, ...subBuckets];
}

/**
 * 按当前分类与细分子类统计等级筛选胶囊（全部等级 / >=2级 / >=3级 / >=4级 / 碎片 / 1~5级+）的格数。
 * 当当前范围内无任何具备数值等级体系（`hasTier === true`）的物品时返回空数组。
 * @param {Array<object>} sourceAccounts 同区服来源账号列表
 * @param {Array<string>} selectedSourceIds 当前已选来源账号 ID 列表
 * @param {string} [category='all'] 一级分类键
 * @param {string} [subKind='all'] 细分子类键
 * @returns {Array<{ key: string, label: string, group: string, slotCount: number, totalSlotCount: number, unitCount: number }>} 等级筛选统计数组
 */
export function buildTierFilterCounts(
  sourceAccounts = [],
  selectedSourceIds = [],
  category = 'all',
  subKind = 'all',
) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const catKey = category || 'all';
  const subKey = subKind || 'all';
  const scopedItems = [];
  let hasAnyTiered = false;
  let hasAnyPiece = false;

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      const normalizedCat = normalizeItemCategory(item?.category);
      if (catKey !== 'all' && normalizedCat !== catKey) continue;
      const meta = resolveItemTierMeta(item);
      if (subKey !== 'all' && meta.subKind !== subKey) continue;
      if (meta.hasTier) hasAnyTiered = true;
      if (meta.isPiece) hasAnyPiece = true;
      scopedItems.push({ item, meta });
    }
  }

  if (!hasAnyTiered) {
    return [];
  }

  const includePiece = hasAnyPiece || PIECE_CAPABLE_SUB_KINDS.has(subKey);
  const options = ITEM_TIER_FILTER_OPTIONS.filter(
    (opt) => opt.key !== 'piece' || includePiece,
  );

  return options.map((opt) => {
    let slotCount = 0;
    let totalSlotCount = 0;
    let unitCount = 0;
    for (const { item, meta } of scopedItems) {
      if (!matchesTierFilter(meta, opt.key)) continue;
      totalSlotCount += 1;
      if (item?.tradable) {
        slotCount += 1;
        unitCount += Math.max(1, Math.floor(Number(item.count) || 1));
      }
    }
    return {
      key: opt.key,
      label: opt.label,
      group: opt.group,
      slotCount,
      totalSlotCount,
      unitCount,
    };
  });
}

/**
 * 按已选来源账号分组，应用分类、细分子类、等级与关键字筛选，并计算各分组的勾选/半选状态。
 * 返回的 `visibleItems` 自动附带 `resolveItemTierMeta` 解析后的完整展示字段。
 * @param {object} params 筛选参数
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.selectedSourceIds 当前已选来源账号 ID 列表
 * @param {Array<string>} params.selectedItemUids 当前已选物品 uid 列表
 * @param {string} [params.category='all'] 一级分类筛选键
 * @param {string} [params.keyword=''] 搜索关键字
 * @param {string} [params.subKind='all'] 细分子类筛选键
 * @param {string} [params.tierFilter='all'] 等级筛选键
 * @returns {Array<object>} 分账号整理后的展示分组列表
 */
export function filterSelectedAccountGroups({
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
  category = 'all',
  keyword = '',
  subKind = 'all',
  tierFilter = 'all',
}) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const uidSet = new Set(Array.isArray(selectedItemUids) ? selectedItemUids : []);
  const groups = [];

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    const rawItems = Array.isArray(acc.items) ? acc.items : [];
    const totalTradableCount = rawItems.filter((it) => Boolean(it?.tradable)).length;
    const totalCheckedCount = rawItems.filter(
      (it) => Boolean(it?.tradable && uidSet.has(it.uid)),
    ).length;

    const visibleItems = [];
    const visibleTradableUids = [];
    let visibleCheckedCount = 0;

    for (const item of rawItems) {
      if (!matchesItemFilter(item, category, keyword, { subKind, tierFilter })) continue;
      const tierMeta = resolveItemTierMeta(item);
      const checked = Boolean(item?.tradable && uidSet.has(item.uid));
      if (item?.tradable && item.uid) {
        visibleTradableUids.push(item.uid);
        if (checked) visibleCheckedCount += 1;
      }
      visibleItems.push({
        ...item,
        ...tierMeta,
        normalizedCategory: normalizeItemCategory(item.category),
        checked,
      });
    }

    const allVisibleChecked =
      visibleTradableUids.length > 0 && visibleCheckedCount === visibleTradableUids.length;
    const indeterminateVisible =
      visibleCheckedCount > 0 && visibleCheckedCount < visibleTradableUids.length;

    groups.push({
      account: acc,
      accountId: acc.accountId,
      label: acc.label || acc.username || acc.accountId,
      roleName: acc.roleName || '',
      roleLevel: Number(acc.roleLevel) || 0,
      roleTag: acc.roleTag || 'alt',
      boundFilteredCount: Number(acc.boundFilteredCount) || 0,
      lockedSlotCount: Number(acc.lockedSlotCount) || 0,
      totalTradableCount,
      totalCheckedCount,
      visibleItems,
      visibleTradableUids,
      visibleCheckedCount,
      allVisibleChecked,
      indeterminateVisible,
    });
  }

  return groups;
}

/**
 * 将已选来源账号下命中筛选条件的同名物品跨账号聚合为清单条目，汇总总数量、总格数、来源分布及全选/半选状态，
 * 并按与后端背包一致的分类、子类、等级与稀有度规则排序。
 * @param {object} params 聚合参数
 * @param {Array<object>} [params.sourceAccounts=[]] 同区服来源账号列表
 * @param {Array<string>} [params.selectedSourceIds=[]] 当前已选来源账号 ID 列表
 * @param {Array<string>} [params.selectedItemUids=[]] 当前已选物品 uid 列表
 * @param {string} [params.category='all'] 一级分类筛选键
 * @param {string} [params.keyword=''] 搜索关键字
 * @param {string} [params.subKind='all'] 细分子类筛选键
 * @param {string} [params.tierFilter='all'] 等级筛选键
 * @returns {Array<object>} 跨账号聚合后的物品清单数组
 */
export function buildAggregatedTransferItems({
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
  category = 'all',
  keyword = '',
  subKind = 'all',
  tierFilter = 'all',
} = {}) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const uidSet = new Set(Array.isArray(selectedItemUids) ? selectedItemUids : []);
  const bucketMap = new Map();

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.accountId || !sourceSet.has(acc.accountId)) continue;
    const accLabel = acc.label || acc.username || acc.accountId;
    const accRoleName = acc.roleName || '';
    const rawItems = Array.isArray(acc.items) ? acc.items : [];

    for (const item of rawItems) {
      if (!matchesItemFilter(item, category, keyword, { subKind, tierFilter })) continue;
      const normalizedCategory = normalizeItemCategory(item.category);
      const tierMeta = resolveItemTierMeta(item);
      const kind = item.kind === 'EQUIP' ? 'EQUIP' : 'BAG';
      const itemId = Number(item.itemId) || 0;
      const name = String(item.name || '').trim();
      const count = Math.max(1, Math.floor(Number(item.count) || 1));
      const reqLevel = Math.max(1, Math.floor(Number(item.reqLevel) || 1));
      const gemLevel = Math.max(0, Math.floor(Number(item.gemLevel) || 0));
      const quality = Math.max(0, Math.floor(Number(item.quality) || 0));
      const enhanceLevel = Math.max(0, Math.floor(Number(item.enhanceLevel) || 0));
      const starLevel = Math.max(0, Math.floor(Number(item.starLevel) || 0));
      const tradable = Boolean(item.tradable);
      const disabledReason = String(item.disabledReason || '');

      const aggKey =
        kind === 'EQUIP'
          ? `EQUIP:${itemId > 0 ? `id:${itemId}` : `name:${name}`}:s${starLevel}:e${enhanceLevel}:q${quality}:t${tradable ? '1' : '0'}:${disabledReason}`
          : `BAG:${itemId > 0 ? `id:${itemId}` : `name:${normalizedCategory}:${name}`}:${tradable ? '1' : '0'}`;

      let bucket = bucketMap.get(aggKey);
      if (!bucket) {
        bucket = {
          aggKey,
          name,
          shortName: tierMeta.shortName,
          category: normalizedCategory,
          normalizedCategory,
          categoryLabel: item.categoryLabel || ITEM_CATEGORY_LABEL_MAP[normalizedCategory],
          subKind: tierMeta.subKind,
          subKindLabel: tierMeta.subKindLabel,
          tierLevel: tierMeta.tierLevel,
          subTierLevel: tierMeta.subTierLevel,
          isPiece: tierMeta.isPiece,
          hasTier: tierMeta.hasTier,
          tierBadge: tierMeta.tierBadge,
          highValue: tierMeta.highValue,
          kind,
          itemId,
          reqLevel,
          gemLevel,
          quality,
          enhanceLevel,
          starLevel,
          subtitle: String(item.subtitle || ''),
          tradable,
          disabledReason,
          totalCount: 0,
          slotCount: 0,
          tradableUids: [],
          _uidSet: new Set(),
          checkedSlotCount: 0,
          checkedUnitCount: 0,
          _accountMap: new Map(),
        };
        bucketMap.set(aggKey, bucket);
      }

      bucket.totalCount += count;
      bucket.slotCount += 1;

      if (tradable && item.uid && !bucket._uidSet.has(item.uid)) {
        bucket._uidSet.add(item.uid);
        bucket.tradableUids.push(item.uid);
        if (uidSet.has(item.uid)) {
          bucket.checkedSlotCount += 1;
          bucket.checkedUnitCount += count;
        }
      }

      let accEntry = bucket._accountMap.get(acc.accountId);
      if (!accEntry) {
        accEntry = {
          accountId: acc.accountId,
          label: accLabel,
          roleName: accRoleName,
          slotCount: 0,
          count: 0,
        };
        bucket._accountMap.set(acc.accountId, accEntry);
      }
      accEntry.slotCount += 1;
      accEntry.count += count;
    }
  }

  const aggregated = [];
  for (const bucket of bucketMap.values()) {
    const accountBreakdown = [...bucket._accountMap.values()].sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      return b.slotCount - a.slotCount;
    });
    const checked = Boolean(
      bucket.tradable &&
        bucket.tradableUids.length > 0 &&
        bucket.checkedSlotCount === bucket.tradableUids.length,
    );
    const indeterminate = Boolean(
      bucket.tradable &&
        bucket.checkedSlotCount > 0 &&
        bucket.checkedSlotCount < bucket.tradableUids.length,
    );

    aggregated.push({
      aggKey: bucket.aggKey,
      name: bucket.name,
      shortName: bucket.shortName,
      category: bucket.category,
      normalizedCategory: bucket.normalizedCategory,
      categoryLabel: bucket.categoryLabel,
      subKind: bucket.subKind,
      subKindLabel: bucket.subKindLabel,
      tierLevel: bucket.tierLevel,
      subTierLevel: bucket.subTierLevel,
      isPiece: bucket.isPiece,
      hasTier: bucket.hasTier,
      tierBadge: bucket.tierBadge,
      highValue: bucket.highValue,
      kind: bucket.kind,
      itemId: bucket.itemId,
      reqLevel: bucket.reqLevel,
      gemLevel: bucket.gemLevel,
      quality: bucket.quality,
      enhanceLevel: bucket.enhanceLevel,
      starLevel: bucket.starLevel,
      subtitle: bucket.subtitle,
      tradable: bucket.tradable,
      disabledReason: bucket.disabledReason,
      totalCount: bucket.totalCount,
      slotCount: bucket.slotCount,
      accountCount: accountBreakdown.length,
      tradableUids: bucket.tradableUids,
      checkedSlotCount: bucket.checkedSlotCount,
      checkedUnitCount: bucket.checkedUnitCount,
      checked,
      indeterminate,
      accountBreakdown,
    });
  }

  aggregated.sort((a, b) => {
    if (a.tradable !== b.tradable) return a.tradable ? -1 : 1;
    const catDiff =
      (CATEGORY_ORDER_MAP[a.normalizedCategory] ?? 99) -
      (CATEGORY_ORDER_MAP[b.normalizedCategory] ?? 99);
    if (catDiff !== 0) return catDiff;

    if (a.normalizedCategory === 'material') {
      const subDiff =
        (SUB_KIND_ORDER_MAP[a.subKind] ?? 99) - (SUB_KIND_ORDER_MAP[b.subKind] ?? 99);
      if (subDiff !== 0) return subDiff;
      if (a.tierLevel !== b.tierLevel) return b.tierLevel - a.tierLevel;
    } else if (a.normalizedCategory === 'gem') {
      if (a.tierLevel !== b.tierLevel) return b.tierLevel - a.tierLevel;
      const subDiff =
        (SUB_KIND_ORDER_MAP[a.subKind] ?? 99) - (SUB_KIND_ORDER_MAP[b.subKind] ?? 99);
      if (subDiff !== 0) return subDiff;
      if (a.subTierLevel !== b.subTierLevel) return b.subTierLevel - a.subTierLevel;
    } else if (a.normalizedCategory === 'fragment' || a.normalizedCategory === 'pet') {
      const subDiff =
        (SUB_KIND_ORDER_MAP[a.subKind] ?? 99) - (SUB_KIND_ORDER_MAP[b.subKind] ?? 99);
      if (subDiff !== 0) return subDiff;
      if (a.tierLevel !== b.tierLevel) return b.tierLevel - a.tierLevel;
    }

    if (a.starLevel !== b.starLevel) return b.starLevel - a.starLevel;
    if (a.quality !== b.quality) return b.quality - a.quality;
    if (a.reqLevel !== b.reqLevel) return b.reqLevel - a.reqLevel;
    if (a.enhanceLevel !== b.enhanceLevel) return b.enhanceLevel - a.enhanceLevel;
    if (a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
    if (a.itemId !== b.itemId) return a.itemId - b.itemId;
    return a.name.localeCompare(b.name, 'zh-CN');
  });

  return aggregated;
}

/**
 * 构造符合 `POST /api/accounts/transfer-items` 契约的提交负载与底部实时统计汇总。
 * @param {object} params 构造参数
 * @param {string|null} params.mainAccountId 目标接收账号 ID
 * @param {Array<object>} params.sourceAccounts 同区服来源账号列表
 * @param {Array<string>} params.selectedSourceIds 当前已选来源账号 ID 列表
 * @param {Array<string>} params.selectedItemUids 当前已选物品 uid 列表
 * @returns {{
 *   payload: { mainAccountId: string|null, items: Array<object> },
 *   participatingAccountCount: number,
 *   selectedSlotCount: number,
 *   selectedUnitCount: number,
 *   estimatedCopperCost: number
 * }} 提交负载与汇总指标
 */
export function buildTransferItemsSubmission({
  mainAccountId = null,
  sourceAccounts = [],
  selectedSourceIds = [],
  selectedItemUids = [],
}) {
  const sourceSet = new Set(Array.isArray(selectedSourceIds) ? selectedSourceIds : []);
  const uidSet = new Set(Array.isArray(selectedItemUids) ? selectedItemUids : []);
  const participatingAccounts = new Set();
  const items = [];
  let selectedUnitCount = 0;

  for (const acc of Array.isArray(sourceAccounts) ? sourceAccounts : []) {
    if (!acc?.eligible || !sourceSet.has(acc.accountId)) continue;
    for (const item of Array.isArray(acc.items) ? acc.items : []) {
      if (!item?.uid || !item.tradable || !uidSet.has(item.uid)) continue;
      const count = Math.max(1, Math.floor(Number(item.count) || 1));
      const accountId = item.accountId || acc.accountId;
      participatingAccounts.add(accountId);
      selectedUnitCount += count;
      items.push({
        accountId,
        kind: item.kind,
        id: String(item.id),
        itemId: Number(item.itemId),
        count,
        name: String(item.name || ''),
      });
    }
  }

  return {
    payload: {
      mainAccountId,
      items,
    },
    participatingAccountCount: participatingAccounts.size,
    selectedSlotCount: items.length,
    selectedUnitCount,
    estimatedCopperCost: items.length,
  };
}

/**
 * 评估目标接收账号某栏背包容量占用程度，用于容量提示色标。
 * @param {number} used 已占用格数
 * @param {number} cap 总容量格数
 * @returns {'ok'|'warn'|'full'} 占用级别
 */
export function getInventorySlotSeverity(used, cap) {
  const safeUsed = Math.max(0, Number(used) || 0);
  const safeCap = Math.max(0, Number(cap) || 0);
  if (safeCap <= 0) return 'ok';
  if (safeUsed >= safeCap) return 'full';
  const free = safeCap - safeUsed;
  if (free <= 8 || safeUsed / safeCap >= 0.85) return 'warn';
  return 'ok';
}

/**
 * 解析执行结果单条物品的状态标签与色彩类型。
 * @param {object} item 执行结果中的单件物品记录
 * @returns {{ label: string, color: string, rowTone: 'ok'|'pending'|'skipped'|'failed' }} 状态徽标配置
 */
export function resolveResultItemBadge(item) {
  if (item?.status === 'ok') {
    const claimStatus = String(item.claimStatus || '').trim();
    if (claimStatus === 'claimed') {
      return { label: '已到账', color: 'success', rowTone: 'ok' };
    }
    if (claimStatus === 'unverified') {
      return { label: '未核验', color: 'warning', rowTone: 'pending' };
    }
    return { label: '未到账', color: 'warning', rowTone: 'pending' };
  }
  if (item?.status === 'skipped') {
    return { label: '跳过', color: 'warning', rowTone: 'skipped' };
  }
  return { label: '失败', color: 'error', rowTone: 'failed' };
}

/**
 * 物品一键归集 5 步标准执行流水线常量定义（与后端 ITEM_TRANSFER_PROGRESS.phase / stepIndex 严格一致）。
 */
export const ITEM_TRANSFER_STEPS = [
  {
    key: 'prepare',
    stepIndex: 0,
    code: '01',
    title: '暂停托管与安全停战',
    description: '暂停参与账号自动托管并安全退出战斗',
  },
  {
    key: 'pre_purchase',
    stepIndex: 1,
    code: '02',
    title: '购买交易行指定 1 铜物品',
    description: '自动扫货买下已指定给接收账号的 1 铜挂单，释放 25 单在售上限',
  },
  {
    key: 'transfer',
    stepIndex: 2,
    code: '03',
    title: '小号定向上架与接收购买',
    description: '小号逐格以 1 铜定向上架九州商会，接收账号即时购买成交',
  },
  {
    key: 'claim',
    stepIndex: 3,
    code: '04',
    title: '自动领取归集物品入包',
    description: '从接收账号九州商会待领取队列一键领入背包',
  },
  {
    key: 'verify',
    stepIndex: 4,
    code: '05',
    title: '核验背包到账与恢复托管',
    description: '核验接收账号背包到账实况并恢复原托管状态',
  },
];

const TRANSFER_PHASE_TO_INDEX = {
  prepare: 0,
  pre_purchase: 1,
  transfer: 2,
  claim: 3,
  verify: 4,
  done: 4,
};

const TRANSFER_STEP_WEIGHTS = [8, 22, 48, 12, 10];

/**
 * 将非负整数进度计数值安全归一化，避免出现 NaN 或负数。
 * @param {unknown} value 原始数值
 * @returns {number} 归一化后的非负整数
 */
function toSafeCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 根据 WebSocket 实时推送的 ITEM_TRANSFER_PROGRESS 载荷与前端上下文，
 * 计算 5 步流水线状态、各步定量副标题、子进度与总体百分比视图模型。
 * 当首帧 WS 尚未到达或 progress.mainAccountId 与当前目标账号不一致时，优雅回退至初始准备态。
 * @param {object|null|undefined} progress 后端 WS 推送的实时进度对象
 * @param {{
 *   mainAccountId?: string|null,
 *   mainLabel?: string,
 *   totalAccounts?: number,
 *   totalRequestedSlots?: number,
 * }} [fallbackContext={}] 前端当前选中的目标账号与待归集上下文
 * @returns {object} 实时进度可视化视图模型
 */
export function buildTransferProgressView(progress, fallbackContext = {}) {
  const fallbackMainId = String(fallbackContext?.mainAccountId || '').trim();
  const fallbackMainLabel = String(fallbackContext?.mainLabel || fallbackMainId || '').trim();
  const fallbackTotalAccounts = toSafeCount(fallbackContext?.totalAccounts);
  const fallbackTotalRequestedSlots = toSafeCount(fallbackContext?.totalRequestedSlots);

  const hasProgress = Boolean(progress && typeof progress === 'object');
  const progressMainId = hasProgress ? String(progress.mainAccountId || '').trim() : '';
  const isMatched = Boolean(
    hasProgress && (!fallbackMainId || !progressMainId || progressMainId === fallbackMainId),
  );

  const rawStats = isMatched && progress.stats && typeof progress.stats === 'object' ? progress.stats : {};
  const stats = {
    preFoundSlots: toSafeCount(rawStats.preFoundSlots),
    preBoughtSlots: toSafeCount(rawStats.preBoughtSlots),
    preBoughtUnits: toSafeCount(rawStats.preBoughtUnits),
    preClaimedSlots: toSafeCount(rawStats.preClaimedSlots),
    prePendingClaimSlots: toSafeCount(rawStats.prePendingClaimSlots),
    preFailedSlots: toSafeCount(rawStats.preFailedSlots),
    totalRequestedSlots: toSafeCount(rawStats.totalRequestedSlots) || fallbackTotalRequestedSlots,
    processedSlots: toSafeCount(rawStats.processedSlots),
    transferredSlots: toSafeCount(rawStats.transferredSlots),
    transferredUnits: toSafeCount(rawStats.transferredUnits),
    skippedSlots: toSafeCount(rawStats.skippedSlots),
    failedSlots: toSafeCount(rawStats.failedSlots),
    claimedAckSlots: toSafeCount(rawStats.claimedAckSlots),
    claimedSlots: toSafeCount(rawStats.claimedSlots),
    currentAccountIndex: toSafeCount(rawStats.currentAccountIndex),
    totalAccounts: toSafeCount(rawStats.totalAccounts) || fallbackTotalAccounts,
    currentAccountLabel: String(rawStats.currentAccountLabel || '').trim(),
    currentItemName: String(rawStats.currentItemName || '').trim(),
  };

  let phase = 'prepare';
  let stepIndex = 0;
  let status = 'running';
  let current = 0;
  let total = fallbackTotalAccounts;
  let message = '正在下发归集任务，准备暂停托管与安全停战…';

  if (isMatched) {
    const rawPhase = typeof progress.phase === 'string' ? progress.phase.trim() : '';
    if (Object.prototype.hasOwnProperty.call(TRANSFER_PHASE_TO_INDEX, rawPhase)) {
      phase = rawPhase;
      stepIndex = TRANSFER_PHASE_TO_INDEX[rawPhase];
    } else if (Number.isFinite(Number(progress.stepIndex))) {
      const clampedIdx = Math.min(4, Math.max(0, Math.floor(Number(progress.stepIndex))));
      stepIndex = clampedIdx;
      phase = ITEM_TRANSFER_STEPS[clampedIdx].key;
    }

    const rawStatus = typeof progress.status === 'string' ? progress.status.trim() : '';
    if (rawStatus === 'error') {
      status = 'error';
    } else if (rawStatus === 'done' || phase === 'done') {
      status = 'done';
    } else {
      status = 'running';
    }

    current = toSafeCount(progress.current);
    total = toSafeCount(progress.total);
    const rawMessage = String(progress.message || '').trim();
    message =
      rawMessage ||
      (status === 'done'
        ? '物品归集流程已全部完成'
        : `${ITEM_TRANSFER_STEPS[stepIndex].title}执行中…`);
  }

  const isDone = status === 'done';
  const isError = status === 'error';

  const stepPercent = isDone
    ? 100
    : total > 0
      ? Math.min(100, Math.max(0, Math.round((current / total) * 100)))
      : 0;

  let overallPercent = 0;
  if (isDone) {
    overallPercent = 100;
  } else {
    let baseWeight = 0;
    for (let i = 0; i < stepIndex; i += 1) {
      baseWeight += TRANSFER_STEP_WEIGHTS[i];
    }
    const activeContribution = Math.round((TRANSFER_STEP_WEIGHTS[stepIndex] * stepPercent) / 100);
    overallPercent = Math.min(99, Math.max(0, baseWeight + activeContribution));
  }

  const preDenominator = Math.max(
    stats.preFoundSlots,
    stats.preBoughtSlots + stats.preFailedSlots,
  );
  const preProcessed = stats.preBoughtSlots + stats.preFailedSlots;
  const transferTotal = stats.totalRequestedSlots || (stepIndex === 2 ? total : 0);
  const transferProcessed = stats.processedSlots || (stepIndex === 2 ? current : 0);

  const steps = ITEM_TRANSFER_STEPS.map((def, idx) => {
    let stepStatus = 'pending';
    if (isDone) {
      stepStatus = 'done';
    } else if (isError) {
      stepStatus = idx < stepIndex ? 'done' : idx === stepIndex ? 'error' : 'pending';
    } else if (idx < stepIndex) {
      stepStatus = 'done';
    } else if (idx === stepIndex) {
      stepStatus = 'active';
    }

    let detail = def.description;
    let counterText = '待执行';

    if (def.key === 'prepare') {
      if (stepStatus === 'done') {
        detail =
          stats.totalAccounts > 0
            ? `已完成 ${stats.totalAccounts} 个参与账号安全停战`
            : '已完成参与账号暂停托管与安全停战';
        counterText = stats.totalAccounts > 0 ? `${stats.totalAccounts} 账号就绪` : '已完成';
      } else if (stepStatus === 'active') {
        if (total > 0) {
          detail = `安全停战 ${current} / ${total} 个账号`;
          counterText = `${current} / ${total}`;
        } else if (stats.totalAccounts > 0) {
          detail = `准备暂停 ${stats.totalAccounts} 个参与账号托管并退出战斗`;
          counterText = `${stats.totalAccounts} 个账号`;
        } else {
          detail = '正在暂停参与账号托管并退出战斗';
          counterText = '准备中';
        }
      } else if (stepStatus === 'error') {
        detail = '暂停托管与安全停战阶段异常';
        counterText = '异常';
      }
    } else if (def.key === 'pre_purchase') {
      if (stepStatus === 'done') {
        if (stats.preFoundSlots === 0 && stats.preBoughtSlots === 0 && stats.preFailedSlots === 0) {
          detail = '交易行无待购的 1 铜指定物品';
          counterText = '0 单跳过';
        } else {
          const parts = [`已购 ${stats.preBoughtSlots} / ${preDenominator} 单`];
          if (stats.preClaimedSlots > 0 || stats.preBoughtSlots > 0) {
            parts.push(`已领 ${stats.preClaimedSlots} 单`);
          }
          if (stats.prePendingClaimSlots > 0) {
            parts.push(`待领 ${stats.prePendingClaimSlots} 单`);
          }
          if (stats.preFailedSlots > 0) {
            parts.push(`失败 ${stats.preFailedSlots} 单`);
          }
          detail = parts.join(' · ');
          counterText = `${stats.preBoughtSlots} / ${preDenominator} 单`;
        }
      } else if (stepStatus === 'active') {
        if (preDenominator > 0) {
          const parts = [`已购 ${stats.preBoughtSlots} / ${preDenominator} 单`];
          if (stats.preClaimedSlots > 0) {
            parts.push(`已领 ${stats.preClaimedSlots} 单`);
          }
          if (stats.preFailedSlots > 0) {
            parts.push(`失败 ${stats.preFailedSlots} 单`);
          }
          detail = parts.join(' · ');
          const isPreClaimSubPhase =
            stepIndex === 1 && total > preDenominator && current > preProcessed;
          if (isPreClaimSubPhase) {
            const claimTarget = Math.max(
              stats.preBoughtSlots,
              stats.preClaimedSlots,
              total - preProcessed,
            );
            const claimedNow = Math.min(
              claimTarget,
              Math.max(stats.preClaimedSlots, current - preProcessed),
            );
            counterText =
              claimTarget > 0
                ? `已领 ${claimedNow} / ${claimTarget} 单`
                : `已领 ${stats.preClaimedSlots} 单`;
          } else {
            counterText = `已购 ${Math.min(stats.preBoughtSlots, preDenominator)} / ${preDenominator} 单`;
          }
        } else if (stepIndex === 1 && total > 0) {
          detail = '正在购买交易行指定给接收账号的 1 铜在售挂单';
          counterText = `${Math.min(current, total)} / ${total} 单`;
        } else {
          detail = '正在检索交易行指定给接收账号的 1 铜在售挂单';
          counterText = '检索中';
        }
      } else if (stepStatus === 'error') {
        detail =
          stats.preBoughtSlots > 0
            ? `前置购买异常中断（已购 ${stats.preBoughtSlots} 单 · 失败 ${stats.preFailedSlots} 单）`
            : '前置 1 铜指定物品购买阶段异常';
        counterText = '异常';
      }
    } else if (def.key === 'transfer') {
      const accountSuffix =
        stats.totalAccounts > 0 && stats.currentAccountIndex > 0
          ? ` · 账号 ${stats.currentAccountIndex}/${stats.totalAccounts}${stats.currentAccountLabel ? `（${stats.currentAccountLabel}）` : ''}`
          : '';
      if (stepStatus === 'done') {
        const doneTotal = transferTotal || transferProcessed;
        detail = `已处理 ${transferProcessed || doneTotal} / ${doneTotal} 格 · 成交 ${stats.transferredSlots} / 跳过 ${stats.skippedSlots} / 失败 ${stats.failedSlots}`;
        counterText = `成交 ${stats.transferredSlots} 格`;
      } else if (stepStatus === 'active') {
        detail = `已处理 ${transferProcessed} / ${transferTotal} 格 · 成交 ${stats.transferredSlots} / 跳过 ${stats.skippedSlots} / 失败 ${stats.failedSlots}${accountSuffix}`;
        counterText = transferTotal > 0 ? `${transferProcessed} / ${transferTotal} 格` : '执行中';
      } else if (stepStatus === 'error') {
        detail = `归集交易异常中断 · 已成交 ${stats.transferredSlots} / 失败 ${stats.failedSlots}`;
        counterText = '异常';
      } else if (transferTotal > 0) {
        detail = `待逐格 1 铜定向上架并由接收账号购买（共 ${transferTotal} 格）`;
        counterText = `${transferTotal} 格待转`;
      }
    } else if (def.key === 'claim') {
      const claimedCount = Math.max(stats.claimedAckSlots, stats.claimedSlots);
      if (stepStatus === 'done') {
        if (claimedCount > 0) {
          detail = `已自动领取 ${claimedCount} 单归集物品入包`;
          counterText = `已领 ${claimedCount} 单`;
        } else if (stats.transferredSlots === 0 && stats.preBoughtSlots === 0) {
          detail = '无待领归集物品，已跳过';
          counterText = '无待领';
        } else {
          detail = '已完成接收账号商会自动领取';
          counterText = '已完成';
        }
      } else if (stepStatus === 'active') {
        if (total > 0) {
          detail = `已领取 ${current} / ${total} 单${stats.claimedAckSlots > 0 ? ` · 回执 ${stats.claimedAckSlots} 单` : ''}`;
          counterText = `${current} / ${total} 单`;
        } else {
          detail = '正在从接收账号商会待领取队列一键领入背包';
          counterText = '领取中';
        }
      } else if (stepStatus === 'error') {
        detail = '自动领取入包阶段异常';
        counterText = '异常';
      }
    } else if (def.key === 'verify') {
      if (stepStatus === 'done') {
        detail = `已核验确认到账 ${stats.claimedSlots} 格 · 原托管状态已恢复`;
        counterText = `到账 ${stats.claimedSlots} 格`;
      } else if (stepStatus === 'active') {
        if (total > 0) {
          detail = `正在核验背包到账并恢复托管（${current} / ${total}）`;
          counterText = `${current} / ${total}`;
        } else {
          detail = '正在比对接收账号背包实况并恢复参与账号托管';
          counterText = '核验中';
        }
      } else if (stepStatus === 'error') {
        detail = '背包到账核验或托管恢复阶段异常';
        counterText = '异常';
      }
    }

    const percent =
      stepStatus === 'done'
        ? 100
        : stepStatus === 'pending'
          ? 0
          : stepPercent;

    return {
      ...def,
      status: stepStatus,
      detail,
      counterText,
      percent,
    };
  });

  const activeStep = steps[stepIndex] || steps[0];

  return {
    isFallback: !isMatched,
    transferId: isMatched ? String(progress.transferId || '') : '',
    mainAccountId: (isMatched ? progressMainId : '') || fallbackMainId,
    mainLabel: (isMatched ? String(progress.mainLabel || '').trim() : '') || fallbackMainLabel,
    phase,
    stepIndex,
    status,
    activeStep,
    message,
    current,
    total,
    stepPercent,
    overallPercent,
    currentAccountIndex: stats.currentAccountIndex,
    totalAccounts: stats.totalAccounts,
    currentAccountLabel: stats.currentAccountLabel,
    currentItemName: stats.currentItemName,
    stats,
    steps,
    updatedAt: isMatched && Number.isFinite(Number(progress.updatedAt)) ? Number(progress.updatedAt) : 0,
  };
}

/**
 * 归整物品归集接口响应，生成结果视图头部状态、前置 1 铜清仓汇总与核心统计摘要。
 * @param {object|null} result `POST /api/accounts/transfer-items` 返回对象
 * @returns {object|null} 结果展示元数据
 */
export function summarizeTransferItemsResult(result) {
  if (!result) return null;
  const totalRequestedSlots = Number(result.totalRequestedSlots) || 0;
  const transferredSlots = Number(result.transferredSlots) || 0;
  const transferredUnits = Number(result.transferredUnits) || 0;
  const claimedSlots = Number(result.claimedSlots) || 0;
  const pendingClaimSlots = Number(result.pendingClaimSlots) || 0;
  const skippedSlots = Number(result.skippedSlots) || 0;
  const failedSlots = Number(result.failedSlots) || 0;
  const copperSpent = Number(result.copperSpent) || 0;
  const claimWarning = String(result.claimWarning || '').trim();
  const accountResults = Array.isArray(result.accountResults) ? result.accountResults : [];

  const rawPre =
    result.prePurchase && typeof result.prePurchase === 'object' ? result.prePurchase : null;
  const preFoundSlots = toSafeCount(rawPre?.foundSlots);
  const preBoughtSlots = toSafeCount(rawPre?.boughtSlots);
  const preBoughtUnits = toSafeCount(rawPre?.boughtUnits);
  const preClaimedSlots = toSafeCount(rawPre?.claimedSlots);
  const prePendingClaimSlots = toSafeCount(rawPre?.pendingClaimSlots);
  const preFailedSlots = toSafeCount(rawPre?.failedSlots);
  const preCopperSpent = toSafeCount(rawPre?.copperSpent);
  const preItems = Array.isArray(rawPre?.items) ? rawPre.items : [];
  const hasPrePurchase = Boolean(
    rawPre && (preFoundSlots > 0 || preBoughtSlots > 0 || preFailedSlots > 0 || preItems.length > 0),
  );

  const hasClaimNotice = Boolean(
    claimWarning || pendingClaimSlots > 0 || prePendingClaimSlots > 0,
  );

  let tone = 'ok';
  let headline = '物品已全部确认到账';

  // 以接收账号背包核验到账数（claimedSlots）为准，而非商会成交数
  if (claimedSlots === 0) {
    tone = 'err';
    headline = transferredSlots > 0 ? '物品已成交但未确认到账' : '物品归集未成功';
  } else if (claimedSlots < totalRequestedSlots) {
    tone = 'warn';
    headline = '物品归集部分完成';
  }

  return {
    totalRequestedSlots,
    transferredSlots,
    transferredUnits,
    claimedSlots,
    pendingClaimSlots,
    skippedSlots,
    failedSlots,
    copperSpent,
    totalCopperSpent: copperSpent + preCopperSpent,
    claimWarning,
    hasClaimNotice,
    accountResults,
    prePurchase: {
      hasPrePurchase,
      foundSlots: preFoundSlots,
      boughtSlots: preBoughtSlots,
      boughtUnits: preBoughtUnits,
      claimedSlots: preClaimedSlots,
      pendingClaimSlots: prePendingClaimSlots,
      failedSlots: preFailedSlots,
      copperSpent: preCopperSpent,
      items: preItems,
    },
    tone,
    headline,
  };
}

/**
 * 根据归集接口响应生成执行完毕后的提示消息：仅当全部所选物品均经背包核验到账时才提示成功。
 * @param {object|null} result `POST /api/accounts/transfer-items` 返回对象
 * @returns {{ type: 'success'|'warning'|'error', text: string }} 提示类型与文案
 */
export function buildTransferToast(result) {
  const total = Number(result?.totalRequestedSlots) || 0;
  const arrived = Number(result?.claimedSlots) || 0;
  const traded = Number(result?.transferredSlots) || 0;
  const accountResults = Array.isArray(result?.accountResults) ? result.accountResults : [];
  const firstReason =
    accountResults
      .flatMap((acc) => (Array.isArray(acc?.items) ? acc.items : []))
      .map((item) => String(item?.reason || '').trim())
      .find(Boolean) ||
    accountResults.map((acc) => String(acc?.reason || '').trim()).find(Boolean) ||
    String(result?.claimWarning || '').trim();
  const reasonText = firstReason ? `（${firstReason}）` : '';
  const preBoughtSlots = toSafeCount(result?.prePurchase?.boughtSlots);
  const preSuffix =
    preBoughtSlots > 0 ? `；前置扫货已买下 ${preBoughtSlots} 单指定 1 铜物品` : '';

  if (arrived === 0) {
    return {
      type: 'error',
      text: traded > 0
        ? `物品归集未确认到账：已成交 ${traded} 格，但接收账号背包未查到${reasonText}${preSuffix}`
        : `物品归集未成功：没有物品到账${reasonText}${preSuffix}`,
    };
  }
  if (arrived < total) {
    return {
      type: 'warning',
      text: `物品归集部分完成：已确认到账 ${arrived}/${total} 格，其余 ${total - arrived} 格未到账${reasonText}${preSuffix}`,
    };
  }
  return {
    type: 'success',
    text: `物品归集完成：${arrived} 格已确认到账接收账号背包${preSuffix}`,
  };
}
