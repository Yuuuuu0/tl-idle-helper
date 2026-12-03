/**
 * 远程控制器代理（RemoteControllerProxy）
 * 实现原版 TLPanel.Panel 所需的完整 Controller 接口，将 Shadow DOM 内的交互
 * 双向桥接到后端 /api/ws 实时流与 REST API。
 */
import {
  exportAccountData,
  importAccountData,
  saveAccountConfig,
  sendAccountAction,
} from '../services/api.js';
import { formatSectName } from '../utils/format.js';

/**
 * 在 vendor 尚未注入前的最小安全默认配置兜底（加载后会以 TLPolicy.DEFAULTS 为准）。
 */
const FALLBACK_PREFS = Object.freeze({
  version: 2,
  roleConfig: 'shared',
  fill: { enabled: true, refill: true },
  resumeAfterReload: false,
  keepAwake: true,
  disguise: { enabled: false, hotkey: 'Alt+Z', style: 'baidu', mute: true },
  tickMs: 1000,
  requestTimeoutMs: 10000,
  logs: { level: 'all', keepDays: 7, showCount: 100 },
  storage: { indexedDB: true },
  budget: {
    moneyReserve: 10000,
    expReserve: 0,
    moneyPerDay: 100000,
    skillExpPerDay: 1000000,
    smeltExpPerDay: 1000000,
  },
  battle: {
    enabled: true,
    mapId: 0,
    levelOffset: 5,
    smart: false,
    smartGoal: 'exp',
    smartMaps: 4,
    smartMinutes: 10,
    smartHours: 6,
    recoverDeath: true,
    deathDowngrade: true,
    maxDeathsPerHour: 3,
    queueSkills: true,
    party: true,
  },
  activities: {
    enabled: true,
    zl: true,
    zlRuns: 1,
    camp: true,
    campRuns: 5,
    bear: true,
    bearRuns: 1,
    tianlingClaim: true,
    lotteryDraw: true,
    lotteryBatch: 12,
    tianlingUse: false,
    materialFair: true,
  },
  welfare: {
    enabled: false,
    currency: 'GOLD',
    multiplier: 1,
    betsPerDraw: 1,
    dailyCost: 1000000,
    pick: 'random',
    numbers: '',
  },
  pets: {
    enabled: true,
    summon: true,
    claim: true,
    hatch: false,
    hatchMutant: false,
    hatchLock: true,
    appraise: false,
    release: false,
    releaseQuality: 'off',
    releaseKeepMutant: true,
    releaseKeepLocked: true,
    breedRelease: true,
    breedClaim: true,
    breedUnlock: true,
    breed: false,
    breedMinAverage: 118,
    breedPublish: true,
    keepMinAverage: 118,
    feed: false,
    feedKeepExp: 0,
    refreshMinutes: 10,
  },
  arena: {
    enabled: true,
    like: true,
    claim: true,
    challenge: true,
    maxPerDay: 10,
    maxPowerRatio: 1.1,
    refreshMinutes: 30,
    rushMinutes: 10,
  },
  rings: {
    enabled: false,
    roundsPerDay: 2,
    maxRetries: 2,
    prepare: true,
    claimInbox: true,
    exchange: 'off',
    refreshMinutes: 10,
  },
  invasion: {
    enabled: false,
    claim: true,
    intervalMinutes: 10,
    waitSeconds: 60,
    maxRunsPerDay: 0,
  },
  hidden: {
    enabled: true,
    claim: false,
    claimElement: 'auto',
    wash: true,
    washQuality: true,
    inbox: true,
    feed: false,
    maxLevel: 100,
    keepExp: 0,
    refreshMinutes: 30,
  },
  potions: {
    enabled: true,
    hpThreshold: 50,
    mpThreshold: 50,
    autoChoose: true,
    autoThreshold: false,
    order: 'fit',
    hpPriority: [],
    mpPriority: [],
  },
  growth: {
    level: true,
    maxLevel: 99,
    skills: true,
    maxSkillLevel: 99,
    skillPriority: [],
    skillBeforeLevel: false,
  },
  gear: {
    profile: 'auto',
    assault: { enabled: true, autoDefense: true, defenseWeight: 1 },
    scoring: 'combat',
    targets: 'pool',
    autoDefense: true,
    defenseWeight: 0.5,
    enabled: true,
    minGainPercent: 1,
    allowBinding: true,
    fromWarehouse: true,
    weights: {},
    fieldCheck: true,
    fieldMinutes: 20,
    fieldDropPercent: 5,
  },
  market: {
    sort: 'off',
    showScore: true,
    bagScore: true,
    tipScore: true,
    tipBound: true,
    bagFilter: true,
    setTag: true,
    tipSet: true,
    scoreType: 'combat',
    bagScoreType: 'combat',
    hideUnbuyable: false,
  },
  convenience: {
    sortDeposit: true,
    ctrlDeposit: true,
    depositKeys: 'ctrl',
    sellWarehouse: false,
    sellKeys: 'alt',
    petLevelButton: true,
    marketMax: true,
    marketStay: true,
  },
  sell: {
    enabled: true,
    maxQuality: 1,
    keepSets: true,
    keepFuture: true,
    keepBestBackup: true,
    keepCrafted: true,
    keepAppraised: true,
    batchMin: 5,
    keepTemplateIds: [],
    materialIds: [],
    maxPerDay: 100,
  },
  warehouse: { enabled: false, items: false, minQuality: 3, sets: true, perfect: false },
  shop: { enabled: true, minimumStock: 8, targetStock: 30, maxBatch: 20 },
  trade: { enabled: false, fromWarehouse: false, scanSeconds: 60, yuanbaoReserve: 0, sell: [], buy: [] },
  gems: {
    enabled: true,
    drill: true,
    maxHoles: 1,
    inlay: true,
    synth: true,
    synthCharm: true,
    maxLevel: 3,
    minSynthSuccess: 80,
    polish: true,
    replace: false,
    maxPerDay: 20,
  },
  smithy: {
    enabled: true,
    appraisal: true,
    enhance: true,
    targetEnhance: 3,
    minEnhanceSuccess: 90,
    smelt: true,
    allowSmeltEquipped: false,
    investChunk: 5000000,
    repair: true,
    forge: true,
    artifactIds: [],
    maxPerDay: 12,
  },
  craft: {
    enabled: true,
    tailor: true,
    exchange: true,
    targetIds: [],
    minGainPercent: 3,
    maxPerDay: 3,
  },
  reconnect: {
    enabled: true,
    autoReload: false,
    reloadAfterSeconds: 120,
    maxReloadsPerHour: 2,
  },
  updates: { checkDaily: true, remind: true, autoApply: true },
});

