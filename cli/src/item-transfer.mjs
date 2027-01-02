import crypto from 'node:crypto';
import { waitControllerNotBusy } from './gem-synth.mjs';
import { inferItemCategory } from './item-catalog.mjs';

const MAX_OPEN_LISTINGS = 25;
const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const DEFAULT_BATTLE_STOP_TIMEOUT_MS = 2500;
const DEFAULT_BUSY_WAIT_TIMEOUT_MS = 2500;
const DEFAULT_BAG_CAPACITY = 72;
const READ_ONLY_MARKET_ACTIONS = new Set(['inventory', 'mine', 'list', 'offers', 'legacyRecords']);

/** 物品归集固定 7 大分类顺序与中文名称 */
export const ITEM_TRANSFER_CATEGORIES = [
  { key: 'material', label: '打造材料' },
  { key: 'gem', label: '宝石' },
  { key: 'fragment', label: '秘籍残页' },
  { key: 'pet', label: '珍兽用品' },
  { key: 'consumable', label: '消耗道具' },
  { key: 'equip', label: '未绑装备' },
  { key: 'other', label: '其他物品' },
];

const CATEGORY_LABEL_MAP = Object.fromEntries(
  ITEM_TRANSFER_CATEGORIES.map((item) => [item.key, item.label]),
);
const CATEGORY_ORDER_MAP = Object.fromEntries(
  ITEM_TRANSFER_CATEGORIES.map((item, idx) => [item.key, idx]),
);

/** 细分子类中文名称映射 */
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

/** 宝石操作道具关键字（镶嵌、摘除、合成、雕琢、琢刻、熔炼、打孔） */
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

/**
 * 解析物品的细分子类、等级（如 1~8 级棉布/秘银、万灵石、1~9 级宝石及双属性冥晶石）、
 * 小格角标、精简短名称与高价值推荐标记。
 *
 * @param {object} raw 原始物品属性
 * @returns {{
 *   subKind: string,
 *   subKindLabel: string,
 *   tierLevel: number,
 *   subTierLevel: number,
 *   isPiece: boolean,
 *   hasTier: boolean,
 *   tierBadge: string,
 *   shortName: string,
 *   highValue: boolean,
 * }} 结构化分级与展示元数据
 */
export function resolveTransferItemMeta(raw = {}) {
  const name = String(raw?.name || '').trim();
  const category = String(raw?.category || 'other').trim();
  const rawGemLevel = Math.max(0, Math.floor(Number(raw?.gemLevel) || 0));
  const reqLevel = Math.max(1, Math.floor(Number(raw?.reqLevel) || 1));
  const starLevel = Math.max(0, Math.floor(Number(raw?.starLevel) || 0));
  const enhanceLevel = Math.max(0, Math.floor(Number(raw?.enhanceLevel) || 0));
  const quality = Math.max(0, Math.floor(Number(raw?.quality) || 0));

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
        highValue: mainLv >= 2,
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
      highValue: tierLevel >= 2,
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
        highValue: lv >= 2,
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
        highValue: lv >= 2,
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
          highValue: true,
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
        highValue: true,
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
 * 判断错误是否属于服务端「角色存档已更新，请重新登录后重试」会话陈旧提示。
 *
 * @param {unknown} err 捕获的异常对象
 * @returns {boolean} 是否命中角色存档更新错误
 */
function isStaleArchiveError(err) {
  return String(err?.message || '').includes('角色存档已更新');
}

/**
 * 判断账号当前是否处于在线且角色数据已就绪状态。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @returns {boolean} 是否在线且角色已就绪
 */
function isSessionOnlineWithRole(session) {
  return Boolean(
    session &&
      !session._disposed &&
      session.connectionState === 'online' &&
      session.gameClient?.isConnected &&
      session.characterStore?.role?.id != null,
  );
}

/**
 * 构造初始全零的 7 个固定分类统计数组。
 *
 * @returns {Array<{ key: string, label: string, slotCount: number, unitCount: number }>} 固定分类计数数组
 */
function buildEmptyCategories() {
  return ITEM_TRANSFER_CATEGORIES.map((cat) => ({
    key: cat.key,
    label: cat.label,
    slotCount: 0,
    unitCount: 0,
  }));
}

/**
 * 提取角色摘要字段（用于预览中的接收账号与来源账号展示）。
 *
 * @param {object | null | undefined} role CharacterStore.role 对象
 * @returns {object | null} 规范化角色摘要
 */
function buildRoleSummary(role) {
  if (!role || role.id == null) return null;
  return {
    id: Number(role.id),
    nickname: role.nickname || '',
    level: Number(role.level) || 0,
    sect: Number(role.sect) || 0,
    money: Number(role.money ?? role.moneyCopper ?? 0) || 0,
    yuanbao: Number(role.yuanbao) || 0,
  };
}

/**
 * 计算角色当前背包三类栏位（装备/道具/材料）已用格数与容量上限。
 *
 * @param {import('./character-store.mjs').CharacterStore | null | undefined} store 角色状态仓库
 * @returns {{ equipUsed: number, equipCap: number, propUsed: number, propCap: number, matUsed: number, matCap: number }}
 */
function computeInventoryUsage(store) {
  const equipments = Array.isArray(store?.equipments) ? store.equipments : [];
  const bagItems = Array.isArray(store?.bagItems) ? store.bagItems : [];
  const capacity = store?.inventoryCapacity || {};

  const equipUsed = equipments.filter((eq) => eq && !eq.isEquipped).length;
  const equipCap = Number(capacity.equip) > 0 ? Number(capacity.equip) : DEFAULT_BAG_CAPACITY;
  let propUsed = 0;
  let matUsed = 0;
  for (const item of bagItems) {
    if (!item) continue;
    if (Number(item?.itemTmpl?.type) === 2) {
      propUsed += 1;
    } else {
      matUsed += 1;
    }
  }
  const propCap = Number(capacity.prop) > 0 ? Number(capacity.prop) : DEFAULT_BAG_CAPACITY;
  const matCap = Number(capacity.mat) > 0 ? Number(capacity.mat) : DEFAULT_BAG_CAPACITY;

  return {
    equipUsed,
    equipCap,
    propUsed,
    propCap,
    matUsed,
    matCap,
  };
}

/**
 * 安全提取账号配装方案（loadouts 与 pending）中受保护的装备 ID 字符串集合。
 * 同时兼容读取 `bridge.state()?.gearProfile`、`controller?.gearProfile` 以及持久化存储回退。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @returns {Set<string>} 受配装方案保护的装备 ID 集合
 */
function collectProtectedEquipIds(session) {
  const protectedIds = new Set();
  const addProfile = (profile) => {
    if (!profile || typeof profile !== 'object') return false;
    let foundAnyField = false;
    if (profile.loadouts && typeof profile.loadouts === 'object') {
      foundAnyField = true;
      for (const ids of Object.values(profile.loadouts)) {
        if (!Array.isArray(ids)) continue;
        for (const id of ids) {
          if (id != null && id !== '') {
            protectedIds.add(String(id));
          }
        }
      }
    }
    if (Array.isArray(profile.pending)) {
      foundAnyField = true;
      for (const id of profile.pending) {
        if (id != null && id !== '') {
          protectedIds.add(String(id));
        }
      }
    }
    return foundAnyField;
  };

  let loadedFromRuntime = false;
  try {
    if (addProfile(session?.bridge?.state?.()?.gearProfile)) {
      loadedFromRuntime = true;
    }
  } catch {
    // 忽略异常读取
  }
  try {
    if (addProfile(session?.controller?.gearProfile)) {
      loadedFromRuntime = true;
    }
  } catch {
    // 忽略异常读取
  }

  if (!loadedFromRuntime) {
    const roleId = session?.characterStore?.role?.id;
    if (roleId != null && typeof session?.localStorage?.getItem === 'function') {
      try {
        const raw = session.localStorage.getItem(`tl-autopilot-v1:gearProfile:${roleId}`);
        if (raw) {
          addProfile(JSON.parse(raw));
        }
      } catch {
        // 忽略损坏的本地配装缓存
      }
    }
  }

  return protectedIds;
}

/**
 * 提取背包/装备/商会资产实例的精确字符串 ID（优先读取 64 位字符串 exactId，避免大整数精度丢失）。
 *
 * @param {object | null | undefined} obj 外层实体或商会资产对象
 * @param {object | null | undefined} [nested=null] 嵌套实体对象（如 asset.bag / asset.equip）
 * @returns {string} 字符串实例 ID（缺失时返回空串）
 */
function resolveTransferEntityId(obj, nested = null) {
  for (const candidate of [obj?.exactId, nested?.exactId, obj?.id, nested?.id]) {
    if (candidate !== undefined && candidate !== null) {
      const str = String(candidate).trim();
      if (str !== '') return str;
    }
  }
  return '';
}

/**
 * 读取角色铜币余额（兼容 money 与新版 tlbb-v2 moneyCopper 字段）。
 *
 * @param {object | null | undefined} role 角色对象
 * @returns {number} 非负整数铜币余额
 */
function getRoleCopperBalance(role) {
  return Math.max(0, Math.floor(Number(role?.money ?? role?.moneyCopper ?? 0) || 0));
}

/**
 * 提取商会资产（BAG 或 EQUIP）的展示名称。
 *
 * @param {object} asset MARKET_RESPONSE 中的单个资产对象
 * @returns {string} 物品或装备名称
 */
function getMarketAssetName(asset) {
  return String(
    asset?.display?.itemName ??
      asset?.display?.equipName ??
      asset?.display?.name ??
      asset?.display?.itemTmpl?.name ??
      asset?.display?.equipTmpl?.name ??
      asset?.bag?.itemTmpl?.name ??
      asset?.equip?.equipTmpl?.name ??
      asset?.equip?.name ??
      asset?.equipment?.equipTmpl?.name ??
      asset?.equipment?.name ??
      asset?.itemTmpl?.name ??
      '',
  ).trim();
}

/**
 * 未传 mainAccountId 时按固定优先级自动选择默认接收账号：
 * 在线就绪的 main > 任意 main > 任意在线就绪账号 > 首个账号。
 *
 * @param {import('./account-manager.mjs').AccountManager} accountManager 多账号管理器
 * @returns {import('./account-session.mjs').AccountSession | null} 选中的接收账号会话
 */
function selectDefaultMainSession(accountManager) {
  const sessions = Array.from(accountManager.sessions.values());
  if (sessions.length === 0) return null;

  const onlineMain = sessions.find(
    (s) => s.config.roleTag === 'main' && isSessionOnlineWithRole(s),
  );
  if (onlineMain) return onlineMain;

  const anyMain = sessions.find((s) => s.config.roleTag === 'main');
  if (anyMain) return anyMain;

  const anyOnline = sessions.find((s) => isSessionOnlineWithRole(s));
  if (anyOnline) return anyOnline;

  return sessions[0];
}

/**
 * 扫描单个同区服来源账号内存中的未绑定背包物品与未穿戴装备，构造预览项列表。
 *
 * @param {import('./account-session.mjs').AccountSession} session 来源账号会话
 * @returns {object} 来源账号预览对象
 */
function buildSourceAccountPreview(session) {
  const accountId = session.config.id;
  const onlineReady = isSessionOnlineWithRole(session);
  const takeoverActive = Boolean(session.takeoverActive);
  const busy = Boolean(
    session.yuanbaoTransferBusy || session.itemTransferBusy || session.gemSynthBusy || session.recycleBusy,
  );
  const roleSummary = buildRoleSummary(session.characterStore?.role);

  const base = {
    accountId,
    label: session.config.label,
    username: session.config.username || '',
    roleTag: session.config.roleTag,
    serverUrl: session.config.serverUrl,
    connectionState: session.connectionState,
    onlineReady,
    takeoverActive,
    busy,
    roleName: roleSummary?.nickname || '',
    roleLevel: roleSummary?.level || 0,
    roleSect: roleSummary?.sect || 0,
    role: roleSummary,
    eligible: false,
    defaultSelected: false,
    disabledReason: '',
    tradableSlotCount: 0,
    tradableUnitCount: 0,
    lockedSlotCount: 0,
    boundFilteredCount: 0,
    items: [],
  };

  if (takeoverActive) {
    base.disabledReason = '弹窗接管中';
    return base;
  }
  if (!onlineReady) {
    base.disabledReason = session.connectionState === 'online' ? '未加载角色' : '未在线';
    return base;
  }
  if (busy) {
    base.disabledReason = '账号忙碌中';
    return base;
  }

  const store = session.characterStore;
  const items = [];
  let boundFilteredCount = 0;
  let lockedSlotCount = 0;

  // 1. 扫描背包普通物品（BAG）
  const bagItems = Array.isArray(store.bagItems) ? store.bagItems : [];
  for (const bag of bagItems) {
    const bagId = resolveTransferEntityId(bag);
    if (!bag || !bagId) continue;
    const count = Math.floor(Number(bag.count) || 0);
    if (count <= 0) continue;
    if (bag.isBound) {
      boundFilteredCount += 1;
      continue;
    }

    const itemId = Number(bag.itemId ?? bag.itemTmpl?.id ?? 0);
    const gemInfo = store.gemInfos instanceof Map ? store.gemInfos.get(itemId) : null;
    const mergedTmpl = {
      ...(gemInfo || {}),
      ...(bag.itemTmpl || {}),
    };
    const name = String(
      mergedTmpl.name ?? bag.name ?? (itemId ? `物品#${itemId}` : '未知物品'),
    ).trim();
    const rawCategory = inferItemCategory({ ...mergedTmpl, id: itemId, name });
    const category = Object.prototype.hasOwnProperty.call(CATEGORY_LABEL_MAP, rawCategory)
      ? rawCategory
      : 'other';
    const categoryLabel = CATEGORY_LABEL_MAP[category];
    const rawGemLevel = Math.max(0, Math.floor(Number(mergedTmpl.gemLevel) || 0));
    const gemType = String(mergedTmpl.gemType || '').trim();
    const reqLevel = Math.max(1, Math.floor(Number(mergedTmpl.reqLevel) || 1));
    const tierMeta = resolveTransferItemMeta({
      kind: 'BAG',
      name,
      category,
      gemLevel: rawGemLevel,
      reqLevel,
    });
    const gemLevel = category === 'gem' ? Math.max(rawGemLevel, tierMeta.tierLevel) : rawGemLevel;
    let subtitle;
    if (category === 'gem' && gemLevel > 0) {
      const dualPart = tierMeta.subTierLevel > 0 ? ` · ${tierMeta.tierBadge}` : '';
      subtitle = gemType
        ? `${gemLevel}级宝石${dualPart} · ${gemType}`
        : `${gemLevel}级宝石${dualPart}`;
    } else if (category === 'material' && tierMeta.subKind !== 'other_mat') {
      subtitle = tierMeta.tierBadge
        ? `${categoryLabel} · ${tierMeta.subKindLabel} · ${tierMeta.tierBadge}`
        : `${categoryLabel} · ${tierMeta.subKindLabel}`;
    } else if (category === 'fragment') {
      subtitle = `${categoryLabel} · ${tierMeta.subKindLabel}`;
    } else {
      subtitle = `${categoryLabel}${reqLevel > 1 ? ` · ${reqLevel}级` : ''}`;
    }

    items.push({
      uid: `${accountId}:BAG:${bagId}`,
      accountId,
      kind: 'BAG',
      id: bagId,
      itemId,
      name,
      shortName: tierMeta.shortName,
      category,
      categoryLabel,
      subKind: tierMeta.subKind,
      subKindLabel: tierMeta.subKindLabel,
      tierLevel: tierMeta.tierLevel,
      subTierLevel: tierMeta.subTierLevel,
      isPiece: tierMeta.isPiece,
      hasTier: tierMeta.hasTier,
      tierBadge: tierMeta.tierBadge,
      highValue: tierMeta.highValue,
      count,
      reqLevel,
      gemLevel,
      quality: 0,
      enhanceLevel: 0,
      starLevel: 0,
      subtitle,
      tradable: true,
      defaultChecked: category !== 'consumable',
      disabledReason: '',
    });
  }

  // 2. 扫描背包未穿戴装备（EQUIP）
  const protectedEquipIds = collectProtectedEquipIds(session);
  const equipments = Array.isArray(store.equipments) ? store.equipments : [];
  for (const eq of equipments) {
    if (!eq || eq.isEquipped) continue;
    const eqId = resolveTransferEntityId(eq);
    if (!eqId) continue;
    if (eq.isBound) {
      boundFilteredCount += 1;
      continue;
    }

    const itemId = Number(eq.tmplId ?? eq.equipTmpl?.id ?? 0);
    const equipTmpl =
      eq.equipTmpl ||
      (store.allEquipTemplates instanceof Map ? store.allEquipTemplates.get(itemId) : null);
    const name = String(
      equipTmpl?.name ?? eq.name ?? (itemId ? `装备#${itemId}` : '未知装备'),
    ).trim();
    const reqLevel = Math.max(1, Math.floor(Number(equipTmpl?.reqLevel) || 1));
    const quality = Math.max(0, Math.floor(Number(eq.quality || equipTmpl?.qualityBase) || 0));
    const enhanceLevel = Math.max(0, Math.floor(Number(eq.enhanceLevel) || 0));
    const starLevel = Math.max(0, Math.floor(Number(eq.starLevel) || 0));
    const equipMeta = resolveTransferItemMeta({
      kind: 'EQUIP',
      name,
      category: 'equip',
      reqLevel,
      quality,
      enhanceLevel,
      starLevel,
    });

    const subtitleParts = [`${reqLevel}级`];
    if (starLevel > 0) subtitleParts.push(`${starLevel}星`);
    if (enhanceLevel > 0) subtitleParts.push(`强化+${enhanceLevel}`);
    const subtitle = subtitleParts.join(' · ');

    let tradable = true;
    let defaultChecked = true;
    let disabledReason = '';
    if (Boolean(eq.isLocked)) {
      tradable = false;
      defaultChecked = false;
      disabledReason = '装备已加锁';
      lockedSlotCount += 1;
    } else if (
      protectedEquipIds.has(eqId) ||
      (eq.id != null && protectedEquipIds.has(String(eq.id)))
    ) {
      tradable = false;
      defaultChecked = false;
      disabledReason = '配装方案保留';
      lockedSlotCount += 1;
    }

    items.push({
      uid: `${accountId}:EQUIP:${eqId}`,
      accountId,
      kind: 'EQUIP',
      id: eqId,
      itemId,
      name,
      shortName: equipMeta.shortName,
      category: 'equip',
      categoryLabel: CATEGORY_LABEL_MAP.equip,
      subKind: equipMeta.subKind,
      subKindLabel: equipMeta.subKindLabel,
      tierLevel: equipMeta.tierLevel,
      subTierLevel: equipMeta.subTierLevel,
      isPiece: equipMeta.isPiece,
      hasTier: equipMeta.hasTier,
      tierBadge: equipMeta.tierBadge,
      highValue: equipMeta.highValue && tradable,
      count: 1,
      reqLevel,
      gemLevel: 0,
      quality,
      enhanceLevel,
      starLevel,
      subtitle,
      tradable,
      defaultChecked,
      disabledReason,
    });
  }

  items.sort((a, b) => {
    if (a.tradable !== b.tradable) return a.tradable ? -1 : 1;
    const catDiff = (CATEGORY_ORDER_MAP[a.category] ?? 99) - (CATEGORY_ORDER_MAP[b.category] ?? 99);
    if (catDiff !== 0) return catDiff;

    if (a.category === 'material') {
      const subDiff = (SUB_KIND_ORDER_MAP[a.subKind] ?? 99) - (SUB_KIND_ORDER_MAP[b.subKind] ?? 99);
      if (subDiff !== 0) return subDiff;
      if (a.tierLevel !== b.tierLevel) return b.tierLevel - a.tierLevel;
    } else if (a.category === 'gem') {
      if (a.tierLevel !== b.tierLevel) return b.tierLevel - a.tierLevel;
      const subDiff = (SUB_KIND_ORDER_MAP[a.subKind] ?? 99) - (SUB_KIND_ORDER_MAP[b.subKind] ?? 99);
      if (subDiff !== 0) return subDiff;
      if (a.subTierLevel !== b.subTierLevel) return b.subTierLevel - a.subTierLevel;
    } else if (a.category === 'fragment' || a.category === 'pet') {
      const subDiff = (SUB_KIND_ORDER_MAP[a.subKind] ?? 99) - (SUB_KIND_ORDER_MAP[b.subKind] ?? 99);
      if (subDiff !== 0) return subDiff;
      if (a.tierLevel !== b.tierLevel) return b.tierLevel - a.tierLevel;
    }

    if (a.gemLevel !== b.gemLevel) return b.gemLevel - a.gemLevel;
    if (a.starLevel !== b.starLevel) return b.starLevel - a.starLevel;
    if (a.quality !== b.quality) return b.quality - a.quality;
    if (a.reqLevel !== b.reqLevel) return b.reqLevel - a.reqLevel;
    if (a.enhanceLevel !== b.enhanceLevel) return b.enhanceLevel - a.enhanceLevel;
    if (a.itemId !== b.itemId) return a.itemId - b.itemId;
    return a.id.localeCompare(b.id);
  });

  let tradableSlotCount = 0;
  let tradableUnitCount = 0;
  for (const item of items) {
    if (!item.tradable) continue;
    tradableSlotCount += 1;
    tradableUnitCount += item.count;
  }

  base.items = items;
  base.tradableSlotCount = tradableSlotCount;
  base.tradableUnitCount = tradableUnitCount;
  base.lockedSlotCount = lockedSlotCount;
  base.boundFilteredCount = boundFilteredCount;
  base.eligible = tradableSlotCount > 0;
  if (!base.eligible) {
    base.disabledReason = lockedSlotCount > 0 ? '未绑装备均已加锁或保留' : '背包无未绑定物品';
  }

  return base;
}

/**
 * 构建小号未绑定物品一键归集只读预览（纯内存扫描，不发游戏网络请求）。
 *
 * @param {object} params 预览参数
 * @param {import('./account-manager.mjs').AccountManager} params.accountManager 多账号管理器
 * @param {Function} params.normalizeServerUrl 服务端 URL 规范化函数
 * @param {string} [params.mainAccountId] 指定接收账号 ID（省略时按优先级自动挑选）
 * @returns {object} 符合 GET /api/accounts/transfer-items/preview 契约的预览结果
 */
export function buildItemTransferPreview({
  accountManager,
  normalizeServerUrl,
  mainAccountId,
}) {
  const cleanMainId = typeof mainAccountId === 'string' ? mainAccountId.trim() : '';
  const mainSession = cleanMainId
    ? accountManager.requireSession(cleanMainId)
    : selectDefaultMainSession(accountManager);

  if (!mainSession) {
    return {
      ok: true,
      mainAccountId: null,
      mainAccount: null,
      otherServerCount: 0,
      categories: buildEmptyCategories(),
      sourceAccounts: [],
    };
  }

  const isMainOnline = isSessionOnlineWithRole(mainSession);
  const mainServerUrl = normalizeServerUrl(mainSession.config.serverUrl);
  const mainAccount = {
    accountId: mainSession.config.id,
    label: mainSession.config.label,
    roleTag: mainSession.config.roleTag,
    serverUrl: mainSession.config.serverUrl,
    onlineReady: isMainOnline,
    takeoverActive: Boolean(mainSession.takeoverActive),
    busy: Boolean(
      mainSession.yuanbaoTransferBusy ||
        mainSession.itemTransferBusy ||
        mainSession.gemSynthBusy ||
        mainSession.recycleBusy,
    ),
    role: buildRoleSummary(mainSession.characterStore?.role),
    inventoryUsage: computeInventoryUsage(mainSession.characterStore),
  };

  let otherServerCount = 0;
  const sourceAccounts = [];
  for (const session of accountManager.sessions.values()) {
    if (session.config.id === mainSession.config.id) continue;
    if (normalizeServerUrl(session.config.serverUrl) !== mainServerUrl) {
      otherServerCount += 1;
      continue;
    }
    sourceAccounts.push(buildSourceAccountPreview(session));
  }

  sourceAccounts.sort((a, b) => {
    const aIsAlt = a.roleTag === 'alt' ? 1 : 0;
    const bIsAlt = b.roleTag === 'alt' ? 1 : 0;
    if (aIsAlt !== bIsAlt) return bIsAlt - aIsAlt;
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.tradableSlotCount !== b.tradableSlotCount) {
      return b.tradableSlotCount - a.tradableSlotCount;
    }
    if (a.onlineReady !== b.onlineReady) return a.onlineReady ? -1 : 1;
    return 0;
  });

  const hasEligibleAlt = sourceAccounts.some((acc) => acc.eligible && acc.roleTag === 'alt');
  for (const acc of sourceAccounts) {
    acc.defaultSelected = hasEligibleAlt ? Boolean(acc.eligible && acc.roleTag === 'alt') : Boolean(acc.eligible);
  }

  const categories = buildEmptyCategories();
  const categoryByKey = new Map(categories.map((cat) => [cat.key, cat]));
  for (const acc of sourceAccounts) {
    for (const item of acc.items) {
      if (!item.tradable) continue;
      const bucket = categoryByKey.get(item.category) || categoryByKey.get('other');
      if (bucket) {
        bucket.slotCount += 1;
        bucket.unitCount += item.count;
      }
    }
  }

  return {
    ok: true,
    mainAccountId: mainSession.config.id,
    mainAccount,
    otherServerCount,
    categories,
    sourceAccounts,
  };
}

