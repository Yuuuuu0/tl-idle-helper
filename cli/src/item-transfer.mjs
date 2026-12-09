import crypto from 'node:crypto';
import { inferItemCategory } from './item-catalog.mjs';

const MAX_OPEN_LISTINGS = 25;
const DEFAULT_COMMAND_TIMEOUT_MS = 10000;
const DEFAULT_BATTLE_STOP_TIMEOUT_MS = 2500;
const DEFAULT_BUSY_WAIT_TIMEOUT_MS = 600;
const DEFAULT_BAG_CAPACITY = 72;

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
    money: Number(role.money) || 0,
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
    session.yuanbaoTransferBusy || session.itemTransferBusy || session.gemSynthBusy,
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
    if (!bag || bag.id == null) continue;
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
    const gemLevel = Math.max(0, Math.floor(Number(mergedTmpl.gemLevel) || 0));
    const gemType = String(mergedTmpl.gemType || '').trim();
    const reqLevel = Math.max(1, Math.floor(Number(mergedTmpl.reqLevel) || 1));
    const subtitle =
      gemLevel > 0
        ? gemType
          ? `${gemLevel}级宝石 · ${gemType}`
          : `${gemLevel}级宝石`
        : `${categoryLabel}${reqLevel > 1 ? ` · ${reqLevel}级` : ''}`;

    items.push({
      uid: `${accountId}:BAG:${String(bag.id)}`,
      accountId,
      kind: 'BAG',
      id: String(bag.id),
      itemId,
      name,
      category,
      categoryLabel,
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
    if (eq.id == null) continue;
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
    } else if (protectedEquipIds.has(String(eq.id))) {
      tradable = false;
      defaultChecked = false;
      disabledReason = '配装方案保留';
      lockedSlotCount += 1;
    }

    items.push({
      uid: `${accountId}:EQUIP:${String(eq.id)}`,
      accountId,
      kind: 'EQUIP',
      id: String(eq.id),
      itemId,
      name,
      category: 'equip',
      categoryLabel: CATEGORY_LABEL_MAP.equip,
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
    if (a.gemLevel !== b.gemLevel) return b.gemLevel - a.gemLevel;
    if (a.reqLevel !== b.reqLevel) return b.reqLevel - a.reqLevel;
    if (a.quality !== b.quality) return b.quality - a.quality;
    if (a.starLevel !== b.starLevel) return b.starLevel - a.starLevel;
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
        mainSession.gemSynthBusy,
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
 * 等待 Controller 当前进行中的单步动作结束，避免与归集协议指令并发交错。
 *
 * @param {import('./account-session.mjs').AccountSession} session 账号会话
 * @param {number} [timeoutMs=600] 最大等待毫秒
 * @returns {Promise<void>}
 */
async function waitControllerNotBusy(session, timeoutMs = DEFAULT_BUSY_WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (session.controller?.busy && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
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
 * 发送 MARKET_COMMAND 指令并按 requestId 精确等待对应的 MARKET_RESPONSE 回包。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {object} payload 商会指令负载（无需手动传 requestId）
 * @param {number} [timeoutMs=10000] 超时毫秒
 * @returns {Promise<object>} 成功的 MARKET_RESPONSE 协议包
 */
function sendMarketCommand(session, payload, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) {
  if (!isSessionOnlineWithRole(session)) {
    return Promise.reject(new Error('账号未在线，无法发送商会指令'));
  }
  const requestId = payload.requestId || crypto.randomUUID();
  const outgoing = { ...payload, requestId };

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      session.gameClient.off('packet', onPacket);
      session.gameClient.off('stateChange', onStateChange);
    };
    const onPacket = (packet) => {
      if (settled || !packet || packet.type !== 'MARKET_RESPONSE') return;
      const respReqId = packet.data?.requestId ?? packet.requestId;
      if (respReqId != null) {
        if (respReqId !== requestId) return;
      } else if (packet.data?.action != null && packet.data.action !== outgoing.action) {
        return;
      }
      settled = true;
      cleanup();
      if (!packet.success) {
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
      reject(new Error(`商会指令(${outgoing.action})响应超时`));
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
    if (asset.kind === 'BAG' && asset.bag?.id != null) {
      bagAssetsById.set(String(asset.bag.id), asset);
    } else if (asset.kind === 'EQUIP') {
      const eqId = asset.equip?.id ?? asset.equipment?.id ?? asset.id;
      if (eqId != null) {
        equipAssetsById.set(String(eqId), asset);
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
  const storeEquip = storeEquips.find((eq) => eq && String(eq.id) === reqItem.id) || null;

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
  if (protectedEquipIds.has(reqItem.id)) {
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
      const assetId = kind === 'BAG' ? asset.bag?.id : (asset.equip?.id ?? asset.equipment?.id ?? asset.id);
      if (assetId != null && String(assetId) === String(id)) return true;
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
 * 将大号刚刚成功领取的商会待领记录精确匹配回对应的已成交物品条目，标记为 `claimed`。
 *
 * @param {object} claim 商会待领记录对象
 * @param {Array<object>} okItems 本次成交的物品结果列表
 */
function markMatchedItemClaimed(claim, okItems) {
  const pending = okItems.filter((item) => item.claimStatus === 'pending_claim');
  if (pending.length === 0) return;

  const assets = Array.isArray(claim?.assets) ? claim.assets : [];
  const primary = assets[0];
  if (!primary) {
    pending[0].claimStatus = 'claimed';
    return;
  }

  const assetKind = String(primary.kind || '').toUpperCase();
  const assetId =
    assetKind === 'BAG'
      ? primary.bag?.id
      : (primary.equip?.id ?? primary.equipment?.id ?? primary.id);
  const assetItemId =
    assetKind === 'BAG'
      ? Number(primary.bag?.itemId ?? primary.display?.itemTmpl?.id ?? 0)
      : Number(primary.equip?.tmplId ?? primary.equip?.equipTmpl?.id ?? primary.display?.equipTmpl?.id ?? 0);
  const assetCount =
    assetKind === 'BAG' ? Math.floor(Number(primary.bag?.count) || 0) : 1;
  const assetName = getMarketAssetName(primary);

  const matched =
    (assetId != null &&
      pending.find((it) => it.kind === assetKind && String(it.id) === String(assetId))) ||
    (assetItemId > 0 &&
      pending.find(
        (it) =>
          it.kind === assetKind &&
          it.itemId === assetItemId &&
          (assetCount <= 0 || it.transferredCount === assetCount),
      )) ||
    (assetItemId > 0 && pending.find((it) => it.kind === assetKind && it.itemId === assetItemId)) ||
    (assetName && pending.find((it) => it.kind === assetKind && it.name === assetName)) ||
    (assetKind ? pending.find((it) => it.kind === assetKind) : pending[0]);

  if (matched) {
    matched.claimStatus = 'claimed';
  }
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
 * 小号未绑定物品通过 1 铜币商会定向交易一键归集至目标账号的核心编排函数。
 *
 * @param {object} params 归集参数
 * @param {import('./account-manager.mjs').AccountManager} params.accountManager 账号管理器实例
 * @param {Function} params.normalizeServerUrl 服务端 URL 规范化函数
 * @param {string} params.mainAccountId 接收物品的目标账号 ID
 * @param {Array<object>} params.items 待归集物品请求列表
 * @param {number} [params.commandTimeoutMs=10000] 单条协议指令超时毫秒
 * @param {number} [params.battleStopTimeoutMs=2500] 停战等待超时毫秒
 * @returns {Promise<object>} 完整物品归集汇总结果
 */
export async function executeItemTransfer({
  accountManager,
  normalizeServerUrl,
  mainAccountId,
  items,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  battleStopTimeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS,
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
  let remainingCopper = Math.floor(Number(mainSession.characterStore.role?.money) || 0);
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
      accountResults,
      accounts: accountManager.listSummaries(),
    };
  }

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

  try {
    await Promise.all(
      participants.map(async (session) => {
        await waitControllerNotBusy(session);
        await stopBattleAndWaitIdle(session, battleStopTimeoutMs);
      }),
    );

    // 6. 查询大号商会全部历史待领取基线（支持跨页采集，遇「角色存档已更新」自动重连重试一次）
    let mainBaseReconnected = false;
    const fetchMainMinePage = async (page) => {
      try {
        return await sendMarketCommand(mainSession, { action: 'mine', page }, commandTimeoutMs);
      } catch (mineErr) {
        if (!mainBaseReconnected && isStaleArchiveError(mineErr)) {
          mainBaseReconnected = true;
          await reconnectSessionForFreshArchive(mainSession, commandTimeoutMs, battleStopTimeoutMs);
          return await sendMarketCommand(mainSession, { action: 'mine', page }, commandTimeoutMs);
        }
        throw mineErr;
      }
    };

    const initialMainMine = await fetchMainMinePage(1);
    const firstPageClaims = Array.isArray(initialMainMine.data?.claims)
      ? initialMainMine.data.claims
      : [];
    const knownMainClaimIds = new Set(
      firstPageClaims.filter((claim) => claim?.id != null).map((claim) => String(claim.id)),
    );
    const initialClaimTotal = Math.floor(Number(initialMainMine.data?.claimTotal) || 0);
    const initialClaimPageSize = firstPageClaims.length;
    if (initialClaimPageSize > 0 && initialClaimTotal > initialClaimPageSize) {
      const totalPages = Math.min(50, Math.ceil(initialClaimTotal / initialClaimPageSize));
      for (let page = 2; page <= totalPages; page += 1) {
        const extraMine = await fetchMainMinePage(page);
        const pageClaims = Array.isArray(extraMine.data?.claims) ? extraMine.data.claims : [];
        if (pageClaims.length === 0) break;
        for (const claim of pageClaims) {
          if (claim?.id != null) {
            knownMainClaimIds.add(String(claim.id));
          }
        }
      }
    }
    const mainRoleId = Number(mainSession.characterStore.role.id);
    remainingCopper = Math.floor(Number(mainSession.characterStore.role?.money) || 0);

    // 7. 逐个来源账号、逐格执行「1 铜币定向上架 -> 大号定向购买」
    for (const altSession of executableAlts) {
      const accountId = altSession.config.id;
      const { accResult, group } = accountResultMap.get(accountId);
      accResult.roleName = altSession.characterStore.role?.nickname || accResult.roleName;

      if (!isSessionOnlineWithRole(altSession)) {
        accResult.reason = '账号未在线';
        for (const itemRes of accResult.items) {
          itemRes.status = 'skipped';
          itemRes.claimStatus = 'none';
          itemRes.reason = '账号未在线';
        }
        finalizeAccountResult(accResult);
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

      if (openListingCount >= MAX_OPEN_LISTINGS) {
        const capErr = `该账号商会当前在售挂单已达 ${MAX_OPEN_LISTINGS} 条上限`;
        accResult.reason = capErr;
        for (const itemRes of accResult.items) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = capErr;
        }
        finalizeAccountResult(accResult);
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

        if (!isSessionOnlineWithRole(altSession)) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = '来源账号连接已断开';
          continue;
        }
        if (!isSessionOnlineWithRole(mainSession)) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = '接收账号连接已断开';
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
          continue;
        }

        itemRes.itemId = check.liveItemId || itemRes.itemId;
        itemRes.name = check.liveName || itemRes.name;

        if (openListingCount >= MAX_OPEN_LISTINGS) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = `该账号商会当前在售挂单已达 ${MAX_OPEN_LISTINGS} 条上限`;
          continue;
        }

        if (remainingCopper < 1) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.reason = '接收账号铜币不足 1 铜';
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
          continue;
        }

        if (listingId == null) {
          itemRes.status = 'failed';
          itemRes.claimStatus = 'none';
          itemRes.transferredCount = 0;
          itemRes.reason = '定向挂单已创建，但未能从商会列表定位挂单 ID';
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
          continue;
        }

        // 7c. 购买成功，同步本地铜币跟踪与成交计数
        if (buyRes?.data?.roleInfo?.role?.money != null) {
          remainingCopper = Math.floor(Number(buyRes.data.roleInfo.role.money) || 0);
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
      }

      finalizeAccountResult(accResult);
    }

    // 8. 大号自动领取商会待领物品（异常隔离：背包已满等单条失败不抛 500，继续领取其余栏位物品）
    let firstClaimError = '';
    if (transferredSlots > 0 && isSessionOnlineWithRole(mainSession)) {
      const attemptedClaimIds = new Set();
      let claimPhaseReconnected = false;
      const sendMainClaimCommand = async (payload) => {
        try {
          return await sendMarketCommand(mainSession, payload, commandTimeoutMs);
        } catch (err) {
          if (!claimPhaseReconnected && isStaleArchiveError(err)) {
            claimPhaseReconnected = true;
            await reconnectSessionForFreshArchive(
              mainSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
            );
            return await sendMarketCommand(mainSession, payload, commandTimeoutMs);
          }
          throw err;
        }
      };

      let observedPageSize = initialClaimPageSize > 0 ? initialClaimPageSize : 0;
      const estPageSize = Math.max(1, observedPageSize || 10);
      const maxRounds = Math.max(
        8,
        Math.ceil((knownMainClaimIds.size + transferredSlots) / estPageSize) * 2 + 6,
      );
      let currentPage = 1;

      for (let round = 0; round < maxRounds; round += 1) {
        if (claimedSlots >= transferredSlots) break;

        let mainMine;
        try {
          mainMine = await sendMainClaimCommand({ action: 'mine', page: currentPage });
        } catch (mineErr) {
          const msg = mineErr?.message || '查询待领取列表失败';
          if (!firstClaimError) firstClaimError = msg;
          mainSession.controller?.log(
            `物品归集后查询接收账号待领取列表失败（${msg}），可稍后在商会手动领取`,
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
          if (knownMainClaimIds.has(claimKey) || attemptedClaimIds.has(claimKey)) return false;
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
          attemptedClaimIds.add(String(claim.id));
          try {
            await sendMainClaimCommand({ action: 'claim', claimId: claim.id });
            claimedSlots += 1;
            succeededInRound += 1;
            markMatchedItemClaimed(claim, okItems);
          } catch (claimErr) {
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
    }

    pendingClaimSlots = Math.max(0, transferredSlots - claimedSlots);
    if (pendingClaimSlots === 0) {
      for (const item of okItems) {
        item.claimStatus = 'claimed';
      }
    } else if (firstClaimError) {
      const isBagFull = /满|空间|上限/.test(firstClaimError);
      claimWarning = isBagFull
        ? `部分物品因接收账号背包空间不足（${firstClaimError}），已有 ${pendingClaimSlots} 格安全暂存在商会「待领取」列表中`
        : `有 ${pendingClaimSlots} 格物品暂未能自动领取（${firstClaimError}），已安全暂存在商会「待领取」列表中`;
    } else {
      claimWarning = `有 ${pendingClaimSlots} 格物品暂未自动领取，已安全暂存在商会「待领取」列表中`;
    }

    mainSession.controller?.log(
      `物品归集完成：成交 ${transferredSlots} 格（共 ${transferredUnits} 件），已自动入包 ${claimedSlots} 格，待手动领取 ${pendingClaimSlots} 格，消耗铜币 ${copperSpent}`,
    );
  } finally {
    // 9. 释放物品归集忙碌标志，并在尊重期间用户手动暂停的前提下恢复原托管状态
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
    accountResults,
    accounts: accountManager.listSummaries(),
  };
}
