import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const DEFAULT_SERVER_URL = 'https://tl2.jayczee.top:11212';
const CHROME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * 默认战斗增量帧还原函数（与 tl2_shared.js rc() 和 TLPolicy.applyBattleDelta 保持一致）。
 *
 * @param {object | null} frame 上一完整战斗帧
 * @param {object} delta 增量帧数据包
 * @returns {object | null} 还原后的完整帧，校验不匹配时返回 null
 */
export function defaultApplyBattleDelta(frame, delta) {
  if (
    !frame ||
    !delta ||
    frame.sessionId !== delta.sessionId ||
    frame.sequence !== delta.base ||
    !Array.isArray(delta.changes)
  ) {
    return null;
  }
  const copied = new WeakSet();
  const applyPath = (node, pathKeys, index, value) => {
    if (index === pathKeys.length) return value;
    const key = pathKeys[index];
    if (
      !node ||
      typeof node !== 'object' ||
      !Object.prototype.hasOwnProperty.call(node, key) ||
      key === '__proto__'
    ) {
      throw new Error('战斗增量基准不匹配');
    }
    const next = copied.has(node) ? node : Array.isArray(node) ? node.slice() : { ...node };
    copied.add(next);
    next[key] = applyPath(next[key], pathKeys, index + 1, value);
    return next;
  };
  let nextFrame = frame;
  try {
    for (const [pathKeys, value] of delta.changes) {
      nextFrame = applyPath(nextFrame, pathKeys, 0, value);
    }
  } catch {
    return null;
  }
  return nextFrame.sequence === delta.sequence ? nextFrame : null;
}

/**
 * 面向 TLRuntime.Bridge 的轻量 WebSocket 适配器，桥接事件分发与底层 sendRaw 拦截。
 */
class BridgeSocketAdapter {
  /**
   * 创建桥接适配器实例。
   *
   * @param {GameClient} client 所属 GameClient 实例
   * @param {WebSocket} ws 底层主通道 WebSocket
   * @param {string} url 主通道连接地址
   */
  constructor(client, ws, url) {
    this._client = client;
    this._ws = ws;
    this.url = url;
    this._listeners = new Map();
    this._onmessage = null;
  }

  /**
   * 返回当前主通道连接状态（与浏览器 WebSocket.readyState 一致）。
   *
   * @returns {number} 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED
   */
  get readyState() {
    return this._ws?.readyState ?? 3;
  }

  /**
   * 获取 onmessage 属性，兼容 Bridge 内部 MarketPages.install() 包装。
   *
   * @returns {Function | null}
   */
  get onmessage() {
    return this._onmessage;
  }

  /**
   * 设置 onmessage 属性。
   *
   * @param {Function | null} fn 回调函数
   */
  set onmessage(fn) {
    this._onmessage = typeof fn === 'function' ? fn : null;
  }