/**
 * 若账号正处于战斗中，发送 COMBAT_STOP 并等待其回到 idle 状态（超时不抛错）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {number} [timeoutMs=2500] 最大等待毫秒
 * @returns {Promise<void>}
 */
function stopBattleAndWaitIdle(session, timeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS) {
  if (!isSessionOnlineWithRole(session)) return Promise.resolve();
  if (session.gameClient.getBattleState().stage === 'idle') return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.gameClient.off('battleState', onBattleState);
      session.gameClient.off('stateChange', onStateChange);
      resolve();
    };
    const onBattleState = (bs) => {
      if ((bs?.stage || 'idle') === 'idle') finish();
    };
    const onStateChange = ({ connectionState }) => {
      if (connectionState !== 'online') finish();
    };
    const timer = setTimeout(finish, Math.max(50, timeoutMs));
    timer.unref?.();

    session.gameClient.on('battleState', onBattleState);
    session.gameClient.on('stateChange', onStateChange);
    try {
      session.gameClient.send('COMBAT_STOP', {});
    } catch {
      finish();
    }
  });
}

/**
 * 针对「角色存档已更新」的账号执行主动重连，等待重新进入游戏并确保退出战斗空闲后再继续商会操作。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {number} [reconnectTimeoutMs=10000] 重连等待超时毫秒
 * @param {number} [battleStopTimeoutMs=2500] 重连后停战等待超时毫秒
 * @returns {Promise<void>}
 */
async function reconnectSessionForFreshArchive(
  session,
  reconnectTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  battleStopTimeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS,
) {
  if (!session || session._disposed) {
    throw new Error('账号会话不可用，无法自动重连');
  }
  if (session.takeoverActive || session.connectionState === 'yielded') {
    throw new Error('账号当前已进入让位或弹窗接管状态，中止自动重连');
  }
  session.controller?.log('物品归集检测到角色存档已更新，正在自动重连刷新会话…', 'warning');
  session.gameClient.disconnect();
  session.gameClient.connect();

  const waitLimitMs = Math.max(3000, Number(reconnectTimeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS);
  await new Promise((resolve, reject) => {
    if (isSessionOnlineWithRole(session)) {
      resolve();
      return;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(poller);
      session.gameClient.off('online', onCheck);
      session.gameClient.off('stateChange', onStateChange);
    };
    const checkAbortedState = (stateName, errText) => {
      if (session._disposed) {
        return '账号会话已销毁，中止重连等待';
      }
      if (session.takeoverActive || stateName === 'yielded') {
        return errText || '账号已进入让位或弹窗接管状态，中止重连等待';
      }
      if (stateName === 'auth_failed') {
        return errText || '自动重连认证失败';
      }
      if (stateName === 'disconnected') {
        return errText || '账号已被主动断开连接，中止重连等待';
      }
      return '';
    };
    const onCheck = () => {
      if (settled) return;
      const abortReason = checkAbortedState(session.connectionState, session.connectionError);
      if (abortReason) {
        settled = true;
        cleanup();
        reject(new Error(abortReason));
        return;
      }
      if (isSessionOnlineWithRole(session)) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    const onStateChange = ({ connectionState, connectionError }) => {
      if (settled) return;
      const abortReason = checkAbortedState(connectionState, connectionError);
      if (abortReason) {
        settled = true;
        cleanup();
        reject(new Error(abortReason));
        return;
      }
      onCheck();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('自动重连刷新角色存档超时，请稍后重试'));
    }, waitLimitMs);
    timer.unref?.();
    const poller = setInterval(onCheck, 25);
    poller.unref?.();

    session.gameClient.on('online', onCheck);
    session.gameClient.on('stateChange', onStateChange);
  });

  await stopBattleAndWaitIdle(session, battleStopTimeoutMs);
}

