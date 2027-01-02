import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { AccountSession } from './account-session.mjs';
import {
  buildGemSynthPreview,
  executeSmartGemSynth,
  summarizeGemSynthHistory,
} from './gem-synth.mjs';
import { ItemCatalog } from './item-catalog.mjs';
import { buildItemTransferPreview, executeItemTransfer } from './item-transfer.mjs';
import { RecycleService } from './recycle-service.mjs';
import { atomicWriteFileSync } from './storage.mjs';
import { executeYuanbaoTransfer } from './yuanbao-transfer.mjs';

export const DEFAULT_SERVER_URL = 'https://gjtl.jayczee.top';
const DEFAULT_YIELD_AUTO_RESUME_MINUTES = 15;

const BATCH_ACTIONS = new Set([
  'startAutopilot',
  'pauseAutopilot',
  'connect',
  'resume',
  'yield',
  'disconnect',
]);

/** 允许在大小号之间按分组克隆的配置模块键集合 */
export const CLONEABLE_SECTIONS = new Set([
  'battle',
  'activities',
  'welfare',
  'pets',
  'arena',
  'rings',
  'invasion',
  'hidden',
  'potions',
  'growth',
  'gear',
  'sell',
  'warehouse',
  'shop',
  'trade',
  'gems',
  'smithy',
  'craft',
  'budget',
  'reconnect',
]);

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
 * 解析浏览器 `sessionStorage.getItem('game_session')` 粘贴的 JSON 字符串。
 *
 * @param {string} rawSessionJson 原始 sessionJson 字符串
 * @returns {{ username: string, sessionToken: string } | null} 解析结果，空字符串返回 null
 */
export function parseSessionJson(rawSessionJson) {
  if (rawSessionJson == null) return null;
  const trimmed = String(rawSessionJson).trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
  } catch {
    throw createHttpError(400, 'sessionJson 不是合法的 JSON 格式');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createHttpError(400, 'sessionJson 必须为 JSON 对象');
  }
  const sessionToken = typeof parsed.sessionToken === 'string' ? parsed.sessionToken.trim() : '';
  if (!sessionToken) {
    throw createHttpError(400, 'sessionJson 缺少有效的 sessionToken 字段');
  }
  const username = typeof parsed.username === 'string' ? parsed.username.trim() : '';
  return { username, sessionToken };
}

/**
 * 校验并规范化游戏服务端地址（仅允许 http / https）。
 *
 * @param {string} [rawUrl] 原始服务端地址
 * @returns {string} 规范化后的服务端 URL
 */
export function normalizeServerUrl(rawUrl) {
  const value = String(rawUrl || DEFAULT_SERVER_URL).trim() || DEFAULT_SERVER_URL;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw createHttpError(400, '游戏服务端地址 serverUrl 格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createHttpError(400, '游戏服务端地址仅支持 http 或 https 协议');
  }
  return parsed.origin;
}

/**
 * 多账号托管管理器：负责账号增删改查、配置持久化、连接生命周期调度与多小号策略克隆。
 */
export class AccountManager extends EventEmitter {
  /**
   * 创建多账号管理器实例并加载已有 accounts.json。
   *
   * @param {object} options 管理器配置
   * @param {string} options.dataDir CLI 数据持久化根目录
   * @param {object} [options.clientOptions] 透传给每个 AccountSession GameClient 的额外参数
   * @param {string} [options.scriptPath] 可选原版脚本路径
   * @param {typeof fetch} [options.catalogFetch] 可选注入给物品清单服务的 fetch 实现
   */
  constructor({ dataDir, clientOptions = {}, scriptPath, catalogFetch } = {}) {
    super();
    if (!dataDir) {
      throw new Error('AccountManager 必须指定 dataDir');
    }
    this.dataDir = path.resolve(dataDir);
    this.accountsFile = path.join(this.dataDir, 'accounts.json');
    this.accountsRootDir = path.join(this.dataDir, 'accounts');
    this.itemCatalogFile = path.join(this.dataDir, 'item-catalog.json');
    this.clientOptions = clientOptions;
    this.reconnectStaggerMs =
      clientOptions.reconnectStaggerMs !== undefined
        ? Math.max(0, Number(clientOptions.reconnectStaggerMs) || 0)
        : clientOptions.reconnectBaseMs !== undefined && Number(clientOptions.reconnectBaseMs) < 1000
          ? 0
          : 1500;
    this.scriptPath = scriptPath;
    this.itemCatalog = new ItemCatalog({
      filePath: this.itemCatalogFile,
      fetchImpl: catalogFetch,
    });
    this.sessions = new Map();
    this._reconnectSlotByServer = new Map();
    this._autoConnectTimers = new Set();
    this._yuanbaoTransferLocks = new Set();
    this._itemTransferLocks = new Set();
    this._gemSynthLocks = new Set();
    this._shuttingDown = false;

    fs.mkdirSync(this.accountsRootDir, { recursive: true });
    this._loadPersistedAccounts();
    this.recycle = new RecycleService({
      dataDir: this.dataDir,
      getSession: (id) => this.getSession(id),
      getCatalogItems: () => this.itemCatalog.getItems(),
      onAccountDone: (record) => this.emit('recycleProgress', record),
    });
  }

