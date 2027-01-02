/**
 * 多账号矩阵全局状态与生命周期管理组合式函数（Composable）。
 * 统一协调账号列表、全局产能聚合、WebSocket 实时流、单秒让位计时器以及 RemoteControllerProxy。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { message } from 'ant-design-vue';
import {
  batchAccountAction,
  cloneAccountConfig,
  closeAccountTakeover,
  createAccount,
  deleteAccount,
  executeGemSynth,
  exportAccountData,
  exportMatrixBundle,
  fetchAccounts,
  fetchItemCatalog,
  importAccountData,
  importMatrixBundle,
  sendAccountAction,
  startAccountTakeover,
  syncItemCatalog,
  transferMatrixItems,
  transferMatrixYuanbao,
  updateAccount,
} from '../services/api.js';
import { MatrixWsClient } from '../services/ws-client.js';
import { RemoteControllerProxy } from '../bridge/remote-controller.js';
import { setSharedItemCatalog } from '../bridge/trade-panel-patch.js';
import { createTakeoverWindowManager } from '../utils/takeover-window.js';

const SELECTED_STORAGE_KEY = 'tl-matrix:selected-account-id';

/**
 * 创建多账号矩阵控制台的状态管理实例。
 * @param {{ onScriptUpdated?: (msg: object) => void }} [options] 可选生命周期钩子
 * @returns {object} 响应式状态与业务操作集合
 */
