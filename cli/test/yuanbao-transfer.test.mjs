import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { AccountManager } from '../src/account-manager.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';
import { ControlServer } from '../src/server.mjs';
import {
  calculateMarketGoldFee,
  calculateMarketYuanbaoFee,
  executeYuanbaoTransfer,
} from '../src/yuanbao-transfer.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-yuanbao-'));

before(async () => {
  await new ScriptUpdater({ scriptPath: DEFAULT_SCRIPT_PATH }).ensureScriptReady();
});

after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/**
 * 轮询等待条件满足，超时抛出可读错误。
 *
 * @param {Function} predicate 条件函数
 * @param {number} [timeoutMs=4000] 最大等待毫秒
 * @param {string} [label='条件'] 超时描述
 */
async function waitFor(predicate, timeoutMs = 4000, label = '条件') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`等待超时：${label}`);
}

/**
 * 启动高仿真多角色商会 Mock 游戏服务端，真实模拟仓库取物、商店购买、商会定向挂单/购买/撤单/领取与角色状态回推。
 *
 * @param {object} config 初始角色字典与行为钩子
 */
async function startMarketMockServer({
  rolesByUsername,
  omitCreateListingId = false,
  omitClaimGoldField = false,
  failBuyForUsernames = new Set(),
  failClaimForUsernames = new Set(),
  staleArchiveOnceUsernames = new Set(),
  staleOnMineAfterCreateOnce = false,
  staleOnClaimOnce = false,
  staleOnClaimUsername = 'main_stale',
  marketDelayMs = 0,
} = {}) {
  let nextBagId = 9000;
  let nextListingId = 50000;
  let nextClaimId = 80000;

  const shopItems = [
    { id: 3001, name: '首乌丹', price: 500, currencyType: 1, type: 2 },
    { id: 3002, name: '元宝首乌丹', price: 10, currencyType: 2, type: 2 },
  ];

  const state = {
    roles: new Map(),
    listings: new Map(),
    claimsByRoleId: new Map(),
    events: [],
    activeSockets: new Set(),
  };

  for (const [username, spec] of Object.entries(rolesByUsername)) {
    state.roles.set(username, {
      username,
      viewVersion: 1,
      role: {
        id: spec.id,
        nickname: spec.nickname,
        level: 50,
        sect: 9,
        mapId: 4,
        money: spec.money ?? 50000,
        yuanbao: spec.yuanbao ?? 0,
        currentExp: 1000,
        combatPower: 10000,
        settings: '{}',
      },
      bagItems: structuredClone(spec.bagItems || []),
      warehouseItems: structuredClone(spec.warehouseItems || []),
    });
    state.claimsByRoleId.set(spec.id, structuredClone(spec.initialClaims || []));
  }

  /**
   * 构造符合 CharacterStore.setCharacterData 协议的完整角色数据载荷。
   */
  function buildRoleInfo(entry) {
    entry.viewVersion += 1;
    return {
      viewVersion: entry.viewVersion,
      role: { ...entry.role },
      levelTmpls: [{ level: 50, upgradeExp: 200000, hp: 3000, mp: 1500 }],
      equipments: [],
      bagItems: structuredClone(entry.bagItems),
      warehouse: {
        items: structuredClone(entry.warehouseItems),
        equips: [],
      },
      skills: [],
      gemInfo: [],
      equipSets: [],
      allEquipTemplates: [],
      shopItems: structuredClone(shopItems),
      maps: [{ id: 4, name: '洛阳', mapType: 1, npcs: '[]' }],
    };
  }

  const httpServer = http.createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

  wss.on('connection', (ws, req) => {
    state.activeSockets.add(ws);
    const url = new URL(req.url || '/ws', 'http://127.0.0.1');
    ws.on('close', () => state.activeSockets.delete(ws));

    if (url.searchParams.get('lane')) {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'CHANNEL_BIND') {
          ws.send(JSON.stringify({ type: 'CHANNEL_READY', success: true }));
        }
      });
      return;
    }

    let currentEntry = null;
    let isStaleConnection = false;

    ws.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      const payload = msg.payload || {};

      if (msg.type === 'LOGIN') {
        const entry = state.roles.get(payload.username);
        if (!entry) {
          ws.send(JSON.stringify({ type: 'LOGIN_RESPONSE', success: false, message: '账号不存在' }));
          return;
        }
        currentEntry = entry;
        entry.loginCount = (entry.loginCount || 0) + 1;
        // 首次连接若命中 staleArchiveOnceUsernames，则该连接的所有商会指令均报「角色存档已更新」，直到客户端重连建立新连接
        if (staleArchiveOnceUsernames.has(entry.username)) {
          staleArchiveOnceUsernames.delete(entry.username);
          isStaleConnection = true;
        } else {
          isStaleConnection = false;
        }
        ws.send(
          JSON.stringify({
            type: 'LOGIN_RESPONSE',
            success: true,
            data: { status: 'OK', sessionToken: `tok_${entry.username}` },
          }),
        );
        return;
      }

      if (!currentEntry) return;

      if (msg.type === 'ENTER_GAME') {
        ws.send(
          JSON.stringify({
            type: 'ENTER_GAME_RESPONSE',
            success: true,
            data: buildRoleInfo(currentEntry),
          }),
        );
        return;
      }

      if (msg.type === 'GET_ARTIFACT_SKILLS') {
        ws.send(JSON.stringify({ type: 'GET_ARTIFACT_SKILLS_RESPONSE', success: true, data: [] }));
        return;
      }

      if (msg.type === 'COMBAT_STOP') {
        state.events.push({ type: 'COMBAT_STOP', username: currentEntry.username });
        ws.send(
          JSON.stringify({
            type: 'COMBAT_STATE',
            success: true,
            data: { stage: 'idle', sessionId: 1, sequence: 100 },
          }),
        );
        return;
      }

      if (msg.type === 'WAREHOUSE_WITHDRAW') {
        state.events.push({
          type: 'WAREHOUSE_WITHDRAW',
          username: currentEntry.username,
          payload,
        });
        const wh = currentEntry.warehouseItems.find((w) => Number(w.id) === Number(payload.warehouseItemId));
        const count = Math.floor(Number(payload.count) || 0);
        if (!wh || count <= 0 || wh.count < count) {
          ws.send(
            JSON.stringify({
              type: 'WAREHOUSE_WITHDRAW_RESPONSE',
              success: false,
              message: '仓库物品数量不足',
            }),
          );
          return;
        }
        wh.count -= count;
        if (wh.count <= 0) {
          currentEntry.warehouseItems = currentEntry.warehouseItems.filter((w) => w !== wh);
        }
        currentEntry.bagItems.push({
          id: ++nextBagId,
          itemId: wh.itemId,
          count,
          isBound: Boolean(wh.isBound),
          itemTmpl: structuredClone(wh.itemTmpl),
        });
        ws.send(
          JSON.stringify({
            type: 'WAREHOUSE_WITHDRAW_RESPONSE',
            success: true,
            data: buildRoleInfo(currentEntry),
          }),
        );
        return;
      }

      if (msg.type === 'SHOP_BUY') {
        state.events.push({ type: 'SHOP_BUY', username: currentEntry.username, payload });
        const item = shopItems.find((s) => Number(s.id) === Number(payload.shopItemId));
        const count = Math.floor(Number(payload.count) || 0);
        if (!item || count <= 0) {
          ws.send(JSON.stringify({ type: 'SHOP_BUY_RESPONSE', success: false, message: '商品不存在' }));
          return;
        }
        const cost = item.price * count;
        if (currentEntry.role.money < cost) {
          ws.send(JSON.stringify({ type: 'SHOP_BUY_RESPONSE', success: false, message: '铜币不足' }));
          return;
        }
        currentEntry.role.money -= cost;
        currentEntry.bagItems.push({
          id: ++nextBagId,
          itemId: item.id,
          count,
          isBound: false,
          itemTmpl: { id: item.id, name: item.name, type: 2, price: item.price },
        });
        ws.send(
          JSON.stringify({
            type: 'SHOP_BUY_RESPONSE',
            success: true,
            data: buildRoleInfo(currentEntry),
          }),
        );
        return;
      }

      if (msg.type === 'MARKET_COMMAND') {
        const { action, requestId } = payload;
        state.events.push({
          type: 'MARKET_COMMAND',
          username: currentEntry.username,
          action,
          payload,
        });
        if (marketDelayMs > 0) {
          await new Promise((r) => setTimeout(r, marketDelayMs));
        }
        if (isStaleConnection) {
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: false,
              message: '角色存档已更新，请重新登录后重试',
              data: { requestId, action },
            }),
          );
          return;
        }

        if (action === 'inventory') {
          const assets = currentEntry.bagItems.map((b) => ({
            kind: 'BAG',
            bag: {
              id: b.id,
              itemId: b.itemId,
              count: b.count,
              isBound: Boolean(b.isBound),
            },
            display: {
              itemName: b.itemTmpl?.name || '',
            },
          }));
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: { requestId, action: 'inventory', assets },
            }),
          );
          return;
        }

        if (action === 'mine') {
          if (state._triggerStaleNextMine) {
            state._triggerStaleNextMine = false;
            isStaleConnection = true;
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '角色存档已更新，请重新登录后重试',
                data: { requestId, action: 'mine' },
              }),
            );
            return;
          }
          const roleId = currentEntry.role.id;
          const listings = [...state.listings.values()].filter(
            (l) => Number(l.owner_id) === Number(roleId) && l.state === 'OPEN',
          );
          const claims = state.claimsByRoleId.get(roleId) || [];
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'mine',
                listings: structuredClone(listings),
                offers: [],
                claims: structuredClone(claims),
                claimTotal: claims.length,
              },
            }),
          );
          return;
        }

        if (action === 'create') {
          const assetReq = payload.assets?.[0];
          const bag = currentEntry.bagItems.find((b) => String(b.id) === String(assetReq?.id));
          if (!bag || bag.isBound || bag.count < (assetReq?.count || 1)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '背包可上架物品不足',
                data: { requestId, action: 'create' },
              }),
            );
            return;
          }
          bag.count -= assetReq.count || 1;
          if (bag.count <= 0) {
            currentEntry.bagItems = currentEntry.bagItems.filter((b) => b !== bag);
          }

          const listingId = ++nextListingId;
          const listing = {
            id: listingId,
            owner_id: currentEntry.role.id,
            owner_name: currentEntry.role.nickname,
            mode: payload.mode,
            state: 'OPEN',
            price: Number(payload.price),
            currency: Number(payload.currency),
            target_id: Number(payload.targetId),
            assets: [
              {
                kind: 'BAG',
                bag: { id: bag.id, itemId: bag.itemId, count: assetReq.count || 1, isBound: false },
                display: { itemName: bag.itemTmpl?.name || '首乌丹' },
              },
            ],
          };
          state.listings.set(listingId, listing);

          const respData = {
            requestId,
            action: 'create',
            roleInfo: buildRoleInfo(currentEntry),
          };
          if (!omitCreateListingId) {
            respData.listingId = listingId;
          } else if (staleOnMineAfterCreateOnce && !state._usedStaleMineAfterCreate) {
            state._usedStaleMineAfterCreate = true;
            state._triggerStaleNextMine = true;
          }
          ws.send(JSON.stringify({ type: 'MARKET_RESPONSE', success: true, data: respData }));
          return;
        }

        if (action === 'buy') {
          if (failBuyForUsernames.has(currentEntry.username)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '模拟交易系统繁忙导致购买失败',
                data: { requestId, action: 'buy' },
              }),
            );
            return;
          }
          const listing = state.listings.get(Number(payload.listingId));
          if (!listing || listing.state !== 'OPEN') {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '挂单不存在或已售出',
                data: { requestId, action: 'buy' },
              }),
            );
            return;
          }
          if (Number(listing.target_id) !== Number(currentEntry.role.id)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '定向挂单目标角色不匹配',
                data: { requestId, action: 'buy' },
              }),
            );
            return;
          }
          if (payload.currency != null && Number(payload.currency) !== Number(listing.currency)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '挂单货币类型不匹配',
                data: { requestId, action: 'buy' },
              }),
            );
            return;
          }

          if (Number(listing.currency) === 1) {
            if (currentEntry.role.money < listing.price) {
              ws.send(
                JSON.stringify({
                  type: 'MARKET_RESPONSE',
                  success: false,
                  message: '铜币余额不足',
                  data: { requestId, action: 'buy' },
                }),
              );
              return;
            }

            currentEntry.role.money -= listing.price;
            listing.state = 'SOLD';

            const fee = Math.floor((listing.price + 19) / 20);
            const net = listing.price - fee;

            // 卖家进入待领金币（使用真实游戏服务端字段 gold，单位为整数铜币）
            state.claimsByRoleId.get(listing.owner_id).push({
              id: ++nextClaimId,
              reason: `售出给 ${currentEntry.role.nickname}`,
              assets: [],
              gold: omitClaimGoldField ? 0 : net,
              ...(omitClaimGoldField ? { _hiddenGold: net } : {}),
              recharge: 0,
              gift: 0,
            });
          } else {
            if (currentEntry.role.yuanbao < listing.price) {
              ws.send(
                JSON.stringify({
                  type: 'MARKET_RESPONSE',
                  success: false,
                  message: '元宝余额不足',
                  data: { requestId, action: 'buy' },
                }),
              );
              return;
            }

            currentEntry.role.yuanbao -= listing.price;
            listing.state = 'SOLD';

            const fee = Math.ceil(listing.price / 100);
            const net = listing.price - fee;

            // 卖家进入待领元宝（使用真实游戏服务端字段 recharge/gift）
            state.claimsByRoleId.get(listing.owner_id).push({
              id: ++nextClaimId,
              reason: `售出给 ${currentEntry.role.nickname}`,
              assets: [],
              gold: 0,
              recharge: net,
              gift: 0,
            });
          }
          // 买家进入待领首乌丹
          state.claimsByRoleId.get(currentEntry.role.id).push({
            id: ++nextClaimId,
            reason: '购买商品',
            assets: structuredClone(listing.assets),
            gold: 0,
            recharge: 0,
            gift: 0,
          });

          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'buy',
                roleInfo: buildRoleInfo(currentEntry),
              },
            }),
          );
          return;
        }

        if (action === 'cancel') {
          const listing = state.listings.get(Number(payload.listingId));
          if (!listing || listing.state !== 'OPEN') {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '挂单已无法撤回',
                data: { requestId, action: 'cancel' },
              }),
            );
            return;
          }
          listing.state = 'CANCELLED';
          // 撤单退回的首乌丹进入卖家待领取（纯物品、无元宝）
          state.claimsByRoleId.get(listing.owner_id).push({
            id: ++nextClaimId,
            reason: '挂单下架退回',
            assets: structuredClone(listing.assets),
            gold: 0,
            recharge: 0,
            gift: 0,
          });
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'cancel',
                roleInfo: buildRoleInfo(currentEntry),
              },
            }),
          );
          return;
        }

        if (action === 'claim') {
          if (
            staleOnClaimOnce &&
            !state._usedStaleClaim &&
            currentEntry.username === staleOnClaimUsername
          ) {
            state._usedStaleClaim = true;
            isStaleConnection = true;
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '角色存档已更新，请重新登录后重试',
                data: { requestId, action: 'claim' },
              }),
            );
            return;
          }
          if (failClaimForUsernames.has(currentEntry.username)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '模拟商会系统临时繁忙无法领款',
                data: { requestId, action: 'claim' },
              }),
            );
            return;
          }
          const claims = state.claimsByRoleId.get(currentEntry.role.id) || [];
          const idx = claims.findIndex((c) => Number(c.id) === Number(payload.claimId));
          if (idx < 0) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '待领记录不存在',
                data: { requestId, action: 'claim' },
              }),
            );
            return;
          }
          const [claim] = claims.splice(idx, 1);
          const yb = (claim.recharge || 0) + (claim.gift || 0);
          if (yb > 0) {
            currentEntry.role.yuanbao += yb;
          }
          const gold = Math.floor(Number(claim.gold || claim._hiddenGold) || 0);
          if (gold > 0) {
            currentEntry.role.money += gold;
          }
          if (Array.isArray(claim.assets)) {
            for (const asset of claim.assets) {
              if (asset.kind === 'BAG' && asset.bag) {
                currentEntry.bagItems.push({
                  id: ++nextBagId,
                  itemId: asset.bag.itemId,
                  count: asset.bag.count || 1,
                  isBound: Boolean(asset.bag.isBound),
                  itemTmpl: { id: asset.bag.itemId, name: asset.display?.itemName || '首乌丹' },
                });
              }
            }
          }
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'claim',
                roleInfo: buildRoleInfo(currentEntry),
              },
            }),
          );
        }
      }
    });
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  return {
    serverUrl: `http://127.0.0.1:${port}`,
    state,
    async close() {
      for (const ws of state.activeSockets) ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

describe('小号元宝通过首乌丹定向交易一键归集全链路测试', () => {
  it('覆盖自动仓库取物+商店补买+SHOP_BUY_RESPONSE同步+跳过<=1元宝与离线+mine定位listingId+小号领首乌丹+大号claim领元宝与托管恢复', async () => {
    const gameMock = await startMarketMockServer({
      // 故意省略 create 响应中的 listingId，验证自动查 mine 定位新 OPEN 定向挂单的完整路径
      omitCreateListingId: true,
      rolesByUsername: {
        main_user: {
          id: 1001,
          nickname: '乔峰',
          money: 50000,
          yuanbao: 100,
          bagItems: [
            // 1 颗非绑首乌丹 + 2 颗绑定首乌丹（绑定款不可上架，应被忽略）
            { id: 8101, itemId: 3001, count: 1, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
            { id: 8102, itemId: 3001, count: 2, isBound: true, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [
            // 仓库 1 颗非绑首乌丹 + 1 颗绑定首乌丹
            { id: 7101, itemId: 3001, count: 1, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
            { id: 7102, itemId: 3001, count: 1, isBound: true, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
        },
        alt_1: { id: 2001, nickname: '虚竹', yuanbao: 1000 },
        alt_2: { id: 2002, nickname: '段誉', yuanbao: 500 },
        alt_3: { id: 2003, nickname: '王语嫣', yuanbao: 205 },
        alt_one: { id: 2004, nickname: '一元宝号', yuanbao: 1 },
        alt_zero: { id: 2005, nickname: '零元宝号', yuanbao: 0 },
        alt_offline: { id: 2006, nickname: '离线小号', yuanbao: 800 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-ok');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 201);
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '大号-乔峰',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_user',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt1 = await createAcc({
        label: '小号1',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_1',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt2 = await createAcc({
        label: '小号2',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_2',
        password: 'pw',
      });
      const alt3 = await createAcc({
        label: '小号3',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_3',
        password: 'pw',
      });
      const altOne = await createAcc({
        label: '一元宝小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_one',
        password: 'pw',
      });
      const altZero = await createAcc({
        label: '零元宝小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_zero',
        password: 'pw',
      });
      const altOffline = await createAcc({
        label: '离线小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_offline',
        password: 'pw',
      });

      // 上线除离线号之外的全部账号
      for (const acc of [mainAcc, alt1, alt2, alt3, altOne, altZero]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, alt1, alt2, alt3, altOne, altZero].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ) &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(alt1.id).controller.enabled === true,
        5000,
        '全部目标账号上线且大号与小号1托管开启',
      );

      // 模拟大号与小号1正在战斗中，验证自动停战
      manager.requireSession(mainAcc.id).gameClient.battleState.stage = 'fighting';
      manager.requireSession(alt1.id).gameClient.battleState.stage = 'fighting';

      // 调用 POST /api/accounts/transfer-yuanbao（省略 altAccountIds 测试自动发现同区服全部 alt）
      const res = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          reserveYuanbao: 0,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.currency, 'yuanbao');
      assert.equal(body.mainAccountId, mainAcc.id);
      assert.equal(typeof body.seq, 'number');
      assert.deepEqual(body.autoSupply, {
        withdrawnFromWarehouse: 1,
        boughtFromShop: 1,
      });

      // 1000 (fee 10, net 990) + 500 (fee 5, net 495) + 205 (fee 3, net 202)
      assert.equal(body.totalGross, 1705);
      assert.equal(body.totalFee, 18);
      assert.equal(body.totalNet, 1687);
      assert.equal(body.claimedYuanbao, 1687);

      const byId = new Map(body.results.map((r) => [r.accountId, r]));
      assert.deepEqual(byId.get(alt1.id), {
        accountId: alt1.id,
        label: '小号1',
        roleName: '虚竹',
        status: 'ok',
        grossYuanbao: 1000,
        feeYuanbao: 10,
        netYuanbao: 990,
        reason: '',
      });
      assert.deepEqual(byId.get(alt2.id), {
        accountId: alt2.id,
        label: '小号2',
        roleName: '段誉',
        status: 'ok',
        grossYuanbao: 500,
        feeYuanbao: 5,
        netYuanbao: 495,
        reason: '',
      });
      assert.deepEqual(byId.get(alt3.id), {
        accountId: alt3.id,
        label: '小号3',
        roleName: '王语嫣',
        status: 'ok',
        grossYuanbao: 205,
        feeYuanbao: 3,
        netYuanbao: 202,
        reason: '',
      });
      assert.equal(byId.get(altOne.id).status, 'skipped');
      assert.equal(byId.get(altOne.id).reason, '可转元宝不足 2（扣除 1% 商会税后实收为 0）');
      assert.equal(byId.get(altZero.id).status, 'skipped');
      assert.equal(byId.get(altZero.id).reason, '无可用元宝');
      assert.equal(byId.get(altOffline.id).status, 'skipped');
      assert.equal(byId.get(altOffline.id).reason, '账号未在线');

      // 验证大号实时元宝与铜币同步（原 100 + 1687 = 1787；铜币 50000 - 500 = 49500）
      const mainSession = manager.requireSession(mainAcc.id);
      assert.equal(mainSession.characterStore.role.yuanbao, 1787);
      assert.equal(mainSession.characterStore.role.money, 49500);

      // 验证返回 accounts 快照中大号元宝已同步
      const mainSummary = body.accounts.find((a) => a.id === mainAcc.id);
      assert.equal(mainSummary.role.yuanbao, 1787);

      // 验证每个成功小号均收到了首乌丹且元宝归零
      for (const username of ['alt_1', 'alt_2', 'alt_3']) {
        const mockRole = gameMock.state.roles.get(username);
        assert.equal(mockRole.role.yuanbao, 0);
        assert.ok(
          mockRole.bagItems.some((b) => b.itemTmpl?.name === '首乌丹' && b.count >= 1),
          `${username} 应从商会待领取领回首乌丹`,
        );
      }

      // 验证大号与小号1均收到了 COMBAT_STOP 且结束后已自动恢复托管
      const stoppedUsers = new Set(
        gameMock.state.events.filter((e) => e.type === 'COMBAT_STOP').map((e) => e.username),
      );
      assert.ok(stoppedUsers.has('main_user'));
      assert.ok(stoppedUsers.has('alt_1'));
      assert.equal(mainSession.controller.enabled, true, '大号应自动恢复原托管态');
      assert.equal(manager.requireSession(alt1.id).controller.enabled, true, '小号1应自动恢复原托管态');
      assert.equal(manager.requireSession(alt2.id).controller.enabled, false, '原本未托管的小号2不应误启动托管');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('覆盖保留元宝、小号购买失败自动撤单兜底、继续处理后续小号、托管恢复与参数校验', async () => {
    const gameMock = await startMarketMockServer({
      omitCreateListingId: false,
      failBuyForUsernames: new Set(['alt_fail']),
      rolesByUsername: {
        main_user: {
          id: 3001,
          nickname: '段正淳',
          money: 200, // 故意铜币不足 500，供后面测铜币不足校验
          yuanbao: 50,
          bagItems: [
            { id: 8201, itemId: 3001, count: 2, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [],
        },
        alt_fail: { id: 4001, nickname: '失败小号', yuanbao: 300 },
        alt_ok: { id: 4002, nickname: '成功小号', yuanbao: 250 },
        alt_edge: { id: 4003, nickname: '留后剩1号', yuanbao: 51 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-fail');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_user',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altFail = await createAcc({
        label: '购买失败号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_fail',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altOk = await createAcc({
        label: '正常归集号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_ok',
        password: 'pw',
      });
      const altEdge = await createAcc({
        label: '保留后剩1号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_edge',
        password: 'pw',
      });

      // 未在线时直接调用返回 400
      const offlineMainRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id }),
      });
      assert.equal(offlineMainRes.status, 400);

      for (const acc of [mainAcc, altFail, altOk, altEdge]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, altFail, altOk, altEdge].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ) &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(altFail.id).controller.enabled === true,
        5000,
        '全部测试号上线并开启托管',
      );

      // 非法 reserveYuanbao 校验返回 400
      const badReserveRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id, reserveYuanbao: -10 }),
      });
      assert.equal(badReserveRes.status, 400);

      // 执行归集：reserveYuanbao = 50 -> altFail(转250但buy失败需cancel) + altOk(转200成功) + altEdge(剩1跳过)
      const res = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          altAccountIds: [altFail.id, altOk.id, altEdge.id],
          reserveYuanbao: 50,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.totalGross, 200);
      assert.equal(body.totalFee, 2);
      assert.equal(body.totalNet, 198);
      assert.equal(body.claimedYuanbao, 198);
      assert.deepEqual(body.autoSupply, { withdrawnFromWarehouse: 0, boughtFromShop: 0 });

      const byId = new Map(body.results.map((r) => [r.accountId, r]));
      assert.equal(byId.get(altFail.id).status, 'failed');
      assert.ok(byId.get(altFail.id).reason.includes('模拟交易系统繁忙导致购买失败'));
      assert.deepEqual(byId.get(altOk.id), {
        accountId: altOk.id,
        label: '正常归集号',
        roleName: '成功小号',
        status: 'ok',
        grossYuanbao: 200,
        feeYuanbao: 2,
        netYuanbao: 198,
        reason: '',
      });
      assert.equal(byId.get(altEdge.id).status, 'skipped');
      assert.equal(byId.get(altEdge.id).reason, '可转元宝不足 2（扣除 1% 商会税后实收为 0）');

      // 验证购买失败后大号发出了 cancel 撤单指令，且大号只领取了元宝（50 + 198 = 248），小号保留恰好 50
      const cancelEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.username === 'main_user' && e.action === 'cancel',
      );
      assert.equal(cancelEvents.length, 1, '购买失败后大号必须自动发送 cancel 撤单');
      assert.equal(manager.requireSession(mainAcc.id).characterStore.role.yuanbao, 248);
      assert.equal(manager.requireSession(altOk.id).characterStore.role.yuanbao, 50);

      // 验证大号与失败小号均恢复了原托管态
      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true);
      assert.equal(manager.requireSession(altFail.id).controller.enabled, true);

      // 此时大号背包非绑首乌丹已耗尽且铜币仅 200 < 500：再次归集应返回 400 且 finally 恢复托管
      const noMoneyRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          altAccountIds: [altFail.id],
          reserveYuanbao: 0,
        }),
      });
      assert.equal(noMoneyRes.status, 400);
      const noMoneyBody = await noMoneyRes.json();
      assert.ok(noMoneyBody.error.includes('铜币不足'));
      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true, '异常失败后也应恢复大号托管');
      assert.equal(manager.requireSession(altFail.id).controller.enabled, true, '异常失败后也应恢复小号托管');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归验证：开启高频看门狗不误断连接、同服并发 409 防重入锁、大号领款失败不丢成交明细且尊重期间手动暂停', async () => {
    const gameMock = await startMarketMockServer({
      failClaimForUsernames: new Set(['main_user']),
      marketDelayMs: 45,
      rolesByUsername: {
        main_user: {
          id: 5001,
          nickname: '无崖子',
          money: 50000,
          yuanbao: 10,
          bagItems: [
            { id: 8301, itemId: 3001, count: 3, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [],
        },
        alt_wd: { id: 6001, nickname: '苏星河', yuanbao: 400 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-watchdog');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        // 高频看门狗（30ms）+ 零冷却，验证归集耗时 >180ms 期间看门狗绝不误断连接
        watchdogIntervalMs: 30,
        recoveryCooldownMs: 0,
        autoResumeSettleMs: 20,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '看门狗大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_user',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altAcc = await createAcc({
        label: '看门狗小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_wd',
        password: 'pw',
        autopilotEnabled: true,
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online' &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(altAcc.id).controller.enabled === true,
        5000,
        '看门狗测试账号上线并开启托管',
      );
      await new Promise((r) => setTimeout(r, 10));

      // 并发发起两次归集：一个应正常执行，另一个应命中同区服 409 防重入锁
      const p1 = fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id, reserveYuanbao: 0 }),
      });

      await new Promise((r) => setTimeout(r, 20));
      const p2 = fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id, reserveYuanbao: 0 }),
      });

      // 归集飞行期间，用户手动点击暂停小号托管，验证 finally 不会强行违背用户意图重启它
      await fetch(`${url}/api/accounts/${altAcc.id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pauseAutopilot' }),
      });

      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(res2.status, 409, '同区服并发归集请求应返回 409');
      assert.equal(res1.status, 200, '大号 claim 失败时仍应返回 200 而非 500 丢失成交结果');

      const body1 = await res1.json();
      assert.equal(body1.ok, true);
      assert.equal(body1.totalGross, 400);
      assert.equal(body1.totalFee, 4);
      assert.equal(body1.totalNet, 396);
      assert.equal(body1.claimedYuanbao, 0, '大号 claim 被模拟拒绝时 claimedYuanbao 应为 0');
      assert.equal(body1.results.length, 1);
      assert.equal(body1.results[0].status, 'ok');
      assert.equal(body1.results[0].netYuanbao, 396);

      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true, '大号应自动恢复托管');
      assert.equal(
        manager.requireSession(altAcc.id).controller.enabled,
        false,
        '归集期间用户手动暂停的小号不得在 finally 中被强行重新启动',
      );
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('覆盖刚重启时大号与小号返回「角色存档已更新，请重新登录后重试」自动重连刷新并一次归集成功 + 常驻会话自愈', async () => {
    const gameMock = await startMarketMockServer({
      omitCreateListingId: true,
      staleOnMineAfterCreateOnce: true,
      staleOnClaimOnce: true,
      staleArchiveOnceUsernames: new Set(['main_stale', 'alt_stale_1', 'alt_bg_heal']),
      rolesByUsername: {
        main_stale: {
          id: 9101,
          nickname: '天山童姥',
          money: 50000,
          yuanbao: 50,
          bagItems: [
            { id: 8901, itemId: 3001, count: 5, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [],
        },
        alt_stale_1: { id: 9201, nickname: '梅剑', yuanbao: 600 },
        alt_stale_2: { id: 9202, nickname: '兰剑', yuanbao: 300 },
        alt_bg_heal: { id: 9203, nickname: '菊剑', yuanbao: 0 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-stale-archive');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 40,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 20,
        staleSaveReconnectCooldownMs: 50,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '存档刷新大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_stale',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt1 = await createAcc({
        label: '存档刷新小号1',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_stale_1',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt2 = await createAcc({
        label: '正常小号2',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_stale_2',
        password: 'pw',
      });
      const altBg = await createAcc({
        label: '后台自愈小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_bg_heal',
        password: 'pw',
      });

      for (const acc of [mainAcc, alt1, alt2, altBg]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, alt1, alt2, altBg].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ),
        5000,
        '全部存档测试账号首次上线',
      );

      // 1. 验证后台常驻会话收到「角色存档已更新」回包时立即自动重连自愈
      const bgSession = manager.requireSession(altBg.id);
      bgSession.gameClient.send('MARKET_COMMAND', { action: 'inventory', requestId: 'bg_check_1' });
      await waitFor(
        () =>
          (gameMock.state.roles.get('alt_bg_heal').loginCount || 0) >= 2 &&
          bgSession.connectionState === 'online',
        4000,
        '常驻会话命中角色存档已更新后自动重连上线',
      );

      // 2. 验证立即点击归集元宝：大号与小号1连接均处于旧存档态，自动重连重试后一次全部成功！
      const res = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          altAccountIds: [alt1.id, alt2.id],
          reserveYuanbao: 0,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.totalGross, 900);
      assert.equal(body.totalFee, 9);
      assert.equal(body.totalNet, 891);
      assert.equal(body.claimedYuanbao, 891);
      assert.ok(body.results.every((r) => r.status === 'ok'), '自动重连重试后所有小号均应归集成功');
      const mainCreateEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.username === 'main_stale' && e.action === 'create',
      );
      assert.equal(
        mainCreateEvents.length,
        2,
        'create 成功后仅 mine 命中存档更新时只重查 mine，绝不重复发送 create 建单',
      );
      assert.ok((gameMock.state.roles.get('main_stale').loginCount || 0) >= 3);
      assert.ok((gameMock.state.roles.get('alt_stale_1').loginCount || 0) >= 2);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('手续费公式单元测试：元宝 1% 向上取整与金币 5% 纯整数向上取整（覆盖 140/280 浮点敏感边界）', () => {
    assert.equal(calculateMarketYuanbaoFee(0), 0);
    assert.equal(calculateMarketYuanbaoFee(1), 1);
    assert.equal(calculateMarketYuanbaoFee(100), 1);
    assert.equal(calculateMarketYuanbaoFee(101), 2);
    assert.equal(calculateMarketYuanbaoFee(205), 3);
    assert.equal(calculateMarketYuanbaoFee(1000), 10);

    assert.equal(calculateMarketGoldFee(0), 0);
    assert.equal(calculateMarketGoldFee(-100), 0);
    assert.equal(calculateMarketGoldFee(1), 1);
    assert.equal(calculateMarketGoldFee(2), 1);
    assert.equal(calculateMarketGoldFee(19), 1);
    assert.equal(calculateMarketGoldFee(20), 1);
    assert.equal(calculateMarketGoldFee(21), 2);
    // 140 * 0.05 = 7.000000000000001、280 * 0.05 = 14.000000000000002，纯整数运算必须精准等于 7 与 14
    assert.equal(calculateMarketGoldFee(140), 7);
    assert.equal(calculateMarketGoldFee(280), 14);
    assert.equal(calculateMarketGoldFee(10000), 500);
    assert.equal(calculateMarketGoldFee(100001), 5001);
    assert.equal(calculateMarketGoldFee(2000000000), 100000000);
  });

  it('金币归集全链路：自动补给首乌丹+reserveCopper+5%精准税(含140/280)+跳过<=1铜与离线+不误领元宝/物品待领+托管恢复', async () => {
    const gameMock = await startMarketMockServer({
      omitCreateListingId: true,
      rolesByUsername: {
        main_gold: {
          id: 11001,
          nickname: '慕容复',
          money: 50000,
          yuanbao: 100,
          bagItems: [
            { id: 9101, itemId: 3001, count: 1, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
            { id: 9102, itemId: 3001, count: 2, isBound: true, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [
            { id: 7201, itemId: 3001, count: 1, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
            { id: 7202, itemId: 3001, count: 1, isBound: true, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          initialClaims: [
            // 大号原有待领元宝与待领物品：金币归集阶段 6 绝不得误领
            { id: 79001, reason: '历史元宝售出', assets: [], gold: 0, recharge: 88, gift: 0 },
            {
              id: 79002,
              reason: '历史下架物品',
              assets: [{ kind: 'BAG', bag: { id: 9999, itemId: 3001, count: 1, isBound: false }, display: { itemName: '首乌丹' } }],
              gold: 0,
              recharge: 0,
              gift: 0,
            },
          ],
        },
        gold_alt_1: { id: 12001, nickname: '邓百川', money: 110000, yuanbao: 500 },
        gold_alt_2: { id: 12002, nickname: '公冶乾', money: 10140, yuanbao: 500 },
        gold_alt_3: { id: 12003, nickname: '包不同', money: 10280, yuanbao: 500 },
        gold_alt_one: { id: 12004, nickname: '剩一铜号', money: 10001 },
        gold_alt_zero: { id: 12005, nickname: '正好留足号', money: 10000 },
        gold_alt_less: { id: 12006, nickname: '余额不足号', money: 5000 },
        gold_alt_offline: { id: 12007, nickname: '离线金币号', money: 99999 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-gold-ok');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 201);
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '金币大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_gold',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt1 = await createAcc({
        label: '金币小号1',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_1',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt2 = await createAcc({
        label: '金币小号2',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_2',
        password: 'pw',
      });
      const alt3 = await createAcc({
        label: '金币小号3',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_3',
        password: 'pw',
      });
      const altOne = await createAcc({
        label: '剩一铜小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_one',
        password: 'pw',
      });
      const altZero = await createAcc({
        label: '零可转小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_zero',
        password: 'pw',
      });
      const altLess = await createAcc({
        label: '不足保留小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_less',
        password: 'pw',
      });
      const altOffline = await createAcc({
        label: '离线金币小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_alt_offline',
        password: 'pw',
      });

      for (const acc of [mainAcc, alt1, alt2, alt3, altOne, altZero, altLess]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, alt1, alt2, alt3, altOne, altZero, altLess].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ) &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(alt1.id).controller.enabled === true,
        5000,
        '金币归集账号上线且托管启动',
      );

      manager.requireSession(mainAcc.id).gameClient.battleState.stage = 'fighting';
      manager.requireSession(alt1.id).gameClient.battleState.stage = 'fighting';

      const res = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          currency: 'gold',
          reserveCopper: 10000,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.currency, 'gold');
      assert.equal(body.mainAccountId, mainAcc.id);
      assert.equal(typeof body.seq, 'number');
      assert.equal('claimedYuanbao' in body, false, '金币模式响应不应含 claimedYuanbao');
      assert.deepEqual(body.autoSupply, {
        withdrawnFromWarehouse: 1,
        boughtFromShop: 1,
      });

      // 100000 (fee 5000, net 95000) + 140 (fee 7, net 133) + 280 (fee 14, net 266)
      assert.equal(body.totalGross, 100420);
      assert.equal(body.totalFee, 5021);
      assert.equal(body.totalNet, 95399);
      assert.equal(body.claimedCopper, 95399);

      const byId = new Map(body.results.map((r) => [r.accountId, r]));
      assert.deepEqual(byId.get(alt1.id), {
        accountId: alt1.id,
        label: '金币小号1',
        roleName: '邓百川',
        status: 'ok',
        grossCopper: 100000,
        feeCopper: 5000,
        netCopper: 95000,
        reason: '',
      });
      assert.deepEqual(byId.get(alt2.id), {
        accountId: alt2.id,
        label: '金币小号2',
        roleName: '公冶乾',
        status: 'ok',
        grossCopper: 140,
        feeCopper: 7,
        netCopper: 133,
        reason: '',
      });
      assert.deepEqual(byId.get(alt3.id), {
        accountId: alt3.id,
        label: '金币小号3',
        roleName: '包不同',
        status: 'ok',
        grossCopper: 280,
        feeCopper: 14,
        netCopper: 266,
        reason: '',
      });
      assert.deepEqual(byId.get(altOne.id), {
        accountId: altOne.id,
        label: '剩一铜小号',
        roleName: '剩一铜号',
        status: 'skipped',
        grossCopper: 0,
        feeCopper: 0,
        netCopper: 0,
        reason: '可转铜币不足 2（扣除 5% 商会税后实收为 0）',
      });
      assert.deepEqual(byId.get(altZero.id), {
        accountId: altZero.id,
        label: '零可转小号',
        roleName: '正好留足号',
        status: 'skipped',
        grossCopper: 0,
        feeCopper: 0,
        netCopper: 0,
        reason: '无可用金币',
      });
      assert.deepEqual(byId.get(altLess.id), {
        accountId: altLess.id,
        label: '不足保留小号',
        roleName: '余额不足号',
        status: 'skipped',
        grossCopper: 0,
        feeCopper: 0,
        netCopper: 0,
        reason: '无可用金币',
      });
      assert.deepEqual(byId.get(altOffline.id), {
        accountId: altOffline.id,
        label: '离线金币小号',
        roleName: '',
        status: 'skipped',
        grossCopper: 0,
        feeCopper: 0,
        netCopper: 0,
        reason: '账号未在线',
      });

      // 验证全部 create 与 buy 指令均使用 currency: 1
      const createEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'create',
      );
      const buyEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'buy',
      );
      assert.equal(createEvents.length, 3);
      assert.equal(buyEvents.length, 3);
      assert.ok(createEvents.every((e) => e.payload.currency === 1));
      assert.ok(buyEvents.every((e) => e.payload.currency === 1));

      // 验证大号铜币 = 50000 - 500(买首乌丹) + 95399 = 144899，元宝保持 100 且历史元宝/物品待领项未被误领
      const mainSession = manager.requireSession(mainAcc.id);
      assert.equal(mainSession.characterStore.role.money, 144899);
      assert.equal(mainSession.characterStore.role.yuanbao, 100);
      const remainingMainClaims = gameMock.state.claimsByRoleId.get(11001) || [];
      assert.deepEqual(
        remainingMainClaims.map((c) => c.id),
        [79001, 79002],
        '金币归集不应误领大号历史元宝或纯物品待领记录',
      );

      // 验证每个成交小号精确保留 10000 铜币、元宝未变动且收到了首乌丹
      for (const username of ['gold_alt_1', 'gold_alt_2', 'gold_alt_3']) {
        const mockRole = gameMock.state.roles.get(username);
        assert.equal(mockRole.role.money, 10000);
        assert.equal(mockRole.role.yuanbao, 500);
        assert.ok(
          mockRole.bagItems.some((b) => b.itemTmpl?.name === '首乌丹' && b.count >= 1),
          `${username} 应从商会待领取领回首乌丹`,
        );
      }

      // 验证停战、托管恢复与 lastPause 清理
      const stoppedUsers = new Set(
        gameMock.state.events.filter((e) => e.type === 'COMBAT_STOP').map((e) => e.username),
      );
      assert.ok(stoppedUsers.has('main_gold'));
      assert.ok(stoppedUsers.has('gold_alt_1'));
      assert.equal(mainSession.controller.enabled, true);
      assert.equal(mainSession.controller.lastPause, null);
      assert.equal(manager.requireSession(alt1.id).controller.enabled, true);
      assert.equal(manager.requireSession(alt1.id).controller.lastPause, null);
      assert.equal(manager.requireSession(alt2.id).controller.enabled, false);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('金币归集边界：400参数校验、购买失败撤单回滚、最小可转2铜、缺省claim.gold回退差额统计与全跳过响应结构', async () => {
    const gameMock = await startMarketMockServer({
      omitCreateListingId: false,
      omitClaimGoldField: true,
      failBuyForUsernames: new Set(['gold_fail']),
      rolesByUsername: {
        main_edge: {
          id: 13001,
          nickname: '段延庆',
          money: 20000,
          yuanbao: 20,
          bagItems: [
            { id: 9201, itemId: 3001, count: 2, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [],
        },
        gold_fail: { id: 14001, nickname: '购买失败金币号', money: 50000 },
        gold_min: { id: 14002, nickname: '最小二铜号', money: 102 },
        gold_skip: { id: 14003, nickname: '跳过一铜号', money: 101 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-gold-edge');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 30,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '边界大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_edge',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altFail = await createAcc({
        label: '失败金币号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_fail',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altMin = await createAcc({
        label: '最小二铜小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_min',
        password: 'pw',
      });
      const altSkip = await createAcc({
        label: '跳过一铜小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'gold_skip',
        password: 'pw',
      });

      for (const acc of [mainAcc, altFail, altMin, altSkip]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, altFail, altMin, altSkip].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ) &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(altFail.id).controller.enabled === true,
        5000,
        '金币边界测试账号上线',
      );

      // 1. 非法 currency 返回 400
      for (const badCurrency of ['copper', 'GOLD', 1, true]) {
        const badRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mainAccountId: mainAcc.id, currency: badCurrency }),
        });
        assert.equal(badRes.status, 400);
        const badBody = await badRes.json();
        assert.equal(badBody.error, 'currency 仅支持 yuanbao 或 gold');
      }

      // 2. 非法 reserveCopper 返回 400
      for (const badReserve of [-1, 1.5, 'abc', Number.MAX_SAFE_INTEGER + 1, true]) {
        const badRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mainAccountId: mainAcc.id,
            currency: 'gold',
            reserveCopper: badReserve,
          }),
        });
        assert.equal(badRes.status, 400);
        const badBody = await badRes.json();
        assert.equal(badBody.error, 'reserveCopper 必须为非负整数');
      }

      // 3. 非法 reserveYuanbao（含超安全整数）返回 400
      for (const badReserve of [-1, 2.5, Number.MAX_SAFE_INTEGER + 1, false]) {
        const badRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mainAccountId: mainAcc.id,
            currency: 'yuanbao',
            reserveYuanbao: badReserve,
          }),
        });
        assert.equal(badRes.status, 400);
        const badBody = await badRes.json();
        assert.equal(badBody.error, 'reserveYuanbao 必须为非负整数');
      }

      // 4. currency 传 '' 或 null 时默认回退 yuanbao
      for (const emptyCurrency of ['', null]) {
        const fallbackRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mainAccountId: mainAcc.id,
            altAccountIds: [altSkip.id],
            currency: emptyCurrency,
          }),
        });
        assert.equal(fallbackRes.status, 200);
        const fallbackBody = await fallbackRes.json();
        assert.equal(fallbackBody.currency, 'yuanbao');
        assert.equal(fallbackBody.claimedYuanbao, 0);
        assert.equal('claimedCopper' in fallbackBody, false);
      }

      // 5. 金币模式全跳过快速返回路径（严格返回 currency: 'gold'、claimedCopper: 0 与 8 键铜币明细）
      const allSkipRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          altAccountIds: [altSkip.id],
          currency: 'gold',
          reserveCopper: 100,
        }),
      });
      assert.equal(allSkipRes.status, 200);
      const allSkipBody = await allSkipRes.json();
      assert.equal(allSkipBody.currency, 'gold');
      assert.equal(allSkipBody.claimedCopper, 0);
      assert.equal('claimedYuanbao' in allSkipBody, false);
      assert.deepEqual(allSkipBody.results, [
        {
          accountId: altSkip.id,
          label: '跳过一铜小号',
          roleName: '跳过一铜号',
          status: 'skipped',
          grossCopper: 0,
          feeCopper: 0,
          netCopper: 0,
          reason: '可转铜币不足 2（扣除 5% 商会税后实收为 0）',
        },
      ]);

      // 6. 购买失败自动撤单 + 继续处理最小 2 铜小号 + 回包省略 claim.gold 时通过 role.money 差额准确累计 claimedCopper
      const execRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          altAccountIds: [altFail.id, altMin.id, altSkip.id],
          currency: 'gold',
          reserveCopper: 100,
        }),
      });
      assert.equal(execRes.status, 200);
      const execBody = await execRes.json();
      assert.equal(execBody.ok, true);
      assert.equal(execBody.currency, 'gold');
      assert.equal(execBody.totalGross, 2);
      assert.equal(execBody.totalFee, 1);
      assert.equal(execBody.totalNet, 1);
      assert.equal(execBody.claimedCopper, 1, '省略 claim.gold 时应按领取前后 role.money 差额准确统计');

      const byId = new Map(execBody.results.map((r) => [r.accountId, r]));
      assert.equal(byId.get(altFail.id).status, 'failed');
      assert.ok(byId.get(altFail.id).reason.includes('模拟交易系统繁忙导致购买失败'));
      assert.deepEqual(byId.get(altMin.id), {
        accountId: altMin.id,
        label: '最小二铜小号',
        roleName: '最小二铜号',
        status: 'ok',
        grossCopper: 2,
        feeCopper: 1,
        netCopper: 1,
        reason: '',
      });
      assert.equal(byId.get(altSkip.id).status, 'skipped');

      const cancelEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.username === 'main_edge' && e.action === 'cancel',
      );
      assert.equal(cancelEvents.length, 1, '金币模式购买失败必须自动发送 cancel 撤单');
      assert.equal(manager.requireSession(mainAcc.id).characterStore.role.money, 20001);
      assert.equal(manager.requireSession(altMin.id).characterStore.role.money, 100);
      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true);
      assert.equal(manager.requireSession(altFail.id).controller.enabled, true);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('金币归集存档更新自愈：create后mine、小号buy、大号claim命中「角色存档已更新」均自动重连一次成功且不重复建单', async () => {
    const gameMock = await startMarketMockServer({
      omitCreateListingId: true,
      staleOnMineAfterCreateOnce: true,
      staleOnClaimOnce: true,
      staleOnClaimUsername: 'main_gold_stale',
      staleArchiveOnceUsernames: new Set(['main_gold_stale', 'alt_gold_stale_1']),
      rolesByUsername: {
        main_gold_stale: {
          id: 15101,
          nickname: '扫地僧',
          money: 10000,
          yuanbao: 0,
          bagItems: [
            { id: 9301, itemId: 3001, count: 5, isBound: false, itemTmpl: { id: 3001, name: '首乌丹' } },
          ],
          warehouseItems: [],
        },
        alt_gold_stale_1: { id: 15201, nickname: '玄慈', money: 20140 },
        alt_gold_stale_2: { id: 15202, nickname: '玄寂', money: 10000 },
      },
    });

    const dataDir = path.join(tempRoot, 'data-transfer-gold-stale');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 40,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 20,
        staleSaveReconnectCooldownMs: 50,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });

    try {
      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };

      const mainAcc = await createAcc({
        label: '金币存档大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_gold_stale',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt1 = await createAcc({
        label: '金币存档小号1',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_gold_stale_1',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt2 = await createAcc({
        label: '金币存档小号2',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_gold_stale_2',
        password: 'pw',
      });

      for (const acc of [mainAcc, alt1, alt2]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, alt1, alt2].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ) &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(alt1.id).controller.enabled === true,
        5000,
        '金币存档自愈测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          altAccountIds: [alt1.id, alt2.id],
          currency: 'gold',
          reserveCopper: 0,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      // 20140 (fee 1007, net 19133) + 10000 (fee 500, net 9500)
      assert.equal(body.ok, true);
      assert.equal(body.currency, 'gold');
      assert.equal(body.totalGross, 30140);
      assert.equal(body.totalFee, 1507);
      assert.equal(body.totalNet, 28633);
      assert.equal(body.claimedCopper, 28633);
      assert.ok(body.results.every((r) => r.status === 'ok'));

      const mainCreateEvents = gameMock.state.events.filter(
        (e) =>
          e.type === 'MARKET_COMMAND' && e.username === 'main_gold_stale' && e.action === 'create',
      );
      assert.equal(mainCreateEvents.length, 2, 'mine 命中存档更新只应重查 mine，绝不重复 create');
      assert.equal(manager.requireSession(mainAcc.id).characterStore.role.money, 38633);
      assert.ok((gameMock.state.roles.get('main_gold_stale').loginCount || 0) >= 3);
      assert.ok((gameMock.state.roles.get('alt_gold_stale_1').loginCount || 0) >= 2);
      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true);
      assert.equal(manager.requireSession(alt1.id).controller.enabled, true);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归验证：排空在途 bridge.waiter、inventory 慢响应只读自动重试兼容首包迟到响应，以及匹配 ERROR 包立即报错', async () => {
    const createMockSession = ({ id, roleTag, roleId, nickname, yuanbao = 0, bagItems = [] }, onSend) => {
      const client = new EventEmitter();
      client.isConnected = true;
      client.getBattleState = () => ({ stage: 'idle' });
      const logs = [];
      const session = {
        _disposed: false,
        emit() {},
        config: { id, label: nickname, roleTag, serverUrl: 'https://tl2.jayczee.top:11212', autopilotEnabled: false },
        connectionState: 'online',
        characterStore: {
          role: { id: roleId, nickname, money: 50000, yuanbao },
          bagItems,
          warehouseItems: [],
        },
        shopStore: { items: [] },
        bridge: { waiter: null, queryWaiters: new Map() },
        controller: {
          enabled: false,
          busy: false,
          pause() {},
          async start() {},
          log(msg, level) {
            logs.push({ msg, level });
          },
        },
        gameClient: client,
        logs,
      };
      client.send = (type, payload) => {
        onSend(session, type, payload);
        return true;
      };
      return session;
    };

    // 1. 验证排空 bridge.waiter + inventory 首次超时自动重试且接纳首包迟到回包
    let firstInventoryReqId = null;
    let inventoryAttempts = 0;
    let waiterClearedBeforeInventory = false;

    const mainSession = createMockSession(
      {
        id: 'main_slow',
        roleTag: 'main',
        roleId: 320,
        nickname: '芷理',
        yuanbao: 100,
        bagItems: [{ id: 9001, itemId: 3001, count: 2, isBound: false }],
      },
      (sess, type, payload) => {
        if (type !== 'MARKET_COMMAND') return;
        const reply = (pkt, delayMs = 0) =>
          setTimeout(() => sess.gameClient.emit('packet', pkt), delayMs);
        if (payload.action === 'inventory') {
          inventoryAttempts += 1;
          if (inventoryAttempts === 1) {
            waiterClearedBeforeInventory = sess.bridge.waiter === null;
            firstInventoryReqId = payload.requestId;
            // 故意混入一条无关 requestId 的迟到 ERROR 包，验证不会误拦截
            reply({ type: 'ERROR', requestId: 'stale-other-req', message: '旧请求超时错误' }, 10);
            // 在单次 commandTimeoutMs(70ms) 之后的 95ms 返回第一包的迟到响应
            reply(
              {
                type: 'MARKET_RESPONSE',
                success: true,
                data: {
                  action: 'inventory',
                  requestId: firstInventoryReqId,
                  assets: [
                    {
                      kind: 'BAG',
                      bag: { id: 9001, itemId: 3001, count: 2, isBound: false },
                      display: { itemName: '首乌丹' },
                    },
                  ],
                },
              },
              95,
            );
          }
          // 第二次重试不立即回包，验证第一包在 95ms 到达时可直接命中 acceptedRequestIds 完成
        } else if (payload.action === 'mine') {
          const claims = sess._hasSaleClaim ? [{ id: 'c1', yuanbao: 198, recharge: 198 }] : [];
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'mine', requestId: payload.requestId, listings: [], claims, claimTotal: claims.length },
          });
        } else if (payload.action === 'create') {
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'create', requestId: payload.requestId, listingId: 'L100' },
          });
        } else if (payload.action === 'claim') {
          sess._hasSaleClaim = false;
          sess.characterStore.role.yuanbao += 198;
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'claim', requestId: payload.requestId, yuanbao: 198 },
          });
        }
      },
    );

    // 模拟大号归集启动瞬间仍有一条在途挂机写请求 bridge.waiter，50ms 后完成
    mainSession.bridge.waiter = { type: 'SHOP_SELL' };
    setTimeout(() => {
      mainSession.bridge.waiter = null;
    }, 50);

    const altSession = createMockSession(
      { id: 'alt_slow', roleTag: 'alt', roleId: 763, nickname: '小号1', yuanbao: 200 },
      (sess, type, payload) => {
        if (type !== 'MARKET_COMMAND') return;
        setImmediate(() => {
          if (payload.action === 'buy') {
            mainSession._hasSaleClaim = true;
            sess.characterStore.role.yuanbao = 0;
          }
          sess.gameClient.emit('packet', {
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: payload.action, requestId: payload.requestId, claims: [] },
          });
        });
      },
    );

    const sessions = new Map([
      [mainSession.config.id, mainSession],
      [altSession.config.id, altSession],
    ]);
    const fakeManager = {
      sessions,
      requireSession: (id) => sessions.get(id),
      listSummaries: () => [],
    };

    const okRes = await executeYuanbaoTransfer({
      accountManager: fakeManager,
      normalizeServerUrl: (u) => u,
      mainAccountId: 'main_slow',
      commandTimeoutMs: 70,
      busyWaitTimeoutMs: 300,
    });
    assert.equal(okRes.ok, true);
    assert.equal(waiterClearedBeforeInventory, true, '应在排空在途 bridge.waiter 后才发送 inventory');
    assert.equal(inventoryAttempts, 2, '首次 inventory 超时后应自动发起只读重试');
    assert.equal(okRes.totalGross, 200);
    assert.equal(okRes.claimedYuanbao, 198);
    assert.ok(mainSession.logs.some((l) => l.msg.includes('商会查询(inventory)响应较慢')));

    // 2. 验证服务端返回匹配 requestId 的 ERROR 包时立即失败并透传真实错误，不傻等超时
    const errMainSession = createMockSession(
      { id: 'main_err', roleTag: 'main', roleId: 321, nickname: '报错号', yuanbao: 100 },
      (sess, type, payload) => {
        if (type === 'MARKET_COMMAND') {
          setImmediate(() => {
            sess.gameClient.emit('packet', {
              type: 'ERROR',
              requestId: payload.requestId,
              success: false,
              message: '商会服务繁忙，请稍后再试',
            });
          });
        }
      },
    );
    const errAltSession = createMockSession(
      { id: 'alt_err', roleTag: 'alt', roleId: 764, nickname: '小号2', yuanbao: 200 },
      () => {},
    );
    const errMap = new Map([
      ['main_err', errMainSession],
      ['alt_err', errAltSession],
    ]);
    const t0 = Date.now();
    await assert.rejects(
      () =>
        executeYuanbaoTransfer({
          accountManager: {
            sessions: errMap,
            requireSession: (id) => errMap.get(id),
            listSummaries: () => [],
          },
          normalizeServerUrl: (u) => u,
          mainAccountId: 'main_err',
          commandTimeoutMs: 5000,
          busyWaitTimeoutMs: 100,
        }),
      /商会服务繁忙，请稍后再试/,
    );
    assert.ok(Date.now() - t0 < 1000, '收到匹配 ERROR 包应立即报错，不应阻塞至 5000ms 超时');

    // 3. 验证 tlbb-v2 适配：64 位 exactId（含空串回退）、moneyCopper 余额、仓库/商店懒加载补齐首乌丹与省略 success
    const exactWhId = '9007199254740993';
    const exactBagId = '9007199254740995';
    let whQueried = false;
    let shopQueried = false;
    let withdrawnIds = [];
    let createdAssetIds = [];

    const v2Main = createMockSession(
      { id: 'main_v2', roleTag: 'main', roleId: 320, nickname: '主号', yuanbao: 0, bagItems: [] },
      (sess, type, payload) => {
        const reply = (pkt) => setImmediate(() => sess.gameClient.emit('packet', pkt));
        if (type === 'GET_DISPLAY_DATA') {
          if (payload.scope === 'warehouse') {
            whQueried = true;
            sess.characterStore.warehouseItems = [
              { id: 9007199254740992, exactId: exactWhId, itemId: 6, count: 1, isBound: 0, itemTmpl: { id: 6, name: '首乌丹' } },
            ];
            reply({ type: 'GET_DISPLAY_DATA_RESPONSE', requestId: payload.requestId, data: { scope: 'warehouse', requestId: payload.requestId } });
          } else if (payload.scope === 'shop-index') {
            reply({
              type: 'GET_DISPLAY_DATA_RESPONSE',
              requestId: payload.requestId,
              data: { scope: 'shop-index', requestId: payload.requestId, categories: [{ category1: '江湖杂货', category2: '药铺' }] },
            });
          } else if (payload.scope === 'shop') {
            shopQueried = true;
            sess.shopStore = { items: [{ id: 3001, name: '首乌丹', price: 250, currencyType: 1 }] };
            reply({
              type: 'GET_DISPLAY_DATA_RESPONSE',
              requestId: payload.requestId,
              data: { scope: 'shop', requestId: payload.requestId, shopItems: sess.shopStore.items, page: 0, total: 1 },
            });
          }
          return;
        }
        if (type === 'WAREHOUSE_WITHDRAW') {
          withdrawnIds.push(payload.warehouseItemId);
          reply({ type: 'WAREHOUSE_WITHDRAW_RESPONSE', data: {} });
          return;
        }
        if (type === 'SHOP_BUY') {
          reply({ type: 'SHOP_BUY_RESPONSE', data: {} });
          return;
        }
        if (type === 'MARKET_COMMAND') {
          if (payload.action === 'inventory') {
            const assets = shopQueried
              ? [
                  {
                    kind: 'BAG',
                    exactId: '',
                    bag: { id: 9007199254740994, exactId: exactBagId, itemId: 6, count: 2, isBound: 0 },
                    display: { itemName: '首乌丹' },
                  },
                ]
              : [];
            reply({ type: 'MARKET_RESPONSE', data: { action: 'inventory', requestId: payload.requestId, assets } });
          } else if (payload.action === 'mine') {
            const claims = sess._claimPending ? [{ id: 'c_gold', gold: 950 }] : [];
            reply({ type: 'MARKET_RESPONSE', data: { action: 'mine', requestId: payload.requestId, listings: [], claims, claimTotal: claims.length } });
          } else if (payload.action === 'create') {
            createdAssetIds.push(payload.assets[0].id);
            reply({ type: 'MARKET_RESPONSE', data: { action: 'create', requestId: payload.requestId, listingId: `L_${createdAssetIds.length}` } });
          } else if (payload.action === 'claim') {
            sess._claimPending = false;
            reply({ type: 'MARKET_RESPONSE', data: { action: 'claim', requestId: payload.requestId, gold: 950 } });
          }
        }
      },
    );
    delete v2Main.characterStore.role.money;
    v2Main.characterStore.role.moneyCopper = '10000';
    v2Main.shopStore = { items: [] };

    const makeGoldAlt = (id, roleId, copper) => {
      const alt = createMockSession({ id, roleTag: 'alt', roleId, nickname: id, yuanbao: 0 }, (sess, type, payload) => {
        if (type !== 'MARKET_COMMAND') return;
        setImmediate(() => {
          if (payload.action === 'buy') {
            v2Main._claimPending = true;
            sess.characterStore.role.moneyCopper = '0';
          }
          sess.gameClient.emit('packet', {
            type: 'MARKET_RESPONSE',
            data: { action: payload.action, requestId: payload.requestId, claims: [] },
          });
        });
      });
      delete alt.characterStore.role.money;
      alt.characterStore.role.moneyCopper = String(copper);
      return alt;
    };
    const v2Alt1 = makeGoldAlt('alt_g1', 801, 600);
    const v2Alt2 = makeGoldAlt('alt_g2', 802, 400);
    const v2Map = new Map([
      ['main_v2', v2Main],
      ['alt_g1', v2Alt1],
      ['alt_g2', v2Alt2],
    ]);

    const v2Res = await executeYuanbaoTransfer({
      accountManager: {
        sessions: v2Map,
        requireSession: (id) => v2Map.get(id),
        listSummaries: () => [],
      },
      normalizeServerUrl: (u) => u,
      mainAccountId: 'main_v2',
      currency: 'gold',
      commandTimeoutMs: 500,
      busyWaitTimeoutMs: 50,
    });
    assert.equal(v2Res.ok, true);
    assert.equal(whQueried, true);
    assert.equal(shopQueried, true);
    assert.deepEqual(withdrawnIds, [exactWhId]);
    assert.deepEqual(createdAssetIds, [exactBagId, exactBagId]);
    assert.equal(v2Res.autoSupply.withdrawnFromWarehouse, 1);
    assert.equal(v2Res.autoSupply.boughtFromShop, 1);
    assert.equal(v2Res.totalGross, 1000);
  });
});