/**
 * 深拷贝纯配置对象。
 * @param {object} obj 待拷贝对象
 * @returns {object} 拷贝结果
 */
function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * 使用全局 TLPolicy.config（若已加载）规整化策略配置对象。
 * @param {object|null|undefined} raw 原始配置
 * @param {object|null} [policy] 可选 TLPolicy 引用（方便单测注入）
 * @returns {object} 规范化后的完整配置
 */
function normalizePrefs(raw, policy = globalThis.TLPolicy) {
  if (policy?.config) {
    return policy.config(raw || policy.DEFAULTS || FALLBACK_PREFS);
  }
  const base = cloneJson(FALLBACK_PREFS);
  if (!raw || typeof raw !== 'object') return base;
  return { ...base, ...cloneJson(raw) };
}

/**
 * 为原版 TLPanel.Panel 提供完整兼容的远端 Controller 代理类。
 */
export class RemoteControllerProxy {
  /**
   * 构造远程控制器代理实例。
   * @param {object} [options] 依赖注入选项
   * @param {object} [options.wsClient] MatrixWsClient 实例
   * @param {object} [options.api] REST API 方法覆盖（供单元测试使用）
   * @param {object} [options.policy] TLPolicy 覆盖（供单元测试使用）
   * @param {(type: 'success'|'warning'|'error'|'info', text: string) => void} [options.notify] 轻提示回调
   * @param {(account: object) => void} [options.onAccountUpdated] 动作返回最新账号摘要时的回调
   */
  constructor(options = {}) {
    this._wsClient = options.wsClient || null;
    this._api = options.api || {
      sendAccountAction,
      saveAccountConfig,
      exportAccountData,
      importAccountData,
    };
    this._policyOverride = options.policy || null;
    this._notify = options.notify || (() => {});
    this._onAccountUpdated = options.onAccountUpdated || (() => {});

    this.accountId = null;
    this.accountSummary = null;
    this.panel = null;

    this.prefs = normalizePrefs(null, this._getPolicy());
    this.enabled = false;
    this.roleId = null;
    this.roleHint = null;
    this.smartDecision = null;
    this.ledger = null;
    this.logs = [];
    this.lastPause = null;

    this._staticState = null;
    this._dynamicState = null;
    this._mergedState = null;
    this._stateDirty = true;
    /** 同区服共享静态模板缓存（跨账号切换直接复用，避免重传 1.5MB+ 模板表） */
    this._sharedStaticByKey = new Map();
    this._sharedStaticByServer = new Map();

    this._status = null;
    this._logUsage = { count: 0, bytes: 0 };
    this._logStorageStatus = '可用';
    this._storageSnapshot = {};
    this._tradeData = { progress: {}, daily: {} };
    this._previewPlans = [];
    this._dismissedUpdateVersion = null;
    this._closedDialogVersion = null;
    this._pendingConfigSave = Promise.resolve();
    this._savingConfigCount = 0;
    this._pendingActionCount = 0;
    this._lastStatusSeq = 0;
    this._accountEpoch = 0;
    this._paintRaf = null;

    const self = this;

    /**
     * 提供给 TLPanel 与 TLPolicy 的 bridge 视图：合并 staticState 与 dynamicState，
     * 并在角色未上线时返回 null。
     */
    this.bridge = {
      get connected() {
        return Boolean(self._status?.connected ?? self.accountSummary?.connectionState === 'online');
      },
      get sessionReady() {
        return Boolean(self._status?.ready ?? self.accountSummary?.connectionState === 'online');
      },
      state() {
        return self._getMergedState();
      },
      character() {
        const merged = self._getMergedState();
        return {
          role: merged?.role || null,
          characterSkills: merged?.characterSkills || [],
        };
      },
    };

    /** 统计数据清理钩子（对应 TLPanel stats.clear） */
    this.stats = {
      clear: () => {
        if (this._status?.stats) {
          this._status = { ...this._status, stats: null };
        }
        return this._dispatchAction('clearStats', {}, '已清空收益统计');
      },
    };

    /** 地图效率数据清理钩子（对应 TLPanel mapRates.clear） */
    this.mapRates = {
      clear: () => this._dispatchAction('clearMapRates', {}),
    };

    /** 商会列表刷新钩子（无头控制台模式下保持静默兼容） */
    this.market = {
      refreshListings: () => {},
    };

    /** 版本更新检查器兼容代理（对应 TLPanel updates.*） */
    this.updates = {
      status: () => this._buildUpdatesStatus(),
      check: async () => {
        this.paint(true);
        return this._buildUpdatesStatus();
      },
      dismiss: () => {
        const latest = this._status?.updates?.latestVersion || null;
        this._dismissedUpdateVersion = latest;
        this.paint(true);
      },
      closeDialog: (version) => {
        this._closedDialogVersion = version ?? this._status?.updates?.latestVersion ?? null;
        this.paint(true);
      },
    };
  }