/**
 * 执行单次 MARKET_COMMAND 发送并等待匹配 acceptedRequestIds 的 MARKET_RESPONSE 或 ERROR 回包。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {object} outgoing 携带 requestId 的商会指令负载
 * @param {Set<string>} acceptedRequestIds 可接受的 requestId 集合（支持只读重试兼容首包迟到响应）
 * @param {number} timeoutMs 单次等待超时毫秒
 * @returns {Promise<object>} 成功的 MARKET_RESPONSE 协议包
 */
function sendMarketCommandAttempt(session, outgoing, acceptedRequestIds, timeoutMs) {
  if (!isSessionOnlineWithRole(session)) {
    return Promise.reject(new Error('账号未在线，无法发送商会指令'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      session.gameClient.off('packet', onPacket);
      session.gameClient.off('stateChange', onStateChange);
    };
    const onPacket = (packet) => {
      if (settled || !packet) return;
      if (packet.type === 'ERROR') {
        const errReqId = packet.requestId ?? packet.data?.requestId;
        if (errReqId == null || !acceptedRequestIds.has(String(errReqId))) return;
        settled = true;
        cleanup();
        reject(new Error(packet.message || `商会指令(${outgoing.action})执行失败`));
        return;
      }
      if (packet.type !== 'MARKET_RESPONSE') return;
      const respReqId = packet.data?.requestId ?? packet.requestId;
      if (respReqId != null) {
        if (!acceptedRequestIds.has(String(respReqId))) return;
      } else if (packet.data?.action != null && packet.data.action !== outgoing.action) {
        return;
      }
      settled = true;
      cleanup();
      if (packet.success === false) {
        reject(new Error(packet.message || `商会指令(${outgoing.action})执行失败`));
      } else {
        resolve(packet);
      }
    };
    const onStateChange = ({ connectionState }) => {
      if (settled || connectionState === 'online') return;
      settled = true;
      cleanup();
      reject(new Error('账号连接已断开'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const timeoutErr = new Error(`商会指令(${outgoing.action})响应超时`);
      timeoutErr.code = 'MARKET_TIMEOUT';
      reject(timeoutErr);
    }, timeoutMs);
    timer.unref?.();

    session.gameClient.on('packet', onPacket);
    session.gameClient.on('stateChange', onStateChange);
    const sent = session.gameClient.send('MARKET_COMMAND', outgoing);
    if (!sent && !settled) {
      settled = true;
      cleanup();
      reject(new Error('发送商会指令失败（连接不可用）'));
    }
  });
}

/**
 * 发送 MARKET_COMMAND 指令并按 requestId 精确等待对应的 MARKET_RESPONSE 回包；
 * 对纯只读幂等查询（如 inventory / mine）支持单次超时自动重试并兼容首包迟到响应。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {object} payload 商会指令负载（无需手动传 requestId）
 * @param {number} [timeoutMs=30000] 单次尝试超时毫秒
 * @returns {Promise<object>} 成功的 MARKET_RESPONSE 协议包
 */
async function sendMarketCommand(session, payload, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  const firstRequestId = String(payload.requestId || crypto.randomUUID());
  const acceptedRequestIds = new Set([firstRequestId]);
  try {
    return await sendMarketCommandAttempt(
      session,
      { ...payload, requestId: firstRequestId },
      acceptedRequestIds,
      timeoutMs,
    );
  } catch (err) {
    if (
      err?.code !== 'MARKET_TIMEOUT' ||
      !READ_ONLY_MARKET_ACTIONS.has(payload?.action) ||
      !isSessionOnlineWithRole(session)
    ) {
      throw err;
    }
    session.controller?.log?.(
      `商会查询(${payload.action})响应较慢，正在自动重试…`,
      'warning',
    );
    const retryRequestId = crypto.randomUUID();
    acceptedRequestIds.add(retryRequestId);
    return await sendMarketCommandAttempt(
      session,
      { ...payload, requestId: retryRequestId },
      acceptedRequestIds,
      timeoutMs,
    );
  }
}

/**
 * 执行单次 ROLE_SYNC 发送并等待 ROLE_SYNC_RESPONSE 或无 ID ERROR 回包。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {number} timeoutMs 单次超时毫秒
 * @returns {Promise<object>} 快照数据（ROLE_SYNC_RESPONSE.data）
 */
function requestRoleSnapshotAttempt(session, timeoutMs) {
  if (!isSessionOnlineWithRole(session)) {
    return Promise.reject(new Error('账号未在线，无法读取背包实况'));
  }
  const roleIdStr = String(session.characterStore.role.id);

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      session.gameClient.off('packet', onPacket);
      session.gameClient.off('stateChange', onStateChange);
    };
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(data);
    };
    const onPacket = (packet) => {
      if (!packet) return;
      if (packet.type === 'ERROR') {
        const errReqId = packet.requestId ?? packet.data?.requestId;
        if (errReqId == null) {
          finish(new Error(packet.message || '读取背包实况失败'));
        }
        return;
      }
      if (packet.type !== 'ROLE_SYNC_RESPONSE') return;
      const rawData = packet.data;
      const snap = rawData?.roleInfo?.role ? rawData.roleInfo : rawData;
      if (packet.success === false) {
        finish(new Error(packet.message || '读取背包实况失败'));
      } else if (
        snap?.role?.id == null ||
        String(snap.role.id) !== roleIdStr ||
        !Array.isArray(snap?.bagItems)
      ) {
        finish(new Error('背包实况快照不完整'));
      } else {
        finish(null, snap);
      }
    };
    const onStateChange = ({ connectionState }) => {
      if (connectionState !== 'online') finish(new Error('账号连接已断开'));
    };
    const timer = setTimeout(() => {
      const timeoutErr = new Error('读取背包实况超时');
      timeoutErr.code = 'ROLE_SYNC_TIMEOUT';
      finish(timeoutErr);
    }, timeoutMs);
    timer.unref?.();

    session.gameClient.on('packet', onPacket);
    session.gameClient.on('stateChange', onStateChange);
    if (!session.gameClient.send('ROLE_SYNC', {})) {
      finish(new Error('发送背包实况查询失败（连接不可用）'));
    }
  });
}

/**
 * 发送 ROLE_SYNC 并等待 ROLE_SYNC_RESPONSE，获取服务端权威的角色全量快照（含背包与装备）；
 * 单次超时且连接仍在线时自动重试一次。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {number} [timeoutMs=30000] 单次尝试超时毫秒
 * @returns {Promise<object>} 快照数据（ROLE_SYNC_RESPONSE.data）
 */
async function requestRoleSnapshot(session, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  try {
    return await requestRoleSnapshotAttempt(session, timeoutMs);
  } catch (err) {
    if (err?.code !== 'ROLE_SYNC_TIMEOUT' || !isSessionOnlineWithRole(session)) {
      throw err;
    }
    session.controller?.log?.('读取背包实况响应较慢，正在自动重试…', 'warning');
    return await requestRoleSnapshotAttempt(session, timeoutMs);
  }
}

/**
 * 生成按物品模板统计持有量时使用的键。
 *
 * @param {string} kind 资产类型（BAG / EQUIP）
 * @param {number} itemId 物品或装备模板 ID
 * @returns {string} 统计键，模板 ID 无效时返回空串
 */
function holdingKey(kind, itemId) {
  const id = Number(itemId) || 0;
  return id > 0 ? `${kind}:${id}` : '';
}

/**
 * 按模板统计角色快照中的背包物品总数量与未穿戴装备件数（含绑定物品，因领取后可能变为绑定）。
 *
 * @param {object} snapshot ROLE_SYNC_RESPONSE.data
 * @returns {Map<string, number>} 统计键 -> 持有数量
 */
function countRoleHoldings(snapshot) {
  const counts = new Map();
  const add = (key, n) => {
    if (key && n > 0) counts.set(key, (counts.get(key) || 0) + n);
  };
  for (const bag of Array.isArray(snapshot?.bagItems) ? snapshot.bagItems : []) {
    add(holdingKey('BAG', bag?.itemId ?? bag?.itemTmpl?.id), Math.floor(Number(bag?.count) || 0));
  }
  for (const eq of Array.isArray(snapshot?.equipments) ? snapshot.equipments : []) {
    if (!eq || eq.isEquipped) continue;
    add(holdingKey('EQUIP', eq.tmplId ?? eq.equipTmpl?.id), 1);
  }
  return counts;
}

/**
 * 读取账号背包实况并按模板统计持有量（命中「角色存档已更新」时自动重连重试一次）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {number} commandTimeoutMs 指令超时毫秒
 * @param {number} battleStopTimeoutMs 重连后停战等待超时毫秒
 * @returns {Promise<Map<string, number>>} 统计键 -> 持有数量
 */
async function fetchRoleHoldings(session, commandTimeoutMs, battleStopTimeoutMs) {
  try {
    return countRoleHoldings(await requestRoleSnapshot(session, commandTimeoutMs));
  } catch (err) {
    if (!isStaleArchiveError(err)) throw err;
    await reconnectSessionForFreshArchive(session, commandTimeoutMs, battleStopTimeoutMs);
    return countRoleHoldings(await requestRoleSnapshot(session, commandTimeoutMs));
  }
}

/**
 * 用归集前后接收账号背包实况的模板数量差，逐项核验已成交物品是否真实到账。
 * 只有背包里确实多出对应数量的条目才标记为 `claimed`；读取失败时标记 `unverified`，其余为 `pending_claim`。
 *
 * @param {Array<object>} okItems 已成交的物品结果列表（会被原地更新 claimStatus / reason）
 * @param {Map<string, number>} before 归集前持有量
 * @param {Map<string, number> | null} after 归集后持有量（读取失败为 null）
 * @returns {number} 核验确认到账的格数
 */
function verifyItemArrival(okItems, before, after) {
  let arrived = 0;
  const remaining = new Map();
  for (const item of okItems) {
    if (!after) {
      item.claimStatus = 'unverified';
      item.reason = '无法读取接收账号背包，未能确认是否到账';
      continue;
    }
    const key = holdingKey(item.kind, item.itemId);
    if (key && !remaining.has(key)) {
      remaining.set(key, Math.max(0, (after.get(key) || 0) - (before.get(key) || 0)));
    }
    const need = item.kind === 'EQUIP' ? 1 : item.transferredCount;
    const left = key ? remaining.get(key) : 0;
    if (need > 0 && left >= need) {
      remaining.set(key, left - need);
      item.claimStatus = 'claimed';
      item.reason = '';
      arrived += 1;
    } else {
      item.claimStatus = 'pending_claim';
      item.reason = '已成交，但接收账号背包中未查到到账';
    }
  }
  return arrived;
}

/**
 * 将商会 inventory 响应中的 assets 数组按 BAG 与 EQUIP 分别建立 ID 索引映射。
 *
 * @param {object} inventoryData MARKET_RESPONSE (inventory) 的 data 对象
 * @returns {{ bagAssetsById: Map<string, object>, equipAssetsById: Map<string, object> }} 索引映射
 */
function indexInventoryAssets(inventoryData) {
  const bagAssetsById = new Map();
  const equipAssetsById = new Map();
  const assets = Array.isArray(inventoryData?.assets) ? inventoryData.assets : [];

  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    if (asset.kind === 'BAG') {
      const bagId = resolveTransferEntityId(asset, asset.bag);
      if (bagId) {
        bagAssetsById.set(bagId, asset);
      }
    } else if (asset.kind === 'EQUIP') {
      const eqId = resolveTransferEntityId(asset, asset.equip || asset.equipment);
      if (eqId) {
        equipAssetsById.set(eqId, asset);
      }
    }
  }

  return { bagAssetsById, equipAssetsById };
}

/**
 * 上架前对单个目标物品执行最新实况复核（存在性、未绑定、未穿戴、未加锁、非配装方案、格子防错挂）。
 *
 * @param {object} reqItem 规范化后的归集请求项
 * @param {object} ctx 实时核验上下文
 * @param {Map<string, object>} ctx.bagAssetsById 最新商会背包 BAG 索引
 * @param {Map<string, object>} ctx.equipAssetsById 最新商会背包 EQUIP 索引
 * @param {import('./account-session.mjs').AccountSession} ctx.altSession 来源账号会话
 * @param {Set<string>} ctx.protectedEquipIds 配装方案受保护装备 ID 集合
 * @returns {{ ok: true, actualCount: number, liveItemId: number, liveName: string } | { ok: false, reason: string }}
 */