  /**
   * 从磁盘 accounts.json 恢复全部已配置的账号会话实例。
   */
  _loadPersistedAccounts() {
    if (!fs.existsSync(this.accountsFile)) return;
    try {
      const raw = fs.readFileSync(this.accountsFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
      for (const record of list) {
        if (!record || typeof record.id !== 'string' || !record.id) continue;
        this._mountSession(record);
      }
    } catch {
      // 配置文件损坏时保持空集合，避免阻断服务启动
    }
  }

  /**
   * 为同一区服的自动重连请求分配错峰延迟（毫秒），防止多账号同时断线后同秒并发冲击网关触发限流。
   *
   * @param {string} serverUrl 游戏服务端地址
   * @param {number} minDelayMs 账号自身指数退避计算出的最小等待毫秒数
   * @returns {number} 错峰对齐后的等待毫秒数
   */
  _acquireReconnectSlot(serverUrl, minDelayMs) {
    const baseDelay = Math.max(0, Number(minDelayMs) || 0);
    if (!(this.reconnectStaggerMs > 0)) return baseDelay;
    let key = String(serverUrl || DEFAULT_SERVER_URL);
    try {
      key = normalizeServerUrl(key);
    } catch {
      // 非标准地址直接按原字符串分桶
    }
    const now = Date.now();
    const desiredAt = now + baseDelay;
    const prevAt = this._reconnectSlotByServer.get(key) || 0;
    const scheduledAt =
      prevAt > now ? Math.max(desiredAt, prevAt + this.reconnectStaggerMs) : desiredAt;
    this._reconnectSlotByServer.set(key, scheduledAt);
    return Math.max(0, scheduledAt - now);
  }

  /**
   * 实例化并挂载单个 AccountSession，绑定其状态与凭证变更事件。
   *
   * @param {object} record 账号配置记录
   * @param {boolean} [initialAutopilotEnabled] 初始托管开关
   * @returns {AccountSession} 会话实例
   */
  _mountSession(record, initialAutopilotEnabled) {
    const accountDir = path.join(this.accountsRootDir, record.id);
    const session = new AccountSession({
      config: record,
      accountDir,
      initialAutopilotEnabled,
      clientOptions: {
        acquireReconnectSlot: (serverUrl, minDelayMs) =>
          this._acquireReconnectSlot(serverUrl, minDelayMs),
        ...this.clientOptions,
      },
      scriptPath: this.scriptPath,
    });

    session.on('change', (accountId) => {
      this.emit('accountsChanged', accountId);
    });
    session.on('panelUpdate', (accountId) => {
      this.emit('accountPanelUpdate', accountId);
    });
    session.on('staticUpdate', (accountId) => {
      this.emit('accountStaticUpdate', accountId);
    });
    session.on('credentialsUpdated', () => {
      this.saveAccountsSync();
      this.emit('accountsChanged', record.id);
    });
    session.on('configChanged', () => {
      this.saveAccountsSync();
    });
    session.gameClient.on('packet', (pkt) => {
      this.itemCatalog.ingestFromPacket(pkt, session.characterStore);
    });

    this.sessions.set(record.id, session);
    return session;
  }

  /**
   * 同步原子写入全部账号元数据至 accounts.json（限制为 0600 仅属主可读写）。
   */
  saveAccountsSync() {
    const payload = {
      version: 1,
      accounts: Array.from(this.sessions.values(), (session) => session.toPersistedRecord()),
    };
    atomicWriteFileSync(this.accountsFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  /**
   * 返回全部账号的摘要列表（严格对齐 AccountSummary 契约）。
   *
   * @returns {Array<object>} AccountSummary 数组
   */
  listSummaries() {
    return Array.from(this.sessions.values(), (session) => session.getSummary());
  }

  /**
   * 按 ID 获取指定账号会话；不存在时抛出 404 错误。
   *
   * @param {string} id 账号 ID
   * @returns {AccountSession} 对应会话实例
   */
  requireSession(id) {
    const session = this.sessions.get(id);
    if (!session) {
      throw createHttpError(404, `未找到账号：${id}`);
    }
    return session;
  }

  /**
   * 按 ID 获取指定账号会话，不存在返回 null。
   *
   * @param {string} id 账号 ID
   * @returns {AccountSession | null} 会话实例或 null
   */
  getSession(id) {
    return this.sessions.get(id) || null;
  }

  /**
   * 新增一个托管账号实例并持久化。支持通过 sessionJson 自动解析 username 与 sessionToken。
   *
   * @param {object} input 新增请求参数
   * @returns {object} 新账号的 AccountSummary
   */
  createAccount(input = {}) {
    if (!input || typeof input !== 'object') {
      throw createHttpError(400, '请求体不能为空');
    }

    const parsedSession = parseSessionJson(input.sessionJson);
    const authType = parsedSession
      ? 'session'
      : input.authType === 'session'
        ? 'session'
        : 'password';
    const username = String(
      (parsedSession && parsedSession.username) || input.username || '',
    ).trim();
    const password = authType === 'password' ? String(input.password || '') : String(input.password || '');
    const sessionToken = parsedSession
      ? parsedSession.sessionToken
      : String(input.sessionToken || '').trim();

    if (!username) {
      throw createHttpError(400, '请填写游戏登录账号名 username');
    }
    if (authType === 'password' && !password) {
      throw createHttpError(400, '账密登录模式下必须提供密码 password');
    }
    if (authType === 'session' && !sessionToken) {
      throw createHttpError(400, 'Session 登录模式下必须提供 sessionToken 或 sessionJson');
    }

    const serverUrl = normalizeServerUrl(input.serverUrl);
    const roleTag = input.roleTag === 'main' ? 'main' : 'alt';
    const label = String(input.label || '').trim() || username;
    const autoConnect = Boolean(input.autoConnect);
    const hasYieldMinutes =
      input.yieldAutoResumeMinutes !== undefined &&
      input.yieldAutoResumeMinutes !== null &&
      input.yieldAutoResumeMinutes !== '';
    const yieldAutoResumeMinutes = hasYieldMinutes
      ? Number(input.yieldAutoResumeMinutes)
      : DEFAULT_YIELD_AUTO_RESUME_MINUTES;
    if (hasYieldMinutes && (!Number.isFinite(yieldAutoResumeMinutes) || yieldAutoResumeMinutes < 0)) {
      throw createHttpError(400, 'yieldAutoResumeMinutes 必须为非负数字');
    }

    const id = `acc_${crypto.randomBytes(6).toString('hex')}`;
    const record = {
      id,
      label,
      roleTag,
      serverUrl,
      authType,
      username,
      password,
      sessionToken,
      autoConnect,
      autopilotEnabled: input.autopilotEnabled === true,
      yieldAutoResumeMinutes: Math.max(0, yieldAutoResumeMinutes),
    };

    const session = this._mountSession(record, input.autopilotEnabled === true);
    this.saveAccountsSync();
    this.emit('accountsChanged', id);
    return session.getSummary();
  }

  /**
   * 更新账号元数据、登录凭证或让位定时策略；可选传 reconnectNow 立即触发重连。
   *
   * @param {string} id 目标账号 ID
   * @param {object} patch 更新字段子集
   * @returns {object} 更新后的 AccountSummary
   */
  updateAccount(id, patch = {}) {
    const session = this.requireSession(id);
    if (!patch || typeof patch !== 'object') {
      throw createHttpError(400, '请求体不能为空');
    }

    const parsedSession = parseSessionJson(patch.sessionJson);
    const nextPatch = {};

    if (patch.label !== undefined) {
      nextPatch.label = String(patch.label).trim() || session.config.username;
    }
    if (patch.roleTag !== undefined) {
      if (patch.roleTag !== 'main' && patch.roleTag !== 'alt') {
        throw createHttpError(400, 'roleTag 仅支持 main 或 alt');
      }
      nextPatch.roleTag = patch.roleTag;
    }
    if (patch.serverUrl !== undefined) {
      nextPatch.serverUrl = normalizeServerUrl(patch.serverUrl);
    }
    if (patch.autoConnect !== undefined) {
      nextPatch.autoConnect = Boolean(patch.autoConnect);
    }
    if (patch.autopilotEnabled !== undefined) {
      nextPatch.autopilotEnabled = Boolean(patch.autopilotEnabled);
    }
    if (patch.yieldAutoResumeMinutes !== undefined) {
      const minutes = Number(patch.yieldAutoResumeMinutes);
      if (!Number.isFinite(minutes) || minutes < 0) {
        throw createHttpError(400, 'yieldAutoResumeMinutes 必须为非负数字');
      }
      nextPatch.yieldAutoResumeMinutes = minutes;
    }

    if (parsedSession) {
      nextPatch.authType = 'session';
      nextPatch.sessionToken = parsedSession.sessionToken;
      if (parsedSession.username) {
        nextPatch.username = parsedSession.username;
      }
    } else {
      if (patch.authType !== undefined) {
        if (patch.authType !== 'password' && patch.authType !== 'session') {
          throw createHttpError(400, 'authType 仅支持 password 或 session');
        }
        nextPatch.authType = patch.authType;
      }
      if (patch.username !== undefined) {
        const nextUser = String(patch.username).trim();
        if (!nextUser) throw createHttpError(400, 'username 不能为空');
        nextPatch.username = nextUser;
      }
      if (typeof patch.password === 'string' && patch.password.length > 0) {
        nextPatch.password = patch.password;
      }
      if (typeof patch.sessionToken === 'string' && patch.sessionToken.trim().length > 0) {
        nextPatch.sessionToken = patch.sessionToken.trim();
      }
    }

    const mergedAuthType = nextPatch.authType ?? session.config.authType;
    const mergedPassword = nextPatch.password ?? session.config.password;
    const mergedToken = nextPatch.sessionToken ?? session.config.sessionToken;
    if (mergedAuthType === 'password' && !mergedPassword) {
      throw createHttpError(400, '账密登录模式下必须配置密码');
    }
    if (mergedAuthType === 'session' && !mergedToken) {
      throw createHttpError(400, 'Session 登录模式下必须配置 sessionToken 或 sessionJson');
    }

    session.updateAccountConfig(nextPatch);
    this.saveAccountsSync();

    if (patch.reconnectNow === true) {
      if (session.gameClient.ws || session.connectionState !== 'disconnected') {
        session.disconnect();
      }
      session.connect();
    }

    this.emit('accountsChanged', id);
    this.emit('accountPanelUpdate', id);
    return session.getSummary();
  }

  /**
   * 删除账号：停止连接、释放运行时并持久化移除，默认清理其数据目录。
   *
   * @param {string} id 账号 ID
   * @param {{ keepData?: boolean }} [options] 是否保留磁盘上的账号数据目录
   */
  deleteAccount(id, { keepData = false } = {}) {
    const session = this.requireSession(id);
    const accountDir = session.accountDir;
    session.dispose();
    this.sessions.delete(id);
    this.saveAccountsSync();
    if (!keepData) {
      fs.rmSync(accountDir, { recursive: true, force: true });
    }
    this.emit('accountsChanged', id);
  }

  /**
   * 批量将源账号的整份或指定分组策略配置深拷贝克隆至多个目标账号（保留目标账号的 roleConfig 模式）。
   *
   * @param {object} params 克隆参数
   * @param {string} params.sourceAccountId 源账号 ID
   * @param {Array<string>} params.targetAccountIds 目标账号 ID 列表
   * @param {Array<string>} params.sections 分组键列表（含 'all' 表示全量克隆）
   * @returns {{ ok: true, updatedIds: Array<string> }} 克隆结果
   */
  cloneConfig({ sourceAccountId, targetAccountIds, sections } = {}) {
    if (!sourceAccountId) {
      throw createHttpError(400, '请指定源账号 sourceAccountId');
    }
    const source = this.requireSession(sourceAccountId);

    if (!Array.isArray(targetAccountIds) || targetAccountIds.length === 0) {
      throw createHttpError(400, '请至少选择一个目标账号 targetAccountIds');
    }
    if (!Array.isArray(sections) || sections.length === 0) {
      throw createHttpError(400, '请至少选择一个配置分组 sections');
    }

    const cloneAll = sections.includes('all');
    if (!cloneAll) {
      for (const sec of sections) {
        if (!CLONEABLE_SECTIONS.has(sec)) {
          throw createHttpError(400, `不支持克隆的配置分组：${sec}`);
        }
      }
    }

    // 先校验全部目标账号存在，保证克隆操作具备原子性
    const targets = [];
    const seen = new Set();
    for (const targetId of targetAccountIds) {
      if (seen.has(targetId)) continue;
      seen.add(targetId);
      const target = this.requireSession(targetId);
      if (target.config.id !== source.config.id) {
        targets.push(target);
      }
    }

    const sourcePrefs = source.getPrefs();
    const updatedIds = [];
    for (const target of targets) {
      const targetPrefs = target.getPrefs();
      const preservedRoleConfig = targetPrefs.roleConfig;
      let merged;
      if (cloneAll) {
        merged = {
          ...structuredClone(sourcePrefs),
          roleConfig: preservedRoleConfig,
        };
      } else {
        merged = structuredClone(targetPrefs);
        for (const sec of sections) {
          if (Object.prototype.hasOwnProperty.call(sourcePrefs, sec)) {
            merged[sec] = structuredClone(sourcePrefs[sec]);
          }
        }
        merged.roleConfig = preservedRoleConfig;
      }
      target.updateControllerConfig(merged, { preserveData: true });
      updatedIds.push(target.config.id);
    }

    this.emit('accountsChanged', sourceAccountId);
    return { ok: true, updatedIds };
  }

  /**
   * 对全矩阵或指定账号集合执行批量连接、让位或托管启停控制（连接动作默认带轻量错峰保护）。
   *
   * @param {object} params 批量控制参数
   * @param {string} params.action 批量动作类型
   * @param {Array<string>} [params.accountIds] 可选目标账号 ID 子集，省略则作用于全矩阵符合条件的账号
   * @param {number} [params.staggerMs] 相邻账号执行间隔毫秒数
   * @param {object} [params.payload] 透传动作附加参数
   * @returns {Promise<{ ok: true, action: string, affectedIds: Array<string>, skippedIds: Array<string>, accounts: Array<object> }>}
   */
  async batchAction({ action, accountIds, staggerMs, payload = {} } = {}) {
    if (!action || !BATCH_ACTIONS.has(action)) {
      throw createHttpError(400, `不支持的批量操作类型：${action || '未指定'}`);
    }

    let candidates;
    if (Array.isArray(accountIds) && accountIds.length > 0) {
      const seen = new Set();
      candidates = [];
      for (const rawId of accountIds) {
        const id = String(rawId || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const session = this.getSession(id);
        if (session) candidates.push(session);
      }
    } else {
      candidates = Array.from(this.sessions.values());
    }

    const defaultDelay = action === 'connect' || action === 'resume' ? 800 : 0;
    const delayMs =
      staggerMs !== undefined
        ? Math.min(2000, Math.max(0, Math.floor(Number(staggerMs) || 0)))
        : defaultDelay;

    const affectedIds = [];
    const skippedIds = [];

    for (const session of candidates) {
      const id = session.config.id;
      const state = session.connectionState;
      let eligible = false;

      switch (action) {
        case 'startAutopilot':
          eligible = state === 'online' && !session.controller.enabled;
          break;
        case 'pauseAutopilot':
          eligible = Boolean(session.controller.enabled);
          break;
        case 'connect':
        case 'resume':
          eligible = state !== 'online' && state !== 'connecting' && state !== 'auth_failed';
          break;
        case 'yield':
          eligible = state === 'online' || state === 'connecting' || state === 'reconnecting';
          break;
        case 'disconnect':
          eligible = state !== 'disconnected';
          break;
        default:
          eligible = false;
      }

      if (!eligible) {
        skippedIds.push(id);
        continue;
      }

      if (affectedIds.length > 0 && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      await session.performAction(action, payload);
      affectedIds.push(id);
    }

    if (affectedIds.length > 0) {
      this.emit('accountsChanged', affectedIds[0]);
    }

    return {
      ok: true,
      action,
      affectedIds,
      skippedIds,
      accounts: this.listSummaries(),
    };
  }

  /**
   * 通过非绑定「首乌丹」商会定向交易，将同区服小号元宝或金币一键归集至指定大号。
   *
   * @param {object} [params] 归集参数
   * @param {string} params.mainAccountId 接收货币的大号 ID
   * @param {Array<string>} [params.altAccountIds] 指定归集的小号 ID 数组（省略时默认取同区服全部 alt 账号）
   * @param {'yuanbao' | 'gold'} [params.currency='yuanbao'] 归集货币类型（yuanbao=元宝，gold=金币/铜币）
   * @param {number} [params.reserveYuanbao=0] 元宝模式下每个小号保留的元宝数
   * @param {number} [params.reserveCopper=0] 金币模式下每个小号保留的铜币数
   * @returns {Promise<object>} 完整归集汇总结果
   */
  async transferYuanbao({
    mainAccountId,
    altAccountIds,
    currency,
    reserveYuanbao = 0,
    reserveCopper = 0,
  } = {}) {
    if (!mainAccountId || typeof mainAccountId !== 'string') {
      throw createHttpError(
        400,
        currency === 'gold'
          ? '请指定接收金币的大号 mainAccountId'
          : '请指定接收元宝的大号 mainAccountId',
      );
    }
    const mainSession = this.requireSession(mainAccountId);
    const lockKey = normalizeServerUrl(mainSession.config.serverUrl);
    if (this._yuanbaoTransferLocks.has(lockKey)) {
      throw createHttpError(409, '当前区服正在执行元宝/金币归集，请等待完成后重试');
    }
    if (this._itemTransferLocks.has(lockKey)) {
      throw createHttpError(409, '当前区服正在执行物品归集，请等待完成后重试');
    }

    this._yuanbaoTransferLocks.add(lockKey);
    try {
      const result = await executeYuanbaoTransfer({
        accountManager: this,
        normalizeServerUrl,
        mainAccountId,
        altAccountIds,
        currency,
        reserveYuanbao,
        reserveCopper,
        commandTimeoutMs: this.clientOptions?.yuanbaoCommandTimeoutMs,
        battleStopTimeoutMs: this.clientOptions?.yuanbaoBattleStopTimeoutMs,
        busyWaitTimeoutMs: this.clientOptions?.yuanbaoBusyWaitTimeoutMs,
      });
      this.emit('accountsChanged', mainAccountId);
      return result;
    } finally {
      this._yuanbaoTransferLocks.delete(lockKey);
    }
  }

  /**
   * 扫描同区服账号内存中的未绑定物品与未穿戴装备，返回物品归集只读预览。
   *
   * @param {object} [params] 预览参数
   * @param {string} [params.mainAccountId] 指定接收物品的目标账号 ID（省略时自动按优先级挑选）
   * @returns {object} 物品归集预览结果
   */
  previewItemTransfer({ mainAccountId } = {}) {
    return buildItemTransferPreview({
      accountManager: this,
      normalizeServerUrl,
      mainAccountId,
    });
  }

  /**
   * 通过 1 铜币商会定向交易，将同区服来源账号选中的未绑定物品与装备一键归集至目标账号（同区服互斥锁保护）。
   *
   * @param {object} [params] 归集参数
   * @param {string} params.mainAccountId 接收物品的目标账号 ID
   * @param {Array<object>} params.items 待归集物品请求列表
   * @returns {Promise<object>} 完整归集汇总结果
   */
  async transferItems({ mainAccountId, items } = {}) {
    if (!mainAccountId || typeof mainAccountId !== 'string' || !mainAccountId.trim()) {
      throw createHttpError(400, '请指定接收物品的目标账号 mainAccountId');
    }
    const cleanMainId = mainAccountId.trim();
    const mainSession = this.requireSession(cleanMainId);
    const lockKey = normalizeServerUrl(mainSession.config.serverUrl);
    if (this._yuanbaoTransferLocks.has(lockKey) || this._itemTransferLocks.has(lockKey)) {
      throw createHttpError(409, '当前区服正在执行商会归集任务，请等待完成后重试');
    }

    this._itemTransferLocks.add(lockKey);
    try {
      const result = await executeItemTransfer({
        accountManager: this,
        normalizeServerUrl,
        mainAccountId: cleanMainId,
        items,
        commandTimeoutMs:
          this.clientOptions?.itemTransferCommandTimeoutMs ??
          this.clientOptions?.yuanbaoCommandTimeoutMs,
        battleStopTimeoutMs:
          this.clientOptions?.itemTransferBattleStopTimeoutMs ??
          this.clientOptions?.yuanbaoBattleStopTimeoutMs,
        busyWaitTimeoutMs:
          this.clientOptions?.itemTransferBusyWaitTimeoutMs ??
          this.clientOptions?.yuanbaoBusyWaitTimeoutMs,
        onProgress: (progress) => this.emit('itemTransferProgress', progress),
      });
      this.emit('accountsChanged', cleanMainId);
      return result;
    } finally {
      this._itemTransferLocks.delete(lockKey);
    }
  }

  /**
   * 导出全矩阵编队与各账号策略配置备份包（可选是否包含敏感登录凭证）。
   *
   * @param {{ includeCredentials?: boolean }} [options] 导出选项
   * @returns {object} tl-cli-matrix 格式备份对象
   */
  exportMatrix({ includeCredentials = false } = {}) {
    const withCreds = Boolean(includeCredentials);
    const accounts = Array.from(this.sessions.values(), (session) => {
      const rec = session.toPersistedRecord();
      return {
        label: rec.label,
        roleTag: rec.roleTag,
        serverUrl: rec.serverUrl,
        authType: rec.authType,
        username: rec.username,
        ...(withCreds
          ? {
              password: rec.password || '',
              sessionToken: rec.sessionToken || '',
            }
          : {}),
        autoConnect: rec.autoConnect,
        autopilotEnabled: Boolean(session.config.autopilotEnabled || session.controller.enabled),
        yieldAutoResumeMinutes: rec.yieldAutoResumeMinutes,
        prefs: session.getPrefs(),
      };
    });

    return {
      format: 'tl-cli-matrix',
      version: 1,
      exportedAt: new Date().toISOString(),
      includeCredentials: withCreds,
      accounts,
    };
  }

  /**
   * 导入全矩阵配置备份包：按 (serverUrl + username) 智能合并更新已有账号或自动新建缺失账号。
   *
   * @param {{ bundle?: object, mode?: 'merge' | 'create_only' }} [params] 导入参数
   * @returns {{ ok: true, createdCount: number, updatedCount: number, skippedCount: number, skippedWithoutCredentials: Array<string>, updatedIds: Array<string>, accounts: Array<object> }}
   */
  importMatrix({ bundle, mode = 'merge' } = {}) {
    if (!bundle || typeof bundle !== 'object' || bundle.format !== 'tl-cli-matrix') {
      throw createHttpError(400, '无效的矩阵备份文件格式（需为 tl-cli-matrix）');
    }
    if (Number(bundle.version) > 1) {
      throw createHttpError(400, `不支持的矩阵备份版本：${bundle.version}`);
    }
    if (!Array.isArray(bundle.accounts)) {
      throw createHttpError(400, '矩阵备份缺少有效的 accounts 列表');
    }
    if (mode !== 'merge' && mode !== 'create_only') {
      throw createHttpError(400, 'mode 仅支持 merge 或 create_only');
    }

    const existingByKey = new Map();
    for (const session of this.sessions.values()) {
      const key = `${normalizeServerUrl(session.config.serverUrl)}::${session.config.username.trim()}`;
      if (!existingByKey.has(key)) {
        existingByKey.set(key, session);
      }
    }

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const skippedWithoutCredentials = [];
    const updatedIds = [];

    for (const entry of bundle.accounts) {
      if (!entry || typeof entry !== 'object') continue;
      const username = String(entry.username || '').trim();
      if (!username) continue;

      const serverUrl = normalizeServerUrl(entry.serverUrl);
      const matchKey = `${serverUrl}::${username}`;
      const existing = existingByKey.get(matchKey);

      if (existing) {
        if (mode === 'create_only') {
          skippedCount += 1;
          continue;
        }
        const patch = {
          label: String(entry.label || '').trim() || existing.config.label,
          roleTag: entry.roleTag === 'main' ? 'main' : 'alt',
          autoConnect: entry.autoConnect !== undefined ? Boolean(entry.autoConnect) : existing.config.autoConnect,
          ...(entry.autopilotEnabled !== undefined
            ? { autopilotEnabled: Boolean(entry.autopilotEnabled) }
            : {}),
          yieldAutoResumeMinutes:
            entry.yieldAutoResumeMinutes !== undefined
              ? Math.max(0, Number(entry.yieldAutoResumeMinutes) || 0)
              : existing.config.yieldAutoResumeMinutes,
        };
        const incomingAuth = entry.authType === 'session' ? 'session' : 'password';
        const incomingPassword = typeof entry.password === 'string' ? entry.password : '';
        const incomingToken = typeof entry.sessionToken === 'string' ? entry.sessionToken.trim() : '';
        if (incomingAuth === 'password' && incomingPassword) {
          patch.authType = 'password';
          patch.password = incomingPassword;
        } else if (incomingAuth === 'session' && incomingToken) {
          patch.authType = 'session';
          patch.sessionToken = incomingToken;
        }

        existing.updateAccountConfig(patch);
        if (entry.prefs && typeof entry.prefs === 'object') {
          existing.updateControllerConfig(entry.prefs, { preserveData: true });
        }
        updatedCount += 1;
        updatedIds.push(existing.config.id);
      } else {
        const authType = entry.authType === 'session' ? 'session' : 'password';
        const password = typeof entry.password === 'string' ? entry.password : '';
        const sessionToken = typeof entry.sessionToken === 'string' ? entry.sessionToken.trim() : '';

        if ((authType === 'password' && !password) || (authType === 'session' && !sessionToken)) {
          skippedWithoutCredentials.push(entry.label || username);
          continue;
        }

        const summary = this.createAccount({
          label: String(entry.label || '').trim() || username,
          roleTag: entry.roleTag === 'main' ? 'main' : 'alt',
          serverUrl,
          authType,
          username,
          password,
          sessionToken,
          autoConnect: Boolean(entry.autoConnect),
          autopilotEnabled: Boolean(entry.autopilotEnabled),
          yieldAutoResumeMinutes:
            entry.yieldAutoResumeMinutes !== undefined && entry.yieldAutoResumeMinutes !== null
              ? Math.max(0, Number(entry.yieldAutoResumeMinutes) || 0)
              : DEFAULT_YIELD_AUTO_RESUME_MINUTES,
        });
        const createdSession = this.getSession(summary.id);
        if (createdSession) {
          existingByKey.set(matchKey, createdSession);
          if (entry.prefs && typeof entry.prefs === 'object') {
            createdSession.updateControllerConfig(entry.prefs, { preserveData: true });
          }
          updatedIds.push(summary.id);
        }
        createdCount += 1;
      }
    }

    this.saveAccountsSync();
    this.emit('accountsChanged');
    return {
      ok: true,
      createdCount,
      updatedCount,
      skippedCount,
      skippedWithoutCredentials,
      updatedIds,
      accounts: this.listSummaries(),
    };
  }

  /**
   * 对所有标记 autoConnect=true 的账号发起错峰自动连接，供 CLI 启动时调用，避免多号同秒并发冲击网关触发限流。
   *
   * @param {{ staggerMs?: number }} [options] 错峰间隔选项
   * @returns {number} 调度启动连接的账号数量
   */
  startAutoConnect({ staggerMs = 1500 } = {}) {
    const delayStep = Math.max(0, Math.floor(Number(staggerMs) || 0));
    let count = 0;
    for (const session of this.sessions.values()) {
      if (!session.config.autoConnect) continue;
      const delay = count * delayStep;
      count += 1;
      if (delay === 0) {
        session.connect();
      } else {
        const timer = setTimeout(() => {
          this._autoConnectTimers.delete(timer);
          if (
            !this._shuttingDown &&
            this.sessions.get(session.config.id) === session &&
            session.config.autoConnect &&
            session.connectionState === 'disconnected'
          ) {
            session.connect();
          }
        }, delay);
        timer.unref?.();
        this._autoConnectTimers.add(timer);
      }
    }
    return count;
  }

  /**
   * 对全部运行中的账号无感热重载最新 tl-autopilot.user.js 运行时（不断开游戏 WebSocket）。
   *
   * @returns {Promise<{ total: number, reloadedCount: number, resumedCount: number }>} 热重载统计
   */
  async reloadAllRuntimes() {
    let reloadedCount = 0;
    let resumedCount = 0;
    for (const session of this.sessions.values()) {
      const res = await session.reloadRuntime();
      if (res?.reloaded) reloadedCount += 1;
      if (res?.resumedAutopilot) resumedCount += 1;
    }
    this.emit('accountsChanged');
    return {
      total: this.sessions.size,
      reloadedCount,
      resumedCount,
    };
  }

  /**
   * 获取全矩阵共享的游戏物品清单快照。
   *
   * @returns {object} 物品清单与分类计数
   */
  getItemCatalog() {
    for (const session of this.sessions.values()) {
      if (session.characterStore?.isLoaded) {
        this.itemCatalog.ingestFromCharacterStore(session.characterStore);
      }
    }
    return this.itemCatalog.getSnapshot();
  }

  /**
   * 主动拉取并同步最新游戏物品清单（游戏前端静态表 + 在线账号协议扫描）。
   *
   * @param {object} [options] 同步参数
   * @param {string} [options.accountId] 可选优先用于协议查询的账号 ID
   * @param {string} [options.serverUrl] 可选游戏服地址
   * @param {boolean} [options.skipFrontend=false] 是否跳过前端静态 bundle 提取
   * @returns {Promise<object>} 同步摘要与最新清单快照
   */
  async syncItemCatalog(options = {}) {
    return this.itemCatalog.sync({
      sessions: Array.from(this.sessions.values()),
      accountId: options.accountId || '',
      serverUrl: options.serverUrl || '',
      skipFrontend: Boolean(options.skipFrontend),
    });
  }

  /**
   * 获取指定账号的一键宝石合成只读预览（背包 3 级及以上宝石库存、合成符库存与商店单价）。
   *
   * @param {string} accountId 账号 ID
   * @param {object | null} [configOverrides=null] 可选临时配置覆盖
   * @returns {object} 预览数据
   */
  previewGemSynth(accountId, configOverrides = null) {
    const session = this.requireSession(accountId);
    return buildGemSynthPreview(session, configOverrides);
  }

  /**
   * 保存指定账号的一键宝石合成偏好配置并返回最新预览。
   *
   * @param {string} accountId 账号 ID
   * @param {object} rawConfig 配置对象
   * @returns {{ ok: boolean, config: object, preview: object }} 保存结果与最新预览
   */
  saveGemSynthConfig(accountId, rawConfig) {
    const session = this.requireSession(accountId);
    const config = session.saveGemSynthConfig(rawConfig || {});
    return {
      ok: true,
      config,
      preview: buildGemSynthPreview(session),
    };
  }

  /**
   * 获取指定账号的一键宝石合成累计历史记录与数学期望对比统计。
   *
   * @param {string} accountId 账号 ID
   * @returns {object} 历史统计视图
   */
  getGemSynthHistory(accountId) {
    const session = this.requireSession(accountId);
    return {
      ok: true,
      accountId: session.config.id,
      ...summarizeGemSynthHistory(session.getGemSynthHistory()),
    };
  }

  /**
   * 清空指定账号的一键宝石合成累计历史记录。
   *
   * @param {string} accountId 账号 ID
   * @returns {object} 清空后的历史统计视图
   */
  clearGemSynthHistory(accountId) {
    const session = this.requireSession(accountId);
    const empty = session.clearGemSynthHistory();
    return {
      ok: true,
      accountId: session.config.id,
      ...summarizeGemSynthHistory(empty),
    };
  }

  /**
   * 为指定账号执行背包高阶宝石一键最优合成（带单账号并发互斥锁）。
   *
   * @param {string} accountId 账号 ID
   * @param {object | null} [configOverrides=null] 可选配置覆盖
   * @returns {Promise<object>} 执行汇总结果与最新账号列表
   */
  async executeGemSynth(accountId, configOverrides = null) {
    const session = this.requireSession(accountId);
    if (this._gemSynthLocks.has(accountId)) {
      throw createHttpError(409, '该账号正在执行一键合成宝石，请等待当前任务完成');
    }
    this._gemSynthLocks.add(accountId);
    try {
      const result = await executeSmartGemSynth({
        session,
        configOverrides,
      });
      this.emit('accountsChanged');
      return {
        ...result,
        accounts: this.listSummaries(),
      };
    } finally {
      this._gemSynthLocks.delete(accountId);
    }
  }

  /**
   * 优雅关闭全部账号会话并同步落盘。
   */
  shutdown() {
    this._shuttingDown = true;
    this.recycle.stop();
    for (const timer of this._autoConnectTimers) {
      clearTimeout(timer);
    }
    this._autoConnectTimers.clear();
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.itemCatalog.flushSync();
    this.saveAccountsSync();
  }
}
