<script setup>
/**
 * 全服道具图鉴与商会上架工作台弹窗。
 * 支持：
 * 1. 从全矩阵共享的可交易游戏物品清单中分类检索、多选批量添加商会上架规则（无需背包持有）；
 * 2. 可视化管理最多 200 条上架规则（搜索、行内调价、排序、自由输入任意自定义物品名或 ID）；
 * 3. 多行自定义文本清单快捷解析导入与导出；
 * 4. 浏览「全服道具图鉴」（融合全服装备模板、套装效果、不可交易/掉落绑定装备与全部背包道具）。
 */
import { computed, reactive, ref, watch } from 'vue';
import { message } from 'ant-design-vue';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  Copy,
  Crown,
  Database,
  FileText,
  Filter,
  Info,
  Layers,
  ListChecks,
  Lock,
  PackageSearch,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Tag,
  Trash2,
  Users,
} from 'lucide-vue-next';
import {
  COMPENDIUM_CATEGORY_TABS,
  COMPENDIUM_TRADE_FILTERS,
  EQUIP_SLOT_OPTIONS,
  buildCompendiumModel,
  filterCompendiumEntries,
  getCompendiumSourceLabel,
} from '../utils/compendium-helpers.js';
import {
  TRADE_CATEGORY_OPTIONS,
  TRADE_MAX_RULES_LIMIT,
  buildCatalogLookup,
  computeAccountTradableStock,
  formatCustomSellTextLines,
  isSameSellTarget,
  parseCustomSellTextLines,
  parseSellItemInput,
  resolveSellItemDisplayName,
  resolveSellItemInputText,
} from '../utils/trade-helpers.js';

const CATEGORY_TABS = [
  { key: 'all', label: '全部物品' },
  { key: 'in_stock', label: '背包/仓库已有' },
  { key: 'material', label: '打造材料' },
  { key: 'consumable', label: '消耗道具' },
  { key: 'pet', label: '珍兽用品' },
  { key: 'fragment', label: '秘籍残页' },
  { key: 'gem', label: '宝石' },
  { key: 'macro_cat', label: '转移大类' },
  { key: 'other', label: '其他物品' },
];

const CATEGORY_NAME_MAP = {
  gem: '宝石',
  material: '打造材料',
  consumable: '消耗道具',
  pet: '珍兽用品',
  fragment: '秘籍残页',
  macro_cat: '转移大类',
  other: '其他',
};

const GEM_LEVEL_FILTERS = [
  { value: 0, label: '全部等级' },
  { value: 1, label: '1级' },
  { value: 2, label: '2级' },
  { value: 3, label: '3级' },
  { value: 4, label: '4级' },
  { value: 5, label: '5级' },
  { value: 6, label: '6级' },
  { value: 7, label: '7级' },
  { value: 8, label: '8级' },
  { value: 9, label: '9级' },
];

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  initialTab: {
    type: String,
    default: 'catalog',
  },
  account: {
    type: Object,
    default: null,
  },
  controllerProxy: {
    type: Object,
    required: true,
  },
  catalogItems: {
    type: Array,
    default: () => [],
  },
  catalogEquipments: {
    type: Array,
    default: () => [],
  },
  catalogEquipSets: {
    type: Array,
    default: () => [],
  },
  catalogSyncedAt: {
    type: Number,
    default: null,
  },
  syncingCatalog: {
    type: Boolean,
    default: false,
  },
  onSyncCatalog: {
    type: Function,
    default: null,
  },
  onSaved: {
    type: Function,
    default: null,
  },
});

const emit = defineEmits(['update:open']);

const activeMode = ref('catalog'); // 'catalog' | 'rules' | 'text' | 'compendium'
const saving = ref(false);

// 顶层商会自动交易基础开关草稿
const tradeEnabled = ref(false);
const fromWarehouse = ref(false);
/** @type {import('vue').Ref<Array<object>>} */
const draftSellRules = ref([]);

// Tab 1: 物品清单检索状态
const catalogCategory = ref('all');
const catalogKeyword = ref('');
const gemLevelFilter = ref(0);
const pageLimit = ref(80);
const selectedCatalogKeys = ref([]);
const duplicatePolicy = ref('update'); // 'update' | 'skip'

// 批量默认上架参数
const batchForm = reactive({
  priceMode: 'unit',
  unitPrice: 10000,
  price: 10000,
  currency: 1,
  count: 10,
  maxMode: true,
  minCount: 1,
  keep: 0,
  targetMode: 'none', // 'none' | 'name' | 'id'
  targetValue: '',
});

// Tab 2: 规则列表检索与快速新增
const ruleSearch = ref('');
const quickCustomItem = ref('');

// Tab 3: 多行自定义文本编辑
const customListText = ref('');

// Tab 4: 全服道具图鉴检索与详情状态
const compendiumCategory = ref('all');
const compendiumKeyword = ref('');
const compendiumTradeFilter = ref('all');
const compendiumSlotFilter = ref(0);
const compendiumGemLevel = ref(0);
const compendiumPageLimit = ref(80);
const selectedCompendiumKey = ref('');

const catalogLookup = computed(() => buildCatalogLookup(props.catalogItems));

const bridgeState = computed(() => {
  if (!props.open) return null;
  return props.controllerProxy?.bridge?.state?.() || null;
});

const accountStock = computed(() => {
  return computeAccountTradableStock(bridgeState.value, fromWarehouse.value);
});

/**
 * 生成不冲突的规则唯一 ID。
 * @param {Set<string>} usedIds 已使用 ID 集合
 * @returns {string}
 */
function nextRuleId(usedIds) {
  const policy = globalThis.TLPolicy;
  let id = policy?.tradeRuleId?.() || `sell-${Math.random().toString(36).slice(2, 10)}`;
  while (usedIds.has(id)) {
    id += '-';
  }
  usedIds.add(id);
  return id;
}

/**
 * 克隆并规范化单条上架规则供弹窗编辑。
 * @param {object} raw 原始规则
 * @param {string} id 规则 ID
 * @returns {object}
 */
function createEditableSellRule(raw, id) {
  const item = parseSellItemInput(raw?.item ?? 0, catalogLookup.value);
  const count = Math.max(1, Math.min(9999999, Math.floor(Number(raw?.count) || 1)));
  const minCount = Math.max(1, Math.min(count, Math.floor(Number(raw?.minCount) || 1)));
  const unitPrice = Math.max(0.01, Number(Number(raw?.unitPrice || 1).toFixed(2)));
  const price = Math.max(1, Math.min(2000000000, Math.floor(Number(raw?.price) || 1)));
  return {
    id,
    on: raw?.on !== false && Boolean(item),
    item,
    inputText: resolveSellItemInputText(item, bridgeState.value, catalogLookup.value),
    currency: Number(raw?.currency) === 2 ? 2 : 1,
    priceMode: raw?.priceMode === 'unit' ? 'unit' : 'lot',
    unitPrice,
    price,
    count,
    maxMode: Boolean(raw?.maxMode),
    minCount,
    keep: Math.max(0, Math.floor(Number(raw?.keep) || 0)),
    targetName: String(raw?.targetName || '').trim(),
    targetId: String(raw?.targetId || '').trim(),
  };
}

/**
 * 从当前账号（优先读取内嵌面板尚未保存的 pending.trade，否则读取 prefs.trade）载入草稿。
 */
function hydrateFromAccount() {
  const panelPending = props.controllerProxy?.panel?.pending?.trade;
  const sourceTrade = panelPending || props.controllerProxy?.prefs?.trade || {};
  tradeEnabled.value = Boolean(sourceTrade.enabled);
  fromWarehouse.value = Boolean(sourceTrade.fromWarehouse);

  const usedIds = new Set();
  const rawSell = Array.isArray(sourceTrade.sell) ? sourceTrade.sell : [];
  draftSellRules.value = rawSell.slice(0, TRADE_MAX_RULES_LIMIT).map((r) => {
    const cleanId =
      typeof r?.id === 'string' && /^[\w-]{1,32}$/.test(r.id) && !usedIds.has(r.id)
        ? (usedIds.add(r.id), r.id)
        : nextRuleId(usedIds);
    return createEditableSellRule(r, cleanId);
  });

  selectedCatalogKeys.value = [];
  ruleSearch.value = '';
  quickCustomItem.value = '';
  customListText.value = formatCustomSellTextLines(
    draftSellRules.value,
    bridgeState.value,
    catalogLookup.value,
  );
}

watch(
  () => props.open,
  (visible) => {
    if (!visible) return;
    activeMode.value = ['catalog', 'rules', 'text', 'compendium'].includes(props.initialTab)
      ? props.initialTab
      : 'catalog';
    pageLimit.value = 80;
    compendiumPageLimit.value = 80;
    hydrateFromAccount();
  },
  { immediate: true },
);

