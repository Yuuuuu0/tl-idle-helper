import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { AccountSession } from '../src/account-session.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-e2e-'));

before(async () => {
  await new ScriptUpdater({ scriptPath: DEFAULT_SCRIPT_PATH }).ensureScriptReady();
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * 轮询等待条件满足，超时抛出可读错误信息。
 *
 * @param {Function} predicate 条件判断函数
 * @param {number} [timeoutMs=4000] 最大等待毫秒
 * @param {string} [label='条件'] 超时描述
 */
async function waitFor(predicate, timeoutMs = 4000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 构造一套可供 TLPolicy 正常规划选图、开战、出售和商会查询的完整角色快照。
 *
 * @param {object} [overrides] 覆盖字段
 * @returns {object} ENTER_GAME_RESPONSE data 负载
 */
function buildMockCharacterData(overrides = {}) {
  return {
    viewVersion: 7,
    role: {
      id: 5001,
      nickname: '逍遥测试号',
      level: 40,
      sect: 9,
      mapId: 4, // 初始在洛阳城镇
      money: 80000,
      moneyCopper: 80000,
      yuanbao: 500,
      currentExp: 1000,
      combatPower: 9800,
      settings: JSON.stringify({
        hp: { enabled: true, threshold: 50, priority: [2001, 0, 0, 0, 0, 0] },
        mp: { enabled: true, threshold: 50, priority: [2002, 0, 0, 0, 0, 0] },
      }),
      ...(overrides.role || {}),
    },
    levelTmpls: [
      {
        level: 40,
        upgradeExp: 500000,
        hp: 2000,
        mp: 1000,
        extAtk: 200,
        intAtk: 260,
        extDef: 120,
        intDef: 120,
        critRate: 15,
        critDef: 10,
        avoidance: 20,
        precision: 30,
        iceAtk: 10,
        fireAtk: 60,
        poisonAtk: 10,
        holyAtk: 10,
        iceDef: 5,
        fireDef: 5,
        poisonDef: 5,
        holyDef: 5,
        iceIgnoreDef: 0,
        fireIgnoreDef: 0,
        poisonIgnoreDef: 0,
        holyIgnoreDef: 0,
      },
    ],
    equipments: overrides.equipments ?? [
      {
        id: 7001,
        tmplId: 10001,
        isEquipped: true,
        enhanceLevel: 2,
        quality: 3,
        extraStats: '{}',
        gemSlots: '[]',
        equipTmpl: {
          id: 10001,
          name: '清风扇',
          slotType: 1,
          reqLevel: 35,
          qualityBase: 3,
          price: 500,
          baseStats: JSON.stringify({ int_atk: 120 }),
        },
      },
    ],
    bagItems: overrides.bagItems ?? [
      {
        id: 8001,
        itemId: 2001,
        count: 50,
        itemTmpl: {
          id: 2001,
          name: '金创药',
          type: 2,
          reqLevel: 20,
          price: 100,
          useEffect: JSON.stringify([{ type: 'HEAL', attr: 'HP', value: 500 }]),
        },
      },
      {
        id: 8002,
        itemId: 2002,
        count: 50,
        itemTmpl: {
          id: 2002,
          name: '回气丹',
          type: 2,
          reqLevel: 20,
          price: 100,
          useEffect: JSON.stringify([{ type: 'HEAL', attr: 'MP', value: 300 }]),
        },
      },
    ],
    skills: [],
    gemInfo: [],
    equipSets: [],
    allEquipTemplates: [
      {
        id: 10001,
        name: '清风扇',
        slotType: 1,
        reqLevel: 35,
        qualityBase: 3,
        price: 500,
        baseStats: JSON.stringify({ int_atk: 120 }),
      },
    ],
    shopItems: [
      {
        id: 2001,
        name: '金创药',
        price: 100,
        reqLevel: 20,
        useEffect: JSON.stringify([{ type: 'HEAL', attr: 'HP', value: 500 }]),
      },
    ],
    maps: [
      {
        id: 4,
        name: '洛阳',
        region: '中原',
        reqLevel: 1,
        mapType: 1,
        npcs: JSON.stringify([
          { id: 'npc_shop', name: '杂货商' },
          { id: 'npc_smithy', name: '铁匠' },
        ]),
      },
      {
        id: 105,
        name: '敦煌野外',
        region: '西域',
        reqLevel: 35,
        mapType: 0,
        monsterConfig: JSON.stringify([{ monsterId: 901, count: 3 }]),
        costConfig: '[]',
        npcs: '[]',
        show: true,
      },
    ],
    ...overrides.extra,
  };
}

/**
 * 启动本地真实 WebSocket 模拟游戏服务端，支持三通道握手、战斗帧推送与协议行为断言。
 */
async function createMockGameServer(handlers = {}) {
  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  const state = {
    mainSockets: [],
    laneSockets: new Map(),
    receivedMain: [],
    receivedBattle: [],
    receivedHeaders: [],
    loginCount: 0,
    charData: buildMockCharacterData(handlers.charOverrides),
  };

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const lane = url.searchParams.get('lane');
    state.receivedHeaders.push({
      url: req.url,
      origin: req.headers.origin,
      userAgent: req.headers['user-agent'],
    });

    if (lane) {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (lane === 'battle') state.receivedBattle.push(msg);
        if (msg.type === 'CHANNEL_BIND') {
          state.laneSockets.set(lane, ws);
          ws.send(JSON.stringify({ type: 'CHANNEL_READY', success: true, data: { lane } }));
        }
      });
      ws.on('close', () => {
        if (state.laneSockets.get(lane) === ws) state.laneSockets.delete(lane);
      });
      return;
    }

    state.mainSockets.push(ws);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      state.receivedMain.push(msg);

      if (handlers.onMainMessage?.(ws, msg, state) === true) {
        return;
      }

      if (msg.type === 'LOGIN') {
        state.loginCount += 1;
        if (handlers.rejectLogin) {
          ws.send(
            JSON.stringify({
              type: 'LOGIN_RESPONSE',
              success: false,
              message: handlers.rejectLogin,
              data: null,
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'LOGIN_RESPONSE',
            success: true,
            data: {
              status: 'OK',
              sessionToken: 'fresh_token_' + state.loginCount,
            },
          }),
        );
        return;
      }

      if (msg.type === 'ENTER_GAME') {
        ws.send(
          JSON.stringify({
            type: 'ENTER_GAME_RESPONSE',
            success: true,
            data: state.charData,
          }),
        );
        ws.send(JSON.stringify({ type: 'CHANNELS_AVAILABLE', success: true, data: {} }));
        return;
      }

      if (msg.type === 'GET_ARTIFACT_SKILLS') {
        ws.send(
          JSON.stringify({
            type: 'GET_ARTIFACT_SKILLS_RESPONSE',
            success: true,
            data: [{ weaponId: 10001, name: '神兵测试' }],
          }),
        );
        return;
      }

      if (msg.type === 'CHANNEL_TICKET') {
        ws.send(
          JSON.stringify({
            type: 'CHANNEL_TICKET',
            success: true,
            data: {
              lane: msg.payload.lane,
              primary: 'primary-1',
              key: 'ticket-key-' + msg.payload.lane,
            },
          }),
        );
        return;
      }

      if (msg.type === 'COMBAT_SYNC') {
        const battleWs = state.laneSockets.get('battle');
        if (battleWs && battleWs.readyState === 1 && handlers.sendInitialCombat !== false) {
          battleWs.send(
            JSON.stringify({
              type: 'COMBAT_STATE',
              success: true,
              data: {
                sessionId: 'sess-1',
                sequence: 1,
                stage: 'idle',
                serverTime: Date.now(),
                player: {
                  id: 'player',
                  currentHp: 2000,
                  currentMp: 1000,
                  isDead: false,
                  base: { hp: 2000, mp: 1000 },
                  skills: [],
                },
                pet: null,
                monsterSlots: [],
                logs: [],
                floating: [],
              },
            }),
          );
        }
        return;
      }

      if (msg.type === 'ENTER_MAP') {
        const target = state.charData.maps.find((m) => m.id === msg.payload.mapId);
        if (target) {
          state.charData.role.mapId = target.id;
          ws.send(
            JSON.stringify({
              type: 'ENTER_MAP_RESPONSE',
              success: true,
              data: target,
            }),
          );
        }
        return;
      }

      if (msg.type === 'COMBAT_START') {
        const battleWs = state.laneSockets.get('battle');
        if (battleWs && battleWs.readyState === 1) {
          battleWs.send(
            JSON.stringify({
              type: 'COMBAT_STATE',
              success: true,
              data: {
                sessionId: 'sess-1',
                sequence: 2,
                stage: 'running',
                serverTime: Date.now(),
                player: {
                  id: 'player',
                  currentHp: 1950,
                  currentMp: 950,
                  isDead: false,
                  base: { hp: 2000, mp: 1000 },
                  skills: [],
                },
                pet: null,
                monsterSlots: [
                  {
                    id: 'm-1',
                    category: 'MONSTER',
                    templateId: 901,
                    name: '沙漠盗贼',
                    level: 36,
                    currentHp: 800,
                    isDead: false,
                    base: {
                      hp: 800,
                      mp: 0,
                      extAtk: 60,
                      intAtk: 0,
                      extDef: 30,
                      intDef: 30,
                      critRate: 5,
                      precision: 20,
                      critDef: 5,
                      avoidance: 10,
                      iceAtk: 0,
                      fireAtk: 0,
                      poisonAtk: 0,
                      holyAtk: 0,
                      iceDef: 0,
                      fireDef: 0,
                      poisonDef: 0,
                      holyDef: 0,
                    },
                  },
                ],
                logs: [],
                floating: [],
              },
            }),
          );
        }
        return;
      }

      if (msg.type === 'GET_POTION_LIST') {
        ws.send(
          JSON.stringify({
            type: 'GET_POTION_LIST_RESPONSE',
            success: true,
            data: state.charData.shopItems,
          }),
        );
        return;
      }

      if (msg.type === 'MARKET_COMMAND') {
        const action = msg.payload?.action;
        if (action === 'mine') {
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                action: 'mine',
                requestId: msg.payload.requestId,
                listings: [],
                claimable: { gold: 0, recharge: 0, gift: 0 },
              },
            }),
          );
        } else if (action === 'inventory') {
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                action: 'inventory',
                requestId: msg.payload.requestId,
                items: [],
                equips: [],
              },
            }),
          );
        } else if (action === 'list') {
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                action: 'list',
                requestId: msg.payload.requestId,
                page: msg.payload.page || 1,
                pages: 1,
                total: 0,
                items: [],
              },
            }),
          );
        }
        return;
      }

      if (msg.type === 'SHOP_SELL' || msg.type === 'SHOP_SELL_BATCH') {
        const removed = msg.type === 'SHOP_SELL'
          ? [String(msg.payload.roleEquipId)]
          : (msg.payload.roleEquipIds || []).map(String);
        state.charData.viewVersion += 1;
        state.charData.role.money += 1200;
        state.charData.role.moneyCopper = state.charData.role.money;
        ws.send(
          JSON.stringify({
            type: 'SHOP_SELL_RESPONSE',
            success: true,
            data: {
              roleId: String(state.charData.role.id),
              baseVersion: msg.payload.baseVersion,
              viewVersion: state.charData.viewVersion,
              removedEquipment: removed,
              bagCounts: {},
              moneyCopper: state.charData.role.moneyCopper,
            },
          }),
        );
      }
    });
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  return {
    port,
    serverUrl: `http://127.0.0.1:${port}`,
    state,
    getMainSocket() {
      return state.mainSockets.at(-1);
    },
    getBattleSocket() {
      return state.laneSockets.get('battle');
    },
    getMessagesSocket() {
      return state.laneSockets.get('messages');
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

describe('AccountSession 端到端协议与无头托管全链路测试', () => {
  it('三通道握手、SYSTEM_MSG ack、SHOP_SELL baseVersion/ROLE_SYNC、BATTLE_DELTA/BATTLE_ACK 与 partyMembers', async () => {
    const junkEquip = {
      id: 7099,
      tmplId: 10099,
      isEquipped: false,
      enhanceLevel: 0,
      quality: 1,
      extraStats: '{}',
      gemSlots: '[]',
      equipTmpl: {
        id: 10099,
        name: '破旧布鞋',
        slotType: 4,
        reqLevel: 10,
        qualityBase: 1,
        price: 1200,
        baseStats: JSON.stringify({ avoidance: 2 }),
      },
    };
    const mock = await createMockGameServer({
      charOverrides: {
        equipments: [
          ...buildMockCharacterData().equipments,
          junkEquip,
        ],
      },
    });

    const session = new AccountSession({
      config: {
        id: 'acc_e2e_1',
        label: '主测号',
        roleTag: 'main',
        serverUrl: mock.serverUrl,
        authType: 'password',
        username: 'hero01',
        password: 'secret_password',
        autoConnect: false,
        yieldAutoResumeMinutes: 0,
      },
      accountDir: path.join(tempRoot, 'acc_e2e_1'),
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 200 },
    });

    try {
      let updatedToken = null;
      session.on('credentialsUpdated', (info) => {
        updatedToken = info.sessionToken;
      });

      session.connect();

      // 等待三通道就绪 + COMBAT_SYNC + GET_ARTIFACT_SKILLS
      await waitFor(
        () =>
          session.connectionState === 'online' &&
          session.gameClient.battleReady &&
          mock.getMessagesSocket()?.readyState === 1 &&
          session.characterStore.artifactSkillConfigs.size === 1 &&
          mock.state.receivedBattle.some((m) => m.type === 'BATTLE_ACK' && m.payload.sequence === 1),
        5000,
        '三通道握手与首帧 BATTLE_ACK',
      );

      // 校验登录请求头与凭证刷新
      assert.equal(updatedToken, 'fresh_token_1');
      assert.equal(mock.state.receivedHeaders[0].origin, mock.serverUrl);
      assert.ok(mock.state.receivedHeaders[0].userAgent.includes('Chrome/131'));
      const loginPacket = mock.state.receivedMain.find((m) => m.type === 'LOGIN');
      assert.equal(loginPacket.payload.username, 'hero01');
      assert.equal(loginPacket.payload.password, 'secret_password');

      // 验证 CLI GameClient 在 messages 通道收到 SYSTEM_MSG 时自动回传 ackNotification
      mock.getMessagesSocket().send(
        JSON.stringify({
          type: 'SYSTEM_MSG',
          success: true,
          data: { notificationId: 'notif-999', content: '珍兽提醒' },
        }),
      );
      await waitFor(
        () =>
          mock.state.receivedMain.some(
            (m) =>
              m.type === 'PET_COMMAND' &&
              m.payload.action === 'ackNotification' &&
              m.payload.notificationId === 'notif-999',
          ),
        2000,
        'SYSTEM_MSG ackNotification',
      );

      // 验证 SHOP_SELL 通过 GameClient 发送时自动注入 baseVersion=7 与 requestId，并由 applySale 应用
      assert.equal(
        session.gameClient.send('SHOP_SELL', { roleEquipId: 7099, count: 1 }),
        true,
      );
      await waitFor(
        () =>
          session.characterStore.viewVersion === 8 &&
          session.characterStore.role.money === 81200 &&
          !session.characterStore.equipments.some((e) => e.id === 7099),
        3000,
        'SHOP_SELL 响应与 applySale 状态同步',
      );
      const sentSell = mock.state.receivedMain.find((m) => m.type === 'SHOP_SELL');
      assert.equal(sentSell.payload.baseVersion, 7);
      assert.ok(typeof sentSell.payload.requestId === 'string' && sentSell.payload.requestId.length > 10);

      // 通过 GameClient 直接发送切图与开战指令，验证 ENTER_MAP_RESPONSE 与 COMBAT_STATE(sequence=2) 状态同步
      assert.equal(session.gameClient.send('ENTER_MAP', { mapId: 105 }), true);
      assert.equal(session.gameClient.send('COMBAT_START', { mapId: 105 }), true);
      await waitFor(
        () =>
          session.characterStore.role.mapId === 105 &&
          session.gameClient.getBattleState().stage === 'running' &&
          mock.state.receivedBattle.some(
            (m) => m.type === 'BATTLE_ACK' && m.payload.sessionId === 'sess-1' && m.payload.sequence === 2,
          ),
        3000,
        'GameClient 切图与开战 sequence=2 同步',
      );

      // 推送 BATTLE_DELTA (base=2 -> sequence=3) 验证增量帧还原与 BATTLE_ACK 自动回传
      mock.getBattleSocket().send(
        JSON.stringify({
          type: 'BATTLE_DELTA',
          success: true,
          data: {
            sessionId: 'sess-1',
            base: 2,
            sequence: 3,
            changes: [
              [['sequence'], 3],
              [['player', 'currentHp'], 1820],
            ],
          },
        }),
      );

      await waitFor(
        () =>
          session.gameClient.getBattleState().player?.currentHp === 1820 &&
          mock.state.receivedBattle.some(
            (m) => m.type === 'BATTLE_ACK' && m.payload.sessionId === 'sess-1' && m.payload.sequence === 3,
          ),
        3000,
        'BATTLE_DELTA 还原与 sequence=3 BATTLE_ACK',
      );

      // 验证 BATTLE_DELTA 基准不匹配时关闭 battle 子通道并自动重新请求 CHANNEL_TICKET 恢复同步
      const ticketCountBefore = mock.state.receivedMain.filter(
        (m) => m.type === 'CHANNEL_TICKET' && m.payload.lane === 'battle',
      ).length;
      mock.getBattleSocket().send(
        JSON.stringify({
          type: 'BATTLE_DELTA',
          success: true,
          data: {
            sessionId: 'sess-1',
            base: 999, // 故意错位触发重新同步
            sequence: 1000,
            changes: [[['sequence'], 1000]],
          },
        }),
      );
      await waitFor(
        () =>
          mock.state.receivedMain.filter(
            (m) => m.type === 'CHANNEL_TICKET' && m.payload.lane === 'battle',
          ).length > ticketCountBefore && session.gameClient.battleReady,
        4000,
        'BATTLE_DELTA 错位后自动重连 battle 子通道',
      );

      // 验证秦皇地宫组队视角 partyMembers 按 localRoleId 提取自身 player 与 pet
      mock.getBattleSocket().send(
        JSON.stringify({
          type: 'COMBAT_STATE',
          success: true,
          data: {
            sessionId: 'sess-party',
            sequence: 1,
            stage: 'running',
            serverTime: Date.now(),
            player: { id: 'leader', currentHp: 9999, currentMp: 999, isDead: false, base: { hp: 9999, mp: 999 } },
            pet: null,
            partyMembers: [
              {
                roleId: 9999,
                player: { id: 'leader', currentHp: 9999, currentMp: 999, isDead: false, base: { hp: 9999, mp: 999 } },
                pet: null,
              },
              {
                roleId: 5001,
                player: { id: 'own-5001', currentHp: 1777, currentMp: 888, isDead: false, base: { hp: 2000, mp: 1000 } },
                pet: { name: '小玄武', isDead: false },
              },
            ],
            monsterSlots: [],
            logs: [],
            floating: [],
          },
        }),
      );
      await waitFor(
        () => session.gameClient.getBattleState().player?.currentHp === 1777,
        2000,
        '秦皇地宫 partyMembers 提取本角色视角',
      );

      // 验证 SHOP_SELL_RESPONSE baseVersion 失配时自动补发 ROLE_SYNC
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'SHOP_SELL_RESPONSE',
          success: true,
          data: {
            roleId: '5001',
            baseVersion: 999,
            viewVersion: 1000,
            removedEquipment: ['7099'],
            bagCounts: {},
            moneyCopper: 90000,
          },
        }),
      );
      await waitFor(
        () => mock.state.receivedMain.some((m) => m.type === 'ROLE_SYNC'),
        2000,
        'applySale 失败自动触发 ROLE_SYNC',
      );

      // 校验 AccountSummary 摘要完整字段
      const summary = session.getSummary();
      assert.equal(summary.connectionState, 'online');
      assert.equal(summary.battleStage, 'running');
      assert.equal(summary.autopilotEnabled, false);
      assert.equal(summary.role.mapId, 105);
      assert.equal(summary.role.mapName, '敦煌野外');
      assert.equal(summary.hasPassword, true);
      assert.equal(summary.hasSessionToken, true);
      assert.equal('password' in summary, false);
      assert.equal('sessionToken' in summary, false);
    } finally {
      session.dispose();
      await mock.close();
    }
  });

  it('4001 顶号让位不自动重连，支持手动 resume 与 yieldAutoResumeMinutes 到期自动接回', async () => {
    const mock = await createMockGameServer();
    const session = new AccountSession({
      config: {
        id: 'acc_yield_test',
        label: '大号让位测试',
        roleTag: 'main',
        serverUrl: mock.serverUrl,
        authType: 'session',
        username: 'oauth_main',
        sessionToken: 'oauth_tok_init',
        autoConnect: false,
        yieldAutoResumeMinutes: 0,
      },
      accountDir: path.join(tempRoot, 'acc_yield_test'),
      clientOptions: { reconnectBaseMs: 60, reconnectMaxMs: 150 },
    });

    try {
      session.connect();
      await waitFor(() => session.connectionState === 'online', 4000, '初次上线');
      const loginsBefore4001 = mock.state.loginCount;

      // 验证 session 模式登录负载不发密码、发 sessionToken
      const firstLogin = mock.state.receivedMain.find((m) => m.type === 'LOGIN');
      assert.equal(firstLogin.payload.password, '');
      assert.equal(firstLogin.payload.sessionToken, 'oauth_tok_init');

      // 服务端下发 4001 ACCOUNT_REVOKED 顶号关闭
      mock.getMainSocket().close(4001, 'account_revoked');
      await waitFor(() => session.connectionState === 'yielded', 3000, '进入 yielded 让位态');
      assert.ok(session.yieldedAt > 0);
      assert.equal(session.yieldResumeAt, null);

      // 等待足够长时间确认不会自动重连
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(session.connectionState, 'yielded');
      assert.equal(mock.state.loginCount, loginsBefore4001);

      // 手动点击恢复连接
      session.resume();
      await waitFor(() => session.connectionState === 'online', 4000, '手动 resume 重连上线');
      assert.equal(session.yieldedAt, null);
      assert.equal(mock.state.loginCount, loginsBefore4001 + 1);

      // 配置 yieldAutoResumeMinutes 后再次遭遇 4001，验证倒计时到期自动恢复连接
      session.updateAccountConfig({ yieldAutoResumeMinutes: 0.003 }); // ~180ms
      mock.getMainSocket().close(4001, 'account_revoked_again');
      await waitFor(() => session.connectionState === 'yielded', 3000, '二次进入 yielded 态');
      assert.ok(session.yieldResumeAt > session.yieldedAt);

      await waitFor(() => session.connectionState === 'online', 4000, '让位倒计时到期自动恢复');
      assert.equal(mock.state.loginCount, loginsBefore4001 + 2);

      // 服务端下发 4002 发布更新断连，验证进入 reconnecting 并自动重连回 online
      mock.getMainSocket().close(4002, 'release_update');
      await waitFor(
        () => mock.state.loginCount >= loginsBefore4001 + 3 && session.connectionState === 'online',
        4000,
        '4002 自动退避重连上线',
      );
    } finally {
      session.dispose();
      await mock.close();
    }
  });

  it('认证失败进入 auth_failed 且不自动重连；多账号 VM localStorage 完全隔离', async () => {
    const mock = await createMockGameServer({ rejectLogin: '密码错误或会话已过期' });

    const sessionA = new AccountSession({
      config: {
        id: 'acc_iso_a',
        label: '账号A',
        roleTag: 'alt',
        serverUrl: mock.serverUrl,
        authType: 'password',
        username: 'user_a',
        password: 'wrong',
      },
      accountDir: path.join(tempRoot, 'acc_iso_a'),
      clientOptions: { reconnectBaseMs: 50, reconnectMaxMs: 100 },
    });
    const sessionB = new AccountSession({
      config: {
        id: 'acc_iso_b',
        label: '账号B',
        roleTag: 'alt',
        serverUrl: mock.serverUrl,
        authType: 'password',
        username: 'user_b',
        password: 'pw_b',
      },
      accountDir: path.join(tempRoot, 'acc_iso_b'),
      clientOptions: { reconnectBaseMs: 50, reconnectMaxMs: 100 },
    });

    try {
      // 验证两个账号的 VM localStorage 彻底物理隔离
      const prefsA = sessionA.getPrefs();
      prefsA.battle.mapId = 101;
      sessionA.updateControllerConfig(prefsA);

      const prefsB = sessionB.getPrefs();
      prefsB.battle.mapId = 202;
      sessionB.updateControllerConfig(prefsB);

      assert.equal(sessionA.getPrefs().battle.mapId, 101);
      assert.equal(sessionB.getPrefs().battle.mapId, 202);

      // 验证认证失败后停在 auth_failed 且不再重连
      sessionA.connect();
      await waitFor(() => sessionA.connectionState === 'auth_failed', 3000, '进入 auth_failed');
      assert.equal(sessionA.connectionError, '密码错误或会话已过期');
      const countAfterFail = mock.state.loginCount;
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(mock.state.loginCount, countAfterFail);
    } finally {
      sessionA.dispose();
      sessionB.dispose();
      await mock.close();
    }
  });

  it('MARKET_RESPONSE 携带 roleInfo 实时同步 copper/yuanbao/bagItems 且按需增量推送 storageSnapshot', async () => {
    const mock = await createMockGameServer();
    const session = new AccountSession({
      config: {
        id: 'acc_market_sync',
        label: '商会同步测试',
        roleTag: 'alt',
        serverUrl: mock.serverUrl,
        authType: 'password',
        username: 'trader01',
        password: 'pw',
      },
      accountDir: path.join(tempRoot, 'acc_market_sync'),
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 150 },
    });

    try {
      session.connect();
      await waitFor(() => session.connectionState === 'online', 4000, '商会测试号上线');
      assert.equal(session.characterStore.role.money, 80000);
      assert.equal(session.characterStore.role.yuanbao, 500);

      // 服务端下发 MARKET_RESPONSE（含交易后更新的 roleInfo：铜币、元宝与背包物品变化）
      const updatedRoleInfo = buildMockCharacterData({
        role: {
          id: 5001,
          money: 62000,
          moneyCopper: 62000,
          yuanbao: 380,
        },
        bagItems: [
          ...buildMockCharacterData().bagItems,
          {
            id: 8888,
            itemId: 51001,
            count: 10,
            itemTmpl: { id: 51001, name: '棉布碎片', type: 3 },
          },
        ],
        extra: { viewVersion: 12 },
      });
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'MARKET_RESPONSE',
          success: true,
          data: {
            action: 'buy',
            roleInfo: updatedRoleInfo,
          },
        }),
      );

      await waitFor(
        () =>
          session.characterStore.role.money === 62000 &&
          session.characterStore.role.yuanbao === 380 &&
          session.characterStore.bagItems.some((item) => item.itemId === 51001 && item.count === 10),
        3000,
        'MARKET_RESPONSE roleInfo 同步至 characterStore',
      );

      // 非本角色 roleInfo 不得污染当前角色
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'MARKET_RESPONSE',
          success: true,
          data: {
            action: 'buy',
            roleInfo: buildMockCharacterData({ role: { id: 99999, money: 1, yuanbao: 1 }, extra: { viewVersion: 99 } }),
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(session.characterStore.role.id, 5001);
      assert.equal(session.characterStore.role.money, 62000);

      // 验证 storageSnapshot 仅在 FileLocalStorage.version 变化时随 ACCOUNT_PANEL_TICK 附带
      const staticPayload = session.getPanelStaticPayload();
      assert.ok(staticPayload.storageSnapshot && typeof staticPayload.storageSnapshot === 'object');

      const tickUnchanged = session.getPanelTickPayload();
      assert.equal('storageSnapshot' in tickUnchanged, false);

      const prevVer = session.localStorage.version;
      session.localStorage.setItem('tl-autopilot-v1:potions', JSON.stringify({ at: Date.now(), list: [] }));
      assert.equal(session.localStorage.version, prevVer + 1);

      const tickChanged = session.getPanelTickPayload();
      assert.ok(tickChanged.storageSnapshot && typeof tickChanged.storageSnapshot === 'object');
      assert.ok(Object.hasOwn(tickChanged.storageSnapshot, 'potions'));

      // 再次未变更时不再重复携带
      const tickAgain = session.getPanelTickPayload();
      assert.equal('storageSnapshot' in tickAgain, false);
    } finally {
      session.dispose();
      await mock.close();
    }
  });

  it('登录握手超时强杀重连、临时拒登退避重试、超时自暂停看门狗自愈、安全暂停不误恢复与热重载不断线', async () => {
    let loginAttempt = 0;
    const mock = await createMockGameServer({
      onMainMessage(ws, msg) {
        if (msg.type === 'LOGIN') {
          loginAttempt += 1;
          // 第 1 次建连后模拟握手卡死（不返回 LOGIN_RESPONSE），验证 loginTimeoutMs 自动强杀重连
          if (loginAttempt === 1) {
            return true;
          }
          // 第 2 次返回临时性服务端维护报错，验证走退避重连而不锁死 auth_failed
          if (loginAttempt === 2) {
            ws.send(
              JSON.stringify({
                type: 'LOGIN_RESPONSE',
                success: false,
                message: '服务器正在维护重启，请稍后重试',
                data: null,
              }),
            );
            return true;
          }
        }
        return false;
      },
    });

    const accountDir = path.join(tempRoot, 'acc_autorecovery');
    const session = new AccountSession({
      config: {
        id: 'acc_autorecovery',
        label: '过夜保活测试号',
        roleTag: 'alt',
        serverUrl: mock.serverUrl,
        authType: 'password',
        username: 'night_alt',
        password: 'pw',
        autoConnect: true,
        autopilotEnabled: true,
        yieldAutoResumeMinutes: 15,
      },
      accountDir,
      clientOptions: {
        reconnectBaseMs: 60,
        reconnectMaxMs: 120,
        loginTimeoutMs: 220,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 80,
        recoveryCooldownMs: 120,
        autoResumeSettleMs: 30,
      },
    });

    try {
      session.connect();

      // 经历第1次握手超时 + 第2次临时拒登，最终第3次自动登录成功并自动启动托管
      await waitFor(
        () =>
          loginAttempt >= 3 &&
          session.connectionState === 'online' &&
          session.controller.enabled === true,
        6000,
        '握手超时+临时拒登自动恢复上线并启动托管',
      );
      assert.equal(session.config.autopilotEnabled, true);

      // 模拟在线期间因服务端慢响应自暂停后又收到迟到回包：连接仍健康，看门狗应原地恢复托管而不主动断线重连
      const loginsBeforeSlowReply = loginAttempt;
      session.controller.pause('服务器 10 分钟内 3 次没有回应，请检查网络或游戏服务器后重新开始', false);
      assert.equal(session.controller.enabled, false);
      await new Promise((r) => setTimeout(r, 15));
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'GET_ARTIFACT_SKILLS_RESPONSE',
          success: true,
          data: [{ weaponId: 10001, name: '神兵测试' }],
        }),
      );
      await waitFor(
        () => session.connectionState === 'online' && session.controller.enabled === true,
        3000,
        '慢响应迟到回包后看门狗原地恢复托管',
      );
      assert.equal(loginAttempt, loginsBeforeSlowReply);

      // 等待看门狗冷却时间过后再测试真半开僵死连接（暂停后无任何主通道入站包），验证看门狗强制重连恢复
      await new Promise((r) => setTimeout(r, 140));
      const loginsBeforeWatchdog = loginAttempt;
      session.controller.pause('服务器 10 分钟内 3 次没有回应，请检查网络或游戏服务器后重新开始', false);
      assert.equal(session.controller.enabled, false);
      assert.equal(session.config.autopilotEnabled, true);

      await waitFor(
        () =>
          loginAttempt > loginsBeforeWatchdog &&
          session.connectionState === 'online' &&
          session.controller.enabled === true,
        5000,
        '超时自暂停且无后续入站流量时触发看门狗重连并自动恢复托管',
      );

      // 验证无感热重载 reloadRuntime() 不重新登录且保持在线与托管中
      const loginsBeforeReload = loginAttempt;
      const reloadRes = await session.reloadRuntime();
      assert.equal(reloadRes.reloaded, true);
      assert.equal(reloadRes.resumedAutopilot, true);
      assert.equal(session.connectionState, 'online');
      assert.equal(session.controller.enabled, true);
      assert.equal(loginAttempt, loginsBeforeReload);

      // 模拟阵亡次数达到策略限制的安全暂停：即使之后网络闪断重连，也不得误恢复托管
      session.controller.pause('阵亡次数达到策略限制，请检查地图难度', false);
      assert.equal(session.controller.enabled, false);
      const loginsBeforeSafetyDrop = loginAttempt;
      mock.getMainSocket().terminate();
      await waitFor(
        () => loginAttempt > loginsBeforeSafetyDrop && session.connectionState === 'online',
        4000,
        '安全暂停后网络闪断重连上线',
      );
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(session.controller.enabled, false);

      // 用户手动恢复托管后，验证重新进入自动保活态
      await session.performAction('startAutopilot');
      assert.equal(session.controller.enabled, true);
      assert.equal(session.config.autopilotEnabled, true);
    } finally {
      session.dispose();
      await mock.close();
    }
  });

  it('兼容新版 tlbb-v2 增量协议：WAREHOUSE_DEPOSIT_RESPONSE delta、COMBAT_REWARD rewardDelta、GET_DISPLAY_DATA 与 ACCOUNT_REVOKED', async () => {
    const mock = await createMockGameServer();
    const session = new AccountSession({
      config: {
        id: 'acc_v2_deltas',
        label: 'v2增量协议测试',
        roleTag: 'main',
        serverUrl: mock.serverUrl,
        authType: 'password',
        username: 'delta_hero',
        password: 'pw',
        yieldAutoResumeMinutes: 0,
      },
      accountDir: path.join(tempRoot, 'acc_v2_deltas'),
      clientOptions: { reconnectBaseMs: 80, reconnectMaxMs: 150 },
    });

    try {
      session.connect();
      await waitFor(() => session.connectionState === 'online', 4000, 'v2增量测试号上线');

      const initialBagCount = session.characterStore.bagItems.length;
      assert.ok(initialBagCount >= 1);
      const targetBagItem = session.characterStore.bagItems[0];
      const baseVer = session.characterStore.viewVersion;

      // 1. 推送新版 WAREHOUSE_DEPOSIT_RESPONSE 增量包（无顶层 role，仅 items delta）
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'WAREHOUSE_DEPOSIT_RESPONSE',
          success: true,
          data: {
            roleId: String(session.characterStore.role.id),
            baseVersion: baseVer,
            viewVersion: baseVer + 1,
            items: {
              bagId: String(targetBagItem.id),
              bag: null,
              warehouseId: '99100',
              warehouse: {
                id: 99100,
                itemId: targetBagItem.itemId,
                count: targetBagItem.count,
                itemTmpl: targetBagItem.itemTmpl,
              },
            },
          },
        }),
      );

      await waitFor(
        () =>
          session.characterStore.viewVersion === baseVer + 1 &&
          !session.characterStore.bagItems.some((i) => i.id === targetBagItem.id) &&
          session.characterStore.warehouseItems.some((i) => i.id === 99100),
        3000,
        'WAREHOUSE_DEPOSIT_RESPONSE 增量包实时移除背包条目并写入仓库',
      );

      // 2. 推送新版 COMBAT_REWARD 增量包（仅 rewardDelta，无 roleInfo），验证角色经验/铜币/掉落与脚本 Stats 同步更新
      const prevExp = Number(session.characterStore.role.currentExp) || 0;
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'COMBAT_REWARD',
          success: true,
          data: {
            kills: 2,
            experience: 5000,
            drops: [{ itemType: 3, count: 1200, name: '金币' }],
            rewardDelta: {
              roleId: session.characterStore.role.id,
              baseVersion: baseVer + 1,
              viewVersion: baseVer + 2,
              currentExp: prevExp + 5000,
              moneyCopper: '95000',
              bagItems: [
                {
                  id: 77123,
                  itemId: 5007,
                  count: 6,
                  itemTmpl: { id: 5007, name: '棉布碎片', type: 3 },
                },
              ],
            },
          },
        }),
      );

      await waitFor(
        () =>
          session.characterStore.viewVersion === baseVer + 2 &&
          session.characterStore.role.currentExp === prevExp + 5000 &&
          session.characterStore.role.money === 95000 &&
          session.characterStore.bagItems.some((i) => i.id === 77123 && i.count === 6),
        3000,
        'COMBAT_REWARD rewardDelta 实时同步经验、铜币与新增掉落',
      );

      // 3. 推送 GET_DISPLAY_DATA_RESPONSE，验证合并装备模板与仓库快照
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'GET_DISPLAY_DATA_RESPONSE',
          success: true,
          data: {
            scope: 'smithy',
            allEquipTemplates: [{ id: 880001, name: '新版本神兵', slotType: 1, reqLevel: 65 }],
            equipSets: [{ id: 7701, name: '新版本套装', equipTmplIds: [880001] }],
          },
        }),
      );
      await waitFor(
        () => session.characterStore.allEquipTemplates.has(880001),
        3000,
        'GET_DISPLAY_DATA_RESPONSE 合并新版本装备模板',
      );

      // 4. 推送 ACCOUNT_REVOKED 协议包，验证立即进入 yielded 让位态、同步通知 Bridge close 清理 sessionReady 而不反顶重连
      assert.equal(session.bridge.sessionReady, true);
      mock.getMainSocket().send(
        JSON.stringify({
          type: 'ACCOUNT_REVOKED',
          success: false,
          message: '登录已失效',
        }),
      );
      await waitFor(
        () => session.connectionState === 'yielded' && session.bridge.sessionReady === false,
        3000,
        'ACCOUNT_REVOKED 触发自动让位并清理 Bridge 在线会话态',
      );
    } finally {
      session.dispose();
      await mock.close();
    }
  });
});