export function useMatrixStore(options = {}) {
  const accounts = ref([]);
  /** 最近一条物品回收执行进度（WS 推送，供回收弹窗实时刷新） */
  const lastRecycleRecord = ref(null);
  /** 小号未绑物品一键归集实时进度（WS 推送，供归集弹窗实时步骤视图展示） */
  const itemTransferProgress = ref(null);
  const loadingAccounts = ref(false);
  const selectedAccountId = ref(null);
  const wsStatus = ref('connecting');
  const nowTick = ref(Date.now());
  const busyMap = ref({});
  const batchBusy = ref(false);
  const catalogItems = shallowRef([]);
  const catalogEquipments = shallowRef([]);
  const catalogEquipSets = shallowRef([]);
  const catalogSyncedAt = ref(null);
  const syncingCatalog = ref(false);
  /** 服务端状态单调版本号，用于丢弃慢速隧道上滞后到达的旧 ACCOUNTS_SNAPSHOT */
  let lastAccountsSeq = 0;
  /** WebSocket SCRIPT_UPDATED 广播回调集合 */
  const scriptUpdatedListeners = new Set();
  if (typeof options?.onScriptUpdated === 'function') {
    scriptUpdatedListeners.add(options.onScriptUpdated);
  }

  /**
   * 订阅服务端广播的 SCRIPT_UPDATED 消息，返回取消订阅函数。
   * @param {(msg: object) => void} listener 回调函数
   * @returns {() => void} 取消订阅句柄
   */
  function onScriptUpdated(listener) {
    if (typeof listener !== 'function') return () => {};
    scriptUpdatedListeners.add(listener);
    return () => {
      scriptUpdatedListeners.delete(listener);
    };
  }

  /**
   * 推进已知服务端状态版本号。
   * @param {number|undefined} seq 响应或推送中携带的序列号
   */
  function advanceAccountsSeq(seq) {
    if (typeof seq === 'number' && seq > lastAccountsSeq) {
      lastAccountsSeq = seq;
    }
  }

  /**
   * 触发浏览器下载 JSON 文件。
   * @param {string} filename 文件名
   * @param {object} payload JSON 对象
   */
  function triggerJsonDownload(filename, payload) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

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
        applyAccountsSnapshot(msg.accounts, msg.seq);
      } else if (msg.type === 'ACCOUNT_PANEL_INIT') {
        controllerProxy.applyInit(msg);
      } else if (msg.type === 'ACCOUNT_PANEL_STATIC') {
        controllerProxy.applyStatic(msg);
      } else if (msg.type === 'ACCOUNT_PANEL_TICK') {
        controllerProxy.applyTick(msg);
      } else if (msg.type === 'ACCOUNT_PREVIEW_RESULT') {
        controllerProxy.applyPreviewResult(msg);
      } else if (msg.type === 'SCRIPT_UPDATED') {
        for (const listener of scriptUpdatedListeners) {
          try {
            listener(msg);
          } catch {
            // 忽略单个监听者异常，避免中断 WebSocket 消息循环
          }
        }
      } else if (msg.type === 'ITEM_CATALOG_UPDATED') {
        void refreshItemCatalog({ silent: true });
      } else if (msg.type === 'RECYCLE_PROGRESS' && msg.record) {
        lastRecycleRecord.value = msg.record;
      } else if (msg.type === 'ITEM_TRANSFER_PROGRESS' && msg.progress) {
        itemTransferProgress.value = msg.progress;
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
    onAccountUpdated(account, seq) {
      advanceAccountsSeq(seq);
      upsertAccountSummary(account);
    },
  });

  /** 弹窗接管窗口管理器（维护 Map<accountId, Window> 与 500ms 关闭监测轮询） */
  const takeoverManager = createTakeoverWindowManager({
    startTakeover: startAccountTakeover,
    closeTakeover: closeAccountTakeover,
    getAccount(id) {
      return accounts.value.find((item) => item.id === id) || null;
    },
    onAccountUpdated(account, seq) {
      advanceAccountsSeq(seq);
      upsertAccountSummary(account);
      if (selectedAccountId.value === account?.id) {
        controllerProxy.syncSummary(account, seq);
      }
    },
    setAccountBusy,
    notify(type, text) {
      if (typeof message[type] === 'function') {
        message[type](text);
      }
    },
    pollMs: 500,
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
   * 应用最新的全量账号摘要快照并维护当前选中态（自动忽略序号早于最新写回执的滞后快照）。
   * @param {Array<object>} list 最新账号列表
   * @param {number} [seq] 服务端状态版本号
   */
  function applyAccountsSnapshot(list, seq) {
    if (typeof seq === 'number') {
      if (seq < lastAccountsSeq) return;
      lastAccountsSeq = seq;
    }
    accounts.value = list;
    const currentId = selectedAccountId.value;
    if (currentId) {
      const match = list.find((item) => item.id === currentId);
      if (match) {
        controllerProxy.syncSummary(match, seq);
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
      applyAccountsSnapshot(Array.isArray(res?.accounts) ? res.accounts : [], res?.seq);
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
    advanceAccountsSeq(res?.seq);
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
    advanceAccountsSeq(res?.seq);
    if (res?.account) {
      upsertAccountSummary(res.account);
      if (selectedAccountId.value === id) {
        controllerProxy.syncSummary(res.account, res.seq);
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
    takeoverManager.closeForAccount(id);
    setAccountBusy(id, true);
    try {
      const res = await deleteAccount(id, { keepData });
      advanceAccountsSeq(res?.seq);
      const remaining = accounts.value.filter((item) => item.id !== id);
      applyAccountsSnapshot(remaining, res?.seq);
      message.success(keepData ? '账号已移除（历史数据已保留）' : '账号已删除');
    } catch (err) {
      message.error(`删除账号失败：${err.message}`);
    } finally {
      setAccountBusy(id, false);
    }
  }

  /**
   * 发起或聚焦指定账号的弹窗接管（同步开窗防浏览器拦截，关闭窗口自动恢复托管）。
   * @param {string} id 账号 ID
   * @returns {Promise<boolean>} 是否成功打开或聚焦游戏窗口
   */
  function handleTakeoverAccount(id) {
    return takeoverManager.openForAccount(id);
  }

  /**
   * 执行小号元宝一键归集给大号，并在完成后同步刷新全矩阵账号余额。
   * @param {{ mainAccountId: string, altAccountIds?: string[], reserveYuanbao?: number }} payload 归集请求参数
   * @returns {Promise<object>} 归集汇总与逐号明细
   */
  async function handleTransferYuanbao(payload) {
    const res = await transferMatrixYuanbao(payload);
    advanceAccountsSeq(res?.seq);
    if (Array.isArray(res?.accounts)) {
      applyAccountsSnapshot(res.accounts, res.seq);
    } else {
      await refreshAccounts({ silent: true });
    }
    return res;
  }

  /**
   * 执行小号未绑定物品一键归集给目标账号，并在完成后同步刷新全矩阵账号摘要。
   * @param {{ mainAccountId: string, items: Array<object> }} payload 物品归集参数
   * @returns {Promise<object>} 归集汇总与逐号明细
   */
  async function handleTransferItems(payload) {
    itemTransferProgress.value = null;
    const res = await transferMatrixItems(payload);
    advanceAccountsSeq(res?.seq);
    if (Array.isArray(res?.accounts)) {
      applyAccountsSnapshot(res.accounts, res.seq);
    } else {
      await refreshAccounts({ silent: true });
    }
    return res;
  }

  /**
   * 对指定账号执行连接、断开、让位、恢复接管或启停托管动作。
   * @param {string} id 账号 ID
   * @param {string} action 动作名
   * @param {object} [payload] 附加参数
   * @returns {Promise<void>}
   */
  async function handleAccountAction(id, action, payload = {}) {
    if (action === 'resume' || action === 'disconnect' || action === 'connect' || action === 'yield') {
      takeoverManager.closeForAccount(id);
    }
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
      advanceAccountsSeq(res?.seq);
      if (res?.account) {
        upsertAccountSummary(res.account);
        if (selectedAccountId.value === id) {
          controllerProxy.syncSummary(res.account, res.seq);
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
    advanceAccountsSeq(res?.seq);
    const count = res?.updatedIds?.length ?? payload.targetAccountIds.length;
    message.success(`策略已成功同步至 ${count} 个账号`);
    if (selectedAccountId.value && payload.targetAccountIds.includes(selectedAccountId.value)) {
      wsClient.subscribeAccount(selectedAccountId.value);
    }
    return res;
  }

  /**
   * 对全矩阵或筛选子集执行批量控制（全部启动托管、全部暂停托管、全部连接、全部让位、全部断开）。
   * @param {string} action 批量动作名
   * @param {{ accountIds?: string[], staggerMs?: number }} [options] 附加控制项
   * @returns {Promise<object|null>}
   */
  async function handleBatchAction(action, options = {}) {
    if (action === 'resume' || action === 'disconnect' || action === 'connect' || action === 'yield') {
      takeoverManager.closeMany(options.accountIds);
    }
    batchBusy.value = true;
    const actionNames = {
      startAutopilot: '启动托管',
      pauseAutopilot: '暂停托管',
      connect: '发起连接',
      resume: '恢复接管',
      yield: '主动让位',
      disconnect: '断开连接',
    };
    try {
      const res = await batchAccountAction({ action, ...options });
      advanceAccountsSeq(res?.seq);
      if (Array.isArray(res?.accounts)) {
        applyAccountsSnapshot(res.accounts, res.seq);
      }
      const count = res?.affectedIds?.length ?? 0;
      const label = actionNames[action] || action;
      if (count > 0) {
        message.success(`已对 ${count} 个账号执行「${label}」`);
      } else {
        message.info(`当前没有需要执行「${label}」的账号`);
      }
      return res;
    } catch (err) {
      message.error(`批量操作失败：${err.message}`);
      return null;
    } finally {
      batchBusy.value = false;
    }
  }

  /**
   * 快捷导出单个账号的纯策略配置 JSON（不含历史统计与日志），与原版油猴配置 100% 互通。
   * @param {string} accountId 账号 ID
   * @returns {Promise<void>}
   */
  async function handleExportSingleAccount(accountId) {
    const target = accounts.value.find((a) => a.id === accountId);
    if (!target) return;
    setAccountBusy(accountId, true);
    try {
      const res = await exportAccountData(accountId, 'config');
      const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const safeName = String(target.label || target.username || accountId).replace(/[\\/:*?"<>|]+/g, '_');
      triggerJsonDownload(`tl-autopilot-config-${safeName}-${dateTag}.json`, res?.data || {});
      message.success(`已导出「${target.label}」的策略配置`);
    } catch (err) {
      message.error(`导出配置失败：${err.message}`);
    } finally {
      setAccountBusy(accountId, false);
    }
  }

  /**
   * 从本地 JSON 文本快捷导入策略至单个账号（仅导入策略配置，不覆盖历史统计与日志）。
   * @param {string} accountId 目标账号 ID
   * @param {string} rawText JSON 文件文本内容
   * @returns {Promise<boolean>}
   */
  async function handleImportSingleAccountFile(accountId, rawText) {
    const target = accounts.value.find((a) => a.id === accountId);
    if (!target) return false;
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      message.error(`配置文件 JSON 解析失败：${err.message}`);
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      message.error('无效的配置文件格式');
      return false;
    }
    if (parsed.format === 'tl-cli-matrix') {
      message.warning('检测到全矩阵备份文件，请使用右上角「矩阵备份」入口进行批量恢复');
      return false;
    }

    setAccountBusy(accountId, true);
    try {
      const rawConfig =
        parsed.format === 'tl-autopilot-full'
          ? parsed.config || parsed.data?.config || {}
          : parsed;
      const cleanConfig = globalThis.TLPolicy?.config ? globalThis.TLPolicy.config(rawConfig) : rawConfig;
      const res = await importAccountData(accountId, {
        config: cleanConfig,
        preserveData: true,
      });
      advanceAccountsSeq(res?.seq);
      if (selectedAccountId.value === accountId) {
        wsClient.subscribeAccount(accountId);
      }
      await refreshAccounts({ silent: true });
      message.success(`已成功将策略配置导入至「${target.label}」`);
      return true;
    } catch (err) {
      message.error(`导入策略配置失败：${err.message}`);
      return false;
    } finally {
      setAccountBusy(accountId, false);
    }
  }

  /**
   * 导出全矩阵备份文件（包含全部账号元数据与各自策略配置，可选是否含密码/SessionToken）。
   * @param {boolean} [includeCredentials=false] 是否包含敏感登录凭证
   * @returns {Promise<boolean>}
   */
  async function handleExportMatrix(includeCredentials = false) {
    try {
      const res = await exportMatrixBundle(includeCredentials);
      const bundle = res?.data;
      if (!bundle) throw new Error('服务端未返回有效的备份数据');
      const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const suffix = includeCredentials ? 'with-auth' : 'safe';
      triggerJsonDownload(`tl-matrix-backup-${suffix}-${dateTag}.json`, bundle);
      message.success(`已导出全矩阵备份（共 ${bundle.accounts?.length || 0} 个账号）`);
      return true;
    } catch (err) {
      message.error(`导出矩阵备份失败：${err.message}`);
      return false;
    }
  }

  /**
   * 导入全矩阵备份包并刷新全部状态。
   * @param {object} bundle tl-cli-matrix 备份对象
   * @param {'merge'|'create_only'} [mode='merge'] 导入合并策略
   * @returns {Promise<object>}
   */
  async function handleImportMatrix(bundle, mode = 'merge') {
    const res = await importMatrixBundle(bundle, mode);
    advanceAccountsSeq(res?.seq);
    if (Array.isArray(res?.accounts)) {
      applyAccountsSnapshot(res.accounts, res.seq);
    }
    if (selectedAccountId.value) {
      wsClient.subscribeAccount(selectedAccountId.value);
    }
    const parts = [];
    if (res.createdCount > 0) parts.push(`新建 ${res.createdCount} 个账号`);
    if (res.updatedCount > 0) parts.push(`更新 ${res.updatedCount} 个账号`);
    if (res.skippedCount > 0) parts.push(`跳过 ${res.skippedCount} 个已有账号`);
    const summaryText = parts.length > 0 ? parts.join('，') : '无变更项';
    if (res.skippedWithoutCredentials?.length > 0) {
      message.warning(
        `矩阵导入完成（${summaryText}）；另有 ${res.skippedWithoutCredentials.length} 个新账号因脱敏备份不含密码未自动创建`,
      );
    } else {
      message.success(`矩阵导入完成：${summaryText}`);
    }
    return res;
  }

  /**
   * 将后端返回的目录与全服图鉴快照应用到本地响应式状态。
   * @param {object} res 目录快照响应
   * @param {number | null} [fallbackSyncedAt=null] 缺省同步时间戳
   */
  function applyItemCatalogSnapshot(res, fallbackSyncedAt = null) {
    if (Array.isArray(res?.items)) {
      catalogItems.value = res.items;
      setSharedItemCatalog(res.items);
      if (controllerProxy.panel?.section === 'trade') {
        controllerProxy.paint();
      }
    }
    if (Array.isArray(res?.equipments)) {
      catalogEquipments.value = res.equipments;
    }
    if (Array.isArray(res?.equipSets)) {
      catalogEquipSets.value = res.equipSets;
    }
    if (res?.lastSyncedAt != null || fallbackSyncedAt != null) {
      catalogSyncedAt.value = res?.lastSyncedAt ?? fallbackSyncedAt;
    }
  }

  /**
   * 拉取本地已聚合的游戏物品清单与全服道具图鉴并同步至内嵌商会面板。
   * @param {{ silent?: boolean }} [opts] 是否静默容错
   */
  async function refreshItemCatalog(opts = {}) {
    try {
      const res = await fetchItemCatalog();
      applyItemCatalogSnapshot(res, null);
      return res;
    } catch (err) {
      if (!opts.silent) {
        message.error(`读取全服道具图鉴失败：${err.message}`);
      }
      return null;
    }
  }

  /**
   * 主动从游戏前端资源与在线角色协议同步最新游戏物品清单与全服装备/套装图鉴。
   * @param {string} [preferredAccountId=''] 优先使用的在线账号 ID
   */
  async function handleSyncItemCatalog(preferredAccountId = '') {
    syncingCatalog.value = true;
    try {
      const res = await syncItemCatalog({
        accountId: preferredAccountId || selectedAccountId.value || '',
      });
      applyItemCatalogSnapshot(res, Date.now());
      const added = Number(res?.summary?.addedCount) || 0;
      const equipAdded = Number(res?.summary?.equipmentAddedCount) || 0;
      const totalItems = Number(res?.totalCount ?? catalogItems.value.length);
      const totalEquips = Number(res?.equipmentCount ?? catalogEquipments.value.length);
      const totalSets = Number(res?.equipSetCount ?? catalogEquipSets.value.length);
      const frontendFetched = res?.summary?.frontendFetched !== false;
      const frontendError = String(res?.summary?.frontendError || '').trim();
      const onlineQueried = Boolean(res?.summary?.onlineQueried);
      const countsDesc = `道具 ${totalItems} 项、装备 ${totalEquips} 件` + (totalSets > 0 ? `、套装 ${totalSets} 套` : '');
      const deltaParts = [];
      if (added > 0) deltaParts.push(`道具 +${added}`);
      if (equipAdded > 0) deltaParts.push(`装备 +${equipAdded}`);
      const deltaPrefix = deltaParts.length > 0 ? `新增 ${deltaParts.join('，')}，` : '';

      if (!frontendFetched) {
        if (onlineQueried) {
          message.warning(
            `已扫描在线角色「${res.summary.onlineAccountLabel || '在线号'}」，但前端静态库拉取失败（${frontendError || '未知错误'}）；${deltaPrefix}当前收录 ${countsDesc}`,
          );
        } else {
          message.warning(
            `拉取游戏前端静态库失败：${frontendError || '未知错误'}（当前收录 ${countsDesc}）`,
          );
        }
      } else {
        const onlineNote = onlineQueried
          ? `（已扫描在线角色「${res.summary.onlineAccountLabel || '在线号'}」装备模板与商会商品）`
          : '（已提取前端静态库，连接任一账号上线可拉取全服装备与套装模板）';
        message.success(
          deltaParts.length > 0
            ? `全服图鉴同步完成：${deltaPrefix}共收录 ${countsDesc}${onlineNote}`
            : `全服图鉴已是最新，共收录 ${countsDesc}${onlineNote}`,
        );
      }
      return res;
    } catch (err) {
      message.error(`拉取全服道具图鉴失败：${err.message}`);
      throw err;
    } finally {
      syncingCatalog.value = false;
    }
  }

  /**
   * 为指定账号执行背包 3 级及以上宝石一键最优合成，并同步最新账号摘要。
   * @param {string} accountId 账号实例 ID
   * @param {object} config 合成配置
   * @returns {Promise<object>} 执行汇总结果
   */
  async function handleExecuteGemSynth(accountId, config) {
    const res = await executeGemSynth(accountId, config);
    if (Array.isArray(res?.accounts)) {
      applyAccountsSnapshot(res.accounts, res.seq);
    } else {
      await refreshAccounts({ silent: true });
    }
    return res;
  }

  let clockTimer = null;

  onMounted(() => {
    refreshAccounts({ silent: true });
    void refreshItemCatalog({ silent: true });
    wsClient.connect();
    clockTimer = setInterval(() => {
      nowTick.value = Date.now();
    }, 1000);
  });

  onBeforeUnmount(() => {
    if (clockTimer) clearInterval(clockTimer);
    scriptUpdatedListeners.clear();
    takeoverManager.destroy();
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
    batchBusy,
    matrixMetrics,
    catalogItems,
    catalogEquipments,
    catalogEquipSets,
    catalogSyncedAt,
    syncingCatalog,
    lastRecycleRecord,
    itemTransferProgress,
    wsClient,
    controllerProxy,
    onScriptUpdated,
    selectAccount,
    refreshAccounts,
    refreshItemCatalog,
    handleSyncItemCatalog,
    handleCreateAccount,
    handleUpdateAccount,
    handleDeleteAccount,
    handleAccountAction,
    handleTakeoverAccount,
    handleTransferYuanbao,
    handleTransferItems,
    handleExecuteGemSynth,
    handleBatchAction,
    handleCloneConfig,
    handleExportSingleAccount,
    handleImportSingleAccountFile,
    handleExportMatrix,
    handleImportMatrix,
  };
}
