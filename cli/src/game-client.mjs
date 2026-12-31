import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

const DEFAULT_SERVER_URL = 'https://gjtl.jayczee.top';
const CHROME_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** 明确的永久性凭证失效关键词（命中时停止盲目重试，提示用户修改密码或更新 SessionToken） */
const PERMANENT_AUTH_ERROR_RE =
  /密码错误|账号不存在|用户不存在|用户名或密码|封禁|冻结|禁用|已失效|过期|无效的?会话|无效的?凭证|无效的?token|session.*(invalid|expired)|invalid.*(token|credential|password)|unauthoriz|no_role|未创建角色/i;

/** 明确的临时性服务端故障关键词（服务器重启/维护/限流/超时等，应退避重连而非锁死 auth_failed） */
const TRANSIENT_LOGIN_ERROR_RE =
  /维护|重启|繁忙|超时|频繁|稍后|不可用|连接失败|内部错误|数据库|网络|timeout|busy|too many|rate|restart|mainten|unavailable|internal/i;

/**
 * 判定 LOGIN_RESPONSE / LOGIN_FAILED 报错是否属于可自动退避重试的临时性故障。
 *
 * @param {string} authType 认证方式（password 或 session）
 * @param {string} reason 服务端返回的错误文案
 * @returns {boolean} true 表示应自动退避重试，false 表示永久认证失效
 */
