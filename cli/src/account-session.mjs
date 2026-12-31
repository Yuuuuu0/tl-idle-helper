import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import WebSocket from 'ws';
import { CharacterStore, ShopStore } from './character-store.mjs';
import { GameClient } from './game-client.mjs';
import {
  GEM_SYNTH_HISTORY_STORAGE_KEY,
  GEM_SYNTH_STORAGE_KEY,
  appendRunToGemSynthHistory,
  createEmptyGemSynthHistory,
  normalizeGemSynthConfig,
  normalizeGemSynthHistory,
} from './gem-synth.mjs';
import { createHeadlessRuntime } from './runtime-loader.mjs';
import { stringifyTagged } from './serializer.mjs';
import { FileLocalStorage, FileLogStore, MemoryStorage } from './storage.mjs';

const TAKEOVER_CONNECTION_ERROR = '弹窗接管操作中（关闭窗口自动恢复）';

/** 同区服所有账号共享的静态模板表键集合（体积约 1.52 MB，100% 跨账号一致，切号命中客户端缓存可直接跳过重传） */
export const SHARED_STATIC_STATE_KEYS = [
  'allEquipTemplates',
  'levelTmpls',
  'equipSets',
  'shopItems',
  'artifactSkills',
];

/** 单账号专属的低频静态字段集合（门派技能、已查怪物与地图缓存等，压缩后仅数 KB） */
export const ACCOUNT_STATIC_STATE_KEYS = [
  'maps',
  'potionTemplates',
  'monsterTemplates',
  'monsterTemplatesAt',
  'characterSkills',
];

/** bridge.state() 中体积较大且低频变更的全部静态字段集合 */
export const STATIC_STATE_KEYS = [...SHARED_STATIC_STATE_KEYS, ...ACCOUNT_STATIC_STATE_KEYS];

const SHARED_STATIC_KEY_SET = new Set(SHARED_STATIC_STATE_KEYS);
const STATIC_STATE_KEY_SET = new Set(STATIC_STATE_KEYS);

/** 判定脚本自动暂停原因是否属于可自动恢复的网络/超时/重连/存档刷新故障（阵亡达限等安全暂停不误恢复） */
const RECOVERABLE_PAUSE_RE =
  /没有回应|超时|重连|连接中断|网络|游戏服务器|断开|断线|响应|未连接|刷新|弹窗接管|角色存档已更新/;

/**
 * 判定非用户触发的自动暂停原因是否可由保活看门狗或断线重连自动恢复。
 *
 * @param {string} reason 暂停原因文案
 * @returns {boolean} true 表示属于网络/超时类可恢复暂停
 */
export function isRecoverablePauseReason(reason) {
  return RECOVERABLE_PAUSE_RE.test(String(reason || ''));
}

/**
 * 过滤掉共享静态模板字段，仅保留单账号专属静态字段（供切号命中客户端缓存时使用）。
 *
 * @param {object | null} staticState 完整静态状态对象
 * @returns {object | null} 仅含单账号专属静态字段的对象
 */
export function pickAccountStaticState(staticState) {
  if (!staticState) return null;
  const accountOnly = {};
  for (const [key, value] of Object.entries(staticState)) {
    if (!SHARED_STATIC_KEY_SET.has(key)) {
      accountOnly[key] = value;
    }
  }
  return accountOnly;
}

/**
 * 清理 status 中与顶层重复的 logs 数组以减小 WS 序列化体积。
 *
 * @param {object | null} status controller.status() 返回值
 * @returns {object | null} 去重后的状态对象
 */
function stripDuplicateStatusLogs(status) {
  if (!status || typeof status !== 'object') return status;
  const { logs: _ignoredLogs, ...rest } = status;
  return rest;
}

/**
 * 将 bridge.state() 拆分为静态模板快照与动态高频快照，供 /api/ws 差量推送使用。
 *
 * @param {object | null} fullState bridge.state() 返回值
 * @returns {{ staticState: object | null, dynamicState: object | null }} 拆分后的双视图
 */
export function splitBridgeState(fullState) {
  if (!fullState) {
    return { staticState: null, dynamicState: null };
  }
  const staticState = {};
  const dynamicState = {};
  for (const [key, value] of Object.entries(fullState)) {
    if (STATIC_STATE_KEY_SET.has(key)) {
      staticState[key] = value;
    } else {
      dynamicState[key] = value;
    }
  }
  return { staticState, dynamicState };
}

/**
 * 单账号无头托管会话：整合 GameClient、CharacterStore、独立 VM Controller 及 4001 顶号让位状态机。
 */
export class AccountSession extends EventEmitter {
  /**
   * 创建单账号托管会话实例。
   *
   * @param {object} options 会话初始化配置
   * @param {object} options.config 账号元数据与凭证配置
   * @param {string} options.accountDir 该账号专属持久化目录
   * @param {boolean} [options.initialAutopilotEnabled] 新建账号时是否默认开启托管
   * @param {object} [options.clientOptions] 透传给 GameClient 的额外参数（如测试缩短重连间隔）
   * @param {string} [options.scriptPath] 可选原版脚本路径
   */
  constructor({
    config,
    accountDir,
    initialAutopilotEnabled,
    clientOptions = {},
    scriptPath,
  }) {
    super();
    this.localStorage = new FileLocalStorage(path.join(accountDir, 'local-storage.json'));
    this.sessionStorage = new MemoryStorage();
    this.logStore = new FileLogStore(path.join(accountDir, 'logs.json'));

    const desiredAutopilot =
      initialAutopilotEnabled !== undefined
        ? Boolean(initialAutopilotEnabled)
        : config.autopilotEnabled !== undefined
          ? Boolean(config.autopilotEnabled)
          : this._hasPersistedRunningFlag();

    this.config = {
      id: config.id,
      label: config.label || config.username || config.id,
      roleTag: config.roleTag === 'main' ? 'main' : 'alt',
      serverUrl: config.serverUrl || 'https://gjtl.jayczee.top',
      authType: config.authType === 'session' ? 'session' : 'password',
      username: config.username || '',
      password: config.password || '',
      sessionToken: config.sessionToken || '',
      autoConnect: Boolean(config.autoConnect),
      autopilotEnabled: desiredAutopilot,
      yieldAutoResumeMinutes: Math.max(0, Number(config.yieldAutoResumeMinutes) || 0),
    };
    this.accountDir = accountDir;
    this.scriptPath = scriptPath;
    this.clientOptions = clientOptions;
    this.watchdogIntervalMs =
      clientOptions.watchdogIntervalMs !== undefined
        ? Number(clientOptions.watchdogIntervalMs)
        : 15000;
    this.recoveryCooldownMs =
      clientOptions.recoveryCooldownMs !== undefined
        ? Number(clientOptions.recoveryCooldownMs)
        : 45000;
    this.autoResumeSettleMs =
      clientOptions.autoResumeSettleMs !== undefined
        ? Number(clientOptions.autoResumeSettleMs)
        : 200;
    this.takeoverGraceMs =
      clientOptions.takeoverGraceMs !== undefined
        ? Math.max(0, Number(clientOptions.takeoverGraceMs) || 0)
        : 8000;
    this.takeoverDrainTimeoutMs =
      clientOptions.takeoverDrainTimeoutMs !== undefined
        ? Math.max(50, Number(clientOptions.takeoverDrainTimeoutMs) || 800)
        : 800;
    this.takeoverDrainSettleMs =
      clientOptions.takeoverDrainSettleMs !== undefined
        ? Math.max(0, Number(clientOptions.takeoverDrainSettleMs) || 0)
        : 150;
    this.staleSaveReconnectCooldownMs =
      clientOptions.staleSaveReconnectCooldownMs !== undefined
        ? Math.max(0, Number(clientOptions.staleSaveReconnectCooldownMs) || 0)
        : 15000;

    this.shopStore = new ShopStore();
    this.characterStore = new CharacterStore(this.shopStore);

    this.connectionState = 'disconnected';
    this.connectionError = '';
    this.yieldedAt = null;
    this.yieldResumeAt = null;
    this.takeoverActive = false;
    this.yuanbaoTransferBusy = false;
    this.itemTransferBusy = false;
    this.gemSynthBusy = false;
    this.recycleBusy = false;
    this._takeoverTicket = '';
    this._takeoverEpoch = 0;
    this._takeoverRefreshPromise = null;
    this._abortTakeoverRefresh = null;
    this._takeoverSockets = new Map();
    this._takeoverGraceTimer = null;
    this._yieldTimer = null;
    this._autoResumeTimer = null;
    this._watchdogTimer = null;
    this._lastOnlineAt = 0;
    this._lastRecoveryAt = 0;
    this._lastStaleSaveReconnectAt = 0;
    this._suppressReload = false;
    this._disposed = false;
    this._lastStaticFingerprint = '';
    this._lastSentStorageVersion = -1;
    this._lastBattleStage = 'idle';

    this.gameClient = new GameClient({
      serverUrl: this.config.serverUrl,
      auth: {
        authType: this.config.authType,
        username: this.config.username,
        password: this.config.password,
        sessionToken: this.config.sessionToken,
      },
      characterStore: this.characterStore,
      ...clientOptions,
    });

    this._initRuntime();
    // 使用原版 TLPolicy.applyBattleDelta 作为战斗增量帧还原器
    if (typeof this.TLPolicy?.applyBattleDelta === 'function') {
      this.gameClient.applyBattleDelta = this.TLPolicy.applyBattleDelta;
    }

    this._bindGameClientEvents();
    this._startHealthWatchdog();

    if (initialAutopilotEnabled === true && !this.controller.enabled) {
      this.controller.start().catch(() => {});
    }
  }

