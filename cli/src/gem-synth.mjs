/**
 * 背包高阶宝石一键最优合成编排模块。
 * 跳过 1~2 级宝石（交由上游挂机脚本无符自动合至 3 级），
 * 仅对勾选的宝石系列从 3 级起按数学期望最优策略向上链式合成至目标等级，
 * 并支持在合成符不足时从游戏商城按需单张自动补买。
 */

import crypto from 'node:crypto';
import { BUILTIN_GEM_TUPLES } from './builtin-items.mjs';

export const GEM_SYNTH_STORAGE_KEY = 'tl-cli:smart-gem-synth-config';
export const GEM_SYNTH_HISTORY_STORAGE_KEY = 'tl-cli:smart-gem-synth-history';
export const LOW_SYNTH_CHARM_ID = 5058;
export const HIGH_SYNTH_CHARM_ID = 5059;
export const GEM_MERCHANT_NPC_ID = 'npc_gem_merchant';
export const DEFAULT_GEM_TOWN_MAP_ID = 4;

const MAX_HISTORY_RECORDS = 200;

const MIN_SYNTH_LEVEL = 3;
const DEFAULT_TARGET_MAX_LEVEL = 6;
const MAX_SYNTH_TARGET_LEVEL = 9;
const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const DEFAULT_BATTLE_STOP_TIMEOUT_MS = 2500;
const DEFAULT_BUSY_WAIT_TIMEOUT_MS = 2500;
const READ_QUERY_DRAIN_CAP_MS = 400;
const DEFAULT_STEP_DELAY_MS = 60;
const DEFAULT_MAX_STEPS = 300;

/** 不可贸然切城打断的副本、试炼与活动地图 ID 集合（与上游 FARM_MAP_EXCLUDED_IDS 对齐，不含秦皇地宫 20054/20055 挂机图） */
export const RESTRICTED_MAP_IDS = new Set([20050, 20051, 20052, 20060, 20061, 20070, 20100, 20101, 20102]);

/** 秦皇地宫二层（需通过组队协议 QINHUANG_COMMAND 进入，不能直接 ENTER_MAP，恢复托管后由脚本自动重进） */
export const PARTY_ONLY_MAP_ID = 20055;

/**
 * 全量可合成宝石系列目录（排除双属性冥晶石）。
 * 每项包含基础名称、展示属性、所属大类（attack | defense | primary | advanced）与宝石类型。
 */
export const GEM_FAMILY_CATALOG = [
  // 攻击类基础宝石
  { family: '红晶石', attrLabel: '火攻击', group: 'attack', gemType: '智慧宝石', element: 'fire' },
  { family: '蓝晶石', attrLabel: '冰攻击', group: 'attack', gemType: '智慧宝石', element: 'ice' },
  { family: '黄晶石', attrLabel: '玄攻击', group: 'attack', gemType: '智慧宝石', element: 'holy' },
  { family: '绿晶石', attrLabel: '毒攻击', group: 'attack', gemType: '智慧宝石', element: 'poison' },
  { family: '猫眼石', attrLabel: '内功攻击', group: 'attack', gemType: '希望宝石', element: null },
  { family: '虎眼石', attrLabel: '外功攻击', group: 'attack', gemType: '希望宝石', element: null },
  { family: '变石', attrLabel: '会心攻击', group: 'attack', gemType: '幻冥宝石', element: null },
  { family: '紫玉', attrLabel: '命中', group: 'attack', gemType: '玄微宝石', element: null },

  // 防御类基础宝石
  { family: '血精石', attrLabel: '气血上限', group: 'defense', gemType: '命运宝石', element: null },
  { family: '祖母绿', attrLabel: '闪避', group: 'defense', gemType: '天机宝石', element: null },
  { family: '石榴石', attrLabel: '内功防御', group: 'defense', gemType: '生命宝石', element: null },
  { family: '尖晶石', attrLabel: '外功防御', group: 'defense', gemType: '生命宝石', element: null },
  { family: '月光石', attrLabel: '火抗性', group: 'defense', gemType: '魅力宝石', element: 'fire' },
  { family: '皓石', attrLabel: '冰抗性', group: 'defense', gemType: '魅力宝石', element: 'ice' },
  { family: '黄玉', attrLabel: '玄抗性', group: 'defense', gemType: '魅力宝石', element: 'holy' },
  { family: '碧玺', attrLabel: '毒抗性', group: 'defense', gemType: '魅力宝石', element: 'poison' },

  // 五维类基础宝石（人物五维：体力 / 力量 / 灵气 / 身法 / 定力）
  { family: '红宝石', attrLabel: '体力', group: 'primary', gemType: '命运宝石', element: null },
  { family: '黄宝石', attrLabel: '力量', group: 'primary', gemType: '命运宝石', element: null },
  { family: '蓝宝石', attrLabel: '灵气', group: 'primary', gemType: '命运宝石', element: null },
  { family: '绿宝石', attrLabel: '身法', group: 'primary', gemType: '命运宝石', element: null },
  { family: '黑宝石', attrLabel: '定力', group: 'primary', gemType: '命运宝石', element: null },

  // 进阶类可合成宝石（纯净宝石与单属性冥石）
  { family: '纯净红晶石', attrLabel: '纯净火攻', group: 'advanced', gemType: '智慧宝石', element: 'fire' },
  { family: '纯净蓝晶石', attrLabel: '纯净冰攻', group: 'advanced', gemType: '智慧宝石', element: 'ice' },
  { family: '纯净黄晶石', attrLabel: '纯净玄攻', group: 'advanced', gemType: '智慧宝石', element: 'holy' },
  { family: '纯净绿晶石', attrLabel: '纯净毒攻', group: 'advanced', gemType: '智慧宝石', element: 'poison' },
  { family: '红冥石', attrLabel: '忽略火抗', group: 'advanced', gemType: '胜利宝石', element: 'fire' },
  { family: '蓝冥石', attrLabel: '忽略冰抗', group: 'advanced', gemType: '胜利宝石', element: 'ice' },
  { family: '黄冥石', attrLabel: '忽略玄抗', group: 'advanced', gemType: '胜利宝石', element: 'holy' },
  { family: '绿冥石', attrLabel: '忽略毒抗', group: 'advanced', gemType: '胜利宝石', element: 'poison' },
  { family: '纯净月光石', attrLabel: '纯净火抗', group: 'advanced', gemType: '魅力宝石', element: 'fire' },
  { family: '纯净皓石', attrLabel: '纯净冰抗', group: 'advanced', gemType: '魅力宝石', element: 'ice' },
  { family: '纯净黄玉', attrLabel: '纯净玄抗', group: 'advanced', gemType: '魅力宝石', element: 'holy' },
  { family: '纯净碧玺', attrLabel: '纯净毒抗', group: 'advanced', gemType: '魅力宝石', element: 'poison' },
];

const VALID_FAMILY_SET = new Set(GEM_FAMILY_CATALOG.map((item) => item.family));
const FAMILY_META_MAP = new Map(GEM_FAMILY_CATALOG.map((item) => [item.family, item]));

/** 内置全量宝石元数据兜底索引（供增量协议或未下发 itemTmpl/gemInfos 时准确识别宝石） */
const BUILTIN_GEM_INFO_MAP = new Map(
  BUILTIN_GEM_TUPLES.map(([id, name, gemLevel, gemType]) => [
    id,
    {
      id,
      name,
      type: 3,
      gemLevel,
      gemType,
      gemEnabled: true,
      ...(String(name).includes('冥晶石') ? { gemAttributes: true } : {}),
    },
  ]),
);