watch([catalogCategory, catalogKeyword, gemLevelFilter], () => {
  pageLimit.value = 80;
});

watch(
  [
    compendiumCategory,
    compendiumKeyword,
    compendiumTradeFilter,
    compendiumSlotFilter,
    compendiumGemLevel,
  ],
  () => {
    compendiumPageLimit.value = 80;
  },
);

/** 融合五大类、背包未收录新物品与共享物品目录的统一展示源 */
const unifiedCatalogRows = computed(() => {
  const stock = accountStock.value;
  const rows = [];
  const seenNames = new Set();
  const seenIds = new Set();

  // 1. 五大转移大类
  for (const cat of TRADE_CATEGORY_OPTIONS) {
    rows.push({
      rowKey: `macro:${cat.key}`,
      itemValue: cat.key,
      id: null,
      name: cat.label,
      category: 'macro_cat',
      gemLevel: 0,
      reqLevel: 1,
      desc: `批量转移背包/仓库内全部未绑定${cat.name}（必须指定买家名称或角色 ID）`,
      stockCount: 0,
    });
  }

  // 2. 当前账号背包/仓库中存在但尚未进入静态清单的实时物品
  for (const entry of stock.byId.values()) {
    if (!catalogLookup.value.byId.has(entry.id)) {
      seenIds.add(entry.id);
      seenNames.add(entry.name);
      rows.push({
        rowKey: `id:${entry.id}`,
        itemValue: entry.id,
        id: entry.id,
        name: entry.name,
        category: 'other',
        gemLevel: 0,
        reqLevel: 1,
        desc: '当前角色背包/仓库实时持有物品',
        stockCount: entry.totalCount,
      });
    }
  }

  // 3. 共享完整游戏物品清单
  for (const item of props.catalogItems) {
    if (!item?.name) continue;
    if (item.id != null && seenIds.has(item.id)) continue;
    if (item.id == null && seenNames.has(item.name)) continue;
    if (item.id != null) seenIds.add(item.id);
    seenNames.add(item.name);

    const stockCount =
      (item.id != null && stock.byId.get(item.id)?.totalCount) ||
      stock.byName.get(item.name)?.totalCount ||
      0;

    rows.push({
      rowKey: item.key || (item.id != null ? `id:${item.id}` : `name:${item.name}`),
      itemValue: item.id != null ? item.id : item.name,
      id: item.id ?? null,
      name: item.name,
      category: item.category || 'other',
      gemLevel: Number(item.gemLevel) || 0,
      reqLevel: Number(item.reqLevel) || 1,
      desc: item.desc || '',
      stockCount,
    });
  }

  return rows;
});

/** 标记哪些物品已在当前草稿上架列表中 */
const configuredItemSummary = computed(() => {
  const list = draftSellRules.value;
  return {
    total: list.length,
    enabledCount: list.filter((r) => r.on && r.item).length,
    hasTarget(itemValue) {
      return list.some((r) => isSameSellTarget(r.item, itemValue, catalogLookup.value));
    },
  };
});

/** 过滤后的物品清单行 */
const filteredCatalogRows = computed(() => {
  const cat = catalogCategory.value;
  const kw = catalogKeyword.value.trim().toLowerCase();
  const gemLv = Number(gemLevelFilter.value) || 0;

  const matched = unifiedCatalogRows.value.filter((row) => {
    if (cat === 'in_stock') {
      if (row.stockCount <= 0) return false;
    } else if (cat !== 'all') {
      if (row.category !== cat) return false;
    }

    if (cat === 'gem' && gemLv > 0 && row.gemLevel !== gemLv) {
      return false;
    }

    if (kw) {
      const nameHit = row.name.toLowerCase().includes(kw);
      const idHit = row.id != null && String(row.id).includes(kw);
      const descHit = row.desc && row.desc.toLowerCase().includes(kw);
      if (!nameHit && !idHit && !descHit) return false;
    }
    return true;
  });

  // 有实时库存的排在同条件最前，方便检视
  return matched.sort((a, b) => {
    if ((a.stockCount > 0) !== (b.stockCount > 0)) {
      return a.stockCount > 0 ? -1 : 1;
    }
    return 0;
  });
});

const visibleCatalogRows = computed(() => {
  return filteredCatalogRows.value.slice(0, pageLimit.value);
});

const hasMoreCatalogRows = computed(() => {
  return filteredCatalogRows.value.length > pageLimit.value;
});

/** 全服道具图鉴聚合模型（融合可交易道具、全服装备模板、不可交易装备与套装定义） */
const compendiumModel = computed(() =>
  buildCompendiumModel({
    items: props.catalogItems,
    equipments: props.catalogEquipments,
    equipSets: props.catalogEquipSets,
    stock: accountStock.value,
  }),
);

/** 过滤后的全服道具图鉴列表 */
const filteredCompendiumEntries = computed(() =>
  filterCompendiumEntries(compendiumModel.value.entries, {
    category: compendiumCategory.value,
    keyword: compendiumKeyword.value,
    tradeFilter: compendiumTradeFilter.value,
    slotFilter: compendiumSlotFilter.value,
    gemLevel: compendiumGemLevel.value,
  }),
);

const visibleCompendiumEntries = computed(() =>
  filteredCompendiumEntries.value.slice(0, compendiumPageLimit.value),
);

const hasMoreCompendiumEntries = computed(
  () => filteredCompendiumEntries.value.length > compendiumPageLimit.value,
);

/** 当前右侧检视区选中的图鉴条目（默认展示首条匹配项） */
const activeCompendiumEntry = computed(() => {
  if (selectedCompendiumKey.value && compendiumModel.value.byEntryKey.has(selectedCompendiumKey.value)) {
    return compendiumModel.value.byEntryKey.get(selectedCompendiumKey.value);
  }
  return visibleCompendiumEntries.value[0] || null;
});

/** 当前检视装备所属的完整套装详情（含全部成员件与分档效果） */
const activeCompendiumSet = computed(() => {
  const entry = activeCompendiumEntry.value;
  if (!entry?.setId) return null;
  const rawSet = compendiumModel.value.equipSetById.get(entry.setId);
  if (!rawSet) return null;
  const members = rawSet.equipTmplIds.map((tmplId) => {
    const eq = compendiumModel.value.equipById.get(tmplId);
    return {
      id: tmplId,
      name: eq?.name || `装备 #${tmplId}`,
      slotLabel: eq?.slotLabel || '',
      entryKey: eq?.entryKey || `equip:${tmplId}`,
      exists: Boolean(eq),
    };
  });
  return {
    ...rawSet,
    members,
  };
});

const selectedKeySet = computed(() => new Set(selectedCatalogKeys.value));

const allVisibleCatalogSelected = computed(() => {
  const rows = visibleCatalogRows.value;
  return rows.length > 0 && rows.every((r) => selectedKeySet.value.has(r.rowKey));
});

/** 校验单条上架规则的警告文案 */
function validateDraftRule(rule) {
  if (!rule.item) return '请填写物品名称或选择物品';
  const isMacro = TRADE_CATEGORY_OPTIONS.some((c) => c.key === rule.item);
  if (rule.targetId && rule.targetName) return '角色 ID 与玩家名称只能填一个';
  if (isMacro && !rule.targetId && !rule.targetName) {
    return '转移大类必须填写指定买家名称或角色 ID';
  }
  const lotQty = rule.maxMode ? rule.minCount : rule.count;
  const lotPrice =
    rule.priceMode === 'unit'
      ? Math.max(1, Math.ceil((Math.round(rule.unitPrice * 100) * lotQty) / 100))
      : rule.price;
  if (lotPrice > 2000000000) return '每单价格不能超过 20 亿';
  return '';
}

const filteredDraftRules = computed(() => {
  const kw = ruleSearch.value.trim().toLowerCase();
  return draftSellRules.value
    .map((rule, index) => {
      const displayName = resolveSellItemDisplayName(
        rule.item,
        bridgeState.value,
        catalogLookup.value,
      );
      const stockCount =
        typeof rule.item === 'number'
          ? accountStock.value.byId.get(rule.item)?.totalCount || 0
          : accountStock.value.byName.get(String(rule.item))?.totalCount || 0;
      return {
        rule,
        index,
        displayName,
        stockCount,
        warning: validateDraftRule(rule),
      };
    })
    .filter((entry) => {
      if (!kw) return true;
      return (
        entry.displayName.toLowerCase().includes(kw) ||
        String(entry.rule.item).toLowerCase().includes(kw) ||
        entry.rule.targetName.toLowerCase().includes(kw) ||
        entry.rule.targetId.includes(kw)
      );
    });
});