  /**
   * 初始化（或重建）当前账号专属的隔离 VM 运行环境。
   */
  _initRuntime() {
    this._runtime = createHeadlessRuntime({
      serverUrl: this.config.serverUrl,
      localStorage: this.localStorage,
      sessionStorage: this.sessionStorage,
      logStore: this.logStore,
      characterStore: this.characterStore,
      shopStore: this.shopStore,
      getBattleState: () => this.gameClient.getBattleState(),
      setBattle: (start) => this.gameClient.setBattle(start),
      onReloadRequest: () => this.handleReloadRequest(),
      onPaint: () => {
        if (!this._disposed) {
          this.emit('panelUpdate', this.config.id);
        }
      },
      scriptPath: this.scriptPath,
    });
    this.TLPolicy = this._runtime.TLPolicy;
    this.TLRuntime = this._runtime.TLRuntime;
    this.controller = this._runtime.controller;
    this.bridge = this._runtime.bridge;
  }

  /**
   * 绑定 GameClient 的连接、认证、顶号让位与状态变更事件。
   */
  _bindGameClientEvents() {
    this.gameClient.on('socketOpen', (adapter) => {
      if (this._disposed) return;
      this.bridge.attach(adapter);
    });

    this.gameClient.on('stateChange', ({ connectionState, connectionError }) => {
      if (this._disposed) return;
      if (connectionState === 'yielded') {
        // 4001 或手动让位由专门逻辑维护 yieldedAt 与定时器，避免重复覆盖
        if (this.connectionState !== 'yielded') {
          this.connectionState = 'yielded';
          this.connectionError = connectionError;
        }
      } else {
        this.connectionState = connectionState;
        this.connectionError = connectionError;
        if (connectionState === 'online' || connectionState === 'connecting') {
          this._clearYieldTimer();
          this.yieldedAt = null;
          this.yieldResumeAt = null;
        }
      }
      this.emit('change', this.config.id);
    });

    this.gameClient.on('online', () => {
      if (this._disposed) return;
      if (this.takeoverActive) {
        // 弹窗接管期间兜底拦截任何竞态重连，杜绝后台无头端与弹窗并发抢号
        this.gameClient.yield(TAKEOVER_CONNECTION_ERROR);
        return;
      }
      this._clearYieldTimer();
      this.yieldedAt = null;
      this.yieldResumeAt = null;
      this.connectionState = 'online';
      this.connectionError = '';
      this._lastOnlineAt = Date.now();
      this._lastStaticFingerprint = this.getStaticFingerprint();
      this.emit('staticUpdate', this.config.id);
      this.emit('change', this.config.id);
      if (this._shouldAutoResumeAutopilot()) {
        this._scheduleAutoResume('连接已恢复，自动重新开始托管');
      }
    });

    this.gameClient.on('staticUpdated', () => {
      if (this._disposed) return;
      this._lastStaticFingerprint = this.getStaticFingerprint();
      this.emit('staticUpdate', this.config.id);
    });

    this.gameClient.on('revoked', ({ reason }) => {
      if (this._disposed) return;
      this._enterYieldedState(
        reason || '检测到账号在其他位置登录或会话已变更，已自动让位暂停',
      );
      this.controller.log(this.connectionError, 'warning');
    });

    this.gameClient.on('sessionTokenUpdated', (newToken) => {
      if (this._disposed || !newToken) return;
      if (this.config.sessionToken !== newToken) {
        this.config.sessionToken = newToken;
        this.emit('credentialsUpdated', {
          accountId: this.config.id,
          sessionToken: newToken,
        });
      }
    });

    this.gameClient.on('battleState', (bs) => {
      if (this._disposed) return;
      const nextStage = bs?.stage || 'idle';
      if (nextStage !== this._lastBattleStage) {
        this._lastBattleStage = nextStage;
        this.emit('change', this.config.id);
      }
    });

    this.gameClient.on('packet', (packet) => {
      if (
        this._disposed ||
        this.yuanbaoTransferBusy ||
        this.itemTransferBusy ||
        this.gemSynthBusy ||
      this.recycleBusy ||
        this.takeoverActive
      ) {
        return;
      }
      if (
        packet &&
        packet.success === false &&
        typeof packet.message === 'string' &&
        packet.message.includes('角色存档已更新') &&
        this.connectionState === 'online'
      ) {
        const now = Date.now();
        if (now - this._lastStaleSaveReconnectAt >= this.staleSaveReconnectCooldownMs) {
          this._lastStaleSaveReconnectAt = now;
          this.controller?.log('检测到角色存档已更新提示，正在自动重连同步最新存档', 'warning');
          this.gameClient.disconnect();
          this.gameClient.connect();
        }
      }
    });
  }

  /**
   * 检测静态表是否因 GET_POTION_LIST / GET_MONSTER_TMPL 等回包发生更新。
   */
  _checkStaticFingerprint() {
    const next = this.getStaticFingerprint();
    if (next !== this._lastStaticFingerprint) {
      this._lastStaticFingerprint = next;
      this.emit('staticUpdate', this.config.id);
    }
  }

  /**
   * 生成同区服共享静态模板的版本指纹；模板尚未加载完成时返回空字符串避免污染客户端缓存。
   * 仅依赖全服完全一致的模板集合，确保同区服多账号之间切换达到 100% 缓存命中。
   *
   * @returns {string} 同区服共享静态指纹
   */
  getSharedStaticKey() {
    if (this.characterStore.allEquipTemplates.size === 0) return '';
    return JSON.stringify([
      this.config.serverUrl,
      this.characterStore.allEquipTemplates.size,
      this.characterStore.levelTmpls.size,
      this.characterStore.equipSets.length,
      this.shopStore.items.length,
      this.characterStore.artifactSkillConfigs.size,
    ]);
  }

  /**
   * 生成静态状态视图的版本指纹，用于判断是否需要向前端补发 ACCOUNT_PANEL_STATIC。
   *
   * @returns {string} 静态指纹字符串
   */
  getStaticFingerprint() {
    return JSON.stringify([
      this.characterStore.role?.id ?? null,
      this.characterStore.allEquipTemplates.size,
      this.characterStore.levelTmpls.size,
      this.characterStore.equipSets.length,
      this.characterStore.maps.length,
      this.shopStore.items.length,
      this.characterStore.artifactSkillConfigs.size,
      Boolean(this.characterStore.characterSkills),
      this.bridge?.cache?.potions?.length ?? 0,
      this.bridge?.cache?.monsterTemplatesAt ?? 0,
      this.bridge?.cache?.monsterTemplates?.size ?? 0,
    ]);
  }

  /**
   * 清理自动接回让位定时器。
   */
  _clearYieldTimer() {
    if (this._yieldTimer) {
      clearTimeout(this._yieldTimer);
      this._yieldTimer = null;
    }
  }

  /**
   * 清理断线恢复自动启动托管延迟定时器。
   */
  _clearAutoResumeTimer() {
    if (this._autoResumeTimer) {
      clearTimeout(this._autoResumeTimer);
      this._autoResumeTimer = null;
    }
  }