  /**
   * 获取当前可用的 TLPolicy 引用。
   * @returns {object|null}
   */
  _getPolicy() {
    return this._policyOverride || globalThis.TLPolicy || null;
  }

  /**
   * 合并 staticState 与 dynamicState 并缓存结果（无角色在线时返回 null）。
   * @returns {object|null}
   */
  _getMergedState() {
    if (!this._stateDirty) {
      return this._mergedState;
    }
    this._stateDirty = false;
    if (!this._dynamicState || !this._dynamicState.role || !this._dynamicState.role.id) {
      this._mergedState = null;
      return null;
    }
    this._mergedState = {
      ...(this._staticState || {}),
      ...this._dynamicState,
    };
    return this._mergedState;
  }

  /**
   * 构造版本更新状态对象，保证 TLPanel 永不空指针且不误弹原生阻塞对话框。
   * @returns {object}
   */
  _buildUpdatesStatus() {
    const raw = this._status?.updates || {};
    const currentVersion = raw.currentVersion || this._status?.version || '1.6.11';
    const latestVersion = raw.latestVersion || null;
    const dismissed =
      Boolean(raw.dismissed) ||
      (latestVersion != null && this._dismissedUpdateVersion === latestVersion);
    const dialogClosed =
      latestVersion != null && this._closedDialogVersion === latestVersion;
    const updatesMeta = globalThis.TLUpdates || {};
    return {
      busy: Boolean(raw.busy),
      currentVersion,
      latestVersion,
      checkedAt: raw.checkedAt ?? null,
      nextCheckAt: raw.nextCheckAt ?? null,
      daily: Boolean(raw.daily),
      newer: Boolean(raw.newer),
      important: Boolean(raw.important),
      dialog: Boolean(raw.dialog) && !dismissed && !dialogClosed,
      notes: raw.notes ?? null,
      error: raw.error || '',
      dismissed,
      page: raw.page || updatesMeta.PAGE || 'https://github.com/jayczee/tl-autopilot',
      greasyForkPage: raw.greasyForkPage || '',
      installUrl: raw.installUrl || updatesMeta.INSTALL || '',
      apply: raw.apply || { tries: 0, lastAt: null, exhausted: false },
    };
  }

  /**
   * 切换当前绑定的账号实例，清空旧账号缓存并通知面板重置待保存状态。
   * @param {string|null} accountId 新选中的账号 ID
   * @param {object|null} [summary] 当前账号摘要
   */
  setAccount(accountId, summary = null) {
    if (this.accountId === accountId) {
      if (summary) this.syncSummary(summary);
      return;
    }
    this.accountId = accountId ?? null;
    this.accountSummary = summary ? { ...summary } : null;
    this._accountEpoch += 1;
    this._savingConfigCount = 0;
    this._pendingActionCount = 0;
    this._lastStatusSeq = 0;

    this.prefs = normalizePrefs(null, this._getPolicy());
    this.enabled = Boolean(summary?.autopilotEnabled);
    this.roleId = summary?.role?.id ?? null;
    this.roleHint = this.roleId;
    this.smartDecision = null;
    this.ledger = null;
    this.logs = [];
    this.lastPause = null;

    this._staticState = null;
    this._dynamicState = null;
    this._mergedState = null;
    this._stateDirty = true;
    this._status = null;
    this._logUsage = { count: 0, bytes: 0 };
    this._logStorageStatus = '可用';
    this._storageSnapshot = {};
    this._tradeData = { progress: {}, daily: {} };
    this._previewPlans = [];

    if (this.panel) {
      const P = this._getPolicy();
      this.panel.dirty = false;
      this.panel.pending = P?.clone ? P.clone(this.prefs) : cloneJson(this.prefs);
      this.panel.previewPlans = [];
      this.panel.gearAdviceResult = null;
      this.panel.scoreProfile = null;
      this.panel.roleKey = '';
      this.panel.summaryHTML = null;
      this.panel.logKey = null;
      this.panel.databaseUsage = null;
      this.panel.bodyDirty = true;
      this.paint(true);
    }
  }