  /**
   * 注册事件监听（open / message / close / error）。
   *
   * @param {string} type 事件名
   * @param {Function} fn 监听函数
   */
  addEventListener(type, fn) {
    if (typeof fn !== 'function') return;
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  /**
   * 移除事件监听。
   *
   * @param {string} type 事件名
   * @param {Function} fn 监听函数
   */
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  /**
   * 代理发送数据，交由 GameClient.sendRaw 自动注入 baseVersion / requestId。
   *
   * @param {string} data JSON 字符串数据
   */
  send(data) {
    this._client.sendRaw(data);
  }

  /**
   * 关闭底层主通道 WebSocket。
   *
   * @param {number} [code] 关闭状态码
   * @param {string} [reason] 关闭原因
   */
  close(code, reason) {
    this._ws?.close(code, reason);
  }

  /**
   * 向已注册的监听器派发事件。
   *
   * @param {string} type 事件类型
   * @param {object} event 事件负载
   */
  _dispatch(type, event) {
    const listeners = this._listeners.get(type);
    if (listeners) {
      for (const fn of [...listeners]) {
        try {
          fn(event);
        } catch {
          // 单个监听异常不影响其余处理
        }
      }
    }
  }
}

/**
 * 真实连接游戏服务端的纯无头三通道 WebSocket 客户端（主通道 + battle 子通道 + messages 子通道）。
 */
export class GameClient extends EventEmitter {
  /**
   * 创建游戏客户端实例。
   *
   * @param {object} options 配置项
   * @param {string} [options.serverUrl] 游戏服务端 HTTP/HTTPS 地址
   * @param {object} options.auth 登录凭证 { authType, username, password, sessionToken }
   * @param {import('./character-store.mjs').CharacterStore} options.characterStore 角色状态仓库
   * @param {Function} [options.applyBattleDelta] 战斗增量帧还原函数
   * @param {number} [options.reconnectBaseMs=3000] 断线重连初始退避毫秒
   * @param {number} [options.reconnectMaxMs=15000] 断线重连最大退避毫秒
   * @param {number} [options.connectTimeoutMs=15000] 建连超时毫秒
   * @param {number} [options.channelTimeoutMs=15000] 子通道握手超时毫秒
   */
  constructor({
    serverUrl = DEFAULT_SERVER_URL,
    auth = {},
    characterStore,
    applyBattleDelta = defaultApplyBattleDelta,
    reconnectBaseMs = 3000,
    reconnectMaxMs = 15000,
    connectTimeoutMs = 15000,
    channelTimeoutMs = 15000,
  }) {
    super();
    this.serverUrl = serverUrl || DEFAULT_SERVER_URL;
    this.auth = {
      authType: auth.authType === 'session' ? 'session' : 'password',
      username: auth.username || '',
      password: auth.password || '',
      sessionToken: auth.sessionToken || '',
    };
    this.characterStore = characterStore;
    this.applyBattleDelta = applyBattleDelta;
    this.reconnectBaseMs = reconnectBaseMs;
    this.reconnectMaxMs = reconnectMaxMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.channelTimeoutMs = channelTimeoutMs;

    this.ws = null;
    this.socketAdapter = null;
    this.channels = new Map();
    this.battleReady = false;
    this.messagesReadyBefore = false;
    this.receivedRoleVersion = 0;
    this.localRoleId = undefined;

    this.connectionState = 'disconnected';
    this.connectionError = '';
    this._manualMode = 'disconnected';
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._reconnectAttempts = 0;
    this._disposed = false;

    this.battleState = this._createEmptyBattleState();
  }

  /**
   * 构造空闲态战斗状态对象。
   *
   * @returns {object} 空闲战斗状态
   */
  _createEmptyBattleState() {
    return {
      stage: 'idle',
      player: null,
      pet: null,
      party: [],
      monsterSlots: [],
      sessionId: null,
      sequence: -1,
    };
  }

