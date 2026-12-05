/**
 * 小号元宝一键归集（首乌丹定向交易）计算与预览工具。
 * 严格对齐 api-contract-v2.md 第 3 节手续费口径（1% 向上取整）与可执行过滤条件。
 */

/** 商会单笔挂单最高元宝上限 */
export const MAX_MARKET_YUANBAO = 2_000_000_000;

/**
 * 归一化区服 URL，去除首尾空白与末尾斜杠以便可靠比较同区服。
 * @param {string|null|undefined} url 区服地址
 * @returns {string} 归一化后的区服 URL
 */
export function normalizeServerUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * 计算商会元宝交易 1% 手续费（向上取整，与后端 Math.ceil(price / 100) 严格一致）。
 * @param {number} amount 转出元宝数
 * @returns {number} 商会税（整数）
 */
export function calcMarketYuanbaoFee(amount) {
  const n = Math.floor(Number(amount) || 0);
  if (n <= 0) return 0;
  return Math.ceil(n / 100);
}

/**
 * 判断账号是否已在线且已加载游戏角色（可执行商会操作）。
 * @param {object|null|undefined} acc 账号摘要
 * @returns {boolean} 是否在线就绪
 */
export function isAccountOnlineReady(acc) {
  return Boolean(acc && acc.connectionState === 'online' && acc.role?.id != null);
}

/**
 * 为元宝归集弹窗自动挑选默认接收大号 ID。
 * 优先级：在线大号 > 任意大号 > 在线账号 > 首个账号。
 * @param {Array<object>} accounts 全部账号摘要
 * @returns {string|null} 默认大号 ID
 */
export function pickDefaultMainAccountId(accounts = []) {
  if (!Array.isArray(accounts) || accounts.length === 0) return null;
  const onlineMain = accounts.find((acc) => acc.roleTag === 'main' && isAccountOnlineReady(acc));
  if (onlineMain) return onlineMain.id;
  const anyMain = accounts.find((acc) => acc.roleTag === 'main');
  if (anyMain) return anyMain.id;
  const anyOnline = accounts.find((acc) => isAccountOnlineReady(acc));
  if (anyOnline) return anyOnline.id;
  return accounts[0].id;
}

/**
 * 根据目标大号、小号保留元宝数和当前勾选集合，构建完整的元宝归集预览方案。
 * @param {object} params 计算参数
 * @param {Array<object>} params.accounts 全部账号摘要
 * @param {string|null} params.mainAccountId 目标接收大号 ID
 * @param {number} [params.reserveYuanbao=0] 每个小号保留的元宝整数
 * @param {Array<string>} [params.selectedAltIds] 当前已勾选的小号 ID 列表
 * @returns {object} 包含大号状态、同区服小号明细、已勾选汇总的预览对象
 */