  /**
   * 合并并缓存同区服共享静态模板与单账号静态表。
   * @param {object} packet 包含 staticState / sharedStaticKey / sharedStaticCached / serverUrl 的 WS 消息
   * @returns {object|null} 还原后的完整静态状态对象
   */
  _resolveStaticState(packet) {
    const incoming = packet.staticState;
    const serverKey = packet.serverUrl || this.accountSummary?.serverUrl || '';
    const sharedKey = packet.sharedStaticKey || '';
    const SHARED_KEYS = ['allEquipTemplates', 'levelTmpls', 'equipSets', 'shopItems', 'artifactSkills'];

    if (!incoming) {
      return null;
    }

    if (packet.sharedStaticCached) {
      const cached =
        (sharedKey && this._sharedStaticByKey.get(sharedKey)) ||
        (serverKey && this._sharedStaticByServer.get(serverKey)) ||
        null;
      return cached ? { ...cached, ...incoming } : { ...incoming };
    }

    const sharedPart = {};
    let hasShared = false;
    for (const k of SHARED_KEYS) {
      if (Object.prototype.hasOwnProperty.call(incoming, k) && incoming[k] !== undefined) {
        sharedPart[k] = incoming[k];
        hasShared = true;
      }
    }
    if (hasShared) {
      if (sharedKey) this._sharedStaticByKey.set(sharedKey, sharedPart);
      if (serverKey) this._sharedStaticByServer.set(serverKey, sharedPart);
    }
    return incoming;
  }

  /**
   * 同步最新的账号列表摘要（实时同步托管启停状态与断线态文案至内嵌 TLPanel）。
   * @param {object} summary AccountSummary
   * @param {number} [seq] 可选服务端状态序列号
   */
  syncSummary(summary, seq) {
    if (!summary || summary.id !== this.accountId) return;
    if (typeof seq === 'number') {
      if (seq < this._lastStatusSeq) return;
      this._lastStatusSeq = seq;
    }
    this.accountSummary = { ...summary };
    if (this._pendingActionCount === 0) {
      const nextEnabled = Boolean(summary.autopilotEnabled);
      const changed =
        !this._status ||
        this.enabled !== nextEnabled ||
        this._status.enabled !== nextEnabled ||
        (summary.reason && this._status.reason !== summary.reason);
      this.enabled = nextEnabled;
      if (this._status) {
        this._status = {
          ...this._status,
          enabled: nextEnabled,
          ...(summary.reason ? { reason: summary.reason } : {}),
        };
      }
      if (changed) {
        this.paint();
      }
    }
  }

  /**
   * 处理服务端推送的 ACCOUNT_PANEL_INIT 全量初始化包。
   * @param {object} packet WS 消息对象
   */
  applyInit(packet) {
    if (!packet || packet.accountId !== this.accountId) return;
    if (typeof packet.seq === 'number') {
      this._lastStatusSeq = Math.max(this._lastStatusSeq, packet.seq);
    }
    if (packet.prefs) {
      this.prefs = normalizePrefs(packet.prefs, this._getPolicy());
    }
    if (packet.status !== undefined) this._status = packet.status;
    if (packet.staticState !== undefined) {
      this._staticState = this._resolveStaticState(packet);
    }
    if (packet.dynamicState !== undefined) this._dynamicState = packet.dynamicState;
    this._stateDirty = true;

    if (Array.isArray(packet.logs)) this.logs = packet.logs;
    if (packet.logUsage) this._logUsage = packet.logUsage;
    if (packet.logStorageStatus != null) this._logStorageStatus = packet.logStorageStatus;
    if (packet.storageSnapshot) this._storageSnapshot = packet.storageSnapshot;
    if (packet.tradeData !== undefined) this._tradeData = packet.tradeData || { progress: {}, daily: {} };
    if (packet.lastPause !== undefined) this.lastPause = packet.lastPause;
    if (packet.roleId !== undefined) this.roleId = packet.roleId;
    if (packet.roleHint !== undefined) this.roleHint = packet.roleHint;
    if (packet.smartDecision !== undefined) this.smartDecision = packet.smartDecision;
    if (packet.ledger !== undefined) this.ledger = packet.ledger;

    if (this._pendingActionCount === 0) {
      this.enabled = Boolean(this._status?.enabled ?? this.accountSummary?.autopilotEnabled);
    }

    if (this.panel) {
      const P = this._getPolicy();
      this.panel.dirty = false;
      this.panel.pending = P?.clone ? P.clone(this.prefs) : cloneJson(this.prefs);
      this.panel.previewPlans = [];
      this.panel.gearAdviceResult = null;
      this.panel.logKey = null;
      this.panel.databaseUsage = this.logUsage();
      this.panel.bodyDirty = true;
      this.paint(true);
      this.panel.paintDatabase?.();
    }
  }

  /**
   * 处理服务端推送的 ACCOUNT_PANEL_STATIC 静态模板刷新包。
   * @param {object} packet WS 消息对象
   */
  applyStatic(packet) {
    if (!packet || packet.accountId !== this.accountId) return;
    let changed = false;
    if (packet.staticState !== undefined) {
      this._staticState = this._resolveStaticState(packet);
      this._stateDirty = true;
      changed = true;
    }
    if (packet.storageSnapshot) {
      this._storageSnapshot = packet.storageSnapshot;
      changed = true;
    }
    if (changed) {
      if (this.panel) {
        this.panel.bodyDirty = true;
      }
      this.paint(true);
    }
  }

