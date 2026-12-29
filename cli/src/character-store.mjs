/**
 * 角色状态与商店状态仓库：精确复刻 tl2 前端 Pinia character / shop store 与属性计算公式。
 */

const DEFAULT_INVENTORY_CAPACITY = { equip: 72, prop: 72, mat: 72 };

/** 燕侯血玉装备模板 ID 列表 */
const BLOOD_JADE_TEMPLATE_IDS = [
  10401002, 10403002, 10404002, 10405001, 10410001, 10420004, 10422013, 10423021,
];

/** 燕侯血玉 3 件满星套装 1.1 倍乘区覆盖的攻击属性键 */
const BLOOD_JADE_ATK_KEYS = ['extAtk', 'intAtk', 'iceAtk', 'fireAtk', 'holyAtk', 'poisonAtk'];

/** 宝石子类型编号到属性键名的映射 */
const GEM_SUBTYPE_ATTR = {
  1: 'hp',
  2: 'mp',
  3: 'ext_atk',
  4: 'int_atk',
  5: 'ext_def',
  6: 'int_def',
  7: 'precision',
  8: 'avoidance',
  9: 'crit_rate',
  10: 'crit_def',
  11: 'ice_atk',
  12: 'fire_atk',
  13: 'poison_atk',
  14: 'holy_atk',
  15: 'ice_def',
  16: 'fire_def',
  17: 'poison_def',
  18: 'holy_def',
  19: 'ice_ignore_def',
  20: 'fire_ignore_def',
  21: 'poison_ignore_def',
  22: 'holy_ignore_def',
  23: 'strength',
  24: 'spirit',
  25: 'vitality',
  26: 'concentration',
  27: 'agility',
};

/** 装备强化等级对应的基础属性百分比加成表 */
const ENHANCE_PERCENT_MAP = {
  1: 10,
  2: 20,
  3: 30,
  4: 45,
  5: 65,
  6: 90,
  7: 120,
  8: 155,
  9: 195,
};

/** 被动技能属性名到角色属性字段的映射 */
const PASSIVE_ATTR_MAP = {
  HP: 'hp',
  MP: 'mp',
  EXT_ATK: 'extAtk',
  INT_ATK: 'intAtk',
  EXT_DEF: 'extDef',
  INT_DEF: 'intDef',
  FIRE_ATK: 'fireAtk',
  ICE_ATK: 'iceAtk',
  POISON_ATK: 'poisonAtk',
  HOLY_ATK: 'holyAtk',
  CRIT_RATE: 'critRate',
  CRIT_DEF: 'critDef',
  PRECISION: 'precision',
  AVOIDANCE: 'avoidance',
  FIRE_DEF: 'fireDef',
  ICE_DEF: 'iceDef',
  POISON_DEF: 'poisonDef',
  HOLY_DEF: 'holyDef',
  ICE_IGNORE_DEF: 'iceIgnoreDef',
  FIRE_IGNORE_DEF: 'fireIgnoreDef',
  POISON_IGNORE_DEF: 'poisonIgnoreDef',
  HOLY_IGNORE_DEF: 'holyIgnoreDef',
};

/** 背包装备部位排序权重 */
const EQUIP_SLOT_ORDER = {
  1: 1,
  2: 2,
  3: 3,
  10: 4,
  4: 5,
  9: 6,
  11: 7,
  5: 8,
  6: 9,
  7: 10,
  8: 11,
};

/** 自动出售默认设置 */
const DEFAULT_AUTO_SELL = {
  enabled: false,
  byLevelEnabled: true,
  maxLevel: 20,
  byPowerEnabled: false,
  maxPower: 200,
  sellCondition: 'or',
  protectPotentialUpgrades: true,
  protectBlueOrHigher: true,
  protectAppraised: false,
  protectEnhancedOrGemmed: true,
  autoSellOnDrop: true,
};

/**
 * 规范化背包容量配置。
 *
 * @param {object} [rawCapacity] 服务端下发的容量对象
 * @returns {{ equip: number, prop: number, mat: number }} 规范化后的背包容量
 */
export function normalizeInventoryCapacity(rawCapacity) {
  const result = { ...DEFAULT_INVENTORY_CAPACITY };
  for (const key of ['equip', 'prop', 'mat']) {
    const val = rawCapacity?.[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) {
      result[key] = val;
    }
  }
  return result;
}

/**
 * 创建归零的角色属性模板对象（对应 tl2_shared.js Al()）。
 *
 * @returns {object} 全属性初始化为 0 的对象
 */
export function createEmptyAttributes() {
  return {
    level: 0,
    upgradeExp: 0,
    hp: 0,
    mp: 0,
    extAtk: 0,
    intAtk: 0,
    extDef: 0,
    intDef: 0,
    critRate: 0,
    critDef: 0,
    avoidance: 0,
    precision: 0,
    iceAtk: 0,
    fireAtk: 0,
    poisonAtk: 0,
    holyAtk: 0,
    iceDef: 0,
    fireDef: 0,
    poisonDef: 0,
    holyDef: 0,
    iceIgnoreDef: 0,
    fireIgnoreDef: 0,
    poisonIgnoreDef: 0,
    holyIgnoreDef: 0,
  };
}

/**
 * 判断装备是否为燕侯血玉装备。
 *
 * @param {object} equip 装备实例
 * @returns {boolean} 是否属于燕侯血玉装备
 */
export function isBloodJadeEquip(equip) {
  return BLOOD_JADE_TEMPLATE_IDS.includes(Number(equip?.tmplId ?? equip?.equipTmpl?.id));
}

/**
 * 获取装备指定附加词条的血玉强化等级（0-3，对应 tl2_shared.js gn()）。
 *
 * @param {object} equip 装备实例
 * @param {string} statKey 词条键名
 * @returns {number} 血玉等级（0 表示未强化或非血玉装备）
 */
export function getBloodJadeLevel(equip, statKey) {
  if (!isBloodJadeEquip(equip)) return 0;
  const lv = equip?.bloodJade?.[statKey];
  return Number.isInteger(lv) && lv >= 1 && lv <= 3 ? lv : 0;
}

/**
 * 判断单件血玉装备是否 5 条附加属性全部满 3 级血玉（对应 tl2_shared.js fc()）。
 *
 * @param {object} equip 装备实例
 * @returns {boolean} 是否满阶血玉
 */
export function isBloodJadeMaxed(equip) {
  if (!isBloodJadeEquip(equip)) return false;
  try {
    const extra = typeof equip.extraStats === 'string'
      ? JSON.parse(equip.extraStats)
      : equip.extraStats;
    if (!extra || Array.isArray(extra) || Object.keys(extra).length !== 5) return false;
    return Object.entries(extra).every(
      ([key, val]) => typeof val === 'number' && val > 0 && getBloodJadeLevel(equip, key) === 3,
    );
  } catch {
    return false;
  }
}

/**
 * 判断已穿戴装备是否激活燕侯血玉 3 件套 1.1 倍攻击乘区（对应 tl2_shared.js hc()）。
 *
 * @param {Array<object>} equipments 装备列表
 * @returns {boolean} 是否激活 3 件满阶血玉
 */
export function hasBloodJadeThreeSet(equipments) {
  const uniqueMaxed = new Set(
    equipments
      .filter((eq) => eq.isEquipped && isBloodJadeMaxed(eq))
      .map((eq) => eq.tmplId ?? eq.equipTmpl?.id),
  );
  return uniqueMaxed.size >= 3;
}

/**
 * 获取装备强化等级对应的加成百分比（对应 tl2_shared.js Pc()）。
 *
 * @param {number} enhanceLevel 强化等级
 * @returns {number} 百分比数值（如 30 表示 +30%）
 */
export function getEnhancePercent(enhanceLevel) {
  return ENHANCE_PERCENT_MAP[enhanceLevel] || 0;
}

/**
 * 解析装备鉴定评分字段（对应 tl2_shared.js Tc()）。
 *
 * @param {string | object | null} rawAppraisal 鉴定数据
 * @returns {{ extScore: number, intScore: number }} 外攻/内攻鉴定万分比评分
 */