  /**
   * 判断主通道是否处于打开状态。
   *
   * @returns {boolean} 是否已建连
   */
  get isConnected() {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  /**
   * 更新服务端地址或认证凭证（不主动重连，由调用方决定是否触发重连）。
   *
   * @param {object} patch 更新字段 { serverUrl, auth }
   */
  updateCredentials({ serverUrl, auth } = {}) {
    if (serverUrl) this.serverUrl = serverUrl;
    if (auth) {
      this.auth = {
        ...this.auth,
        ...auth,
      };
    }
  }

  /**
   * 解析目标 WebSocket 连接地址与请求头。
   *
   * @param {string} paramName 查询参数名（multi 或 lane）
   * @param {string} paramValue 查询参数值
   * @returns {{ url: string, headers: object }} WS 地址与请求头
   */
  _buildWsEndpoint(paramName, paramValue) {
    const parsed = new URL(this.serverUrl);
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = new URL(`${wsProto}//${parsed.host}/ws`);
    wsUrl.searchParams.set(paramName, paramValue);
    return {
      url: wsUrl.toString(),
      headers: {
        Origin: parsed.origin,
        'User-Agent': CHROME_USER_AGENT,
      },
    };
  }

  /**
   * 更新连接状态并对外广播 stateChange 事件。
   *
   * @param {string} nextState 新连接状态
   * @param {string} [errorText] 状态说明或错误信息
   */
  _setState(nextState, errorText = this.connectionError) {
    const changed = this.connectionState !== nextState || this.connectionError !== errorText;
    this.connectionState = nextState;
    this.connectionError = errorText;
    if (changed) {
      this.emit('stateChange', {
        connectionState: this.connectionState,
        connectionError: this.connectionError,
      });
    }
  }

  /**
   * 启动主通道连接并进入登录握手流程。
   */
  connect() {
    if (this._disposed) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this._clearTimers();
    this._manualMode = null;
    this._setState('connecting', '');

    let endpoint;
    try {
      endpoint = this._buildWsEndpoint('multi', '1');
    } catch (error) {
      this._setState('auth_failed', `服务端地址无效：${error.message}`);
      return;
    }

    const ws = new WebSocket(endpoint.url, { headers: endpoint.headers });
    this.ws = ws;
    const adapter = new BridgeSocketAdapter(this, ws, endpoint.url);
    this.socketAdapter = adapter;

    this._connectTimer = setTimeout(() => {
      if (this.ws === ws && ws.readyState !== WebSocket.OPEN) {
        try {
          ws.close();
        } catch {
          // 忽略超时关闭异常
        }
      }
    }, this.connectTimeoutMs);
    this._connectTimer.unref?.();

    ws.on('open', () => {
      if (this.ws !== ws) return;
      if (this._connectTimer) {
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
      }
      this._reconnectAttempts = 0;
      this.emit('socketOpen', adapter);
      adapter._dispatch('open', {});
      this._sendLogin();
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      let packet;
      try {
        packet = JSON.parse(text);
      } catch {
        return;
      }
      if (!packet || typeof packet.type !== 'string') return;
      this._handleMainPacket(ws, packet);
    });

    ws.on('error', (error) => {
      if (this.ws !== ws) return;
      this.connectionError = error?.message || '连接失败';
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf || '');
      this._handleMainClose(ws, adapter, code, reason);
    });
  }

  /**
   * 按登录模式发送 LOGIN 握手包：密码模式仅发送账密避免旧 token 失效拒登，Session 模式发送 sessionToken。
   */
  _sendLogin() {
    const isSession = this.auth.authType === 'session';
    const payload = {
      username: this.auth.username,
      password: isSession ? '' : (this.auth.password || ''),
    };
    if (isSession && this.auth.sessionToken) {
      payload.sessionToken = this.auth.sessionToken;
    }
    this.send('LOGIN', payload);
  }

  /**
   * 处理主通道收到的协议数据包。
   *
   * @param {WebSocket} mainWs 主通道 socket
   * @param {object} packet 已解析数据包
   */
  _handleMainPacket(mainWs, packet) {
    if (packet.type === 'CHANNELS_AVAILABLE') {
      for (const lane of ['battle', 'messages']) {
        if (this.channels.has(lane)) continue;
        const entry = { attempts: 0, socket: null, timer: null };
        this.channels.set(lane, entry);
        this._requestChannel(lane, entry);
      }
      return;
    }

    if (packet.type === 'CHANNEL_TICKET') {
      if (packet.data) this._bindChannel(mainWs, packet.data);
      return;
    }

    if (packet.type === 'ENTER_GAME_RESPONSE' && packet.success && packet.data?.role?.id != null) {
      this.localRoleId = String(packet.data.role.id);
    }

    if (packet.type !== 'COMBAT_STATE' || !this.battleReady) {
      this._deliver(packet);
    }
  }

  /**
   * 向主通道请求指定子通道票据（battle / messages）。
   *
   * @param {string} lane 子通道名称
   * @param {object} entry 子通道状态项
   */
  _requestChannel(lane, entry) {
    if (this.channels.get(lane) !== entry || entry.socket || !this.isConnected) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this._requestChannel(lane, entry), this.channelTimeoutMs);
    entry.timer.unref?.();
    this.send('CHANNEL_TICKET', { lane });
  }