  /**
   * 处理服务端推送的 ACCOUNT_PANEL_TICK 增量状态包（屏蔽过期 seq 与飞行动作期间的回弹）。
   * @param {object} packet WS 消息对象
   */
  applyTick(packet) {
    if (!packet || packet.accountId !== this.accountId) return;
    if (typeof packet.seq === 'number') {
      if (packet.seq < this._lastStatusSeq) return;
      this._lastStatusSeq = packet.seq;
    }
    if (packet.prefs && this._savingConfigCount === 0) {
      this.prefs = normalizePrefs(packet.prefs, this._getPolicy());
    }
    if (packet.status !== undefined) {
      this._status =
        this._pendingActionCount > 0
          ? { ...packet.status, enabled: this.enabled }
          : packet.status;
    }
    if (packet.staticState !== undefined) {
      this._staticState = this._resolveStaticState(packet);
      this._stateDirty = true;
    }
    if (packet.dynamicState !== undefined) {
      this._dynamicState = packet.dynamicState;
      this._stateDirty = true;
    } else if (packet.dynamicStatePatch && typeof packet.dynamicStatePatch === 'object') {
      this._dynamicState = {
        ...(this._dynamicState || {}),
        ...packet.dynamicStatePatch,
      };
      this._stateDirty = true;
    }
    if (Array.isArray(packet.logs)) this.logs = packet.logs;
    if (packet.logUsage) this._logUsage = packet.logUsage;
    if (packet.logStorageStatus != null) this._logStorageStatus = packet.logStorageStatus;
    if (packet.storageSnapshot) this._storageSnapshot = packet.storageSnapshot;
    if (packet.tradeData !== undefined) this._tradeData = packet.tradeData || { progress: {}, daily: {} };
    if (packet.lastPause !== undefined) this.lastPause = packet.lastPause;
    if (packet.roleId !== undefined) this.roleId = packet.roleId;
    if (packet.roleHint !== undefined) this.roleHint = packet.roleHint;
    if (packet.smartDecision !== undefined) this.smartDecision = packet.smartDecision;
    if (packet.ledger !== undefined) this.ledger = packet.ledger;

    if (this._pendingActionCount === 0 && this._status && typeof this._status.enabled === 'boolean') {
      this.enabled = this._status.enabled;
    }
    this.paint();
  }

  /**
   * 处理服务端响应 REQUEST_PREVIEW 返回的 ACCOUNT_PREVIEW_RESULT 计划列表。
   * @param {object} packet WS 消息对象
   */
  applyPreviewResult(packet) {
    if (!packet || packet.accountId !== this.accountId) return;
    this._previewPlans = Array.isArray(packet.plans) ? packet.plans : [];
    if (this.panel) {
      this.panel.previewPlans = this._previewPlans;
      this.panel.bodyDirty = true;
      this.paint(true);
    }
  }

  /**
   * 返回 TLPanel 渲染所需的完整运行状态对象（包含断线态安全默认值）。
   * @returns {object}
   */
  status() {
    const raw = this._status || {};
    const summary = this.accountSummary;
    const merged = this._getMergedState();
    const role =
      raw.role ??
      (merged?.role?.id
        ? {
            id: merged.role.id,
            nickname: merged.role.nickname,
            level: merged.role.level,
            money: merged.role.money,
            currentExp: merged.role.currentExp,
            mapId: merged.role.mapId,
          }
        : summary?.role
          ? {
              id: summary.role.id,
              nickname: summary.role.nickname,
              level: summary.role.level,
              money: summary.role.money,
              currentExp: 0,
              mapId: summary.role.mapId,
            }
          : null);

    const connected = Boolean(raw.connected ?? summary?.connectionState === 'online');
    const ready = Boolean(raw.ready ?? (summary?.connectionState === 'online' && role?.id));

    const fallbackReason = (() => {
      if (summary?.connectionState === 'yielded') {
        return summary.connectionError || '已让位给浏览器登录，等待手动恢复接管';
      }
      if (summary?.connectionState === 'auth_failed') {
        return summary.connectionError || '登录认证已失效，请更新凭证或 SessionToken';
      }
      if (summary?.connectionState === 'connecting') return '正在连接游戏服务器并进入角色';
      if (summary?.connectionState === 'reconnecting') return '连接中断，正在自动退避重连';
      if (summary?.connectionState === 'disconnected') return '账号尚未连接游戏服务器';
      return summary?.reason || '等待同步账号状态';
    })();

    const defaultScoring = {
      mode: this.prefs.gear?.scoring || 'combat',
      aoeTargets: merged?.aoeTargets ?? 1,
      mapNames: [],
      weight: this.prefs.gear?.defenseWeight ?? 0.5,
      auto: false,
      autoDefense: Boolean(this.prefs.gear?.autoDefense),
      survival: null,
      profiles: { farm: { mode: this.prefs.gear?.scoring || 'combat', character: null } },
    };

    const defaultGearProfile = {
      enabled: Boolean(this.prefs.gear?.enabled),
      profiles: [{ id: 'farm', label: '挂机', available: true, why: '' }],
      mode: this.prefs.gear?.profile || 'auto',
      worn: 'farm',
      pending: 0,
      target: 'farm',
      reason: this.prefs.gear?.profile === 'auto' ? '自动' : '手动',
      running: false,
      done: null,
    };

    return {
      network: raw.network || {
        timeoutMs: this.prefs.requestTimeoutMs || 10000,
        lateAnswers: 0,
        pendingQueries: 0,
      },
      perf: raw.perf || { lastMs: 0, avgMs: 0, maxMs: 0 },
      gear: raw.gear || { check: null, results: [] },
      gearProfile: raw.gearProfile || defaultGearProfile,
      stats: raw.stats ?? null,
      smartMap: raw.smartMap ?? (this.prefs.battle?.smart && !this.prefs.battle?.mapId ? this.smartDecision : null),
      potions: raw.potions || { hp: null, mp: null },
      threshold: raw.threshold ?? this.prefs.potions?.hpThreshold ?? 50,
      enabled: this.enabled,
      connected,
      ready,
      connection: raw.connection || {
        socket: connected ? 'open' : 'closed',
        adopted: true,
        sessionReady: ready,
        reconnectModal: false,
        storeRole: Boolean(role?.id),
      },
      reason: raw.reason || fallbackReason,
      busy: Boolean(raw.busy),
      action: raw.action || '',
      role,
      map: raw.map || summary?.role?.mapName || '',
      stage: raw.stage || summary?.battleStage || 'idle',
      activity: raw.activity || '',
      budget: raw.budget || cloneJson(this.prefs.budget || FALLBACK_PREFS.budget),
      experienceBudgets: raw.experienceBudgets ?? null,
      levelUp: raw.levelUp ?? null,
      skillUp: raw.skillUp ?? null,
      arena: raw.arena ?? null,
      rings: raw.rings ?? null,
      invasion: raw.invasion ?? null,
      hidden: raw.hidden ?? null,
      ledger: raw.ledger ?? this.ledger ?? null,
      lastFailure: raw.lastFailure ?? null,
      updates: this._buildUpdatesStatus(),
      logs: this.logs,
      scoring: raw.scoring || defaultScoring,
      pets: raw.pets || { count: null, capacity: null, active: null, eggs: null, list: null },
      version: raw.version || '1.6.11',
      sectName: summary?.role?.sect ? formatSectName(summary.role.sect) : '',
    };
  }