export function parseAppraisalStats(rawAppraisal) {
  if (!rawAppraisal) return { extScore: 0, intScore: 0 };
  try {
    const parsed = typeof rawAppraisal === 'string' ? JSON.parse(rawAppraisal) : rawAppraisal;
    return {
      extScore: Number(parsed.extScore || parsed.ext_score || 0),
      intScore: Number(parsed.intScore || parsed.int_score || 0),
    };
  } catch {
    return { extScore: 0, intScore: 0 };
  }
}

/**
 * 解析宝石对象附带的属性条目列表（对应 tl2_shared.js jc()）。
 *
 * @param {object} gem 宝石信息对象
 * @returns {Array<{ key: string, value: number }>} 属性键值对列表
 */
export function parseGemAttributes(gem) {
  if (!gem) return [];
  const rawAttrs = gem.gemAttributes ?? { [gem.subType]: gem.value };
  return Object.entries(rawAttrs).flatMap(([subType, val]) => {
    const key = GEM_SUBTYPE_ATTR[Number(subType)] || null;
    return key && Number.isFinite(val) ? [{ key, value: val }] : [];
  });
}

/**
 * 将属性增量累加到目标属性对象上（对应 tl2_shared.js be()，支持蛇形转驼峰及 allAtk/allDef 展开）。
 *
 * @param {object} target 目标属性对象
 * @param {string} rawKey 属性名（驼峰或下划线）
 * @param {number} value 属性数值
 */
export function addAttribute(target, rawKey, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const key = rawKey.includes('_')
    ? rawKey.toLowerCase().replace(/_([a-z])/g, (_, ch) => ch.toUpperCase())
    : rawKey;
  if (key === 'allAtk' || key === 'allDef') {
    const suffix = key === 'allAtk' ? 'Atk' : 'Def';
    for (const elem of ['ice', 'fire', 'poison', 'holy']) {
      target[`${elem}${suffix}`] += value;
    }
    return;
  }
  const template = createEmptyAttributes();
  if (key in template && key !== 'level' && key !== 'upgradeExp') {
    target[key] += value;
  }
}

/**
 * 计算单个套装在当前装备下的激活状态与生效词条（对应 tl2_shared.js vc()）。
 *
 * @param {object} equipSet 套装定义
 * @param {Array<object>} equipments 角色装备列表
 * @param {Map<number, object>} [allEquipTemplates=new Map()] 全量装备模板表
 * @returns {object} 包含 groups/equippedCount/requiredCount/active/tiers/effects 的套装状态
 */
export function computeEquipSetState(equipSet, equipments, allEquipTemplates = new Map()) {
  const equippedTmplIds = new Set(
    equipments.filter((eq) => eq.isEquipped).map((eq) => eq.tmplId),
  );
  const resolveTmpl = (id) =>
    allEquipTemplates.get(id) ?? equipments.find((eq) => eq.tmplId === id)?.equipTmpl;
  const uniqueIds = [...new Set(equipSet.equipTmplIds || [])];
  let memberGroups = equipSet.memberGroups;
  if (!memberGroups) {
    const weapons = uniqueIds.filter((id) => resolveTmpl(id)?.slotType === 1);
    memberGroups = uniqueIds
      .filter((id) => resolveTmpl(id)?.slotType !== 1)
      .map((id) => [id]);
    if (weapons.length) {
      memberGroups.unshift(weapons);
    }
  }
  const flatIds = memberGroups.flat();
  const valid =
    uniqueIds.length > 0 &&
    uniqueIds.every((id) => Boolean(resolveTmpl(id))) &&
    flatIds.length === uniqueIds.length &&
    new Set(flatIds).size === uniqueIds.length &&
    flatIds.every((id) => uniqueIds.includes(id)) &&
    memberGroups.every((group) => group.length > 0);
  const groups = memberGroups.map((ids) => ({
    ids,
    slotType: resolveTmpl(ids[0])?.slotType,
    isWeapon: resolveTmpl(ids[0])?.slotType === 1,
    equipped: ids.some((id) => equippedTmplIds.has(id)),
  }));
  const equippedCount = groups.filter((g) => g.equipped).length;
  const requiredCount = groups.length;
  let parsedEffects = {};
  try {
    parsedEffects = typeof equipSet.effects === 'string'
      ? JSON.parse(equipSet.effects || '{}')
      : equipSet.effects || {};
  } catch {
    parsedEffects = {};
  }
  const tiers = (equipSet.bonusTiers ?? [{ pieces: requiredCount, effects: parsedEffects }]).map(
    (tier) => ({
      ...tier,
      active: valid && tier.pieces > 0 && equippedCount >= tier.pieces,
    }),
  );
  const effects = {};
  for (const tier of tiers) {
    if (!tier.active) continue;
    for (const [k, v] of Object.entries(tier.effects ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        effects[k] = (effects[k] ?? 0) + v;
      }
    }
  }
  return {
    groups,
    equippedCount,
    requiredCount,
    active: valid && equippedCount === requiredCount,
    tiers,
    effects,
  };
}

/**
 * 提取背包物品或装备条目的唯一标识字符串（优先使用 64 位精确雪花 ID `exactId`）。
 *
 * @param {object} entity 物品或装备对象
 * @returns {string} 唯一标识字符串，缺失时返回空串
 */
function getEntityKey(entity) {
  const raw = entity?.exactId ?? entity?.id;
  return raw != null ? String(raw) : '';
}

/**
 * 安全解析可能为 JSON 字符串的对象结构。
 *
 * @param {unknown} raw 原始字段
 * @returns {object | null} 解析后的纯对象或 null
 */
function parseJsonObjectSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return Array.isArray(raw) ? null : raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 规范化单件背包装备对象字段。
 *
 * @param {object} eq 原始装备对象
 * @returns {object} 规范化后的装备对象
 */
function normalizeBagEquipment(eq) {
  return {
    ...eq,
    isEquipped: Boolean(eq?.isEquipped),
    isAppraisal: Boolean(eq?.isAppraisal),
    appraisalStats: eq?.appraisalStats ?? '[]',
    equipTmpl: eq?.equipTmpl || {},
  };
}

/**
 * 将单件装备的基础、强化、刻铭、重铸、秦武、灵装、附加、血玉、宝石与鉴定属性叠加到目标属性对象。
 *
 * @param {object} target 目标属性对象
 * @param {object} equip 装备实例
 * @param {Function} [getGem] 按宝石 ID 查询宝石信息的回调
 */