/** Tab 3 实时解析预览 */
const customTextPreview = computed(() => {
  const targetName = batchForm.targetMode === 'name' ? batchForm.targetValue.trim() : '';
  const targetId = batchForm.targetMode === 'id' ? batchForm.targetValue.trim() : '';
  return parseCustomSellTextLines(
    customListText.value,
    {
      priceMode: batchForm.priceMode,
      unitPrice: batchForm.unitPrice,
      price: batchForm.price,
      currency: batchForm.currency,
      count: batchForm.count,
      maxMode: batchForm.maxMode,
      minCount: batchForm.minCount,
      keep: batchForm.keep,
      targetName,
      targetId,
    },
    catalogLookup.value,
  );
});

const formattedSyncTime = computed(() => {
  if (!props.catalogSyncedAt) return '内置基准库';
  try {
    return new Date(props.catalogSyncedAt).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '已同步';
  }
});

function toggleCatalogRow(rowKey) {
  if (selectedKeySet.value.has(rowKey)) {
    selectedCatalogKeys.value = selectedCatalogKeys.value.filter((k) => k !== rowKey);
  } else {
    selectedCatalogKeys.value = [...selectedCatalogKeys.value, rowKey];
  }
}

function toggleSelectAllVisible() {
  const visibleKeys = visibleCatalogRows.value.map((r) => r.rowKey);
  if (allVisibleCatalogSelected.value) {
    const removeSet = new Set(visibleKeys);
    selectedCatalogKeys.value = selectedCatalogKeys.value.filter((k) => !removeSet.has(k));
  } else {
    const merged = new Set([...selectedCatalogKeys.value, ...visibleKeys]);
    selectedCatalogKeys.value = [...merged];
  }
}

/**
 * 将物品清单中勾选的多项批量加入当前上架规则草稿。
 */
function handleAddSelectedFromCatalog() {
  if (selectedCatalogKeys.value.length === 0) {
    message.warning('请先在列表中勾选要上架的物品');
    return;
  }

  const rowMap = new Map(unifiedCatalogRows.value.map((r) => [r.rowKey, r]));
  const pickedRows = selectedCatalogKeys.value.map((k) => rowMap.get(k)).filter(Boolean);
  if (pickedRows.length === 0) return;

  const targetName = batchForm.targetMode === 'name' ? batchForm.targetValue.trim() : '';
  const targetId = batchForm.targetMode === 'id' ? batchForm.targetValue.trim() : '';

  const hasMacroWithoutTarget = pickedRows.some(
    (r) => r.category === 'macro_cat' && !targetName && !targetId,
  );
  if (hasMacroWithoutTarget) {
    message.warning('勾选了「转移大类」时，请在下方填写指定买家名称或角色 ID');
    return;
  }

  const usedIds = new Set(draftSellRules.value.map((r) => r.id));
  const nextList = [...draftSellRules.value];
  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const row of pickedRows) {
    const existingIdx = nextList.findIndex((r) =>
      isSameSellTarget(r.item, row.itemValue, catalogLookup.value),
    );
    const rulePatch = {
      on: true,
      item: row.itemValue,
      currency: batchForm.currency,
      priceMode: batchForm.priceMode,
      unitPrice: batchForm.unitPrice,
      price: batchForm.price,
      count: batchForm.count,
      maxMode: batchForm.maxMode,
      minCount: Math.min(batchForm.count, batchForm.minCount),
      keep: batchForm.keep,
      targetName,
      targetId,
    };

    if (existingIdx >= 0) {
      if (duplicatePolicy.value === 'update') {
        nextList[existingIdx] = createEditableSellRule(rulePatch, nextList[existingIdx].id);
        updated += 1;
      } else {
        skipped += 1;
      }
      continue;
    }

    if (nextList.length >= TRADE_MAX_RULES_LIMIT) {
      skipped += 1;
      continue;
    }

    nextList.push(createEditableSellRule(rulePatch, nextRuleId(usedIds)));
    added += 1;
  }

  draftSellRules.value = nextList;
  selectedCatalogKeys.value = [];
  const parts = [];
  if (added > 0) parts.push(`新增 ${added} 项`);
  if (updated > 0) parts.push(`更新 ${updated} 项`);
  if (skipped > 0) parts.push(`跳过 ${skipped} 项`);
  message.success(`已加入上架列表（${parts.join('，')}）`);
  activeMode.value = 'rules';
}

/**
 * 在规则管理页快速输入单个自定义物品名或 ID 添加。
 */
function handleQuickAddCustomRule() {
  const raw = quickCustomItem.value.trim();
  if (!raw) {
    message.warning('请输入物品名称或模板 ID');
    return;
  }
  if (draftSellRules.value.length >= TRADE_MAX_RULES_LIMIT) {
    message.warning(`上架规则已达 ${TRADE_MAX_RULES_LIMIT} 条上限`);
    return;
  }
  const parsedItem = parseSellItemInput(raw, catalogLookup.value);
  if (!parsedItem) return;

  const usedIds = new Set(draftSellRules.value.map((r) => r.id));
  const targetName = batchForm.targetMode === 'name' ? batchForm.targetValue.trim() : '';
  const targetId = batchForm.targetMode === 'id' ? batchForm.targetValue.trim() : '';

  draftSellRules.value = [
    ...draftSellRules.value,
    createEditableSellRule(
      {
        on: true,
        item: parsedItem,
        currency: batchForm.currency,
        priceMode: batchForm.priceMode,
        unitPrice: batchForm.unitPrice,
        price: batchForm.price,
        count: batchForm.count,
        maxMode: batchForm.maxMode,
        minCount: Math.min(batchForm.count, batchForm.minCount),
        keep: batchForm.keep,
        targetName,
        targetId,
      },
      nextRuleId(usedIds),
    ),
  ];
  quickCustomItem.value = '';
}

function onRuleItemInputChange(rule) {
  rule.item = parseSellItemInput(rule.inputText, catalogLookup.value);
  if (rule.item && !rule.on) {
    rule.on = true;
  }
}

function moveRule(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= draftSellRules.value.length) return;
  const copy = [...draftSellRules.value];
  const [moved] = copy.splice(index, 1);
  copy.splice(target, 0, moved);
  draftSellRules.value = copy;
}

function removeRule(index) {
  const copy = [...draftSellRules.value];
  copy.splice(index, 1);
  draftSellRules.value = copy;
}

function clearAllRules() {
  draftSellRules.value = [];
}

function syncTextFromRules() {
  customListText.value = formatCustomSellTextLines(
    draftSellRules.value,
    bridgeState.value,
    catalogLookup.value,
  );
  message.success('已从当前上架列表生成自定义文本');
}

/**
 * 将多行自定义文本应用至草稿上架列表。
 * @param {'append'|'replace'} mode 应用模式
 */
function applyCustomTextRules(mode) {
  const { rules, errors } = customTextPreview.value;
  if (errors.length > 0) {
    message.error(`第 ${errors[0].line} 行存在格式错误：${errors[0].reason}`);
    return;
  }
  if (rules.length === 0) {
    message.warning('未解析到有效的自定义物品行');
    return;
  }

  if (mode === 'replace') {
    const usedIds = new Set();
    draftSellRules.value = rules
      .slice(0, TRADE_MAX_RULES_LIMIT)
      .map((r) => createEditableSellRule(r, nextRuleId(usedIds)));
    message.success(`已用自定义列表替换，共 ${draftSellRules.value.length} 条上架规则`);
    activeMode.value = 'rules';
    return;
  }

  const usedIds = new Set(draftSellRules.value.map((r) => r.id));
  const nextList = [...draftSellRules.value];
  let added = 0;
  let updated = 0;
  for (const r of rules) {
    const existingIdx = nextList.findIndex((item) =>
      isSameSellTarget(item.item, r.item, catalogLookup.value),
    );
    if (existingIdx >= 0) {
      nextList[existingIdx] = createEditableSellRule(r, nextList[existingIdx].id);
      updated += 1;
    } else if (nextList.length < TRADE_MAX_RULES_LIMIT) {
      nextList.push(createEditableSellRule(r, nextRuleId(usedIds)));
      added += 1;
    }
  }
  draftSellRules.value = nextList;
  message.success(`已合并自定义列表（新增 ${added} 条，更新 ${updated} 条）`);
  activeMode.value = 'rules';
}

async function handleTriggerSync() {
  if (!props.onSyncCatalog) return;
  await props.onSyncCatalog(props.account?.id || '');
}

/**
 * 在全服道具图鉴中按装备模板 ID 跳转检视目标装备（常用于套装成员间互跳）。
 * @param {number} tmplId 装备模板 ID
 */
function inspectCompendiumEquipById(tmplId) {
  const key = `equip:${tmplId}`;
  if (compendiumModel.value.byEntryKey.has(key)) {
    selectedCompendiumKey.value = key;
  }
}

/**
 * 复制图鉴中选中的道具名称或模板 ID。
 * @param {string | number} rawValue 待复制内容
 * @param {string} label 提示字段名
 */