  /**
   * 返回 HUD 胶囊条所需的轻量状态快照。
   * @returns {object}
   */
  hudStatus() {
    const s = this.status();
    const pausedBySelf = !s.enabled && this.lastPause?.byUser === false && Boolean(this.lastPause.reason);
    const recent = s.stats?.summary?.recent;
    const expPerHour =
      recent?.wall >= 60000
        ? (recent.exp * 3600000) / recent.wall
        : this.accountSummary?.incomePerHour?.exp ?? null;
    return {
      enabled: s.enabled,
      connected: s.connected,
      ready: s.ready,
      reason: s.reason,
      pausedBySelf,
      role: s.role ? { nickname: s.role.nickname, level: s.role.level } : null,
      expPerHour,
      update: s.updates
        ? {
            newer: s.updates.newer,
            latestVersion: s.updates.latestVersion,
            dismissed: s.updates.dismissed,
          }
        : null,
    };
  }

  /**
   * 同步返回动作预览计划，同时通过 WebSocket 请求后端精确校准结果。
   * @returns {Array<object>} 预览计划列表
   */
  preview() {
    if (this.accountId && this._wsClient) {
      this._wsClient.requestPreview(this.accountId);
    }

    const P = this._getPolicy();
    const merged = this.bridge.state();
    if (P?.plans && merged?.role?.id) {
      try {
        const s = this.gearState(merged, Date.now());
        const localPlans = P.plans(s, this.prefs, this.ledger, Date.now())
          .map((a) => ({
            type: a.type,
            label: a.label,
            coinCost: a.moneyCost,
            expCost: a.expCost,
            requiresTown: a.requiresTown,
          }))
          .slice(0, 12);
        this._previewPlans = localPlans;
        return localPlans;
      } catch {
        // 本地试算若缺少后台上下文则平滑回退到缓存，等待后端 WS 推送校准
      }
    }
    return this._previewPlans || [];
  }

  /**
   * 启动当前账号托管（请求飞行期间锁定乐观状态，避免旧 WS Tick 回弹）。
   * @returns {Promise<void>}
   */
  start() {
    this.enabled = true;
    if (this._status) {
      this._status = { ...this._status, enabled: true };
    }
    this.paint(true);
    return this._dispatchAction('startAutopilot', {}, '已开启托管', { trackPending: true });
  }

  /**
   * 暂停当前账号托管（请求飞行期间锁定乐观状态，避免旧 WS Tick 回弹）。
   * @param {string} [reason] 暂停原因
   * @param {boolean} [byUser=true] 是否由用户手动触发
   * @returns {Promise<void>}
   */
  pause(reason, byUser = true) {
    this.enabled = false;
    if (this._status) {
      this._status = { ...this._status, enabled: false };
    }
    this.paint(true);
    return this._dispatchAction('pauseAutopilot', { reason, byUser }, '已暂停托管', {
      trackPending: true,
    });
  }

  /**
   * 向当前账号发送停止战斗指令。
   * @returns {Promise<void>}
   */
  stopBattle() {
    return this._dispatchAction('stopBattle', {}, '已下发停止战斗指令');
  }