function validateLiveTransferItem(
  reqItem,
  { bagAssetsById, equipAssetsById, altSession, protectedEquipIds },
) {
  if (reqItem.kind === 'BAG') {
    const asset = bagAssetsById.get(reqItem.id);
    const liveCount = Math.floor(Number(asset?.bag?.count) || 0);
    if (!asset || !asset.bag || liveCount <= 0) {
      return { ok: false, reason: '物品不存在或已被消耗' };
    }
    if (asset.bag.isBound) {
      return { ok: false, reason: '物品已绑定' };
    }
    const liveItemId = Number(
      asset.bag.itemId ?? asset.display?.itemTmpl?.id ?? asset.bag.itemTmpl?.id ?? 0,
    );
    if (reqItem.itemId > 0 && liveItemId > 0 && liveItemId !== reqItem.itemId) {
      return { ok: false, reason: '背包格子物品已变动，已安全跳过' };
    }
    const actualCount =
      reqItem.requestedCount > 0 ? Math.min(reqItem.requestedCount, liveCount) : liveCount;
    const liveName =
      getMarketAssetName(asset) ||
      reqItem.name ||
      (liveItemId > 0 ? `物品#${liveItemId}` : '未知物品');
    return {
      ok: true,
      actualCount,
      liveItemId: liveItemId || reqItem.itemId,
      liveName,
    };
  }

  // EQUIP 校验（优先使用 inventory 返回的 EQUIP，若服务端 inventory 未返回任何 EQUIP 则回退检查 characterStore.equipments）
  const asset = equipAssetsById.get(reqItem.id);
  const storeEquips = Array.isArray(altSession.characterStore?.equipments)
    ? altSession.characterStore.equipments
    : [];
  const storeEquip =
    storeEquips.find((eq) => eq && resolveTransferEntityId(eq) === reqItem.id) || null;

  if (!asset) {
    if (equipAssetsById.size > 0 || !storeEquip) {
      return { ok: false, reason: '物品不存在或已被消耗' };
    }
  }

  const eqData = asset?.equip || asset?.equipment || null;
  if (Boolean(eqData?.isEquipped || storeEquip?.isEquipped)) {
    return { ok: false, reason: '装备已穿戴' };
  }
  if (Boolean(eqData?.isBound || storeEquip?.isBound)) {
    return { ok: false, reason: '物品已绑定' };
  }
  if (Boolean(storeEquip?.isLocked || eqData?.isLocked)) {
    return { ok: false, reason: '装备已加锁' };
  }
  if (
    protectedEquipIds.has(reqItem.id) ||
    (storeEquip?.id != null && protectedEquipIds.has(String(storeEquip.id))) ||
    (eqData?.id != null && protectedEquipIds.has(String(eqData.id)))
  ) {
    return { ok: false, reason: '配装方案保留' };
  }

  const liveItemId = Number(
    eqData?.tmplId ??
      eqData?.equipTmpl?.id ??
      asset?.display?.equipTmpl?.id ??
      storeEquip?.tmplId ??
      storeEquip?.equipTmpl?.id ??
      0,
  );
  if (reqItem.itemId > 0 && liveItemId > 0 && liveItemId !== reqItem.itemId) {
    return { ok: false, reason: '背包格子物品已变动，已安全跳过' };
  }

  const liveName =
    getMarketAssetName(asset) ||
    String(storeEquip?.equipTmpl?.name ?? storeEquip?.name ?? '').trim() ||
    reqItem.name ||
    (liveItemId > 0 ? `装备#${liveItemId}` : '未知装备');

  return {
    ok: true,
    actualCount: 1,
    liveItemId: liveItemId || reqItem.itemId,
    liveName,
  };
}

/**
 * 从来源账号商会 mine 挂单列表中定位刚刚创建的 1 铜币定向出售挂单 ID。
 *
 * @param {Array<object>} listings mine.listings 列表
 * @param {Set<string>} knownListingIds 创建前已有的挂单 ID 集合
 * @param {{ targetId: number, kind: string, id: string, itemId: number }} criteria 定向交易匹配条件
 * @returns {string | number | null} 匹配到的挂单 ID
 */
function findCreatedItemListingId(listings, knownListingIds, { targetId, kind, id, itemId }) {
  const list = Array.isArray(listings) ? listings : [];
  const candidates = list.filter((item) => {
    if (
      !item ||
      item.id == null ||
      knownListingIds.has(String(item.id)) ||
      item.mode !== 'SALE' ||
      (item.state != null && item.state !== 'OPEN') ||
      Number(item.target_id ?? item.targetId) !== Number(targetId) ||
      Number(item.price) !== 1 ||
      Number(item.currency) !== 1
    ) {
      return false;
    }
    if (Array.isArray(item.assets) && item.assets.length > 0) {
      const hasMatchingKind = item.assets.some((asset) => asset?.kind === kind);
      if (!hasMatchingKind) return false;
    }
    return true;
  });

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].id;

  const exactMatch = candidates.find((item) =>
    Array.isArray(item.assets) &&
    item.assets.some((asset) => {
      if (asset?.kind !== kind) return false;
      const assetId =
        kind === 'BAG'
          ? resolveTransferEntityId(asset, asset.bag)
          : resolveTransferEntityId(asset, asset.equip || asset.equipment);
      if (assetId && assetId === String(id)) return true;
      const assetTmplId =
        kind === 'BAG'
          ? Number(asset.bag?.itemId ?? asset.display?.itemTmpl?.id ?? 0)
          : Number(asset.equip?.tmplId ?? asset.equip?.equipTmpl?.id ?? 0);
      return itemId > 0 && assetTmplId === itemId;
    }),
  );

  return (exactMatch || candidates[0]).id;
}

/**
 * 创建全零的前置 1 铜定向扫货汇总结构。
 *
 * @returns {{
 *   foundSlots: number,
 *   boughtSlots: number,
 *   boughtUnits: number,
 *   claimedSlots: number,
 *   pendingClaimSlots: number,
 *   failedSlots: number,
 *   copperSpent: number,
 *   items: Array<object>,
 * }} 默认前置扫货汇总对象
 */
function createEmptyPrePurchaseSummary() {
  return {
    foundSlots: 0,
    boughtSlots: 0,
    boughtUnits: 0,
    claimedSlots: 0,
    pendingClaimSlots: 0,
    failedSlots: 0,
    copperSpent: 0,
    items: [],
  };
}

/**
 * 构造商会挂单的唯一去重键（按 source 与 id 组合）。
 *
 * @param {object} row 商会挂单记录
 * @returns {string} 去重键
 */
function getMarketListingKey(row) {
  return `${row?.source || 'MARKET'}:${row?.id}`;
}

/**
 * 严格判定一条商会挂单是否属于「指定给接收账号的 1 铜币在售单」（无目标买家的公开 1 铜商品绝不匹配）。
 *
 * @param {object} row 商会挂单记录
 * @param {number} mainRoleId 接收账号角色 ID
 * @param {string} [mainNickname=''] 接收账号角色昵称
 * @returns {boolean} 是否为指定给接收账号的 1 铜在售单
 */
export function isDirectedOneCopperListing(row, mainRoleId, mainNickname = '') {
  if (!row || row.id == null) return false;
  if (row.mode != null && row.mode !== 'SALE') return false;
  if (row.state != null && row.state !== 'OPEN') return false;
  const ownerId = Number(row.owner_id ?? row.ownerId ?? 0);
  if (ownerId === Number(mainRoleId)) return false;
  if (Number(row.price) !== 1 || Number(row.currency) !== 1) return false;

  const rawTargetId = row.target_id ?? row.targetId;
  const targetId = Number(rawTargetId);
  if (rawTargetId != null && rawTargetId !== '' && Number.isFinite(targetId) && targetId > 0) {
    return Number(mainRoleId) > 0 && targetId === Number(mainRoleId);
  }

  const targetNickname = String(
    row.target_nickname ?? row.targetNickname ?? row.target_name ?? row.targetName ?? '',
  ).trim();
  const cleanMainNickname = String(mainNickname || '').trim();
  if (targetNickname && cleanMainNickname) {
    return targetNickname === cleanMainNickname;
  }

  return false;
}

/**
 * 提取商会挂单的展示摘要信息与是否属于直入珍兽栏的纯珍兽挂单标记。
 *
 * @param {object} row 商会挂单记录
 * @returns {{
 *   listingId: string | number,
 *   sellerId: number,
 *   sellerName: string,
 *   kind: string,
 *   name: string,
 *   count: number,
 *   isDirectPet: boolean,
 * }} 规范化挂单摘要
 */
function extractDirectedListingSummary(row) {
  const assets = Array.isArray(row?.assets) ? row.assets : [];
  const firstAsset = assets[0] || null;
  const kind = String(firstAsset?.kind || 'BAG').toUpperCase();
  const name =
    String(
      row?.title ||
        getMarketAssetName(firstAsset) ||
        firstAsset?.pet?.name ||
        `挂单#${row?.id}`,
    ).trim() || `挂单#${row?.id}`;

  let count = Math.floor(Number(row?.quantity) || 0);
  if (!(count > 0)) {
    let sum = 0;
    for (const asset of assets) {
      if (asset?.kind === 'BAG') {
        sum += Math.max(1, Math.floor(Number(asset?.bag?.count) || 1));
      } else {
        sum += 1;
      }
    }
    count = Math.max(1, sum);
  }

  const sellerId = Number(row?.owner_id ?? row?.ownerId ?? 0) || 0;
  const sellerName = String(row?.owner_name ?? row?.ownerName ?? '').trim();
  const isDirectPet =
    assets.length > 0 &&
    assets.every((asset) => String(asset?.kind || '').toUpperCase() === 'PET');

  return {
    listingId: row.id,
    sellerId,
    sellerName,
    kind,
    name,
    count,
    isDirectPet,
  };
}

/**
 * 根据商会 list 响应推导本次扫描的总页数（上限 50 页）。
 *
 * @param {object} data MARKET_RESPONSE (list) 的 data 对象
 * @param {number} itemsLength 当前页返回的记录条数
 * @returns {number} 扫描页数上限（1..50）
 */
function resolveMarketListTotalPages(data, itemsLength) {
  const rawPages = Math.floor(Number(data?.pages) || 0);
  if (rawPages > 0) {
    return Math.min(50, rawPages);
  }
  const rawTotal = Math.floor(Number(data?.total) || 0);
  if (rawTotal > 0 && itemsLength > 0) {
    return Math.min(50, Math.ceil(rawTotal / itemsLength));
  }
  return 1;
}

/**
 * 将单条已实际领入背包的商会待领记录中的资产增量合并到背包基线映射（绝不覆盖或混入未领出项）。
 *
 * @param {Map<string, number>} holdingsMap 模板持有量映射
 * @param {object} claimObj 已成功 claim 的待领记录对象
 */
function applyClaimAssetsToHoldings(holdingsMap, claimObj) {
  if (!(holdingsMap instanceof Map)) return;
  const assets = Array.isArray(claimObj?.assets) ? claimObj.assets : [];
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    if (asset.kind === 'BAG') {
      const key = holdingKey(
        'BAG',
        asset.bag?.itemId ?? asset.display?.itemTmpl?.id ?? asset.bag?.itemTmpl?.id,
      );
      const count = Math.max(1, Math.floor(Number(asset.bag?.count) || 1));
      if (key) holdingsMap.set(key, (holdingsMap.get(key) || 0) + count);
    } else if (asset.kind === 'EQUIP') {
      const key = holdingKey(
        'EQUIP',
        asset.equip?.tmplId ??
          asset.equip?.equipTmpl?.id ??
          asset.display?.equipTmpl?.id ??
          asset.equipment?.tmplId,
      );
      if (key) holdingsMap.set(key, (holdingsMap.get(key) || 0) + 1);
    }
  }
}

/**
 * 跨页读取接收账号当前商会待领列表中的全部待领 ID 集合（支持遇「角色存档已更新」自动重连重试一次）。
 *
 * @param {object} params 查询参数
 * @param {import('./account-session.mjs').AccountSession} params.mainSession 接收账号会话
 * @param {number} params.commandTimeoutMs 单条指令超时毫秒
 * @param {number} params.battleStopTimeoutMs 重连后停战超时毫秒
 * @param {boolean} [params.allowThrow=true] 发生异常时是否向上抛出
 * @returns {Promise<{ claimIds: Set<string>, pageSize: number, ok: boolean }>} 待领 ID 集合与分页大小
 */
async function collectAllMainClaimIds({
  mainSession,
  commandTimeoutMs,
  battleStopTimeoutMs,
  allowThrow = true,
}) {
  const claimIds = new Set();
  let reconnected = false;
  const fetchMinePage = async (page) => {
    try {
      return await sendMarketCommand(mainSession, { action: 'mine', page }, commandTimeoutMs);
    } catch (mineErr) {
      if (!reconnected && isStaleArchiveError(mineErr)) {
        reconnected = true;
        await reconnectSessionForFreshArchive(mainSession, commandTimeoutMs, battleStopTimeoutMs);
        return await sendMarketCommand(mainSession, { action: 'mine', page }, commandTimeoutMs);
      }
      throw mineErr;
    }
  };

  try {
    const firstMine = await fetchMinePage(1);
    const firstPageClaims = Array.isArray(firstMine.data?.claims) ? firstMine.data.claims : [];
    for (const claim of firstPageClaims) {
      if (claim?.id != null) {
        claimIds.add(String(claim.id));
      }
    }
    const claimTotal = Math.floor(Number(firstMine.data?.claimTotal) || 0);
    const pageSize = firstPageClaims.length;
    if (pageSize > 0 && claimTotal > pageSize) {
      const totalPages = Math.min(50, Math.ceil(claimTotal / pageSize));
      for (let page = 2; page <= totalPages; page += 1) {
        const extraMine = await fetchMinePage(page);
        const pageClaims = Array.isArray(extraMine.data?.claims) ? extraMine.data.claims : [];
        if (pageClaims.length === 0) break;
        for (const claim of pageClaims) {
          if (claim?.id != null) {
            claimIds.add(String(claim.id));
          }
        }
      }
    }
    return { claimIds, pageSize, ok: true };
  } catch (err) {
    if (allowThrow) throw err;
    return { claimIds, pageSize: 0, ok: false };
  }
}

/**
 * 按不回退第 1 页的分页策略，领取接收账号商会待领列表中不在排除集内的新增物品待领项；
 * 支持命中「角色存档已更新」自动重连重试一次，单条背包满等领取失败异常隔离并记录失败 ID。
 *
 * @param {object} params 领取参数
 * @param {import('./account-session.mjs').AccountSession} params.mainSession 接收账号会话
 * @param {Set<string>} params.excludeClaimIds 需要跳过的已有或已失败待领 ID 集合
 * @param {number} params.targetCount 本轮预期领取的新增待领单数
 * @param {number} [params.initialPageSize=0] 已知的待领分页大小
 * @param {number} params.commandTimeoutMs 单条指令超时毫秒
 * @param {number} params.battleStopTimeoutMs 重连后停战超时毫秒
 * @param {string} [params.logPrefix='物品归集'] 日志前缀说明
 * @param {(claimAckCount: number, claim: object) => void} [params.onClaimAck] 每成功领取 1 单的回调
 * @returns {Promise<{ claimAckCount: number, firstClaimError: string, failedClaimIds: Set<string>, observedPageSize: number }>}
 */