async function copyCompendiumText(rawValue, label) {
  const text = String(rawValue ?? '').trim();
  if (!text) return;
  try {
    await navigator.clipboard?.writeText(text);
    message.success(`已复制${label}：${text}`);
  } catch {
    message.info(`${label}：${text}`);
  }
}

/**
 * 将全服图鉴中可交易的背包道具一键加入当前商会上架规则草稿。
 * @param {object} entry 图鉴条目
 */
function handleAddCompendiumItemToSell(entry) {
  if (!entry?.autoTradeSupported || !entry.itemValue) return;
  const usedIds = new Set(draftSellRules.value.map((r) => r.id));
  const nextList = [...draftSellRules.value];
  const existingIdx = nextList.findIndex((r) =>
    isSameSellTarget(r.item, entry.itemValue, catalogLookup.value),
  );
  if (existingIdx >= 0) {
    message.info(`「${entry.name}」已在当前上架规则列表中`);
    activeMode.value = 'rules';
    ruleSearch.value = entry.name;
    return;
  }
  if (nextList.length >= TRADE_MAX_RULES_LIMIT) {
    message.warning(`上架规则已达 ${TRADE_MAX_RULES_LIMIT} 条上限`);
    return;
  }
  const targetName = batchForm.targetMode === 'name' ? batchForm.targetValue.trim() : '';
  const targetId = batchForm.targetMode === 'id' ? batchForm.targetValue.trim() : '';
  nextList.push(
    createEditableSellRule(
      {
        on: true,
        item: entry.itemValue,
        currency: batchForm.currency,
        priceMode: batchForm.priceMode,
        unitPrice: batchForm.unitPrice,
        price: batchForm.price,
        count: batchForm.count,
        maxMode: batchForm.maxMode,
        minCount: Math.min(batchForm.count, batchForm.minCount),
        keep: batchForm.keep,
        targetName,
        targetId,
      },
      nextRuleId(usedIds),
    ),
  );
  draftSellRules.value = nextList;
  message.success(`已将「${entry.name}」加入商会上架列表`);
  activeMode.value = 'rules';
}

/**
 * 保存当前上架规则与商会开关至后端配置，并同步刷新内嵌 TLPanel。
 */