export function buildYuanbaoTransferPlan({
  accounts = [],
  mainAccountId = null,
  reserveYuanbao = 0,
  selectedAltIds = [],
}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const reserve = Math.max(0, Math.floor(Number(reserveYuanbao) || 0));
  const selectedSet = new Set(Array.isArray(selectedAltIds) ? selectedAltIds : []);
  const mainAccount = list.find((acc) => acc.id === mainAccountId) || null;
  const mainOnlineReady = isAccountOnlineReady(mainAccount);
  const mainServer = normalizeServerUrl(mainAccount?.serverUrl);
  const mainCurrentYuanbao = Math.max(0, Math.floor(Number(mainAccount?.role?.yuanbao) || 0));

  let otherServerAltCount = 0;
  const altRows = [];

  for (const acc of list) {
    if (!acc || acc.id === mainAccount?.id) continue;
    if (acc.roleTag !== 'alt') continue;
    if (mainAccount && normalizeServerUrl(acc.serverUrl) !== mainServer) {
      otherServerAltCount += 1;
      continue;
    }

    const onlineReady = isAccountOnlineReady(acc);
    const currentYuanbao = Math.max(0, Math.floor(Number(acc.role?.yuanbao) || 0));

    let eligible = false;
    let disabledReason = '';
    let transferAmount = 0;
    let feeYuanbao = 0;
    let netYuanbao = 0;

    if (!onlineReady) {
      disabledReason = acc.connectionState === 'online' ? '未加载角色' : '未在线';
    } else if (currentYuanbao <= 0) {
      disabledReason = '无可用元宝';
    } else {
      const rawTransfer = currentYuanbao - reserve;
      if (rawTransfer <= 0) {
        disabledReason = '扣除保留额后无可用元宝';
      } else if (rawTransfer <= 1) {
        transferAmount = rawTransfer;
        feeYuanbao = calcMarketYuanbaoFee(rawTransfer);
        netYuanbao = 0;
        disabledReason = '≤1 元宝扣税后实收为 0';
      } else {
        transferAmount = Math.min(MAX_MARKET_YUANBAO, rawTransfer);
        feeYuanbao = calcMarketYuanbaoFee(transferAmount);
        netYuanbao = transferAmount - feeYuanbao;
        eligible = true;
      }
    }

    altRows.push({
      account: acc,
      accountId: acc.id,
      label: acc.label || acc.username || acc.id,
      roleName: acc.role?.nickname || '',
      onlineReady,
      currentYuanbao,
      transferAmount,
      feeYuanbao,
      netYuanbao,
      eligible,
      disabledReason,
      checked: eligible && selectedSet.has(acc.id),
    });
  }

  // 可归集小号按可转出额降序置顶，其次按在线与当前余额排列
  altRows.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.eligible && b.eligible && a.transferAmount !== b.transferAmount) {
      return b.transferAmount - a.transferAmount;
    }
    if (a.onlineReady !== b.onlineReady) return a.onlineReady ? -1 : 1;
    return b.currentYuanbao - a.currentYuanbao;
  });

  const eligibleRows = altRows.filter((row) => row.eligible);
  const checkedRows = altRows.filter((row) => row.checked);

  let totalGross = 0;
  let totalFee = 0;
  let totalNet = 0;
  for (const row of checkedRows) {
    totalGross += row.transferAmount;
    totalFee += row.feeYuanbao;
    totalNet += row.netYuanbao;
  }

  return {
    mainAccount,
    mainOnlineReady,
    mainCurrentYuanbao,
    reserveYuanbao: reserve,
    altRows,
    eligibleAltIds: eligibleRows.map((row) => row.accountId),
    checkedAltIds: checkedRows.map((row) => row.accountId),
    otherServerAltCount,
    summary: {
      selectedCount: checkedRows.length,
      eligibleCount: eligibleRows.length,
      totalAltCount: altRows.length,
      totalGross,
      totalFee,
      totalNet,
      projectedMainYuanbao: mainCurrentYuanbao + totalNet,
    },
  };
}

/**
 * 统计侧边栏展示用的「当前可归集小号元宝总额」（默认对齐默认大号同区服的在线小号，若无大号则统计全部在线小号）。
 * @param {Array<object>} accounts 全部账号摘要
 * @returns {{ eligibleAltCount: number, totalGross: number, totalNet: number }} 可归集汇总
 */
export function summarizeCollectableAltYuanbao(accounts = []) {
  const list = Array.isArray(accounts) ? accounts : [];
  const defaultMainId = pickDefaultMainAccountId(list);
  const defaultMain = list.find((acc) => acc.id === defaultMainId) || null;
  const hasMainRole = defaultMain?.roleTag === 'main';
  const mainServer = hasMainRole ? normalizeServerUrl(defaultMain.serverUrl) : '';

  let eligibleAltCount = 0;
  let totalGross = 0;
  let totalNet = 0;

  for (const acc of list) {
    if (!acc || acc.roleTag !== 'alt') continue;
    if (hasMainRole && normalizeServerUrl(acc.serverUrl) !== mainServer) continue;
    if (!isAccountOnlineReady(acc)) continue;
    const yuanbao = Math.floor(Number(acc.role?.yuanbao) || 0);
    if (yuanbao < 2) continue;
    const amount = Math.min(MAX_MARKET_YUANBAO, yuanbao);
    const fee = calcMarketYuanbaoFee(amount);
    eligibleAltCount += 1;
    totalGross += amount;
    totalNet += amount - fee;
  }

  return {
    eligibleAltCount,
    totalGross,
    totalNet,
  };
}
