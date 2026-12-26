import crypto from 'node:crypto';
import { ensureShopOfferLoaded, waitControllerNotBusy } from './gem-synth.mjs';

const SHOUWU_ITEM_NAME = '首乌丹';
const MAX_MARKET_PRICE = 2000000000;
const MAX_OPEN_LISTINGS = 25;
const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
const DEFAULT_BATTLE_STOP_TIMEOUT_MS = 2500;
const DEFAULT_BUSY_WAIT_TIMEOUT_MS = 2500;
const READ_ONLY_MARKET_ACTIONS = new Set(['inventory', 'mine', 'list', 'offers', 'legacyRecords']);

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
 * 校验并规范化货币归集类型（undefined / null / 空串默认 yuanbao）。
 *
 * @param {unknown} currency 原始货币类型参数
 * @returns {'yuanbao' | 'gold'} 规范化后的货币类型
 */
function normalizeTransferCurrency(currency) {
  if (currency === undefined || currency === null || currency === '') {
    return 'yuanbao';
  }
  if (currency === 'yuanbao' || currency === 'gold') {
    return currency;
  }
  throw createHttpError(400, 'currency 仅支持 yuanbao 或 gold');
}

/**
 * 解析并校验非负安全整数参数（undefined / null / 空串默认 0）。
 *
 * @param {unknown} rawValue 原始输入值
 * @param {string} fieldName 参数字段名（用于错误提示）
 * @returns {number} 合法的非负安全整数
 */
function parseNonNegativeSafeInteger(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return 0;
  }
  if (
    typeof rawValue === 'boolean' ||
    (typeof rawValue !== 'number' && typeof rawValue !== 'string') ||
    (typeof rawValue === 'string' && rawValue.trim() === '')
  ) {
    throw createHttpError(400, `${fieldName} 必须为非负整数`);
  }
  const num = Number(rawValue);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw createHttpError(400, `${fieldName} 必须为非负整数`);
  }
  return num;
}

/**
 * 计算商会元宝成交手续费（1% 向上取整）。
 *
 * @param {number} price 成交总价（元宝）
 * @returns {number} 扣除的手续费元宝数
 */
export function calculateMarketYuanbaoFee(price) {
  return Math.ceil(Number(price) / 100);
}

/**
 * 计算商会金币成交手续费（5% 向上取整，纯整数运算规避浮点误差）。
 *
 * @param {number} price 成交总价（铜币）
 * @returns {number} 扣除的手续费铜币数
 */
export function calculateMarketGoldFee(price) {
  const n = Math.floor(Number(price) || 0);
  if (n <= 0) return 0;
  return Math.floor((n + 19) / 20);
}

/**
 * 提取商会背包资产条目的物品展示名称。
 *
 * @param {object} asset MARKET_RESPONSE inventory 中的资产项
 * @returns {string} 物品名称
 */
function getMarketAssetName(asset) {
  return String(
    asset?.display?.itemName ??
      asset?.display?.name ??
      asset?.bag?.itemTmpl?.name ??
      asset?.itemTmpl?.name ??
      '',
  ).trim();
}

/**
 * 提取仓库物品条目的名称。
 *
 * @param {object} item CharacterStore.warehouseItems 中的物品项
 * @returns {string} 物品名称
 */
function getWarehouseItemName(item) {
  return String(item?.itemTmpl?.name ?? item?.name ?? item?.itemName ?? '').trim();
}

/**
 * 从多个候选实体 ID 中挑选首个非空值（避免空字符串 "" 短路回退）。
 *
 * @param  {...unknown} candidates 候选 ID 列表
 * @returns {string | number | null} 首个非空 ID
 */