async function claimNewMainMarketItems({
  mainSession,
  excludeClaimIds,
  targetCount,
  initialPageSize = 0,
  commandTimeoutMs,
  battleStopTimeoutMs,
  logPrefix = '物品归集',
  onClaimAck,
}) {
  let firstClaimError = '';
  let claimAckCount = 0;
  const failedClaimIds = new Set();
  let observedPageSize = initialPageSize > 0 ? initialPageSize : 0;

  if (!(targetCount > 0) || !isSessionOnlineWithRole(mainSession)) {
    return { claimAckCount, firstClaimError, failedClaimIds, observedPageSize };
  }

  const attemptedClaimIds = new Set();
  let claimPhaseReconnected = false;
  const sendMainClaimCommand = async (payload) => {
    try {
      return await sendMarketCommand(mainSession, payload, commandTimeoutMs);
    } catch (err) {
      if (!claimPhaseReconnected && isStaleArchiveError(err)) {
        claimPhaseReconnected = true;
        await reconnectSessionForFreshArchive(mainSession, commandTimeoutMs, battleStopTimeoutMs);
        return await sendMarketCommand(mainSession, payload, commandTimeoutMs);
      }
      throw err;
    }
  };

  const estPageSize = Math.max(1, observedPageSize || 10);
  const maxRounds = Math.max(
    8,
    Math.ceil((excludeClaimIds.size + targetCount) / estPageSize) * 2 + 6,
  );
  let currentPage = 1;

  for (let round = 0; round < maxRounds; round += 1) {
    if (claimAckCount >= targetCount) break;

    let mainMine;
    try {
      mainMine = await sendMainClaimCommand({ action: 'mine', page: currentPage });
    } catch (mineErr) {
      const msg = mineErr?.message || '查询待领取列表失败';
      if (!firstClaimError) firstClaimError = msg;
      mainSession.controller?.log(
        `${logPrefix}后查询接收账号待领取列表失败（${msg}），可稍后在商会手动领取`,
        'warning',
      );
      break;
    }

    const mainClaims = Array.isArray(mainMine.data?.claims) ? mainMine.data.claims : [];
    if (mainClaims.length > observedPageSize) {
      observedPageSize = mainClaims.length;
    }
    const newItemClaims = mainClaims.filter((claim) => {
      if (!claim || claim.id == null) return false;
      const claimKey = String(claim.id);
      if (excludeClaimIds.has(claimKey) || attemptedClaimIds.has(claimKey)) return false;
      return Array.isArray(claim.assets) && claim.assets.length > 0;
    });

    const totalBeforeRound = Math.floor(Number(mainMine.data?.claimTotal) || 0);
    if (newItemClaims.length === 0) {
      if (
        observedPageSize > 0 &&
        mainClaims.length >= observedPageSize &&
        totalBeforeRound > currentPage * observedPageSize
      ) {
        currentPage += 1;
        continue;
      }
      break;
    }

    let succeededInRound = 0;
    for (const claim of newItemClaims) {
      const claimKey = String(claim.id);
      attemptedClaimIds.add(claimKey);
      try {
        await sendMainClaimCommand({ action: 'claim', claimId: claim.id });
        claimAckCount += 1;
        succeededInRound += 1;
        onClaimAck?.(claimAckCount, claim);
      } catch (claimErr) {
        failedClaimIds.add(claimKey);
        const msg = claimErr?.message || '领取失败';
        if (!firstClaimError) firstClaimError = msg;
        mainSession.controller?.log(
          `领取商会物品记录 #${claim.id} 失败（${msg}），将继续领取其余物品`,
          'warning',
        );
      }
    }

    const remainingAfterRound = Math.max(0, totalBeforeRound - succeededInRound);
    if (succeededInRound > 0) {
      // 当前页成功领走记录后，后续页条目会自动向前补位至当前页，保持 currentPage 即可，避免重置回第 1 页重复空扫前序已跳过页
      if (
        currentPage > 1 &&
        observedPageSize > 0 &&
        remainingAfterRound <= (currentPage - 1) * observedPageSize
      ) {
        break;
      }
    } else if (
      observedPageSize > 0 &&
      mainClaims.length >= observedPageSize &&
      remainingAfterRound > currentPage * observedPageSize
    ) {
      // 当前页全为无法领取的待领项（如装备栏已满），翻页继续尝试后续材料/道具栏物品
      currentPage += 1;
    } else {
      break;
    }
  }

  return { claimAckCount, firstClaimError, failedClaimIds, observedPageSize };
}

/**
 * 汇总单个来源账号下各条目的成交、跳过与失败计数及账号级状态。
 *
 * @param {object} accResult 来源账号结果对象
 */
function finalizeAccountResult(accResult) {
  let transferredSlots = 0;
  let transferredUnits = 0;
  let skippedSlots = 0;
  let failedSlots = 0;

  for (const item of accResult.items) {
    if (item.status === 'ok') {
      transferredSlots += 1;
      transferredUnits += item.transferredCount;
    } else if (item.status === 'failed') {
      failedSlots += 1;
    } else {
      skippedSlots += 1;
    }
  }

  accResult.requestedSlots = accResult.items.length;
  accResult.transferredSlots = transferredSlots;
  accResult.transferredUnits = transferredUnits;
  accResult.skippedSlots = skippedSlots;
  accResult.failedSlots = failedSlots;

  if (transferredSlots > 0 && transferredSlots === accResult.items.length) {
    accResult.status = 'ok';
  } else if (transferredSlots > 0) {
    accResult.status = 'partial';
  } else if (failedSlots > 0) {
    accResult.status = 'failed';
  } else {
    accResult.status = 'skipped';
  }
}

/**
 * 小号未绑定物品通过 1 铜币商会定向交易一键归集至目标账号的核心编排函数：
 * 先执行前置扫货清理交易行指定给接收账号的 1 铜在售单并自动入包（释放小号 25 单挂单上限），
 * 再逐格完成小号上架、大号购买、统一领取与背包到账核验，并全程回调实时进度事件。
 *
 * @param {object} params 归集参数
 * @param {import('./account-manager.mjs').AccountManager} params.accountManager 账号管理器实例
 * @param {Function} params.normalizeServerUrl 服务端 URL 规范化函数
 * @param {string} params.mainAccountId 接收物品的目标账号 ID
 * @param {Array<object>} params.items 待归集物品请求列表
 * @param {number} [params.commandTimeoutMs=30000] 单条协议指令超时毫秒
 * @param {number} [params.battleStopTimeoutMs=2500] 停战等待超时毫秒
 * @param {number} [params.busyWaitTimeoutMs=2500] 等待控制器空闲超时毫秒
 * @param {(progress: object) => void} [params.onProgress] 可选实时步骤进度回调
 * @returns {Promise<object>} 完整物品归集汇总结果
 */
