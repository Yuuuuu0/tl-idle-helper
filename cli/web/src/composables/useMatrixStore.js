/**
 * 多账号矩阵全局状态与生命周期管理组合式函数（Composable）。
 * 统一协调账号列表、全局产能聚合、WebSocket 实时流、单秒让位计时器以及 RemoteControllerProxy。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { message } from 'ant-design-vue';
import {
  cloneAccountConfig,
  createAccount,
  deleteAccount,
  fetchAccounts,
  sendAccountAction,
  updateAccount,
} from '../services/api.js';
import { MatrixWsClient } from '../services/ws-client.js';
import { RemoteControllerProxy } from '../bridge/remote-controller.js';

const SELECTED_STORAGE_KEY = 'tl-matrix:selected-account-id';

/**
 * 创建多账号矩阵控制台的状态管理实例。
 * @returns {object} 响应式状态与业务操作集合
 */
export function useMatrixStore() {
  const accounts = ref([]);
  const loadingAccounts = ref(false);
  const selectedAccountId = ref(null);
  const wsStatus = ref('connecting');
  const nowTick = ref(Date.now());
  const busyMap = ref({});

  /**
   * 标记某个账号的按钮正在执行异步操作。
   * @param {string} id 账号 ID
   * @param {boolean} flag 是否忙碌
   */
  function setAccountBusy(id, flag) {
    busyMap.value = { ...busyMap.value, [id]: flag };
  }

  /**
   * 用最新返回的单条账号摘要原地更新列表。
   * @param {object} nextAccount 最新的 AccountSummary
   */
  function upsertAccountSummary(nextAccount) {
    if (!nextAccount?.id) return;
    const idx = accounts.value.findIndex((item) => item.id === nextAccount.id);
    if (idx >= 0) {
      const next = [...accounts.value];
      next[idx] = nextAccount;
      accounts.value = next;
    } else {
      accounts.value = [...accounts.value, nextAccount];
    }
  }

  /** 当前选中的账号摘要对象 */
  const selectedAccount = computed(() => {
    return accounts.value.find((item) => item.id === selectedAccountId.value) || null;
  });

  /**
   * 全局矩阵实时产能总览：汇总全部在线账号每小时经验、净金币、棉布碎片、秘银碎片，
   * 以及在线数、托管数、让位数、异常数统计。
   */
  const matrixMetrics = computed(() => {
    const list = accounts.value;
    let onlineCount = 0;
    let autopilotCount = 0;
    let yieldedCount = 0;
    let alertCount = 0;
    let totalExpPerHour = 0;
    let totalGrossGoldPerHour = 0;
    let totalPotionCostPerHour = 0;
    let totalNetGoldPerHour = 0;
    let totalCottonPerHour = 0;
    let totalMithrilPerHour = 0;

    for (const acc of list) {
      if (acc.connectionState === 'online') {
        onlineCount += 1;
        if (acc.incomePerHour) {
          const exp = Number(acc.incomePerHour.exp) || 0;
          const gold = Number(acc.incomePerHour.gold) || 0;
          const potionCost = Number(acc.incomePerHour.potionCost) || 0;
          const cotton = Number(acc.incomePerHour.cotton) || 0;
          const mithril = Number(acc.incomePerHour.mithril) || 0;
          totalExpPerHour += exp;
          totalGrossGoldPerHour += gold;
          totalPotionCostPerHour += potionCost;
          totalNetGoldPerHour += gold - potionCost;
          totalCottonPerHour += cotton;
          totalMithrilPerHour += mithril;
        }
      }
      if (acc.autopilotEnabled && acc.connectionState === 'online') {
        autopilotCount += 1;
      }
      if (acc.connectionState === 'yielded') {
        yieldedCount += 1;
      }
      if (acc.connectionState === 'auth_failed') {
        alertCount += 1;
      }
    }

    return {
      totalCount: list.length,
      onlineCount,
      autopilotCount,
      yieldedCount,
      alertCount,
      totalExpPerHour,
      totalGrossGoldPerHour,
      totalPotionCostPerHour,
      totalNetGoldPerHour,
      totalCottonPerHour,
      totalMithrilPerHour,
    };
  });

  /** 管理端 WebSocket 客户端实例 */
  const wsClient = new MatrixWsClient({
    onStatusChange(status) {
      wsStatus.value = status;
    },
    onMessage(msg) {
      if (msg.type === 'ACCOUNTS_SNAPSHOT' && Array.isArray(msg.accounts)) {
        applyAccountsSnapshot(msg.accounts);
      } else if (msg.type === 'ACCOUNT_PANEL_INIT') {
        controllerProxy.applyInit(msg);
      } else if (msg.type === 'ACCOUNT_PANEL_STATIC') {
        controllerProxy.applyStatic(msg);
      } else if (msg.type === 'ACCOUNT_PANEL_TICK') {
        controllerProxy.applyTick(msg);
      } else if (msg.type === 'ACCOUNT_PREVIEW_RESULT') {
        controllerProxy.applyPreviewResult(msg);
      }
    },
  });

  /** 供原版 TLPanel 挂载的远程控制器代理单例 */
  const controllerProxy = new RemoteControllerProxy({
    wsClient,
    notify(type, text) {
      if (typeof message[type] === 'function') {
        message[type](text);
      }
    },
    onAccountUpdated(account) {
      upsertAccountSummary(account);
    },
  });

  /**
   * 选中一个账号并切换后端 WebSocket 订阅。
   * @param {string|null} accountId 目标账号 ID
   */
  function selectAccount(accountId) {
    const nextId = accountId ?? null;
    if (selectedAccountId.value === nextId && controllerProxy.accountId === nextId) {
      return;
    }
    selectedAccountId.value = nextId;
    try {
      if (nextId) localStorage.setItem(SELECTED_STORAGE_KEY, nextId);
      else localStorage.removeItem(SELECTED_STORAGE_KEY);
    } catch {
      // 忽略本地存储写入异常
    }
    const summary = accounts.value.find((item) => item.id === nextId) || null;
    controllerProxy.setAccount(nextId, summary);
    wsClient.subscribeAccount(nextId);
  }

  /**
   * 应用最新的全量账号摘要快照并维护当前选中态。
   * @param {Array<object>} list 最新账号列表
   */
  function applyAccountsSnapshot(list) {
    accounts.value = list;
    const currentId = selectedAccountId.value;
    if (currentId) {
      const match = list.find((item) => item.id === currentId);
      if (match) {
        controllerProxy.syncSummary(match);
        return;
      }
    }
    if (list.length > 0) {
      let preferredId = null;
      try {
        const saved = localStorage.getItem(SELECTED_STORAGE_KEY);
        if (saved && list.some((item) => item.id === saved)) {
          preferredId = saved;
        }
      } catch {
        // 忽略本地存储读取异常
      }
      selectAccount(preferredId || list[0].id);
    } else if (currentId !== null) {
      selectAccount(null);
    }
  }

  /**
   * 主动通过 REST 拉取账号列表。
   * @param {{ silent?: boolean }} [options] 是否静默不弹窗提示
   * @returns {Promise<void>}
   */
  async function refreshAccounts(options = {}) {
    loadingAccounts.value = true;
    try {
      const res = await fetchAccounts();
      applyAccountsSnapshot(Array.isArray(res?.accounts) ? res.accounts : []);
    } catch (err) {
      if (!options.silent) {
        message.error(`拉取账号列表失败：${err.message}`);
      }
    } finally {
      loadingAccounts.value = false;
    }
  }

  /**
   * 新增游戏账号并自动选中它。
   * @param {object} payload 账号表单数据
   * @returns {Promise<object>} 创建后的账号摘要
   */
  async function handleCreateAccount(payload) {
    const res = await createAccount(payload);
    if (res?.account) {
      upsertAccountSummary(res.account);
      selectAccount(res.account.id);
      message.success(`已添加账号「${res.account.label}」`);
      return res.account;
    }
    await refreshAccounts({ silent: true });
    return null;
  }

  /**
   * 编辑已有账号资料或热更新凭证。
   * @param {string} id 账号 ID
   * @param {object} payload 更新字段
   * @returns {Promise<object>} 更新后的账号摘要
   */
  async function handleUpdateAccount(id, payload) {
    const res = await updateAccount(id, payload);
    if (res?.account) {
      upsertAccountSummary(res.account);
      if (selectedAccountId.value === id) {
        controllerProxy.syncSummary(res.account);
      }
      message.success(`已更新账号「${res.account.label}」`);
      return res.account;
    }
    await refreshAccounts({ silent: true });
    return null;
  }

  /**
   * 删除账号实例。
   * @param {string} id 账号 ID
   * @param {boolean} [keepData=false] 是否保留历史持久化数据
   * @returns {Promise<void>}
   */
  async function handleDeleteAccount(id, keepData = false) {
    setAccountBusy(id, true);
    try {
      await deleteAccount(id, { keepData });
      const remaining = accounts.value.filter((item) => item.id !== id);
      applyAccountsSnapshot(remaining);
      message.success(keepData ? '账号已移除（历史数据已保留）' : '账号已删除');
    } catch (err) {
      message.error(`删除账号失败：${err.message}`);
    } finally {
      setAccountBusy(id, false);
    }
  }

  /**
   * 对指定账号执行连接、断开、让位、恢复接管或启停托管动作。
   * @param {string} id 账号 ID
   * @param {string} action 动作名
   * @param {object} [payload] 附加参数
   * @returns {Promise<void>}
   */
  async function handleAccountAction(id, action, payload = {}) {
    setAccountBusy(id, true);
    const toastLabels = {
      connect: '正在建立连接',
      disconnect: '已断开连接',
      yield: '已主动让位给浏览器登录',
      resume: '正在恢复接管连接',
      startAutopilot: '已开启自动托管',
      pauseAutopilot: '已暂停自动托管',
      stopBattle: '已下发停止战斗指令',
    };
    try {
      const res = await sendAccountAction(id, action, payload);
      if (res?.account) {
        upsertAccountSummary(res.account);
        if (selectedAccountId.value === id) {
          controllerProxy.syncSummary(res.account);
        }
      }
      if (toastLabels[action]) {
        message.success(toastLabels[action]);
      }
    } catch (err) {
      message.error(`指令执行失败：${err.message}`);
    } finally {
      setAccountBusy(id, false);
    }
  }

  /**
   * 批量克隆源账号策略到多个目标账号。
   * @param {{ sourceAccountId: string, targetAccountIds: string[], sections: string[] }} payload 克隆配置参数
   * @returns {Promise<{ ok: boolean, updatedIds: string[] }>}
   */
  async function handleCloneConfig(payload) {
    const res = await cloneAccountConfig(payload);
    const count = res?.updatedIds?.length ?? payload.targetAccountIds.length;
    message.success(`策略已成功同步至 ${count} 个账号`);
    if (selectedAccountId.value && payload.targetAccountIds.includes(selectedAccountId.value)) {
      wsClient.subscribeAccount(selectedAccountId.value);
    }
    return res;
  }

  let clockTimer = null;

  onMounted(() => {
    refreshAccounts({ silent: true });
    wsClient.connect();
    clockTimer = setInterval(() => {
      nowTick.value = Date.now();
    }, 1000);
  });

  onBeforeUnmount(() => {
    if (clockTimer) clearInterval(clockTimer);
    wsClient.close();
    controllerProxy.destroy();
  });

  return {
    accounts,
    loadingAccounts,
    selectedAccountId,
    selectedAccount,
    wsStatus,
    nowTick,
    busyMap,
    matrixMetrics,
    wsClient,
    controllerProxy,
    selectAccount,
    refreshAccounts,
    handleCreateAccount,
    handleUpdateAccount,
    handleDeleteAccount,
    handleAccountAction,
    handleCloneConfig,
  };
}