export function applyEquipStats(target, equip, getGem) {
  if (!equip || !equip.equipTmpl) return;
  try {
    const baseStats = typeof equip.equipTmpl.baseStats === 'string'
      ? JSON.parse(equip.equipTmpl.baseStats || '{}')
      : equip.equipTmpl.baseStats || {};
    const enhancePct = getEnhancePercent(equip.enhanceLevel || 0);
    const tmplId = Number(equip.tmplId ?? equip.equipTmpl.id);
    const reforge = parseJsonObjectSafe(equip.reforge);
    const reforgeVal =
      reforge && reforge.value != null && reforge.value !== '' ? Number(reforge.value) : NaN;
    const hasReforge = Boolean(
      reforge &&
        typeof reforge.key === 'string' &&
        reforge.key.trim().length > 0 &&
        Number.isFinite(reforgeVal) &&
        reforgeVal >= 0,
    );

    Object.entries(baseStats).forEach(([key, rawVal]) => {
      const baseVal = typeof rawVal === 'number' ? rawVal : Number(rawVal) || 0;
      const scaled = Math.round(
        baseVal * (1 + enhancePct / 100 + (equip.inscribed ? 0.1 : 0) + (hasReforge ? 0.1 : 0)),
      );
      const finalVal =
        tmplId === 11200001 && ['critRate', 'crit_rate'].includes(key)
          ? Math.min(15, scaled)
          : scaled;
      addAttribute(target, key, finalVal);
    });

    if (tmplId >= 661001 && tmplId <= 661006) {
      const qinwu =
        parseJsonObjectSafe(equip.qinwu) ??
        parseJsonObjectSafe(parseJsonObjectSafe(equip.affixData)?.qinwu);
      if (Array.isArray(qinwu?.affixes)) {
        for (const affix of qinwu.affixes) {
          if (affix && typeof affix.key === 'string') {
            addAttribute(target, affix.key, Number(affix.value));
          }
        }
      }
    } else if (equip.extraStats) {
      const extra = typeof equip.extraStats === 'string'
        ? JSON.parse(equip.extraStats)
        : equip.extraStats;
      if (extra && typeof extra === 'object') {
        Object.entries(extra).forEach(([key, val]) => {
          if (typeof val === 'number') {
            addAttribute(target, key, Math.round(val * (1 + getBloodJadeLevel(equip, key) * 0.1)));
          }
        });
      }
    }

    const spirit = parseJsonObjectSafe(equip.spirit);
    if (Array.isArray(spirit?.lines)) {
      for (const line of spirit.lines) {
        if (line && typeof line.key === 'string') {
          addAttribute(target, line.key, Number(line.value));
        }
      }
    }
    if (hasReforge) {
      addAttribute(target, reforge.key.trim(), reforgeVal);
    }

    if (equip.gemSlots && getGem) {
      const slots = typeof equip.gemSlots === 'string'
        ? JSON.parse(equip.gemSlots)
        : equip.gemSlots;
      if (Array.isArray(slots)) {
        slots.forEach((gemId) => {
          if (gemId > 0) {
            const gem = getGem(gemId);
            if (gem) {
              parseGemAttributes(gem).forEach(({ key, value }) => addAttribute(target, key, value));
            }
          }
        });
      }
    }

    const appraisal = parseAppraisalStats(equip.appraisalStats);
    const reqLevel = equip.equipTmpl?.reqLevel ?? 1;
    if (equip.isAppraisal && [1, 12].includes(equip.equipTmpl?.slotType) && reqLevel >= 50) {
      const extBase = Number(baseStats.ext_atk ?? baseStats.extAtk ?? 0);
      const intBase = Number(baseStats.int_atk ?? baseStats.intAtk ?? 0);
      target.extAtk += Math.round((extBase * (appraisal.extScore || 0)) / 1e4);
      target.intAtk += Math.round((intBase * (appraisal.intScore || 0)) / 1e4);
    }
  } catch {
    // 忽略单件畸形装备数据，保持与前端一致的容错行为
  }
}

/**
 * 计算角色面板战力评分（对应 tl2_shared.js wc()）。
 *
 * @param {object} attrs 属性对象
 * @returns {number} 取整战力值
 */
export function computeCombatPower(attrs) {
  return Math.floor(
    attrs.hp * 0.3 +
      attrs.mp * 0.2 +
      (attrs.extAtk + attrs.intAtk) * 4 +
      (attrs.extDef + attrs.intDef) * 3 +
      (attrs.critRate + attrs.precision) * 5 +
      (attrs.critDef + attrs.avoidance) * 3 +
      (attrs.iceAtk + attrs.fireAtk + attrs.poisonAtk + attrs.holyAtk) * 2 +
      (attrs.iceDef + attrs.fireDef + attrs.poisonDef + attrs.holyDef) * 1.5,
  );
}

/**
 * 计算角色最终面板属性（与 tl2_shared.js Cc() 100% 一致，含计算先后顺序）。
 *
 * @param {number} level 角色等级
 * @param {Map<number, object>} levelTmpls 等级基础属性模板 Map
 * @param {Array<object>} equipments 角色装备数组
 * @param {Map<number, object>} gemInfos 宝石信息 Map
 * @param {Array<object>} skills 技能列表
 * @param {Array<object>} equipSets 套装定义列表
 * @param {Map<number, object>} [allEquipTemplates=new Map()] 全量装备模板 Map
 * @returns {object} 最终属性面板对象
 */
export function computeFinalAttributes(
  level,
  levelTmpls,
  equipments,
  gemInfos,
  skills,
  equipSets,
  allEquipTemplates = new Map(),
) {
  const attrs = { ...createEmptyAttributes(), level };
  if (!levelTmpls || !levelTmpls.has(level)) return attrs;
  Object.assign(attrs, levelTmpls.get(level));

  const equipped = (equipments || []).filter((eq) => eq.isEquipped);
  equipped.forEach((eq) => applyEquipStats(attrs, eq, (gemId) => gemInfos?.get(gemId)));

  const setBonuses = createEmptyAttributes();
  (equipSets || []).forEach((equipSet) => {
    const { effects } = computeEquipSetState(equipSet, equipments || [], allEquipTemplates);
    Object.entries(effects).forEach(([k, v]) => addAttribute(setBonuses, k, v));
  });

  // 套装外攻/内攻先于燕侯血玉 3 件套与被动技能叠加
  attrs.extAtk += setBonuses.extAtk;
  attrs.intAtk += setBonuses.intAtk;

  if (hasBloodJadeThreeSet(equipped)) {
    for (const key of BLOOD_JADE_ATK_KEYS) {
      attrs[key] = Math.round(attrs[key] * 1.1);
    }
  }

  (skills || []).forEach((skill) => {
    if (
      skill.currentLevel > 0 &&
      skill.skillDetail?.unlockLevel <= level &&
      skill.skillDetail?.type === 3 &&
      skill.skillDetail.effectConfig
    ) {
      try {
        const effects = typeof skill.skillDetail.effectConfig === 'string'
          ? JSON.parse(skill.skillDetail.effectConfig)
          : skill.skillDetail.effectConfig;
        if (Array.isArray(effects)) {
          effects.forEach((eff) => {
            if (eff.type === 'PASSIVE_STAT') {
              const key = PASSIVE_ATTR_MAP[eff.attr];
              if (key && attrs[key] !== undefined) {
                if (eff.calc === 'MULTIPLY') {
                  attrs[key] = Math.ceil(attrs[key] * (1 + eff.base));
                } else if (eff.calc === 'PLUS') {
                  attrs[key] += eff.base;
                }
              }
            }
          });
        }
      } catch {
        // 忽略格式异常的技能配置
      }
    }
  });

  // 除 extAtk/intAtk 外的套装加成在被动技能之后叠加
  Object.entries(setBonuses).forEach(([k, v]) => {
    if (k !== 'extAtk' && k !== 'intAtk') {
      addAttribute(attrs, k, v);
    }
  });

  return attrs;
}

/**
 * 按游戏背包规则排序未穿戴装备（对应 tl2_shared.js Va()）。
 *
 * @param {Array<object>} equips 装备列表
 * @returns {Array<object>} 排序后的新数组
 */
export function sortEquipments(equips) {
  return [...equips].sort((a, b) => {
    const slotA = Number(a.equipTmpl?.slotType || 99);
    const slotB = Number(b.equipTmpl?.slotType || 99);
    const orderA = EQUIP_SLOT_ORDER[slotA] ?? slotA + 20;
    const orderB = EQUIP_SLOT_ORDER[slotB] ?? slotB + 20;
    if (orderA !== orderB) return orderA - orderB;

    const reqA = Number(a.equipTmpl?.reqLevel || 1);
    const reqB = Number(b.equipTmpl?.reqLevel || 1);
    if (reqA !== reqB) return reqB - reqA;

    const qualA = Number(a.quality || a.equipTmpl?.qualityBase || 1);
    const qualB = Number(b.quality || b.equipTmpl?.qualityBase || 1);
    if (qualA !== qualB) return qualB - qualA;

    const starA = Number(a.starLevel || 0);
    const starB = Number(b.starLevel || 0);
    if (starA !== starB) return starB - starA;

    const enhA = Number(a.enhanceLevel || 0);
    const enhB = Number(b.enhanceLevel || 0);
    if (enhA !== enhB) return enhB - enhA;

    const appA = a.isAppraisal ? 1 : 0;
    const appB = b.isAppraisal ? 1 : 0;
    if (appA !== appB) return appB - appA;
    return (a.tmplId || 0) - (b.tmplId || 0) || (a.id || 0) - (b.id || 0);
  });
}