  /**
   * 同步规整并更新本地 prefs，同时异步持久化至后端 POST /api/accounts/:id/config。
   * @param {object} nextConfig 新策略配置
   * @param {{ preserveData?: boolean }} [options] 保存选项
   * @returns {object} 规范化后的配置深拷贝（供 TLPanel 同步回写 pending）
   */
  updateConfig(nextConfig, options = {}) {
    const P = this._getPolicy();
    const normalized = normalizePrefs(nextConfig, P);
    this.prefs = normalized;
    const targetId = this.accountId;

    if (targetId) {
      const epoch = this._accountEpoch;
      this._savingConfigCount += 1;
      const savePromise = this._api
        .saveAccountConfig(targetId, normalized, Boolean(options.preserveData))
        .then((res) => {
          if (typeof res?.seq === 'number' && targetId === this.accountId && epoch === this._accountEpoch) {
            this._lastStatusSeq = Math.max(this._lastStatusSeq, res.seq);
          }
          if (
            targetId === this.accountId &&
            epoch === this._accountEpoch &&
            this._savingConfigCount <= 1 &&
            res?.prefs
          ) {
            this.prefs = normalizePrefs(res.prefs, this._getPolicy());
            this.paint();
          }
          this._notify('success', '策略配置已保存');
        })
        .catch((err) => {
          this._notify('error', `保存策略失败：${err.message}`);
        })
        .finally(() => {
          if (epoch === this._accountEpoch) {
            this._savingConfigCount = Math.max(0, this._savingConfigCount - 1);
          }
        });
      this._pendingConfigSave = savePromise;
    }

    return P?.clone ? P.clone(this.prefs) : cloneJson(this.prefs);
  }

  /**
   * 导出当前账号全量配置与数据（供 TLPanel 导出按钮调用）。
   * @param {object} [config] 当前配置
   * @returns {Promise<object>}
   */
  async exportData(config) {
    if (!this.accountId) throw new Error('尚未选中任何账号');
    const res = await this._api.exportAccountData(this.accountId, 'full');
    const data = res?.data || {};
    return {
      exportedAt: Date.now(),
      host: globalThis.location?.host || 'tl-cli',
      config: config || this.prefs,
      ...data,
    };
  }

  /**
   * 导出当前账号日志纯文本。
   * @returns {Promise<string>}
   */
  async exportLogs() {
    if (!this.accountId) throw new Error('尚未选中任何账号');
    const res = await this._api.exportAccountData(this.accountId, 'logs');
    return res?.text ?? '';
  }

  /**
   * 导入全量数据与日志至后端当前账号，并重新订阅刷新状态。
   * @param {object} data 合并后的存储键值快照
   * @param {Array<object>} [logs] 日志数组
   * @returns {Promise<void>}
   */
  async importData(data, logs = []) {
    if (!this.accountId) throw new Error('尚未选中任何账号');
    const hasData = Boolean(data && typeof data === 'object' && Object.keys(data).length > 0);
    const body = hasData
      ? { data, logs, preserveData: true }
      : { config: this.prefs, data, logs, preserveData: true };
    await this._api.importAccountData(this.accountId, body);
    this._notify('success', '全量配置与数据已导入');
    if (this._wsClient) {
      this._wsClient.subscribeAccount(this.accountId);
    }
  }

  /**
   * 重置当前账号的评分数据。
   * @returns {Promise<void>}
   */
  resetScoring() {
    return this._dispatchAction('resetScoring', {}, '已重置评分数据');
  }

  /**
   * 清空当前账号的换装回退名单。
   * @returns {Promise<void>}
   */
  clearGearRejected() {
    return this._dispatchAction('clearGearRejected', {}, '已清空换回名单');
  }

  /**
   * 清空当前账号内存及持久化日志。
   * @returns {Promise<void>}
   */
  async clearLogs() {
    this.logs = [];
    this._logUsage = { count: 0, bytes: 0 };
    this.paint(true);
    await this._dispatchAction('clearLogs', {}, '已清空运行日志', { rethrow: true });
  }

  /**
   * 清空当前账号的持久化日志存储。
   * @returns {Promise<void>}
   */
  async clearLogDatabase() {
    this._logUsage = { count: 0, bytes: 0 };
    await this._dispatchAction('clearLogDatabase', {}, '已清理日志数据库', { rethrow: true });
    this.paint(true);
  }

  /**
   * 返回日志持久化状态描述（TLPanel 支持：可用 / 未启用 / 浏览器不支持 / 打开失败：...）。
   * @returns {string}
   */
  logStorageStatus() {
    return this._logStorageStatus || '可用';
  }

  /**
   * 返回当前日志条数与字节占用摘要。
   * @returns {{ count: number, bytes: number }}
   */
  logUsage() {
    if (this._logUsage && typeof this._logUsage.count === 'number') {
      return this._logUsage;
    }
    return { count: this.logs.length, bytes: 0 };
  }

  /**
   * 异步查询日志数据库空间占用。
   * @returns {Promise<{ count: number, bytes: number }>}
   */
  async queryLogUsage() {
    return this.logUsage();
  }

  /**
   * 返回当前账号的持久化存储快照（供全量配置合并导入预览使用）。
   * @returns {object}
   */
  storageSnapshot() {
    return this._storageSnapshot || {};
  }

  /**
   * 触发装备方案切换（等待配置落盘后再下发，避免时序竞争）。
   * @param {string} [id] 目标装备方案 ID
   * @returns {Promise<void>}
   */
  async switchProfile(id) {
    await this._pendingConfigSave.catch(() => {});
    const targetProfile = id ?? this.prefs?.gear?.profile;
    await this._dispatchAction('switchProfile', { id: targetProfile }, '', { rethrow: true });
  }

  /**
   * 重置指定商会采购规则的累计进度。
   * @param {string} ruleId 交易规则 ID
   * @returns {Promise<void>}
   */
  resetTradeProgress(ruleId) {
    return this._dispatchAction('resetTradeProgress', { ruleId }, '已重置规则进度');
  }