async function handleSave() {
  if (!props.account?.id) return;
  const invalidEntry = draftSellRules.value.find((r) => r.on && validateDraftRule(r));
  if (invalidEntry) {
    const name = resolveSellItemDisplayName(
      invalidEntry.item,
      bridgeState.value,
      catalogLookup.value,
    );
    message.warning(`规则「${name}」存在问题：${validateDraftRule(invalidEntry)}`);
    activeMode.value = 'rules';
    return;
  }

  saving.value = true;
  try {
    const policy = globalThis.TLPolicy;
    const basePrefs = props.controllerProxy?.panel?.pending
      ? JSON.parse(JSON.stringify(props.controllerProxy.panel.pending))
      : JSON.parse(JSON.stringify(props.controllerProxy.prefs || {}));

    const cleanSell = draftSellRules.value.map(({ inputText: _ignored, ...rest }) => rest);
    const nextRaw = {
      ...basePrefs,
      trade: {
        ...(basePrefs.trade || {}),
        enabled: tradeEnabled.value,
        fromWarehouse: fromWarehouse.value,
        sell: cleanSell,
      },
    };

    const normalized = policy?.config ? policy.config(nextRaw) : nextRaw;
    await props.controllerProxy.updateConfig(normalized);

    if (props.controllerProxy.panel) {
      const panel = props.controllerProxy.panel;
      panel.pending = policy?.clone
        ? policy.clone(props.controllerProxy.prefs)
        : JSON.parse(JSON.stringify(props.controllerProxy.prefs));
      panel.dirty = false;
      panel.bodyDirty = true;
      panel.paint();
    }

    message.success(`已保存 ${cleanSell.length} 条商会上架规则`);
    props.onSaved?.(normalized);
    emit('update:open', false);
  } catch (err) {
    message.error(err?.message || '保存商会上架规则失败');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <a-modal
    :open="open"
    :width="1060"
    :footer="null"
    :mask-closable="false"
    destroy-on-close
    wrap-class-name="trade-catalog-modal-wrap"
    @cancel="emit('update:open', false)"
  >
    <template #title>
      <div class="modal-title-row">
        <span class="title-medallion">
          <BookOpen :size="16" />
        </span>
        <div class="title-copy">
          <span class="title-main">全服道具图鉴与商会上架工作台</span>
          <span v-if="account" class="title-sub">
            <Crown v-if="account.roleTag === 'main'" :size="12" />
            <Users v-else :size="12" />
            <span>{{ account.label }}</span>
            <span v-if="account.role?.nickname">· {{ account.role.nickname }}</span>
          </span>
        </div>
      </div>
    </template>

    <div class="catalog-workbench">
      <!-- 顶部全局开关与物品库同步状态条 -->
      <div class="workbench-topbar">
        <div class="topbar-switches">
          <label class="switch-chip">
            <a-switch v-model:checked="tradeEnabled" size="small" />
            <span>启用商会自动交易</span>
          </label>
          <label class="switch-chip">
            <a-switch v-model:checked="fromWarehouse" size="small" />
            <span>上架时自动从仓库取出</span>
          </label>
        </div>

        <div class="topbar-catalog-meta">
          <span class="catalog-stat-pill tabular-nums">
            <Database :size="12" />
            <span>
              图鉴 {{ compendiumModel.entries.length }} 项（道具 {{ catalogItems.length }} · 装备 {{ catalogEquipments.length }}）· {{ formattedSyncTime }}
            </span>
          </span>
          <a-tooltip title="从游戏前端资源与当前在线角色（全服装备模板、套装、商店、药品、珍兽书及商会挂单）同步最新图鉴与上架清单">
            <a-button
              size="small"
              :loading="syncingCatalog"
              @click="handleTriggerSync"
            >
              <RefreshCw v-if="!syncingCatalog" :size="13" />
              <span>拉取全服道具图鉴</span>
            </a-button>
          </a-tooltip>
        </div>
      </div>

      <!-- 模式切换栏 -->
      <div class="mode-bar">
        <a-segmented
          v-model:value="activeMode"
          :options="[
            { value: 'catalog', label: `商会上架选品 (${unifiedCatalogRows.length})` },
            { value: 'rules', label: `当前上架规则 (${configuredItemSummary.total}/${TRADE_MAX_RULES_LIMIT})` },
            { value: 'text', label: '自定义文本导入/导出' },
            { value: 'compendium', label: `全服道具图鉴 (${compendiumModel.entries.length})` },
          ]"
        />
      </div>

      <!-- 视图 1：从全量游戏物品清单选品 -->
      <div v-if="activeMode === 'catalog'" class="mode-pane">
        <div class="catalog-filter-bar">
          <div class="category-pills">
            <button
              v-for="cat in CATEGORY_TABS"
              :key="cat.key"
              type="button"
              class="cat-pill"
              :class="{ 'cat-pill--active': catalogCategory === cat.key }"
              @click="catalogCategory = cat.key"
            >
              {{ cat.label }}
            </button>
          </div>

          <div class="search-and-subfilter">
            <a-input
              v-model:value="catalogKeyword"
              allow-clear
              placeholder="搜索物品名称、模板 ID 或用途说明（支持离线盲选任意物品）..."
              class="catalog-search-input"
            >
              <template #prefix>
                <Search :size="14" class="muted-icon" />
              </template>
            </a-input>

            <a-select
              v-if="catalogCategory === 'gem'"
              v-model:value="gemLevelFilter"
              style="width: 124px"
              :options="GEM_LEVEL_FILTERS"
            />

            <a-button size="small" @click="toggleSelectAllVisible">
              <Check :size="13" />
              <span>{{ allVisibleCatalogSelected ? '取消本页全选' : '全选当前筛选' }}</span>
            </a-button>
          </div>
        </div>

        <div class="catalog-list-shell">
          <div class="catalog-list-head">
            <span class="col-check">选择</span>
            <span class="col-name">物品名称</span>
            <span class="col-cat">分类</span>
            <span class="col-id">模板 ID</span>
            <span class="col-desc">说明 / 当前非绑库存</span>
            <span class="col-status">状态</span>
          </div>

          <div v-if="visibleCatalogRows.length === 0" class="empty-box">
            没有匹配的物品，可直接切至「当前上架规则」或「自定义列表文本」输入任意物品名称。
          </div>

          <div v-else class="catalog-list-body">
            <div
              v-for="row in visibleCatalogRows"
              :key="row.rowKey"
              class="catalog-row"
              :class="{ 'catalog-row--selected': selectedKeySet.has(row.rowKey) }"
              @click="toggleCatalogRow(row.rowKey)"
            >
              <span class="col-check" @click.stop>
                <a-checkbox
                  :checked="selectedKeySet.has(row.rowKey)"
                  @change="toggleCatalogRow(row.rowKey)"
                />
              </span>
              <span class="col-name">
                <strong class="item-name-text">{{ row.name }}</strong>
              </span>
              <span class="col-cat">
                <span class="mini-tag">{{ CATEGORY_NAME_MAP[row.category] || '其他' }}</span>
              </span>
              <span class="col-id tabular-nums">
                {{ row.id != null ? `#${row.id}` : '按名匹配' }}
              </span>
              <span class="col-desc">
                <span v-if="row.stockCount > 0" class="stock-badge tabular-nums">
                  库存 ×{{ row.stockCount }}
                </span>
                <span class="desc-text" :title="row.desc">{{ row.desc || '—' }}</span>
              </span>
              <span class="col-status">
                <span
                  v-if="configuredItemSummary.hasTarget(row.itemValue)"
                  class="configured-badge"
                >
                  已设上架
                </span>
              </span>
            </div>

            <div v-if="hasMoreCatalogRows" class="load-more-row">
              <a-button size="small" @click="pageLimit += 100">
                加载更多（当前显示 {{ visibleCatalogRows.length }} / {{ filteredCatalogRows.length }} 项）
              </a-button>
            </div>
          </div>
        </div>

        <!-- 批量参数设置与加入按钮 -->
        <div class="batch-config-panel">
          <div class="batch-panel-head">
            <span class="batch-panel-title">
              <Layers :size="14" />
              <span>批量上架参数（将套用至勾选的 {{ selectedCatalogKeys.length }} 项物品）</span>
            </span>
            <a-select
              v-model:value="duplicatePolicy"
              size="small"
              style="width: 176px"
              :options="[
                { value: 'update', label: '已存在同名规则时：更新参数' },
                { value: 'skip', label: '已存在同名规则时：跳过保留' },
              ]"
            />
          </div>

          <div class="batch-fields-grid">
            <div class="batch-field">
              <span class="field-lbl">计价方式</span>
              <a-select
                v-model:value="batchForm.priceMode"
                size="small"
                style="width: 112px"
                :options="[
                  { value: 'unit', label: '按物品单价' },
                  { value: 'lot', label: '按每单总价' },
                ]"
              />
            </div>

            <div class="batch-field">
              <span class="field-lbl">{{ batchForm.priceMode === 'unit' ? '物品单价' : '每单总价' }}</span>
              <div class="inline-pair">
                <a-input-number
                  v-if="batchForm.priceMode === 'unit'"
                  v-model:value="batchForm.unitPrice"
                  size="small"
                  :min="0.01"
                  :step="1"
                  style="width: 116px"
                />
                <a-input-number
                  v-else
                  v-model:value="batchForm.price"
                  size="small"
                  :min="1"
                  :max="2000000000"
                  :step="100"
                  style="width: 116px"
                />
                <a-select
                  v-model:value="batchForm.currency"
                  size="small"
                  style="width: 78px"
                  :options="[
                    { value: 1, label: '铜' },
                    { value: 2, label: '元宝' },
                  ]"
                />
              </div>
            </div>

            <div class="batch-field">
              <span class="field-lbl">{{ batchForm.maxMode ? '每单最大数' : '每单固定数' }}</span>
              <a-input-number
                v-model:value="batchForm.count"
                size="small"
                :min="1"
                :max="9999999"
                style="width: 96px"
              />
            </div>

            <div class="batch-field">
              <span class="field-lbl">开启最大个数</span>
              <div class="inline-pair">
                <a-switch v-model:checked="batchForm.maxMode" size="small" />
                <a-input-number
                  v-if="batchForm.maxMode"
                  v-model:value="batchForm.minCount"
                  size="small"
                  :min="1"
                  :max="batchForm.count"
                  addon-before="最少"
                  style="width: 108px"
                />
              </div>
            </div>

            <div class="batch-field">
              <span class="field-lbl">自留数量</span>
              <a-input-number
                v-model:value="batchForm.keep"
                size="small"
                :min="0"
                style="width: 84px"
              />
            </div>

            <div class="batch-field batch-field--wide">
              <span class="field-lbl">指定买家（可选）</span>
              <div class="inline-pair">
                <a-select
                  v-model:value="batchForm.targetMode"
                  size="small"
                  style="width: 104px"
                  :options="[
                    { value: 'none', label: '公开出售' },
                    { value: 'name', label: '玩家名称' },
                    { value: 'id', label: '角色 ID' },
                  ]"
                />
                <a-input
                  v-if="batchForm.targetMode !== 'none'"
                  v-model:value="batchForm.targetValue"
                  size="small"
                  :placeholder="batchForm.targetMode === 'name' ? '输入完整玩家名称' : '输入正整数角色 ID'"
                  style="width: 150px"
                />
              </div>
            </div>

            <div class="batch-action-col">
              <a-button
                type="primary"
                :disabled="selectedCatalogKeys.length === 0"
                @click="handleAddSelectedFromCatalog"
              >
                <Plus :size="14" />
                <span>加入上架列表 ({{ selectedCatalogKeys.length }})</span>
              </a-button>
            </div>
          </div>
        </div>
      </div>

      <!-- 视图 2：可视化管理全部上架规则 -->
      <div v-else-if="activeMode === 'rules'" class="mode-pane">
        <div class="rules-toolbar">
          <div class="rules-quick-add">
            <a-input
              v-model:value="quickCustomItem"
              placeholder="直接输入任意自定义物品名或模板 ID，回车快速新增..."
              style="width: 310px"
              @press-enter="handleQuickAddCustomRule"
            >
              <template #prefix>
                <Sparkles :size="14" class="muted-icon" />
              </template>
            </a-input>
            <a-button size="small" type="primary" @click="handleQuickAddCustomRule">
              <Plus :size="13" />
              <span>新增规则</span>
            </a-button>
          </div>

          <div class="rules-right-tools">
            <a-input
              v-model:value="ruleSearch"
              allow-clear
              size="small"
              placeholder="筛选已设规则..."
              style="width: 180px"
            >
              <template #prefix>
                <Filter :size="12" class="muted-icon" />
              </template>
            </a-input>
            <a-button
              v-if="draftSellRules.length > 0"
              size="small"
              danger
              @click="clearAllRules"
            >
              <Trash2 :size="13" />
              <span>清空列表</span>
            </a-button>
          </div>
        </div>

        <div class="rules-table-shell">
          <div v-if="filteredDraftRules.length === 0" class="empty-box">
            {{ draftSellRules.length === 0 ? '当前暂无上架规则，可从「游戏物品清单选品」勾选或在上方直接输入添加。' : '没有匹配筛选条件的上架规则。' }}
          </div>

          <div v-else class="rules-list-body">
            <div
              v-for="{ rule, index, stockCount, warning } in filteredDraftRules"
              :key="rule.id"
              class="rule-edit-row"
              :class="{ 'rule-edit-row--off': !rule.on }"
            >
              <div class="rule-row-main">
                <span class="rule-idx tabular-nums">#{{ index + 1 }}</span>
                <a-switch v-model:checked="rule.on" size="small" />

                <div class="rule-item-cell">
                  <a-input
                    v-model:value="rule.inputText"
                    size="small"
                    placeholder="物品精确名称或模板 ID"
                    @change="onRuleItemInputChange(rule)"
                    @blur="onRuleItemInputChange(rule)"
                  />
                  <span v-if="stockCount > 0" class="stock-badge tabular-nums">×{{ stockCount }}</span>
                </div>

                <a-select
                  v-model:value="rule.priceMode"
                  size="small"
                  style="width: 96px"
                  :options="[
                    { value: 'unit', label: '物品单价' },
                    { value: 'lot', label: '每单总价' },
                  ]"
                />

                <a-input-number
                  v-if="rule.priceMode === 'unit'"
                  v-model:value="rule.unitPrice"
                  size="small"
                  :min="0.01"
                  style="width: 104px"
                />
                <a-input-number
                  v-else
                  v-model:value="rule.price"
                  size="small"
                  :min="1"
                  :max="2000000000"
                  style="width: 104px"
                />

                <a-select
                  v-model:value="rule.currency"
                  size="small"
                  style="width: 74px"
                  :options="[
                    { value: 1, label: '铜' },
                    { value: 2, label: '元宝' },
                  ]"
                />

                <div class="rule-qty-group">
                  <span class="mini-lbl">数量</span>
                  <a-input-number
                    v-model:value="rule.count"
                    size="small"
                    :min="1"
                    :max="9999999"
                    style="width: 76px"
                  />
                  <a-tooltip title="开启后达到最少个数即上架，最多卖到设定个数">
                    <label class="mini-chk">
                      <a-checkbox v-model:checked="rule.maxMode" />
                      <span>最大</span>
                    </label>
                  </a-tooltip>
                  <a-input-number
                    v-if="rule.maxMode"
                    v-model:value="rule.minCount"
                    size="small"
                    :min="1"
                    :max="rule.count"
                    placeholder="最少"
                    style="width: 64px"
                  />
                </div>

                <div class="rule-keep-group">
                  <span class="mini-lbl">留</span>
                  <a-input-number
                    v-model:value="rule.keep"
                    size="small"
                    :min="0"
                    style="width: 64px"
                  />
                </div>

                <a-input
                  v-model:value="rule.targetName"
                  size="small"
                  placeholder="指定玩家名(可空)"
                  style="width: 118px"
                  @change="() => { if (rule.targetName) rule.targetId = ''; }"
                />

                <div class="rule-ops">
                  <a-tooltip title="上移优先级">
                    <a-button
                      size="small"
                      type="text"
                      :disabled="index === 0"
                      @click="moveRule(index, -1)"
                    >
                      <ArrowUp :size="13" />
                    </a-button>
                  </a-tooltip>
                  <a-tooltip title="下移优先级">
                    <a-button
                      size="small"
                      type="text"
                      :disabled="index === draftSellRules.length - 1"
                      @click="moveRule(index, 1)"
                    >
                      <ArrowDown :size="13" />
                    </a-button>
                  </a-tooltip>
                  <a-tooltip title="删除此规则">
                    <a-button size="small" type="text" danger @click="removeRule(index)">
                      <Trash2 :size="13" />
                    </a-button>
                  </a-tooltip>
                </div>
              </div>

              <div v-if="warning" class="rule-warning-line">
                <AlertTriangle :size="12" />
                <span>{{ warning }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- 视图 3：多行自定义列表文本导入/导出 -->
      <div v-else-if="activeMode === 'text'" class="mode-pane">
        <div class="text-guide-card">
          <div class="text-guide-head">
            <span class="guide-title">
              <FileText :size="14" />
              <span>多行自定义上架清单语法说明（每行一条，最多 {{ TRADE_MAX_RULES_LIMIT }} 条）</span>
            </span>
            <a-button size="small" @click="syncTextFromRules">
              从当前规则生成文本
            </a-button>
          </div>
          <p class="guide-desc">
            支持仅填物品名（自动使用下方默认价格与数量），或按
            <code>物品名称或ID  价格[铜|金|元宝]  [每单数量]  [自留数量]</code>
            格式填写。例如：<code>棉布碎片 5金 10 0</code>、<code>红晶石(3级) 25 元宝 1</code>、<code>少林技能秘籍残页 150000 铜 1</code>。
          </p>
        </div>

        <a-textarea
          v-model:value="customListText"
          :rows="11"
          class="custom-list-textarea"
          placeholder="# 示例：每行一个物品名称或带价格参数&#10;棉布碎片 50000 铜 10&#10;秘银碎片 80000 铜 10&#10;红晶石(3级) 25 元宝 1&#10;珍兽技能书·猛击 80 元宝 1"
        />

        <div class="text-preview-bar">
          <div class="preview-stats">
            <span class="ok-stat">
              <ListChecks :size="14" />
              <span>已识别有效项：{{ customTextPreview.rules.length }} 条</span>
            </span>
            <span v-if="customTextPreview.errors.length > 0" class="err-stat">
              <AlertTriangle :size="14" />
              <span>
                第 {{ customTextPreview.errors[0].line }} 行格式有误：{{ customTextPreview.errors[0].reason }}
              </span>
            </span>
          </div>

          <div class="text-apply-btns">
            <a-button
              :disabled="customTextPreview.rules.length === 0 || customTextPreview.errors.length > 0"
              @click="applyCustomTextRules('append')"
            >
              追加合并至上架列表
            </a-button>
            <a-button
              type="primary"
              :disabled="customTextPreview.rules.length === 0 || customTextPreview.errors.length > 0"
              @click="applyCustomTextRules('replace')"
            >
              覆盖替换当前上架列表
            </a-button>
          </div>
        </div>
      </div>

      <!-- 视图 4：全服道具图鉴（包含不可交易装备、套装属性、基础属性与全部背包道具） -->
      <div v-else class="mode-pane compendium-pane">
        <div class="catalog-filter-bar">
          <div class="category-pills">
            <button
              v-for="cat in COMPENDIUM_CATEGORY_TABS"
              :key="cat.key"
              type="button"
              class="cat-pill"
              :class="{ 'cat-pill--active': compendiumCategory === cat.key }"
              @click="compendiumCategory = cat.key"
            >
              <span>{{ cat.label }}</span>
              <span class="pill-count tabular-nums">{{ compendiumModel.counts[cat.key] ?? 0 }}</span>
            </button>
          </div>

          <div class="search-and-subfilter">
            <a-input
              v-model:value="compendiumKeyword"
              allow-clear
              placeholder="搜索全服装备/道具名、套装名（如「秦武」「重楼」「燕侯」）、模板 ID 或属性..."
              class="catalog-search-input"
            >
              <template #prefix>
                <Search :size="14" class="muted-icon" />
              </template>
            </a-input>

            <a-select
              v-model:value="compendiumTradeFilter"
              style="width: 196px"
              :options="COMPENDIUM_TRADE_FILTERS"
            />

            <a-select
              v-if="compendiumCategory === 'equip' || compendiumCategory === 'equip_set'"
              v-model:value="compendiumSlotFilter"
              style="width: 112px"
              :options="EQUIP_SLOT_OPTIONS"
            />

            <a-select
              v-else-if="compendiumCategory === 'gem'"
              v-model:value="compendiumGemLevel"
              style="width: 112px"
              :options="GEM_LEVEL_FILTERS"
            />
          </div>
        </div>

        <div class="compendium-split">
          <!-- 左侧：全服图鉴结果列表 -->
          <div class="compendium-list-shell">
            <div class="compendium-list-head">
              <span>名称 / 套装</span>
              <span>分类 · 等级</span>
              <span>模板 ID</span>
              <span>交易 / 绑定状态</span>
            </div>

            <div v-if="visibleCompendiumEntries.length === 0" class="empty-box">
              <template v-if="catalogEquipments.length === 0 && (compendiumCategory === 'equip' || compendiumCategory === 'equip_set')">
                暂无全服装备模板数据，请先连接任一账号上线后点击右上角「拉取全服道具图鉴」。
              </template>
              <template v-else>
                当前筛选条件下无匹配条目，可尝试清空筛选或点击右上角「拉取全服道具图鉴」同步最新数据。
              </template>
            </div>

            <div v-else class="compendium-list-body">
              <div
                v-for="entry in visibleCompendiumEntries"
                :key="entry.entryKey"
                class="compendium-row"
                :class="{
                  'compendium-row--active': activeCompendiumEntry?.entryKey === entry.entryKey,
                }"
                @click="selectedCompendiumKey = entry.entryKey"
              >
                <div class="comp-col-name">
                  <span
                    class="comp-name-text"
                    :class="{
                      'comp-name-text--mythic': entry.kind === 'equip' && entry.qualityBase >= 5,
                      'comp-name-text--legend': entry.kind === 'equip' && entry.qualityBase === 4,
                    }"
                    :title="entry.name"
                  >
                    {{ entry.name }}
                  </span>
                  <span v-if="entry.setName" class="comp-set-chip">{{ entry.setName }}</span>
                </div>

                <div class="comp-col-meta tabular-nums">
                  <span class="mini-tag">{{ entry.categoryLabel }}</span>
                  <span v-if="entry.reqLevel > 1 || entry.kind === 'equip'" class="comp-lv">
                    Lv.{{ entry.reqLevel }}
                  </span>
                </div>

                <span class="col-id tabular-nums">
                  {{ entry.id != null ? `#${entry.id}` : '按名' }}
                </span>

                <div class="comp-col-trade">
                  <span
                    class="trade-pill"
                    :class="`trade-pill--${entry.tradeStatus}`"
                  >
                    {{ entry.tradeLabel }}
                  </span>
                </div>
              </div>

              <div v-if="hasMoreCompendiumEntries" class="load-more-row">
                <a-button size="small" @click="compendiumPageLimit += 100">
                  加载更多（已显示 {{ visibleCompendiumEntries.length }} / {{ filteredCompendiumEntries.length }} 项）
                </a-button>
              </div>
            </div>
          </div>

          <!-- 右侧：选中条目完整属性、套装联动与交易规则详情 -->
          <div class="compendium-detail-card">
            <div v-if="!activeCompendiumEntry" class="empty-box">
              请在左侧选择任意道具或装备查看完整属性与绑定说明。
            </div>

            <template v-else>
              <div class="detail-head">
                <div class="detail-title-group">
                  <div class="detail-name-line">
                    <h4
                      class="detail-name"
                      :class="{
                        'comp-name-text--mythic':
                          activeCompendiumEntry.kind === 'equip' && activeCompendiumEntry.qualityBase >= 5,
                        'comp-name-text--legend':
                          activeCompendiumEntry.kind === 'equip' && activeCompendiumEntry.qualityBase === 4,
                      }"
                    >
                      {{ activeCompendiumEntry.name }}
                    </h4>
                    <span class="detail-id tabular-nums">
                      {{ activeCompendiumEntry.id != null ? `#${activeCompendiumEntry.id}` : '无固定 ID' }}
                    </span>
                  </div>
                  <div class="detail-badges">
                    <span class="mini-tag">
                      {{ activeCompendiumEntry.kind === 'equip' ? `装备 · ${activeCompendiumEntry.slotLabel}` : activeCompendiumEntry.categoryLabel }}
                    </span>
                    <span class="mini-tag tabular-nums">需求 {{ activeCompendiumEntry.reqLevel }} 级</span>
                    <span
                      class="trade-pill"
                      :class="`trade-pill--${activeCompendiumEntry.tradeStatus}`"
                    >
                      <Lock v-if="activeCompendiumEntry.bindOnDrop" :size="11" />
                      <Shield v-else-if="activeCompendiumEntry.bindOnEquip" :size="11" />
                      <Tag v-else :size="11" />
                      <span>{{ activeCompendiumEntry.tradeLabel }}</span>
                    </span>
                  </div>
                </div>

                <div class="detail-copy-actions">
                  <a-tooltip title="复制名称">
                    <a-button
                      size="small"
                      @click="copyCompendiumText(activeCompendiumEntry.name, '名称')"
                    >
                      <Copy :size="12" />
                      <span>名称</span>
                    </a-button>
                  </a-tooltip>
                  <a-tooltip v-if="activeCompendiumEntry.id != null" title="复制模板 ID">
                    <a-button
                      size="small"
                      @click="copyCompendiumText(activeCompendiumEntry.id, '模板 ID')"
                    >
                      <Copy :size="12" />
                      <span>ID</span>
                    </a-button>
                  </a-tooltip>
                </div>
              </div>

              <!-- 装备基础属性 -->
              <div
                v-if="activeCompendiumEntry.statEntries.length > 0 || activeCompendiumEntry.statsText"
                class="detail-section"
              >
                <div class="detail-section-title">基础属性</div>
                <div v-if="activeCompendiumEntry.statEntries.length > 0" class="stat-chips-grid">
                  <span
                    v-for="st in activeCompendiumEntry.statEntries"
                    :key="st.key"
                    class="stat-chip tabular-nums"
                  >
                    {{ st.text }}
                  </span>
                </div>
                <p v-else class="detail-paragraph">{{ activeCompendiumEntry.statsText }}</p>
              </div>

              <!-- 专属特技（如重楼戒/玉） -->
              <div v-if="activeCompendiumEntry.skill" class="detail-section">
                <div class="detail-section-title">装备特技</div>
                <p class="detail-paragraph detail-paragraph--highlight">
                  {{ activeCompendiumEntry.skill }}
                </p>
              </div>

              <!-- 所属套装成员与分档效果 -->
              <div v-if="activeCompendiumSet" class="detail-section detail-set-box">
                <div class="detail-section-title">
                  <span>{{ activeCompendiumSet.displayName }}</span>
                  <span class="set-id-note tabular-nums">套装 #{{ activeCompendiumSet.id }}</span>
                </div>
                <div class="set-members-list">
                  <button
                    v-for="mem in activeCompendiumSet.members"
                    :key="mem.id"
                    type="button"
                    class="set-member-pill"
                    :class="{
                      'set-member-pill--current': mem.id === activeCompendiumEntry.id,
                    }"
                    :disabled="!mem.exists"
                    @click="inspectCompendiumEquipById(mem.id)"
                  >
                    <span>{{ mem.name }}</span>
                    <span v-if="mem.slotLabel" class="set-member-slot">{{ mem.slotLabel }}</span>
                  </button>
                </div>

                <div v-if="activeCompendiumSet.tiers.length > 0" class="set-tiers-list">
                  <div
                    v-for="tier in activeCompendiumSet.tiers"
                    :key="tier.pieces"
                    class="set-tier-row"
                  >
                    <span class="tier-badge tabular-nums">{{ tier.pieces }} 件</span>
                    <span class="tier-text">
                      {{ tier.statEntries.map((s) => s.text).join('，') }}
                      <template v-if="tier.skill">
                        <span class="tier-skill-tag">
                          套装技能「{{ tier.skill.name }}」最终伤害 +{{ tier.skill.finalDamagePercent }}%
                        </span>
                      </template>
                    </span>
                  </div>
                </div>
              </div>

              <!-- 描述与来源 -->
              <div class="detail-section">
                <div class="detail-section-title">说明与来源</div>
                <p class="detail-paragraph">
                  {{ activeCompendiumEntry.desc || '暂无额外文字说明。' }}
                </p>
                <div class="detail-meta-footer">
                  <span>来源：{{ getCompendiumSourceLabel(activeCompendiumEntry.source) }}</span>
                  <span v-if="activeCompendiumEntry.stockCount > 0" class="stock-badge tabular-nums">
                    当前账号非绑库存 ×{{ activeCompendiumEntry.stockCount }}
                  </span>
                </div>
              </div>

              <!-- 底部交易提示或快捷上架按钮 -->
              <div class="detail-action-bar">
                <template v-if="activeCompendiumEntry.autoTradeSupported">
                  <a-button
                    type="primary"
                    size="small"
                    @click="handleAddCompendiumItemToSell(activeCompendiumEntry)"
                  >
                    <Plus :size="13" />
                    <span>加入商会上架规则</span>
                  </a-button>
                </template>
                <div v-else class="detail-untradable-note">
                  <Info :size="13" />
                  <span v-if="activeCompendiumEntry.bindOnDrop">
                    该装备为掉落/兑换即绑定（bindOnDrop），游戏内不可上架商会交易，仅作图鉴查阅。
                  </span>
                  <span v-else>
                    装备类暂不支持自动上架规则（自动交易仅面向可堆叠背包道具），可在游戏商会手动挂单。
                  </span>
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>

      <!-- 底部确认保存栏 -->
      <div class="workbench-footer">
        <div class="footer-summary tabular-nums">
          <span>
            当前共配置 <strong>{{ configuredItemSummary.total }}</strong> / {{ TRADE_MAX_RULES_LIMIT }} 条上架规则（启用
            <strong>{{ configuredItemSummary.enabledCount }}</strong> 条）
          </span>
          <span class="footer-note">注：游戏服务器限制单角色同时在售最多 25 单，售出或下架后自动按列表顺序递补上架</span>
        </div>

        <div class="footer-actions">
          <a-button @click="emit('update:open', false)">取消</a-button>
          <a-button type="primary" :loading="saving" @click="handleSave">
            保存并应用上架设置
          </a-button>
        </div>
      </div>
    </div>
  </a-modal>