function propCategoryOrder(item) {
  const tmpl = item.itemTmpl;
  if (!tmpl) return 99;
  const eff = tmpl.useEffect || '';
  if (eff.includes('"HP"')) return 1;
  if (eff.includes('"MP"')) return 2;
  if (tmpl.functionType === 1 || eff.includes('EXP') || eff.includes('BUFF')) return 3;
  if (tmpl.name?.includes('礼包') || tmpl.name?.includes('盒') || eff.includes('GIVE_')) return 4;
  if (
    tmpl.name?.includes('令') ||
    tmpl.name?.includes('符') ||
    tmpl.name?.includes('书') ||
    tmpl.name?.includes('钥匙')
  ) {
    return 5;
  }
  return 6;
}

/**
 * 按游戏背包规则排序道具列表（对应 tl2_shared.js Ja()）。
 *
 * @param {Array<object>} items 道具列表
 * @returns {Array<object>} 排序后的新数组
 */
export function sortProps(items) {
  return [...items].sort((a, b) => {
    const catA = propCategoryOrder(a);
    const catB = propCategoryOrder(b);
    if (catA !== catB) return catA - catB;
    const reqA = Number(a.itemTmpl?.reqLevel || 1);
    const reqB = Number(b.itemTmpl?.reqLevel || 1);
    if (reqA !== reqB) return reqB - reqA;
    const idA = Number(a.itemId || a.itemTmpl?.id || 0);
    const idB = Number(b.itemId || b.itemTmpl?.id || 0);
    if (idA !== idB) return idA - idB;
    return (b.count || 1) - (a.count || 1);
  });
}

function isGemItem(item) {
  const tmpl = item.itemTmpl;
  if (!tmpl) return false;
  return Boolean(
    (tmpl.gemLevel && tmpl.gemLevel > 0) ||
      (tmpl.gemType && tmpl.gemType.trim().length > 0) ||
      (item.itemId >= 4000 && item.itemId <= 4099),
  );
}

function matCategoryOrder(item) {
  const tmpl = item.itemTmpl;
  if (!tmpl) return 99;
  if (isGemItem(item)) return 1;
  const name = tmpl.name || '';
  if (
    name.includes('棉布') ||
    name.includes('秘银') ||
    name.includes('精铁') ||
    name.includes('打造图') ||
    name.includes('强化') ||
    name.includes('镶嵌') ||
    name.includes('打孔')
  ) {
    return 2;
  }
  if (
    name.includes('石') ||
    name.includes('玉') ||
    name.includes('万灵石') ||
    name.includes('燕弦玉')
  ) {
    return 3;
  }
  return 4;
}

/**
 * 按游戏背包规则排序材料列表（对应 tl2_shared.js Xa()）。
 *
 * @param {Array<object>} items 材料列表
 * @returns {Array<object>} 排序后的新数组
 */
export function sortMaterials(items) {
  return [...items].sort((a, b) => {
    const catA = matCategoryOrder(a);
    const catB = matCategoryOrder(b);
    if (catA !== catB) return catA - catB;
    if (catA === 1) {
      const typeA = a.itemTmpl?.gemType || '';
      const typeB = b.itemTmpl?.gemType || '';
      if (typeA !== typeB) return typeA.localeCompare(typeB, 'zh-CN');
      const lvA = Number(a.itemTmpl?.gemLevel || 0);
      const lvB = Number(b.itemTmpl?.gemLevel || 0);
      if (lvA !== lvB) return lvB - lvA;
    }
    const idA = Number(a.itemId || a.itemTmpl?.id || 0);
    const idB = Number(b.itemId || b.itemTmpl?.id || 0);
    if (idA !== idB) return idA - idB;
    return (b.count || 1) - (a.count || 1);
  });
}

/**
 * 同时排序背包物品与装备列表（已穿戴装备保持在前，对应 tl2_shared.js yo()）。
 *
 * @param {Array<object>} bagItems 背包物品
 * @param {Array<object>} equipments 装备列表
 * @returns {{ bagItems: Array<object>, equipments: Array<object> }} 排序结果
 */
export function sortBagAndEquips(bagItems, equipments) {
  const equipped = equipments.filter((eq) => eq.isEquipped);
  const unequipped = equipments.filter((eq) => !eq.isEquipped);
  const props = bagItems.filter((it) => it.itemTmpl && it.itemTmpl.type === 2);
  const mats = bagItems.filter(
    (it) => it.itemTmpl && (it.itemTmpl.type === 3 || it.itemTmpl.type === 4),
  );
  const others = bagItems.filter(
    (it) => !it.itemTmpl || (it.itemTmpl.type !== 2 && it.itemTmpl.type !== 3 && it.itemTmpl.type !== 4),
  );
  return {
    bagItems: [...sortProps(props), ...sortMaterials(mats), ...others],
    equipments: [...equipped, ...sortEquipments(unequipped)],
  };
}