function pickNonEmptyEntityId(...candidates) {
  for (const val of candidates) {
    if (val === undefined || val === null) continue;
    if (typeof val === 'number') {
      if (Number.isFinite(val)) return val;
      continue;
    }
    const str = String(val).trim();
    if (str !== '') return str;
  }
  return null;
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
 * 从商会 inventory 响应中提取所有非绑定「首乌丹」背包格子及总数量。
 *
 * @param {object} inventoryData MARKET_RESPONSE (inventory) 的 data 对象
 * @returns {{ stacks: Array<{ id: string, count: number }>, totalCount: number }} 格子列表与总数
 */
function extractShouwuStacks(inventoryData) {
  const assets = Array.isArray(inventoryData?.assets) ? inventoryData.assets : [];
  const stacks = [];
  let totalCount = 0;
  for (const asset of assets) {
    const bagId = pickNonEmptyEntityId(asset?.exactId, asset?.bag?.exactId, asset?.bag?.id);
    if (!asset || asset.kind !== 'BAG' || !asset.bag || bagId == null) continue;
    if (asset.bag.isBound) continue;
    if (getMarketAssetName(asset) !== SHOUWU_ITEM_NAME) continue;
    const count = Math.floor(Number(asset.bag.count) || 0);
    if (count <= 0) continue;
    stacks.push({ id: String(bagId), count });
    totalCount += count;
  }
  return { stacks, totalCount };
}

/**
 * 提取单条商会待领记录或回包中的元宝数额（兼容 recharge+gift 与 yuanbao 字段）。
 *
 * @param {object} claim 待领记录对象
 * @returns {number} 元宝数额
 */
function extractClaimYuanbao(claim) {
  if (!claim || typeof claim !== 'object') return 0;
  const direct = Math.floor(Number(claim.yuanbao) || 0);
  if (direct > 0) return direct;
  const recharge = Math.max(0, Math.floor(Number(claim.recharge) || 0));
  const gift = Math.max(0, Math.floor(Number(claim.gift) || 0));
  return recharge + gift;
}

/**
 * 提取单条商会待领记录或回包中的金币（铜币）数额（兼容 gold / moneyCopper / money 字段）。
 *
 * @param {object} claim 待领记录或回包对象
 * @returns {number} 非负整数铜币数额
 */
function extractClaimGold(claim) {
  if (!claim || typeof claim !== 'object') return 0;
  const gold = Math.max(0, Math.floor(Number(claim.gold) || 0));
  if (gold > 0) return gold;
  const fallback = claim.moneyCopper ?? claim.money;
  return Math.max(0, Math.floor(Number(fallback) || 0));
}

/**
 * 根据可转余额与货币模式生成跳过原因提示文案。
 *
 * @param {number} transferAmount 可转金额（元宝或铜币）
 * @param {boolean} isGold 是否为金币归集模式
 * @returns {string} 跳过原因
 */
function getInsufficientBalanceReason(transferAmount, isGold) {
  if (isGold) {
    return transferAmount <= 0
      ? '无可用金币'
      : '可转铜币不足 2（扣除 5% 商会税后实收为 0）';
  }
  return transferAmount <= 0
    ? '无可用元宝'
    : '可转元宝不足 2（扣除 1% 商会税后实收为 0）';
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
      session.gameClient.isConnected &&
      session.characterStore.role?.id != null,
  );
}

/**
 * 针对「角色存档已更新」的账号执行主动重连，等待重新进入游戏并确保退出战斗空闲后再继续商会操作。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {number} [reconnectTimeoutMs=10000] 重连等待超时毫秒
 * @param {number} [battleStopTimeoutMs=2500] 重连后停战等待超时毫秒
 * @param {string} [transferLabel='元宝归集'] 归集任务名称（用于日志文案）
 * @returns {Promise<void>}
 */