  /**
   * 检查本地存储中是否留有上次运行中的 running 标记（供旧版 accounts.json 平滑迁移）。
   *
   * @returns {boolean} 是否存在 running=true 标记
   */
  _hasPersistedRunningFlag() {
    const runningPrefix = 'tl-autopilot-v1:running';
    for (let i = 0; i < this.localStorage.length; i += 1) {
      const key = this.localStorage.key(i);
      if (
        (key === runningPrefix || key?.startsWith(`${runningPrefix}:`)) &&
        this.localStorage.getItem(key) === 'true'
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * 判定当前账号在上线或巡检时是否应自动恢复托管。
   * 仅当期望处于托管态、当前未启用，且未因用户手动暂停或非网络类安全策略（如阵亡达限）暂停时返回 true。
   *
   * @returns {boolean} 是否允许自动恢复托管
   */
  _shouldAutoResumeAutopilot() {
    if (
      this._disposed ||
      this.takeoverActive ||
      this.yuanbaoTransferBusy ||
      this.itemTransferBusy ||
      this.gemSynthBusy ||
      this.recycleBusy ||
      !this.config.autopilotEnabled
    ) {
      return false;
    }
    if (this.controller?.enabled) return false;
    const lastPause = this.controller?.lastPause;
    if (!lastPause) return true;
    if (lastPause.byUser) return false;
    return isRecoverablePauseReason(lastPause.reason);
  }

  /**
   * 延迟执行一次托管自动恢复，确保 ENTER_GAME_RESPONSE 已完成 Bridge.enterSession() 初始化。
   *
   * @param {string} [logText] 恢复时写入账号日志的说明
   */
  _scheduleAutoResume(logText = '连接已恢复，自动重新开始托管') {
    this._clearAutoResumeTimer();
    const delay = Math.max(0, Number(this.autoResumeSettleMs) || 0);
    this._autoResumeTimer = setTimeout(() => {
      this._autoResumeTimer = null;
      this._tryAutoResume(logText);
    }, delay);
    this._autoResumeTimer.unref?.();
  }

  /**
   * 在线态下安全尝试重启 Controller 托管。
   *
   * @param {string} [logText] 恢复日志文案
   */
  async _tryAutoResume(logText) {
    if (
      this._disposed ||
      this.takeoverActive ||
      this.yuanbaoTransferBusy ||
      this.itemTransferBusy ||
      this.gemSynthBusy ||
      this.recycleBusy ||
      this.connectionState !== 'online'
    ) {
      return;
    }
    if (!this._shouldAutoResumeAutopilot()) return;
    if (this.controller?.busy) return;
    if (logText) {
      this.controller.log(logText);
    }
    try {
      await this.controller.start();
    } catch {
      // 启动失败由下一次巡检兜底
    }
    if (!this._disposed) {
      this.emit('change', this.config.id);
      this.emit('panelUpdate', this.config.id);
    }
  }

  /**
   * 启动轻量级保活看门狗：自动修复超时自暂停僵死连接、恢复漏启托管及卡死的重连状态。
   */
  _startHealthWatchdog() {
    this._stopHealthWatchdog();
    if (!(this.watchdogIntervalMs > 0)) return;
    this._watchdogTimer = setInterval(() => {
      this._runHealthCheck();
    }, this.watchdogIntervalMs);
    this._watchdogTimer.unref?.();
  }

  /**
   * 停止保活看门狗定时器。
   */
  _stopHealthWatchdog() {
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  /**
   * 执行单次健康巡检：
   * 1. 若因网络/超时暂停且处于 online 态：若暂停后主通道已恢复收包（仅服务端慢响应而非死连接），原地恢复托管；
   *    否则判定疑似底层连接半开僵死，先重连再自动恢复托管；
   * 2. 若处于 reconnecting 态却丢失重连定时器与活动 socket，主动拉起一次重连。
   */
  _runHealthCheck() {
    if (
      this._disposed ||
      this.takeoverActive ||
      this.yuanbaoTransferBusy ||
      this.itemTransferBusy ||
      this.gemSynthBusy ||
      this.recycleBusy
    ) {
      return;
    }

    if (
      this.connectionState === 'reconnecting' &&
      !this.gameClient.ws &&
      !this.gameClient._reconnectTimer &&
      !this.gameClient._manualMode
    ) {
      this.gameClient.connect();
      return;
    }

    if (this.connectionState !== 'online' || !this._shouldAutoResumeAutopilot()) return;
    const now = Date.now();
    if (now - this._lastRecoveryAt < this.recoveryCooldownMs) return;

    const lastPause = this.controller?.lastPause;
    if (lastPause && Number(lastPause.at) >= this._lastOnlineAt) {
      this._lastRecoveryAt = now;
      if (Number(this.gameClient._lastActivityAt) > Number(lastPause.at)) {
        // 暂停后主通道已收到过迟到回包或心跳响应，说明底层连接健康，直接原地恢复托管避免重连风暴
        this._tryAutoResume('检测到服务端响应已恢复，自动继续托管');
        return;
      }
      // 暂停后主通道一直无任何入站流量：疑似底层连接半开/僵死，先重连再自动恢复托管
      this.controller.log('检测到连接超时导致托管暂停，正在自动重连并恢复托管', 'warning');
      this.gameClient.disconnect();
      this.gameClient.connect();
      return;
    }

    this._lastRecoveryAt = now;
    this._tryAutoResume('检测到账号已在线，自动恢复托管');
  }

  /**
   * 统一进入顶号让位态（4001 被顶下线或手动点击让位），按配置调度自动恢复定时器。
   *
   * @param {string} reason 让位说明文案
   */
  _enterYieldedState(reason) {
    this._clearYieldTimer();
    const now = Date.now();
    this.connectionState = 'yielded';
    this.connectionError = reason;
    this.yieldedAt = now;
    this._scheduleYieldResumeFrom(now);
    this.emit('change', this.config.id);
  }

  /**
   * 根据当前 yieldAutoResumeMinutes 配置设定或取消自动试探接回定时器。
   *
   * @param {number} baseTimestamp 进入让位态的时间戳
   */
  _scheduleYieldResumeFrom(baseTimestamp) {
    this._clearYieldTimer();
    const minutes = Number(this.config.yieldAutoResumeMinutes) || 0;
    if (minutes > 0 && !this._disposed) {
      const targetAt = baseTimestamp + Math.max(10, Math.round(minutes * 60000));
      const delayMs = Math.max(10, targetAt - Date.now());
      this.yieldResumeAt = targetAt;
      this._yieldTimer = setTimeout(() => {
        this._yieldTimer = null;
        if (!this._disposed && this.connectionState === 'yielded') {
          this.controller.log('让位倒计时到期，尝试自动恢复游戏连接');
          this.resume();
        }
      }, delayMs);
      this._yieldTimer.unref?.();
    } else {
      this.yieldResumeAt = null;
    }
  }

  /**
   * 当原版脚本策略调用 location.reload() 时安全转化为断线重连（不杀死进程、不破坏让位态）。
   */
  handleReloadRequest() {
    if (this._disposed || this._suppressReload) return;
    if (this.controller) {
      this.controller.reloading = false;
    }
    if (
      this.takeoverActive ||
      this.connectionState === 'yielded' ||
      this.connectionState === 'disconnected' ||
      this.connectionState === 'auth_failed'
    ) {
      return;
    }
    this.controller?.log('检测到自动刷新请求，改为无头重连游戏服务端', 'warning');
    this.gameClient.disconnect();
    this.gameClient.connect();
  }

  /**
   * 更新账号元数据、登录凭证或让位定时策略。
   *
   * @param {object} patch 变更字段子集
   */
  updateAccountConfig(patch) {
    if (patch.label !== undefined) this.config.label = String(patch.label).trim() || this.config.username;
    if (patch.roleTag !== undefined) this.config.roleTag = patch.roleTag === 'main' ? 'main' : 'alt';
    if (patch.serverUrl !== undefined) this.config.serverUrl = patch.serverUrl;
    if (patch.authType !== undefined) {
      this.config.authType = patch.authType === 'session' ? 'session' : 'password';
    }
    if (patch.username !== undefined) this.config.username = String(patch.username).trim();
    if (patch.password !== undefined) this.config.password = String(patch.password);
    if (patch.sessionToken !== undefined) this.config.sessionToken = String(patch.sessionToken);
    if (patch.autoConnect !== undefined) this.config.autoConnect = Boolean(patch.autoConnect);
    if (patch.autopilotEnabled !== undefined) {
      this.config.autopilotEnabled = Boolean(patch.autopilotEnabled);
      if (!this.config.autopilotEnabled) {
        this._clearAutoResumeTimer();
      } else if (this.connectionState === 'online' && !this.controller.enabled) {
        this._scheduleAutoResume('已开启自动托管，正在启动托管');
      }
    }
    if (patch.yieldAutoResumeMinutes !== undefined) {
      this.config.yieldAutoResumeMinutes = Math.max(0, Number(patch.yieldAutoResumeMinutes) || 0);
      if (this.connectionState === 'yielded' && this.yieldedAt != null && !this.takeoverActive) {
        this._scheduleYieldResumeFrom(this.yieldedAt);
      }
    }

    this.gameClient.updateCredentials({
      serverUrl: this.config.serverUrl,
      auth: {
        authType: this.config.authType,
        username: this.config.username,
        password: this.config.password,
        sessionToken: this.config.sessionToken,
      },
    });
    this.emit('change', this.config.id);
  }

  /**
   * 清理弹窗接管断连宽限期定时器。
   */
  _clearTakeoverGraceTimer() {
    if (this._takeoverGraceTimer) {
      clearTimeout(this._takeoverGraceTimer);
      this._takeoverGraceTimer = null;
    }
  }

  /**
   * 标记当前账号是否正在执行元宝归集（归集期间屏蔽保活看门狗误判与自动恢复抢指令）。
   *
   * @param {boolean} flag 是否忙碌
   */
  setYuanbaoTransferBusy(flag) {
    this.yuanbaoTransferBusy = Boolean(flag);
  }

  /**
   * 标记当前账号是否正在执行物品归集（归集期间屏蔽保活看门狗误判、存档更新自动重连与自动恢复抢指令）。
   *
   * @param {boolean} flag 是否忙碌
   */
  setItemTransferBusy(flag) {
    this.itemTransferBusy = Boolean(flag);
  }

  /**
   * 标记当前账号是否正在执行一键智能合宝石（期间屏蔽保活看门狗误判与自动恢复抢指令）。
   *
   * @param {boolean} flag 是否忙碌
   */
  setGemSynthBusy(flag) {
    this.gemSynthBusy = Boolean(flag);
  }

  /**
   * 标记当前账号是否正在执行物品回收（期间屏蔽保活看门狗误判与自动恢复抢指令）。
   *
   * @param {boolean} flag 是否忙碌
   */
  setRecycleBusy(flag) {
    this.recycleBusy = Boolean(flag);
  }

  /**
   * 读取当前账号持久化的一键智能合宝石偏好配置（未保存时返回 null）。
   *
   * @returns {object | null} 已保存的配置对象
   */
  getGemSynthConfig() {
    try {
      const raw = this.localStorage?.getItem?.(GEM_SYNTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * 规范化并持久化当前账号的一键智能合宝石偏好配置。
   *
   * @param {object} rawConfig 待保存配置
   * @returns {object} 规范化后的配置对象
   */
  saveGemSynthConfig(rawConfig) {
    const sectId = this.characterStore?.role?.sect ?? null;
    const normalized = normalizeGemSynthConfig(rawConfig, sectId);
    try {
      this.localStorage?.setItem?.(GEM_SYNTH_STORAGE_KEY, JSON.stringify(normalized));
      this.localStorage?.flushSync?.();
    } catch {
      // 忽略存储异常
    }
    return normalized;
  }

  /**
   * 读取当前账号持久化的一键合宝石累计历史数据。
   *
   * @returns {{ version: number, buckets: Record<string, object>, totals: object, records: Array<object> }}
   */
  getGemSynthHistory() {
    try {
      const raw = this.localStorage?.getItem?.(GEM_SYNTH_HISTORY_STORAGE_KEY);
      if (!raw) return createEmptyGemSynthHistory();
      return normalizeGemSynthHistory(JSON.parse(raw));
    } catch {
      return createEmptyGemSynthHistory();
    }
  }

  /**
   * 追加一次一键合宝石执行记录并落盘。
   *
   * @param {object} runData 本次合成步骤与资源消耗
   * @returns {{ version: number, buckets: Record<string, object>, totals: object, records: Array<object> }}
   */
  appendGemSynthHistory(runData) {
    const next = appendRunToGemSynthHistory(this.getGemSynthHistory(), runData);
    try {
      this.localStorage?.setItem?.(GEM_SYNTH_HISTORY_STORAGE_KEY, JSON.stringify(next));
      this.localStorage?.flushSync?.();
    } catch {
      // 忽略存储异常
    }
    return next;
  }

  /**
   * 清空当前账号持久化的一键合宝石累计历史记录。
   *
   * @returns {{ version: number, buckets: Record<string, object>, totals: object, records: Array<object> }}
   */
  clearGemSynthHistory() {
    const empty = createEmptyGemSynthHistory();
    try {
      this.localStorage?.removeItem?.(GEM_SYNTH_HISTORY_STORAGE_KEY);
      this.localStorage?.flushSync?.();
    } catch {
      // 忽略存储异常
    }
    return empty;
  }

  /**
   * 关闭当前账号下所有关联的弹窗接管代理 WebSocket 连接（同步断开客户端与上游游戏服连接）。
   */
  _closeTakeoverSockets() {
    if (this._takeoverSockets.size === 0) return;
    const entries = [...this._takeoverSockets.entries()];
    this._takeoverSockets.clear();
    for (const [ws, forceCloseFn] of entries) {
      if (typeof forceCloseFn === 'function') {
        try {
          forceCloseFn();
          continue;
        } catch {
          // 回退到直接关闭客户端 socket
        }
      }
      try {
        if (ws && ws.readyState !== 2 && ws.readyState !== 3) {
          ws.close(1000, 'takeover_closed');
        }
      } catch {
        try {
          ws?.terminate?.();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  }

  /**
   * 清理弹窗接管激活标志、票据、宽限期定时器与全部残留代理连接。
   *
   * @param {{ closeSockets?: boolean }} [options] 清理选项
   */
  _cleanupTakeoverState({ closeSockets = true } = {}) {
    this._clearTakeoverGraceTimer();
    this._takeoverEpoch += 1;
    this._takeoverRefreshPromise = null;
    if (typeof this._abortTakeoverRefresh === 'function') {
      const abortFn = this._abortTakeoverRefresh;
      this._abortTakeoverRefresh = null;
      try {
        abortFn();
      } catch {
        // 忽略中止异常
      }
    }
    this.takeoverActive = false;
    this._takeoverTicket = '';
    if (closeSockets) {
      this._closeTakeoverSockets();
    }
  }

  /**
   * 当活动代理连接归零时启动宽限期定时器，避免 F5 刷新误抢号，超时仍无连接则自动恢复托管。
   */
  _scheduleTakeoverGraceFinish() {
    this._clearTakeoverGraceTimer();
    const delay = Math.max(0, Number(this.takeoverGraceMs) || 0);
    this._takeoverGraceTimer = setTimeout(() => {
      this._takeoverGraceTimer = null;
      if (!this._disposed && this.takeoverActive && this._takeoverSockets.size === 0) {
        this.finishTakeover('弹窗接管连接已断开，自动恢复无头托管');
      }
    }, delay);
    this._takeoverGraceTimer.unref?.();
  }

  /**
   * 标记弹窗接管入口页已加载（用于 F5 刷新页面时立即取消 pagehide 触发的断连宽限期定时器）。
   */
  markTakeoverPageLoaded() {
    if (!this._disposed && this.takeoverActive) {
      this._clearTakeoverGraceTimer();
    }
  }

  /**
   * 当弹窗触发 pagehide 信标且无活动代理连接时启动宽限期定时器：
   * 若属于 F5 刷新，随后的 `/play/:id` 请求会取消该定时器；若属于真关窗且主控台未在线轮询，宽限期后自动恢复无头托管。
   */
  scheduleTakeoverUnloadGrace() {
    if (!this._disposed && this.takeoverActive && this._takeoverSockets.size === 0) {
      this._scheduleTakeoverGraceFinish();
    }
  }

  /**
   * 账密模式下通过瞬时轻量 LOGIN 握手（不发 ENTER_GAME）换取最新有效 sessionToken，供本地浏览器直连游戏服免登。
   *
   * @param {number} [timeoutMs=8000] 握手超时毫秒
   * @returns {Promise<string>} 最新有效的 sessionToken
   */
  _refreshSessionTokenByPassword(timeoutMs = 8000) {
    let endpoint;
    try {
      endpoint = this.gameClient._buildWsEndpoint('multi', '1');
    } catch (err) {
      const badUrlErr = new Error(`区服地址无效：${err?.message || '格式错误'}`);
      badUrlErr.statusCode = 400;
      return Promise.reject(badUrlErr);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(endpoint.url, { headers: endpoint.headers });

      const finish = (err, token) => {
        if (settled) return;
        settled = true;
        if (this._abortTakeoverRefresh === abortNow) {
          this._abortTakeoverRefresh = null;
        }
        clearTimeout(timer);
        const done = () => {
          if (err) reject(err);
          else resolve(token);
        };
        if (err || ws.readyState === WebSocket.CLOSED) {
          try {
            if (ws.readyState === WebSocket.CONNECTING) {
              ws.terminate();
            } else if (ws.readyState === WebSocket.OPEN) {
              ws.close(1000, 'token_ready');
            }
          } catch {
            try {
              ws.terminate();
            } catch {
              // 忽略关闭异常
            }
          }
          done();
          return;
        }
        // 成功换取 token 后等待临时登录 socket 真正完成 close 握手，避免与弹窗直连重叠
        let closeDone = false;
        const finishClose = () => {
          if (closeDone) return;
          closeDone = true;
          clearTimeout(closeTimer);
          ws.off?.('close', finishClose);
          done();
        };
        const closeTimer = setTimeout(() => {
          try {
            ws.terminate();
          } catch {
            // 忽略强杀异常
          }
          finishClose();
        }, 300);
        closeTimer.unref?.();
        ws.once('close', finishClose);
        try {
          if (ws.readyState === WebSocket.CONNECTING) {
            ws.terminate();
          } else if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, 'token_ready');
          }
        } catch {
          try {
            ws.terminate();
          } catch {
            // 忽略关闭异常
          }
          finishClose();
        }
      };

      const abortNow = () => {
        const cancelErr = new Error('弹窗接管已在凭证准备完成前取消');
        cancelErr.statusCode = 409;
        finish(cancelErr);
      };
      this._abortTakeoverRefresh = abortNow;

      const timer = setTimeout(() => {
        const timeoutErr = new Error('连接游戏服换取免登凭证超时，请稍后重试');
        timeoutErr.statusCode = 502;
        finish(timeoutErr);
      }, timeoutMs);
      timer.unref?.();

      ws.once('open', () => {
        if (settled) return;
        try {
          ws.send(
            JSON.stringify({
              type: 'LOGIN',
              payload: {
                username: this.config.username,
                password: this.config.password,
              },
            }),
          );
        } catch (sendErr) {
          const err = new Error(`发送登录握手失败：${sendErr?.message || '网络异常'}`);
          err.statusCode = 502;
          finish(err);
        }
      });

      ws.on('message', (raw) => {
        if (settled) return;
        let pkt;
        try {
          pkt = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
        } catch {
          return;
        }
        if (!pkt || typeof pkt.type !== 'string') return;
        if (pkt.type === 'LOGIN_FAILED') {
          const authErr = new Error(pkt.message || '账号密码登录认证失败');
          authErr.statusCode = 400;
          finish(authErr);
          return;
        }
        if (pkt.type === 'LOGIN_RESPONSE') {
          if (!pkt.success) {
            const authErr = new Error(pkt.message || '账号密码登录认证失败');
            authErr.statusCode = 400;
            finish(authErr);
            return;
          }
          const token = typeof pkt.data?.sessionToken === 'string' ? pkt.data.sessionToken.trim() : '';
          if (!token) {
            const emptyErr = new Error('游戏服未返回有效的会话凭证 sessionToken');
            emptyErr.statusCode = 502;
            finish(emptyErr);
            return;
          }
          if (!this._disposed && this.takeoverActive) {
            this.syncTakeoverToken(token);
          }
          finish(null, token);
        }
      });

      ws.on('error', (wsErr) => {
        const err = new Error(`连接游戏服换取免登凭证失败：${wsErr?.message || '网络异常'}`);
        err.statusCode = 502;
        finish(err);
      });

      ws.once('close', () => {
        if (!settled) {
          const err = new Error('游戏服在返回免登凭证前关闭了连接');
          err.statusCode = 502;
          finish(err);
        }
      });
    });
  }

  /**
   * 短暂等待无头脚本桥接器中正在等待回包的在途写动作完成（避免切断写请求引发存档版本号不一致）。
   *
   * @param {number} [timeoutMs=this.takeoverDrainTimeoutMs] 最大等待毫秒数
   * @returns {Promise<void>}
   */
  async _waitPendingBridgeAction(timeoutMs = this.takeoverDrainTimeoutMs) {
    const limit = Math.max(0, Number(timeoutMs) || 0);
    if (limit <= 0 || !this.bridge?.waiter || !this.gameClient?.isConnected) return;
    const deadline = Date.now() + limit;
    while (
      !this._disposed &&
      this.takeoverActive &&
      this.gameClient?.isConnected &&
      this.bridge?.waiter &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 25);
        timer.unref?.();
      });
    }
  }

  /**
   * 启动弹窗接管会话：校验互斥状态、停战并排空无头连接、准备最新免登 sessionToken，生成或复用 32 位 hex 票据。
   *
   * @returns {Promise<{ ticket: string }>} 当前接管票据
   */
  async startTakeover() {
    if (this._disposed) {
      const err = new Error('账号会话已销毁，无法启动弹窗接管');
      err.statusCode = 400;
      throw err;
    }
    if (this.yuanbaoTransferBusy || this.itemTransferBusy || this.gemSynthBusy || this.recycleBusy) {
      const err = new Error('当前账号正在执行批量自动化操作，请等待完成后再弹窗接管');
      err.statusCode = 409;
      throw err;
    }
    if (this.config.authType === 'session' && !this.config.sessionToken) {
      const err = new Error('Session 登录账号缺少有效的 sessionToken，无法免登接管');
      err.statusCode = 400;
      throw err;
    }
    if (this.config.authType === 'password' && !this.config.sessionToken && !this.config.password) {
      const err = new Error('账密登录账号缺少密码与有效会话凭证，无法免登接管');
      err.statusCode = 400;
      throw err;
    }

    // 若已有并发 startTakeover 正在排空连接或换取免登 token，直接复用同一在途 Promise
    if (this._takeoverRefreshPromise) {
      await this._takeoverRefreshPromise;
      if (this._disposed) {
        const err = new Error('账号会话已销毁，无法启动弹窗接管');
        err.statusCode = 400;
        throw err;
      }
      if (!this.takeoverActive || !this._takeoverTicket) {
        const err = new Error('弹窗接管状态已变更，请重试');
        err.statusCode = 409;
        throw err;
      }
      return { ticket: this._takeoverTicket };
    }

    const wasOnline =
      this.connectionState === 'online' ||
      this.connectionState === 'connecting' ||
      this.connectionState === 'reconnecting';
    const alreadyActive = this.takeoverActive && Boolean(this._takeoverTicket);

    this._clearAutoResumeTimer();
    this._clearYieldTimer();
    this._clearTakeoverGraceTimer();

    if (this.controller?.enabled) {
      this.controller.pause('弹窗接管暂停托管', false);
    }

    this.takeoverActive = true;
    this.connectionState = 'yielded';
    this.connectionError = TAKEOVER_CONNECTION_ERROR;
    this.yieldedAt = this.yieldedAt || Date.now();
    this.yieldResumeAt = null;
    if (!this._takeoverTicket) {
      this._takeoverTicket = crypto.randomBytes(16).toString('hex');
    }
    const myEpoch = ++this._takeoverEpoch;
    const myTicket = this._takeoverTicket;

    const needDrain =
      !alreadyActive ||
      Boolean(this.gameClient.ws) ||
      this.gameClient.channels.size > 0 ||
      this.gameClient.connectionState !== 'yielded';
    const needPasswordRefresh =
      !alreadyActive && this.config.authType === 'password' && Boolean(this.config.password);

    if (needDrain || needPasswordRefresh) {
      const prepareTask = (async () => {
        if (needDrain) {
          await this.gameClient.yieldAndDrain(TAKEOVER_CONNECTION_ERROR, {
            stopTimeoutMs: this.takeoverDrainTimeoutMs,
            closeTimeoutMs: this.takeoverDrainTimeoutMs,
            settleMs: this.takeoverDrainSettleMs,
            waitPendingAction: () => this._waitPendingBridgeAction(this.takeoverDrainTimeoutMs),
          });
        }
        if (
          this._disposed ||
          !this.takeoverActive ||
          this._takeoverEpoch !== myEpoch ||
          this._takeoverTicket !== myTicket
        ) {
          return;
        }
        if (needPasswordRefresh) {
          await this._refreshSessionTokenByPassword();
        }
      })();
      this._takeoverRefreshPromise = prepareTask;
      try {
        await prepareTask;
      } catch (err) {
        if (this._takeoverRefreshPromise === prepareTask) {
          this._takeoverRefreshPromise = null;
        }
        // 仅当本次接管未被外部并发取消/替换/销毁时才执行回滚
        if (
          !this._disposed &&
          this.takeoverActive &&
          this._takeoverEpoch === myEpoch &&
          this._takeoverTicket === myTicket
        ) {
          this._cleanupTakeoverState({ closeSockets: true });
          if (wasOnline) {
            this.resume();
          } else {
            this.disconnect();
          }
        }
        throw err;
      }
      if (this._takeoverRefreshPromise === prepareTask) {
        this._takeoverRefreshPromise = null;
      }
      if (this._disposed) {
        const err = new Error('账号会话已销毁，无法启动弹窗接管');
        err.statusCode = 400;
        throw err;
      }
      if (!this.takeoverActive || this._takeoverEpoch !== myEpoch || this._takeoverTicket !== myTicket) {
        const err = new Error('弹窗接管已在凭证准备完成前关闭或变更');
        err.statusCode = 409;
        throw err;
      }
    }

    if (!alreadyActive) {
      this.controller?.log(TAKEOVER_CONNECTION_ERROR, 'warning');
    }

    this.emit('change', this.config.id);
    this.emit('panelUpdate', this.config.id);
    return { ticket: myTicket };
  }

  /**
   * 结束弹窗接管会话（幂等）：关闭代理 WS、清空票据与宽限期定时器，并恢复无头连接与托管。
   *
   * @param {string} [reason='弹窗接管已结束，正在恢复无头托管'] 结束原因日志文案
   * @returns {boolean} 是否实际执行了接管结束与恢复流程
   */
  finishTakeover(reason = '弹窗接管已结束，正在恢复无头托管') {
    if (this._disposed) return false;
    if (!this.takeoverActive) {
      this._cleanupTakeoverState({ closeSockets: true });
      return false;
    }

    this._cleanupTakeoverState({ closeSockets: true });
    if (
      this.config.autopilotEnabled &&
      this.controller?.lastPause &&
      this.controller.lastPause.byUser === false
    ) {
      this.controller.lastPause = null;
    }
    if (reason) {
      this.controller?.log(reason);
    }
    this.resume();
    this.emit('change', this.config.id);
    this.emit('panelUpdate', this.config.id);
    return true;
  }

  /**
   * 校验传入的弹窗接管票据是否有效。
   *
   * @param {string} ticket 待校验票据
   * @returns {boolean} 票据是否与当前激活接管会话匹配
   */
  isValidTakeoverTicket(ticket) {
    if (!this.takeoverActive || !this._takeoverTicket || typeof ticket !== 'string' || !ticket) {
      return false;
    }
    const expected = Buffer.from(this._takeoverTicket, 'utf8');
    const actual = Buffer.from(ticket, 'utf8');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  /**
   * 登记一条活动的弹窗代理 WebSocket 连接，并取消正在等待的断连宽限期定时器。
   *
   * @param {import('ws').WebSocket} ws 客户端侧代理 WebSocket
   * @param {Function} [forceCloseFn] 主动结束接管时同步关闭双向代理连接的回调
   * @returns {boolean} 是否登记成功（非接管态或已销毁时返回 false）
   */
  registerTakeoverSocket(ws, forceCloseFn) {
    if (!ws || !this.takeoverActive || this._disposed) return false;
    this._takeoverSockets.set(ws, typeof forceCloseFn === 'function' ? forceCloseFn : null);
    this._clearTakeoverGraceTimer();
    return true;
  }

  /**
   * 注销一条弹窗代理 WebSocket 连接；当活动连接数从 >0 归零且仍在接管态时启动自动恢复宽限期。
   *
   * @param {import('ws').WebSocket} ws 已断开的客户端侧代理 WebSocket
   */
  unregisterTakeoverSocket(ws) {
    if (!ws) return;
    const prevSize = this._takeoverSockets.size;
    const deleted = this._takeoverSockets.delete(ws);
    if (
      deleted &&
      prevSize > 0 &&
      this._takeoverSockets.size === 0 &&
      this.takeoverActive &&
      !this._disposed
    ) {
      this._scheduleTakeoverGraceFinish();
    }
  }

  /**
   * 实时同步弹窗代理登录回包中的新 sessionToken 至内存、GameClient 与持久化配置。
   *
   * @param {string} newToken 游戏服务端下发的最新 sessionToken
   */
  syncTakeoverToken(newToken) {
    const token = typeof newToken === 'string' ? newToken.trim() : '';
    if (this._disposed) return;
    if (this.takeoverActive) {
      this._clearTakeoverGraceTimer();
    }
    if (!token) return;
    if (this.config.sessionToken !== token) {
      this.config.sessionToken = token;
      this.gameClient.updateCredentials({
        auth: { sessionToken: token },
      });
      this.emit('credentialsUpdated', {
        accountId: this.config.id,
        sessionToken: token,
      });
    }
  }

  /**
   * 建立或恢复游戏 WebSocket 连接（退出 yielded / disconnected / auth_failed / 弹窗接管态）。
   */
  connect() {
    if (this._disposed) return;
    if (this.takeoverActive) {
      this._cleanupTakeoverState({ closeSockets: true });
      if (
        this.config.autopilotEnabled &&
        this.controller?.lastPause &&
        this.controller.lastPause.byUser === false
      ) {
        this.controller.lastPause = null;
      }
    }
    this._clearYieldTimer();
    this.yieldedAt = null;
    this.yieldResumeAt = null;
    this.connectionError = '';
    this.gameClient.connect();
  }

  /**
   * 从让位态或断开态立即恢复连接。
   */
  resume() {
    this.connect();
  }

  /**
   * 主动断开游戏连接并保持 disconnected 态（不自动重连），同时清理弹窗接管状态。
   */
  disconnect() {
    this._cleanupTakeoverState({ closeSockets: true });
    this._clearYieldTimer();
    this.yieldedAt = null;
    this.yieldResumeAt = null;
    this.connectionError = '';
    this.gameClient.disconnect();
  }

  /**
   * 主动让位给浏览器端：清理接管态、停战、关闭连接并进入 yielded 态。
   *
   * @param {string} [reason='已手动让位给浏览器端'] 让位原因
   */
  yield(reason = '已手动让位给浏览器端') {
    this._cleanupTakeoverState({ closeSockets: true });
    this._enterYieldedState(reason);
    this.gameClient.yield(reason);
    this.controller.log(reason, 'warning');
  }

  /**
   * 执行来自 REST API `/api/accounts/:id/action` 的账号控制动作。
   *
   * @param {string} action 动作名
   * @param {object} [payload={}] 动作附加参数
   * @returns {Promise<void>}
   */
  async performAction(action, payload = {}) {
    switch (action) {
      case 'connect':
      case 'resume':
        this.connect();
        break;
      case 'yield':
        this.yield(payload?.reason || '已手动让位给浏览器端');
        break;
      case 'disconnect':
        this.disconnect();
        break;
      case 'startAutopilot':
        this.config.autopilotEnabled = true;
        this.emit('configChanged', this.config.id);
        await this.controller.start();
        break;
      case 'pauseAutopilot':
        this.config.autopilotEnabled = false;
        this._clearAutoResumeTimer();
        this.controller.pause(payload?.reason, true);
        // 同步清除所有角色维度的 running 标记，避免角色尚未就绪时暂停导致重启后意外自启
        this._clearPersistedRunningFlags();
        this.emit('configChanged', this.config.id);
        break;
      case 'stopBattle':
        this.controller.stopBattle();
        break;
      case 'resetScoring':
        this.controller.resetScoring();
        break;
      case 'clearGearRejected':
        this.controller.clearGearRejected();
        break;
      case 'clearLogs':
        await this.controller.clearLogs();
        break;
      case 'clearLogDatabase':
        await this.controller.clearLogDatabase();
        break;
      case 'clearStats':
        this.controller.stats?.clear();
        this.controller.mapRates?.clear();
        this.controller.smartDecision = null;
        this.controller.paint(true);
        break;
      case 'clearMapRates':
        this.controller.mapRates?.clear();
        this.controller.smartDecision = null;
        this.controller.paint(true);
        break;
      case 'switchProfile': {
        const profileId = payload?.id ?? payload?.profile;
        if (profileId) {
          const current = this.controller.prefs;
          this.controller.updateConfig({
            ...current,
            gear: { ...current.gear, profile: profileId },
          });
        }
        await this.controller.switchProfile();
        break;
      }
      case 'resetTradeProgress':
        this.controller.resetTradeProgress(payload?.ruleId);
        break;
      default: {
        const err = new Error(`不支持的操作类型：${action}`);
        err.statusCode = 400;
        throw err;
      }
    }
    this.emit('change', this.config.id);
    this.emit('panelUpdate', this.config.id);
  }

  /**
   * 保存单账号 TLPanel 策略配置。
   *
   * @param {object} config 完整或部分配置对象
   * @param {{ preserveData?: boolean }} [options] 保存选项
   * @returns {object} 归一化并落盘后的最新 prefs
   */
  updateControllerConfig(config, { preserveData = false } = {}) {
    const prefs = this.controller.updateConfig(config, { preserveData: Boolean(preserveData) });
    this.localStorage.flushSync();
    this.emit('change', this.config.id);
    this.emit('panelUpdate', this.config.id);
    return prefs;
  }

  /**
   * 获取当前账号的完整策略配置副本。
   *
   * @returns {object} prefs 副本
   */
  getPrefs() {
    return this.TLPolicy.clone(this.controller.prefs);
  }

  /**
   * 执行一次策略计划预览。
   *
   * @returns {Array<object>} 最多 12 条待执行计划预览
   */
  preview() {
    return this.controller.preview();
  }

  /**
   * 导出当前账号的纯文本日志。
   *
   * @returns {Promise<string>} 格式化日志文本
   */
  async exportLogs() {
    return this.controller.exportLogs();
  }

  /**
   * 导出当前账号的全量配置、数据与日志包。
   *
   * @returns {Promise<object>} tl-autopilot-full 格式导出对象
   */
  async exportFullData() {
    return this.controller.exportData(this.getPrefs());
  }

  /**
   * 导入配置或全量数据；导入全量数据后无损重建 VM 上下文以解除 storageBlocked 并重载存储。
   *
   * @param {object} params 导入参数
   * @param {object} [params.config] 配置对象
   * @param {object} [params.data] storageSnapshot 数据字典
   * @param {Array<object>} [params.logs] 历史日志数组
   * @param {boolean} [params.preserveData=true] 更新配置时是否保留统计数据
   * @returns {Promise<void>}
   */
  async importData({ config, data, logs, preserveData = true } = {}) {
    const hasData = Boolean(data && typeof data === 'object' && Object.keys(data).length > 0);
    const hasLogs = Array.isArray(logs) && logs.length > 0;

    if (hasData || hasLogs) {
      const wasConnected = this.gameClient.isConnected;
      const wasSessionReady = Boolean(this.bridge.sessionReady);
      const adapter = this.gameClient.socketAdapter;

      this._suppressReload = true;
      try {
        await this.controller.importData(data || {}, hasLogs ? logs : []);
      } finally {
        this._suppressReload = false;
      }

      this.localStorage.flushSync();
      this.logStore.flushSync();
      this._runtime.dispose();
      adapter?.resetHooks?.();
      this._initRuntime();
      if (typeof this.TLPolicy?.applyBattleDelta === 'function') {
        this.gameClient.applyBattleDelta = this.TLPolicy.applyBattleDelta;
      }

      if (wasConnected && adapter) {
        this.bridge.attach(adapter, true);
        if (wasSessionReady) {
          this.bridge.enterSession();
        }
      }
      if (config && typeof config === 'object' && !Object.hasOwn(data || {}, 'config')) {
        this.controller.updateConfig(config, { preserveData: Boolean(preserveData) });
      }
    } else if (config && typeof config === 'object') {
      this.controller.updateConfig(config, { preserveData: Boolean(preserveData) });
    }

    this.localStorage.flushSync();
    this.logStore.flushSync();
    this._lastStaticFingerprint = this.getStaticFingerprint();
    this.emit('staticUpdate', this.config.id);
    this.emit('change', this.config.id);
    this.emit('panelUpdate', this.config.id);
  }

  /**
   * 无感热重载当前账号的隔离 VM 运行时（用于在线更新 tl-autopilot.user.js 后立即生效，不中断游戏 WebSocket 连接）。
   *
   * @returns {Promise<{ reloaded: boolean, resumedAutopilot: boolean }>} 热重载结果
   */
  async reloadRuntime() {
    if (this._disposed) return { reloaded: false, resumedAutopilot: false };
    this._clearAutoResumeTimer();
    const wasConnected = this.gameClient.isConnected;
    const wasSessionReady = Boolean(this.bridge?.sessionReady);
    const wasEnabled = Boolean(this.controller?.enabled);
    const adapter = this.gameClient.socketAdapter;

    this.localStorage.flushSync();
    this.logStore.flushSync();
    this._runtime.dispose();
    adapter?.resetHooks?.();
    this._initRuntime();

    if (typeof this.TLPolicy?.applyBattleDelta === 'function') {
      this.gameClient.applyBattleDelta = this.TLPolicy.applyBattleDelta;
    }

    if (wasConnected && adapter) {
      this.bridge.attach(adapter, true);
      if (wasSessionReady || this.connectionState === 'online') {
        this.bridge.enterSession();
      }
    }

    let resumedAutopilot = false;
    if (wasEnabled || (this.connectionState === 'online' && this._shouldAutoResumeAutopilot())) {
      try {
        await this.controller.start();
        resumedAutopilot = Boolean(this.controller.enabled);
      } catch {
        // 若启动失败则交由看门狗后续兜底恢复
      }
    }

    this._lastStaticFingerprint = this.getStaticFingerprint();
    this.emit('staticUpdate', this.config.id);
    this.emit('change', this.config.id);
    this.emit('panelUpdate', this.config.id);
    return { reloaded: true, resumedAutopilot };
  }

  /**
   * 计算每小时收益指标（与 TLPanel 统计逻辑一致，样本不足 1 分钟返回 null）。
   *
   * @returns {{ exp: number, gold: number, potionCost: number, cotton: number, mithril: number } | null}
   */
  _computeIncomePerHour() {
    const recent = this.controller.stats?.summary?.()?.recent;
    if (!recent || !(recent.wall >= 60000)) return null;
    const hours = recent.wall / 3600000;
    const fragHours = recent.fragmentWall >= 60000 ? recent.fragmentWall / 3600000 : 0;
    return {
      exp: Math.round((recent.exp || 0) / hours),
      gold: Math.round(((recent.gold || 0) + (recent.sell || 0)) / hours),
      potionCost: Math.round((recent.potion || 0) / hours),
      cotton: fragHours > 0 ? Math.round(((recent.cotton || 0) / fragHours) * 10) / 10 : 0,
      mithril: fragHours > 0 ? Math.round(((recent.mithril || 0) / fragHours) * 10) / 10 : 0,
    };
  }

  /**
   * 构造严格符合契约 4.2 节的 AccountSummary 摘要对象（不回传明文密码或 sessionToken）。
   *
   * @returns {object} AccountSummary 对象
   */
  getSummary() {
    const role = this.characterStore.role;
    const currentMap = role
      ? this.characterStore.maps.find((m) => Number(m.id) === Number(role.mapId))
      : null;
    const pausedBySelf =
      !this.controller.enabled &&
      this.controller.lastPause?.byUser === false &&
      Boolean(this.controller.lastPause?.reason);
    const reason = pausedBySelf
      ? `托管已自行暂停（${new Date(this.controller.lastPause.at).toLocaleTimeString('zh-CN', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })}）：${this.controller.lastPause.reason}`
      : this.controller.reason || '';

    return {
      id: this.config.id,
      label: this.config.label,
      roleTag: this.config.roleTag,
      serverUrl: this.config.serverUrl,
      authType: this.config.authType,
      username: this.config.username,
      hasPassword: Boolean(this.config.password),
      hasSessionToken: Boolean(this.config.sessionToken),
      autoConnect: Boolean(this.config.autoConnect),
      autoResumeAutopilot: Boolean(this.config.autopilotEnabled),
      yieldAutoResumeMinutes: Number(this.config.yieldAutoResumeMinutes) || 0,
      yieldedAt: this.yieldedAt,
      yieldResumeAt: this.yieldResumeAt,
      takeoverActive: Boolean(this.takeoverActive),
      connectionState: this.connectionState,
      connectionError: this.connectionError,
      battleStage: this.gameClient.getBattleState().stage || 'idle',
      autopilotEnabled: Boolean(this.controller.enabled),
      reason,
      role: role
        ? {
            id: Number(role.id),
            nickname: role.nickname || '',
            level: Number(role.level) || 0,
            sect: Number(role.sect) || 0,
            mapId: Number(role.mapId) || 0,
            mapName: currentMap?.name || String(role.mapId ?? ''),
            money: Number(role.money ?? role.moneyCopper ?? 0) || 0,
            yuanbao: Number(role.yuanbao) || 0,
            combatPower: Number(this.characterStore.combatPower) || 0,
          }
        : null,
      incomePerHour: this._computeIncomePerHour(),
    };
  }

  /**
   * 将当前账号存储中全部 running / running:<roleId> 标记写为 false 并立即刷盘。
   */
  _clearPersistedRunningFlags() {
    const runningPrefix = 'tl-autopilot-v1:running';
    for (let i = 0; i < this.localStorage.length; i += 1) {
      const key = this.localStorage.key(i);
      if (key === runningPrefix || key?.startsWith(`${runningPrefix}:`)) {
        this.localStorage.setItem(key, 'false');
      }
    }
    this.localStorage.flushSync();
  }

  /**
   * 构造供前端展示的有限长度日志数组与轻量变更签名。
   *
   * @returns {{ logs: Array<object>, sig: string }} 日志切片与签名
   */
  _getVisibleLogsSnapshot() {
    const rawLogs = Array.isArray(this.controller.logs) ? this.controller.logs : [];
    const limit = Math.max(100, Math.min(500, Number(this.controller.prefs?.logs?.showCount) || 100));
    const logs = rawLogs.slice(0, limit);
    const head = logs[0];
    const sig = `${logs.length}:${head?.at ?? 0}:${head?.time ?? ''}:${head?.text ?? ''}`;
    return { logs, sig };
  }

  /**
   * 构造 /api/ws 的 ACCOUNT_PANEL_INIT 全量初始化数据包。
   * 支持在同区服切号时省略客户端已缓存的共享静态模板以大幅降低切号延迟。
   *
   * @param {{ omitSharedStatic?: boolean, seq?: number }} [options] 构造选项
   * @returns {{ payload: object, cacheSeed: object, sharedStaticKey: string }} 消息体与增量缓存种子
   */
  buildPanelInitBundle({ omitSharedStatic = false, seq } = {}) {
    const fullState = this.bridge.state();
    const { staticState, dynamicState } = splitBridgeState(fullState);
    const sharedStaticKey = this.getSharedStaticKey();
    const useCachedShared = Boolean(omitSharedStatic && sharedStaticKey && staticState);
    const outboundStatic = useCachedShared ? pickAccountStaticState(staticState) : staticState;
    const activeRoleId =
      this.controller.roleId || this.controller.roleHint || Number(fullState?.role?.id) || 0;
    const prefs = this.getPrefs();
    const { logs, sig: logsSig } = this._getVisibleLogsSnapshot();
    const storageVersion = this.localStorage.version;
    this._lastSentStorageVersion = storageVersion;

    const payload = {
      type: 'ACCOUNT_PANEL_INIT',
      accountId: this.config.id,
      ...(typeof seq === 'number' ? { seq } : {}),
      serverUrl: this.config.serverUrl,
      sharedStaticKey,
      sharedStaticCached: useCachedShared,
      prefs,
      status: stripDuplicateStatusLogs(this.controller.status()),
      staticState: outboundStatic,
      dynamicState,
      logs,
      logUsage: this.controller.logUsage(),
      logStorageStatus: this.controller.logStorageStatus(),
      storageSnapshot: this.controller.storageSnapshot(),
      tradeData: this.controller.tradeData(activeRoleId),
      lastPause: this.controller.lastPause ?? null,
      roleId: this.controller.roleId || 0,
      roleHint: this.controller.roleHint || 0,
      smartDecision: this.controller.smartDecision ?? null,
      ledger: this.controller.ledger ?? null,
    };

    const dynamicFieldJson = new Map();
    if (dynamicState && typeof dynamicState === 'object') {
      for (const [k, v] of Object.entries(dynamicState)) {
        dynamicFieldJson.set(k, stringifyTagged(v));
      }
    }

    return {
      payload,
      sharedStaticKey,
      cacheSeed: {
        accountId: this.config.id,
        prefsJson: JSON.stringify(prefs),
        hasDynamicState: Boolean(dynamicState),
        dynamicFieldJson,
        logsSig,
        storageVersion,
      },
    };
  }

  /**
   * 构造 /api/ws 的 ACCOUNT_PANEL_INIT 全量初始化数据包（兼容直接调用）。
   *
   * @param {{ omitSharedStatic?: boolean, seq?: number }} [options] 构造选项
   * @returns {object} ACCOUNT_PANEL_INIT 消息体
   */
  getPanelInitPayload(options = {}) {
    return this.buildPanelInitBundle(options).payload;
  }

  /**
   * 构造 /api/ws 的 ACCOUNT_PANEL_STATIC 静态表刷新数据包（附带最新 storageSnapshot）。
   *
   * @param {{ omitSharedStatic?: boolean }} [options] 构造选项
   * @returns {object} ACCOUNT_PANEL_STATIC 消息体
   */
  getPanelStaticPayload({ omitSharedStatic = false } = {}) {
    const fullState = this.bridge.state();
    const { staticState } = splitBridgeState(fullState);
    const sharedStaticKey = this.getSharedStaticKey();
    const useCachedShared = Boolean(omitSharedStatic && sharedStaticKey && staticState);
    this._lastSentStorageVersion = this.localStorage.version;
    return {
      type: 'ACCOUNT_PANEL_STATIC',
      accountId: this.config.id,
      serverUrl: this.config.serverUrl,
      sharedStaticKey,
      sharedStaticCached: useCachedShared,
      staticState: useCachedShared ? pickAccountStaticState(staticState) : staticState,
      storageSnapshot: this.controller.storageSnapshot(),
    };
  }

  /**
   * 构造 /api/ws 的 ACCOUNT_PANEL_TICK 高频轻量增量数据包；
   * 按顶层字段对 prefs / dynamicState / logs / storageSnapshot 做差量比对，
   * 战斗期间仅下发变化的 role/combat 等数 KB 字段，避免重复序列化整个背包与商会数据。
   *
   * @param {object | null} [clientCache=null] 客户端上次已发送字段缓存
   * @param {{ seq?: number }} [options] 附加选项
   * @returns {object} ACCOUNT_PANEL_TICK 消息体
   */
  getPanelTickPayload(clientCache = null, { seq } = {}) {
    const fullState = this.bridge.state();
    const { dynamicState } = splitBridgeState(fullState);
    const activeRoleId =
      this.controller.roleId || this.controller.roleHint || Number(fullState?.role?.id) || 0;
    const prefs = this.getPrefs();
    const prefsJson = JSON.stringify(prefs);
    const { logs, sig: logsSig } = this._getVisibleLogsSnapshot();
    const storageVersion = this.localStorage.version;

    const hasCache = Boolean(clientCache && clientCache.accountId === this.config.id);
    const payload = {
      type: 'ACCOUNT_PANEL_TICK',
      accountId: this.config.id,
      ...(typeof seq === 'number' ? { seq } : {}),
      status: stripDuplicateStatusLogs(this.controller.status()),
      logUsage: this.controller.logUsage(),
      tradeData: this.controller.tradeData(activeRoleId),
      lastPause: this.controller.lastPause ?? null,
      roleId: this.controller.roleId || 0,
      smartDecision: this.controller.smartDecision ?? null,
      ledger: this.controller.ledger ?? null,
    };

    if (!hasCache || clientCache.prefsJson !== prefsJson) {
      payload.prefs = prefs;
    }

    const nextFieldJson = new Map();
    if (!dynamicState) {
      if (!hasCache || clientCache.hasDynamicState) {
        payload.dynamicState = null;
      }
    } else if (!hasCache || !clientCache.hasDynamicState || !(clientCache.dynamicFieldJson instanceof Map)) {
      payload.dynamicState = dynamicState;
      for (const [k, v] of Object.entries(dynamicState)) {
        nextFieldJson.set(k, stringifyTagged(v));
      }
    } else {
      const prevMap = clientCache.dynamicFieldJson;
      const patch = {};
      let patchCount = 0;
      for (const [k, v] of Object.entries(dynamicState)) {
        const encoded = stringifyTagged(v);
        nextFieldJson.set(k, encoded);
        if (prevMap.get(k) !== encoded) {
          patch[k] = v;
          patchCount += 1;
        }
      }
      if (patchCount > 0) {
        payload.dynamicStatePatch = patch;
      }
    }

    if (!hasCache || clientCache.logsSig !== logsSig) {
      payload.logs = logs;
    }
    const prevStorageVersion = hasCache ? clientCache.storageVersion : this._lastSentStorageVersion;
    if (storageVersion !== prevStorageVersion) {
      payload.storageSnapshot = this.controller.storageSnapshot();
    }
    this._lastSentStorageVersion = storageVersion;

    if (clientCache) {
      clientCache.accountId = this.config.id;
      clientCache.prefsJson = prefsJson;
      clientCache.hasDynamicState = Boolean(dynamicState);
      clientCache.dynamicFieldJson = nextFieldJson;
      clientCache.logsSig = logsSig;
      clientCache.storageVersion = storageVersion;
    }

    return payload;
  }

  /**
   * 返回可持久化至 accounts.json 的完整配置记录。
   *
   * @returns {object} 账号持久化配置
   */
  toPersistedRecord() {
    return {
      id: this.config.id,
      label: this.config.label,
      roleTag: this.config.roleTag,
      serverUrl: this.config.serverUrl,
      authType: this.config.authType,
      username: this.config.username,
      password: this.config.password,
      sessionToken: this.config.sessionToken,
      autoConnect: this.config.autoConnect,
      autopilotEnabled: Boolean(this.config.autopilotEnabled),
      yieldAutoResumeMinutes: this.config.yieldAutoResumeMinutes,
    };
  }

  /**
   * 销毁账号会话：断开连接、释放 VM 定时器并将所有本地存储同步刷盘。
   */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._cleanupTakeoverState({ closeSockets: true });
    this._clearYieldTimer();
    this._clearAutoResumeTimer();
    this._stopHealthWatchdog();
    this.gameClient.dispose();
    this._runtime.dispose();
    this.localStorage.dispose();
    this.logStore.dispose();
    this.removeAllListeners();
  }
}