function parseJsonArraySafe(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * 商店状态仓库，复刻前端 Pinia shop store。
 */
export class ShopStore {
  constructor() {
    this.items = [];
    this.isOpen = false;
    this.batchSellMode = false;
    this.selectedEquipIds = [];
  }

  /**
   * 更新商店商品列表。
   *
   * @param {Array<object>} items 商品列表
   */
  setShopItems(items) {
    this.items = Array.isArray(items) ? items : [];
  }

  /**
   * 开启批量出售模式。
   */
  startBatchSell() {
    this.batchSellMode = true;
    this.selectedEquipIds = [];
  }

  /**
   * 关闭批量出售模式。
   */
  stopBatchSell() {
    this.batchSellMode = false;
    this.selectedEquipIds = [];
  }

  /**
   * 切换选中待售装备 ID。
   *
   * @param {number | string} equipId 装备实例 ID
   */
  toggleSelectedEquip(equipId) {
    const idx = this.selectedEquipIds.indexOf(equipId);
    if (idx >= 0) this.selectedEquipIds.splice(idx, 1);
    else this.selectedEquipIds.push(equipId);
  }
}

/**
 * 角色状态仓库，精确复刻 tl2 前端 Pinia character store 的全量字段与增量更新语义。
 */
export class CharacterStore {
  /**
   * 创建角色仓库实例。
   *
   * @param {ShopStore} [shopStore=new ShopStore()] 关联的商店状态仓库
   */
  constructor(shopStore = new ShopStore()) {
    this.shopStore = shopStore;
    this.role = null;
    this.skills = [];
    this.characterSkills = null;
    this.levelTmpls = new Map();
    this.upgradeExp = null;
    this.bagItems = [];
    this.inventoryCapacity = normalizeInventoryCapacity();
    this.equipments = [];
    this.warehouseEquips = [];
    this.warehouseItems = [];
    this.warehouseLoaded = false;
    this.potionCooldowns = [];
    this.gemInfos = new Map();
    this.equipSets = [];
    this.allEquipTemplates = new Map();
    this.artifactSkillConfigs = new Map();
    this.maps = [];
    this.defConstants = new Map();
    this.isLoaded = false;
    this.isBagAutoSortEnabled = true;
    this.viewVersion = 0;
    this.lastRewardVersion = 0;
    this.rewardSyncPending = false;

    this._warehouseSorted = { equip: false, prop: false, mat: false };
    this._potionServerTime = 0;
    this._potionPending = {};
  }

  /**
   * 获取实时计算的最终面板属性。
   *
   * @returns {object} 最终属性对象
   */
  get finalAttributes() {
    return computeFinalAttributes(
      this.role?.level || 1,
      this.levelTmpls,
      this.equipments,
      this.gemInfos,
      this.skills,
      this.equipSets,
      this.allEquipTemplates,
    );
  }

  /**
   * 获取角色当前战力值。
   *
   * @returns {number} 战力值
   */
  get combatPower() {
    return this.role?.combatPower ?? 0;
  }

  /**
   * 读取角色内置自动补药配置。
   *
   * @returns {{ hp: object, mp: object }} 自动吃药配置
   */
  get autoPotionSettings() {
    const base = {
      hp: { enabled: false, threshold: 50, priority: Array(6).fill(0) },
      mp: { enabled: false, threshold: 50, priority: Array(6).fill(0) },
    };
    if (!this.role || !this.role.settings) return base;
    try {
      const parsed = typeof this.role.settings === 'string'
        ? JSON.parse(this.role.settings)
        : this.role.settings;
      return {
        hp: { ...base.hp, ...(parsed.hp || {}) },
        mp: { ...base.mp, ...(parsed.mp || {}) },
      };
    } catch {
      return base;
    }
  }

  /**
   * 写回角色内置自动补药配置。
   *
   * @param {{ hp: object, mp: object }} value 新的补药配置
   */
  set autoPotionSettings(value) {
    if (!this.role || !value) return;
    let parsed = {};
    try {
      if (this.role.settings) {
        parsed = typeof this.role.settings === 'string'
          ? JSON.parse(this.role.settings)
          : { ...this.role.settings };
      }
    } catch {
      parsed = {};
    }
    parsed.hp = value.hp;
    parsed.mp = value.mp;
    this.role.settings = JSON.stringify(parsed);
  }

  /**
   * 读取角色内置自动出售配置。
   *
   * @returns {object} 自动出售设置
   */
  get autoSellSettings() {
    if (!this.role || !this.role.settings) return { ...DEFAULT_AUTO_SELL };
    try {
      const parsed = typeof this.role.settings === 'string'
        ? JSON.parse(this.role.settings)
        : this.role.settings;
      return { ...DEFAULT_AUTO_SELL, ...(parsed.autoSell || {}) };
    } catch {
      return { ...DEFAULT_AUTO_SELL };
    }
  }

  /**
   * 写回角色内置自动出售配置。
   *
   * @param {object} value 自动出售设置
   */
  set autoSellSettings(value) {
    if (!this.role) return;
    let parsed = {};
    try {
      if (this.role.settings) {
        parsed = typeof this.role.settings === 'string'
          ? JSON.parse(this.role.settings)
          : { ...this.role.settings };
      }
    } catch {
      parsed = {};
    }
    parsed.autoSell = value;
    this.role.settings = JSON.stringify(parsed);
  }

  /**
   * 读取双倍经验状态（天灵丹）。
   *
   * @returns {{ buffExpireTime: number, lastClaim: string | null, isActive: boolean, remainingSeconds: number }} 双倍状态
   */
  get doubleExpStatus() {
    if (!this.role || !this.role.settings) {
      return { buffExpireTime: 0, lastClaim: null, isActive: false, remainingSeconds: 0 };
    }
    try {
      const parsed = typeof this.role.settings === 'string'
        ? JSON.parse(this.role.settings)
        : this.role.settings;
      const doubleExp = parsed.doubleExp || {};
      const buffExpireTime = typeof doubleExp.buffExpireTime === 'number' ? doubleExp.buffExpireTime : 0;
      const remainingSeconds = Math.max(0, Math.floor((buffExpireTime - Date.now()) / 1000));
      return {
        buffExpireTime,
        lastClaim: doubleExp.lastClaim || null,
        isActive: remainingSeconds > 0,
        remainingSeconds,
      };
    } catch {
      return { buffExpireTime: 0, lastClaim: null, isActive: false, remainingSeconds: 0 };
    }
  }

  /**
   * 同步服务端下发的药品冷却信息（对应 tl2_shared.js q()）。
   *
   * @param {object} payload 冷却数据 { serverTime, entries }
   */
  _updatePotionCooldowns(payload) {
    if (!payload || !Number.isFinite(payload.serverTime) || payload.serverTime < this._potionServerTime) {
      return;
    }
    this._potionServerTime = payload.serverTime;
    const now = Date.now();
    this.potionCooldowns = (payload.entries || [])
      .filter(
        (entry) =>
          (entry.kind === 'hp' || entry.kind === 'mp') &&
          Number.isFinite(entry.expiresAt) &&
          entry.expiresAt > payload.serverTime &&
          Number.isFinite(entry.durationMs) &&
          entry.durationMs > 0,
      )
      .map((entry) => {
        const prev = this.potionCooldowns.find((item) => item.kind === entry.kind);
        const readyAt = now + Math.min(entry.durationMs, entry.expiresAt - payload.serverTime);
        delete this._potionPending[entry.kind];
        return {
          ...entry,
          cd: entry.durationMs / 1000,
          nextAvailableAt:
            prev?.expiresAt === entry.expiresAt ? Math.min(prev.nextAvailableAt, readyAt) : readyAt,
        };
      });
  }

  /**
   * 标记正在发起吃药请求，检查是否处于冷却或等待中（对应 tl2_shared.js z()）。
   *
   * @param {Array<'hp'|'mp'>} kinds 药品类型数组
   * @returns {'cooldown' | 'pending' | null} 阻塞原因或 null
   */
  beginPotionUse(kinds) {
    const now = Date.now();
    if (this.potionCooldowns.some((entry) => kinds.includes(entry.kind) && entry.nextAvailableAt > now)) {
      return 'cooldown';
    }
    if (kinds.some((k) => (this._potionPending[k] || 0) > now)) {
      return 'pending';
    }
    kinds.forEach((k) => {
      this._potionPending[k] = now + 5000;
    });
    return null;
  }

  /**
   * 清理待确认吃药状态。
   */
  clearPotionRequests() {
    delete this._potionPending.hp;
    delete this._potionPending.mp;
  }

  /**
   * 设置是否自动整理背包。
   *
   * @param {boolean} enabled 是否启用自动排序
   */
  setBagAutoSort(enabled) {
    this.isBagAutoSortEnabled = Boolean(enabled);
    if (this.isBagAutoSortEnabled && (this.bagItems.length > 0 || this.equipments.length > 0)) {
      const sorted = sortBagAndEquips(this.bagItems, this.equipments);
      this.bagItems = sorted.bagItems;
      this.equipments = sorted.equipments;
    }
  }

  /**
   * 立即执行一次背包整理排序。
   */
  sortBagNow() {
    this.setBagAutoSort(true);
  }

  /**
   * 更新角色战力字段（对应 COMBAT_POWER_UPDATE）。
   *
   * @param {number} combatPower 最新战力值
   */
  updateCombatPower(combatPower) {
    if (this.role && Number.isFinite(Number(combatPower))) {
      this.role.combatPower = Number(combatPower);
    }
  }

  /**
   * 应用商店出售增量回包（对应 tl2_shared.js J() / applySale）。
   *
   * @param {object} saleData 增量出售响应体
   * @returns {boolean} 版本匹配并成功应用返回 true，版本不匹配需 ROLE_SYNC 返回 false
   */
  applySale(saleData) {
    if (!this.role || !saleData || String(this.role.id) !== String(saleData.roleId)) {
      return false;
    }
    if (saleData.viewVersion <= this.viewVersion) return true;
    if (saleData.baseVersion !== this.viewVersion) return false;

    const removed = new Set((saleData.removedEquipment || []).map(String));
    this.equipments = this.equipments.filter((eq) => !removed.has(getEntityKey(eq)));
    if (saleData.bagCounts && typeof saleData.bagCounts === 'object') {
      this.bagItems = this.bagItems.flatMap((item) => {
        const key = getEntityKey(item);
        const nextCount = key ? saleData.bagCounts[key] : undefined;
        if (nextCount === undefined) return [item];
        return nextCount ? [{ ...item, count: nextCount }] : [];
      });
    }
    this.role.moneyCopper = saleData.moneyCopper;
    this.role.money = Number(saleData.moneyCopper);
    this.viewVersion = saleData.viewVersion;
    return true;
  }

  /**
   * 应用新版 COMBAT_REWARD 的 `rewardDelta` 增量结算回包。
   *
   * @param {object} rewardDelta 增量奖励数据 { roleId, baseVersion, viewVersion, currentExp, moneyCopper, bagItems, equipments }
   * @returns {'applied' | 'stale' | 'resync' | 'ignore'} 处理结果状态
   */
  applyRewardDelta(rewardDelta) {
    if (!this.role || !rewardDelta || String(rewardDelta.roleId) !== String(this.role.id)) {
      return 'ignore';
    }
    const nextVer = Number(rewardDelta.viewVersion);
    if (!(nextVer > 0) || !Number.isInteger(nextVer) || nextVer <= this.lastRewardVersion) {
      return 'stale';
    }
    if (nextVer <= this.viewVersion) {
      this.lastRewardVersion = Math.max(this.lastRewardVersion, nextVer);
      return 'stale';
    }
    const hasMutation =
      rewardDelta.moneyCopper != null ||
      Array.isArray(rewardDelta.bagItems) ||
      Array.isArray(rewardDelta.equipments);
    const baseVerValid =
      rewardDelta.baseVersion != null &&
      rewardDelta.baseVersion !== '' &&
      Number.isInteger(Number(rewardDelta.baseVersion)) &&
      Number(rewardDelta.baseVersion) >= 0;
    const versionMismatch =
      this.rewardSyncPending ||
      this.lastRewardVersion > this.viewVersion ||
      (!baseVerValid ? hasMutation : Number(rewardDelta.baseVersion) !== this.viewVersion);
    this.lastRewardVersion = nextVer;
    if (versionMismatch) {
      this.rewardSyncPending = true;
      return 'resync';
    }

    const nextRole = { ...this.role };
    if (typeof rewardDelta.currentExp === 'number' && Number.isFinite(rewardDelta.currentExp)) {
      nextRole.currentExp = rewardDelta.currentExp;
    }
    if (rewardDelta.moneyCopper != null) {
      nextRole.moneyCopper = rewardDelta.moneyCopper;
      nextRole.money = Number(rewardDelta.moneyCopper);
    }
    this.role = nextRole;

    let nextBagItems = this.bagItems;
    if (Array.isArray(rewardDelta.bagItems) && rewardDelta.bagItems.length > 0) {
      const byKey = new Map(this.bagItems.map((item) => [getEntityKey(item), item]));
      for (const item of rewardDelta.bagItems) {
        const key = getEntityKey(item);
        if (key) byKey.set(key, item);
      }
      nextBagItems = [...byKey.values()];
    }

    let nextEquipments = this.equipments;
    if (Array.isArray(rewardDelta.equipments) && rewardDelta.equipments.length > 0) {
      const byKey = new Map(this.equipments.map((eq) => [getEntityKey(eq), eq]));
      for (const eq of rewardDelta.equipments) {
        const key = getEntityKey(eq);
        if (key) byKey.set(key, normalizeBagEquipment(eq));
      }
      nextEquipments = [...byKey.values()];
    }

    if (this.isBagAutoSortEnabled) {
      const sorted = sortBagAndEquips(nextBagItems, nextEquipments);
      this.bagItems = sorted.bagItems;
      this.equipments = sorted.equipments;
    } else {
      this.bagItems = nextBagItems;
      this.equipments = nextEquipments;
    }
    this.viewVersion = nextVer;
    return 'applied';
  }

  /**
   * 应用新版 WAREHOUSE_DEPOSIT_RESPONSE / WAREHOUSE_WITHDRAW_RESPONSE 增量仓库存取回包。
   *
   * @param {object} delta 仓库增量负载 { roleId, baseVersion, viewVersion, items?, equipment?, gemInfo? }
   * @returns {'applied' | 'stale' | 'resync' | 'ignore'} 处理结果状态
   */
  applyWarehouseDelta(delta) {
    if (!this.role || !delta || typeof delta !== 'object' || Array.isArray(delta)) {
      return 'ignore';
    }
    if (delta.roleId == null || String(delta.roleId) !== String(this.role.id)) {
      return 'ignore';
    }
    const nextVer = Number(delta.viewVersion);
    if (!(nextVer > 0) || !Number.isInteger(nextVer)) return 'resync';
    if (nextVer <= this.viewVersion) return 'stale';
    const baseRaw = delta.baseVersion;
    if (
      baseRaw == null ||
      baseRaw === '' ||
      !Number.isInteger(Number(baseRaw)) ||
      Number(baseRaw) < 0 ||
      Number(baseRaw) !== this.viewVersion
    ) {
      return 'resync';
    }

    const hasItems = delta.items !== undefined && delta.items !== null;
    const hasEquipment = delta.equipment !== undefined && delta.equipment !== null;
    if (hasItems === hasEquipment) return 'resync';
    const isItemMove = hasItems;
    const change = isItemMove ? delta.items : delta.equipment;
    if (!change || typeof change !== 'object' || Array.isArray(change)) return 'resync';
    if (change.bagId == null || change.warehouseId == null) return 'resync';
    if (!change.bag && !change.warehouse) return 'resync';
    if (
      !isItemMove &&
      (String(change.bagId) !== String(change.warehouseId) || (change.bag && change.warehouse))
    ) {
      return 'resync';
    }
    for (const side of [change.bag, change.warehouse]) {
      if (side?.roleId != null && String(side.roleId) !== String(delta.roleId)) {
        return 'resync';
      }
    }

    const patchList = (list, targetId, replacement, normalizeFn) => {
      let key = String(targetId);
      if (typeof targetId === 'number' && !Number.isSafeInteger(targetId)) {
        if (!replacement || Number(replacement.exactId) !== targetId) return null;
        key = getEntityKey(replacement);
      }
      if (!key) return null;
      if (replacement && getEntityKey(replacement) !== key) return null;
      const idx = list.findIndex((x) => getEntityKey(x) === key);
      if (idx < 0) {
        return replacement ? [...list, normalizeFn(replacement)] : null;
      }
      const next = [...list];
      if (replacement) next[idx] = normalizeFn(replacement);
      else next.splice(idx, 1);
      return next;
    };

    const normalizeWhItem = (item) => ({ ...item, itemTmpl: item?.itemTmpl || {} });
    const normalizeWhEquip = (eq) => ({
      ...eq,
      isEquipped: false,
      isAppraisal: Boolean(eq?.isAppraisal),
      appraisalStats: eq?.appraisalStats ?? '[]',
      equipTmpl: eq?.equipTmpl || (eq?.tmplId && this.allEquipTemplates.get(eq.tmplId)) || {},
    });

    if (isItemMove) {
      const nextBag = patchList(this.bagItems, change.bagId, change.bag, (x) => x);
      const nextWh = patchList(
        this.warehouseItems,
        change.warehouseId,
        change.warehouse,
        normalizeWhItem,
      );
      if (!nextBag || !nextWh) return 'resync';
      if (this.isBagAutoSortEnabled) {
        const sorted = sortBagAndEquips(nextBag, this.equipments);
        this.bagItems = sorted.bagItems;
      } else {
        this.bagItems = nextBag;
      }
      this.warehouseItems = nextWh;
      if (this._warehouseSorted.prop) this.sortWarehouseItems('prop');
      if (this._warehouseSorted.mat) this.sortWarehouseItems('mat');
    } else {
      const nextEquips = patchList(
        this.equipments,
        change.bagId,
        change.bag,
        normalizeBagEquipment,
      );
      const nextWhEquips = patchList(
        this.warehouseEquips,
        change.warehouseId,
        change.warehouse,
        normalizeWhEquip,
      );
      if (!nextEquips || !nextWhEquips) return 'resync';
      if (this.isBagAutoSortEnabled) {
        const sorted = sortBagAndEquips(this.bagItems, nextEquips);
        this.equipments = sorted.equipments;
      } else {
        this.equipments = nextEquips;
      }
      this.warehouseEquips = nextWhEquips;
      if (this._warehouseSorted.equip) this.sortWarehouseEquips();
      if (Array.isArray(delta.gemInfo) && delta.gemInfo.length > 0) {
        for (const gem of delta.gemInfo) {
          if (gem?.id != null) this.gemInfos.set(gem.id, gem);
        }
      }
    }

    this.viewVersion = nextVer;
    return 'applied';
  }

  /**
   * 全量或增量写入角色快照数据（对应 tl2_shared.js ys() / setCharacterData）。
   *
   * @param {object} data 服务端下发的角色数据包
   */
  setCharacterData(data) {
    if (!data || !data.role) return;
    const isFreshLoad = !this.role || !this.isLoaded;
    const switchingRole =
      this.role?.id != null &&
      data.role?.id != null &&
      String(this.role.id) !== String(data.role.id);
    if (switchingRole) {
      this.clearCharacterData();
    }
    if (data.viewVersion !== undefined && data.viewVersion !== null) {
      const incomingVer = Number(data.viewVersion);
      if (Number.isFinite(incomingVer) && incomingVer < this.viewVersion) return;
      if (Number.isFinite(incomingVer) && incomingVer > 0) {
        this.viewVersion = incomingVer;
        this.lastRewardVersion = Math.max(this.lastRewardVersion, incomingVer);
        if (this.viewVersion >= this.lastRewardVersion) {
          this.rewardSyncPending = false;
        }
      }
    }
    if (
      Array.isArray(data.shopItems) &&
      (data.shopItems.length > 0 || isFreshLoad || switchingRole)
    ) {
      this.shopStore.setShopItems(data.shopItems);
    }
    if (data.potionCooldowns) this._updatePotionCooldowns(data.potionCooldowns);

    const nextRole = isFreshLoad || switchingRole ? { ...data.role } : { ...this.role, ...data.role };
    if (
      (data.role.money === undefined || data.role.money === null) &&
      data.role.moneyCopper !== undefined &&
      data.role.moneyCopper !== null
    ) {
      nextRole.money = Number(data.role.moneyCopper) || 0;
    }
    this.role = nextRole;
    if (data.inventoryCapacity) {
      this.inventoryCapacity = normalizeInventoryCapacity(data.inventoryCapacity);
    }
    if (data.upgradeExp !== undefined) {
      this.upgradeExp = data.upgradeExp ?? null;
    } else if (isFreshLoad || switchingRole) {
      this.upgradeExp = null;
    }
    if (Array.isArray(data.skills)) {
      this.skills = data.skills;
    } else if (isFreshLoad || switchingRole) {
      this.skills = [];
    }
    if (data.characterSkills) this.characterSkills = data.characterSkills;
    if (data.maps && (isFreshLoad || switchingRole)) {
      this.equipSets = [];
      this.allEquipTemplates.clear();
    }
    this.mergeDisplayData(data);

    if (Array.isArray(data.levelTmpls)) {
      const nextLevels = new Map();
      data.levelTmpls.forEach((tmpl) => nextLevels.set(tmpl.level, tmpl));
      this.levelTmpls = nextLevels;
    }

    const hasBagItems = Array.isArray(data.bagItems);
    const hasEquipments = Array.isArray(data.equipments);
    if (hasBagItems || hasEquipments || isFreshLoad || switchingRole) {
      const bagItems = hasBagItems
        ? data.bagItems
        : isFreshLoad || switchingRole
          ? []
          : this.bagItems;
      const equipments = hasEquipments
        ? data.equipments.map((eq) => normalizeBagEquipment(eq))
        : isFreshLoad || switchingRole
          ? []
          : this.equipments;
      if (this.isBagAutoSortEnabled) {
        const sorted = sortBagAndEquips(bagItems, equipments);
        this.bagItems = sorted.bagItems;
        this.equipments = sorted.equipments;
      } else {
        this.bagItems = bagItems;
        this.equipments = equipments;
      }
    }

    if (Array.isArray(data.gemInfo)) {
      const nextGems = new Map();
      data.gemInfo.forEach((gem) => nextGems.set(gem.id, gem));
      this.gemInfos = nextGems;
    }
    if (Array.isArray(data.maps)) {
      if (isFreshLoad || switchingRole || this.maps.length === 0) {
        this.setMaps(data.maps);
      } else {
        // 同角色同步快照时，保留已通过 GET_DISPLAY_DATA(scope='map') 懒加载的地图详情与真实 NPC
        const existingById = new Map(this.maps.map((m) => [Number(m.id), m]));
        const mergedMaps = data.maps.map((raw) => {
          const prev = existingById.get(Number(raw?.id));
          if (!prev) return raw;
          const incomingRealNpcs = parseJsonArraySafe(raw?.npcs).filter(
            (n) => n && !['npc_yanwu', 'npc_yanwu_exit'].includes(String(n.id)),
          );
          const prevRealNpcs = parseJsonArraySafe(prev.npcs).filter(
            (n) => n && !['npc_yanwu', 'npc_yanwu_exit'].includes(String(n.id)),
          );
          if (incomingRealNpcs.length === 0 && (prev.detailLoaded || prevRealNpcs.length > 0)) {
            return {
              ...prev,
              ...raw,
              npcs: prev.npcs,
              monsters: raw.monsterConfig ?? raw.monsters ?? prev.monsters,
              leaders: raw.leaderConfig ?? raw.leaders ?? prev.leaders,
              bosses: raw.bossConfig ?? raw.bosses ?? prev.bosses,
              costs: raw.costConfig ?? raw.costs ?? prev.costs,
              drops: raw.dropConfig ?? raw.drops ?? prev.drops,
              detailLoaded: Boolean(raw.detailLoaded || prev.detailLoaded),
            };
          }
          return raw;
        });
        this.setMaps(mergedMaps);
      }
    }
    if (Array.isArray(data.defConstants)) {
      const nextDef = new Map();
      data.defConstants.forEach((item) => nextDef.set(item.level, item.defConstant));
      this.defConstants = nextDef;
    }
    if (data.warehouse) this.setWarehouseData(data.warehouse);
    this.isLoaded = true;
  }

  /**
   * 合并装备模板、套装与神器技能展示数据（对应 tl2_shared.js ye()）。
   *
   * @param {object} data 包含 allEquipTemplates / equipSets / artifactSkills 的数据
   */
  mergeDisplayData(data) {
    for (const tmpl of data.allEquipTemplates || []) {
      this.allEquipTemplates.set(tmpl.id, { ...this.allEquipTemplates.get(tmpl.id), ...tmpl });
    }
    for (const equipSet of data.equipSets || []) {
      const normalized = {
        ...equipSet,
        equipTmplIds: typeof equipSet.equipTmplIds === 'string'
          ? JSON.parse(equipSet.equipTmplIds)
          : equipSet.equipTmplIds,
      };
      const idx = this.equipSets.findIndex((item) => item.id === equipSet.id);
      if (idx < 0) this.equipSets.push(normalized);
      else this.equipSets[idx] = normalized;
    }
    for (const artifact of data.artifactSkills || []) {
      this.artifactSkillConfigs.set(artifact.weaponId, artifact);
    }
  }

  /**
   * 规范化并替换地图列表，自动补全演武场 NPC 与虚拟演武地图（对应 tl2_shared.js xs()）。
   *
   * @param {Array<object>} rawMaps 服务端地图列表
   */
  setMaps(rawMaps) {
    this.maps = (rawMaps || []).map((m) => {
      const npcs = parseJsonArraySafe(m.npcs);
      if (m.id === 4) {
        const idx = npcs.findIndex((n) => n.id === 'npc_yanwu');
        const yanwu = {
          id: 'npc_yanwu',
          name: '演武校尉 - 打桩',
          icon: '/src/assets/npc/xiaowei.png',
          x: 820,
          y: 280,
          width: 128,
          height: 128,
        };
        if (idx >= 0) npcs[idx] = { ...npcs[idx], ...yanwu };
        else npcs.push(yanwu);
      } else if (m.id === 20060 || m.id === 20061) {
        if (!npcs.some((n) => n.id === 'npc_yanwu_exit')) {
          npcs.push({
            id: 'npc_yanwu_exit',
            name: '演武执事',
            icon: '/src/assets/npc/xiaowei.png',
            x: 120,
            y: 120,
            width: 128,
            height: 128,
          });
        }
      }
      return {
        id: m.id,
        name: m.name,
        region: m.region,
        reqLevel: m.reqLevel,
        mapType: m.mapType,
        bgImage: m.bgImage,
        description: m.description,
        monsters: parseJsonArraySafe(m.monsterConfig ?? m.monsters),
        leaders: parseJsonArraySafe(m.leaderConfig ?? m.leaders),
        bosses: parseJsonArraySafe(m.bossConfig ?? m.bosses),
        costs: parseJsonArraySafe(m.costConfig ?? m.costs),
        drops: parseJsonArraySafe(m.dropConfig ?? m.drops),
        npcs,
        detailLoaded: m.detailLoaded,
        show: m.show,
      };
    });

    if (!this.maps.some((m) => m.id === 20060)) {
      this.maps.push({
        id: 20060,
        name: '演武场 - 单木桩',
        region: '秘境',
        reqLevel: 1,
        mapType: 0,
        bgImage: '/src/assets/maps/伪宋军领地.png',
        description: '演武测试场地（单木桩），用于测试单体爆发与技能循环输出。',
        monsters: [{ count: 1, monsterId: 90301 }],
        leaders: [],
        bosses: [],
        costs: [],
        drops: [],
        npcs: [
          {
            id: 'npc_yanwu_exit',
            name: '演武执事',
            icon: '/src/assets/npc/xiaowei.png',
            x: 120,
            y: 120,
            width: 128,
            height: 128,
          },
        ],
        show: false,
      });
    }
    if (!this.maps.some((m) => m.id === 20061)) {
      this.maps.push({
        id: 20061,
        name: '演武场 - 多木桩',
        region: '秘境',
        reqLevel: 1,
        mapType: 0,
        bgImage: '/src/assets/maps/伪宋军领地.png',
        description: '演武测试场地（6只木桩），用于测试群体攻击与多目标伤害输出。',
        monsters: [{ count: 6, monsterId: 90301 }],
        leaders: [],
        bosses: [],
        costs: [],
        drops: [],
        npcs: [
          {
            id: 'npc_yanwu_exit',
            name: '演武执事',
            icon: '/src/assets/npc/xiaowei.png',
            x: 120,
            y: 120,
            width: 128,
            height: 128,
          },
        ],
        show: false,
      });
    }
  }

  /**
   * 增量合并服务端下发的单张或多张地图详情（对应 tl2_shared.js mt()）。
   *
   * @param {Array<object>} incomingMaps 增量地图列表
   */
  mergeMaps(incomingMaps) {
    if (!Array.isArray(incomingMaps) || incomingMaps.length === 0) return;
    const prevMaps = this.maps;
    this.setMaps(incomingMaps);
    const parsedIncoming = this.maps.filter((m) => incomingMaps.some((raw) => raw.id === m.id));
    this.maps = prevMaps.map((m) => parsedIncoming.find((item) => item.id === m.id) || m);
    for (const item of parsedIncoming) {
      if (!this.maps.some((m) => m.id === item.id)) {
        this.maps.push(item);
      }
    }
  }

  /**
   * 更新装备列表（用于 EQUIP_ITEM_RESPONSE 返回数组时，对应 tl2_shared.js Ss()）。
   *
   * @param {Array<object>} rawEquips 最新装备数组
   */
  updateEquipments(rawEquips) {
    const normalized = (rawEquips || []).map((eq) => ({
      ...eq,
      isEquipped: Boolean(eq.isEquipped),
      isAppraisal: Boolean(eq.isAppraisal),
      appraisalStats: eq.appraisalStats ?? '[]',
      equipTmpl: eq.equipTmpl || {},
    }));
    if (this.isBagAutoSortEnabled) {
      const equipped = normalized.filter((eq) => eq.isEquipped);
      const unequipped = normalized.filter((eq) => !eq.isEquipped);
      this.equipments = [...equipped, ...sortEquipments(unequipped)];
    } else {
      this.equipments = normalized;
    }
  }

  /**
   * 更新仓库装备与道具数据（对应 tl2_shared.js Ts()）。
   *
   * @param {object} warehouse 仓库对象 { equips, items }
   */
  setWarehouseData(warehouse) {
    if (!warehouse) return;
    this.warehouseLoaded = true;
    this.warehouseEquips = (warehouse.equips || []).map((eq) => ({
      ...eq,
      isEquipped: false,
      isAppraisal: Boolean(eq.isAppraisal),
      appraisalStats: eq.appraisalStats ?? '[]',
      equipTmpl:
        eq.equipTmpl || (eq.tmplId && this.allEquipTemplates.get(eq.tmplId)) || {},
    }));
    this.warehouseItems = (warehouse.items || []).map((item) => ({
      ...item,
      itemTmpl: item.itemTmpl || {},
    }));
    if (this._warehouseSorted.equip) this.sortWarehouseEquips();
    if (this._warehouseSorted.prop) this.sortWarehouseItems('prop');
    if (this._warehouseSorted.mat) this.sortWarehouseItems('mat');
  }

  /**
   * 整理仓库装备顺序。
   */
  sortWarehouseEquips() {
    this._warehouseSorted.equip = true;
    this.warehouseEquips = sortEquipments(this.warehouseEquips);
  }

  /**
   * 整理仓库道具或材料顺序。
   *
   * @param {'prop' | 'mat'} [kind] 整理范围（省略则整理全部）
   */
  sortWarehouseItems(kind) {
    if (!kind || kind === 'prop') this._warehouseSorted.prop = true;
    if (!kind || kind === 'mat') this._warehouseSorted.mat = true;
    const props = this.warehouseItems.filter((it) => it.itemTmpl && it.itemTmpl.type === 2);
    const mats = this.warehouseItems.filter(
      (it) => it.itemTmpl && (it.itemTmpl.type === 3 || it.itemTmpl.type === 4),
    );
    const others = this.warehouseItems.filter(
      (it) => !it.itemTmpl || (it.itemTmpl.type !== 2 && it.itemTmpl.type !== 3 && it.itemTmpl.type !== 4),
    );
    if (kind === 'prop') {
      this.warehouseItems = [...sortProps(props), ...mats, ...others];
    } else if (kind === 'mat') {
      this.warehouseItems = [...props, ...sortMaterials(mats), ...others];
    } else {
      this.warehouseItems = [...sortProps(props), ...sortMaterials(mats), ...others];
    }
  }

  /**
   * 设置神器技能配置表（对应 GET_ARTIFACT_SKILLS_RESPONSE）。
   *
   * @param {Array<object>} list 神器技能数组
   */
  setArtifactSkillConfigs(list) {
    const next = new Map();
    if (Array.isArray(list)) {
      list.forEach((item) => next.set(item.weaponId, item));
    }
    this.artifactSkillConfigs = next;
  }

  /**
   * 清空全部角色与缓存数据（切号或重置时调用）。
   */
  clearCharacterData() {
    this.viewVersion = 0;
    this.lastRewardVersion = 0;
    this.rewardSyncPending = false;
    this.characterSkills = null;
    this._warehouseSorted = { equip: false, prop: false, mat: false };
    this.potionCooldowns = [];
    this._potionServerTime = 0;
    this.clearPotionRequests();
    this.role = null;
    this.upgradeExp = null;
    this.equipSets = [];
    this.allEquipTemplates.clear();
    this.artifactSkillConfigs.clear();
    this.maps = [];
    this.defConstants.clear();
    this.shopStore.setShopItems([]);
    this.skills = [];
    this.levelTmpls.clear();
    this.bagItems = [];
    this.inventoryCapacity = normalizeInventoryCapacity();
    this.equipments = [];
    this.warehouseEquips = [];
    this.warehouseItems = [];
    this.warehouseLoaded = false;
    this.gemInfos.clear();
    this.isLoaded = false;
  }
}