  /**
   * 收到 CHANNEL_TICKET 后建立对应子通道 WebSocket 并完成 CHANNEL_BIND 握手。
   *
   * @param {WebSocket} mainWs 关联的主通道 socket
   * @param {{ lane: string, primary: string, key: string }} ticket 通道票据
   */
  _bindChannel(mainWs, ticket) {
    const { lane, primary, key } = ticket;
    const entry = this.channels.get(lane);
    if (!entry || entry.socket || this.ws !== mainWs) return;

    const endpoint = this._buildWsEndpoint('lane', lane);
    const laneWs = new WebSocket(endpoint.url, { headers: endpoint.headers });
    entry.socket = laneWs;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      try {
        laneWs.close();
      } catch {
        // 忽略超时关闭异常
      }
    }, this.channelTimeoutMs);
    entry.timer.unref?.();

    const isActive = () => this.ws === mainWs && this.channels.get(lane)?.socket === laneWs;
    let currentFrame = null;

    laneWs.on('open', () => {
      if (!isActive()) return;
      laneWs.send(JSON.stringify({ type: 'CHANNEL_BIND', payload: { primary, key } }));
    });

    laneWs.on('message', (raw) => {
      if (!isActive()) return;
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      try {
        let packet = JSON.parse(text);
        if (packet.type === 'CHANNEL_READY') {
          clearTimeout(entry.timer);
          entry.timer = null;
          entry.attempts = 0;
          if (lane === 'battle') {
            this.battleReady = true;
            this.send('COMBAT_SYNC', {});
          } else {
            if (this.messagesReadyBefore) {
              this.send('CHAT_HISTORY', {});
              this.send('SYSTEM_HISTORY', {});
            }
            this.messagesReadyBefore = true;
          }
          return;
        }

        if (lane === 'battle') {
          if (packet.type === 'BATTLE_DELTA') {
            const restored = this.applyBattleDelta(currentFrame, packet.data);
            if (!restored) {
              throw new Error('战斗增量状态需要重新同步');
            }
            packet = { ...packet, type: 'COMBAT_STATE', data: restored };
          }
          if (packet.type !== 'COMBAT_STATE') return;
          currentFrame = packet.data;
          this._deliver(packet);
          if (laneWs.readyState === WebSocket.OPEN) {
            laneWs.send(
              JSON.stringify({
                type: 'BATTLE_ACK',
                payload: {
                  sessionId: currentFrame.sessionId,
                  sequence: currentFrame.sequence,
                },
              }),
            );
          }
        } else {
          this._deliver(packet);
        }
      } catch {
        try {
          laneWs.close();
        } catch {
          // 忽略异常关闭错误
        }
      }
    });

    laneWs.on('error', () => {
      // 交由 close 事件统一触发子通道退避重连
    });

    laneWs.on('close', () => {
      if (!isActive()) return;
      entry.socket = null;
      clearTimeout(entry.timer);
      entry.timer = null;
      if (lane === 'battle') {
        this.battleReady = false;
      }
      const delay = Math.min(10000, 500 * 2 ** Math.min(5, entry.attempts++));
      entry.timer = setTimeout(() => this._requestChannel(lane, entry), delay);
      entry.timer.unref?.();
    });
  }

  /**
   * 统一投递主/子通道协议包：同步 CharacterStore、更新战斗状态并转发给 Bridge 适配器。
   *
   * @param {object} packet 协议包对象
   */
  _deliver(packet) {
    let delivered = packet;

    // 秦皇地宫组队模式：提取本角色对应的 player / pet 视图
    if (delivered.type === 'COMBAT_STATE' && delivered.data?.partyMembers?.length) {
      const own = delivered.data.partyMembers.find(
        (member) => String(member.roleId) === this.localRoleId,
      );
      if (!own) return;
      delivered = {
        ...delivered,
        data: {
          ...delivered.data,
          player: own.player,
          pet: own.pet ?? null,
        },
      };
    }

    const ver = delivered.data?.roleInfo?.viewVersion ?? delivered.data?.viewVersion;
    if (delivered.success && typeof ver === 'number') {
      this.receivedRoleVersion = Math.max(this.receivedRoleVersion, ver);
    }

    this._applyProtocolSideEffects(delivered);

    if (this.socketAdapter) {
      this.socketAdapter._dispatch('message', { data: JSON.stringify(delivered) });
    }
    this.emit('packet', delivered);
  }

  /**
   * 执行各类服务端推送对 CharacterStore 与登录/战斗生命周期的同步副作用。
   *
   * @param {object} packet 已标准化的协议包
   */
  _applyProtocolSideEffects(packet) {
    const { type, success, data, message } = packet;
    const store = this.characterStore;

    switch (type) {
      case 'LOGIN_RESPONSE': {
        if (!success) {
          this._handleAuthFailure(message || '登录认证失败');
          return;
        }
        if (data?.sessionToken) {
          this.auth.sessionToken = data.sessionToken;
          this.emit('sessionTokenUpdated', data.sessionToken);
        }
        if (data?.status === 'NO_ROLE') {
          this._handleAuthFailure('该账号尚未创建角色');
          return;
        }
        this.send('ENTER_GAME', {});
        return;
      }

      case 'LOGIN_FAILED': {
        this._handleAuthFailure(message || '登录认证失败');
        return;
      }

      case 'ENTER_GAME_RESPONSE': {
        if (success && data?.role?.id != null) {
          this.localRoleId = String(data.role.id);
          store.setCharacterData(data);
          this.send('GET_ARTIFACT_SKILLS', {});
          this._setState('online', '');
          this.emit('online', data);
        }
        return;
      }

      case 'GET_ARTIFACT_SKILLS_RESPONSE': {
        if (success && data) {
          store.setArtifactSkillConfigs(data);
          this.emit('staticUpdated');
        }
        return;
      }

      case 'COMBAT_POWER_UPDATE': {
        if (success && data && store.role && Number(data.roleId) === Number(store.role.id)) {
          store.updateCombatPower(data.combatPower);
        }
        return;
      }

      case 'INVENTORY_UPDATED': {
        if (success && data?.role && store.role && Number(data.role.id) === Number(store.role.id)) {
          store.setCharacterData(data);
        }
        return;
      }

      case 'ROLE_SYNC_RESPONSE': {
        if (success && data) {
          store.setCharacterData(data);
        }
        return;
      }

      case 'ENTER_MAP_RESPONSE': {
        if (success && data) {
          store.mergeMaps([data]);
          if (store.role) store.role.mapId = data.id;
        }
        return;
      }

      case 'SHOP_SELL_RESPONSE': {
        if (success && data) {
          if (data.removedEquipment) {
            if (!store.applySale(data)) {
              this.send('ROLE_SYNC', {});
            }
          } else if (data.role) {
            store.setCharacterData(data);
          }
        }
        return;
      }

      case 'GEM_WORKSHOP_RESPONSE':
      case 'GEM_TRANSFER_RESPONSE': {
        if (data) store.setCharacterData(data);
        return;
      }

      case 'MARKET_RESPONSE': {
        if (
          success &&
          data?.roleInfo?.role &&
          (!store.role || Number(data.roleInfo.role.id) === Number(store.role.id))
        ) {
          store.setCharacterData(data.roleInfo);
        }
        return;
      }

      case 'EQUIP_ITEM_RESPONSE': {
        if (success && data) {
          if (Array.isArray(data)) store.updateEquipments(data);
          else if (data.role) store.setCharacterData(data);
        }
        return;
      }

      case 'COMBAT_REWARD': {
        if (success && data?.roleInfo) {
          store.setCharacterData(data.roleInfo);
        }
        return;
      }

      case 'USE_ITEM_RESPONSE': {
        if (!success) {
          store.clearPotionRequests();
        } else if (data?.roleInfo) {
          store.setCharacterData(data.roleInfo);
        }
        return;
      }

      case 'ARTIFACT_ADVANCE_RESPONSE':
      case 'WAREHOUSE_DEPOSIT_RESPONSE':
      case 'WAREHOUSE_WITHDRAW_RESPONSE':
      case 'SET_EQUIPMENT_LOCK_RESPONSE': {
        if (success && data?.role) {
          store.setCharacterData(data);
        }
        return;
      }

      case 'ERROR': {
        store.clearPotionRequests();
        return;
      }

      case 'SYSTEM_MSG': {
        if (data?.notificationId) {
          this.send('PET_COMMAND', {
            action: 'ackNotification',
            notificationId: data.notificationId,
          });
        }
        return;
      }

      case 'COMBAT_STATE': {
        if (data) {
          this._updateBattleState(data);
        }
        return;
      }

      default:
        return;
    }
  }

  /**
   * 更新客户端维护的战斗态快照。
   *
   * @param {object} data COMBAT_STATE 数据体
   */
  _updateBattleState(data) {
    if (
      data.sessionId != null &&
      data.sessionId === this.battleState.sessionId &&
      typeof data.sequence === 'number' &&
      data.sequence <= this.battleState.sequence
    ) {
      return;
    }
    this.battleState = {
      stage: data.stage || 'idle',
      player: data.player || null,
      pet: data.pet ?? null,
      party: Array.isArray(data.partyMembers) ? data.partyMembers : [],
      monsterSlots: Array.isArray(data.monsterSlots) ? data.monsterSlots : [],
      sessionId: data.sessionId ?? null,
      sequence: typeof data.sequence === 'number' ? data.sequence : -1,
    };
    this.emit('battleState', this.battleState);
  }

  /**
   * 标记登录认证失败，立即断开连接并不再自动重连。
   *
   * @param {string} reason 失败原因
   */
  _handleAuthFailure(reason) {
    this._clearTimers();
    this._manualMode = 'auth_failed';
    this._setState('auth_failed', reason);
    this._closeChannels();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, 'auth_failed');
      } catch {
        // 忽略关闭异常
      }
    }
    this.emit('authFailed', reason);
  }

  /**
   * 处理主通道关闭事件，按 close code 决定进入让位态、停止态或指数退避重连。
   *
   * @param {WebSocket} ws 关闭的主通道 socket
   * @param {BridgeSocketAdapter} adapter 对应适配器
   * @param {number} code WebSocket 关闭状态码
   * @param {string} reason 关闭文本原因
   */
  _handleMainClose(ws, adapter, code, reason) {
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
    this._closeChannels();
    this.ws = null;
    this.battleState = this._createEmptyBattleState();
    adapter._dispatch('close', { code, reason });

    if (this._disposed) {
      this._setState('disconnected', '');
      return;
    }

    if (this._manualMode === 'disconnected') {
      this._setState('disconnected', '');
      return;
    }
    if (this._manualMode === 'yielded') {
      this._setState('yielded', this.connectionError || '已手动让位给浏览器端');
      return;
    }
    if (this._manualMode === 'auth_failed' || this.connectionState === 'auth_failed') {
      return;
    }

    if (code === 4001) {
      this._manualMode = 'yielded';
      const msg = '检测到账号在其他位置登录或会话已变更，已自动让位暂停';
      this._setState('yielded', msg);
      this.emit('revoked', { code, reason: msg });
      return;
    }

    const msg =
      code === 4002
        ? '游戏服务端发布更新，等待自动重连'
        : reason || `连接断开（code=${code}），等待自动重连`;
    this._setState('reconnecting', msg);
    this._scheduleReconnect();
  }

  /**
   * 调度指数退避重连（3s ~ 15s）。
   */
  _scheduleReconnect() {
    if (this._disposed || this._manualMode || this._reconnectTimer) return;
    const delay = Math.min(
      this.reconnectMaxMs,
      Math.round(this.reconnectBaseMs * Math.pow(1.5, this._reconnectAttempts)),
    );
    this._reconnectAttempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._disposed && !this._manualMode) {
        this.connect();
      }
    }, delay);
    this._reconnectTimer.unref?.();
  }

  /**
   * 关闭全部子通道并重置版本与就绪标志。
   */
  _closeChannels() {
    const entries = [...this.channels.values()];
    this.channels.clear();
    this.battleReady = false;
    this.messagesReadyBefore = false;
    this.receivedRoleVersion = 0;
    this.localRoleId = undefined;
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.socket) {
        try {
          entry.socket.close();
        } catch {
          // 忽略子通道关闭异常
        }
      }
    }
  }

  /**
   * 清理建连与重连定时器。
   */
  _clearTimers() {
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  /**
   * 发送结构化协议消息。
   *
   * @param {string} type 消息类型
   * @param {object} [payload={}] 消息负载
   * @returns {boolean} 是否成功写入主通道
   */
  send(type, payload = {}) {
    return this.sendRaw(JSON.stringify({ type, payload }));
  }

  /**
   * 发送原始 JSON 字符串；在多通道已就绪时自动为 SHOP_SELL / SHOP_SELL_BATCH 注入 requestId 与 baseVersion。
   *
   * @param {string} data 原始待发送数据
   * @returns {boolean} 是否成功发送
   */
  sendRaw(data) {
    if (!this.isConnected) return false;
    let outgoing = data;
    if (typeof data === 'string' && this.channels.size > 0) {
      try {
        const parsed = JSON.parse(data);
        if (parsed && (parsed.type === 'SHOP_SELL' || parsed.type === 'SHOP_SELL_BATCH')) {
          const payload =
            parsed.payload && typeof parsed.payload === 'object' ? { ...parsed.payload } : {};
          payload.requestId ??= crypto.randomUUID();
          payload.baseVersion = this.characterStore.viewVersion || this.receivedRoleVersion;
          outgoing = JSON.stringify({ ...parsed, payload });
        }
      } catch {
        // 非 JSON 数据直接透传
      }
    }
    this.ws.send(outgoing);
    return true;
  }

  /**
   * 主动断开普通连接（不触发自动重连）。
   */
  disconnect() {
    this._clearTimers();
    this._manualMode = 'disconnected';
    this._closeChannels();
    const ws = this.ws;
    const adapter = this.socketAdapter;
    this.ws = null;
    this.battleState = this._createEmptyBattleState();
    if (ws) {
      try {
        ws.close(1000, 'manual_disconnect');
      } catch {
        // 忽略关闭异常
      }
      adapter?._dispatch('close', { code: 1000, reason: 'manual_disconnect' });
    }
    this._setState('disconnected', '');
  }

  /**
   * 主动让位给浏览器端：若处于战斗中先发 COMBAT_STOP，随即关闭连接并进入 yielded 态。
   *
   * @param {string} [reason='已手动让位给浏览器端'] 让位原因文案
   */
  yield(reason = '已手动让位给浏览器端') {
    this._clearTimers();
    this._manualMode = 'yielded';
    if (this.isConnected && this.battleState.stage !== 'idle') {
      try {
        this.send('COMBAT_STOP', {});
      } catch {
        // 发送停战失败时继续安全断连
      }
    }
    this._closeChannels();
    const ws = this.ws;
    const adapter = this.socketAdapter;
    this.ws = null;
    this.battleState = this._createEmptyBattleState();
    if (ws) {
      try {
        ws.close(1000, 'manual_yield');
      } catch {
        // 忽略关闭异常
      }
      adapter?._dispatch('close', { code: 1000, reason: 'manual_yield' });
    }
    this._setState('yielded', reason);
  }

  /**
   * 供 Bridge.battle() 读取当前战斗快照。
   *
   * @returns {{ stage: string, player: object | null, party: Array<object>, vm: null }} 战斗状态
   */
  getBattleState() {
    return {
      stage: this.battleState.stage || 'idle',
      player: this.battleState.player || null,
      party: Array.isArray(this.battleState.party) ? this.battleState.party : [],
      vm: null,
    };
  }

  /**
   * 供 Bridge.setBattle(start) 启停战斗。
   *
   * @param {boolean} start true 表示开始战斗，false 表示停止战斗
   * @returns {boolean} 是否成功触发指令
   */
  setBattle(start) {
    const running = this.battleState.stage !== 'idle';
    if (!start) {
      if (running && this.isConnected) {
        return this.send('COMBAT_STOP', {});
      }
      return true;
    }
    if (running) return true;
    if (!this.isConnected) return false;
    const role = this.characterStore.role;
    const currentMap = this.characterStore.maps.find(
      (m) => Number(m.id) === Number(role?.mapId),
    );
    if (currentMap && currentMap.mapType === 1) {
      return false;
    }
    return this.send('COMBAT_START', { mapId: role?.mapId });
  }

  /**
   * 销毁客户端并释放所有网络与定时器资源。
   */
  dispose() {
    this._disposed = true;
    this.disconnect();
    this.removeAllListeners();
  }
}