</template>

<style scoped>
.modal-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.title-medallion {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: rgba(226, 189, 107, 0.16);
  border: 1px solid rgba(226, 189, 107, 0.38);
  color: #f0d287;
}

.title-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.title-main {
  font-size: 15px;
  font-weight: 600;
  color: #f4f2ec;
}

.title-sub {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 400;
  color: #b5b1a7;
}

.catalog-workbench {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.workbench-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(17, 19, 24, 0.78);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.topbar-switches {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
}

.switch-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: #eae6dc;
  cursor: pointer;
}

.topbar-catalog-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}

.catalog-stat-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  color: #d6c8a5;
  background: rgba(226, 189, 107, 0.1);
  border: 1px solid rgba(226, 189, 107, 0.24);
}

.mode-bar {
  display: flex;
}

.mode-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.catalog-filter-bar {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.category-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.cat-pill {
  height: 28px;
  padding: 0 11px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: #181b22;
  color: #c7c3b9;
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.cat-pill:hover {
  border-color: rgba(226, 189, 107, 0.4);
  color: #f4f2ec;
}

.cat-pill--active {
  background: rgba(226, 189, 107, 0.22);
  border-color: rgba(226, 189, 107, 0.6);
  color: #fff4d6;
  font-weight: 600;
}

.search-and-subfilter {
  display: flex;
  align-items: center;
  gap: 8px;
}

.catalog-search-input {
  flex: 1;
}

.muted-icon {
  color: #8c887e;
}

.catalog-list-shell,
.rules-table-shell {
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  background: #14161c;
  overflow: hidden;
}

.catalog-list-head {
  display: grid;
  grid-template-columns: 46px minmax(150px, 1.3fr) 86px 92px minmax(180px, 2fr) 78px;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 600;
  color: #9e9a90;
  background: #191c24;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.catalog-list-body {
  max-height: 280px;
  overflow-y: auto;
}

.catalog-row {
  display: grid;
  grid-template-columns: 46px minmax(150px, 1.3fr) 86px 92px minmax(180px, 2fr) 78px;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  font-size: 12.5px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.045);
  cursor: pointer;
  transition: background 0.12s ease;
}

.catalog-row:hover {
  background: rgba(255, 255, 255, 0.04);
}

.catalog-row--selected {
  background: rgba(226, 189, 107, 0.12);
}

.item-name-text {
  color: #f4f2ec;
  font-weight: 500;
}

.mini-tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 4px;
  font-size: 11px;
  background: rgba(255, 255, 255, 0.07);
  color: #cbc7bd;
}