export async function executeItemTransfer({
  accountManager,
  normalizeServerUrl,
  mainAccountId,
  items,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  battleStopTimeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS,
  busyWaitTimeoutMs = DEFAULT_BUSY_WAIT_TIMEOUT_MS,
  onProgress,
}) {
  // 1. 校验目标接收账号
  if (!mainAccountId || typeof mainAccountId !== 'string' || !mainAccountId.trim()) {
    throw createHttpError(400, '请指定接收物品的目标账号 mainAccountId');
  }
  const cleanMainId = mainAccountId.trim();
  const mainSession = accountManager.requireSession(cleanMainId);

  if (mainSession.takeoverActive || mainSession.connectionState === 'yielded') {
    throw createHttpError(400, '接收物品的目标账号当前处于弹窗接管或让位状态');
  }
  if (!isSessionOnlineWithRole(mainSession)) {
    throw createHttpError(400, '接收物品的目标账号当前未在线或角色数据尚未加载');
  }
  if (mainSession.gemSynthBusy) {
    throw createHttpError(409, '接收物品的目标账号正在执行合宝石，请稍后再试');
  }
  if (mainSession.recycleBusy) {
    throw createHttpError(409, '接收物品的目标账号正在执行物品回收，请稍后再试');
  }
  if (mainSession.yuanbaoTransferBusy || mainSession.itemTransferBusy) {
    throw createHttpError(409, '接收物品的目标账号正在执行商会归集，请稍后再试');
  }

  // 2. 校验并规范化待归集物品列表（去重并验证涉及账号存在）
  if (!Array.isArray(items) || items.length === 0) {
    throw createHttpError(400, '请至少选择一件待归集的未绑定物品');
  }

  const seenUids = new Set();
  const groupedByAccount = new Map();
  let totalRequestedSlots = 0;

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const accountId = typeof raw.accountId === 'string' ? raw.accountId.trim() : '';
    const kind = typeof raw.kind === 'string' ? raw.kind.trim().toUpperCase() : '';
    const id = raw.id != null ? String(raw.id).trim() : '';
    if (!accountId || accountId === cleanMainId) continue;
    if (kind !== 'BAG' && kind !== 'EQUIP') continue;
    if (!id) continue;

    const uid = `${accountId}:${kind}:${id}`;
    if (seenUids.has(uid)) continue;
    seenUids.add(uid);

    // 确认来源账号存在（不存在抛 404）
    const altSession = accountManager.requireSession(accountId);
    const requestedCount =
      kind === 'EQUIP' ? 1 : Math.max(0, Math.floor(Number(raw.count) || 0));
    const itemId = Math.max(0, Math.floor(Number(raw.itemId) || 0));
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';

    if (!groupedByAccount.has(accountId)) {
      groupedByAccount.set(accountId, {
        session: altSession,
        requests: [],
      });
    }
    groupedByAccount.get(accountId).requests.push({
      uid,
      accountId,
      kind,
      id,
      itemId,
      name,
      requestedCount,
    });
    totalRequestedSlots += 1;
  }

  if (totalRequestedSlots === 0) {
    throw createHttpError(400, '没有可执行的归集物品项');
  }

  // 3. 校验大号铜币（每格物品定向交易至少需要 1 铜币）
  let remainingCopper = getRoleCopperBalance(mainSession.characterStore.role);
  if (remainingCopper < 1) {
    throw createHttpError(400, '接收账号铜币不足（每格物品定向交易需 1 铜币）');
  }

  // 4. 按输入首次出现顺序归组并预筛选可执行来源账号
  const mainServerUrl = normalizeServerUrl(mainSession.config.serverUrl);
  const accountResults = [];
  const accountResultMap = new Map();
  const executableAlts = [];

  for (const [accountId, group] of groupedByAccount.entries()) {
    const altSession = group.session;
    const accResult = {
      accountId,
      label: altSession.config.label,
      roleName: altSession.characterStore.role?.nickname || '',
      status: 'skipped',
      requestedSlots: group.requests.length,
      transferredSlots: 0,
      transferredUnits: 0,
      skippedSlots: 0,
      failedSlots: 0,
      reason: '',
      items: group.requests.map((req) => ({
        uid: req.uid,
        accountId: req.accountId,
        kind: req.kind,
        id: req.id,
        itemId: req.itemId,
        name: req.name,
        requestedCount: req.requestedCount,
        transferredCount: 0,
        status: 'skipped',
        claimStatus: 'none',
        listingId: null,
        reason: '',
      })),
    };
    accountResults.push(accResult);
    accountResultMap.set(accountId, { accResult, group });

    let skipReason = '';
    if (normalizeServerUrl(altSession.config.serverUrl) !== mainServerUrl) {
      skipReason = '与接收账号不在同一区服';
    } else if (altSession.takeoverActive) {
      skipReason = '账号处于弹窗接管中';
    } else if (altSession.connectionState === 'yielded' || !isSessionOnlineWithRole(altSession)) {
      skipReason = '账号未在线';
    } else if (altSession.gemSynthBusy) {
      skipReason = '账号正在执行合宝石';
    } else if (altSession.recycleBusy) {
      skipReason = '账号正在执行物品回收';
    } else if (altSession.yuanbaoTransferBusy || altSession.itemTransferBusy) {
      skipReason = '账号忙碌中';
    }

    if (skipReason) {
      accResult.reason = skipReason;
      for (const itemRes of accResult.items) {
        itemRes.status = 'skipped';
        itemRes.claimStatus = 'none';
        itemRes.transferredCount = 0;
        itemRes.reason = skipReason;
      }
      finalizeAccountResult(accResult);
      continue;
    }

    executableAlts.push(altSession);
  }

  let transferredSlots = 0;
  let transferredUnits = 0;
  let claimedSlots = 0;
  let pendingClaimSlots = 0;
  let skippedSlots = 0;
  let failedSlots = 0;
  let copperSpent = 0;
  let claimWarning = '';
  const prePurchase = createEmptyPrePurchaseSummary();

  if (executableAlts.length === 0) {
    for (const acc of accountResults) {
      skippedSlots += acc.skippedSlots;
      failedSlots += acc.failedSlots;
    }
    return {
      ok: true,
      mainAccountId: cleanMainId,
      totalRequestedSlots,
      transferredSlots,
      transferredUnits,
      claimedSlots,
      pendingClaimSlots,
      skippedSlots,
      failedSlots,
      copperSpent,
      claimWarning,
      prePurchase,
      accountResults,
      accounts: accountManager.listSummaries(),
    };
  }

  // 实时步骤进度追踪上下文（确保每次推送均携带完整契约字段）
  const transferId = crypto.randomUUID();
  const mainLabel = String(mainSession.config.label || '');
  const totalAccounts = executableAlts.length;
  let preSkippedSlots = 0;
  for (const acc of accountResults) {
    preSkippedSlots += acc.skippedSlots;
  }
  let liveSkippedSlots = preSkippedSlots;
  let liveFailedSlots = 0;
  let processedSlots = preSkippedSlots;
  let claimedAckSlots = 0;
  let currentAccountIndex = 0;
  let currentAccountLabel = '';
  let currentItemName = '';
  let lastProgressPhase = 'prepare';
  let lastProgressStepIndex = 0;

  /**
   * 构造并推送一条符合 ITEM_TRANSFER_PROGRESS 契约的实时进度快照。
   *
   * @param {object} frame 当前步骤帧信息
   */
  const emitProgress = ({
    phase,
    stepIndex,
    status = 'running',
    message = '',
    current = 0,
    total = 0,
  }) => {
    lastProgressPhase = phase;
    lastProgressStepIndex = stepIndex;
    if (typeof onProgress !== 'function') return;
    try {
      onProgress({
        transferId,
        mainAccountId: cleanMainId,
        mainLabel,
        phase,
        stepIndex,
        status,
        message,
        current: Math.max(0, Math.floor(Number(current) || 0)),
        total: Math.max(0, Math.floor(Number(total) || 0)),
        stats: {
          preFoundSlots: prePurchase.foundSlots,
          preBoughtSlots: prePurchase.boughtSlots,
          preBoughtUnits: prePurchase.boughtUnits,
          preClaimedSlots: prePurchase.claimedSlots,
          prePendingClaimSlots: prePurchase.pendingClaimSlots,
          preFailedSlots: prePurchase.failedSlots,
          totalRequestedSlots,
          processedSlots,
          transferredSlots,
          transferredUnits,
          skippedSlots: liveSkippedSlots,
          failedSlots: liveFailedSlots,
          claimedAckSlots,
          claimedSlots,
          currentAccountIndex,
          totalAccounts,
          currentAccountLabel,
          currentItemName,
        },
        updatedAt: Date.now(),
      });
    } catch {
      // 进度回调异常不中断主归集流程
    }
  };

  // 5. 挂起托管并安全停战（标记 itemTransferBusy 屏蔽看门狗与存档更新自重连，finally 保证恢复）
  const participants = [mainSession, ...executableAlts];
  const savedAutopilotStates = new Map();
  for (const session of participants) {
    session.setItemTransferBusy?.(true);
    const wasEnabled = Boolean(session.controller?.enabled);
    savedAutopilotStates.set(session.config.id, wasEnabled);
    if (wasEnabled) {
      session.controller.pause('正在执行物品归集', false);
    }
  }

  const okItems = [];
  let succeeded = false;

  try {
    // 阶段 0 (prepare, stepIndex: 0)：暂停托管并等待参与账号进入空闲状态
    emitProgress({
      phase: 'prepare',
      stepIndex: 0,
      status: 'running',
      message: `正在暂停 ${participants.length} 个账号托管并等待停战就绪…`,
      current: 0,
      total: participants.length,
    });

    let preparedCount = 0;
    await Promise.all(
      participants.map(async (session) => {
        await waitControllerNotBusy(session, busyWaitTimeoutMs);
        await stopBattleAndWaitIdle(session, battleStopTimeoutMs);
        preparedCount += 1;
        emitProgress({
          phase: 'prepare',
          stepIndex: 0,
          status: 'running',
          message: `已就绪 ${preparedCount}/${participants.length} 个参与账号（${session.config.label}）`,
          current: preparedCount,
          total: participants.length,
        });
      }),
    );

    // 采集归集前大号原有的历史待领取 ID 集合（支持跨页采集，遇「角色存档已更新」自动重连重试一次）
    const initialClaimsSnapshot = await collectAllMainClaimIds({
      mainSession,
      commandTimeoutMs,
      battleStopTimeoutMs,
      allowThrow: true,
    });
    const initialHistoricalClaimIds = initialClaimsSnapshot.claimIds;
    let observedMainClaimPageSize = initialClaimsSnapshot.pageSize;

    const mainRoleId = Number(mainSession.characterStore.role.id);
    const mainNickname = String(mainSession.characterStore.role?.nickname || '').trim();
    remainingCopper = getRoleCopperBalance(mainSession.characterStore.role);

    // 阶段 1 (pre_purchase, stepIndex: 1)：全商会扫描并购买所有指定给接收账号的 1 铜物品，随后自动领取入包
    emitProgress({
      phase: 'pre_purchase',
      stepIndex: 1,
      status: 'running',
      message: '正在扫描交易行中指定给接收账号的 1 铜物品…',
      current: 0,
      total: 0,
    });

    const attemptedDirectedKeys = new Set();
    let preListReconnected = false;
    let preBuyReconnected = false;

    /**
     * 发送大号商会 list 查询（遇存档更新重连重试一次；其他异常降级返回 null 绝不中断归集）。
     *
     * @param {number} page 页码（1-based）
     * @returns {Promise<object | null>} MARKET_RESPONSE 或 null
     */
    const fetchDirectedListPage = async (page) => {
      const listPayload = {
        action: 'list',
        mode: 'SALE',
        category: 'all',
        subcategory: '',
        keyword: '',
        currency: 1,
        sort: 'newest',
        suitable: false,
        species: '',
        form: '',
        pet_sex: '',
        minRoot: '',
        minSkills: '',
        minExt: '',
        minInt: '',
        minHp: '',
        minDef: '',
        skill: '',
        breedable: false,
        slot: '',
        minLevel: '',
        maxLevel: '',
        minPrice: '1',
        maxPrice: '1',
        minQuality: '',
        page,
      };
      try {
        try {
          return await sendMarketCommand(mainSession, listPayload, commandTimeoutMs);
        } catch (firstListErr) {
          if (!preListReconnected && isStaleArchiveError(firstListErr)) {
            preListReconnected = true;
            await reconnectSessionForFreshArchive(
              mainSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
            );
            return await sendMarketCommand(mainSession, listPayload, commandTimeoutMs);
          }
          throw firstListErr;
        }
      } catch (listErr) {
        mainSession.controller?.log(
          `前置扫描交易行第 ${page} 页失败（${listErr?.message || '未知错误'}），已跳过并继续归集`,
          'warning',
        );
        return null;
      }
    };

    /**
     * 由接收账号购入单条指定 1 铜挂单（兼容普通与 LEGACY 挂单，遇存档更新重连重试一次）。
     *
     * @param {object} row 挂单记录
     * @returns {Promise<{ ok: boolean, summary: object, reason: string }>} 单条购买结果
     */
    const purchaseDirectedOneCopperListing = async (row) => {
      const summary = extractDirectedListingSummary(row);
      currentItemName = `${summary.name}×${summary.count}`;

      if (remainingCopper < 1) {
        const reason = '接收账号铜币不足 1 铜';
        prePurchase.failedSlots += 1;
        prePurchase.items.push({
          listingId: summary.listingId,
          sellerId: summary.sellerId,
          sellerName: summary.sellerName,
          kind: summary.kind,
          name: summary.name,
          count: summary.count,
          status: 'failed',
          reason,
        });
        return { ok: false, summary, reason };
      }

      if (!isSessionOnlineWithRole(mainSession)) {
        const reason = '接收账号连接已断开';
        prePurchase.failedSlots += 1;
        prePurchase.items.push({
          listingId: summary.listingId,
          sellerId: summary.sellerId,
          sellerName: summary.sellerName,
          kind: summary.kind,
          name: summary.name,
          count: summary.count,
          status: 'failed',
          reason,
        });
        return { ok: false, summary, reason };
      }

      const buyAction = row.source === 'LEGACY' ? 'legacyBuy' : 'buy';
      const buyPayload = {
        action: buyAction,
        listingId: row.id,
        legacyId: row.id,
        price: 1,
        currency: 1,
      };
      try {
        let buyRes;
        try {
          buyRes = await sendMarketCommand(mainSession, buyPayload, commandTimeoutMs);
        } catch (firstBuyErr) {
          if (!preBuyReconnected && isStaleArchiveError(firstBuyErr)) {
            preBuyReconnected = true;
            await reconnectSessionForFreshArchive(
              mainSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
            );
            buyRes = await sendMarketCommand(mainSession, buyPayload, commandTimeoutMs);
          } else {
            throw firstBuyErr;
          }
        }

        const roleAfterBuy = buyRes?.data?.roleInfo?.role ?? buyRes?.data?.role;
        const moneyAfterBuy = roleAfterBuy?.money ?? roleAfterBuy?.moneyCopper;
        if (moneyAfterBuy != null) {
          remainingCopper = Math.max(0, Math.floor(Number(moneyAfterBuy) || 0));
        } else {
          remainingCopper = Math.max(0, remainingCopper - 1);
        }

        prePurchase.boughtSlots += 1;
        prePurchase.boughtUnits += summary.count;
        prePurchase.copperSpent += 1;
        prePurchase.items.push({
          listingId: summary.listingId,
          sellerId: summary.sellerId,
          sellerName: summary.sellerName,
          kind: summary.kind,
          name: summary.name,
          count: summary.count,
          status: 'ok',
          reason: '',
        });
        return { ok: true, summary, reason: '' };
      } catch (buyErr) {
        const reason = buyErr?.message || '购买前置 1 铜定向挂单失败';
        prePurchase.failedSlots += 1;
        prePurchase.items.push({
          listingId: summary.listingId,
          sellerId: summary.sellerId,
          sellerName: summary.sellerName,
          kind: summary.kind,
          name: summary.name,
          count: summary.count,
          status: 'failed',
          reason,
        });
        mainSession.controller?.log(
          `前置购买 1 铜定向挂单 #${row.id}（${summary.name}）失败（${reason}），将继续购买其余挂单`,
          'warning',
        );
        return { ok: false, summary, reason };
      }
    };

    let expectedPreClaims = 0;
    let directPetBoughtCount = 0;
    let preProcessedCount = 0;
    let listScanIncomplete = false;

    /**
     * 依次购入一批前置候选 1 铜定向挂单，并以单调进度（前半程占总工作量 1/2）实时推送进度。
     *
     * @param {Array<object>} candidates 待购候选挂单列表
     * @returns {Promise<number>} 本批成功购入的单数
     */
    const processPrePurchaseCandidates = async (candidates) => {
      if (!Array.isArray(candidates) || candidates.length === 0) return 0;
      prePurchase.foundSlots += candidates.length;
      emitProgress({
        phase: 'pre_purchase',
        stepIndex: 1,
        status: 'running',
        message: `发现 ${prePurchase.foundSlots} 单指定给接收账号的 1 铜物品，开始依次购入…`,
        current: preProcessedCount,
        total: prePurchase.foundSlots * 2,
      });

      let boughtCount = 0;
      for (const row of candidates) {
        const key = getMarketListingKey(row);
        if (attemptedDirectedKeys.has(key)) continue;
        attemptedDirectedKeys.add(key);

        const buyOutcome = await purchaseDirectedOneCopperListing(row);
        preProcessedCount += 1;
        if (buyOutcome.ok) {
          boughtCount += 1;
          if (buyOutcome.summary.isDirectPet) {
            directPetBoughtCount += 1;
            prePurchase.claimedSlots = directPetBoughtCount;
          } else {
            expectedPreClaims += 1;
          }
        }
        emitProgress({
          phase: 'pre_purchase',
          stepIndex: 1,
          status: 'running',
          message: buyOutcome.ok
            ? `已前置购入 (${preProcessedCount}/${prePurchase.foundSlots})：${buyOutcome.summary.name}×${buyOutcome.summary.count}`
            : `前置购入失败 (${preProcessedCount}/${prePurchase.foundSlots})：${buyOutcome.summary.name}（${buyOutcome.reason}）`,
          current: preProcessedCount,
          total: prePurchase.foundSlots * 2,
        });
      }
      return boughtCount;
    };

    for (let scanRound = 1; scanRound <= 3; scanRound += 1) {
      if (!isSessionOnlineWithRole(mainSession)) break;

      const roundCandidates = [];
      const seenInRound = new Set();
      let roundTotalPages = 1;
      let scanFailed = false;

      for (let page = 1; page <= roundTotalPages; page += 1) {
        const listRes = await fetchDirectedListPage(page);
        if (!listRes) {
          scanFailed = true;
          listScanIncomplete = true;
          break;
        }
        const pageItems = Array.isArray(listRes.data?.items) ? listRes.data.items : [];
        if (page === 1) {
          roundTotalPages = resolveMarketListTotalPages(listRes.data, pageItems.length);
          if (roundTotalPages >= 50) {
            listScanIncomplete = true;
          }
        }
        if (page > 1 && pageItems.length === 0) break;

        for (const row of pageItems) {
          if (!isDirectedOneCopperListing(row, mainRoleId, mainNickname)) continue;
          const key = getMarketListingKey(row);
          if (attemptedDirectedKeys.has(key) || seenInRound.has(key)) continue;
          seenInRound.add(key);
          roundCandidates.push(row);
        }
      }

      if (roundCandidates.length > 0) {
        const boughtInRound = await processPrePurchaseCandidates(roundCandidates);
        if (scanFailed || !(roundTotalPages > 1 && boughtInRound > 0 && remainingCopper >= 1)) {
          break;
        }
      } else {
        break;
      }
    }

    // 当全商会 list 扫描降级失败或触及 50 页上限时，前移至阶段 1 兜底扫描可执行小号的 mine 在售列表并统一购入，避免阶段 2 串账
    if (listScanIncomplete && isSessionOnlineWithRole(mainSession)) {
      const fallbackCandidates = [];
      const seenFallbackKeys = new Set();
      for (const altSession of executableAlts) {
        if (!isSessionOnlineWithRole(altSession)) continue;
        let altMineForFallback = null;
        try {
          try {
            altMineForFallback = await sendMarketCommand(
              altSession,
              { action: 'mine', page: 1 },
              commandTimeoutMs,
            );
          } catch (firstAltMineErr) {
            if (!isStaleArchiveError(firstAltMineErr)) {
              throw firstAltMineErr;
            }
            await reconnectSessionForFreshArchive(
              altSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
            );
            altMineForFallback = await sendMarketCommand(
              altSession,
              { action: 'mine', page: 1 },
              commandTimeoutMs,
            );
          }
        } catch {
          continue;
        }
        const altListings = Array.isArray(altMineForFallback?.data?.listings)
          ? altMineForFallback.data.listings
          : [];
        for (const row of altListings) {
          if (!isDirectedOneCopperListing(row, mainRoleId, mainNickname)) continue;
          const key = getMarketListingKey(row);
          if (attemptedDirectedKeys.has(key) || seenFallbackKeys.has(key)) continue;
          seenFallbackKeys.add(key);
          fallbackCandidates.push(row);
        }
      }
      if (fallbackCandidates.length > 0) {
        await processPrePurchaseCandidates(fallbackCandidates);
      }
    }

    // 前置购买物品自动领取入包（仅领取不在 initialHistoricalClaimIds 中的新增待领项；进度从 preProcessedCount 单调推进至 preTotalSteps）
    const unclaimedPreClaimIds = new Set();
    let preClaimAckCount = 0;
    const preTotalSteps = preProcessedCount + expectedPreClaims;
    if (expectedPreClaims > 0 && isSessionOnlineWithRole(mainSession)) {
      emitProgress({
        phase: 'pre_purchase',
        stepIndex: 1,
        status: 'running',
        message: `正在领取前置购入的 ${expectedPreClaims} 单物品入包…`,
        current: preProcessedCount,
        total: preTotalSteps,
      });

      const preClaimResult = await claimNewMainMarketItems({
        mainSession,
        excludeClaimIds: initialHistoricalClaimIds,
        targetCount: expectedPreClaims,
        initialPageSize: observedMainClaimPageSize,
        commandTimeoutMs,
        battleStopTimeoutMs,
        logPrefix: '前置清理',
        onClaimAck: (ackCount) => {
          preClaimAckCount = ackCount;
          prePurchase.claimedSlots = preClaimAckCount + directPetBoughtCount;
          prePurchase.pendingClaimSlots = Math.max(0, expectedPreClaims - preClaimAckCount);
          emitProgress({
            phase: 'pre_purchase',
            stepIndex: 1,
            status: 'running',
            message: `正在领取前置购入物品 (${ackCount}/${expectedPreClaims})…`,
            current: preProcessedCount + ackCount,
            total: preTotalSteps,
          });
        },
      });
      preClaimAckCount = preClaimResult.claimAckCount;
      observedMainClaimPageSize = Math.max(
        observedMainClaimPageSize,
        preClaimResult.observedPageSize,
      );
      for (const failedId of preClaimResult.failedClaimIds) {
        unclaimedPreClaimIds.add(failedId);
      }

      // 若前置领取因异常提前结束而未覆盖全部预期待领单，跨页补扫现存待领 ID 并纳入隔离集，防止阶段 3 正式归集误领串账
      if (
        preClaimAckCount + unclaimedPreClaimIds.size < expectedPreClaims &&
        isSessionOnlineWithRole(mainSession)
      ) {
        const rescanSnapshot = await collectAllMainClaimIds({
          mainSession,
          commandTimeoutMs,
          battleStopTimeoutMs,
          allowThrow: false,
        });
        if (rescanSnapshot.ok) {
          observedMainClaimPageSize = Math.max(
            observedMainClaimPageSize,
            rescanSnapshot.pageSize,
          );
          for (const claimId of rescanSnapshot.claimIds) {
            if (!initialHistoricalClaimIds.has(claimId)) {
              unclaimedPreClaimIds.add(claimId);
            }
          }
        }
      }
    }

    prePurchase.claimedSlots = preClaimAckCount + directPetBoughtCount;
    prePurchase.pendingClaimSlots = Math.max(0, expectedPreClaims - preClaimAckCount);
    currentItemName = '';

    emitProgress({
      phase: 'pre_purchase',
      stepIndex: 1,
      status: 'running',
      message:
        prePurchase.foundSlots > 0
          ? `前置清理完成：发现 ${prePurchase.foundSlots} 单，购入 ${prePurchase.boughtSlots} 单，已入包 ${prePurchase.claimedSlots} 单`
          : '交易行未发现待清理的 1 铜定向挂单',
      current: preTotalSteps,
      total: preTotalSteps,
    });

    // 拍摄正式归集基线（隔离前置购买与正式归集，保证步骤 5 背包核验零串账）
    const knownMainClaimIds = new Set([...initialHistoricalClaimIds, ...unclaimedPreClaimIds]);

    let mainHoldingsBefore;
    try {
      mainHoldingsBefore = await fetchRoleHoldings(
        mainSession,
        commandTimeoutMs,
        battleStopTimeoutMs,
      );
    } catch (syncErr) {
      throw createHttpError(
        502,
        `读取接收账号背包实况失败（${syncErr?.message || '未知错误'}），已中止归集`,
      );
    }
    if (prePurchase.boughtSlots === 0) {
      remainingCopper = getRoleCopperBalance(mainSession.characterStore.role);
    }

    // 阶段 2 (transfer, stepIndex: 2)：逐个来源账号、逐格执行「1 铜币定向上架 -> 大号定向购买」
    emitProgress({
      phase: 'transfer',
      stepIndex: 2,
      status: 'running',
      message: `开始归集 ${totalAccounts} 个来源账号共 ${totalRequestedSlots} 格物品…`,
      current: processedSlots,
      total: totalRequestedSlots,
    });

    for (let altIdx = 0; altIdx < executableAlts.length; altIdx += 1) {
      const altSession = executableAlts[altIdx];
      const accountId = altSession.config.id;
      const { accResult, group } = accountResultMap.get(accountId);
      accResult.roleName = altSession.characterStore.role?.nickname || accResult.roleName;
      currentAccountIndex = altIdx + 1;
      currentAccountLabel = altSession.config.label;
      currentItemName = '';

      emitProgress({
        phase: 'transfer',
        stepIndex: 2,
        status: 'running',
        message: `正在处理来源账号 (${currentAccountIndex}/${totalAccounts})：${currentAccountLabel}`,
        current: processedSlots,
        total: totalRequestedSlots,
      });

      if (!isSessionOnlineWithRole(altSession)) {
        accResult.reason = '账号未在线';
        for (const itemRes of accResult.items) {
          itemRes.status = 'skipped';
          itemRes.claimStatus = 'none';
          itemRes.reason = '账号未在线';
        }
        finalizeAccountResult(accResult);
        liveSkippedSlots += accResult.skippedSlots;
        processedSlots += accResult.items.length;
        emitProgress({
          phase: 'transfer',
          stepIndex: 2,
          status: 'running',
          message: `来源账号 ${currentAccountLabel} 已离线，已跳过 ${accResult.items.length} 格`,
          current: processedSlots,
          total: totalRequestedSlots,
        });
        continue;
      }

      const fetchAltMarketBaseline = async () => {
        const invRes = await sendMarketCommand(
          altSession,
          { action: 'inventory' },
          commandTimeoutMs,
        );
        const mineRes = await sendMarketCommand(
          altSession,
          { action: 'mine', page: 1 },
          commandTimeoutMs,
        );
        return { invRes, mineRes };
      };

      let altInvRes;
      let altMineRes;
      try {
        try {
          const baseline = await fetchAltMarketBaseline();
          altInvRes = baseline.invRes;
          altMineRes = baseline.mineRes;
        } catch (firstBaseErr) {
          if (!isStaleArchiveError(firstBaseErr)) {
            throw firstBaseErr;
          }
          await reconnectSessionForFreshArchive(altSession, commandTimeoutMs, battleStopTimeoutMs);
          const baseline = await fetchAltMarketBaseline();
          altInvRes = baseline.invRes;
          altMineRes = baseline.mineRes;
        }
      } catch (baseErr) {
        const errMsg = baseErr?.message || '查询来源账号商会信息失败';
        accResult.reason = errMsg;
        for (const itemRes of accResult.items) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = errMsg;
        }
        finalizeAccountResult(accResult);
        liveFailedSlots += accResult.failedSlots;
        processedSlots += accResult.items.length;
        emitProgress({
          phase: 'transfer',
          stepIndex: 2,
          status: 'running',
          message: `查询 ${currentAccountLabel} 商会信息失败：${errMsg}`,
          current: processedSlots,
          total: totalRequestedSlots,
        });
        continue;
      }

      const existingAltListings = Array.isArray(altMineRes.data?.listings)
        ? altMineRes.data.listings
        : [];
      const knownAltListingIds = new Set(
        existingAltListings
          .filter((item) => item?.id != null)
          .map((item) => String(item.id)),
      );
      const knownAltClaimIds = new Set(
        (Array.isArray(altMineRes.data?.claims) ? altMineRes.data.claims : [])
          .filter((claim) => claim?.id != null)
          .map((claim) => String(claim.id)),
      );
      let openListingCount = existingAltListings.filter(
        (item) => item && (item.state == null || item.state === 'OPEN'),
      ).length;

      // 兜底检查小号在售列表中是否仍存在阶段 1 未覆盖的新增 1 铜定向挂单；
      // 补买前先快照大号现存全部待领 ID（含前序小号已成交未领的正式单），确保仅领取本次补买单且只增量修正已成功领入背包的基线
      const stragglerListings = existingAltListings.filter(
        (item) =>
          isDirectedOneCopperListing(item, mainRoleId, mainNickname) &&
          !attemptedDirectedKeys.has(getMarketListingKey(item)),
      );
      if (stragglerListings.length > 0) {
        const claimsBeforeStraggler = isSessionOnlineWithRole(mainSession)
          ? await collectAllMainClaimIds({
              mainSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
              allowThrow: false,
            })
          : { claimIds: new Set(), pageSize: 0, ok: false };

        prePurchase.foundSlots += stragglerListings.length;
        let stragglerExpectedClaims = 0;

        for (const row of stragglerListings) {
          const key = getMarketListingKey(row);
          if (attemptedDirectedKeys.has(key)) continue;
          attemptedDirectedKeys.add(key);

          const buyOutcome = await purchaseDirectedOneCopperListing(row);
          if (buyOutcome.ok) {
            openListingCount = Math.max(0, openListingCount - 1);
            if (buyOutcome.summary.isDirectPet) {
              prePurchase.claimedSlots += 1;
            } else {
              stragglerExpectedClaims += 1;
            }
          }
        }

        let stragglerClaimAckCount = 0;
        if (stragglerExpectedClaims > 0) {
          if (claimsBeforeStraggler.ok && isSessionOnlineWithRole(mainSession)) {
            const stragglerExcludeIds = new Set([
              ...knownMainClaimIds,
              ...claimsBeforeStraggler.claimIds,
            ]);
            const stragglerClaimRes = await claimNewMainMarketItems({
              mainSession,
              excludeClaimIds: stragglerExcludeIds,
              targetCount: stragglerExpectedClaims,
              initialPageSize: Math.max(
                observedMainClaimPageSize,
                claimsBeforeStraggler.pageSize,
              ),
              commandTimeoutMs,
              battleStopTimeoutMs,
              logPrefix: '补买清理',
              onClaimAck: (_ackCount, claimedObj) => {
                // 仅将实际领取成功的补买待领资产增量合入 mainHoldingsBefore，绝不重刷覆盖或混入未领出项
                applyClaimAssetsToHoldings(mainHoldingsBefore, claimedObj);
              },
            });
            stragglerClaimAckCount = stragglerClaimRes.claimAckCount;
            observedMainClaimPageSize = Math.max(
              observedMainClaimPageSize,
              stragglerClaimRes.observedPageSize,
            );
            for (const failedId of stragglerClaimRes.failedClaimIds) {
              knownMainClaimIds.add(failedId);
            }
            // 若本次补买领取未完全覆盖预期单数，补扫隔离本轮新增待领 ID，防止阶段 3 误领
            if (
              stragglerClaimAckCount + stragglerClaimRes.failedClaimIds.size <
                stragglerExpectedClaims &&
              isSessionOnlineWithRole(mainSession)
            ) {
              const postStragglerClaims = await collectAllMainClaimIds({
                mainSession,
                commandTimeoutMs,
                battleStopTimeoutMs,
                allowThrow: false,
              });
              if (postStragglerClaims.ok) {
                for (const claimId of postStragglerClaims.claimIds) {
                  if (!stragglerExcludeIds.has(claimId)) {
                    knownMainClaimIds.add(claimId);
                  }
                }
              }
            }
          }
          prePurchase.claimedSlots += stragglerClaimAckCount;
          prePurchase.pendingClaimSlots += Math.max(
            0,
            stragglerExpectedClaims - stragglerClaimAckCount,
          );
        }
      }

      if (openListingCount >= MAX_OPEN_LISTINGS) {
        const capErr = `该账号商会当前在售挂单已达 ${MAX_OPEN_LISTINGS} 条上限`;
        accResult.reason = capErr;
        for (const itemRes of accResult.items) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = capErr;
        }
        finalizeAccountResult(accResult);
        liveFailedSlots += accResult.failedSlots;
        processedSlots += accResult.items.length;
        emitProgress({
          phase: 'transfer',
          stepIndex: 2,
          status: 'running',
          message: `${currentAccountLabel} ${capErr}`,
          current: processedSlots,
          total: totalRequestedSlots,
        });
        continue;
      }

      let { bagAssetsById, equipAssetsById } = indexInventoryAssets(altInvRes.data);
      let protectedEquipIds = collectProtectedEquipIds(altSession);

      /**
       * 在 create 命中存档更新重连后，重新拉取来源账号 inventory 并刷新实况索引。
       */
      const refreshAltInventoryIndex = async () => {
        const refreshedInv = await sendMarketCommand(
          altSession,
          { action: 'inventory' },
          commandTimeoutMs,
        );
        const indexed = indexInventoryAssets(refreshedInv.data);
        bagAssetsById = indexed.bagAssetsById;
        equipAssetsById = indexed.equipAssetsById;
        protectedEquipIds = collectProtectedEquipIds(altSession);
      };

      /**
       * 当 create 回包省略 listingId 时，仅查询来源账号 mine 定位新建挂单 ID（遇存档更新仅重连重查 mine，绝不重复 create）。
       *
       * @param {object} reqItem 归集请求项
       * @returns {Promise<string | number | null>} 挂单 ID
       */
      const locateAltCreatedListingFromMine = async (reqItem) => {
        let mineAfterCreate;
        try {
          mineAfterCreate = await sendMarketCommand(
            altSession,
            { action: 'mine', page: 1 },
            commandTimeoutMs,
          );
        } catch (firstMineErr) {
          if (!isStaleArchiveError(firstMineErr)) {
            throw firstMineErr;
          }
          await reconnectSessionForFreshArchive(altSession, commandTimeoutMs, battleStopTimeoutMs);
          mineAfterCreate = await sendMarketCommand(
            altSession,
            { action: 'mine', page: 1 },
            commandTimeoutMs,
          );
        }
        return findCreatedItemListingId(mineAfterCreate.data?.listings, knownAltListingIds, {
          targetId: mainRoleId,
          kind: reqItem.kind,
          id: reqItem.id,
          itemId: reqItem.itemId,
        });
      };

      for (let i = 0; i < group.requests.length; i += 1) {
        const reqItem = group.requests[i];
        const itemRes = accResult.items[i];

        const finishSlotProgress = (slotStatus, displayCount, note = '') => {
          processedSlots += 1;
          if (slotStatus === 'skipped') {
            liveSkippedSlots += 1;
          } else if (slotStatus === 'failed') {
            liveFailedSlots += 1;
          }
          const labelName = itemRes.name || reqItem.name || `物品#${reqItem.id}`;
          const qty = Math.max(1, Math.floor(Number(displayCount) || 1));
          currentItemName = `${labelName}×${qty}`;
          const statusText =
            slotStatus === 'ok'
              ? `已成交 ${currentItemName}`
              : slotStatus === 'skipped'
                ? `已跳过 ${currentItemName}${note ? `（${note}）` : ''}`
                : `归集失败 ${currentItemName}${note ? `（${note}）` : ''}`;
          emitProgress({
            phase: 'transfer',
            stepIndex: 2,
            status: 'running',
            message: `[${currentAccountLabel}] ${statusText}`,
            current: processedSlots,
            total: totalRequestedSlots,
          });
        };

        if (!isSessionOnlineWithRole(altSession)) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = '来源账号连接已断开';
          finishSlotProgress('failed', reqItem.requestedCount || 1, itemRes.reason);
          continue;
        }
        if (!isSessionOnlineWithRole(mainSession)) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = '接收账号连接已断开';
          finishSlotProgress('failed', reqItem.requestedCount || 1, itemRes.reason);
          continue;
        }

        let check = validateLiveTransferItem(reqItem, {
          bagAssetsById,
          equipAssetsById,
          altSession,
          protectedEquipIds,
        });
        if (!check.ok) {
          itemRes.status = 'skipped';
          itemRes.claimStatus = 'none';
          itemRes.transferredCount = 0;
          itemRes.reason = check.reason;
          finishSlotProgress('skipped', reqItem.requestedCount || 1, itemRes.reason);
          continue;
        }

        itemRes.itemId = check.liveItemId || itemRes.itemId;
        itemRes.name = check.liveName || itemRes.name;

        if (openListingCount >= MAX_OPEN_LISTINGS) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = `该账号商会当前在售挂单已达 ${MAX_OPEN_LISTINGS} 条上限`;
          finishSlotProgress('failed', check.actualCount, itemRes.reason);
          continue;
        }

        if (remainingCopper < 1) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = '接收账号铜币不足 1 铜';
          finishSlotProgress('failed', check.actualCount, itemRes.reason);
          continue;
        }

        let actualCount = check.actualCount;
        let listingId = null;

        // 7a. 小号 1 铜币定向上架（遇「角色存档已更新」自动重连并重新拉取 inventory 复核后再重试一次）
        try {
          const buildCreatePayload = (countVal) => ({
            action: 'create',
            mode: 'SALE',
            assets: [{ kind: reqItem.kind, id: String(reqItem.id), count: countVal }],
            price: 1,
            currency: 1,
            targetId: mainRoleId,
            note: '',
          });

          let createRes;
          try {
            createRes = await sendMarketCommand(
              altSession,
              buildCreatePayload(actualCount),
              commandTimeoutMs,
            );
          } catch (firstCreateErr) {
            if (!isStaleArchiveError(firstCreateErr)) {
              throw firstCreateErr;
            }
            await reconnectSessionForFreshArchive(
              altSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
            );
            await refreshAltInventoryIndex();
            const recheck = validateLiveTransferItem(reqItem, {
              bagAssetsById,
              equipAssetsById,
              altSession,
              protectedEquipIds,
            });
            if (!recheck.ok) {
              itemRes.status = 'skipped';
              itemRes.claimStatus = 'none';
              itemRes.transferredCount = 0;
              itemRes.reason = recheck.reason;
              finishSlotProgress('skipped', reqItem.requestedCount || 1, itemRes.reason);
              continue;
            }
            actualCount = recheck.actualCount;
            itemRes.itemId = recheck.liveItemId || itemRes.itemId;
            itemRes.name = recheck.liveName || itemRes.name;
            createRes = await sendMarketCommand(
              altSession,
              buildCreatePayload(actualCount),
              commandTimeoutMs,
            );
          }

          listingId =
            createRes.data?.listingId ??
            createRes.data?.listing?.id ??
            createRes.data?.id ??
            null;
          if (listingId == null) {
            listingId = await locateAltCreatedListingFromMine(reqItem);
          }
        } catch (createErr) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.transferredCount = 0;
          itemRes.reason = createErr?.message || '小号创建定向挂单失败';
          finishSlotProgress('failed', actualCount, itemRes.reason);
          continue;
        }

        if (listingId == null) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.transferredCount = 0;
          itemRes.reason = '定向挂单已创建，但未能从商会列表定位挂单 ID';
          finishSlotProgress('failed', actualCount, itemRes.reason);
          continue;
        }

        knownAltListingIds.add(String(listingId));
        itemRes.listingId = listingId;

        // 从本地缓存扣减已上架数量
        if (reqItem.kind === 'BAG') {
          const cachedBag = bagAssetsById.get(reqItem.id);
          if (cachedBag?.bag) {
            cachedBag.bag.count = Math.max(0, (Number(cachedBag.bag.count) || 0) - actualCount);
            if (cachedBag.bag.count <= 0) {
              bagAssetsById.delete(reqItem.id);
            }
          }
        } else {
          equipAssetsById.delete(reqItem.id);
        }

        // 7b. 大号立即 1 铜币定向购买（遇「角色存档已更新」自动重连大号并重试一次；失败则自动撤单并领回原物）
        const buyPayload = {
          action: 'buy',
          listingId,
          legacyId: listingId,
          price: 1,
          currency: 1,
        };
        let buyRes;
        try {
          try {
            buyRes = await sendMarketCommand(mainSession, buyPayload, commandTimeoutMs);
          } catch (firstBuyErr) {
            if (!isStaleArchiveError(firstBuyErr)) {
              throw firstBuyErr;
            }
            await reconnectSessionForFreshArchive(
              mainSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
            );
            buyRes = await sendMarketCommand(mainSession, buyPayload, commandTimeoutMs);
          }
        } catch (buyErr) {
          let cancelNote = '';
          const cancelPayload = {
            action: 'cancel',
            listingId,
            legacyId: listingId,
          };
          let cancelledOk = false;
          try {
            try {
              await sendMarketCommand(altSession, cancelPayload, commandTimeoutMs);
            } catch (firstCancelErr) {
              if (!isStaleArchiveError(firstCancelErr)) {
                throw firstCancelErr;
              }
              await reconnectSessionForFreshArchive(
                altSession,
                commandTimeoutMs,
                battleStopTimeoutMs,
              );
              await sendMarketCommand(altSession, cancelPayload, commandTimeoutMs);
            }
            cancelledOk = true;
          } catch (cancelErr) {
            openListingCount += 1;
            cancelNote = `（自动撤单失败：${cancelErr?.message || '未知错误'}）`;
          }

          // 撤单成功后顺手帮小号领回退回的物品（忽略领回异常，不覆盖购买失败主原因）
          if (cancelledOk) {
            try {
              const altMineAfterCancel = await sendMarketCommand(
                altSession,
                { action: 'mine', page: 1 },
                commandTimeoutMs,
              );
              const returnedClaims = (
                Array.isArray(altMineAfterCancel.data?.claims)
                  ? altMineAfterCancel.data.claims
                  : []
              ).filter(
                (claim) =>
                  claim?.id != null &&
                  !knownAltClaimIds.has(String(claim.id)) &&
                  Array.isArray(claim.assets) &&
                  claim.assets.length > 0,
              );
              for (const claim of returnedClaims) {
                knownAltClaimIds.add(String(claim.id));
                await sendMarketCommand(
                  altSession,
                  { action: 'claim', claimId: claim.id },
                  commandTimeoutMs,
                );
              }
            } catch {
              // 领回退回物品失败不影响回滚记录
            }
          }

          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.transferredCount = 0;
          itemRes.reason = `${buyErr?.message || '接收账号购买挂单失败'}${cancelNote}`;
          finishSlotProgress('failed', actualCount, itemRes.reason);
          continue;
        }

        // 7c. 购买成功，同步本地铜币跟踪与成交计数
        const roleAfterBuy = buyRes?.data?.roleInfo?.role ?? buyRes?.data?.role;
        const moneyAfterBuy = roleAfterBuy?.money ?? roleAfterBuy?.moneyCopper;
        if (moneyAfterBuy != null) {
          remainingCopper = Math.max(0, Math.floor(Number(moneyAfterBuy) || 0));
        } else {
          remainingCopper = Math.max(0, remainingCopper - 1);
        }

        itemRes.status = 'ok';
        itemRes.transferredCount = actualCount;
        itemRes.claimStatus = 'pending_claim';
        itemRes.reason = '';
        okItems.push(itemRes);

        transferredSlots += 1;
        transferredUnits += actualCount;
        copperSpent += 1;
        finishSlotProgress('ok', actualCount);
      }

      finalizeAccountResult(accResult);
    }

    // 阶段 3 (claim, stepIndex: 3)：大号自动领取正式归集新增待领物品（异常隔离：背包已满等单条失败不抛 500，继续领取其余栏位物品）
    currentItemName = '';
    emitProgress({
      phase: 'claim',
      stepIndex: 3,
      status: 'running',
      message:
        transferredSlots > 0
          ? `正在领取 ${transferredSlots} 格归集物品入包…`
          : '本次无新成交物品需要领取',
      current: 0,
      total: transferredSlots,
    });

    const mainClaimResult = await claimNewMainMarketItems({
      mainSession,
      excludeClaimIds: knownMainClaimIds,
      targetCount: transferredSlots,
      initialPageSize: observedMainClaimPageSize,
      commandTimeoutMs,
      battleStopTimeoutMs,
      logPrefix: '物品归集',
      onClaimAck: (ackCount) => {
        claimedAckSlots = ackCount;
        emitProgress({
          phase: 'claim',
          stepIndex: 3,
          status: 'running',
          message: `已领取归集物品 (${ackCount}/${transferredSlots})…`,
          current: ackCount,
          total: transferredSlots,
        });
      },
    });
    const firstClaimError = mainClaimResult.firstClaimError;
    claimedAckSlots = mainClaimResult.claimAckCount;

    // 阶段 4 (verify, stepIndex: 4)：再次读取接收账号背包实况，以背包数量变化为准核验到账
    emitProgress({
      phase: 'verify',
      stepIndex: 4,
      status: 'running',
      message: '正在核验接收账号背包到账实况…',
      current: 0,
      total: transferredSlots,
    });

    let verifyError = '';
    let mainHoldingsAfter = null;
    if (okItems.length > 0) {
      try {
        mainHoldingsAfter = await fetchRoleHoldings(
          mainSession,
          commandTimeoutMs,
          battleStopTimeoutMs,
        );
      } catch (syncErr) {
        verifyError = syncErr?.message || '读取接收账号背包失败';
      }
    }
    claimedSlots = verifyItemArrival(okItems, mainHoldingsBefore, mainHoldingsAfter);
    pendingClaimSlots = Math.max(0, transferredSlots - claimedSlots);
    if (verifyError) {
      claimWarning = `无法读取接收账号背包实况（${verifyError}），${pendingClaimSlots} 格已成交物品未能确认是否到账，请进游戏核对背包与商会「待领取」`;
    } else if (pendingClaimSlots > 0) {
      claimWarning = firstClaimError
        ? `有 ${pendingClaimSlots} 格已成交物品未在接收账号背包中查到（自动领取失败：${firstClaimError}），请到商会「待领取」核对`
        : `有 ${pendingClaimSlots} 格已成交物品未在接收账号背包中查到，请到商会「待领取」核对`;
      if (prePurchase.pendingClaimSlots > 0) {
        claimWarning += `；另有 ${prePurchase.pendingClaimSlots} 单前置 1 铜物品待领取`;
      }
    } else if (prePurchase.pendingClaimSlots > 0) {
      claimWarning = `有 ${prePurchase.pendingClaimSlots} 单前置购入的 1 铜定向物品未领入背包，请到商会「待领取」核对`;
    }

    emitProgress({
      phase: 'verify',
      stepIndex: 4,
      status: 'running',
      message: `背包到账核验完成：确认到账 ${claimedSlots}/${transferredSlots} 格`,
      current: transferredSlots,
      total: transferredSlots,
    });

    const missingNames = okItems
      .filter((item) => item.claimStatus !== 'claimed')
      .map((item) => `${item.name}×${item.transferredCount}`);
    const preLogPart =
      prePurchase.foundSlots > 0
        ? `前置清理 ${prePurchase.boughtSlots}/${prePurchase.foundSlots} 单（入包 ${prePurchase.claimedSlots} 单）；`
        : '';
    mainSession.controller?.log(
      `物品归集完成：${preLogPart}成交 ${transferredSlots} 格（共 ${transferredUnits} 件），背包核验到账 ${claimedSlots} 格，未确认到账 ${pendingClaimSlots} 格，消耗铜币 ${copperSpent}` +
        (missingNames.length > 0 ? `；未到账：${missingNames.slice(0, 10).join('、')}` : ''),
      pendingClaimSlots > 0 || prePurchase.pendingClaimSlots > 0 ? 'warning' : 'info',
    );
    succeeded = true;
  } catch (err) {
    emitProgress({
      phase: lastProgressPhase,
      stepIndex: lastProgressStepIndex,
      status: 'error',
      message: err?.message || '物品归集中断',
      current: processedSlots,
      total: totalRequestedSlots,
    });
    throw err;
  } finally {
    // 10. 释放物品归集忙碌标志，并在尊重期间用户手动暂停的前提下恢复原托管状态
    for (const session of participants) {
      session.setItemTransferBusy?.(false);
      const wasEnabled = savedAutopilotStates.get(session.config.id);
      if (wasEnabled) {
        const pausedByUser = session.controller?.lastPause?.byUser === true;
        if (
          session.controller?.lastPause &&
          !pausedByUser &&
          String(session.controller.lastPause.reason || '').includes('物品归集')
        ) {
          session.controller.lastPause = null;
        }
        if (
          session.config.autopilotEnabled &&
          !pausedByUser &&
          isSessionOnlineWithRole(session) &&
          !session.controller.enabled
        ) {
          try {
            await session.controller.start();
          } catch {
            // 恢复失败交由会话看门狗后续兜底
          }
        }
      }
      if (!session._disposed) {
        session.emit('change', session.config.id);
        session.emit('panelUpdate', session.config.id);
      }
    }
  }

  for (const acc of accountResults) {
    skippedSlots += acc.skippedSlots;
    failedSlots += acc.failedSlots;
  }
  liveSkippedSlots = skippedSlots;
  liveFailedSlots = failedSlots;
  processedSlots = transferredSlots + skippedSlots + failedSlots;

  if (succeeded) {
    emitProgress({
      phase: 'done',
      stepIndex: 4,
      status: 'done',
      message: `物品归集完成：成交 ${transferredSlots} 格，确认到账 ${claimedSlots} 格`,
      current: totalRequestedSlots,
      total: totalRequestedSlots,
    });
  }

  return {
    ok: true,
    mainAccountId: cleanMainId,
    totalRequestedSlots,
    transferredSlots,
    transferredUnits,
    claimedSlots,
    pendingClaimSlots,
    skippedSlots,
    failedSlots,
    copperSpent,
    claimWarning,
    prePurchase,
    accountResults,
    accounts: accountManager.listSummaries(),
  };
}
