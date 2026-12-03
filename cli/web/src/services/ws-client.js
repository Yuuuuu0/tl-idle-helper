/**
 * 管理端实时 WebSocket 客户端（连接 /api/ws，全程使用 Tagged JSON 编解码）。
 * 支持断线指数退避重连及自动恢复当前账号订阅。
 */
import { parseTagged, stringifyTagged } from '../utils/serializer.js';

/**
 * 管理端实时状态流 WebSocket 客户端类。
 */
export class MatrixWsClient {
  /**
   * 创建 WebSocket 客户端实例。
   * @param {{ onMessage?: (msg: object) => void, onStatusChange?: (state: string) => void }} [handlers] 回调函数集合
   */
  constructor(handlers = {}) {
    this.onMessage = handlers.onMessage || (() => {});
    this.onStatusChange = handlers.onStatusChange || (() => {});
    this.ws = null;
    this.status = 'disconnected';
    this.subscribedAccountId = null;
    this.closedManually = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  /**
   * 构建当前页面对应的 /api/ws 地址。
   * @returns {string} WebSocket URL
   */
  resolveUrl() {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/api/ws`;
  }

  /**
   * 更新并广播连接状态。
   * @param {'connecting'|'connected'|'reconnecting'|'disconnected'} nextStatus 新状态
   */
  setStatus(nextStatus) {
    if (this.status === nextStatus) return;
    this.status = nextStatus;
    this.onStatusChange(nextStatus);
  }

  /**
   * 建立 WebSocket 连接并监听实时推送消息。
   */
  connect() {
    this.closedManually = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(this.resolveUrl());
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.setStatus('connected');
      if (this.subscribedAccountId) {
        this.send({ type: 'SUBSCRIBE_ACCOUNT', accountId: this.subscribedAccountId });
      }
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      try {
        const msg = parseTagged(String(event.data));
        if (msg && typeof msg === 'object') {
          this.onMessage(msg);
        }
      } catch (err) {
        console.error('[MatrixWS] 消息解析失败:', err);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closedManually) {
        this.setStatus('disconnected');
        return;
      }
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // 错误后浏览器会自动触发 close 事件并进入退避重连
    });
  }

  /**
   * 指数退避调度下一次重连（1s ~ 10s）。
   */
  scheduleReconnect() {
    this.setStatus('reconnecting');
    const delay = Math.min(10000, 1000 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /**
   * 发送一条 Tagged JSON 消息到服务端。
   * @param {object} message 待发送消息对象
   * @returns {boolean} 是否已立即发出
   */
  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(stringifyTagged(message));
    return true;
  }

  /**
   * 订阅指定账号的 TLPanel 实时状态流（传 null 取消订阅）。
   * @param {string|null} accountId 目标账号 ID
   */
  subscribeAccount(accountId) {
    this.subscribedAccountId = accountId ?? null;
    this.send({ type: 'SUBSCRIBE_ACCOUNT', accountId: this.subscribedAccountId });
  }

  /**
   * 请求后端立即计算指定账号的下一步动作计划预览。
   * @param {string} accountId 目标账号 ID
   * @returns {boolean} 是否已发出请求
   */
  requestPreview(accountId) {
    if (!accountId) return false;
    return this.send({ type: 'REQUEST_PREVIEW', accountId });
  }

  /**
   * 主动断开连接并停止自动重连。
   */
  close() {
    this.closedManually = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
    }
    this.setStatus('disconnected');
  }
}