export function isTransientLoginError(authType, reason) {
  const text = String(reason || '').trim();
  if (!text) return authType === 'password';
  if (PERMANENT_AUTH_ERROR_RE.test(text)) return false;
  if (TRANSIENT_LOGIN_ERROR_RE.test(text)) return true;
  return false;
}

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
   * 清理旧 VM 运行时挂载在适配器上的监听器与 send/onmessage 包装（供脚本热重载或全量导入重建 VM 时调用）。
   */
  resetHooks() {
    this._listeners.clear();
    if (Object.prototype.hasOwnProperty.call(this, 'onmessage')) {
      delete this.onmessage;
    }
    this._onmessage = null;
    if (Object.prototype.hasOwnProperty.call(this, 'send')) {
      delete this.send;
    }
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
   * @param {number} [options.reconnectBaseMs=4000] 断线重连初始退避毫秒
   * @param {number} [options.reconnectMaxMs=60000] 断线重连最大退避毫秒
   * @param {number} [options.connectTimeoutMs=30000] TCP/WS 建连超时毫秒
   * @param {number} [options.loginTimeoutMs=60000] 建连后等待 ENTER_GAME_RESPONSE 登录握手超时毫秒
   * @param {number} [options.channelTimeoutMs=30000] 子通道握手超时毫秒
   * @param {number} [options.heartbeatIntervalMs=30000] WS 协议层 Ping 心跳检测周期毫秒（0 表示禁用）
   * @param {number} [options.heartbeatTimeoutMs=30000] Ping 后等待 Pong/消息响应的超时毫秒
   * @param {((serverUrl: string, minDelayMs: number) => number) | null} [options.acquireReconnectSlot=null] 可选同区服重连错峰延迟分配器
   */
  constructor({
    serverUrl = DEFAULT_SERVER_URL,
    auth = {},
    characterStore,
    applyBattleDelta = defaultApplyBattleDelta,
    reconnectBaseMs = 4000,
    reconnectMaxMs = 60000,
    connectTimeoutMs = 30000,
    loginTimeoutMs = 60000,
    channelTimeoutMs = 30000,
    heartbeatIntervalMs = 30000,
    heartbeatTimeoutMs = 30000,
    acquireReconnectSlot = null,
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
    this.loginTimeoutMs = loginTimeoutMs;
    this.channelTimeoutMs = channelTimeoutMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.acquireReconnectSlot =
      typeof acquireReconnectSlot === 'function' ? acquireReconnectSlot : null;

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
    this._handshakeTimer = null;
    this._heartbeatTimer = null;
    this._heartbeatTimeoutTimer = null;
    this._lastActivityAt = 0;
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
          ws.terminate();
        } catch {
          // 忽略超时强制断开异常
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
      this._lastActivityAt = Date.now();
      this._startHandshakeTimer(ws);
      this._startHeartbeat(ws);
      this.emit('socketOpen', adapter);
      adapter._dispatch('open', {});
      this._sendLogin();
    });

    ws.on('pong', () => {
      if (this.ws !== ws) return;
      this._markActivity();
    });

    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      this._markActivity();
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

    if (packet.type === 'ENTER_GAME_RESPONSE' && packet.success !== false && packet.data?.role?.id != null) {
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
    if (delivered && typeof delivered === 'object' && delivered.success === undefined) {
      const isFailureType =
        delivered.type === 'ERROR' ||
        delivered.type === 'LOGIN_FAILED' ||
        delivered.type === 'COMBAT_ERROR' ||
        delivered.type === 'ACCOUNT_REVOKED';
      delivered = { ...delivered, success: !isFailureType };
    }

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

    const snapshotVer = delivered.data?.roleInfo?.viewVersion ?? delivered.data?.viewVersion;
    if (delivered.success !== false && typeof snapshotVer === 'number') {
      this.receivedRoleVersion = Math.max(this.receivedRoleVersion, snapshotVer);
    }

    const effectResult = this._applyProtocolSideEffects(delivered) || {};

    // 仅当新版服务端 COMBAT_REWARD 的 rewardDelta 实际通过版本校验并应用后，才更新版本号并向桥接层注入轻量 roleInfo
    if (effectResult.rewardApplied && this.characterStore.role) {
      this.receivedRoleVersion = Math.max(
        this.receivedRoleVersion,
        this.characterStore.viewVersion,
      );
      delivered = {
        ...delivered,
        data: {
          ...delivered.data,
          roleInfo: {
            role: { ...this.characterStore.role },
            viewVersion: this.characterStore.viewVersion,
          },
        },
      };
    }

    if (!effectResult.suppressAdapterMessage && this.socketAdapter) {
      this.socketAdapter._dispatch('message', { data: JSON.stringify(delivered) });
    }
    this.emit('packet', delivered);
  }

  /**
   * 从协议回包 data 中提取顶层或嵌套 `roleInfo` 的自身角色快照并同步至 CharacterStore。
   *
   * @param {unknown} data 协议包 data 字段
   * @param {{ allowTopLevelRole?: boolean }} [options] 提取选项（活动/账号/珍兽类响应仅读取嵌套 roleInfo）
   * @returns {boolean} 是否成功匹配并应用了自身角色快照
   */
  _syncCharacterSnapshotFromData(data, { allowTopLevelRole = true } = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const store = this.characterStore;
    const snapshot = data.roleInfo?.role
      ? data.roleInfo
      : allowTopLevelRole && data.role
        ? data
        : null;
    if (!snapshot?.role) return false;
    if (
      store.role?.id != null &&
      snapshot.role.id != null &&
      String(snapshot.role.id) !== String(store.role.id)
    ) {
      return false;
    }
    store.setCharacterData(snapshot);
    return true;
  }

  /**
   * 执行各类服务端推送对 CharacterStore 与登录/战斗生命周期的同步副作用。
   *
   * @param {object} packet 已标准化的协议包
   * @returns {{ rewardApplied?: boolean, suppressAdapterMessage?: boolean } | void} 副作用控制标记
   */
  _applyProtocolSideEffects(packet) {
    const { type, success, data, message } = packet;
    const ok = success !== false;
    const store = this.characterStore;

    switch (type) {
      case 'LOGIN_RESPONSE':
      case 'RECONNECT_RESPONSE': {
        if (!ok) {
          this._handleLoginRejection(message || '登录认证失败');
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
        this.send('ENTER_GAME', type === 'RECONNECT_RESPONSE' ? { isReconnect: true } : {});
        return;
      }

      case 'LOGIN_FAILED': {
        this._handleLoginRejection(message || '登录认证失败');
        return;
      }

      case 'ACCOUNT_REVOKED': {
        this._clearTimers();
        this._manualMode = 'yielded';
        const msg = '检测到账号在其他位置登录或会话已变更，已自动让位暂停';
        this._closeChannels();
        const ws = this.ws;
        const adapter = this.socketAdapter;
        this.ws = null;
        this.battleState = this._createEmptyBattleState();
        if (ws) {
          try {
            ws.close(1000, 'account_revoked');
          } catch {
            // 忽略关闭异常
          }
        }
        adapter?._dispatch('close', { code: 4001, reason: msg });
        this._setState('yielded', msg);
        this.emit('revoked', { code: 4001, reason: msg });
        return { suppressAdapterMessage: true };
      }

      case 'ENTER_GAME_RESPONSE': {
        if (ok && data?.role?.id != null) {
          this._clearHandshakeTimer();
          this._reconnectAttempts = 0;
          this.localRoleId = String(data.role.id);
          store.setCharacterData(data);
          this.send('GET_ARTIFACT_SKILLS', {});
          this._setState('online', '');
          this.emit('online', data);
        } else if (success === false) {
          this._handleLoginRejection(message || '进入角色失败');
        }
        return;
      }

      case 'GET_ARTIFACT_SKILLS_RESPONSE': {
        if (ok && data) {
          store.setArtifactSkillConfigs(data);
          this.emit('staticUpdated');
        }
        return;
      }

      case 'GET_DISPLAY_DATA_RESPONSE': {
        if (ok && data && typeof data === 'object') {
          const prevEquipCount = store.allEquipTemplates.size;
          const prevSetCount = store.equipSets.length;
          const prevArtifactCount = store.artifactSkillConfigs.size;
          const prevShopCount = store.shopStore.items.length;
          let shopMerged = false;
          let mapMerged = false;

          store.mergeDisplayData(data);
          if (data.scope === 'map' && data.map && typeof data.map === 'object') {
            const existingMap = store.maps.find((m) => Number(m.id) === Number(data.map.id));
            store.mergeMaps([
              {
                ...(existingMap || {}),
                ...data.map,
                detailLoaded: data.map.detailLoaded ?? true,
              },
            ]);
            mapMerged = true;
          }
          if (data.scope === 'warehouse' && data.warehouse && typeof data.warehouse === 'object') {
            store.setWarehouseData(data.warehouse);
          }
          if (
            data.scope === 'shop' &&
            Array.isArray(data.shopItems) &&
            data.shopItems.length > 0
          ) {
            const mergedById = new Map();
            for (const item of store.shopStore.items) {
              if (item && item.id != null) mergedById.set(String(item.id), item);
            }
            for (const item of data.shopItems) {
              if (item && item.id != null) mergedById.set(String(item.id), item);
            }
            store.shopStore.setShopItems([...mergedById.values()]);
            shopMerged = true;
          }
          if (
            mapMerged ||
            shopMerged ||
            store.allEquipTemplates.size !== prevEquipCount ||
            store.equipSets.length !== prevSetCount ||
            store.artifactSkillConfigs.size !== prevArtifactCount ||
            store.shopStore.items.length !== prevShopCount
          ) {
            this.emit('staticUpdated');
          }
        }
        return;
      }

      case 'GET_SHOP_LIST_RESPONSE': {
        const list = Array.isArray(data) ? data : Array.isArray(data?.shopItems) ? data.shopItems : null;
        if (ok && list && list.length > 0) {
          store.shopStore.setShopItems(list);
          this.emit('staticUpdated');
        }
        return;
      }

      case 'COMBAT_POWER_UPDATE': {
        if (ok && data && store.role && String(data.roleId) === String(store.role.id)) {
          store.updateCombatPower(data.combatPower);
        }
        return;
      }

      case 'INVENTORY_UPDATED':
      case 'ROLE_SYNC_RESPONSE': {
        if (ok && data) {
          this._syncCharacterSnapshotFromData(data);
        }
        return;
      }

      case 'ENTER_MAP_RESPONSE': {
        if (ok && data) {
          store.mergeMaps([data]);
          if (store.role) store.role.mapId = data.id;
        }
        return;
      }

      case 'SHOP_SELL_RESPONSE': {
        if (ok && data) {
          if (data.removedEquipment) {
            if (!store.applySale(data)) {
              this.send('ROLE_SYNC', {});
            }
          } else {
            this._syncCharacterSnapshotFromData(data);
          }
        }
        return;
      }

      case 'EQUIP_ITEM_RESPONSE': {
        if (ok && data) {
          if (Array.isArray(data)) store.updateEquipments(data);
          else this._syncCharacterSnapshotFromData(data);
        }
        return;
      }

      case 'COMBAT_REWARD': {
        if (ok && data) {
          if (data.roleInfo?.role) {
            this._syncCharacterSnapshotFromData(data, { allowTopLevelRole: false });
          } else if (data.rewardDelta) {
            const outcome = store.applyRewardDelta(data.rewardDelta);
            if (outcome === 'resync') {
              this.send('ROLE_SYNC', {});
            } else if (outcome === 'applied') {
              return { rewardApplied: true };
            }
          }
        }
        return;
      }

      case 'USE_ITEM_RESPONSE': {
        if (!ok) {
          store.clearPotionRequests();
        } else {
          this._syncCharacterSnapshotFromData(data);
        }
        return;
      }

      case 'WAREHOUSE_DEPOSIT_RESPONSE':
      case 'WAREHOUSE_WITHDRAW_RESPONSE': {
        if (ok && data) {
          if (!this._syncCharacterSnapshotFromData(data)) {
            const outcome = store.applyWarehouseDelta(data);
            if (outcome === 'resync') {
              this.send('ROLE_SYNC', {});
            }
          }
        }
        return;
      }

      case 'GEM_SYNTH_RESPONSE':
      case 'GEM_WORKSHOP_RESPONSE':
      case 'GEM_TRANSFER_RESPONSE':
      case 'GEM_INLAY_RESPONSE':
      case 'GEM_DRILL_RESPONSE':
      case 'GEM_REMOVE_RESPONSE':
      case 'GEM_POLISH_RESPONSE':
      case 'SMITHY_ENHANCE_RESPONSE':
      case 'SMITHY_ENHANCE_BATCH_RESPONSE':
      case 'SMITHY_INSCRIBE_RESPONSE':
      case 'SMITHY_REFORGE_RESPONSE':
      case 'SMITHY_APPRAISAL_RESPONSE':
      case 'SMITHY_SMELT_START_RESPONSE':
      case 'SMITHY_SMELT_INVEST_RESPONSE':
      case 'SMITHY_SMELT_COMPLETE_RESPONSE':
      case 'SMITHY_REPAIR_ARTIFACT_RESPONSE':
      case 'SMITHY_FORGE_RESPONSE':
      case 'CRAFT_EQUIP_RESPONSE':
      case 'SYNTHESIZE_COTTON_RESPONSE':
      case 'RECYCLE_RESPONSE':
      case 'YUCI_EXCHANGE_RESPONSE':
      case 'YANHOU_EXCHANGE_RESPONSE':
      case 'YANHOU_REROLL_RESPONSE':
      case 'YANHOU_BLOOD_JADE_RESPONSE':
      case 'QINWU_RESPONSE':
      case 'BTC_EXCHANGE_RESPONSE':
      case 'FASHION_RESPONSE':
      case 'MATERIAL_FAIR_RESPONSE':
      case 'ONLINE_LOTTERY_RESPONSE':
      case 'ONLINE_LOTTERY_STATE':
      case 'ZL_CLAIM_TOKEN_RESPONSE':
      case 'ZL_ENTER_RESPONSE':
      case 'CAMP_ENTER_RESPONSE':
      case 'BEAR_ENTER_RESPONSE':
      case 'WUSHUANG_CLAIM_RESPONSE':
      case 'ARENA_RESPONSE':
      case 'UPGRADE_SKILL_RESPONSE':
      case 'LEVEL_UP_RESPONSE': {
        this._syncCharacterSnapshotFromData(data);
        return;
      }

      case 'SHOP_BUY_RESPONSE':
      case 'ARTIFACT_ADVANCE_RESPONSE':
      case 'SET_EQUIPMENT_LOCK_RESPONSE':
      case 'MOUNT_RESPONSE': {
        if (ok) {
          this._syncCharacterSnapshotFromData(data);
        }
        return;
      }

      case 'EXTRACTION_RESPONSE':
      case 'MARKET_RESPONSE':
      case 'PET_RESPONSE':
      case 'QINHUANG_RESPONSE':
      case 'RINGS_RESPONSE':
      case 'TRIAL_RESPONSE':
      case 'XIAOXIAO_RESPONSE':
      case 'XIAOXIAO_STATE':
      case 'NPC_CHAT_RESPONSE':
      case 'SUBACCOUNT_RESPONSE':
      case 'CREDIT_RECHARGE_RESPONSE':
      case 'CREDIT_WITHDRAW_RESPONSE':
      case 'CREDIT_REDEEM_RESPONSE': {
        if (ok) {
          this._syncCharacterSnapshotFromData(data, { allowTopLevelRole: false });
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
   * 标记当前主通道刚收到有效流量或 Pong，取消本次心跳超时计时。
   */
  _markActivity() {
    this._lastActivityAt = Date.now();
    if (this._heartbeatTimeoutTimer) {
      clearTimeout(this._heartbeatTimeoutTimer);
      this._heartbeatTimeoutTimer = null;
    }
  }

  /**
   * 建连成功后启动登录握手超时监控：若规定时间内未完成 LOGIN -> ENTER_GAME_RESPONSE 则强杀僵尸连接触发重连。
   *
   * @param {WebSocket} ws 当前主通道 socket
   */
  _startHandshakeTimer(ws) {
    this._clearHandshakeTimer();
    if (!(this.loginTimeoutMs > 0)) return;
    this._handshakeTimer = setTimeout(() => {
      this._handshakeTimer = null;
      if (this.ws === ws && this.connectionState !== 'online' && !this._manualMode && !this._disposed) {
        this.connectionError = '登录进入角色握手超时，准备自动重连';
        try {
          ws.terminate();
        } catch {
          // 忽略强制断连异常
        }
      }
    }, this.loginTimeoutMs);
    this._handshakeTimer.unref?.();
  }

  /**
   * 清理登录握手超时监控定时器。
   */
  _clearHandshakeTimer() {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
  }

  /**
   * 启动 WebSocket 协议层 Ping/Pong 心跳保活，自动探测并断开静默半开僵尸连接。
   *
   * @param {WebSocket} ws 当前主通道 socket
   */
  _startHeartbeat(ws) {
    this._stopHeartbeat();
    if (!(this.heartbeatIntervalMs > 0)) return;
    this._heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || this._disposed || this._manualMode) {
        this._stopHeartbeat();
        return;
      }
      if (Date.now() - this._lastActivityAt < this.heartbeatIntervalMs) {
        return;
      }
      if (this._heartbeatTimeoutTimer) return;
      try {
        ws.ping();
      } catch {
        try {
          ws.terminate();
        } catch {
          // 忽略终止异常
        }
        return;
      }
      this._heartbeatTimeoutTimer = setTimeout(() => {
        this._heartbeatTimeoutTimer = null;
        if (this.ws === ws && !this._disposed && !this._manualMode) {
          this.connectionError = '连接心跳超时（检测到半开僵死连接），正在自动重连';
          try {
            ws.terminate();
          } catch {
            // 忽略终止异常
          }
        }
      }, this.heartbeatTimeoutMs);
      this._heartbeatTimeoutTimer.unref?.();
    }, this.heartbeatIntervalMs);
    this._heartbeatTimer.unref?.();
  }

  /**
   * 停止心跳保活定时器。
   */
  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._heartbeatTimeoutTimer) {
      clearTimeout(this._heartbeatTimeoutTimer);
      this._heartbeatTimeoutTimer = null;
    }
  }

  /**
   * 分类处理登录拒登：临时性服务重启/繁忙/限流走退避重连，明确凭证失效才进入 auth_failed。
   *
   * @param {string} reason 拒登原因
   */
  _handleLoginRejection(reason) {
    if (isTransientLoginError(this.auth.authType, reason)) {
      this._clearHandshakeTimer();
      this._stopHeartbeat();
      this.connectionError = `服务端临时拒登（${reason}），等待自动重连`;
      const ws = this.ws;
      if (ws) {
        try {
          ws.terminate();
        } catch {
          // 忽略终止异常
        }
      }
      return;
    }
    this._handleAuthFailure(reason);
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
    this._clearHandshakeTimer();
    this._stopHeartbeat();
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
        : this.connectionError || reason || `连接断开（code=${code}），等待自动重连`;
    this._setState('reconnecting', msg);
    this._scheduleReconnect();
  }

  /**
   * 调度带随机抖动与同区服错峰节流的指数退避重连（4s ~ 60s），避免多账号在服务端重启或限流时同秒冲击网关。
   */
  _scheduleReconnect() {
    if (this._disposed || this._manualMode || this._reconnectTimer) return;
    const baseDelay = Math.min(
      this.reconnectMaxMs,
      Math.round(this.reconnectBaseMs * Math.pow(1.5, this._reconnectAttempts)),
    );
    const jitter = Math.min(4000, Math.round(Math.random() * Math.max(50, baseDelay * 0.3)));
    const rawDelay = baseDelay + jitter;
    const delay = this.acquireReconnectSlot
      ? Math.max(0, Number(this.acquireReconnectSlot(this.serverUrl, rawDelay)) || 0)
      : rawDelay;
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
   * 清理建连、握手、心跳与重连定时器。
   */
  _clearTimers() {
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
    this._clearHandshakeTimer();
    this._stopHeartbeat();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  /**
   * 发送结构化协议消息（当 payload 携带 requestId 时同步提升至顶层，与游戏官方前端保持一致）。
   *
   * @param {string} type 消息类型
   * @param {object} [payload={}] 消息负载
   * @returns {boolean} 是否成功写入主通道
   */
  send(type, payload = {}) {
    const envelope =
      payload && typeof payload === 'object' && payload.requestId !== undefined
        ? { type, requestId: payload.requestId, payload }
        : { type, payload };
    return this.sendRaw(JSON.stringify(envelope));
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
   * 异步平滑让位给浏览器弹窗：先等待在途动作落袋与停战确认，再真正等待主/子通道 WS 握手关闭及服务端存档排空，
   * 避免无头连接残余写入与浏览器弹窗新会话重叠触发「角色存档已更新」。
   *
   * @param {string} [reason='已手动让位给浏览器端'] 让位原因文案
   * @param {object} [options] 排空等待配置
   * @param {number} [options.stopTimeoutMs=800] 等待停战回包上限（毫秒）
   * @param {number} [options.closeTimeoutMs=800] 等待底层 WS 关闭握手上限（毫秒）
   * @param {number} [options.settleMs=150] 连接关闭后留给服务端刷盘的缓冲时长（毫秒）
   * @param {(() => Promise<void>) | null} [options.waitPendingAction=null] 可选等待上层在途写操作完成的回调
   * @returns {Promise<void>}
   */
  async yieldAndDrain(
    reason = '已手动让位给浏览器端',
    { stopTimeoutMs = 800, closeTimeoutMs = 800, settleMs = 150, waitPendingAction = null } = {},
  ) {
    this._clearTimers();
    this._manualMode = 'yielded';
    const hadLiveSocket = Boolean(this.ws || this.channels.size > 0);

    // 1. 若挂机控制器仍有在途写操作，先给其短暂窗口落袋后再关连接
    if (this.isConnected && typeof waitPendingAction === 'function') {
      try {
        await waitPendingAction();
      } catch {
        // 等待失败不阻断让位流程
      }
      if (this._disposed || this._manualMode !== 'yielded') return;
    }

    // 2. 若仍处于战斗态，先发 COMBAT_STOP 并等待服务端下发 idle 态（带短超时兜底）
    if (this.isConnected && this.battleState.stage !== 'idle') {
      const activeWs = this.ws;
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.off('battleState', onBattleState);
          activeWs?.off?.('close', finish);
          resolve();
        };
        const onBattleState = (bs) => {
          if (!bs || bs.stage === 'idle') finish();
        };
        const timer = setTimeout(finish, Math.max(50, Number(stopTimeoutMs) || 800));
        timer.unref?.();
        this.on('battleState', onBattleState);
        activeWs?.once?.('close', finish);
        try {
          if (!this.send('COMBAT_STOP', {})) {
            finish();
          }
        } catch {
          finish();
        }
      });
      if (this._disposed || this._manualMode !== 'yielded') return;
    }

    // 3. 收集并清空主/子通道引用，逐一关闭并等待底层 close 握手完成
    const socketsToClose = [];
    const channelEntries = [...this.channels.values()];
    this.channels.clear();
    this.battleReady = false;
    this.messagesReadyBefore = false;
    this.receivedRoleVersion = 0;
    this.localRoleId = undefined;
    for (const entry of channelEntries) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.socket) socketsToClose.push(entry.socket);
    }

    const ws = this.ws;
    const adapter = this.socketAdapter;
    this.ws = null;
    this.battleState = this._createEmptyBattleState();
    if (ws) {
      socketsToClose.push(ws);
      adapter?._dispatch('close', { code: 1000, reason: 'manual_yield' });
    }
    this._setState('yielded', reason);

    const closeOne = (socket) => {
      if (!socket || socket.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          socket.off?.('close', finish);
          socket.off?.('error', onError);
          resolve();
        };
        const onError = () => {
          if (socket.readyState === WebSocket.CLOSED) finish();
        };
        const timer = setTimeout(() => {
          try {
            socket.terminate?.();
          } catch {
            // 忽略强杀异常
          }
          finish();
        }, Math.max(50, Number(closeTimeoutMs) || 800));
        timer.unref?.();
        socket.once('close', finish);
        socket.on('error', onError);
        try {
          if (socket.readyState === WebSocket.CONNECTING) {
            socket.terminate?.();
          } else if (socket.readyState === WebSocket.OPEN) {
            socket.close(1000, 'manual_yield');
          }
        } catch {
          try {
            socket.terminate?.();
          } catch {
            // 忽略强杀异常
          }
          finish();
        }
      });
    };

    if (socketsToClose.length > 0) {
      await Promise.all(socketsToClose.map(closeOne));
    }

    // 4. 若原本存在活动连接，短暂缓冲确保游戏服务端完成旧会话落盘清理
    const finalSettle = Math.max(0, Number(settleMs) || 0);
    if (hadLiveSocket && finalSettle > 0 && !this._disposed && this._manualMode === 'yielded') {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, finalSettle);
        timer.unref?.();
      });
    }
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