async function reconnectSessionForFreshArchive(
  session,
  reconnectTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  battleStopTimeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS,
  transferLabel = '元宝归集',
) {
  if (!session || session._disposed) {
    throw new Error('账号会话不可用，无法自动重连');
  }
  if (session.takeoverActive || session.connectionState === 'yielded') {
    throw new Error('账号当前已进入让位或弹窗接管状态，中止自动重连');
  }
  session.controller?.log(`${transferLabel}检测到角色存档已更新，正在自动重连刷新会话…`, 'warning');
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
 * 发送常规协议指令并等待指定类型的响应回包（如 WAREHOUSE_WITHDRAW / SHOP_BUY，兼容无 ID ERROR 回包）。
 *
 * @param {import('./account-session.mjs').AccountSession} session 目标账号会话
 * @param {string} sendType 发送消息类型
 * @param {object} payload 消息负载
 * @param {string} responseType 期望响应类型
 * @param {number} [timeoutMs=30000] 超时毫秒
 * @returns {Promise<object>} 成功的响应协议包
 */
function sendGameCommand(
  session,
  sendType,
  payload,
  responseType,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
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
        reject(new Error(packet.message || `${sendType} 执行失败`));
        return;
      }
      if (packet.type !== responseType) return;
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
      if (packet.success === false) {
        reject(new Error(packet.message || `${sendType} 执行失败`));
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
 * 为大号自动备齐所需数量的非绑定「首乌丹」：背包 -> 仓库取出 -> 铜币商店补买 -> 刷新背包格子列表。
 *
 * @param {import('./account-session.mjs').AccountSession} mainSession 大号会话
 * @param {number} needed 所需非绑「首乌丹」总数
 * @param {number} commandTimeoutMs 单条指令超时毫秒
 * @returns {Promise<{ stacks: Array<{ id: string, count: number }>, withdrawnFromWarehouse: number, boughtFromShop: number }>}
 */
async function ensureMainShouwuSupply(mainSession, needed, commandTimeoutMs) {
  let invRes = await sendMarketCommand(mainSession, { action: 'inventory' }, commandTimeoutMs);
  let { stacks, totalCount: available } = extractShouwuStacks(invRes.data);
  let withdrawnFromWarehouse = 0;
  let boughtFromShop = 0;

  // 1. 不足时优先从大号仓库取出非绑「首乌丹」（兼容 tlbb-v2 仓库懒加载）
  if (available < needed) {
    if (
      !mainSession.characterStore.warehouseLoaded &&
      (!Array.isArray(mainSession.characterStore.warehouseItems) ||
        mainSession.characterStore.warehouseItems.length === 0)
    ) {
      await sendGameCommand(
        mainSession,
        'GET_DISPLAY_DATA',
        { scope: 'warehouse', requestId: crypto.randomUUID() },
        'GET_DISPLAY_DATA_RESPONSE',
        Math.max(50, Math.min(commandTimeoutMs, 8000)),
      ).catch(() => null);
    }
    const warehouseItems = Array.isArray(mainSession.characterStore.warehouseItems)
      ? [...mainSession.characterStore.warehouseItems]
      : [];
    for (const item of warehouseItems) {
      if (available >= needed) break;
      const whItemId = pickNonEmptyEntityId(item?.exactId, item?.id);
      if (!item || whItemId == null || item.isBound) continue;
      if (getWarehouseItemName(item) !== SHOUWU_ITEM_NAME) continue;
      const itemCount = Math.floor(Number(item.count) || 0);
      if (itemCount <= 0) continue;
      const takeCount = Math.min(needed - available, itemCount);
      await sendGameCommand(
        mainSession,
        'WAREHOUSE_WITHDRAW',
        { warehouseItemId: whItemId, count: takeCount },
        'WAREHOUSE_WITHDRAW_RESPONSE',
        commandTimeoutMs,
      );
      withdrawnFromWarehouse += takeCount;
      available += takeCount;
    }
  }

  // 2. 仍不足时从铜币商店自动购买补齐差额（兼容 tlbb-v2 商店懒加载）
  if (available < needed) {
    const findShouwuCopperOffer = (items) =>
      (Array.isArray(items) ? items : []).find(
        (item) =>
          item &&
          item.id != null &&
          String(item.name ?? item.itemTmpl?.name ?? '').trim() === SHOUWU_ITEM_NAME &&
          (!item.currencyType || Number(item.currencyType) === 1),
      ) || null;
    const shouwuShopItem = await ensureShopOfferLoaded(mainSession, findShouwuCopperOffer, {
      preferYuanbao: false,
      commandTimeoutMs,
    });
    if (!shouwuShopItem) {
      throw createHttpError(
        400,
        `大号非绑定「${SHOUWU_ITEM_NAME}」不足（需 ${needed} 个，当前 ${available} 个），且商店未找到铜币出售的${SHOUWU_ITEM_NAME}`,
      );
    }
    const buyCount = needed - available;
    const unitPrice = Math.max(0, Number(shouwuShopItem.price) || 0);
    const totalCost = unitPrice * buyCount;
    const currentMoney = getRoleCopperBalance(mainSession.characterStore.role);
    if (currentMoney < totalCost) {
      throw createHttpError(
        400,
        `大号铜币不足，无法自动购买 ${buyCount} 个「${SHOUWU_ITEM_NAME}」（需 ${totalCost} 铜币，当前 ${currentMoney} 铜币）`,
      );
    }
    await sendGameCommand(
      mainSession,
      'SHOP_BUY',
      { shopItemId: shouwuShopItem.id, count: buyCount },
      'SHOP_BUY_RESPONSE',
      commandTimeoutMs,
    );
    boughtFromShop += buyCount;
    available += buyCount;
  }

  // 3. 发生补货后重新拉取 inventory 获取最新的 bag.id 与堆叠数量
  if (withdrawnFromWarehouse > 0 || boughtFromShop > 0) {
    invRes = await sendMarketCommand(mainSession, { action: 'inventory' }, commandTimeoutMs);
    const refreshed = extractShouwuStacks(invRes.data);
    stacks = refreshed.stacks;
    available = refreshed.totalCount;
  }

  if (available < needed) {
    throw createHttpError(
      400,
      `大号可上架的非绑定「${SHOUWU_ITEM_NAME}」仍不足（需 ${needed} 个，当前 ${available} 个）`,
    );
  }

  return { stacks, withdrawnFromWarehouse, boughtFromShop };
}

/**
 * 从大号商会 mine 挂单列表中定位刚刚创建的定向出售挂单 ID。
 *
 * @param {Array<object>} listings mine.listings 列表
 * @param {Set<string>} knownListingIds 创建前已有的挂单 ID 集合
 * @param {{ targetId: number, price: number, currency?: number }} criteria 定向交易匹配条件
 * @returns {string | number | null} 匹配到的挂单 ID
 */
function findCreatedListingId(listings, knownListingIds, { targetId, price, currency = 2 }) {
  const list = Array.isArray(listings) ? listings : [];
  const matchesCriteria = (item) => {
    if (
      !item ||
      item.id == null ||
      item.mode !== 'SALE' ||
      (item.state != null && item.state !== 'OPEN') ||
      Number(item.target_id ?? item.targetId) !== Number(targetId) ||
      Number(item.price) !== Number(price) ||
      Number(item.currency) !== Number(currency)
    ) {
      return false;
    }
    if (Array.isArray(item.assets) && item.assets.length > 0) {
      const names = item.assets.map((asset) => getMarketAssetName(asset)).filter(Boolean);
      if (names.length > 0 && !names.includes(SHOUWU_ITEM_NAME)) {
        return false;
      }
    }
    return true;
  };

  const fresh = list.find((item) => matchesCriteria(item) && !knownListingIds.has(String(item.id)));
  return fresh ? fresh.id : null;
}

/**
 * 小号元宝或金币通过「首乌丹」定向交易一键归集至大号的核心编排函数。
 *
 * @param {object} params 归集参数
 * @param {import('./account-manager.mjs').AccountManager} params.accountManager 账号管理器实例
 * @param {Function} params.normalizeServerUrl 服务端 URL 规范化函数
 * @param {string} params.mainAccountId 接收货币的大号 ID
 * @param {Array<string>} [params.altAccountIds] 指定归集的小号 ID 列表（省略时默认取同区服全部 alt 账号）
 * @param {'yuanbao' | 'gold'} [params.currency='yuanbao'] 归集货币类型（yuanbao=元宝，gold=金币/铜币）
 * @param {number} [params.reserveYuanbao=0] 元宝模式下每个小号保留的元宝数（非负安全整数）
 * @param {number} [params.reserveCopper=0] 金币模式下每个小号保留的铜币数（非负安全整数）
 * @param {number} [params.commandTimeoutMs=10000] 单条协议指令超时毫秒
 * @param {number} [params.battleStopTimeoutMs=2500] 停战等待超时毫秒
 * @returns {Promise<object>} 完整归集汇总结果
 */
export async function executeYuanbaoTransfer({
  accountManager,
  normalizeServerUrl,
  mainAccountId,
  altAccountIds,
  currency,
  reserveYuanbao = 0,
  reserveCopper = 0,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  battleStopTimeoutMs = DEFAULT_BATTLE_STOP_TIMEOUT_MS,
  busyWaitTimeoutMs = DEFAULT_BUSY_WAIT_TIMEOUT_MS,
}) {
  const currencyMode = normalizeTransferCurrency(currency);
  const isGold = currencyMode === 'gold';
  const currencyLabel = isGold ? '金币' : '元宝';
  const transferLabel = isGold ? '金币归集' : '元宝归集';
  const marketCurrency = isGold ? 1 : 2;

  if (!mainAccountId || typeof mainAccountId !== 'string') {
    throw createHttpError(400, `请指定接收${currencyLabel}的大号 mainAccountId`);
  }
  const mainSession = accountManager.requireSession(mainAccountId);

  const reserve = isGold
    ? parseNonNegativeSafeInteger(reserveCopper, 'reserveCopper')
    : parseNonNegativeSafeInteger(reserveYuanbao, 'reserveYuanbao');

  if (!isSessionOnlineWithRole(mainSession)) {
    throw createHttpError(400, `接收${currencyLabel}的大号当前未在线或角色数据尚未加载`);
  }

  const mainServerUrl = normalizeServerUrl(mainSession.config.serverUrl);

  // 收集候选小号列表
  let candidateSessions = [];
  if (altAccountIds !== undefined && altAccountIds !== null) {
    if (!Array.isArray(altAccountIds)) {
      throw createHttpError(400, 'altAccountIds 必须为账号 ID 数组');
    }
    const seen = new Set();
    for (const rawId of altAccountIds) {
      const id = String(rawId || '');
      if (!id || id === mainAccountId || seen.has(id)) continue;
      seen.add(id);
      candidateSessions.push(accountManager.requireSession(id));
    }
  } else {
    for (const session of accountManager.sessions.values()) {
      if (session.config.id === mainAccountId) continue;
      if (session.config.roleTag !== 'alt') continue;
      if (normalizeServerUrl(session.config.serverUrl) !== mainServerUrl) continue;
      candidateSessions.push(session);
    }
  }

  // 1. 预筛选可执行小号，保持 results 与候选列表一致的顺序
  const resultSlots = new Map();
  const executableAlts = [];
  for (const altSession of candidateSessions) {
    const accountId = altSession.config.id;
    const baseItem = isGold
      ? {
          accountId,
          label: altSession.config.label,
          roleName: altSession.characterStore.role?.nickname || '',
          status: 'skipped',
          grossCopper: 0,
          feeCopper: 0,
          netCopper: 0,
          reason: '',
        }
      : {
          accountId,
          label: altSession.config.label,
          roleName: altSession.characterStore.role?.nickname || '',
          status: 'skipped',
          grossYuanbao: 0,
          feeYuanbao: 0,
          netYuanbao: 0,
          reason: '',
        };

    if (normalizeServerUrl(altSession.config.serverUrl) !== mainServerUrl) {
      resultSlots.set(accountId, { ...baseItem, reason: '与大号不在同一区服' });
      continue;
    }
    if (!isSessionOnlineWithRole(altSession)) {
      resultSlots.set(accountId, { ...baseItem, reason: '账号未在线' });
      continue;
    }

    const currentBalance = isGold
      ? getRoleCopperBalance(altSession.characterStore.role)
      : Math.floor(Number(altSession.characterStore.role.yuanbao) || 0);
    const transferAmount = currentBalance - reserve;
    if (transferAmount <= 1) {
      resultSlots.set(accountId, {
        ...baseItem,
        reason: getInsufficientBalanceReason(transferAmount, isGold),
      });
      continue;
    }

    resultSlots.set(accountId, baseItem);
    executableAlts.push(altSession);
  }

  let totalGross = 0;
  let totalFee = 0;
  let totalNet = 0;
  let claimedAmount = 0;
  let withdrawnFromWarehouse = 0;
  let boughtFromShop = 0;

  /**
   * 按当前货币模式组装严格对齐接口契约的响应载荷。
   *
   * @returns {object} 归集响应结果
   */
  const buildResponse = () => ({
    ok: true,
    currency: currencyMode,
    mainAccountId,
    totalGross,
    totalFee,
    totalNet,
    ...(isGold ? { claimedCopper: claimedAmount } : { claimedYuanbao: claimedAmount }),
    autoSupply: {
      withdrawnFromWarehouse,
      boughtFromShop,
    },
    results: candidateSessions.map((s) => resultSlots.get(s.config.id)),
    accounts: accountManager.listSummaries(),
  });

  if (executableAlts.length === 0) {
    return buildResponse();
  }

  // 2. 安全停战并临时挂起大号与全部参与小号的托管（标记归集占用以防看门狗误杀连接，finally 保证恢复）
  const participants = [mainSession, ...executableAlts];
  const savedAutopilotStates = new Map();
  for (const session of participants) {
    session.setYuanbaoTransferBusy?.(true);
    const wasEnabled = Boolean(session.controller?.enabled);
    savedAutopilotStates.set(session.config.id, wasEnabled);
    if (wasEnabled) {
      session.controller.pause(`正在执行${transferLabel}`, false);
    }
  }

  try {
    await Promise.all(
      participants.map(async (session) => {
        await waitControllerNotBusy(session, busyWaitTimeoutMs);
        await stopBattleAndWaitIdle(session, battleStopTimeoutMs);
      }),
    );

    // 3 & 4. 自动备齐大号非绑「首乌丹」并查询大号在售挂单基线（若刚重启命中「角色存档已更新」则自动重连重试一次）
    let stacks = [];
    let initialMine = null;
    const prepareMainMarketState = async () => {
      const supply = await ensureMainShouwuSupply(
        mainSession,
        executableAlts.length,
        commandTimeoutMs,
      );
      withdrawnFromWarehouse += supply.withdrawnFromWarehouse;
      boughtFromShop += supply.boughtFromShop;
      const mineRes = await sendMarketCommand(
        mainSession,
        { action: 'mine', page: 1 },
        commandTimeoutMs,
      );
      return { stacks: supply.stacks, mineRes };
    };

    try {
      const prepared = await prepareMainMarketState();
      stacks = prepared.stacks;
      initialMine = prepared.mineRes;
    } catch (prepErr) {
      if (!isStaleArchiveError(prepErr)) {
        throw prepErr;
      }
      await reconnectSessionForFreshArchive(
        mainSession,
        commandTimeoutMs,
        battleStopTimeoutMs,
        transferLabel,
      );
      const prepared = await prepareMainMarketState();
      stacks = prepared.stacks;
      initialMine = prepared.mineRes;
    }

    const existingListings = Array.isArray(initialMine.data?.listings)
      ? initialMine.data.listings
      : [];
    const knownListingIds = new Set(
      existingListings.filter((item) => item?.id != null).map((item) => String(item.id)),
    );
    const knownClaimIds = new Set(
      (Array.isArray(initialMine.data?.claims) ? initialMine.data.claims : [])
        .filter((item) => item?.id != null)
        .map((item) => String(item.id)),
    );
    const openListingCount = existingListings.filter(
      (item) => item && (item.state == null || item.state === 'OPEN'),
    ).length;
    if (openListingCount >= MAX_OPEN_LISTINGS) {
      throw createHttpError(
        400,
        `大号商会当前在售挂单已达 ${MAX_OPEN_LISTINGS} 条上限，请先清理后再执行${transferLabel}`,
      );
    }

    /**
     * 使用大号当前背包格子向目标小号发送 `create` 定向挂单请求（仅在 `create` 未落库时回滚 `stack.count`）。
     *
     * @param {number} targetRoleId 小号角色 ID
     * @param {number} listingPrice 定向挂单总价
     * @returns {Promise<object>} `create` 成功回包
     */
    const sendCreateListing = async (targetRoleId, listingPrice) => {
      const stack = stacks.find((item) => item.count >= 1);
      if (!stack) {
        const exhaustedErr = new Error(`大号可用非绑「${SHOUWU_ITEM_NAME}」格子已耗尽`);
        exhaustedErr.code = 'SHOUWU_EXHAUSTED';
        throw exhaustedErr;
      }
      stack.count -= 1;
      try {
        return await sendMarketCommand(
          mainSession,
          {
            action: 'create',
            mode: 'SALE',
            assets: [{ kind: 'BAG', id: String(stack.id), count: 1 }],
            price: listingPrice,
            currency: marketCurrency,
            targetId: targetRoleId,
            note: '',
          },
          commandTimeoutMs,
        );
      } catch (err) {
        stack.count += 1;
        throw err;
      }
    };

    /**
     * 在服务端 `create` 已成功但回包省略 `listingId` 时，查询 `mine` 定位新建挂单 ID（命中存档更新仅重连重查 `mine`，绝不重复建单）。
     *
     * @param {number} targetRoleId 小号角色 ID
     * @param {number} listingPrice 定向挂单总价
     * @returns {Promise<string | number | null>} 挂单 ID
     */
    const locateCreatedListingFromMine = async (targetRoleId, listingPrice) => {
      let mineAfterCreate;
      try {
        mineAfterCreate = await sendMarketCommand(
          mainSession,
          { action: 'mine', page: 1 },
          commandTimeoutMs,
        );
      } catch (firstMineErr) {
        if (!isStaleArchiveError(firstMineErr)) {
          throw firstMineErr;
        }
        await reconnectSessionForFreshArchive(
          mainSession,
          commandTimeoutMs,
          battleStopTimeoutMs,
          transferLabel,
        );
        mineAfterCreate = await sendMarketCommand(
          mainSession,
          { action: 'mine', page: 1 },
          commandTimeoutMs,
        );
      }
      return findCreatedListingId(mineAfterCreate.data?.listings, knownListingIds, {
        targetId: targetRoleId,
        price: listingPrice,
        currency: marketCurrency,
      });
    };

    // 5. 逐个小号执行定向挂单 -> 小号购买 -> 小号领回首乌丹
    let successCount = 0;
    for (const altSession of executableAlts) {
      const accountId = altSession.config.id;
      const slot = resultSlots.get(accountId);
      slot.roleName = altSession.characterStore.role?.nickname || slot.roleName;

      if (!isSessionOnlineWithRole(altSession)) {
        slot.status = 'skipped';
        slot.reason = '账号未在线';
        continue;
      }

      const currentBalance = isGold
        ? getRoleCopperBalance(altSession.characterStore.role)
        : Math.floor(Number(altSession.characterStore.role.yuanbao) || 0);
      const price = Math.min(MAX_MARKET_PRICE, currentBalance - reserve);
      if (price <= 1) {
        slot.status = 'skipped';
        slot.reason = getInsufficientBalanceReason(price, isGold);
        continue;
      }

      const altRoleId = Number(altSession.characterStore.role.id);
      let listingId = null;
      try {
        let createRes;
        try {
          createRes = await sendCreateListing(altRoleId, price);
        } catch (firstCreateErr) {
          if (!isStaleArchiveError(firstCreateErr)) {
            throw firstCreateErr;
          }
          await reconnectSessionForFreshArchive(
            mainSession,
            commandTimeoutMs,
            battleStopTimeoutMs,
            transferLabel,
          );
          const refreshedInv = await sendMarketCommand(
            mainSession,
            { action: 'inventory' },
            commandTimeoutMs,
          );
          stacks = extractShouwuStacks(refreshedInv.data).stacks;
          createRes = await sendCreateListing(altRoleId, price);
        }

        listingId =
          createRes.data?.listingId ??
          createRes.data?.listing?.id ??
          createRes.data?.id ??
          null;
        if (listingId == null) {
          listingId = await locateCreatedListingFromMine(altRoleId, price);
        }
      } catch (createErr) {
        slot.status = 'failed';
        slot.reason = createErr?.message || '大号创建定向挂单失败';
        continue;
      }

      if (listingId == null) {
        slot.status = 'failed';
        slot.reason = '定向挂单已创建，但未能从商会列表定位挂单 ID';
        continue;
      }
      knownListingIds.add(String(listingId));

      const buyPayload = {
        action: 'buy',
        listingId,
        legacyId: listingId,
        price,
        currency: marketCurrency,
      };
      try {
        try {
          await sendMarketCommand(altSession, buyPayload, commandTimeoutMs);
        } catch (firstBuyErr) {
          if (!isStaleArchiveError(firstBuyErr)) {
            throw firstBuyErr;
          }
          // 小号命中「角色存档已更新」时自动重连该小号刷新会话，并对同一挂单重试一次购买
          await reconnectSessionForFreshArchive(
            altSession,
            commandTimeoutMs,
            battleStopTimeoutMs,
            transferLabel,
          );
          await sendMarketCommand(altSession, buyPayload, commandTimeoutMs);
        }
      } catch (buyErr) {
        let cancelNote = '';
        const cancelPayload = {
          action: 'cancel',
          listingId,
          legacyId: listingId,
        };
        try {
          try {
            await sendMarketCommand(mainSession, cancelPayload, commandTimeoutMs);
          } catch (firstCancelErr) {
            if (!isStaleArchiveError(firstCancelErr)) {
              throw firstCancelErr;
            }
            await reconnectSessionForFreshArchive(
              mainSession,
              commandTimeoutMs,
              battleStopTimeoutMs,
              transferLabel,
            );
            await sendMarketCommand(mainSession, cancelPayload, commandTimeoutMs);
          }
        } catch (cancelErr) {
          cancelNote = `（自动撤单失败：${cancelErr?.message || '未知错误'}）`;
        }
        slot.status = 'failed';
        slot.reason = `${buyErr?.message || '小号购买挂单失败'}${cancelNote}`;
        continue;
      }

      // 购买成功后顺手帮小号从商会待领取领回首乌丹（失败不影响主结果）
      try {
        const altMine = await sendMarketCommand(
          altSession,
          { action: 'mine', page: 1 },
          commandTimeoutMs,
        );
        const altClaims = Array.isArray(altMine.data?.claims) ? altMine.data.claims : [];
        for (const claim of altClaims) {
          if (claim?.id == null) continue;
          await sendMarketCommand(
            altSession,
            { action: 'claim', claimId: claim.id },
            commandTimeoutMs,
          );
        }
      } catch {
        // 领回首乌丹失败不影响货币转移主结果
      }

      const fee = isGold ? calculateMarketGoldFee(price) : calculateMarketYuanbaoFee(price);
      const net = price - fee;
      slot.status = 'ok';
      if (isGold) {
        slot.grossCopper = price;
        slot.feeCopper = fee;
        slot.netCopper = net;
      } else {
        slot.grossYuanbao = price;
        slot.feeYuanbao = fee;
        slot.netYuanbao = net;
      }
      slot.reason = '';

      totalGross += price;
      totalFee += fee;
      totalNet += net;
      successCount += 1;
    }

    // 6. 大号统一领取商会待领款项（异常隔离：单条或查询异常不抛 500，且支持一次存档更新自动重连重试）
    if (successCount > 0 && isSessionOnlineWithRole(mainSession)) {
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
              transferLabel,
            );
            return await sendMarketCommand(mainSession, payload, commandTimeoutMs);
          }
          throw err;
        }
      };

      for (let round = 0; round < 5; round += 1) {
        let mainMine;
        try {
          mainMine = await sendMainClaimCommand({ action: 'mine', page: 1 });
        } catch (mineErr) {
          mainSession.controller?.log(
            `${transferLabel}后查询大号待领取列表失败（${mineErr?.message || '未知错误'}），可稍后在商会手动领取`,
            'warning',
          );
          break;
        }
        const mainClaims = Array.isArray(mainMine.data?.claims) ? mainMine.data.claims : [];
        const targetClaims = mainClaims.filter((claim) => {
          if (!claim || claim.id == null) return false;
          const claimKey = String(claim.id);
          if (attemptedClaimIds.has(claimKey)) return false;
          const hasAssets = Array.isArray(claim.assets) && claim.assets.length > 0;
          if (hasAssets) return false;
          if (isGold) {
            if (extractClaimGold(claim) > 0) return true;
            if (knownClaimIds.has(claimKey)) return false;
            return extractClaimYuanbao(claim) === 0;
          }
          if (extractClaimYuanbao(claim) > 0) return true;
          if (knownClaimIds.has(claimKey)) return false;
          return extractClaimGold(claim) === 0;
        });
        if (targetClaims.length === 0) break;

        for (const claim of targetClaims) {
          attemptedClaimIds.add(String(claim.id));
          if (isGold) {
            const beforeMoney = getRoleCopperBalance(mainSession.characterStore.role);
            try {
              const claimRes = await sendMainClaimCommand({ action: 'claim', claimId: claim.id });
              const afterMoney = getRoleCopperBalance(mainSession.characterStore.role);
              const explicitGold =
                extractClaimGold(claim) || extractClaimGold(claimRes.data);
              claimedAmount += explicitGold > 0 ? explicitGold : Math.max(0, afterMoney - beforeMoney);
            } catch (claimErr) {
              mainSession.controller?.log(
                `领取商会${currencyLabel}记录 #${claim.id} 失败（${claimErr?.message || '未知错误'}），将继续领取其余款项`,
                'warning',
              );
            }
          } else {
            const beforeYb = Math.floor(Number(mainSession.characterStore.role?.yuanbao) || 0);
            try {
              const claimRes = await sendMainClaimCommand({ action: 'claim', claimId: claim.id });
              const afterYb = Math.floor(Number(mainSession.characterStore.role?.yuanbao) || 0);
              const explicitYb =
                extractClaimYuanbao(claim) || extractClaimYuanbao(claimRes.data);
              claimedAmount += explicitYb > 0 ? explicitYb : Math.max(0, afterYb - beforeYb);
            } catch (claimErr) {
              mainSession.controller?.log(
                `领取商会${currencyLabel}记录 #${claim.id} 失败（${claimErr?.message || '未知错误'}），将继续领取其余款项`,
                'warning',
              );
            }
          }
        }

        const remainingTotal = Math.floor(Number(mainMine.data?.claimTotal) || 0);
        if (remainingTotal <= targetClaims.length) break;
      }
    }

    const unitSuffix = isGold ? ' 铜' : '';
    mainSession.controller?.log(
      `${transferLabel}完成：成功 ${successCount} 个小号，总额 ${totalGross}${unitSuffix}，手续费 ${totalFee}${unitSuffix}，实收 ${totalNet}${unitSuffix}，已领取 ${claimedAmount}${unitSuffix}`,
    );
  } finally {
    // 7. 释放归集占用标志，并在尊重用户期间手动暂停的前提下恢复此前运行中的托管状态
    for (const session of participants) {
      session.setYuanbaoTransferBusy?.(false);
      const wasEnabled = savedAutopilotStates.get(session.config.id);
      if (wasEnabled) {
        const pausedByUser = session.controller?.lastPause?.byUser === true;
        const lastPauseReason = String(session.controller?.lastPause?.reason || '');
        if (
          session.controller?.lastPause &&
          !pausedByUser &&
          (lastPauseReason.includes('元宝归集') || lastPauseReason.includes('金币归集'))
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

  return buildResponse();
}