.col-id {
  font-size: 12px;
  color: #9c988e;
}

.col-desc {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.desc-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #9e9a90;
}

.stock-badge {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
  background: rgba(108, 203, 95, 0.16);
  border: 1px solid rgba(108, 203, 95, 0.35);
  color: #8ee083;
}

.configured-badge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
  background: rgba(226, 189, 107, 0.16);
  color: #f0d287;
}

.load-more-row {
  padding: 10px;
  text-align: center;
}

.empty-box {
  padding: 36px 16px;
  text-align: center;
  color: #8c887e;
  font-size: 13px;
}

.batch-config-panel {
  padding: 10px 12px;
  border-radius: 8px;
  background: #191c24;
  border: 1px solid rgba(226, 189, 107, 0.24);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.batch-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.batch-panel-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: #f0d287;
}

.batch-fields-grid {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px 14px;
}

.batch-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-lbl {
  font-size: 11.5px;
  color: #a9a59b;
}

.inline-pair {
  display: flex;
  align-items: center;
  gap: 6px;
}

.batch-action-col {
  margin-left: auto;
}

.rules-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.rules-quick-add,
.rules-right-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.rules-list-body {
  max-height: 390px;
  overflow-y: auto;
}

.rule-edit-row {
  padding: 8px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.rule-edit-row--off {
  opacity: 0.62;
}

.rule-row-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.rule-idx {
  width: 30px;
  font-size: 11.5px;
  color: #8c887e;
}

.rule-item-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 168px;
  min-width: 150px;
}