/** 九大门派推荐合成宝石系列预设（按门派 ID 1-9 索引，智能匹配门派内外功与五维宝石） */
export const SECT_GEM_PRESETS = {
  1: { name: '少林', families: ['黄晶石', '虎眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '黄宝石', '绿宝石'] },
  2: { name: '明教', families: ['红晶石', '虎眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '黄宝石', '绿宝石'] },
  3: { name: '丐帮', families: ['绿晶石', '虎眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '黄宝石', '绿宝石'] },
  4: { name: '武当', families: ['蓝晶石', '黄晶石', '猫眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '蓝宝石', '绿宝石'] },
  5: { name: '峨眉', families: ['蓝晶石', '黄晶石', '猫眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '蓝宝石', '绿宝石'] },
  6: { name: '星宿', families: ['绿晶石', '猫眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '蓝宝石', '绿宝石'] },
  7: { name: '天龙', families: ['红晶石', '蓝晶石', '黄晶石', '绿晶石', '猫眼石', '虎眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '黄宝石', '蓝宝石', '绿宝石'] },
  8: { name: '天山', families: ['蓝晶石', '虎眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '黄宝石', '绿宝石'] },
  9: { name: '逍遥', families: ['红晶石', '猫眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '蓝宝石', '绿宝石'] },
};

/** 合成符 ID 到标准名称映射 */
const CHARM_NAMES = {
  [LOW_SYNTH_CHARM_ID]: '低级宝石合成符',
  [HIGH_SYNTH_CHARM_ID]: '高级宝石合成符',
};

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
 * 从宝石名称中提取基础系列名（去除末尾 `(N级)`），双属性冥晶石返回空字符串。
 *
 * @param {string} name 物品名称
 * @returns {string} 宝石系列名或空字符串
 */
export function getGemFamilyFromName(name) {
  const raw = String(name || '').trim();
  if (!raw || raw.includes('冥晶石')) return '';
  const match = raw.match(/^(.+?)\(\d+级\)$/);
  return match ? match[1].trim() : '';
}

/**
 * 提取背包物品实例的精确协议 ID：优先保留 64 位字符串 exactId 以避免 Number 舍入碰撞，
 * 普通安全整数则保持数值类型以向后兼容既有协议与单测。
 *
 * @param {object | null | undefined} item 背包物品条目
 * @returns {number | string | null} 实例 ID
 */
export function resolveBagItemEntityId(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.exactId != null && item.exactId !== '') {
    const exactStr = String(item.exactId).trim();
    if (!exactStr) return null;
    if (/^\d+$/.test(exactStr)) {
      const asNum = Number(exactStr);
      if (Number.isSafeInteger(asNum) && String(asNum) === exactStr) {
        return typeof item.exactId === 'number' ? asNum : exactStr;
      }
    }
    return exactStr;
  }
  const rawId = item.id;
  if (rawId == null || rawId === '') return null;
  if (typeof rawId === 'number') {
    return Number.isFinite(rawId) ? rawId : null;
  }
  const idStr = String(rawId).trim();
  if (!idStr) return null;
  if (/^\d+$/.test(idStr)) {
    const asNum = Number(idStr);
    return Number.isSafeInteger(asNum) && String(asNum) === idStr ? asNum : idStr;
  }
  return idStr;
}

/**
 * 识别背包物品是否为可合成的普通/纯净/冥石宝石，并返回规范化元信息。
 *
 * @param {object} bagItem CharacterStore.bagItems 中的单个条目
 * @param {Map<number, object>} [gemInfos] 角色仓库宝石元数据表
 * @returns {{ bagId: number | string, itemId: number, name: string, family: string, level: number, count: number, isBound: boolean } | null}
 */
export function parseSynthesizableBagGem(bagItem, gemInfos = null) {
  const bagId = resolveBagItemEntityId(bagItem);
  if (bagId == null) return null;
  const count = Math.floor(Number(bagItem.count) || 0);
  if (count <= 0) return null;
  const itemId = Number(bagItem.itemId ?? bagItem.itemTmpl?.id ?? 0);
  const rawTmpl = bagItem.itemTmpl;
  const tmpl =
    (rawTmpl && rawTmpl.name ? rawTmpl : null) ||
    (gemInfos instanceof Map ? gemInfos.get(itemId) : null) ||
    BUILTIN_GEM_INFO_MAP.get(itemId) ||
    null;
  if (!tmpl) return null;
  if (tmpl.gemAttributes || tmpl.gemEnabled === false) return null;

  const name = String(tmpl.name || '').trim();
  const family = getGemFamilyFromName(name);
  if (!family) return null;

  let level = Math.floor(Number(tmpl.gemLevel) || 0);
  if (level <= 0) {
    const lvMatch = name.match(/\((\d+)级\)$/);
    level = lvMatch ? Number(lvMatch[1]) : 0;
  }
  if (level <= 0 || level >= MAX_SYNTH_TARGET_LEVEL) return null;

  return {
    bagId,
    itemId,
    name,
    family,
    level,
    count,
    isBound: Boolean(bagItem.isBound),
  };
}

/**
 * 返回指定等级宝石在所选最优策略下的单次合成方案（3 级起步，1-2 级返回 null）。
 *
 * @param {number} level 当前待合成宝石等级（3-8）
 * @param {'optimal_2' | 'save_charm_5'} [level3Strategy='optimal_2'] 3->4 级策略
 * @returns {{ units: number, useCharm: boolean, charmId: number, charmName: string, successRate: number } | null}
 */
export function getOptimalStepPlan(level, level3Strategy = 'optimal_2') {
  const lv = Math.floor(Number(level) || 0);
  if (lv < MIN_SYNTH_LEVEL || lv >= MAX_SYNTH_TARGET_LEVEL) return null;
  if (lv === 3) {
    if (level3Strategy === 'save_charm_5') {
      return {
        units: 5,
        useCharm: true,
        charmId: LOW_SYNTH_CHARM_ID,
        charmName: CHARM_NAMES[LOW_SYNTH_CHARM_ID],
        successRate: 85,
      };
    }
    return {
      units: 2,
      useCharm: true,
      charmId: LOW_SYNTH_CHARM_ID,
      charmName: CHARM_NAMES[LOW_SYNTH_CHARM_ID],
      successRate: 40,
    };
  }
  if (lv === 4) {
    return {
      units: 2,
      useCharm: true,
      charmId: LOW_SYNTH_CHARM_ID,
      charmName: CHARM_NAMES[LOW_SYNTH_CHARM_ID],
      successRate: 37.5,
    };
  }
  return {
    units: 2,
    useCharm: true,
    charmId: HIGH_SYNTH_CHARM_ID,
    charmName: CHARM_NAMES[HIGH_SYNTH_CHARM_ID],
    successRate: 35,
  };
}

/**
 * 规范化一键宝石合成配置（提供门派默认预设并过滤非法参数）。
 *
 * @param {object | null | undefined} raw 原始配置对象
 * @param {number | null | undefined} [sectId] 角色门派编号（未配置系列时按门派生成推荐默认）
 * @returns {{ enabledFamilies: string[], minLevel: number, targetMaxLevel: number, level3Strategy: 'optimal_2' | 'save_charm_5', autoBuyCharm: boolean, avoidMixBound: boolean }}
 */
export function normalizeGemSynthConfig(raw, sectId = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let enabledFamilies;
  if (Array.isArray(src.enabledFamilies)) {
    const seen = new Set();
    enabledFamilies = [];
    for (const item of src.enabledFamilies) {
      const name = String(item || '').trim();
      if (!name || seen.has(name)) continue;
      if (VALID_FAMILY_SET.has(name) || !name.includes('冥晶石')) {
        seen.add(name);
        enabledFamilies.push(name);
      }
    }
  } else {
    const preset = SECT_GEM_PRESETS[Number(sectId)];
    enabledFamilies = preset
      ? [...preset.families]
      : ['猫眼石', '虎眼石', '变石', '紫玉', '血精石', '祖母绿', '石榴石', '尖晶石', '红宝石', '黄宝石', '蓝宝石', '绿宝石'];
  }

  const rawTarget = Math.floor(Number(src.targetMaxLevel));
  const targetMaxLevel =
    Number.isFinite(rawTarget) && rawTarget >= MIN_SYNTH_LEVEL + 1 && rawTarget <= MAX_SYNTH_TARGET_LEVEL
      ? rawTarget
      : DEFAULT_TARGET_MAX_LEVEL;

  const level3Strategy = src.level3Strategy === 'save_charm_5' ? 'save_charm_5' : 'optimal_2';

  return {
    enabledFamilies,
    minLevel: MIN_SYNTH_LEVEL,
    targetMaxLevel,
    level3Strategy,
    autoBuyCharm: Boolean(src.autoBuyCharm),
    avoidMixBound: src.avoidMixBound !== false,
  };
}

/**
 * 从商店商品列表中定位指定合成符（5058 低级 / 5059 高级）的商品条目。
 *
 * @param {Array<object>} shopItems 商店商品列表
 * @param {number} charmId 合成符物品模板 ID
 * @returns {{ shopItemId: number, itemId: number, name: string, price: number, currencyType: number } | null}
 */
export function findCharmShopOffer(shopItems, charmId) {
  const list = Array.isArray(shopItems) ? shopItems : [];
  const targetName = CHARM_NAMES[charmId] || '';
  const matched = list.find((offer) => {
    if (!offer || offer.id == null) return false;
    const offerItemId = Number(offer.itemId ?? offer.itemTmpl?.id ?? 0);
    const offerName = String(offer.name ?? offer.itemTmpl?.name ?? '').trim();
    const currencyType = Number(offer.currencyType || 1);
    if (currencyType !== 1 && currencyType !== 2) return false;
    return offerItemId === charmId || (targetName && offerName === targetName);
  });
  if (!matched) return null;
  return {
    shopItemId: Number(matched.id),
    itemId: Number(matched.itemId ?? matched.itemTmpl?.id ?? charmId),
    name: String(matched.name ?? matched.itemTmpl?.name ?? targetName).trim(),
    price: Math.max(0, Math.floor(Number(matched.price) || 0)),
    currencyType: Number(matched.currencyType || 1),
  };
}

/**
 * 统计背包中指定合成符的绑定/非绑定数量与可优先消耗的格子（优先消耗绑定符）。
 *
 * @param {Array<object>} bagItems 背包物品列表
 * @param {number} charmId 合成符模板 ID
 * @returns {{ total: number, boundCount: number, unboundCount: number, preferredBagId: number | null }}
 */
function inspectBagCharms(bagItems, charmId) {
  const list = Array.isArray(bagItems) ? bagItems : [];
  let boundCount = 0;
  let unboundCount = 0;
  let boundBagId = null;
  let unboundBagId = null;
  for (const item of list) {
    const bagId = resolveBagItemEntityId(item);
    if (bagId == null) continue;
    const id = Number(item.itemId ?? item.itemTmpl?.id ?? 0);
    const count = Math.floor(Number(item.count) || 0);
    if (id !== charmId || count <= 0) continue;
    if (item.isBound) {
      boundCount += count;
      if (boundBagId == null) boundBagId = bagId;
    } else {
      unboundCount += count;
      if (unboundBagId == null) unboundBagId = bagId;
    }
  }
  return {
    total: boundCount + unboundCount,
    boundCount,
    unboundCount,
    preferredBagId: boundBagId ?? unboundBagId,
  };
}

/**
 * 解析地图配置的 NPC 数组。
 *
 * @param {object} mapObj 地图对象
 * @returns {Array<object>} NPC 列表
 */
function parseMapNpcs(mapObj) {
  if (!mapObj) return [];
  if (Array.isArray(mapObj.npcs)) return mapObj.npcs;
  if (typeof mapObj.npcs === 'string') {
    try {
      const parsed = JSON.parse(mapObj.npcs);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 判断地图是否包含宝石商人 NPC（可执行 GEM_SYNTH）。
 *
 * @param {object | null | undefined} mapObj 地图对象
 * @returns {boolean} 是否为含宝石商人的主城
 */
function isGemTownMap(mapObj) {
  if (!mapObj || Number(mapObj.mapType) !== 1) return false;
  const realNpcs = parseMapNpcs(mapObj).filter(
    (npc) => npc && !['npc_yanwu', 'npc_yanwu_exit'].includes(String(npc.id)),
  );
  if (mapObj.detailLoaded !== false && realNpcs.length > 0) {
    return realNpcs.some((npc) => String(npc.id) === GEM_MERCHANT_NPC_ID);
  }
  // 新版 tlbb-v2 地图详情未懒加载真实 npcs 列表时（即便 setMaps 注入了虚拟 npc_yanwu），仅洛阳(4)包含宝石工坊 NPC
  return Number(mapObj.id) === DEFAULT_GEM_TOWN_MAP_ID;
}

/**
 * 查找角色等级满足条件且拥有宝石商人的目标城镇地图 ID。
 *
 * @param {import('./character-store.mjs').CharacterStore} store 角色状态仓库
 * @returns {{ currentInGemTown: boolean, townMapId: number | null, currentMapId: number | null }}
 */
function resolveGemTownInfo(store) {
  const currentMapId = store.role?.mapId != null ? Number(store.role.mapId) : null;
  const roleLevel = Number(store.role?.level || 1);
  const maps = Array.isArray(store.maps) ? store.maps : [];
  const currentMap = maps.find((m) => Number(m.id) === currentMapId) || null;
  if (currentMap && isGemTownMap(currentMap)) {
    return { currentInGemTown: true, townMapId: currentMapId, currentMapId };
  }
  const candidate = maps.find(
    (m) => isGemTownMap(m) && (Number(m.reqLevel) || 0) <= roleLevel,
  );
  if (candidate) {
    return { currentInGemTown: false, townMapId: Number(candidate.id), currentMapId };
  }
  // 无 maps 元数据时兼容：仅洛阳(4)含宝石工坊，其余地图均前往洛阳(4)
  if (currentMapId === DEFAULT_GEM_TOWN_MAP_ID) {
    return { currentInGemTown: true, townMapId: currentMapId, currentMapId };
  }
  return { currentInGemTown: false, townMapId: DEFAULT_GEM_TOWN_MAP_ID, currentMapId };
}

/**
 * 判断账号会话是否在线且角色数据已加载。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @returns {boolean} 是否就绪
 */
export function isSessionOnlineWithRole(session) {
  return Boolean(
    session &&
      !session._disposed &&
      session.connectionState === 'online' &&
      session.gameClient?.isConnected &&
      session.characterStore?.role?.id != null,
  );
}

/**
 * 判断账号当前是否存在尚未回包的挂机动作或后台并行查询（含 bridge.waiter 与 bridge.queryWaiters）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @returns {boolean} 是否仍有在途挂机请求
 */
export function hasPendingAutopilotActivity(session) {
  if (session?.controller?.busy) return true;
  const bridge = session?.bridge;
  if (!bridge) return false;
  if (typeof bridge.pendingWaiters === 'function') {
    try {
      return bridge.pendingWaiters().length > 0;
    } catch {
      // 忽略沙箱桥接读取异常，回退属性判定
    }
  }
  if (bridge.waiter) return true;
  if (bridge.queryWaiters && Number(bridge.queryWaiters.size) > 0) return true;
  return false;
}

/**
 * 判断账号当前是否存在尚未回包的在途写动作（controller.busy 或 bridge.waiter）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @returns {boolean} 是否有在途写动作
 */
function hasPendingWriteActivity(session) {
  return Boolean(session?.controller?.busy || session?.bridge?.waiter);
}

/**
 * 等待 Controller 在途写动作及瞬时并行查询排空：
 * 写动作（controller.busy / bridge.waiter）最多等待 timeoutMs（默认 2500ms），
 * 仅剩后台并行只读查询（bridge.queryWaiters）时最多微等 400ms，兼顾防交错与响应速度。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {number} [timeoutMs=2500] 最大等待毫秒
 * @returns {Promise<void>}
 */
export async function waitControllerNotBusy(session, timeoutMs = DEFAULT_BUSY_WAIT_TIMEOUT_MS) {
  const limit = Math.max(0, Number(timeoutMs) || 0);
  const startAt = Date.now();
  const writeDeadline = startAt + limit;
  const queryDeadline = startAt + Math.min(limit, READ_QUERY_DRAIN_CAP_MS);
  while (isSessionOnlineWithRole(session)) {
    const now = Date.now();
    if (hasPendingWriteActivity(session)) {
      if (now >= writeDeadline) break;
    } else if (hasPendingAutopilotActivity(session)) {
      if (now >= queryDeadline) break;
    } else {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * 若角色正处于战斗态则发送 COMBAT_STOP 并等待回到 idle 状态。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {number} [timeoutMs=2500] 最大等待毫秒
 * @returns {Promise<void>}
 */
export function stopBattleAndWaitIdle(session, timeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS) {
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
 * 发送单条游戏协议指令并等待对应响应（兼容 ERROR 回包）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {string} sendType 发送消息类型
 * @param {object} payload 消息负载
 * @param {string} responseType 预期响应类型
 * @param {number} [timeoutMs=10000] 超时毫秒
 * @param {{ rejectOnFail?: boolean }} [options] 选项
 * @returns {Promise<object>} 响应协议包
 */
export function sendGameCommand(
  session,
  sendType,
  payload,
  responseType,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  { rejectOnFail = true } = {},
) {
  if (!isSessionOnlineWithRole(session)) {
    return Promise.reject(new Error(`账号未在线，无法发送 ${sendType}`));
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
      if (packet.type === responseType) {
        const respReqId = packet.requestId ?? packet.data?.requestId;
        const expectedReqId = payload?.requestId;
        if (
          expectedReqId != null &&
          respReqId != null &&
          String(respReqId) !== String(expectedReqId)
        ) {
          return;
        }
        if (
          sendType === 'GET_DISPLAY_DATA' &&
          payload?.scope != null &&
          packet.data?.scope != null &&
          packet.data.scope !== payload.scope
        ) {
          return;
        }
        settled = true;
        cleanup();
        if (rejectOnFail && packet.success === false) {
          reject(new Error(packet.message || `${sendType} 执行失败`));
        } else {
          resolve(packet);
        }
        return;
      }
      if (packet.type === 'ERROR') {
        const errReqId = packet.requestId ?? packet.data?.requestId;
        const expectedReqId = payload?.requestId;
        if (expectedReqId != null) {
          if (errReqId == null || String(errReqId) !== String(expectedReqId)) return;
        } else if (errReqId != null) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error(packet.message || `${sendType} 返回错误`));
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
      reject(new Error(`${sendType} 等待 ${responseType} 超时`));
    }, timeoutMs);
    timer.unref?.();

    session.gameClient.on('packet', onPacket);
    session.gameClient.on('stateChange', onStateChange);
    const sent = session.gameClient.send(sendType, payload);
    if (!sent && !settled) {
      settled = true;
      cleanup();
      reject(new Error(`发送 ${sendType} 失败（连接不可用）`));
    }
  });
}

/**
 * 按需从新版 tlbb-v2 商城懒加载商品列表（支持优先分类、shop-index 全分类翻页与旧版 GET_SHOP_LIST 兜底），
 * 直至 finder 在 session.shopStore.items 中定位到目标商品。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {(items: Array<object>) => any} finder 商品查找函数
 * @param {object} [options] 加载选项
 * @param {Array<{ category1: string, category2: string }>} [options.preferredCategories=[]] 优先探测的分类
 * @param {boolean | null} [options.preferYuanbao=null] true 优先元宝商城分类，false 优先非元宝商城分类
 * @param {number} [options.commandTimeoutMs=DEFAULT_COMMAND_TIMEOUT_MS] 单次查询超时毫秒
 * @returns {Promise<any>} 匹配到的商品对象或 null
 */
export async function ensureShopOfferLoaded(
  session,
  finder,
  { preferredCategories = [], preferYuanbao = null, commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS } = {},
) {
  let found = finder(session.shopStore?.items);
  if (found) return found;

  const queryTimeoutMs = Math.max(50, Math.min(Number(commandTimeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS, 8000));
  const queriedCategoryKeys = new Set();
  const SHOP_PAGE_SIZE = 128;
  const MAX_PAGES_PER_CAT = 4;

  const fetchCategoryPages = async (category1, category2) => {
    const c1 = String(category1 || '').trim();
    const c2 = String(category2 || '').trim();
    if (!c1 || !c2) return null;
    const catKey = `${c1}::${c2}`;
    if (queriedCategoryKeys.has(catKey)) return finder(session.shopStore?.items);
    queriedCategoryKeys.add(catKey);

    for (let page = 0; page < MAX_PAGES_PER_CAT; page += 1) {
      const packet = await sendGameCommand(
        session,
        'GET_DISPLAY_DATA',
        {
          scope: 'shop',
          category1: c1,
          category2: c2,
          page,
          requestId: crypto.randomUUID(),
        },
        'GET_DISPLAY_DATA_RESPONSE',
        queryTimeoutMs,
      ).catch(() => null);
      found = finder(session.shopStore?.items);
      if (found) return found;
      const total = Number(packet?.data?.total ?? 0);
      const listLen = Array.isArray(packet?.data?.shopItems) ? packet.data.shopItems.length : 0;
      if (!packet || listLen === 0 || (total > 0 && (page + 1) * SHOP_PAGE_SIZE >= total) || (total === 0 && listLen < SHOP_PAGE_SIZE)) {
        break;
      }
    }
    return null;
  };

  for (const cat of preferredCategories) {
    if (!cat) continue;
    found = await fetchCategoryPages(cat.category1, cat.category2);
    if (found) return found;
  }

  // 查询 shop-index 遍历其余商品分类与分页
  const indexPacket = await sendGameCommand(
    session,
    'GET_DISPLAY_DATA',
    {
      scope: 'shop-index',
      requestId: crypto.randomUUID(),
    },
    'GET_DISPLAY_DATA_RESPONSE',
    queryTimeoutMs,
  ).catch(() => null);
  const rawCategories = Array.isArray(indexPacket?.data?.categories) ? indexPacket.data.categories : [];
  const categories = rawCategories
    .map((c) => ({
      category1: String(c?.category1 || '').trim(),
      category2: String(c?.category2 || '').trim(),
    }))
    .filter((c) => c.category1 && c.category2 && !['时装店', '坐骑店'].includes(c.category2));

  if (preferYuanbao === true) {
    categories.sort((a, b) => Number(b.category1 === '元宝商城') - Number(a.category1 === '元宝商城'));
  } else if (preferYuanbao === false) {
    categories.sort((a, b) => Number(a.category1 === '元宝商城') - Number(b.category1 === '元宝商城'));
  }

  for (const cat of categories) {
    found = await fetchCategoryPages(cat.category1, cat.category2);
    if (found) return found;
  }

  // 兜底兼容旧版 GET_SHOP_LIST
  if (!Array.isArray(session.shopStore?.items) || session.shopStore.items.length === 0) {
    await sendGameCommand(
      session,
      'GET_SHOP_LIST',
      {},
      'GET_SHOP_LIST_RESPONSE',
      queryTimeoutMs,
    ).catch(() => null);
    found = finder(session.shopStore?.items);
    if (found) return found;
  }

  return null;
}

/**
 * 统计当前背包中指定物品模板 ID 的总堆叠数量。
 *
 * @param {Array<object>} bagItems 背包列表
 * @param {number} targetItemId 物品模板 ID
 * @returns {number} 总数量
 */
function countBagUnitsByItemId(bagItems, targetItemId) {
  let sum = 0;
  for (const item of Array.isArray(bagItems) ? bagItems : []) {
    if (!item) continue;
    const itemId = Number(item.itemId ?? item.itemTmpl?.id ?? 0);
    if (itemId === targetItemId) {
      sum += Math.max(0, Math.floor(Number(item.count) || 0));
    }
  }
  return sum;
}

/**
 * 从当前背包中按策略挑选下一笔待执行的合成配对（按等级升序，3 级起，跳过 1-2 级与未勾选系列）。
 *
 * @param {object} params 选择参数
 * @param {Array<object>} params.bagItems 最新背包物品列表
 * @param {Map<number, object>} [params.gemInfos] 宝石模板映射
 * @param {object} params.config 规范化后的合成配置
 * @param {Set<number>} [params.blockedCharmIds] 因无符且无法补买而跳过的合成符 ID 集合
 * @returns {{ itemId: number, name: string, family: string, level: number, plan: object, gemBagItemIds: number[], mixedBound: boolean } | null}
 */
export function selectNextSynthCandidate({
  bagItems,
  gemInfos = null,
  config,
  blockedCharmIds = new Set(),
}) {
  const enabledSet = new Set(config.enabledFamilies || []);
  if (enabledSet.size === 0) return null;

  /** @type {Map<string, { itemId: number, name: string, family: string, level: number, boundStacks: Array<{ bagId: number, count: number }>, unboundStacks: Array<{ bagId: number, count: number }> }>} */
  const groups = new Map();

  for (const bagItem of Array.isArray(bagItems) ? bagItems : []) {
    const parsed = parseSynthesizableBagGem(bagItem, gemInfos);
    if (!parsed) continue;
    if (parsed.level < config.minLevel || parsed.level >= config.targetMaxLevel) continue;
    if (!enabledSet.has(parsed.family)) continue;

    const key = `${parsed.level}:${parsed.itemId}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        itemId: parsed.itemId,
        name: parsed.name,
        family: parsed.family,
        level: parsed.level,
        boundStacks: [],
        unboundStacks: [],
      };
      groups.set(key, group);
    }
    if (parsed.isBound) {
      group.boundStacks.push({ bagId: parsed.bagId, count: parsed.count });
    } else {
      group.unboundStacks.push({ bagId: parsed.bagId, count: parsed.count });
    }
  }

  // 按等级升序（先合 3 级再合 4 级再合 5 级，保证链式向上合成），同级按 itemId 排序
  const ordered = [...groups.values()].sort((a, b) => a.level - b.level || a.itemId - b.itemId);

  const pickIdsFromStacks = (stacks, need) => {
    const ids = [];
    for (const s of stacks) {
      const take = Math.min(s.count, need - ids.length);
      for (let i = 0; i < take; i += 1) {
        ids.push(s.bagId);
      }
      if (ids.length >= need) break;
    }
    return ids.length === need ? ids : null;
  };

  for (const group of ordered) {
    const plan = getOptimalStepPlan(group.level, config.level3Strategy);
    if (!plan) continue;
    if (plan.useCharm && blockedCharmIds.has(plan.charmId)) continue;

    // 1. 优先纯绑定组
    const pureBound = pickIdsFromStacks(group.boundStacks, plan.units);
    if (pureBound) {
      return {
        itemId: group.itemId,
        name: group.name,
        family: group.family,
        level: group.level,
        plan,
        gemBagItemIds: pureBound,
        mixedBound: false,
      };
    }

    // 2. 其次纯非绑定组
    const pureUnbound = pickIdsFromStacks(group.unboundStacks, plan.units);
    if (pureUnbound) {
      return {
        itemId: group.itemId,
        name: group.name,
        family: group.family,
        level: group.level,
        plan,
        gemBagItemIds: pureUnbound,
        mixedBound: false,
      };
    }

    // 3. 若允许混搭绑定与非绑定，最后再合并凑齐
    if (!config.avoidMixBound) {
      const mixed = pickIdsFromStacks([...group.boundStacks, ...group.unboundStacks], plan.units);
      if (mixed) {
        return {
          itemId: group.itemId,
          name: group.name,
          family: group.family,
          level: group.level,
          plan,
          gemBagItemIds: mixed,
          mixedBound: true,
        };
      }
    }
  }

  return null;
}

/**
 * 创建空的宝石合成历史持久化数据结构。
 *
 * @returns {{ version: number, buckets: Record<string, object>, totals: object, records: Array<object> }}
 */
export function createEmptyGemSynthHistory() {
  return {
    version: 1,
    buckets: {},
    totals: {
      runs: 0,
      lowCharmsUsed: 0,
      highCharmsUsed: 0,
      lowCharmsBought: 0,
      highCharmsBought: 0,
      yuanbaoSpent: 0,
      copperSpent: 0,
    },
    records: [],
  };
}

/**
 * 规范化已持久化的宝石合成历史结构，兼容缺省或历史损坏字段。
 *
 * @param {object | null | undefined} raw 原始持久化对象
 * @returns {{ version: number, buckets: Record<string, object>, totals: object, records: Array<object> }}
 */
export function normalizeGemSynthHistory(raw) {
  const empty = createEmptyGemSynthHistory();
  if (!raw || typeof raw !== 'object') return empty;

  const buckets = {};
  if (raw.buckets && typeof raw.buckets === 'object') {
    for (const [key, item] of Object.entries(raw.buckets)) {
      if (!item || typeof item !== 'object') continue;
      const fromLevel = Math.floor(Number(item.fromLevel) || 0);
      const toLevel = Math.floor(Number(item.toLevel) || fromLevel + 1);
      const units = Math.floor(Number(item.units) || 0);
      const successRate = Number(item.successRate) || 0;
      const attempts = Math.max(0, Math.floor(Number(item.attempts) || 0));
      const successes = Math.max(0, Math.min(attempts, Math.floor(Number(item.successes) || 0)));
      const fails = Math.max(0, attempts - successes);
      if (fromLevel < 1 || units < 1 || attempts <= 0) continue;
      buckets[key] = {
        fromLevel,
        toLevel,
        units,
        successRate,
        attempts,
        successes,
        fails,
        gemsConsumed: Math.max(0, Math.floor(Number(item.gemsConsumed) || attempts * units)),
      };
    }
  }

  const rawTotals = raw.totals && typeof raw.totals === 'object' ? raw.totals : {};
  const totals = {
    runs: Math.max(0, Math.floor(Number(rawTotals.runs) || 0)),
    lowCharmsUsed: Math.max(0, Math.floor(Number(rawTotals.lowCharmsUsed) || 0)),
    highCharmsUsed: Math.max(0, Math.floor(Number(rawTotals.highCharmsUsed) || 0)),
    lowCharmsBought: Math.max(0, Math.floor(Number(rawTotals.lowCharmsBought) || 0)),
    highCharmsBought: Math.max(0, Math.floor(Number(rawTotals.highCharmsBought) || 0)),
    yuanbaoSpent: Math.max(0, Math.floor(Number(rawTotals.yuanbaoSpent) || 0)),
    copperSpent: Math.max(0, Math.floor(Number(rawTotals.copperSpent) || 0)),
  };

  const records = Array.isArray(raw.records)
    ? raw.records
        .filter((r) => r && typeof r === 'object' && r.sourceName)
        .slice(0, MAX_HISTORY_RECORDS)
        .map((r) => ({
          id: String(r.id || `${r.at || 0}-${r.seq || 0}`),
          at: Number(r.at) || 0,
          family: String(r.family || ''),
          sourceName: String(r.sourceName || ''),
          targetName: String(r.targetName || ''),
          fromLevel: Math.floor(Number(r.fromLevel) || 0),
          toLevel: Math.floor(Number(r.toLevel) || 0),
          units: Math.floor(Number(r.units) || 0),
          successRate: Number(r.successRate) || 0,
          charmName: String(r.charmName || ''),
          boughtCharm: Boolean(r.boughtCharm),
          success: Boolean(r.success),
          message: String(r.message || ''),
        }))
    : [];

  return {
    version: 1,
    buckets,
    totals,
    records,
  };
}

/**
 * 将一次一键合成执行产生的步骤与消耗合并入累计历史记录（不可变返回新对象）。
 *
 * @param {object | null | undefined} currentRaw 当前已保存历史
 * @param {object} runData 本次合成执行数据
 * @param {Array<object>} runData.steps 逐次合成步骤列表
 * @param {{ low?: number, high?: number }} [runData.charmsUsed] 本次消耗符统计
 * @param {{ low?: number, high?: number, yuanbaoSpent?: number, copperSpent?: number }} [runData.charmsBought] 本次自动买符统计
 * @param {number} [runData.at] 执行时间戳（毫秒）
 * @returns {{ version: number, buckets: Record<string, object>, totals: object, records: Array<object> }}
 */
export function appendRunToGemSynthHistory(currentRaw, { steps = [], charmsUsed = {}, charmsBought = {}, at = Date.now() } = {}) {
  const next = normalizeGemSynthHistory(currentRaw);
  const validSteps = Array.isArray(steps) ? steps.filter((s) => s && typeof s === 'object') : [];
  if (validSteps.length === 0) return next;

  next.totals.runs += 1;
  next.totals.lowCharmsUsed += Math.max(0, Math.floor(Number(charmsUsed.low) || 0));
  next.totals.highCharmsUsed += Math.max(0, Math.floor(Number(charmsUsed.high) || 0));
  next.totals.lowCharmsBought += Math.max(0, Math.floor(Number(charmsBought.low) || 0));
  next.totals.highCharmsBought += Math.max(0, Math.floor(Number(charmsBought.high) || 0));
  next.totals.yuanbaoSpent += Math.max(0, Math.floor(Number(charmsBought.yuanbaoSpent) || 0));
  next.totals.copperSpent += Math.max(0, Math.floor(Number(charmsBought.copperSpent) || 0));

  const newRecords = [];
  for (let i = 0; i < validSteps.length; i += 1) {
    const st = validSteps[i];
    const fromLevel = Math.floor(Number(st.fromLevel) || 0);
    const toLevel = Math.floor(Number(st.toLevel) || fromLevel + 1);
    const units = Math.floor(Number(st.units) || 0);
    const successRate = Number(st.successRate) || 0;
    const succeeded = Boolean(st.success);
    const stepAt = Number(st.at) || at;

    if (fromLevel >= 1 && units >= 1) {
      const key = `${fromLevel}->${toLevel}:${units}:${successRate}`;
      const bucket = next.buckets[key] || {
        fromLevel,
        toLevel,
        units,
        successRate,
        attempts: 0,
        successes: 0,
        fails: 0,
        gemsConsumed: 0,
      };
      bucket.attempts += 1;
      if (succeeded) bucket.successes += 1;
      else bucket.fails += 1;
      bucket.gemsConsumed += units;
      next.buckets[key] = bucket;
    }

    newRecords.push({
      id: `${stepAt}-${st.seq ?? i + 1}-${i}`,
      at: stepAt,
      family: String(st.family || ''),
      sourceName: String(st.sourceName || ''),
      targetName: String(st.targetName || ''),
      fromLevel,
      toLevel,
      units,
      successRate,
      charmName: String(st.charmName || ''),
      boughtCharm: Boolean(st.boughtCharm),
      success: succeeded,
      message: String(st.message || ''),
    });
  }

  // 最新记录排在最前，上限保留最近 MAX_HISTORY_RECORDS 条明细（聚合桶始终全量精确保留）
  next.records = [...newRecords.reverse(), ...next.records].slice(0, MAX_HISTORY_RECORDS);
  return next;
}

/**
 * 基于泊松二项分布计算累计宝石合成的数学期望对比统计（实测产出 vs 期望产出、胜率偏差与 Z 分数）。
 *
 * @param {object | null | undefined} rawHistory 持久化的合成历史
 * @returns {object} 含总体期望统计、分档位对比表与最近合成记录列表的展示视图
 */
export function summarizeGemSynthHistory(rawHistory) {
  const history = normalizeGemSynthHistory(rawHistory);

  const byTier = Object.entries(history.buckets)
    .map(([key, b]) => {
      const p = Math.max(0, Math.min(1, b.successRate / 100));
      const expectedSuccesses = b.attempts * p;
      const variance = b.attempts * p * (1 - p);
      const stdDev = Math.sqrt(variance);
      const deltaSuccesses = b.successes - expectedSuccesses;
      const actualRate = b.attempts > 0 ? (b.successes / b.attempts) * 100 : 0;
      const deltaRate = actualRate - b.successRate;
      const zScore = stdDev > 0 ? deltaSuccesses / stdDev : 0;
      return {
        key,
        fromLevel: b.fromLevel,
        toLevel: b.toLevel,
        units: b.units,
        theoreticalRate: b.successRate,
        attempts: b.attempts,
        successes: b.successes,
        fails: b.fails,
        gemsConsumed: b.gemsConsumed,
        actualRate: Number(actualRate.toFixed(2)),
        expectedSuccesses: Number(expectedSuccesses.toFixed(2)),
        deltaSuccesses: Number(deltaSuccesses.toFixed(2)),
        deltaRate: Number(deltaRate.toFixed(2)),
        zScore: Number(zScore.toFixed(2)),
      };
    })
    .sort((a, b) => a.fromLevel - b.fromLevel || a.units - b.units || a.theoreticalRate - b.theoreticalRate);

  let totalAttempts = 0;
  let totalSuccesses = 0;
  let totalFails = 0;
  let totalGemsConsumed = 0;
  let expectedSuccesses = 0;
  let totalVariance = 0;

  for (const b of Object.values(history.buckets)) {
    const p = Math.max(0, Math.min(1, b.successRate / 100));
    totalAttempts += b.attempts;
    totalSuccesses += b.successes;
    totalFails += b.fails;
    totalGemsConsumed += b.gemsConsumed;
    expectedSuccesses += b.attempts * p;
    totalVariance += b.attempts * p * (1 - p);
  }

  const stdDev = Math.sqrt(totalVariance);
  const deltaSuccesses = totalSuccesses - expectedSuccesses;
  const actualRate = totalAttempts > 0 ? (totalSuccesses / totalAttempts) * 100 : 0;
  const expectedRate = totalAttempts > 0 ? (expectedSuccesses / totalAttempts) * 100 : 0;
  const deltaRate = actualRate - expectedRate;
  const zScore = stdDev > 0 ? deltaSuccesses / stdDev : 0;

  let verdict = 'empty';
  let verdictLabel = '暂无合成记录';
  let verdictTone = 'neutral';
  if (totalAttempts > 0) {
    if (zScore >= 1.5) {
      verdict = 'very_lucky';
      verdictLabel = '大幅高于期望';
      verdictTone = 'lucky';
    } else if (zScore >= 0.35 || deltaSuccesses >= 0.5) {
      verdict = 'lucky';
      verdictLabel = '高于数学期望';
      verdictTone = 'lucky';
    } else if (zScore <= -1.5) {
      verdict = 'very_unlucky';
      verdictLabel = '大幅低于期望';
      verdictTone = 'unlucky';
    } else if (zScore <= -0.35 || deltaSuccesses <= -0.5) {
      verdict = 'unlucky';
      verdictLabel = '低于数学期望';
      verdictTone = 'unlucky';
    } else {
      verdict = 'expected';
      verdictLabel = '贴近数学期望';
      verdictTone = 'neutral';
    }
  }

  return {
    overall: {
      runs: history.totals.runs,
      totalAttempts,
      totalSuccesses,
      totalFails,
      totalGemsConsumed,
      actualRate: Number(actualRate.toFixed(2)),
      expectedRate: Number(expectedRate.toFixed(2)),
      deltaRate: Number(deltaRate.toFixed(2)),
      expectedSuccesses: Number(expectedSuccesses.toFixed(2)),
      deltaSuccesses: Number(deltaSuccesses.toFixed(2)),
      stdDev: Number(stdDev.toFixed(2)),
      zScore: Number(zScore.toFixed(2)),
      verdict,
      verdictLabel,
      verdictTone,
      lowCharmsUsed: history.totals.lowCharmsUsed,
      highCharmsUsed: history.totals.highCharmsUsed,
      lowCharmsBought: history.totals.lowCharmsBought,
      highCharmsBought: history.totals.highCharmsBought,
      yuanbaoSpent: history.totals.yuanbaoSpent,
      copperSpent: history.totals.copperSpent,
    },
    byTier,
    records: history.records,
    maxRecords: MAX_HISTORY_RECORDS,
  };
}

/**
 * 构建单账号背包宝石一键合成只读预览（含全量系列库存、符库存与商城价格、首轮可执行统计与历史期望统计）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {object | null} [configOverrides=null] 可选临时配置覆盖（用于前端切换选项即时预览）
 * @returns {object} 完整预览视图对象
 */
export function buildGemSynthPreview(session, configOverrides = null) {
  const store = session.characterStore;
  const role = store.role || null;
  const sectId = role?.sect != null ? Number(role.sect) : null;
  const savedConfig = session.getGemSynthConfig ? session.getGemSynthConfig() : null;
  const config = normalizeGemSynthConfig(
    configOverrides ? { ...(savedConfig || {}), ...configOverrides } : savedConfig,
    sectId,
  );

  const bagItems = Array.isArray(store.bagItems) ? store.bagItems : [];
  const shopItems = Array.isArray(session.shopStore?.items) ? session.shopStore.items : [];
  const enabledSet = new Set(config.enabledFamilies);

  /** 按系列聚合背包中 3 ~ 8 级宝石库存 */
  const inventoryByFamily = new Map();
  let ignoredLowLevelCount = 0;

  for (const item of bagItems) {
    const parsed = parseSynthesizableBagGem(item, store.gemInfos);
    if (!parsed) continue;
    if (parsed.level < MIN_SYNTH_LEVEL) {
      ignoredLowLevelCount += parsed.count;
      continue;
    }
    let rec = inventoryByFamily.get(parsed.family);
    if (!rec) {
      rec = {
        family: parsed.family,
        levels: {},
        totalEligibleCount: 0,
      };
      inventoryByFamily.set(parsed.family, rec);
    }
    const lvKey = String(parsed.level);
    if (!rec.levels[lvKey]) {
      rec.levels[lvKey] = { level: parsed.level, total: 0, bound: 0, unbound: 0 };
    }
    rec.levels[lvKey].total += parsed.count;
    if (parsed.isBound) rec.levels[lvKey].bound += parsed.count;
    else rec.levels[lvKey].unbound += parsed.count;
    if (parsed.level < config.targetMaxLevel) {
      rec.totalEligibleCount += parsed.count;
    }
  }

  // 合并标准目录与背包中可能出现的新宝石系列
  const familyEntries = [];
  const seenFamilies = new Set();
  for (const meta of GEM_FAMILY_CATALOG) {
    seenFamilies.add(meta.family);
    const inv = inventoryByFamily.get(meta.family);
    const levels = inv ? Object.values(inv.levels).sort((a, b) => a.level - b.level) : [];
    const synthableLevels = levels.filter((lv) => lv.level >= config.minLevel && lv.level < config.targetMaxLevel);
    let readyAttempts = 0;
    for (const lv of synthableLevels) {
      const plan = getOptimalStepPlan(lv.level, config.level3Strategy);
      if (!plan) continue;
      readyAttempts += config.avoidMixBound
        ? Math.floor(lv.bound / plan.units) + Math.floor(lv.unbound / plan.units)
        : Math.floor(lv.total / plan.units);
    }
    familyEntries.push({
      ...meta,
      enabled: enabledSet.has(meta.family),
      levels,
      totalInRange: synthableLevels.reduce((sum, lv) => sum + lv.total, 0),
      readyAttempts,
    });
  }
  for (const [family, inv] of inventoryByFamily.entries()) {
    if (seenFamilies.has(family)) continue;
    const levels = Object.values(inv.levels).sort((a, b) => a.level - b.level);
    const synthableLevels = levels.filter((lv) => lv.level >= config.minLevel && lv.level < config.targetMaxLevel);
    let readyAttempts = 0;
    for (const lv of synthableLevels) {
      const plan = getOptimalStepPlan(lv.level, config.level3Strategy);
      if (!plan) continue;
      readyAttempts += config.avoidMixBound
        ? Math.floor(lv.bound / plan.units) + Math.floor(lv.unbound / plan.units)
        : Math.floor(lv.total / plan.units);
    }
    familyEntries.push({
      family,
      attrLabel: '其他宝石',
      group: 'advanced',
      gemType: '',
      element: null,
      enabled: enabledSet.has(family),
      levels,
      totalInRange: synthableLevels.reduce((sum, lv) => sum + lv.total, 0),
      readyAttempts,
    });
  }

  const lowCharmBag = inspectBagCharms(bagItems, LOW_SYNTH_CHARM_ID);
  const highCharmBag = inspectBagCharms(bagItems, HIGH_SYNTH_CHARM_ID);
  const lowCharmShop = findCharmShopOffer(shopItems, LOW_SYNTH_CHARM_ID);
  const highCharmShop = findCharmShopOffer(shopItems, HIGH_SYNTH_CHARM_ID);

  // 统计当前已勾选系列中可直接启动的首轮合成次数与所需符类型
  let readyLowCharmAttempts = 0;
  let readyHighCharmAttempts = 0;
  let selectedGemCount = 0;
  for (const entry of familyEntries) {
    if (!entry.enabled) continue;
    selectedGemCount += entry.totalInRange;
    for (const lv of entry.levels) {
      if (lv.level < config.minLevel || lv.level >= config.targetMaxLevel) continue;
      const plan = getOptimalStepPlan(lv.level, config.level3Strategy);
      if (!plan) continue;
      const tries = config.avoidMixBound
        ? Math.floor(lv.bound / plan.units) + Math.floor(lv.unbound / plan.units)
        : Math.floor(lv.total / plan.units);
      if (plan.charmId === LOW_SYNTH_CHARM_ID) readyLowCharmAttempts += tries;
      else if (plan.charmId === HIGH_SYNTH_CHARM_ID) readyHighCharmAttempts += tries;
    }
  }

  const townInfo = resolveGemTownInfo(store);
  const inRestrictedMap = townInfo.currentMapId != null && RESTRICTED_MAP_IDS.has(townInfo.currentMapId);

  return {
    accountId: session.config.id,
    label: session.config.label,
    onlineReady: isSessionOnlineWithRole(session),
    busy: Boolean(
      session.gemSynthBusy || session.yuanbaoTransferBusy || session.itemTransferBusy || session.recycleBusy,
    ),
    inRestrictedMap,
    inGemTown: townInfo.currentInGemTown,
    role: role
      ? {
          id: role.id,
          nickname: role.nickname || '',
          sect: role.sect ?? null,
          level: role.level ?? 1,
          mapId: role.mapId ?? null,
          money: Number(role.money ?? role.moneyCopper ?? 0) || 0,
          yuanbao: Number(role.yuanbao) || 0,
        }
      : null,
    config,
    presets: SECT_GEM_PRESETS,
    charms: {
      low: {
        itemId: LOW_SYNTH_CHARM_ID,
        name: CHARM_NAMES[LOW_SYNTH_CHARM_ID],
        bagTotal: lowCharmBag.total,
        bagBound: lowCharmBag.boundCount,
        bagUnbound: lowCharmBag.unboundCount,
        shopOffer: lowCharmShop,
      },
      high: {
        itemId: HIGH_SYNTH_CHARM_ID,
        name: CHARM_NAMES[HIGH_SYNTH_CHARM_ID],
        bagTotal: highCharmBag.total,
        bagBound: highCharmBag.boundCount,
        bagUnbound: highCharmBag.unboundCount,
        shopOffer: highCharmShop,
      },
    },
    families: familyEntries,
    summary: {
      ignoredLowLevelCount,
      selectedGemCount,
      readyLowCharmAttempts,
      readyHighCharmAttempts,
      totalReadyAttempts: readyLowCharmAttempts + readyHighCharmAttempts,
      lowCharmShortfall: Math.max(0, readyLowCharmAttempts - lowCharmBag.total),
      highCharmShortfall: Math.max(0, readyHighCharmAttempts - highCharmBag.total),
    },
    history: summarizeGemSynthHistory(session.getGemSynthHistory ? session.getGemSynthHistory() : null),
  };
}

/**
 * 为单账号执行背包高阶宝石一键最优合成：
 * 暂停托管 -> 停战 -> 必要时切换至含宝石商人的主城 -> 按 3 级起最优策略链式合成并按需单张补符 -> 恢复原地图与托管状态。
 *
 * @param {object} params 执行参数
 * @param {import('./account-session.mjs').AccountSession} params.session 目标账号会话
 * @param {object | null} [params.configOverrides=null] 可选配置覆盖（执行前自动持久化）
 * @param {number} [params.commandTimeoutMs=10000] 单条协议超时毫秒
 * @param {number} [params.battleStopTimeoutMs=2500] 停战等待超时毫秒
 * @param {number} [params.stepDelayMs=60] 连续合成间隔毫秒
 * @param {number} [params.maxSteps=200] 单次一键执行最大合成步数上限
 * @returns {Promise<object>} 完整合成结果统计与明细日志
 */
export async function executeSmartGemSynth({
  session,
  configOverrides = null,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  battleStopTimeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS,
  busyWaitTimeoutMs = DEFAULT_BUSY_WAIT_TIMEOUT_MS,
  stepDelayMs = DEFAULT_STEP_DELAY_MS,
  maxSteps = DEFAULT_MAX_STEPS,
}) {
  if (!isSessionOnlineWithRole(session)) {
    throw createHttpError(400, '目标账号当前未在线或角色数据尚未加载，无法合成宝石');
  }
  if (session.takeoverActive || session.connectionState === 'yielded') {
    throw createHttpError(400, '目标账号当前处于弹窗接管或让位状态，请先恢复接管');
  }
  if (session.yuanbaoTransferBusy) {
    throw createHttpError(409, '目标账号正在执行元宝归集，请稍后再试');
  }
  if (session.itemTransferBusy) {
    throw createHttpError(409, '目标账号正在执行物品归集，请稍后再试');
  }
  if (session.recycleBusy) {
    throw createHttpError(409, '目标账号正在执行物品回收，请稍后再试');
  }

  const store = session.characterStore;
  const sectId = store.role?.sect != null ? Number(store.role.sect) : null;
  const savedConfig = session.getGemSynthConfig ? session.getGemSynthConfig() : null;
  const config = normalizeGemSynthConfig(
    configOverrides ? { ...(savedConfig || {}), ...configOverrides } : savedConfig,
    sectId,
  );
  if (configOverrides && session.saveGemSynthConfig) {
    session.saveGemSynthConfig(config);
  }

  if (config.enabledFamilies.length === 0) {
    throw createHttpError(400, '请至少勾选一种需要自动合成的宝石系列');
  }

  const townInfo = resolveGemTownInfo(store);
  if (townInfo.currentMapId != null && RESTRICTED_MAP_IDS.has(townInfo.currentMapId)) {
    throw createHttpError(400, '角色当前位于副本、试炼或活动地图中，请先返回主城或野外后再执行一键合成');
  }

  const initialCandidate = selectNextSynthCandidate({
    bagItems: store.bagItems,
    gemInfos: store.gemInfos,
    config,
  });
  if (!initialCandidate) {
    return {
      ok: true,
      accountId: session.config.id,
      config,
      totalAttempts: 0,
      successCount: 0,
      failCount: 0,
      consumedGemsByName: {},
      producedGemsByName: {},
      charmsUsed: { low: 0, high: 0 },
      charmsBought: { low: 0, high: 0, yuanbaoSpent: 0, copperSpent: 0 },
      stopReason: '背包中暂无符合条件（3 级及以上且已勾选）的可合成宝石',
      warnings: [],
      steps: [],
      switchedTown: false,
      restoredMap: false,
      preview: buildGemSynthPreview(session),
    };
  }

  // 暂停托管并标记忙碌，屏蔽看门狗误干预
  session.setGemSynthBusy?.(true);
  const wasAutopilotEnabled = Boolean(session.controller?.enabled);
  if (wasAutopilotEnabled) {
    session.controller.pause('正在执行一键智能合成宝石', false);
  }

  let switchedTown = false;
  let restoredMap = false;
  const originalMapId = townInfo.currentMapId;
  const warnings = [];
  const steps = [];
  const consumedGemsByName = {};
  const producedGemsByName = {};
  const charmsUsed = { low: 0, high: 0 };
  const charmsBought = { low: 0, high: 0, yuanbaoSpent: 0, copperSpent: 0 };
  let totalAttempts = 0;
  let successCount = 0;
  let failCount = 0;
  let stopReason = '背包中已勾选的 3 级及以上宝石已全部合成完毕';

  const blockedCharmIds = new Set();

  /**
   * 尝试确保背包中至少有一张指定合成符（优先背包绑定符 -> 背包非绑符 -> 开启自动购买时按需商城买 1 张）。
   *
   * @param {number} charmId 合成符模板 ID
   * @returns {Promise<{ ok: boolean, bagId?: number, bought?: boolean, reason?: string }>}
   */
  const ensureSynthCharm = async (charmId) => {
    const bagCheck = inspectBagCharms(store.bagItems, charmId);
    if (bagCheck.preferredBagId != null) {
      return { ok: true, bagId: bagCheck.preferredBagId, bought: false };
    }
    const charmName = CHARM_NAMES[charmId] || `合成符#${charmId}`;
    if (!config.autoBuyCharm) {
      return {
        ok: false,
        reason: `背包缺少「${charmName}」（未开启自动购买）`,
      };
    }

    const offer = await ensureShopOfferLoaded(
      session,
      (items) => findCharmShopOffer(items, charmId),
      {
        preferredCategories: [{ category1: '元宝商城', category2: '珍宝' }],
        preferYuanbao: true,
        commandTimeoutMs,
      },
    );
    if (!offer) {
      return {
        ok: false,
        reason: `商店中未找到「${charmName}」，无法自动购买`,
      };
    }

    if (offer.currencyType === 2) {
      const currentYuanbao = Number(store.role?.yuanbao) || 0;
      if (currentYuanbao < offer.price) {
        return {
          ok: false,
          reason: `元宝不足，无法自动购买「${charmName}」（需 ${offer.price} 元宝，当前 ${currentYuanbao} 元宝）`,
        };
      }
    } else {
      const currentMoney = Number(store.role?.money ?? store.role?.moneyCopper ?? 0) || 0;
      if (currentMoney < offer.price) {
        return {
          ok: false,
          reason: `铜币不足，无法自动购买「${charmName}」（需 ${offer.price} 铜币，当前 ${currentMoney} 铜币）`,
        };
      }
    }

    const buyRes = await sendGameCommand(
      session,
      'SHOP_BUY',
      { shopItemId: offer.shopItemId, count: 1 },
      'SHOP_BUY_RESPONSE',
      commandTimeoutMs,
    );
    const hasBuySnapshot = Boolean(
      buyRes?.data?.role ||
        buyRes?.data?.bagItems ||
        buyRes?.data?.roleInfo?.role ||
        buyRes?.data?.roleInfo?.bagItems,
    );
    if (!hasBuySnapshot) {
      await sendGameCommand(session, 'ROLE_SYNC', {}, 'ROLE_SYNC_RESPONSE', commandTimeoutMs).catch(() => {});
    }

    if (charmId === LOW_SYNTH_CHARM_ID) charmsBought.low += 1;
    else charmsBought.high += 1;
    if (offer.currencyType === 2) charmsBought.yuanbaoSpent += offer.price;
    else charmsBought.copperSpent += offer.price;

    const refreshedCheck = inspectBagCharms(store.bagItems, charmId);
    if (refreshedCheck.preferredBagId == null) {
      return {
        ok: false,
        reason: `已购买「${charmName}」但未在背包中定位到该物品`,
      };
    }
    return { ok: true, bagId: refreshedCheck.preferredBagId, bought: true };
  };

  const STALE_BAG_ERR_RE = /不存在|不足|未找到|已变化|已消耗/;
  const PRECONDITION_REJECT_RE =
    /不存在|不足|未找到|已变化|已消耗|前往|洛阳|商人|工坊|地图|背包已满|空间不足|战斗|参数|无效/;
  let retriedStaleBagSync = false;

  try {
    await waitControllerNotBusy(session, busyWaitTimeoutMs);
    await stopBattleAndWaitIdle(session, battleStopTimeoutMs);

    // 若增量协议曾标记失步待同步，启动合成前先执行一次 ROLE_SYNC 刷新权威背包
    if (store.rewardSyncPending) {
      await sendGameCommand(session, 'ROLE_SYNC', {}, 'ROLE_SYNC_RESPONSE', commandTimeoutMs).catch(() => {});
    }

    // 若不在含宝石商人的城镇，自动切城（停战后再复核一次当前位置；若上一轮战斗结算尚未落到 idle 则补发一次停战）
    const latestTownInfo = resolveGemTownInfo(store);
    if (!latestTownInfo.currentInGemTown) {
      if (latestTownInfo.townMapId == null) {
        throw createHttpError(400, '未找到可进入的宝石商人城镇地图');
      }
      if (session.gameClient.getBattleState().stage !== 'idle') {
        await stopBattleAndWaitIdle(session, battleStopTimeoutMs);
      }
      await sendGameCommand(
        session,
        'ENTER_MAP',
        { mapId: latestTownInfo.townMapId },
        'ENTER_MAP_RESPONSE',
        commandTimeoutMs,
      );
      switchedTown = true;
      session.controller?.log('一键合宝石：已自动回城前往宝石工坊', 'info');
    }

    const stepCap = Math.max(1, Math.min(600, Math.floor(Number(maxSteps) || DEFAULT_MAX_STEPS)));

    while (totalAttempts < stepCap) {
      if (!isSessionOnlineWithRole(session)) {
        stopReason = '账号连接中断，已停止后续合成';
        warnings.push(stopReason);
        break;
      }

      const candidate = selectNextSynthCandidate({
        bagItems: store.bagItems,
        gemInfos: store.gemInfos,
        config,
        blockedCharmIds,
      });
      if (!candidate) {
        if (warnings.length > 0 && totalAttempts === 0) {
          stopReason = warnings[0];
        } else if (warnings.length > 0) {
          stopReason = `已完成可执行合成（部分因合成符不足跳过：${warnings[warnings.length - 1]}）`;
        } else if (retriedStaleBagSync && totalAttempts === 0) {
          stopReason = '同步最新背包后暂无符合条件（3 级及以上且已勾选）的可合成宝石';
        }
        break;
      }

      let charmBagId = null;
      let boughtThisStep = false;
      if (candidate.plan.useCharm) {
        try {
          const charmResult = await ensureSynthCharm(candidate.plan.charmId);
          if (!charmResult.ok) {
            blockedCharmIds.add(candidate.plan.charmId);
            if (!warnings.includes(charmResult.reason)) {
              warnings.push(charmResult.reason);
            }
            continue;
          }
          charmBagId = charmResult.bagId;
          boughtThisStep = Boolean(charmResult.bought);
        } catch (buyErr) {
          const reason = `自动购买「${candidate.plan.charmName}」失败：${buyErr?.message || '未知错误'}`;
          blockedCharmIds.add(candidate.plan.charmId);
          if (!warnings.includes(reason)) warnings.push(reason);
          continue;
        }
      }

      const beforeSourceUnits = countBagUnitsByItemId(store.bagItems, candidate.itemId);
      const payload = {
        gemBagItemIds: candidate.gemBagItemIds,
        ...(charmBagId != null ? { charmBagItemId: charmBagId } : {}),
      };

      let synthPacket;
      try {
        synthPacket = await sendGameCommand(
          session,
          'GEM_SYNTH',
          payload,
          'GEM_SYNTH_RESPONSE',
          commandTimeoutMs,
          { rejectOnFail: false },
        );
      } catch (err) {
        const msg = err?.message || '合成指令异常';
        await sendGameCommand(session, 'ROLE_SYNC', {}, 'ROLE_SYNC_RESPONSE', commandTimeoutMs).catch(() => {});
        if (!retriedStaleBagSync && STALE_BAG_ERR_RE.test(msg)) {
          retriedStaleBagSync = true;
          session.controller?.log(`一键合宝石：检测到背包缓存过期（${msg}），已同步最新背包后重试`, 'warning');
          continue;
        }
        warnings.push(`合成「${candidate.name}」中止：${msg}`);
        stopReason = `合成中止：${msg}`;
        break;
      }

      const hasRoleSnapshot = Boolean(synthPacket?.data?.role || synthPacket?.data?.roleInfo?.role);
      const packetMsg = String(synthPacket?.message || '').trim();
      let alreadySyncedRole = false;

      if (synthPacket?.success === false && !hasRoleSnapshot) {
        // 无角色快照的失败回包：先通过 ROLE_SYNC 核验背包材料是否真实消耗，防止前置/系统拒绝触发 200 次空打循环并污染期望统计
        const syncRes = await sendGameCommand(
          session,
          'ROLE_SYNC',
          {},
          'ROLE_SYNC_RESPONSE',
          commandTimeoutMs,
        ).catch(() => null);
        alreadySyncedRole = true;
        const hasSyncedSnapshot = Boolean(syncRes?.data?.role || syncRes?.data?.roleInfo?.role);
        const afterSourceUnits = countBagUnitsByItemId(store.bagItems, candidate.itemId);
        const materialsConsumed =
          hasSyncedSnapshot &&
          afterSourceUnits <= beforeSourceUnits - candidate.plan.units &&
          !PRECONDITION_REJECT_RE.test(packetMsg);

        if (!materialsConsumed) {
          if (!retriedStaleBagSync && hasSyncedSnapshot && STALE_BAG_ERR_RE.test(packetMsg)) {
            retriedStaleBagSync = true;
            session.controller?.log(`一键合宝石：检测到背包缓存过期（${packetMsg}），已同步最新背包后重试`, 'warning');
            continue;
          }
          const rejectReason = packetMsg || '服务端拒绝本次合成请求';
          warnings.push(`合成「${candidate.name}」中止：${rejectReason}`);
          stopReason = `合成中止：${rejectReason}`;
          break;
        }
      }

      // 确保 CharacterStore 与服务端最新背包同步（真实概率合成失败时同样会消耗宝石与符）
      if (synthPacket?.data?.role) {
        store.setCharacterData(synthPacket.data);
      } else if (synthPacket?.data?.roleInfo?.role) {
        store.setCharacterData(synthPacket.data.roleInfo);
      } else if (!alreadySyncedRole) {
        await sendGameCommand(session, 'ROLE_SYNC', {}, 'ROLE_SYNC_RESPONSE', commandTimeoutMs).catch(() => {});
      }

      if (
        synthPacket?.success === false &&
        hasRoleSnapshot &&
        countBagUnitsByItemId(store.bagItems, candidate.itemId) > beforeSourceUnits - candidate.plan.units
      ) {
        // 即使附带 roleInfo，只要源宝石数量并未扣减，即属于未执行合成的前置拒绝，立即安全中止
        const rejectReason = packetMsg || '服务端拒绝本次合成请求';
        warnings.push(`合成「${candidate.name}」中止：${rejectReason}`);
        stopReason = `合成中止：${rejectReason}`;
        break;
      }

      totalAttempts += 1;
      consumedGemsByName[candidate.name] = (consumedGemsByName[candidate.name] || 0) + candidate.plan.units;
      if (candidate.plan.useCharm) {
        if (candidate.plan.charmId === LOW_SYNTH_CHARM_ID) charmsUsed.low += 1;
        else charmsUsed.high += 1;
      }

      const targetName = `${candidate.family}(${candidate.level + 1}级)`;
      const succeeded = synthPacket?.success !== false;
      if (succeeded) {
        successCount += 1;
        producedGemsByName[targetName] = (producedGemsByName[targetName] || 0) + 1;
      } else {
        failCount += 1;
      }

      steps.push({
        seq: totalAttempts,
        at: Date.now(),
        sourceName: candidate.name,
        targetName,
        family: candidate.family,
        fromLevel: candidate.level,
        toLevel: candidate.level + 1,
        units: candidate.plan.units,
        successRate: candidate.plan.successRate,
        charmName: candidate.plan.charmName,
        boughtCharm: boughtThisStep,
        success: succeeded,
        message: synthPacket?.message || (succeeded ? '宝石合成成功' : '宝石合成失败'),
      });

      if (stepDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, stepDelayMs));
      }
    }

    if (totalAttempts >= stepCap) {
      stopReason = `已达到单次一键合成上限（${stepCap} 次），可再次点击继续合成剩余宝石`;
    }

    if (steps.length > 0 && session.appendGemSynthHistory) {
      session.appendGemSynthHistory({
        steps,
        charmsUsed,
        charmsBought,
        at: Date.now(),
      });
    }

    session.controller?.log(
      `一键合宝石完成：共合成 ${totalAttempts} 次（成功 ${successCount} / 失败 ${failCount}），补买低级符 ${charmsBought.low} 张、高级符 ${charmsBought.high} 张`,
      successCount > 0 ? 'success' : 'info',
    );
  } finally {
    // 若中途切过城，尝试切回原地图（秦皇地宫二层 20055 仅支持组队进入，交由恢复托管后自动重进队伍）
    if (
      switchedTown &&
      originalMapId != null &&
      originalMapId !== PARTY_ONLY_MAP_ID &&
      originalMapId !== store.role?.mapId &&
      isSessionOnlineWithRole(session)
    ) {
      try {
        await sendGameCommand(
          session,
          'ENTER_MAP',
          { mapId: originalMapId },
          'ENTER_MAP_RESPONSE',
          commandTimeoutMs,
        );
        restoredMap = true;
      } catch {
        // 切回失败交由原托管自动导航恢复
      }
    }

    session.setGemSynthBusy?.(false);

    if (wasAutopilotEnabled && isSessionOnlineWithRole(session) && !session.controller?.enabled) {
      try {
        await session.controller.start();
      } catch {
        // 恢复失败交由保活巡检兜底
      }
    }
  }

  const runExpectedSuccesses = Number(
    steps.reduce((sum, st) => sum + (Number(st.successRate) || 0) / 100, 0).toFixed(2),
  );
  const runDeltaSuccesses = Number((successCount - runExpectedSuccesses).toFixed(2));

  return {
    ok: true,
    accountId: session.config.id,
    config,
    totalAttempts,
    successCount,
    failCount,
    expectedSuccesses: runExpectedSuccesses,
    deltaSuccesses: runDeltaSuccesses,
    consumedGemsByName,
    producedGemsByName,
    charmsUsed,
    charmsBought,
    stopReason,
    warnings,
    steps,
    switchedTown,
    restoredMap,
    preview: buildGemSynthPreview(session),
  };
}