  /**
   * 获取指定角色的商会进度与当日统计数据。
   * @param {number|string} [roleId] 角色 ID
   * @returns {{ progress: object, daily: object }}
   */
  tradeData(roleId) {
    const data = this._tradeData;
    if (!data || typeof data !== 'object') {
      return { progress: {}, daily: {} };
    }
    if ('progress' in data || 'daily' in data) {
      return {
        progress: data.progress || {},
        daily: data.daily || {},
      };
    }
    if (roleId != null && data[roleId]) {
      return {
        progress: data[roleId].progress || {},
        daily: data[roleId].daily || {},
      };
    }
    return { progress: {}, daily: {} };
  }

  /**
   * 组装带有 gearCheck / gearRejected / gearProfile 的状态视图，供 TLPolicy.sellPlan 与预览使用。
   * @param {object|null} s 基础状态快照
   * @param {number} [now=Date.now()] 当前时间戳
   * @returns {object|null}
   */
  gearState(s, now = Date.now()) {
    if (!s) return s;
    const P = this._getPolicy();
    const rid = Number(s.role?.id ?? this.roleId ?? 0);
    const storedProfile = rid ? this._storageSnapshot?.[`gearProfile:${rid}`] : null;
    const storedRejected = rid ? this._storageSnapshot?.[`gearRejected:${rid}`] : null;
    const statusGp = this._status?.gearProfile;

    const fallbackProfile = statusGp
      ? {
          worn: statusGp.worn || 'farm',
          mode: statusGp.mode || this.prefs?.gear?.profile || 'auto',
          loadouts: { farm: [], rings: [], tower: [] },
          pending: [],
          names: {},
          failures: {},
          done: statusGp.done || null,
        }
      : {
          worn: 'farm',
          mode: this.prefs?.gear?.profile || 'auto',
          loadouts: { farm: [], rings: [], tower: [] },
          pending: [],
          names: {},
          failures: {},
          done: null,
        };

    const rawRejected = s.gearRejected ?? storedRejected ?? [];
    const gearRejected = P?.gearRejected ? P.gearRejected(rawRejected, now) : rawRejected;

    return {
      ...s,
      gearCheck: s.gearCheck ?? this._status?.gear?.check ?? null,
      gearRejected,
      gearProfile: s.gearProfile ?? storedProfile ?? fallbackProfile,
    };
  }

  /**
   * 调度 TLPanel 重绘（默认合并到下一帧，force=true 时立即重绘）。
   * @param {boolean} [force=false] 是否立即同步重绘
   */
  paint(force = false) {
    if (!this.panel) return;
    const run = () => {
      this._paintRaf = null;
      try {
        this.panel?.paint();
      } catch (err) {
        console.error('[RemoteControllerProxy] TLPanel 重绘异常:', err);
      }
    };
    if (force || typeof globalThis.requestAnimationFrame !== 'function') {
      if (this._paintRaf && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this._paintRaf);
        this._paintRaf = null;
      }
      run();
      return;
    }
    if (!this._paintRaf) {
      this._paintRaf = globalThis.requestAnimationFrame(run);
    }
  }

  /**
   * 在本地瞬时记录一条面板提示日志并触发重绘。
   * @param {string} text 日志内容
   * @param {'info'|'success'|'warning'|'error'} [level='info'] 日志等级
   */
  log(text, level = 'info') {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    this.logs = [{ time, level, text: String(text || '') }, ...this.logs].slice(0, 500);
    this.paint();
  }

  /**
   * 销毁代理时取消未执行的动画帧调度。
   */
  destroy() {
    if (this._paintRaf && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(this._paintRaf);
      this._paintRaf = null;
    }
    this.panel = null;
  }

  /**
   * 内部辅助：统一通过 REST 下发动作并处理回执与异常提示。
   * 默认吞掉异常并返回 null，防止 TLPanel 非 await 同步点击回调产生 UnhandledPromiseRejection；
   * 仅在调用方具备显式异常处理的异步方法中通过 rethrow=true 向上抛出。
   * @param {string} action 动作名
   * @param {object} payload 动作载荷
   * @param {string} [successToast] 可选成功轻提示
   * @param {{ rethrow?: boolean }} [options] 异常处理选项
   * @returns {Promise<object|null>}
   */
  async _dispatchAction(
    action,
    payload = {},
    successToast = '',
    { rethrow = false, trackPending = false } = {},
  ) {
    const targetId = this.accountId;
    if (!targetId) return null;
    const epoch = this._accountEpoch;
    if (trackPending) {
      this._pendingActionCount += 1;
    }
    try {
      const res = await this._api.sendAccountAction(targetId, action, payload);
      if (trackPending && epoch === this._accountEpoch) {
        this._pendingActionCount = Math.max(0, this._pendingActionCount - 1);
      }
      if (res?.account) {
        this._onAccountUpdated(res.account, res.seq);
        if (res.account.id === this.accountId && epoch === this._accountEpoch) {
          this.syncSummary(res.account, res.seq);
        }
      }
      if (successToast) {
        this._notify('success', successToast);
      }
      return res;
    } catch (err) {
      if (trackPending && epoch === this._accountEpoch) {
        this._pendingActionCount = Math.max(0, this._pendingActionCount - 1);
      }
      this._notify('error', `操作失败：${err.message}`);
      if (rethrow) throw err;
      return null;
    }
  }
}