.rule-qty-group,
.rule-keep-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.mini-lbl {
  font-size: 11.5px;
  color: #9e9a90;
}

.mini-chk {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11.5px;
  color: #cbc7bd;
  cursor: pointer;
}

.rule-ops {
  display: inline-flex;
  align-items: center;
  margin-left: auto;
}

.rule-warning-line {
  display: flex;
  align-items: center;
  gap: 5px;
  padding-left: 36px;
  font-size: 11.5px;
  color: #ffb454;
}

.text-guide-card {
  padding: 10px 12px;
  border-radius: 8px;
  background: #181b22;
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.text-guide-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.guide-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: #f0d287;
}

.guide-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: #b5b1a7;
}

.guide-desc code {
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(226, 189, 107, 0.12);
  color: #fff4d6;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.custom-list-textarea {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
}

.text-preview-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.preview-stats {
  display: flex;
  align-items: center;
  gap: 14px;
  font-size: 12.5px;
}

.ok-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #8ee083;
}

.err-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: #ff8c98;
}

.text-apply-btns {
  display: flex;
  align-items: center;
  gap: 8px;
}

.workbench-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.footer-summary {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
  color: #d0ccc2;
}

.footer-summary strong {
  color: #f0d287;
}

.footer-note {
  font-size: 11.5px;
  color: #8c887e;
}

.footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* 全服道具图鉴双栏工作区 */
.pill-count {
  margin-left: 5px;
  font-size: 11px;
  opacity: 0.72;
}

.compendium-split {
  display: grid;
  grid-template-columns: minmax(0, 1.32fr) minmax(300px, 1fr);
  gap: 10px;
  min-height: 410px;
}

.compendium-list-shell {
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: 8px;
  background: #14161c;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.compendium-list-head {
  display: grid;
  grid-template-columns: minmax(160px, 1.5fr) 108px 78px 132px;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  font-size: 12px;
  font-weight: 600;
  color: #9e9a90;
  background: #191c24;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.compendium-list-body {
  max-height: 392px;
  overflow-y: auto;
}

.compendium-row {
  display: grid;
  grid-template-columns: minmax(160px, 1.5fr) 108px 78px 132px;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  font-size: 12.5px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.045);
  cursor: pointer;
  transition: background 0.12s ease;
}

.compendium-row:hover {
  background: rgba(255, 255, 255, 0.04);
}

.compendium-row--active {
  background: rgba(226, 189, 107, 0.14);
  box-shadow: inset 2px 0 0 #e2bd6b;
}

.comp-col-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.comp-name-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #f4f2ec;
  font-weight: 500;
}

.comp-name-text--legend {
  color: #ffba6b;
  font-weight: 600;
}

.comp-name-text--mythic {
  color: #ff7e88;
  font-weight: 600;
}

.comp-set-chip {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  font-size: 10.5px;
  line-height: 18px;
  color: #f0d287;
  background: rgba(226, 189, 107, 0.14);
  border: 1px solid rgba(226, 189, 107, 0.28);
}

.comp-col-meta {
  display: flex;
  align-items: center;
  gap: 5px;
}

.comp-lv {
  font-size: 11px;
  color: #9c988e;
}

.comp-col-trade {
  display: flex;
  justify-content: flex-end;
}

.trade-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
}

.trade-pill--bound_drop {
  color: #ff9aa3;
  background: rgba(239, 83, 80, 0.15);
  border: 1px solid rgba(239, 83, 80, 0.34);
}

.trade-pill--bound_equip {
  color: #f6c87a;
  background: rgba(240, 173, 78, 0.14);
  border: 1px solid rgba(240, 173, 78, 0.32);
}

.trade-pill--equip_free {
  color: #9ec8f5;
  background: rgba(96, 165, 250, 0.14);
  border: 1px solid rgba(96, 165, 250, 0.3);
}

.trade-pill--tradable_bag {
  color: #8ee083;
  background: rgba(108, 203, 95, 0.14);
  border: 1px solid rgba(108, 203, 95, 0.3);
}

.compendium-detail-card {
  border: 1px solid rgba(226, 189, 107, 0.22);
  border-radius: 8px;
  background: linear-gradient(180deg, #191d26 0%, #14171f 100%);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 432px;
  overflow-y: auto;
}

.detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 9px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.detail-title-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.detail-name-line {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}

.detail-name {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #f4f2ec;
}

.detail-id {
  font-size: 12px;
  color: #9c988e;
}

.detail-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.detail-copy-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

.detail-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.detail-section-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: #d6c8a5;
}

.set-id-note {
  font-weight: 400;
  color: #8c887e;
}

.stat-chips-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.stat-chip {
  padding: 3px 8px;
  border-radius: 5px;
  font-size: 12px;
  color: #f4f2ec;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.detail-set-box {
  padding: 9px 10px;
  border-radius: 7px;
  background: rgba(226, 189, 107, 0.06);
  border: 1px solid rgba(226, 189, 107, 0.22);
}

.set-members-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.set-member-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(17, 20, 27, 0.86);
  color: #dcd8ce;
  font-size: 11.5px;
  cursor: pointer;
  transition: all 0.12s ease;
}

.set-member-pill:hover:not(:disabled) {
  border-color: rgba(226, 189, 107, 0.55);
  color: #fff4d6;
}

.set-member-pill--current {
  border-color: rgba(226, 189, 107, 0.7);
  background: rgba(226, 189, 107, 0.2);
  color: #fff4d6;
  font-weight: 600;
}

.set-member-slot {
  font-size: 10.5px;
  color: #9e9a90;
}

.set-tiers-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 2px;
}

.set-tier-row {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  font-size: 12px;
  line-height: 1.5;
  color: #d7d3c8;
}

.tier-badge {
  flex: none;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
  color: #f0d287;
  background: rgba(226, 189, 107, 0.16);
}

.tier-text {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.tier-skill-tag {
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
  color: #ffd089;
  background: rgba(245, 158, 11, 0.16);
  border: 1px solid rgba(245, 158, 11, 0.32);
}

.detail-paragraph {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: #b7b3a9;
}

.detail-paragraph--highlight {
  color: #ffd396;
}

.detail-meta-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11.5px;
  color: #8f8b80;
}

.detail-action-bar {
  margin-top: auto;
  padding-top: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}

.detail-untradable-note {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 6px;
  font-size: 11.5px;
  line-height: 1.5;
  color: #cfc8b8;
  background: rgba(255, 255, 255, 0.04);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

@media (max-width: 960px) {
  .compendium-split {
    grid-template-columns: 1fr;
  }
}
</style>
