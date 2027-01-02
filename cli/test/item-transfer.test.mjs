import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { AccountManager } from '../src/account-manager.mjs';
import { DEFAULT_SCRIPT_PATH } from '../src/runtime-loader.mjs';
import { ScriptUpdater } from '../src/script-updater.mjs';
import { parseTagged } from '../src/serializer.mjs';
import { ControlServer } from '../src/server.mjs';
import {
  buildItemTransferPreview,
  executeItemTransfer,
  isDirectedOneCopperListing,
} from '../src/item-transfer.mjs';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-cli-test-item-transfer-'));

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
 * 启动高仿真多角色商会 Mock 游戏服务端，支持 BAG 与 EQUIP 的 inventory / create(1铜币定向) / buy / cancel / claim、
 * 背包满 claim 失败、买单失败与角色存档已更新模拟。
 *
 * @param {object} config 初始角色字典与行为钩子
 */
async function startItemMarketMockServer({
  rolesByUsername,
  initialListings = [],
  listPageSize = 24,
  failList = false,
  omitCreateListingId = false,
  omitEquipFromInventory = false,
  failBuyForAssetIds = new Set(),
  failBuyForListingIds = new Set(),
  failRoleSyncForUsernames = new Set(),
  onBeforeMine = null,
  failClaimKindsForUsernames = new Map(),
  staleArchiveOnceUsernames = new Set(),
  staleOnCreateOnceUsernames = new Set(),
  staleOnMineAfterCreateOnce = false,
  staleOnBuyOnce = false,
  staleOnClaimOnceUsername = '',
  claimPageSize = 0,
  marketDelayMs = 0,
  claimAckWithoutDeliveryUsernames = new Set(),
} = {}) {
  let nextBagId = 95000;
  let nextEquipId = 75000;
  let nextListingId = 60000;
  let nextClaimId = 85000;

  const shopItems = [
    { id: 3001, name: '首乌丹', price: 500, currencyType: 1, type: 2 },
  ];

  const state = {
    roles: new Map(),
    listings: new Map(),
    claimsByRoleId: new Map(),
    events: [],
    activeSockets: new Set(),
  };

  for (const rawListing of initialListings) {
    if (!rawListing) continue;
    const listingId = rawListing.id != null ? Number(rawListing.id) : ++nextListingId;
    if (Number.isFinite(listingId) && listingId >= nextListingId) {
      nextListingId = listingId + 1;
    }
    state.listings.set(listingId, {
      mode: 'SALE',
      state: 'OPEN',
      ...structuredClone(rawListing),
      id: listingId,
    });
  }

  for (const [username, spec] of Object.entries(rolesByUsername)) {
    state.roles.set(username, {
      username,
      viewVersion: 1,
      role: {
        id: spec.id,
        nickname: spec.nickname,
        level: spec.level ?? 60,
        sect: spec.sect ?? 9,
        mapId: spec.mapId ?? 4,
        money: spec.money ?? 50000,
        yuanbao: spec.yuanbao ?? 0,
        currentExp: 1000,
        combatPower: 15000,
        settings: '{}',
      },
      inventoryCapacity: spec.inventoryCapacity || { equip: 72, prop: 72, mat: 72 },
      bagItems: structuredClone(spec.bagItems || []),
      equipments: structuredClone(spec.equipments || []),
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
      inventoryCapacity: { ...entry.inventoryCapacity },
      levelTmpls: [{ level: entry.role.level, upgradeExp: 200000, hp: 3000, mp: 1500 }],
      equipments: structuredClone(entry.equipments),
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

      if (msg.type === 'ROLE_SYNC') {
        state.events.push({ type: 'ROLE_SYNC', username: currentEntry.username });
        if (failRoleSyncForUsernames.has(currentEntry.username)) {
          ws.send(
            JSON.stringify({
              type: 'ROLE_SYNC_RESPONSE',
              success: false,
              message: '模拟读取背包实况异常',
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'ROLE_SYNC_RESPONSE',
            success: true,
            data: buildRoleInfo(currentEntry),
          }),
        );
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

      if (msg.type === 'MARKET_COMMAND') {
        const { action, requestId } = payload;
        state.events.push({
          type: 'MARKET_COMMAND',
          username: currentEntry.username,
          action,
          payload: structuredClone(payload),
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
          const bagAssets = currentEntry.bagItems.map((b) => ({
            kind: 'BAG',
            bag: {
              id: b.id,
              itemId: b.itemId,
              count: b.count,
              isBound: Boolean(b.isBound),
              itemTmpl: structuredClone(b.itemTmpl),
            },
            display: {
              itemName: b.itemTmpl?.name || '',
              itemTmpl: structuredClone(b.itemTmpl),
            },
          }));
          const equipAssets = omitEquipFromInventory
            ? []
            : currentEntry.equipments
                .filter((eq) => !eq.isEquipped)
                .map((eq) => ({
                  kind: 'EQUIP',
                  equip: {
                    id: eq.id,
                    tmplId: eq.tmplId,
                    isEquipped: Boolean(eq.isEquipped),
                    isBound: Boolean(eq.isBound),
                    isLocked: Boolean(eq.isLocked),
                    quality: eq.quality || 0,
                    enhanceLevel: eq.enhanceLevel || 0,
                    starLevel: eq.starLevel || 0,
                    equipTmpl: structuredClone(eq.equipTmpl),
                  },
                  display: {
                    equipName: eq.equipTmpl?.name || '',
                    equipTmpl: structuredClone(eq.equipTmpl),
                  },
                }));
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'inventory',
                assets: [...bagAssets, ...equipAssets],
              },
            }),
          );
          return;
        }

        if (action === 'mine') {
          if (state._triggerStaleNextMineFor === currentEntry.username) {
            state._triggerStaleNextMineFor = null;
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
          if (typeof onBeforeMine === 'function') {
            onBeforeMine({ username: currentEntry.username, payload, state });
          }
          const roleId = currentEntry.role.id;
          const listings = [...state.listings.values()].filter(
            (l) => Number(l.owner_id) === Number(roleId) && l.state === 'OPEN',
          );
          const claims = state.claimsByRoleId.get(roleId) || [];
          const reqPage = Math.max(1, Math.floor(Number(payload.page) || 1));
          const pagedClaims =
            claimPageSize > 0
              ? claims.slice((reqPage - 1) * claimPageSize, reqPage * claimPageSize)
              : claims;
          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'mine',
                page: reqPage,
                listings: structuredClone(listings),
                offers: [],
                claims: structuredClone(pagedClaims),
                claimTotal: claims.length,
              },
            }),
          );
          return;
        }

        if (action === 'list') {
          if (failList) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '商会列表接口暂不可用',
                data: { requestId, action: 'list' },
              }),
            );
            return;
          }
          const reqPage = Math.max(1, Math.floor(Number(payload.page) || 1));
          const pageSize = Math.max(1, Math.floor(Number(listPageSize) || 24));
          const reqMode = payload.mode ? String(payload.mode) : '';
          const reqCurrency = Number(payload.currency) || 0;
          const hasMinPrice = payload.minPrice !== '' && payload.minPrice != null;
          const hasMaxPrice = payload.maxPrice !== '' && payload.maxPrice != null;
          const minPriceNum = hasMinPrice ? Number(payload.minPrice) : 0;
          const maxPriceNum = hasMaxPrice ? Number(payload.maxPrice) : 0;
          const viewerId = Number(currentEntry.role.id);
          const viewerNickname = String(currentEntry.role.nickname || '').trim();

          const matched = [...state.listings.values()].filter((listing) => {
            if (!listing || listing.state !== 'OPEN') return false;
            if (reqMode && listing.mode && listing.mode !== reqMode) return false;
            if (reqCurrency > 0 && Number(listing.currency) !== reqCurrency) return false;
            if (hasMinPrice && Number(listing.price) < minPriceNum) return false;
            if (hasMaxPrice && Number(listing.price) > maxPriceNum) return false;
            const targetId = Number(listing.target_id ?? listing.targetId ?? 0);
            const targetNick = String(
              listing.target_nickname ?? listing.targetNickname ?? '',
            ).trim();
            const isPublic = !(targetId > 0) && !targetNick;
            const isForViewer =
              (targetId > 0 && targetId === viewerId) ||
              (!targetId && targetNick && targetNick === viewerNickname);
            const isMine = Number(listing.owner_id ?? listing.ownerId ?? 0) === viewerId;
            return isPublic || isForViewer || isMine;
          });

          const total = matched.length;
          const pages = Math.max(1, Math.ceil(total / pageSize));
          const paged = matched.slice((reqPage - 1) * pageSize, reqPage * pageSize);

          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action: 'list',
                items: structuredClone(paged),
                page: reqPage,
                pages,
                total,
              },
            }),
          );
          return;
        }

        if (action === 'create') {
          if (staleOnCreateOnceUsernames.has(currentEntry.username)) {
            staleOnCreateOnceUsernames.delete(currentEntry.username);
            isStaleConnection = true;
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '角色存档已更新，请重新登录后重试',
                data: { requestId, action: 'create' },
              }),
            );
            return;
          }
          const assetReq = payload.assets?.[0];
          if (!assetReq) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '缺少上架资产',
                data: { requestId, action: 'create' },
              }),
            );
            return;
          }

          let listingAsset;
          if (assetReq.kind === 'BAG') {
            const bag = currentEntry.bagItems.find((b) => String(b.id) === String(assetReq.id));
            const reqCount = Math.floor(Number(assetReq.count) || 1);
            if (!bag || bag.isBound || bag.count < reqCount || reqCount <= 0) {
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
            bag.count -= reqCount;
            if (bag.count <= 0) {
              currentEntry.bagItems = currentEntry.bagItems.filter((b) => b !== bag);
            }
            listingAsset = {
              kind: 'BAG',
              bag: {
                id: bag.id,
                itemId: bag.itemId,
                count: reqCount,
                isBound: false,
                itemTmpl: structuredClone(bag.itemTmpl),
              },
              display: {
                itemName: bag.itemTmpl?.name || '',
                itemTmpl: structuredClone(bag.itemTmpl),
              },
            };
          } else if (assetReq.kind === 'EQUIP') {
            const eq = currentEntry.equipments.find((e) => String(e.id) === String(assetReq.id));
            if (!eq || eq.isEquipped || eq.isBound || eq.isLocked) {
              ws.send(
                JSON.stringify({
                  type: 'MARKET_RESPONSE',
                  success: false,
                  message: '该装备当前不可上架',
                  data: { requestId, action: 'create' },
                }),
              );
              return;
            }
            currentEntry.equipments = currentEntry.equipments.filter((e) => e !== eq);
            listingAsset = {
              kind: 'EQUIP',
              equip: structuredClone(eq),
              display: {
                equipName: eq.equipTmpl?.name || '',
                equipTmpl: structuredClone(eq.equipTmpl),
              },
            };
          } else {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '不支持的资产类型',
                data: { requestId, action: 'create' },
              }),
            );
            return;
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
            sourceAssetId: String(assetReq.id),
            assets: [listingAsset],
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
            state._triggerStaleNextMineFor = currentEntry.username;
          }
          ws.send(JSON.stringify({ type: 'MARKET_RESPONSE', success: true, data: respData }));
          return;
        }

        if (action === 'buy' || action === 'legacyBuy') {
          if (staleOnBuyOnce && !state._usedStaleBuy) {
            state._usedStaleBuy = true;
            isStaleConnection = true;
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
          const rawBuyId = action === 'legacyBuy' ? (payload.legacyId ?? payload.listingId) : payload.listingId;
          const listing = state.listings.get(Number(rawBuyId));
          if (!listing || listing.state !== 'OPEN') {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '挂单不存在或已售出',
                data: { requestId, action },
              }),
            );
            return;
          }
          if (
            failBuyForAssetIds.has(String(listing.sourceAssetId)) ||
            failBuyForListingIds.has(String(listing.id))
          ) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '模拟购买单据异常',
                data: { requestId, action },
              }),
            );
            return;
          }
          const targetId = Number(listing.target_id ?? listing.targetId ?? 0);
          const targetNick = String(
            listing.target_nickname ?? listing.targetNickname ?? '',
          ).trim();
          if (targetId > 0 && targetId !== Number(currentEntry.role.id)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '定向挂单目标角色不匹配',
                data: { requestId, action },
              }),
            );
            return;
          }
          if (!(targetId > 0) && targetNick && targetNick !== currentEntry.role.nickname) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: '定向挂单目标角色不匹配',
                data: { requestId, action },
              }),
            );
            return;
          }
          if (listing.currency === 1) {
            if (currentEntry.role.money < listing.price) {
              ws.send(
                JSON.stringify({
                  type: 'MARKET_RESPONSE',
                  success: false,
                  message: '铜币余额不足',
                  data: { requestId, action },
                }),
              );
              return;
            }
            currentEntry.role.money -= listing.price;
          } else {
            if (currentEntry.role.yuanbao < listing.price) {
              ws.send(
                JSON.stringify({
                  type: 'MARKET_RESPONSE',
                  success: false,
                  message: '元宝余额不足',
                  data: { requestId, action },
                }),
              );
              return;
            }
            currentEntry.role.yuanbao -= listing.price;
          }

          listing.state = 'SOLD';

          // 卖家进入待领货款
          state.claimsByRoleId.get(listing.owner_id)?.push({
            id: ++nextClaimId,
            reason: `售出给 ${currentEntry.role.nickname}`,
            assets: [],
            gold: listing.currency === 1 ? listing.price : 0,
            recharge: listing.currency === 2 ? listing.price - Math.ceil(listing.price / 100) : 0,
            gift: 0,
          });
          // 买家进入待领物品（纯珍兽挂单直入珍兽栏，不产生待领记录）
          const listingAssets = Array.isArray(listing.assets) ? listing.assets : [];
          const isDirectPetListing =
            listingAssets.length > 0 && listingAssets.every((a) => a?.kind === 'PET');
          if (!isDirectPetListing) {
            state.claimsByRoleId.get(currentEntry.role.id)?.push({
              id: ++nextClaimId,
              reason: '购买商品',
              assets: structuredClone(listingAssets),
              gold: 0,
              recharge: 0,
              gift: 0,
            });
          }

          ws.send(
            JSON.stringify({
              type: 'MARKET_RESPONSE',
              success: true,
              data: {
                requestId,
                action,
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
            staleOnClaimOnceUsername &&
            !state._usedStaleClaim &&
            currentEntry.username === staleOnClaimOnceUsername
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
          const claim = claims[idx];
          const failKinds = failClaimKindsForUsernames.get(currentEntry.username);
          const primaryKind = claim.assets?.[0]?.kind;
          if (failKinds && primaryKind && failKinds.has(primaryKind)) {
            ws.send(
              JSON.stringify({
                type: 'MARKET_RESPONSE',
                success: false,
                message: primaryKind === 'EQUIP' ? '装备背包已满，无法领取' : '背包已满，无法领取',
                data: { requestId, action: 'claim' },
              }),
            );
            return;
          }

          claims.splice(idx, 1);
          if (claim.gold > 0) {
            currentEntry.role.money += claim.gold;
          }
          const yb = (claim.recharge || 0) + (claim.gift || 0);
          if (yb > 0) {
            currentEntry.role.yuanbao += yb;
          }
          if (Array.isArray(claim.assets) && !claimAckWithoutDeliveryUsernames.has(currentEntry.username)) {
            for (const asset of claim.assets) {
              if (asset.kind === 'BAG' && asset.bag) {
                currentEntry.bagItems.push({
                  id: ++nextBagId,
                  itemId: asset.bag.itemId,
                  count: asset.bag.count || 1,
                  isBound: Boolean(asset.bag.isBound),
                  itemTmpl: structuredClone(
                    asset.bag.itemTmpl ||
                      asset.display?.itemTmpl || {
                        id: asset.bag.itemId,
                        name: asset.display?.itemName || `物品#${asset.bag.itemId}`,
                        type: 3,
                      },
                  ),
                });
              } else if (asset.kind === 'EQUIP' && asset.equip) {
                currentEntry.equipments.push({
                  ...structuredClone(asset.equip),
                  id: ++nextEquipId,
                  isEquipped: false,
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

describe('小号未绑定物品通过商会 1 铜币定向交易一键归集全链路测试', () => {
  it('预览接口：正确过滤绑定物品与已穿戴装备、区分分类与默认勾选、识别加锁与配装保留、过滤跨服并统计大号背包容量', async () => {
    const serverA = await startItemMarketMockServer({
      rolesByUsername: {
        main_a: {
          id: 1001,
          nickname: '乔峰',
          level: 85,
          sect: 1,
          money: 9999,
          yuanbao: 500,
          inventoryCapacity: { equip: 80, prop: 72, mat: 96 },
          bagItems: [
            { id: 101, itemId: 3001, count: 5, isBound: false, itemTmpl: { id: 3001, name: '首乌丹', type: 2 } },
            { id: 102, itemId: 5007, count: 10, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 103, itemId: 5016, count: 3, isBound: true, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
          equipments: [
            { id: 201, tmplId: 10001, isEquipped: true, isBound: true, equipTmpl: { id: 10001, name: '穿戴武器', reqLevel: 80 } },
            { id: 202, tmplId: 10002, isEquipped: false, isBound: false, equipTmpl: { id: 10002, name: '大号背包帽', reqLevel: 70 } },
          ],
        },
        alt_rich: {
          id: 2001,
          nickname: '虚竹',
          money: 2000,
          bagItems: [
            { id: 301, itemId: 5007, count: 12, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3, reqLevel: 1 } },
            { id: 302, itemId: 4050, count: 4, isBound: false, itemTmpl: { id: 4050, name: '黄晶石(3级)', type: 3, gemLevel: 3, gemType: '智慧宝石' } },
            { id: 303, itemId: 3001, count: 20, isBound: false, itemTmpl: { id: 3001, name: '首乌丹', type: 2, reqLevel: 10 } },
            { id: 304, itemId: 5007, count: 99, isBound: true, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
          equipments: [
            // 已穿戴，不计入 items 也不计入 boundFilteredCount
            { id: 401, tmplId: 20001, isEquipped: true, isBound: false, equipTmpl: { id: 20001, name: '身上护腕', reqLevel: 60 } },
            // 绑定未穿戴，应计入 boundFilteredCount
            { id: 402, tmplId: 20002, isEquipped: false, isBound: true, equipTmpl: { id: 20002, name: '绑定戒指', reqLevel: 60 } },
            // 未绑可交易装备
            { id: 403, tmplId: 20003, isEquipped: false, isBound: false, isLocked: false, quality: 4, enhanceLevel: 3, starLevel: 5, equipTmpl: { id: 20003, name: '游龙剑', reqLevel: 70, qualityBase: 4 } },
            // 已加锁未绑装备
            { id: 404, tmplId: 20004, isEquipped: false, isBound: false, isLocked: true, quality: 5, enhanceLevel: 5, starLevel: 7, equipTmpl: { id: 20004, name: '加锁护符', reqLevel: 80, qualityBase: 5 } },
            // 配装方案保留装备
            { id: 405, tmplId: 20005, isEquipped: false, isBound: false, isLocked: false, quality: 4, starLevel: 6, equipTmpl: { id: 20005, name: '浮屠腰带', reqLevel: 75, qualityBase: 4 } },
          ],
        },
        alt_empty: {
          id: 2002,
          nickname: '空包号',
          bagItems: [
            { id: 501, itemId: 5007, count: 5, isBound: true, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
          equipments: [],
        },
        alt_offline: {
          id: 2003,
          nickname: '离线号',
          bagItems: [
            { id: 601, itemId: 5007, count: 8, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });

    const serverB = await startItemMarketMockServer({
      rolesByUsername: {
        alt_other_srv: {
          id: 3001,
          nickname: '二区小号',
          bagItems: [
            { id: 701, itemId: 5007, count: 50, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-preview');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
      // 0. 无任何账号时返回空结构与 7 个 0 计数固定分类
      const emptyRes = await fetch(`${url}/api/accounts/transfer-items/preview`);
      assert.equal(emptyRes.status, 200);
      const emptyBody = await emptyRes.json();
      assert.equal(emptyBody.ok, true);
      assert.equal(emptyBody.mainAccountId, null);
      assert.equal(emptyBody.mainAccount, null);
      assert.equal(emptyBody.otherServerCount, 0);
      assert.deepEqual(
        emptyBody.categories.map((c) => c.key),
        ['material', 'gem', 'fragment', 'pet', 'consumable', 'equip', 'other'],
      );
      assert.ok(emptyBody.categories.every((c) => c.slotCount === 0 && c.unitCount === 0));
      assert.deepEqual(emptyBody.sourceAccounts, []);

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
        label: '大号乔峰',
        roleTag: 'main',
        serverUrl: serverA.serverUrl,
        authType: 'password',
        username: 'main_a',
        password: 'pw',
      });
      const altRich = await createAcc({
        label: '富小号',
        roleTag: 'alt',
        serverUrl: serverA.serverUrl,
        authType: 'password',
        username: 'alt_rich',
        password: 'pw',
      });
      const altEmpty = await createAcc({
        label: '空包小号',
        roleTag: 'alt',
        serverUrl: serverA.serverUrl,
        authType: 'password',
        username: 'alt_empty',
        password: 'pw',
      });
      const altOffline = await createAcc({
        label: '离线小号',
        roleTag: 'alt',
        serverUrl: serverA.serverUrl,
        authType: 'password',
        username: 'alt_offline',
        password: 'pw',
      });
      const altOtherSrv = await createAcc({
        label: '二区小号',
        roleTag: 'alt',
        serverUrl: serverB.serverUrl,
        authType: 'password',
        username: 'alt_other_srv',
        password: 'pw',
      });

      for (const acc of [mainAcc, altRich, altEmpty, altOtherSrv]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, altRich, altEmpty, altOtherSrv].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ),
        5000,
        '预览测试账号上线',
      );

      // 给 altRich 配置配装方案保护集合（保护 405 浮屠腰带）
      const altRichSession = manager.requireSession(altRich.id);
      altRichSession.controller.gearProfile = {
        worn: 'farm',
        loadouts: { farm: [401], tower: [405] },
        pending: [],
      };

      // 1. 不传 mainAccountId 自动挑选在线 main
      const previewRes = await fetch(`${url}/api/accounts/transfer-items/preview`);
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();

      assert.equal(preview.ok, true);
      assert.equal(preview.mainAccountId, mainAcc.id);
      assert.equal(preview.otherServerCount, 1);
      assert.equal(preview.mainAccount.onlineReady, true);
      assert.equal(preview.mainAccount.role.nickname, '乔峰');
      assert.deepEqual(preview.mainAccount.inventoryUsage, {
        equipUsed: 1,
        equipCap: 80,
        propUsed: 1,
        propCap: 72,
        matUsed: 2,
        matCap: 96,
      });

      // 来源账号不包含大号自身和跨服账号
      assert.equal(preview.sourceAccounts.length, 3);
      assert.equal(preview.sourceAccounts[0].accountId, altRich.id);

      const richView = preview.sourceAccounts.find((a) => a.accountId === altRich.id);
      assert.equal(richView.username, 'alt_rich');
      assert.equal(richView.connectionState, 'online');
      assert.equal(richView.roleName, '虚竹');
      assert.equal(richView.roleLevel, 60);
      assert.equal(richView.roleSect, 9);
      assert.equal(richView.eligible, true);
      assert.equal(richView.defaultSelected, true);
      assert.equal(richView.boundFilteredCount, 2, '应统计 1 个绑定背包物品 + 1 件绑定未穿戴装备');
      assert.equal(richView.lockedSlotCount, 2, '应统计 1 件加锁装备 + 1 件配装方案保留装备');
      assert.equal(richView.tradableSlotCount, 4, '棉布 + 3级黄晶石 + 首乌丹 + 游龙剑 共 4 格可交易');
      assert.equal(richView.tradableUnitCount, 12 + 4 + 20 + 1);
      assert.equal(richView.items.length, 6);

      const byUid = new Map(richView.items.map((it) => [it.uid, it]));
      const cotton = byUid.get(`${altRich.id}:BAG:301`);
      assert.equal(cotton.category, 'material');
      assert.equal(cotton.categoryLabel, '打造材料');
      assert.equal(cotton.tradable, true);
      assert.equal(cotton.defaultChecked, true);

      const gem = byUid.get(`${altRich.id}:BAG:302`);
      assert.equal(gem.category, 'gem');
      assert.equal(gem.gemLevel, 3);
      assert.ok(gem.subtitle.includes('3级宝石'));
      assert.equal(gem.defaultChecked, true);

      const shouwu = byUid.get(`${altRich.id}:BAG:303`);
      assert.equal(shouwu.category, 'consumable');
      assert.equal(shouwu.tradable, true);
      assert.equal(shouwu.defaultChecked, false, '消耗道具默认不勾选');

      const sword = byUid.get(`${altRich.id}:EQUIP:403`);
      assert.equal(sword.category, 'equip');
      assert.equal(sword.categoryLabel, '未绑装备');
      assert.equal(sword.tradable, true);
      assert.equal(sword.defaultChecked, true);
      assert.equal(sword.subtitle, '70级 · 5星 · 强化+3');

      const lockedAmulet = byUid.get(`${altRich.id}:EQUIP:404`);
      assert.equal(lockedAmulet.tradable, false);
      assert.equal(lockedAmulet.defaultChecked, false);
      assert.equal(lockedAmulet.disabledReason, '装备已加锁');

      const loadoutBelt = byUid.get(`${altRich.id}:EQUIP:405`);
      assert.equal(loadoutBelt.tradable, false);
      assert.equal(loadoutBelt.defaultChecked, false);
      assert.equal(loadoutBelt.disabledReason, '配装方案保留');

      const emptyView = preview.sourceAccounts.find((a) => a.accountId === altEmpty.id);
      assert.equal(emptyView.eligible, false);
      assert.equal(emptyView.defaultSelected, false);
      assert.equal(emptyView.disabledReason, '背包无未绑定物品');

      const offlineView = preview.sourceAccounts.find((a) => a.accountId === altOffline.id);
      assert.equal(offlineView.username, 'alt_offline');
      assert.equal(offlineView.connectionState, 'disconnected');
      assert.equal(offlineView.roleName, '');
      assert.equal(offlineView.roleLevel, 0);
      assert.equal(offlineView.roleSect, 0);
      assert.equal(offlineView.onlineReady, false);
      assert.equal(offlineView.eligible, false);
      assert.equal(offlineView.disabledReason, '未在线');

      // 分类汇总仅统计 tradable === true 的条目
      const catByKey = new Map(preview.categories.map((c) => [c.key, c]));
      assert.deepEqual(catByKey.get('material'), { key: 'material', label: '打造材料', slotCount: 1, unitCount: 12 });
      assert.deepEqual(catByKey.get('gem'), { key: 'gem', label: '宝石', slotCount: 1, unitCount: 4 });
      assert.deepEqual(catByKey.get('consumable'), { key: 'consumable', label: '消耗道具', slotCount: 1, unitCount: 20 });
      assert.deepEqual(catByKey.get('equip'), { key: 'equip', label: '未绑装备', slotCount: 1, unitCount: 1 });

      // 2. 指定不存在的 mainAccountId 返回 404
      const notFoundRes = await fetch(`${url}/api/accounts/transfer-items/preview?mainAccountId=missing_id`);
      assert.equal(notFoundRes.status, 404);
    } finally {
      await server.close();
      manager.shutdown();
      await serverA.close();
      await serverB.close();
    }
  });

  it('端到端正常归集：多小号 BAG 堆叠 + 未绑 EQUIP 1 铜币定向成交、大号自动 claim、停战与托管恢复且保留旧待领与绑定物品', async () => {
    const gameMock = await startItemMarketMockServer({
      omitCreateListingId: true,
      rolesByUsername: {
        main_user: {
          id: 1001,
          nickname: '段誉',
          money: 500,
          bagItems: [],
          equipments: [],
          // 预置一条历史待领物品，验证本次归集绝不误领执行前已有记录
          initialClaims: [
            {
              id: 77701,
              reason: '历史待领旧物品',
              assets: [
                {
                  kind: 'BAG',
                  bag: { id: 1, itemId: 5050, count: 1, isBound: false },
                  display: { itemName: '地煞强化精华' },
                },
              ],
              gold: 0,
              recharge: 0,
              gift: 0,
            },
          ],
        },
        alt_1: {
          id: 2001,
          nickname: '小号甲',
          bagItems: [
            { id: 8101, itemId: 5007, count: 15, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 8102, itemId: 5016, count: 8, isBound: true, itemTmpl: { id: 5016, name: '绑定秘银碎片', type: 3 } },
          ],
          equipments: [
            { id: 9101, tmplId: 30001, isEquipped: false, isBound: false, isLocked: false, quality: 4, starLevel: 6, equipTmpl: { id: 30001, name: '流光剑', reqLevel: 70 } },
          ],
        },
        alt_2: {
          id: 2002,
          nickname: '小号乙',
          bagItems: [
            { id: 8201, itemId: 4051, count: 6, isBound: false, itemTmpl: { id: 4051, name: '蓝晶石(3级)', type: 3, gemLevel: 3, gemType: '智慧宝石' } },
          ],
          equipments: [],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-e2e-ok');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 25,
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
        label: '接收大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_user',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt1 = await createAcc({
        label: '小号甲',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_1',
        password: 'pw',
        autopilotEnabled: true,
      });
      const alt2 = await createAcc({
        label: '小号乙',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_2',
        password: 'pw',
      });

      for (const acc of [mainAcc, alt1, alt2]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, alt1, alt2].every((a) => manager.requireSession(a.id).connectionState === 'online') &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(alt1.id).controller.enabled === true,
        5000,
        '全员上线且托管开启',
      );

      // 模拟大号与小号甲处于战斗中
      manager.requireSession(mainAcc.id).gameClient.battleState.stage = 'fighting';
      manager.requireSession(alt1.id).gameClient.battleState.stage = 'fighting';

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: alt1.id, kind: 'BAG', id: '8101', itemId: 5007, count: 15, name: '棉布碎片' },
            // 故意传重复项测试服务端去重
            { accountId: alt1.id, kind: 'BAG', id: '8101', itemId: 5007, count: 15, name: '棉布碎片' },
            { accountId: alt1.id, kind: 'EQUIP', id: '9101', itemId: 30001, name: '流光剑' },
            // 小号乙 6 颗蓝晶石，省略 count 测试整格全量归集
            { accountId: alt2.id, kind: 'BAG', id: '8201', itemId: 4051, name: '蓝晶石(3级)' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.mainAccountId, mainAcc.id);
      assert.equal(typeof body.seq, 'number');
      assert.equal(body.totalRequestedSlots, 3);
      assert.equal(body.transferredSlots, 3);
      assert.equal(body.transferredUnits, 15 + 1 + 6);
      assert.equal(body.claimedSlots, 3);
      assert.equal(body.pendingClaimSlots, 0);
      assert.equal(body.skippedSlots, 0);
      assert.equal(body.failedSlots, 0);
      assert.equal(body.copperSpent, 3);
      assert.equal(body.claimWarning, '');
      assert.equal(body.accountResults.length, 2);
      assert.ok(body.accountResults.every((a) => a.status === 'ok'));
      assert.ok(
        body.accountResults.every((a) =>
          a.items.every((it) => it.status === 'ok' && it.claimStatus === 'claimed'),
        ),
      );

      // 验证大号铜币精准扣除 3 铜，并收到 2 格 BAG + 1 件 EQUIP
      const mainSession = manager.requireSession(mainAcc.id);
      assert.equal(mainSession.characterStore.role.money, 497);
      assert.ok(mainSession.characterStore.bagItems.some((b) => b.itemId === 5007 && b.count === 15));
      assert.ok(mainSession.characterStore.bagItems.some((b) => b.itemId === 4051 && b.count === 6));
      assert.ok(mainSession.characterStore.equipments.some((e) => e.tmplId === 30001));

      // 验证大号历史待领记录 #77701 完好保留，未被误领
      const remainingMainClaims = gameMock.state.claimsByRoleId.get(1001);
      assert.equal(remainingMainClaims.length, 1);
      assert.equal(remainingMainClaims[0].id, 77701);

      // 验证小号甲的绑定秘银碎片完好保留
      const alt1Mock = gameMock.state.roles.get('alt_1');
      assert.equal(alt1Mock.bagItems.length, 1);
      assert.equal(alt1Mock.bagItems[0].id, 8102);
      assert.equal(alt1Mock.bagItems[0].isBound, true);
      assert.equal(alt1Mock.equipments.length, 0);

      // 验证所有 create 指令均为 1 铜币定向挂给大号
      const createEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'create',
      );
      assert.equal(createEvents.length, 3);
      for (const ev of createEvents) {
        assert.equal(ev.payload.mode, 'SALE');
        assert.equal(ev.payload.price, 1);
        assert.equal(ev.payload.currency, 1);
        assert.equal(ev.payload.targetId, 1001);
      }

      // 验证大号与小号甲收到了 COMBAT_STOP 且托管已自动恢复，小号乙保持未托管
      const stopped = new Set(gameMock.state.events.filter((e) => e.type === 'COMBAT_STOP').map((e) => e.username));
      assert.ok(stopped.has('main_user'));
      assert.ok(stopped.has('alt_1'));
      assert.equal(mainSession.controller.enabled, true);
      assert.equal(manager.requireSession(alt1.id).controller.enabled, true);
      assert.equal(manager.requireSession(alt2.id).controller.enabled, false);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('真实到账核验：商会回执领取成功但接收账号背包未到账时，绝不报告已入包', async () => {
    const gameMock = await startItemMarketMockServer({
      claimAckWithoutDeliveryUsernames: new Set(['main_ghost']),
      rolesByUsername: {
        main_ghost: {
          id: 1901,
          nickname: '核验大号',
          money: 100,
          bagItems: [
            { id: 8900, itemId: 5007, count: 3, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
        alt_ghost: {
          id: 2901,
          nickname: '核验小号',
          bagItems: [
            { id: 8901, itemId: 5007, count: 12, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-verify-arrival');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
        autoResumeSettleMs: 25,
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
        label: '核验大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_ghost',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '核验小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_ghost',
        password: 'pw',
      });
      for (const acc of [mainAcc, altAcc]) manager.requireSession(acc.id).connect();
      await waitFor(
        () => [mainAcc, altAcc].every((a) => manager.requireSession(a.id).connectionState === 'online'),
        5000,
        '全员上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: altAcc.id, kind: 'BAG', id: '8901', itemId: 5007, count: 12, name: '棉布碎片' }],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.transferredSlots, 1, '商会成交应如实计数');
      assert.equal(body.claimedSlots, 0, '背包未到账时绝不能计为已入包');
      assert.equal(body.pendingClaimSlots, 1);
      assert.ok(body.claimWarning.includes('未在接收账号背包中查到'));
      const item = body.accountResults[0].items[0];
      assert.equal(item.status, 'ok');
      assert.equal(item.claimStatus, 'pending_claim');
      assert.ok(item.reason.includes('未查到到账'));

      const syncs = gameMock.state.events.filter((e) => e.type === 'ROLE_SYNC' && e.username === 'main_ghost');
      assert.ok(syncs.length >= 2, '归集前后均应读取接收账号背包实况');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('防错挂与实况变动保护：格子物品已被消耗或 itemId 变更时安全 skipped，绝不错挂其他物品', async () => {
    const gameMock = await startItemMarketMockServer({
      rolesByUsername: {
        main_user: { id: 1101, nickname: '主号', money: 1000 },
        alt_mutate: {
          id: 2101,
          nickname: '变动小号',
          bagItems: [
            { id: 8301, itemId: 5007, count: 10, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 8302, itemId: 5016, count: 5, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
            { id: 8303, itemId: 4050, count: 2, isBound: false, itemTmpl: { id: 4050, name: '黄晶石(3级)', type: 3, gemLevel: 3 } },
          ],
          equipments: [],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-anti-mislist');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '主号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_user',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '变动小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_mutate',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        '防错挂测试账号上线',
      );

      // 预览之后，服务端发生两处变动：
      // 1) 8301 棉布碎片已被消耗删除
      // 2) 8302 格子被服务端复用了 ID，但里面的物品已变成极品 9 级宝石(itemId: 50901001)！
      const altRole = gameMock.state.roles.get('alt_mutate');
      altRole.bagItems = [
        {
          id: 8302,
          itemId: 50901001,
          count: 1,
          isBound: false,
          itemTmpl: { id: 50901001, name: '猫眼石(9级)', type: 3, gemLevel: 9 },
        },
        { id: 8303, itemId: 4050, count: 2, isBound: false, itemTmpl: { id: 4050, name: '黄晶石(3级)', type: 3, gemLevel: 3 } },
      ];

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '8301', itemId: 5007, count: 10, name: '棉布碎片' },
            { accountId: altAcc.id, kind: 'BAG', id: '8302', itemId: 5016, count: 5, name: '秘银碎片' },
            { accountId: altAcc.id, kind: 'BAG', id: '8303', itemId: 4050, count: 2, name: '黄晶石(3级)' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.totalRequestedSlots, 3);
      assert.equal(body.transferredSlots, 1);
      assert.equal(body.transferredUnits, 2);
      assert.equal(body.skippedSlots, 2);
      assert.equal(body.failedSlots, 0);

      const itemsById = new Map(body.accountResults[0].items.map((it) => [it.id, it]));
      assert.equal(itemsById.get('8301').status, 'skipped');
      assert.equal(itemsById.get('8301').reason, '物品不存在或已被消耗');
      assert.equal(itemsById.get('8302').status, 'skipped');
      assert.equal(itemsById.get('8302').reason, '背包格子物品已变动，已安全跳过');
      assert.equal(itemsById.get('8303').status, 'ok');
      assert.equal(itemsById.get('8303').claimStatus, 'claimed');

      // 验证极品 9 级猫眼石完好保留在小号背包，从未被上架
      assert.ok(altRole.bagItems.some((b) => b.id === 8302 && b.itemId === 50901001));
      const createEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'create',
      );
      assert.equal(createEvents.length, 1);
      assert.equal(createEvents[0].payload.assets[0].id, '8303');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('异常自愈与回滚：买单失败自动撤单并领回原物、存档更新自动重连重试、背包满 claim 降级警告且不抛 500', async () => {
    const gameMock = await startItemMarketMockServer({
      omitCreateListingId: true,
      failBuyForAssetIds: new Set(['8401']),
      failClaimKindsForUsernames: new Map([['main_heal', new Set(['EQUIP'])]]),
      staleArchiveOnceUsernames: new Set(['main_heal', 'alt_heal']),
      staleOnCreateOnceUsernames: new Set(['alt_heal']),
      staleOnMineAfterCreateOnce: true,
      staleOnBuyOnce: true,
      staleOnClaimOnceUsername: 'main_heal',
      rolesByUsername: {
        main_heal: { id: 1201, nickname: '自愈大号', money: 1000 },
        alt_heal: {
          id: 2201,
          nickname: '自愈小号',
          bagItems: [
            // 8401 模拟大号 buy 失败 -> 小号自动 cancel 并领回
            { id: 8401, itemId: 5007, count: 7, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            // 8402 正常成交并成功 claim 入大号背包
            { id: 8402, itemId: 5016, count: 9, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
          equipments: [
            // 9401 正常成交，但大号装备栏已满导致 claim 失败，暂存待领且返回 claimWarning
            { id: 9401, tmplId: 31001, isEquipped: false, isBound: false, isLocked: false, equipTmpl: { id: 31001, name: '青霜剑', reqLevel: 80 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-self-heal');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '自愈大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_heal',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altAcc = await createAcc({
        label: '自愈小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_heal',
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
        '自愈测试账号上线并开启托管',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '8401', itemId: 5007, count: 7, name: '棉布碎片' },
            { accountId: altAcc.id, kind: 'EQUIP', id: '9401', itemId: 31001, name: '青霜剑' },
            { accountId: altAcc.id, kind: 'BAG', id: '8402', itemId: 5016, count: 9, name: '秘银碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200, '大号装备栏已满导致部分 claim 失败时仍应返回 200 而非 500');
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.totalRequestedSlots, 3);
      assert.equal(body.transferredSlots, 2);
      assert.equal(body.transferredUnits, 10);
      assert.equal(body.claimedSlots, 1, '秘银碎片应成功入包，青霜剑因装备栏满暂存待领');
      assert.equal(body.pendingClaimSlots, 1);
      assert.equal(body.failedSlots, 1);
      assert.equal(body.skippedSlots, 0);
      assert.equal(body.copperSpent, 2);
      assert.ok(body.claimWarning.includes('待领取'), '应返回清晰的待领取提示');

      const accRes = body.accountResults[0];
      assert.equal(accRes.status, 'partial');
      const byId = new Map(accRes.items.map((it) => [it.id, it]));
      assert.equal(byId.get('8401').status, 'failed');
      assert.ok(byId.get('8401').reason.includes('模拟购买单据异常'));
      assert.equal(byId.get('8401').claimStatus, 'none');
      assert.equal(byId.get('9401').status, 'ok');
      assert.equal(byId.get('9401').claimStatus, 'pending_claim');
      assert.equal(byId.get('8402').status, 'ok');
      assert.equal(byId.get('8402').claimStatus, 'claimed');

      // 验证 8401 购买失败后小号执行了 cancel 并自动领回了棉布碎片
      const cancelEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.username === 'alt_heal' && e.action === 'cancel',
      );
      assert.equal(cancelEvents.length, 1);
      const altRole = gameMock.state.roles.get('alt_heal');
      assert.ok(
        altRole.bagItems.some((b) => b.itemId === 5007 && b.count === 7),
        '购买失败撤单后小号应自动领回原棉布碎片',
      );

      // 验证大号与小号确实触发了自动重连自愈（create 命中一次存档更新重试，mine-after-create 命中存档更新时不重复 create），且结束后恢复托管
      const altCreateEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.username === 'alt_heal' && e.action === 'create',
      );
      assert.equal(
        altCreateEvents.length,
        4,
        '3 个物品中仅第 1 个 create 遇到存档更新重试一次，后续 mine-after-create 遇存档更新绝不重复 create',
      );
      assert.ok((gameMock.state.roles.get('main_heal').loginCount || 0) >= 4);
      assert.ok((gameMock.state.roles.get('alt_heal').loginCount || 0) >= 4);
      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true);
      assert.equal(manager.requireSession(altAcc.id).controller.enabled, true);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('并发互斥与看门狗保护：同区服并发物品归集、与元宝归集互斥、与合宝石互斥均返回 409，高频看门狗不误断连接，且尊重手动暂停', async () => {
    const gameMock = await startItemMarketMockServer({
      marketDelayMs: 50,
      rolesByUsername: {
        main_lock: {
          id: 1301,
          nickname: '互斥大号',
          money: 5000,
          yuanbao: 100,
          bagItems: [
            { id: 8501, itemId: 3001, count: 2, isBound: false, itemTmpl: { id: 3001, name: '首乌丹', type: 2 } },
          ],
        },
        alt_lock: {
          id: 2301,
          nickname: '互斥小号',
          money: 1000,
          yuanbao: 300,
          bagItems: [
            { id: 8601, itemId: 5007, count: 5, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 8602, itemId: 5016, count: 5, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-locks');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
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
        label: '互斥大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_lock',
        password: 'pw',
        autopilotEnabled: true,
      });
      const altAcc = await createAcc({
        label: '互斥小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_lock',
        password: 'pw',
        autopilotEnabled: true,
      });

      // 未在线时返回 400
      const offlineRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: altAcc.id, kind: 'BAG', id: '8601' }],
        }),
      });
      assert.equal(offlineRes.status, 400);

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online' &&
          manager.requireSession(mainAcc.id).controller.enabled === true &&
          manager.requireSession(altAcc.id).controller.enabled === true,
        5000,
        '互斥测试账号上线',
      );

      // 空 items 参数校验返回 400
      const emptyItemsRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id, items: [] }),
      });
      assert.equal(emptyItemsRes.status, 400);

      // 发起物品归集（因 marketDelayMs=50 会持续数百毫秒）
      const pTransfer = fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '8601', itemId: 5007, count: 5 },
            { accountId: altAcc.id, kind: 'BAG', id: '8602', itemId: 5016, count: 5 },
          ],
        }),
      });

      await new Promise((r) => setTimeout(r, 25));

      // 1) 并发物品归集应返回 409
      const dupItemRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: altAcc.id, kind: 'BAG', id: '8601' }],
        }),
      });
      assert.equal(dupItemRes.status, 409);

      // 2) 同区服元宝归集应返回 409
      const conflictYuanbaoRes = await fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id, reserveYuanbao: 0 }),
      });
      assert.equal(conflictYuanbaoRes.status, 409);

      // 3) 归集期间合宝石预览 busy=true 且执行合宝石返回 409
      const gemPreviewRes = await fetch(`${url}/api/accounts/${mainAcc.id}/gem-synth/preview`);
      assert.equal(gemPreviewRes.status, 200);
      const gemPreview = await gemPreviewRes.json();
      assert.equal(gemPreview.busy, true);

      const gemExecRes = await fetch(`${url}/api/accounts/${mainAcc.id}/gem-synth/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(gemExecRes.status, 409);
      const gemExecBody = await gemExecRes.json();
      assert.ok(gemExecBody.error.includes('物品归集'));

      // 4) 归集期间用户手动暂停小号托管，验证 finally 不会强行恢复
      await fetch(`${url}/api/accounts/${altAcc.id}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'pauseAutopilot' }),
      });

      const res1 = await pTransfer;
      assert.equal(res1.status, 200);
      const body1 = await res1.json();
      assert.equal(body1.ok, true);
      assert.equal(body1.transferredSlots, 2);
      assert.equal(body1.claimedSlots, 2);

      // 验证大号恢复托管，小号保持用户暂停，且忙碌标志已彻底释放
      assert.equal(manager.requireSession(mainAcc.id).itemTransferBusy, false);
      assert.equal(manager.requireSession(altAcc.id).itemTransferBusy, false);
      assert.equal(manager.requireSession(mainAcc.id).controller.enabled, true);
      assert.equal(manager.requireSession(altAcc.id).controller.enabled, false);

      // 5) 反向互斥验证：元宝归集进行中发起物品归集也返回 409
      const pYuanbao = fetch(`${url}/api/accounts/transfer-yuanbao`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mainAccountId: mainAcc.id, reserveYuanbao: 0 }),
      });
      await new Promise((r) => setTimeout(r, 25));
      const conflictItemRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: altAcc.id, kind: 'BAG', id: '8601' }],
        }),
      });
      assert.equal(conflictItemRes.status, 409);
      const ybRes = await pYuanbao;
      assert.equal(ybRes.status, 200);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('边界条件：inventory 未返回 EQUIP 时回退 characterStore 校验、铜币不足 400、合宝石忙碌 409、未知来源号 404 与全跳过快速返回', async () => {
    const serverMain = await startItemMarketMockServer({
      omitEquipFromInventory: true,
      rolesByUsername: {
        main_edge: { id: 1401, nickname: '边界大号', money: 0 },
        alt_edge: {
          id: 2401,
          nickname: '边界小号',
          bagItems: [],
          equipments: [
            { id: 9501, tmplId: 32001, isEquipped: false, isBound: false, isLocked: false, equipTmpl: { id: 32001, name: '未绑长刀', reqLevel: 60 } },
            { id: 9502, tmplId: 32002, isEquipped: false, isBound: false, isLocked: true, equipTmpl: { id: 32002, name: '加锁长刀', reqLevel: 60 } },
          ],
        },
        alt_busy: {
          id: 2402,
          nickname: '合宝石小号',
          bagItems: [
            { id: 8701, itemId: 5007, count: 3, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });
    const serverOther = await startItemMarketMockServer({
      rolesByUsername: {
        alt_cross: {
          id: 3401,
          nickname: '跨服小号',
          bagItems: [
            { id: 8801, itemId: 5007, count: 4, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-edge');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        serverUrl: serverMain.serverUrl,
        authType: 'password',
        username: 'main_edge',
        password: 'pw',
      });
      const altEdge = await createAcc({
        label: '边界小号',
        roleTag: 'alt',
        serverUrl: serverMain.serverUrl,
        authType: 'password',
        username: 'alt_edge',
        password: 'pw',
      });
      const altBusy = await createAcc({
        label: '合宝石小号',
        roleTag: 'alt',
        serverUrl: serverMain.serverUrl,
        authType: 'password',
        username: 'alt_busy',
        password: 'pw',
      });
      const altCross = await createAcc({
        label: '跨服小号',
        roleTag: 'alt',
        serverUrl: serverOther.serverUrl,
        authType: 'password',
        username: 'alt_cross',
        password: 'pw',
      });

      for (const acc of [mainAcc, altEdge, altBusy, altCross]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, altEdge, altBusy, altCross].every(
            (a) => manager.requireSession(a.id).connectionState === 'online',
          ),
        5000,
        '边界测试账号上线',
      );

      // 1) 大号铜币为 0 -> 400
      const noCopperRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: altEdge.id, kind: 'EQUIP', id: '9501' }],
        }),
      });
      assert.equal(noCopperRes.status, 400);
      assert.ok((await noCopperRes.json()).error.includes('铜币不足'));

      // 给大号补足铜币（同步服务端与本地缓存）
      serverMain.state.roles.get('main_edge').role.money = 100;
      manager.requireSession(mainAcc.id).characterStore.role.money = 100;

      // 2) 不存在的来源账号 -> 404
      const missingAltRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: 'acc_not_exist', kind: 'BAG', id: '1' }],
        }),
      });
      assert.equal(missingAltRes.status, 404);

      // 3) 大号合宝石忙碌 -> 409
      manager.requireSession(mainAcc.id).setGemSynthBusy(true);
      const mainBusyRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [{ accountId: altEdge.id, kind: 'EQUIP', id: '9501' }],
        }),
      });
      assert.equal(mainBusyRes.status, 409);
      manager.requireSession(mainAcc.id).setGemSynthBusy(false);

      // 4) 来源账号均为跳过态（跨服 + 合宝石忙碌）时快速返回 ok: true 且全 skipped
      manager.requireSession(altBusy.id).setGemSynthBusy(true);
      const allSkippedRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altCross.id, kind: 'BAG', id: '8801', itemId: 5007 },
            { accountId: altBusy.id, kind: 'BAG', id: '8701', itemId: 5007 },
          ],
        }),
      });
      assert.equal(allSkippedRes.status, 200);
      const allSkippedBody = await allSkippedRes.json();
      assert.equal(allSkippedBody.ok, true);
      assert.equal(allSkippedBody.transferredSlots, 0);
      assert.equal(allSkippedBody.skippedSlots, 2);
      assert.deepEqual(allSkippedBody.prePurchase, {
        foundSlots: 0,
        boughtSlots: 0,
        boughtUnits: 0,
        claimedSlots: 0,
        pendingClaimSlots: 0,
        failedSlots: 0,
        copperSpent: 0,
        items: [],
      });
      assert.equal(allSkippedBody.accountResults[0].items[0].reason, '与接收账号不在同一区服');
      assert.equal(allSkippedBody.accountResults[1].items[0].reason, '账号正在执行合宝石');
      manager.requireSession(altBusy.id).setGemSynthBusy(false);

      // 5) 服务端 inventory 不返回 EQUIP 时，兼容回退检查 characterStore.equipments：未锁装备成交、已加锁装备安全跳过
      const equipFallbackRes = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altEdge.id, kind: 'EQUIP', id: '9501', itemId: 32001, name: '未绑长刀' },
            { accountId: altEdge.id, kind: 'EQUIP', id: '9502', itemId: 32002, name: '加锁长刀' },
          ],
        }),
      });
      assert.equal(equipFallbackRes.status, 200);
      const equipFallbackBody = await equipFallbackRes.json();
      assert.equal(equipFallbackBody.ok, true);
      assert.equal(equipFallbackBody.transferredSlots, 1);
      assert.equal(equipFallbackBody.claimedSlots, 1);
      assert.equal(equipFallbackBody.skippedSlots, 1);
      const equipItems = new Map(equipFallbackBody.accountResults[0].items.map((it) => [it.id, it]));
      assert.equal(equipItems.get('9501').status, 'ok');
      assert.equal(equipItems.get('9501').claimStatus, 'claimed');
      assert.equal(equipItems.get('9502').status, 'skipped');
      assert.equal(equipItems.get('9502').reason, '装备已加锁');
    } finally {
      await server.close();
      manager.shutdown();
      await serverMain.close();
      await serverOther.close();
    }
  });

  it('跨页待领与数量缩减回归：大号跨页历史待领绝不误领，前序页满格失败不阻断后续页材料翻页入包，且堆叠缩量按实况成交', async () => {
    const gameMock = await startItemMarketMockServer({
      claimPageSize: 2,
      failClaimKindsForUsernames: new Map([['main_paged', new Set(['EQUIP'])]]),
      rolesByUsername: {
        main_paged: {
          id: 1501,
          nickname: '跨页大号',
          money: 5000,
          initialClaims: [
            {
              id: 80001,
              assets: [{ kind: 'BAG', bag: { id: 1, itemId: 9991, count: 1 }, display: { itemName: '历史待领1' } }],
            },
            {
              id: 80002,
              assets: [{ kind: 'BAG', bag: { id: 2, itemId: 9992, count: 1 }, display: { itemName: '历史待领2' } }],
            },
            {
              id: 80003,
              assets: [{ kind: 'BAG', bag: { id: 3, itemId: 9993, count: 1 }, display: { itemName: '历史待领3_第2页' } }],
            },
          ],
        },
        alt_paged: {
          id: 2501,
          nickname: '跨页小号',
          bagItems: [
            // 预览请求 10 个，实况仅剩 6 个 -> 应按实况 6 个成交
            { id: 9601, itemId: 5007, count: 6, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 9602, itemId: 5016, count: 8, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
          equipments: [
            { id: 7601, tmplId: 33001, isEquipped: false, isBound: false, isLocked: false, equipTmpl: { id: 33001, name: '满格测试剑', reqLevel: 50 } },
            { id: 7602, tmplId: 33002, isEquipped: false, isBound: false, isLocked: false, equipTmpl: { id: 33002, name: '满格测试刀', reqLevel: 50 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-paged-claims');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 50,
        reconnectMaxMs: 120,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '跨页大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_paged',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '跨页小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_paged',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        '跨页测试账号上线',
      );

      // 先上架 2 件装备（落入第 2、3 页且大号装备栏已满无法 claim），再上架 2 组材料（落入第 3、4 页，可正常翻页 claim）
      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'EQUIP', id: '7601', itemId: 33001, count: 1, name: '满格测试剑' },
            { accountId: altAcc.id, kind: 'EQUIP', id: '7602', itemId: 33002, count: 1, name: '满格测试刀' },
            { accountId: altAcc.id, kind: 'BAG', id: '9601', itemId: 5007, count: 10, name: '棉布碎片' },
            { accountId: altAcc.id, kind: 'BAG', id: '9602', itemId: 5016, count: 8, name: '秘银碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.transferredSlots, 4);
      assert.equal(body.transferredUnits, 1 + 1 + 6 + 8);
      assert.equal(body.claimedSlots, 2, '后两页的 2 组材料应跨过前序历史页与失败装备页全部成功入包');
      assert.equal(body.pendingClaimSlots, 2, '2 件满格装备应准确计为 pendingClaimSlots');
      assert.ok(body.claimWarning.includes('2 格'));

      const itemMap = new Map(body.accountResults[0].items.map((it) => [it.id, it]));
      assert.equal(itemMap.get('7601').claimStatus, 'pending_claim');
      assert.equal(itemMap.get('7602').claimStatus, 'pending_claim');
      assert.equal(itemMap.get('9601').transferredCount, 6);
      assert.equal(itemMap.get('9601').claimStatus, 'claimed');
      assert.equal(itemMap.get('9602').transferredCount, 8);
      assert.equal(itemMap.get('9602').claimStatus, 'claimed');

      // 验证大号原有的 3 条跨页历史待领（含第 2 页的 80003）100% 原封未动
      const remainingClaimIds = (gameMock.state.claimsByRoleId.get(1501) || []).map((c) => c.id);
      assert.ok(remainingClaimIds.includes(80001));
      assert.ok(remainingClaimIds.includes(80002));
      assert.ok(remainingClaimIds.includes(80003), '第 2 页的历史待领 80003 绝不应被误领');
      assert.equal(remainingClaimIds.length, 5, '应剩余 3 条历史待领 + 2 件装备待领');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('多等级材料与宝石识别排序：精准提取 1~8 级棉布秘银、万灵石、1~9 级宝石/冥晶石与秘籍残页元数据并按系列等级降序排列', async () => {
    const gameMock = await startItemMarketMockServer({
      rolesByUsername: {
        main_tier: { id: 1601, nickname: '分级主号', money: 50000 },
        alt_tier: {
          id: 2601,
          nickname: '分级小号',
          bagItems: [
            { id: 9701, itemId: 5007, count: 12, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3, reqLevel: 1 } },
            { id: 9702, itemId: 5008, count: 4, isBound: false, itemTmpl: { id: 5008, name: '1级棉布', type: 3, reqLevel: 1 } },
            { id: 9703, itemId: 5011, count: 2, isBound: false, itemTmpl: { id: 5011, name: '4级棉布', type: 3, reqLevel: 1 } },
            { id: 9704, itemId: 5016, count: 9, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3, reqLevel: 1 } },
            { id: 9705, itemId: 5019, count: 3, isBound: false, itemTmpl: { id: 5019, name: '3级秘银', type: 3, reqLevel: 1 } },
            { id: 9706, itemId: 5275, count: 5, isBound: false, itemTmpl: { id: 5275, name: '万灵石3级', type: 3, reqLevel: 30 } },
            { id: 9717, itemId: 5055, count: 3, isBound: false, itemTmpl: { id: 5055, name: '低级宝石摘除符', type: 3, reqLevel: 1 } },
            { id: 9718, itemId: 30008048, count: 1, isBound: false, itemTmpl: { id: 30008048, name: '金刚锉', type: 2, reqLevel: 1 } },
            { id: 9719, itemId: 5049, count: 8, isBound: false, itemTmpl: { id: 5049, name: '低级强化精华', type: 3, reqLevel: 1 } },
            { id: 9707, itemId: 5050, count: 6, isBound: false, itemTmpl: { id: 5050, name: '地煞强化精华', type: 3, reqLevel: 1 } },
            { id: 9716, itemId: 99002, count: 1, isBound: false, itemTmpl: { id: 99002, name: '50级护符打造图', type: 3, reqLevel: 50 } },
            { id: 9708, itemId: 99001, count: 18, isBound: false, itemTmpl: { id: 99001, name: '牛角', type: 3, reqLevel: 35 } },
            { id: 9709, itemId: 50121001, count: 3, isBound: false, itemTmpl: { id: 50121001, name: '黄冥石(1级)', type: 3 } },
            { id: 9710, itemId: 4042, count: 5, isBound: false, itemTmpl: { id: 4042, name: '纯净黄玉(2级)', type: 3, gemLevel: 2 } },
            { id: 9711, itemId: 50321202, count: 1, isBound: false, itemTmpl: { id: 50321202, name: '蓝冥晶石(3级·2级)', type: 3, gemLevel: 3, gemType: '胜利宝石' } },
            { id: 9712, itemId: 4100, count: 2, isBound: false, itemTmpl: { id: 4100, name: '红晶石(5级)', type: 3, gemLevel: 5 } },
            { id: 9713, itemId: 77001, count: 4, isBound: false, itemTmpl: { id: 77001, name: '心法碎片：九阳天书', type: 3 } },
            { id: 9714, itemId: 77002, count: 1, isBound: false, itemTmpl: { id: 77002, name: '秘籍：九阳天书', type: 3 } },
            { id: 9715, itemId: 77003, count: 2, isBound: false, itemTmpl: { id: 77003, name: '招式碎片：含笑半步癫', type: 3 } },
          ],
          equipments: [],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-tier-meta');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '分级主号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_tier',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '分级小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_tier',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        '分级元数据测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items/preview`);
      assert.equal(res.status, 200);
      const preview = await res.json();
      const altView = preview.sourceAccounts.find((a) => a.accountId === altAcc.id);
      assert.ok(altView);

      // 验证秘籍/心法/招式碎片被准确归入 fragment 分类
      const fragCat = preview.categories.find((c) => c.key === 'fragment');
      assert.equal(fragCat.slotCount, 3);
      assert.equal(fragCat.unitCount, 7);

      // 验证打造材料内部排序：棉布(4级 -> 1级 -> 碎片) -> 秘银(3级 -> 碎片) -> 宝石道具(摘除符/金刚锉) -> 万灵石3级 -> 强化进阶(低级/地煞强化精华) -> 杂项材料
      const matItems = altView.items.filter((it) => it.category === 'material');
      assert.deepEqual(
        matItems.map((it) => it.name),
        [
          '4级棉布',
          '1级棉布',
          '棉布碎片',
          '3级秘银',
          '秘银碎片',
          '低级宝石摘除符',
          '金刚锉',
          '万灵石3级',
          '低级强化精华',
          '地煞强化精华',
          '50级护符打造图',
          '牛角',
        ],
      );
      assert.equal(matItems[0].subKind, 'cotton');
      assert.equal(matItems[0].tierLevel, 4);
      assert.equal(matItems[0].tierBadge, '4级');
      assert.equal(matItems[0].shortName, '棉布');
      assert.equal(matItems[0].highValue, true, '2级及以上棉布属于高价值精选');

      assert.equal(matItems[1].highValue, false, '1级棉布不属于高价值精选');
      assert.equal(matItems[2].subKind, 'cotton');
      assert.equal(matItems[2].tierLevel, 0);
      assert.equal(matItems[2].isPiece, true);
      assert.equal(matItems[2].tierBadge, '碎片');
      assert.equal(matItems[2].shortName, '棉布');
      assert.equal(matItems[2].highValue, false);

      assert.equal(matItems[3].highValue, true, '2级及以上秘银属于高价值精选');
      assert.equal(matItems[5].subKind, 'gem_charm');
      assert.equal(matItems[5].highValue, true, '宝石摘除符属于高价值精选');
      assert.equal(matItems[6].subKind, 'gem_charm');
      assert.equal(matItems[6].highValue, true, '打孔道具金刚锉属于宝石操作高价值精选');
      assert.equal(matItems[7].subKind, 'wanling');
      assert.equal(matItems[7].highValue, false, '所有品级万灵石均排除出高价值精选');
      assert.equal(matItems[8].subKind, 'enhance_charm');
      assert.equal(matItems[8].highValue, false, '低级强化精华排除出高价值精选');
      assert.equal(matItems[9].highValue, false, '强化精华排除出高价值精选');
      assert.equal(matItems[10].subKind, 'other_mat');
      assert.equal(matItems[10].tierBadge, '50级');
      assert.equal(matItems[10].shortName, '护符打造图');
      assert.equal(matItems[10].hasTier, false, '>=10级的装备打造图不应标记为 1~9 阶 hasTier');

      // 验证宝石内部排序：5级 -> 3级冥晶石(3·2级) -> 2级纯净 -> 1级冥石（2级及以上均为 highValue: true）
      const gemItems = altView.items.filter((it) => it.category === 'gem');
      assert.deepEqual(
        gemItems.map((it) => it.name),
        ['红晶石(5级)', '蓝冥晶石(3级·2级)', '纯净黄玉(2级)', '黄冥石(1级)'],
      );
      assert.equal(gemItems[0].highValue, true);
      assert.equal(gemItems[1].subKind, 'mingjing');
      assert.equal(gemItems[1].tierLevel, 3);
      assert.equal(gemItems[1].subTierLevel, 2);
      assert.equal(gemItems[1].tierBadge, '3·2级');
      assert.equal(gemItems[1].shortName, '蓝冥晶石');
      assert.equal(gemItems[1].highValue, true);
      assert.equal(gemItems[2].highValue, true, '2级及以上宝石属于高价值精选');

      assert.equal(gemItems[3].category, 'gem');
      assert.equal(gemItems[3].gemLevel, 1);
      assert.equal(gemItems[3].tierBadge, '1级');
      assert.equal(gemItems[3].shortName, '黄冥石');
      assert.equal(gemItems[3].highValue, false, '1级宝石排除出高价值精选');

      // 验证秘籍残页排序：秘籍优先于心法/招式碎片，且全部排除出高价值精选
      const fragItems = altView.items.filter((it) => it.category === 'fragment');
      assert.equal(fragItems[0].name, '秘籍：九阳天书');
      assert.equal(fragItems[0].tierBadge, '秘籍');
      assert.equal(fragItems[0].shortName, '九阳天书');
      assert.equal(fragItems[1].tierBadge, '心法');
      assert.ok(fragItems.every((it) => it.highValue === false), '心法/秘籍/招式碎片全部排除出高价值精选');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归验证：物品归集 ROLE_SYNC 与小号 inventory 慢响应只读自动重试成功，且服务端 ERROR 回包快速失败', async () => {
    const createMockSession = ({ id, roleTag, roleId, nickname, money = 10000, bagItems = [] }, onSend) => {
      const client = new EventEmitter();
      client.isConnected = true;
      client.getBattleState = () => ({ stage: 'idle' });
      const session = {
        _disposed: false,
        emit() {},
        config: { id, label: nickname, roleTag, serverUrl: 'https://tl2.jayczee.top:11212', autopilotEnabled: false },
        connectionState: 'online',
        characterStore: {
          role: { id: roleId, nickname, money, yuanbao: 0 },
          bagItems,
          equipments: [],
          warehouseItems: [],
        },
        bridge: { waiter: null, queryWaiters: new Map() },
        controller: {
          enabled: false,
          busy: false,
          pause() {},
          async start() {},
          log() {},
        },
        gameClient: client,
      };
      client.send = (type, payload) => {
        onSend(session, type, payload);
        return true;
      };
      return session;
    };

    let roleSyncAttempts = 0;
    let altInventoryAttempts = 0;
    let arrivedInMain = false;

    const mainSession = createMockSession(
      { id: 'main_it', roleTag: 'main', roleId: 320, nickname: '芷理', money: 1000 },
      (sess, type, payload) => {
        const reply = (pkt, delayMs = 0) =>
          setTimeout(() => sess.gameClient.emit('packet', pkt), delayMs);
        if (type === 'ROLE_SYNC') {
          roleSyncAttempts += 1;
          if (roleSyncAttempts === 1) {
            // 首次 ROLE_SYNC 模拟超时不回包，触发只读自动重试
            return;
          }
          reply({
            type: 'ROLE_SYNC_RESPONSE',
            success: true,
            data: {
              role: { id: 320, nickname: '芷理', money: sess.characterStore.role.money },
              bagItems: arrivedInMain
                ? [{ id: 9901, itemId: 5007, count: 10, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片' } }]
                : [],
              equipments: [],
            },
          });
          return;
        }
        if (type !== 'MARKET_COMMAND') return;
        if (payload.action === 'list') {
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'list', requestId: payload.requestId, items: [], page: 1, pages: 1, total: 0 },
          });
        } else if (payload.action === 'mine') {
          const claims = sess._pendingClaim
            ? [{ id: 'mc1', assets: [{ kind: 'BAG', bag: { itemId: 5007, count: 10 } }] }]
            : [];
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'mine', requestId: payload.requestId, listings: [], claims, claimTotal: claims.length },
          });
        } else if (payload.action === 'buy') {
          sess.characterStore.role.money -= 1;
          sess._pendingClaim = true;
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: {
              action: 'buy',
              requestId: payload.requestId,
              roleInfo: { role: { id: 320, money: sess.characterStore.role.money } },
            },
          });
        } else if (payload.action === 'claim') {
          sess._pendingClaim = false;
          arrivedInMain = true;
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'claim', requestId: payload.requestId },
          });
        }
      },
    );

    const altSession = createMockSession(
      {
        id: 'alt_it',
        roleTag: 'alt',
        roleId: 763,
        nickname: '小号甲',
        bagItems: [{ id: 8001, itemId: 5007, count: 10, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片' } }],
      },
      (sess, type, payload) => {
        if (type !== 'MARKET_COMMAND') return;
        const reply = (pkt, delayMs = 0) =>
          setTimeout(() => sess.gameClient.emit('packet', pkt), delayMs);
        if (payload.action === 'inventory') {
          altInventoryAttempts += 1;
          if (altInventoryAttempts === 1) {
            // 首次小号 inventory 模拟晚高峰慢响应（95ms > 70ms），触发重试并由首包迟到响应命中
            reply(
              {
                type: 'MARKET_RESPONSE',
                success: true,
                data: {
                  action: 'inventory',
                  requestId: payload.requestId,
                  assets: [
                    {
                      kind: 'BAG',
                      bag: { id: 8001, itemId: 5007, count: 10, isBound: false },
                      display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片' } },
                    },
                  ],
                },
              },
              95,
            );
          }
        } else if (payload.action === 'mine') {
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'mine', requestId: payload.requestId, listings: [], claims: [], claimTotal: 0 },
          });
        } else if (payload.action === 'create') {
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'create', requestId: payload.requestId, listingId: 'L200' },
          });
        }
      },
    );

    const sessions = new Map([
      ['main_it', mainSession],
      ['alt_it', altSession],
    ]);
    const res = await executeItemTransfer({
      accountManager: {
        sessions,
        requireSession: (id) => sessions.get(id),
        listSummaries: () => [],
      },
      normalizeServerUrl: (u) => u,
      mainAccountId: 'main_it',
      items: [{ accountId: 'alt_it', kind: 'BAG', id: '8001', count: 10 }],
      commandTimeoutMs: 70,
      busyWaitTimeoutMs: 100,
    });

    assert.equal(res.ok, true);
    assert.equal(roleSyncAttempts, 3, '归集前首次超时重试 1 次 + 归集后核验 1 次 = 共 3 次 ROLE_SYNC');
    assert.equal(altInventoryAttempts, 2, '小号首次 inventory 超时后应自动发起重试并接纳迟到首包');
    assert.equal(res.transferredSlots, 1);
    assert.equal(res.claimedSlots, 1);

    // 验证 tlbb-v2 适配：64 位 exactId、旧数值 gearProfile 配装保护兼容、moneyCopper、ROLE_SYNC 嵌套 roleInfo 与省略 success
    const exactBagId = '9007199254740993';
    const exactProtectedEqId = '9007199254740995';
    const legacyProtectedNumId = 778899;
    let v2Arrived = false;
    const v2CreatedAssets = [];

    const v2Main = createMockSession(
      { id: 'main_v2_it', roleTag: 'main', roleId: '320', nickname: '芷理', money: 0 },
      (sess, type, payload) => {
        const reply = (pkt) => setImmediate(() => sess.gameClient.emit('packet', pkt));
        if (type === 'ROLE_SYNC') {
          reply({
            type: 'ROLE_SYNC_RESPONSE',
            data: {
              roleInfo: {
                role: { id: '320', nickname: '芷理', moneyCopper: '500' },
                bagItems: v2Arrived
                  ? [{ id: 9902, exactId: '9007199254741111', itemId: 5007, count: 5, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片' } }]
                  : [],
                equipments: [],
              },
            },
          });
          return;
        }
        if (type !== 'MARKET_COMMAND') return;
        if (payload.action === 'list') {
          reply({
            type: 'MARKET_RESPONSE',
            success: true,
            data: { action: 'list', requestId: payload.requestId, items: [], page: 1, pages: 1, total: 0 },
          });
        } else if (payload.action === 'mine') {
          const claims = sess._v2Claim ? [{ id: 'vc1', assets: [{ kind: 'BAG', bag: { itemId: 5007, count: 5 } }] }] : [];
          reply({ type: 'MARKET_RESPONSE', data: { action: 'mine', requestId: payload.requestId, listings: [], claims, claimTotal: claims.length } });
        } else if (payload.action === 'buy') {
          sess._v2Claim = true;
          reply({
            type: 'MARKET_RESPONSE',
            data: { action: 'buy', requestId: payload.requestId, roleInfo: { role: { id: '320', moneyCopper: '499' } } },
          });
        } else if (payload.action === 'claim') {
          sess._v2Claim = false;
          v2Arrived = true;
          reply({ type: 'MARKET_RESPONSE', data: { action: 'claim', requestId: payload.requestId } });
        }
      },
    );
    delete v2Main.characterStore.role.money;
    v2Main.characterStore.role.moneyCopper = '500';

    const v2Alt = createMockSession(
      {
        id: 'alt_v2_it',
        roleTag: 'alt',
        roleId: '763',
        nickname: '小号乙',
        bagItems: [
          { id: 9007199254740992, exactId: exactBagId, itemId: 5007, count: 5, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片' } },
        ],
      },
      (sess, type, payload) => {
        if (type !== 'MARKET_COMMAND') return;
        const reply = (pkt) => setImmediate(() => sess.gameClient.emit('packet', pkt));
        if (payload.action === 'inventory') {
          reply({
            type: 'MARKET_RESPONSE',
            data: {
              action: 'inventory',
              requestId: payload.requestId,
              assets: [
                {
                  kind: 'BAG',
                  exactId: '',
                  bag: { id: 9007199254740992, exactId: exactBagId, itemId: 5007, count: 5, isBound: false },
                  display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片' } },
                },
                {
                  kind: 'EQUIP',
                  equip: { id: legacyProtectedNumId, exactId: exactProtectedEqId, tmplId: 101, isBound: false, isEquipped: false, isLocked: false },
                  display: { equipName: '配装保留护腕', equipTmpl: { id: 101, name: '配装保留护腕' } },
                },
              ],
            },
          });
        } else if (payload.action === 'mine') {
          reply({ type: 'MARKET_RESPONSE', data: { action: 'mine', requestId: payload.requestId, listings: [], claims: [], claimTotal: 0 } });
        } else if (payload.action === 'create') {
          v2CreatedAssets.push(payload.assets[0]);
          reply({ type: 'MARKET_RESPONSE', data: { action: 'create', requestId: payload.requestId, listingId: 'LV2_1' } });
        }
      },
    );
    v2Alt.characterStore.equipments = [
      {
        id: legacyProtectedNumId,
        exactId: exactProtectedEqId,
        tmplId: 101,
        isBound: false,
        isEquipped: false,
        isLocked: false,
        equipTmpl: { id: 101, name: '配装保留护腕', reqLevel: 50 },
      },
    ];
    // gearProfile 仍保存旧数值 ID，预览与实时执行校验均应拦截该 exactId 装备
    v2Alt.controller.gearProfile = { loadouts: { main: [legacyProtectedNumId] } };

    const v2Sessions = new Map([
      ['main_v2_it', v2Main],
      ['alt_v2_it', v2Alt],
    ]);
    const v2Manager = {
      sessions: v2Sessions,
      requireSession: (id) => v2Sessions.get(id),
      listSummaries: () => [],
    };

    const preview = buildItemTransferPreview({
      accountManager: v2Manager,
      normalizeServerUrl: (u) => u,
      mainAccountId: 'main_v2_it',
    });
    assert.equal(preview.mainAccount.role.money, 500);
    const altPreviewItems = preview.sourceAccounts[0].items;
    const bagPreview = altPreviewItems.find((x) => x.kind === 'BAG');
    const eqPreview = altPreviewItems.find((x) => x.kind === 'EQUIP');
    assert.equal(bagPreview.id, exactBagId);
    assert.equal(eqPreview.id, exactProtectedEqId);
    assert.equal(eqPreview.tradable, false);
    assert.equal(eqPreview.disabledReason, '配装方案保留');

    const v2Exec = await executeItemTransfer({
      accountManager: v2Manager,
      normalizeServerUrl: (u) => u,
      mainAccountId: 'main_v2_it',
      items: [
        { accountId: 'alt_v2_it', kind: 'BAG', id: exactBagId, count: 5, itemId: 5007 },
        { accountId: 'alt_v2_it', kind: 'EQUIP', id: exactProtectedEqId, count: 1, itemId: 101 },
      ],
      commandTimeoutMs: 500,
      busyWaitTimeoutMs: 50,
    });
    assert.equal(v2Exec.ok, true);
    assert.equal(v2Exec.transferredSlots, 1);
    assert.equal(v2Exec.claimedSlots, 1);
    assert.equal(v2Exec.skippedSlots, 1);
    assert.deepEqual(v2CreatedAssets, [{ kind: 'BAG', id: exactBagId, count: 5 }]);
    const skippedEq = v2Exec.accountResults[0].items.find((x) => x.kind === 'EQUIP');
    assert.equal(skippedEq.status, 'skipped');
    assert.equal(skippedEq.reason, '配装方案保留');
  });

  it('25 单上限破局与跨页扫货归集：自动翻页清空指定给大号的 1 铜在售单并领入背包（绝不误买公开单/他人单/高价单），释放槽位后顺利完成正式归集', async () => {
    // 1) 先校验 isDirectedOneCopperListing 过滤边界
    assert.equal(
      isDirectedOneCopperListing({ id: 1, price: 1, currency: 1, owner_id: 2001 }, 1001, '扫货大号'),
      false,
      '无目标买家的公开 1 铜商品绝不误买',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 2, price: 1, currency: 1, owner_id: 1001, target_id: 1001 },
        1001,
        '扫货大号',
      ),
      false,
      '大号自己发布的挂单绝不误买',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 3, price: 1, currency: 1, owner_id: 2001, target_nickname: '扫货大号' },
        1001,
        '扫货大号',
      ),
      true,
      '仅按 target_nickname 定向给大号的 1 铜单应准确识别',
    );

    // 2) 构造交易行预置挂单：
    // - alt_full 已挂满 25 单 1 铜指定给大号（ID 51001..51025，每单 2 个棉布碎片）
    // - alt_other 另挂 6 单 1 铜指定给大号（ID 51026..51031，含按昵称定向、LEGACY 传统单、纯 PET 珍兽直入栏），使总定向单达 31 单 > listPageSize(10) 跨多页
    // - 混入 5 种干扰单：公开 1 铜单(59001)、指定他人的 1 铜单(59002)、指定大号的 2 铜单(59003)、指定大号的 1 元宝单(59004)、大号自己挂的 1 铜单(59005)
    const initialListings = [];
    for (let i = 1; i <= 25; i += 1) {
      initialListings.push({
        id: 51000 + i,
        owner_id: 2701,
        owner_name: '满单小号',
        mode: 'SALE',
        state: 'OPEN',
        price: 1,
        currency: 1,
        target_id: 1701,
        title: `前置棉布#${i}`,
        assets: [
          {
            kind: 'BAG',
            bag: {
              id: 41000 + i,
              itemId: 5007,
              count: 2,
              isBound: false,
              itemTmpl: { id: 5007, name: '棉布碎片', type: 3 },
            },
            display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          },
        ],
      });
    }
    // 其他小号的 6 单跨页定向 1 铜（含普通 BAG×3、按昵称定向×1、LEGACY×1、纯 PET 直入栏×1）
    for (let i = 1; i <= 3; i += 1) {
      initialListings.push({
        id: 51025 + i,
        owner_id: 2702,
        owner_name: '跨页小号乙',
        mode: 'SALE',
        state: 'OPEN',
        price: 1,
        currency: 1,
        target_id: 1701,
        assets: [
          {
            kind: 'BAG',
            bag: {
              id: 42000 + i,
              itemId: 5016,
              count: 3,
              isBound: false,
              itemTmpl: { id: 5016, name: '秘银碎片', type: 3 },
            },
            display: { itemName: '秘银碎片', itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          },
        ],
      });
    }
    // 第 29 单：仅凭 target_nickname 匹配大号
    initialListings.push({
      id: 51029,
      owner_id: 2702,
      owner_name: '跨页小号乙',
      mode: 'SALE',
      state: 'OPEN',
      price: 1,
      currency: 1,
      target_nickname: '扫货大号',
      assets: [
        {
          kind: 'BAG',
          bag: {
            id: 42004,
            itemId: 5016,
            count: 4,
            isBound: false,
            itemTmpl: { id: 5016, name: '秘银碎片', type: 3 },
          },
          display: { itemName: '秘银碎片', itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
        },
      ],
    });
    // 第 30 单：LEGACY 传统挂单（应走 legacyBuy）
    initialListings.push({
      id: 51030,
      source: 'LEGACY',
      owner_id: 2702,
      owner_name: '跨页小号乙',
      mode: 'SALE',
      state: 'OPEN',
      price: 1,
      currency: 1,
      target_id: 1701,
      assets: [
        {
          kind: 'EQUIP',
          equip: {
            id: 42005,
            tmplId: 35001,
            isEquipped: false,
            isBound: false,
            isLocked: false,
            equipTmpl: { id: 35001, name: '旧版定向护符', reqLevel: 60 },
          },
          display: { equipName: '旧版定向护符', equipTmpl: { id: 35001, name: '旧版定向护符', reqLevel: 60 } },
        },
      ],
    });
    // 第 31 单：纯珍兽 PET 挂单（直入珍兽栏，不产生 claim，计入 prePurchase.claimedSlots）
    initialListings.push({
      id: 51031,
      owner_id: 2702,
      owner_name: '跨页小号乙',
      mode: 'SALE',
      state: 'OPEN',
      price: 1,
      currency: 1,
      target_id: 1701,
      assets: [
        {
          kind: 'PET',
          pet: { id: 42006, name: '九黎妖虎' },
        },
      ],
    });

    // 干扰单（全部绝不能被误买）
    const decoyListings = [
      {
        id: 59001,
        owner_id: 2702,
        owner_name: '跨页小号乙',
        mode: 'SALE',
        state: 'OPEN',
        price: 1,
        currency: 1,
        assets: [{ kind: 'BAG', bag: { id: 49001, itemId: 5007, count: 1, isBound: false }, display: { itemName: '公开1铜棉布' } }],
      },
      {
        id: 59002,
        owner_id: 2702,
        owner_name: '跨页小号乙',
        mode: 'SALE',
        state: 'OPEN',
        price: 1,
        currency: 1,
        target_id: 9999,
        assets: [{ kind: 'BAG', bag: { id: 49002, itemId: 5007, count: 1, isBound: false }, display: { itemName: '他人定向1铜' } }],
      },
      {
        id: 59003,
        owner_id: 2702,
        owner_name: '跨页小号乙',
        mode: 'SALE',
        state: 'OPEN',
        price: 2,
        currency: 1,
        target_id: 1701,
        assets: [{ kind: 'BAG', bag: { id: 49003, itemId: 5007, count: 1, isBound: false }, display: { itemName: '2铜定向商品' } }],
      },
      {
        id: 59004,
        owner_id: 2702,
        owner_name: '跨页小号乙',
        mode: 'SALE',
        state: 'OPEN',
        price: 1,
        currency: 2,
        target_id: 1701,
        assets: [{ kind: 'BAG', bag: { id: 49004, itemId: 5007, count: 1, isBound: false }, display: { itemName: '1元宝定向商品' } }],
      },
      {
        id: 59005,
        owner_id: 1701,
        owner_name: '扫货大号',
        mode: 'SALE',
        state: 'OPEN',
        price: 1,
        currency: 1,
        target_id: 1701,
        assets: [{ kind: 'BAG', bag: { id: 49005, itemId: 5007, count: 1, isBound: false }, display: { itemName: '大号自挂1铜' } }],
      },
    ];
    initialListings.push(...decoyListings);

    const gameMock = await startItemMarketMockServer({
      listPageSize: 10,
      claimPageSize: 8,
      initialListings,
      rolesByUsername: {
        main_sweep: {
          id: 1701,
          nickname: '扫货大号',
          money: 5000,
          initialClaims: [
            {
              id: 87001,
              assets: [{ kind: 'BAG', bag: { id: 1, itemId: 9998, count: 1 }, display: { itemName: '原有历史待领' } }],
            },
          ],
        },
        alt_full: {
          id: 2701,
          nickname: '满单小号',
          bagItems: [
            { id: 9801, itemId: 5007, count: 15, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 9802, itemId: 4050, count: 3, isBound: false, itemTmpl: { id: 4050, name: '黄晶石(3级)', type: 3, gemLevel: 3 } },
          ],
          equipments: [
            { id: 9803, tmplId: 35002, isEquipped: false, isBound: false, isLocked: false, equipTmpl: { id: 35002, name: '破局战靴', reqLevel: 70 } },
          ],
        },
        alt_other: {
          id: 2702,
          nickname: '跨页小号乙',
          bagItems: [],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-prepurchase-25');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '扫货大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_sweep',
        password: 'pw',
      });
      const altFullAcc = await createAcc({
        label: '满单小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_full',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altFullAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altFullAcc.id).connectionState === 'online',
        5000,
        '25单破局测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altFullAcc.id, kind: 'BAG', id: '9801', itemId: 5007, count: 15, name: '棉布碎片' },
            { accountId: altFullAcc.id, kind: 'BAG', id: '9802', itemId: 4050, count: 3, name: '黄晶石(3级)' },
            { accountId: altFullAcc.id, kind: 'EQUIP', id: '9803', itemId: 35002, count: 1, name: '破局战靴' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      // 验证前置扫货明细与统计（25*2 + 3*3 + 4 + 1 + 1 = 65 件）
      assert.equal(body.ok, true);
      assert.equal(body.prePurchase.foundSlots, 31);
      assert.equal(body.prePurchase.boughtSlots, 31);
      assert.equal(body.prePurchase.boughtUnits, 65);
      assert.equal(body.prePurchase.claimedSlots, 31, '30 单物品自动 claim + 1 单纯珍兽直入栏 = 31 单');
      assert.equal(body.prePurchase.pendingClaimSlots, 0);
      assert.equal(body.prePurchase.failedSlots, 0);
      assert.equal(body.prePurchase.copperSpent, 31);
      assert.equal(body.prePurchase.items.length, 31);
      assert.ok(body.prePurchase.items.every((it) => it.status === 'ok' && it.reason === ''));

      // 验证 LEGACY 挂单走了 legacyBuy
      const legacyBuyEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'legacyBuy',
      );
      assert.equal(legacyBuyEvents.length, 1);
      assert.equal(legacyBuyEvents[0].payload.legacyId, 51030);

      // 验证所有 5 类干扰单 100% 保持 OPEN 绝未被误买
      for (const decoyId of [59001, 59002, 59003, 59004, 59005]) {
        assert.equal(
          gameMock.state.listings.get(decoyId).state,
          'OPEN',
          `干扰单 #${decoyId} 绝不应被误买`,
        );
      }

      // 验证正式归集统计与前置扫货严格隔离，且释放 25 单槽位后小号背包 3 格物品全部成交并核验到账
      assert.equal(body.totalRequestedSlots, 3);
      assert.equal(body.transferredSlots, 3);
      assert.equal(body.transferredUnits, 19);
      assert.equal(body.claimedSlots, 3);
      assert.equal(body.pendingClaimSlots, 0);
      assert.equal(body.skippedSlots, 0);
      assert.equal(body.failedSlots, 0);
      assert.equal(body.copperSpent, 3);
      assert.equal(body.claimWarning, '');

      // 验证大号背包精确收到前置 50 个 + 正式 15 个 = 65 个棉布碎片、13 个秘银碎片、3 个黄晶石、2 件装备，且历史待领 87001 原封不动
      const mainRole = gameMock.state.roles.get('main_sweep');
      const totalCotton = mainRole.bagItems
        .filter((b) => b.itemId === 5007)
        .reduce((acc, b) => acc + b.count, 0);
      const totalMithril = mainRole.bagItems
        .filter((b) => b.itemId === 5016)
        .reduce((acc, b) => acc + b.count, 0);
      const totalGem = mainRole.bagItems
        .filter((b) => b.itemId === 4050)
        .reduce((acc, b) => acc + b.count, 0);
      assert.equal(totalCotton, 65);
      assert.equal(totalMithril, 13);
      assert.equal(totalGem, 3);
      assert.equal(mainRole.equipments.length, 2);
      assert.equal(mainRole.role.money, 5000 - 31 - 3);
      const remainingMainClaims = gameMock.state.claimsByRoleId.get(1701) || [];
      assert.deepEqual(
        remainingMainClaims.map((c) => c.id),
        [87001],
        '原有历史待领 87001 绝不应被误领',
      );
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('WebSocket ITEM_TRANSFER_PROGRESS 实时步骤推送：完整依次推送 prepare -> pre_purchase -> transfer -> claim -> verify -> done 且字段契约严格对齐', async () => {
    const gameMock = await startItemMarketMockServer({
      initialListings: [
        {
          id: 52001,
          owner_id: 2801,
          owner_name: '推送小号',
          mode: 'SALE',
          state: 'OPEN',
          price: 1,
          currency: 1,
          target_id: 1801,
          assets: [
            {
              kind: 'BAG',
              bag: {
                id: 43001,
                itemId: 5007,
                count: 5,
                isBound: false,
                itemTmpl: { id: 5007, name: '棉布碎片', type: 3 },
              },
              display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            },
          ],
        },
      ],
      rolesByUsername: {
        main_ws: { id: 1801, nickname: '推送大号', money: 1000 },
        alt_ws: {
          id: 2801,
          nickname: '推送小号',
          bagItems: [
            { id: 9901, itemId: 4050, count: 4, isBound: false, itemTmpl: { id: 4050, name: '红晶石(3级)', type: 3, gemLevel: 3 } },
            { id: 9902, itemId: 5016, count: 6, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-ws-progress');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });
    const wsUrl = url.replace(/^http/, 'ws') + '/api/ws';
    const ws = new WebSocket(wsUrl);
    const progressFrames = [];

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = parseTagged(typeof raw === 'string' ? raw : raw.toString('utf8'));
        if (msg?.type === 'ITEM_TRANSFER_PROGRESS') {
          progressFrames.push(msg.progress);
        }
      });

      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };
      const mainAcc = await createAcc({
        label: '推送大号备注',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_ws',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '推送小号备注',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_ws',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        'WS 推送测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '9901', itemId: 4050, count: 4, name: '红晶石(3级)' },
            { accountId: altAcc.id, kind: 'BAG', id: '9902', itemId: 5016, count: 6, name: '秘银碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.prePurchase.boughtSlots, 1);
      assert.equal(body.transferredSlots, 2);
      assert.equal(body.claimedSlots, 2);

      await waitFor(
        () => progressFrames.some((p) => p.phase === 'done' && p.status === 'done'),
        3000,
        '收到 ITEM_TRANSFER_PROGRESS done 帧',
      );

      // 验证阶段严格按 prepare -> pre_purchase -> transfer -> claim -> verify -> done 演进
      const distinctPhases = [];
      for (const frame of progressFrames) {
        if (distinctPhases[distinctPhases.length - 1] !== frame.phase) {
          distinctPhases.push(frame.phase);
        }
      }
      assert.deepEqual(distinctPhases, [
        'prepare',
        'pre_purchase',
        'transfer',
        'claim',
        'verify',
        'done',
      ]);

      const expectedStepIndexByPhase = {
        prepare: 0,
        pre_purchase: 1,
        transfer: 2,
        claim: 3,
        verify: 4,
        done: 4,
      };
      const transferId = progressFrames[0].transferId;
      assert.ok(typeof transferId === 'string' && transferId.length > 0);

      for (const frame of progressFrames) {
        assert.equal(frame.transferId, transferId);
        assert.equal(frame.mainAccountId, mainAcc.id);
        assert.equal(frame.mainLabel, '推送大号备注');
        assert.equal(frame.stepIndex, expectedStepIndexByPhase[frame.phase]);
        assert.ok(['running', 'done', 'error'].includes(frame.status));
        assert.equal(typeof frame.message, 'string');
        assert.ok(Number.isInteger(frame.current) && frame.current >= 0);
        assert.ok(Number.isInteger(frame.total) && frame.total >= 0);
        assert.ok(typeof frame.updatedAt === 'number' && frame.updatedAt > 0);

        // 严格校验 stats 18 个契约字段完整存在且类型正确
        const s = frame.stats;
        for (const numKey of [
          'preFoundSlots',
          'preBoughtSlots',
          'preBoughtUnits',
          'preClaimedSlots',
          'prePendingClaimSlots',
          'preFailedSlots',
          'totalRequestedSlots',
          'processedSlots',
          'transferredSlots',
          'transferredUnits',
          'skippedSlots',
          'failedSlots',
          'claimedAckSlots',
          'claimedSlots',
          'currentAccountIndex',
          'totalAccounts',
        ]) {
          assert.equal(typeof s[numKey], 'number', `stats.${numKey} 应为数字`);
        }
        assert.equal(typeof s.currentAccountLabel, 'string');
        assert.equal(typeof s.currentItemName, 'string');
      }

      // 验证 pre_purchase 阶段进度 current 与完成比例单调不倒退
      const preFrames = progressFrames.filter((f) => f.phase === 'pre_purchase');
      let prevPreCurrent = 0;
      let prevPreRatio = 0;
      for (const f of preFrames) {
        assert.ok(f.current >= prevPreCurrent, 'pre_purchase current 应单调不倒退');
        prevPreCurrent = f.current;
        if (f.total > 0) {
          const ratio = f.current / f.total;
          assert.ok(ratio + 1e-9 >= prevPreRatio, 'pre_purchase 进度百分比应单调不倒退');
          prevPreRatio = ratio;
        }
      }

      // 验证最终 done 帧统计与 HTTP 响应严格一致
      const doneFrame = progressFrames[progressFrames.length - 1];
      assert.equal(doneFrame.phase, 'done');
      assert.equal(doneFrame.stepIndex, 4);
      assert.equal(doneFrame.status, 'done');
      assert.equal(doneFrame.current, 2);
      assert.equal(doneFrame.total, 2);
      assert.equal(doneFrame.stats.preFoundSlots, 1);
      assert.equal(doneFrame.stats.preBoughtSlots, 1);
      assert.equal(doneFrame.stats.preBoughtUnits, 5);
      assert.equal(doneFrame.stats.preClaimedSlots, 1);
      assert.equal(doneFrame.stats.prePendingClaimSlots, 0);
      assert.equal(doneFrame.stats.preFailedSlots, 0);
      assert.equal(doneFrame.stats.totalRequestedSlots, 2);
      assert.equal(doneFrame.stats.processedSlots, 2);
      assert.equal(doneFrame.stats.transferredSlots, 2);
      assert.equal(doneFrame.stats.transferredUnits, 10);
      assert.equal(doneFrame.stats.claimedAckSlots, 2);
      assert.equal(doneFrame.stats.claimedSlots, 2);
      assert.equal(doneFrame.stats.totalAccounts, 1);
      assert.equal(doneFrame.stats.currentAccountIndex, 1);
      assert.equal(doneFrame.stats.currentAccountLabel, '推送小号备注');
    } finally {
      ws.terminate();
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('前置降级与异常隔离：list 失败安全降级并在小号 mine 兜底补买且零串账，前置装备满格待领不阻塞正式归集', async () => {
    const gameMock = await startItemMarketMockServer({
      failList: true,
      failClaimKindsForUsernames: new Map([['main_fallback', new Set(['EQUIP'])]]),
      initialListings: [
        // 漏网之鱼 1：小号在售 1 铜材料，因 list 失败在阶段 2 兜底补买并当场领入背包（与正式归集同 itemId=5007，验证基线刷新防串账）
        {
          id: 53001,
          owner_id: 2901,
          owner_name: '兜底小号',
          mode: 'SALE',
          state: 'OPEN',
          price: 1,
          currency: 1,
          target_id: 1901,
          assets: [
            {
              kind: 'BAG',
              bag: { id: 44001, itemId: 5007, count: 4, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
              display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            },
          ],
        },
        // 漏网之鱼 2：小号在售 1 铜装备，因大号装备栏已满领取失败，暂留待领且不干扰后续正式归集
        {
          id: 53002,
          owner_id: 2901,
          owner_name: '兜底小号',
          mode: 'SALE',
          state: 'OPEN',
          price: 1,
          currency: 1,
          target_id: 1901,
          assets: [
            {
              kind: 'EQUIP',
              equip: { id: 44002, tmplId: 36001, isEquipped: false, isBound: false, isLocked: false, equipTmpl: { id: 36001, name: '满格前置甲', reqLevel: 70 } },
              display: { equipName: '满格前置甲', equipTmpl: { id: 36001, name: '满格前置甲', reqLevel: 70 } },
            },
          ],
        },
      ],
      rolesByUsername: {
        main_fallback: { id: 1901, nickname: '兜底大号', money: 100 },
        alt_fallback: {
          id: 2901,
          nickname: '兜底小号',
          bagItems: [
            { id: 9951, itemId: 5007, count: 6, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-fallback-straggler');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '兜底大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_fallback',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '兜底小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_fallback',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        '兜底测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '9951', itemId: 5007, count: 6, name: '棉布碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.prePurchase.foundSlots, 2);
      assert.equal(body.prePurchase.boughtSlots, 2);
      assert.equal(body.prePurchase.boughtUnits, 5);
      assert.equal(body.prePurchase.claimedSlots, 1);
      assert.equal(body.prePurchase.pendingClaimSlots, 1);
      assert.equal(body.prePurchase.copperSpent, 2);

      // 正式归集完全隔离：1 格棉布碎片×6 成交且精确核验到账，总背包棉布碎片为 4 + 6 = 10
      assert.equal(body.transferredSlots, 1);
      assert.equal(body.transferredUnits, 6);
      assert.equal(body.claimedSlots, 1);
      assert.equal(body.pendingClaimSlots, 0);
      assert.equal(body.copperSpent, 1);
      assert.ok(body.claimWarning.includes('前置'), '前置未领出待领应给出清晰提示');

      const mainRole = gameMock.state.roles.get('main_fallback');
      const totalCotton = mainRole.bagItems
        .filter((b) => b.itemId === 5007)
        .reduce((acc, b) => acc + b.count, 0);
      assert.equal(totalCotton, 10);
      assert.equal((gameMock.state.claimsByRoleId.get(1901) || []).length, 1, '仅剩 1 条满格装备待领');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归测试 1：多小号兜底补买隔离（阶段 1 list 失败前移兜底 + 阶段 2 动态新增漏网单均绝不误领前序小号正式待领或串账）', async () => {
    // 子场景 A：list 失败，阶段 1 前移扫描 2 个小号 mine 统一清理并领取后再拍基线
    // 子场景 B：list 正常为空，alt1 先完成正式归集进入大号待领后，alt2 在阶段 2 查询 mine 瞬间动态挂出 1 条同模板 1 铜定向漏网单；
    //          验证阶段 2 仅领取该漏网单并增量修正 mainHoldingsBefore，绝不误领 alt1 正式单，两个小号正式归集全部准确核验到账！
    let injectedStage2Straggler = false;
    const gameMock = await startItemMarketMockServer({
      onBeforeMine: ({ username, state }) => {
        if (username === 'alt_iso_2' && !injectedStage2Straggler) {
          injectedStage2Straggler = true;
          state.listings.set(54099, {
            id: 54099,
            owner_id: 2912,
            owner_name: '隔离小号2',
            mode: 'SALE',
            state: 'OPEN',
            price: 1,
            currency: 1,
            target_id: 1910,
            assets: [
              {
                kind: 'BAG',
                bag: {
                  id: 44099,
                  itemId: 5007,
                  count: 7,
                  isBound: false,
                  itemTmpl: { id: 5007, name: '棉布碎片', type: 3 },
                },
                display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
              },
            ],
          });
        }
      },
      rolesByUsername: {
        main_iso: { id: 1910, nickname: '隔离大号', money: 1000 },
        alt_iso_1: {
          id: 2911,
          nickname: '隔离小号1',
          bagItems: [
            // 与 alt2 动态漏网单相同模板 itemId=5007，专门验证 alt1 正式待领不被误领且不被固化进基线
            { id: 9961, itemId: 5007, count: 10, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
        alt_iso_2: {
          id: 2912,
          nickname: '隔离小号2',
          bagItems: [
            { id: 9962, itemId: 5007, count: 8, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
            { id: 9963, itemId: 5016, count: 5, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-multi-alt-straggler');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '隔离大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_iso',
        password: 'pw',
      });
      const alt1 = await createAcc({
        label: '隔离小号1',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_iso_1',
        password: 'pw',
      });
      const alt2 = await createAcc({
        label: '隔离小号2',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_iso_2',
        password: 'pw',
      });

      for (const acc of [mainAcc, alt1, alt2]) {
        manager.requireSession(acc.id).connect();
      }
      await waitFor(
        () =>
          [mainAcc, alt1, alt2].every(
            (acc) => manager.requireSession(acc.id).connectionState === 'online',
          ),
        5000,
        '多小号隔离测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: alt1.id, kind: 'BAG', id: '9961', itemId: 5007, count: 10, name: '棉布碎片' },
            { accountId: alt2.id, kind: 'BAG', id: '9962', itemId: 5007, count: 8, name: '棉布碎片' },
            { accountId: alt2.id, kind: 'BAG', id: '9963', itemId: 5016, count: 5, name: '秘银碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(injectedStage2Straggler, true);
      assert.equal(body.ok, true);
      assert.equal(body.prePurchase.foundSlots, 1);
      assert.equal(body.prePurchase.boughtSlots, 1);
      assert.equal(body.prePurchase.boughtUnits, 7);
      assert.equal(body.prePurchase.claimedSlots, 1);
      assert.equal(body.prePurchase.pendingClaimSlots, 0);
      assert.equal(body.prePurchase.copperSpent, 1);

      // 两个小号的 3 格正式归集物品全部精准核验到账，零串账、零误报
      assert.equal(body.transferredSlots, 3);
      assert.equal(body.transferredUnits, 23);
      assert.equal(body.claimedSlots, 3);
      assert.equal(body.pendingClaimSlots, 0);
      assert.equal(body.copperSpent, 3);
      assert.equal(body.claimWarning, '');

      const mainRole = gameMock.state.roles.get('main_iso');
      const totalCotton = mainRole.bagItems
        .filter((b) => b.itemId === 5007)
        .reduce((acc, b) => acc + b.count, 0);
      const totalMithril = mainRole.bagItems
        .filter((b) => b.itemId === 5016)
        .reduce((acc, b) => acc + b.count, 0);
      assert.equal(totalCotton, 7 + 10 + 8);
      assert.equal(totalMithril, 5);
      assert.equal((gameMock.state.claimsByRoleId.get(1910) || []).length, 0);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归测试 2：前置扫货铜币耗尽停止发包（剩余前置单与正式归集直接标铜币不足，不发无效 buy/create 请求）', async () => {
    const initialListings = [1, 2, 3, 4].map((i) => ({
      id: 55000 + i,
      owner_id: 2921,
      owner_name: '耗尽小号',
      mode: 'SALE',
      state: 'OPEN',
      price: 1,
      currency: 1,
      target_id: 1920,
      assets: [
        {
          kind: 'BAG',
          bag: { id: 45000 + i, itemId: 5007, count: 2, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
        },
      ],
    }));
    const gameMock = await startItemMarketMockServer({
      initialListings,
      rolesByUsername: {
        main_poor: { id: 1920, nickname: '两铜大号', money: 2 },
        alt_poor: {
          id: 2921,
          nickname: '耗尽小号',
          bagItems: [
            { id: 9971, itemId: 5016, count: 5, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-copper-exhaust');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '两铜大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_poor',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '耗尽小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_poor',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        '铜币耗尽测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '9971', itemId: 5016, count: 5, name: '秘银碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.prePurchase.foundSlots, 4);
      assert.equal(body.prePurchase.boughtSlots, 2);
      assert.equal(body.prePurchase.boughtUnits, 4);
      assert.equal(body.prePurchase.claimedSlots, 2);
      assert.equal(body.prePurchase.failedSlots, 2);
      assert.equal(body.prePurchase.copperSpent, 2);
      assert.equal(body.prePurchase.items[2].status, 'failed');
      assert.equal(body.prePurchase.items[2].reason, '接收账号铜币不足 1 铜');
      assert.equal(body.prePurchase.items[3].status, 'failed');
      assert.equal(body.prePurchase.items[3].reason, '接收账号铜币不足 1 铜');

      assert.equal(body.transferredSlots, 0);
      assert.equal(body.failedSlots, 1);
      assert.equal(body.accountResults[0].items[0].status, 'failed');
      assert.equal(body.accountResults[0].items[0].reason, '接收账号铜币不足 1 铜');

      // 关键断言：服务端严格只收到 2 次 buy 与 0 次 create，绝不多发无效请求
      const buyEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'buy',
      );
      const createEvents = gameMock.state.events.filter(
        (e) => e.type === 'MARKET_COMMAND' && e.action === 'create',
      );
      assert.equal(buyEvents.length, 2, '铜币耗尽后绝不再发第 3、4 单 buy 请求');
      assert.equal(createEvents.length, 0, '铜币耗尽后绝不再发正式归集 create 请求');
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归测试 3：前置单条购买失败异常隔离（第 1 单购买失败不中断第 2、3 单购入入包及正式归集）', async () => {
    const initialListings = [1, 2, 3].map((i) => ({
      id: 56000 + i,
      owner_id: 2931,
      owner_name: '隔离买单小号',
      mode: 'SALE',
      state: 'OPEN',
      price: 1,
      currency: 1,
      target_id: 1930,
      assets: [
        {
          kind: 'BAG',
          bag: { id: 46000 + i, itemId: 5007, count: 3, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          display: { itemName: '棉布碎片', itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
        },
      ],
    }));
    const gameMock = await startItemMarketMockServer({
      initialListings,
      failBuyForListingIds: new Set(['56001']),
      rolesByUsername: {
        main_pre_err: { id: 1930, nickname: '前置隔离大号', money: 1000 },
        alt_pre_err: {
          id: 2931,
          nickname: '隔离买单小号',
          bagItems: [
            { id: 9981, itemId: 5016, count: 4, isBound: false, itemTmpl: { id: 5016, name: '秘银碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-pre-buy-err');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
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
        label: '前置隔离大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_pre_err',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '隔离买单小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_pre_err',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        '前置买单失败隔离测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '9981', itemId: 5016, count: 4, name: '秘银碎片' },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(body.ok, true);
      assert.equal(body.prePurchase.foundSlots, 3);
      assert.equal(body.prePurchase.boughtSlots, 2);
      assert.equal(body.prePurchase.boughtUnits, 6);
      assert.equal(body.prePurchase.claimedSlots, 2);
      assert.equal(body.prePurchase.pendingClaimSlots, 0);
      assert.equal(body.prePurchase.failedSlots, 1);
      assert.equal(body.prePurchase.items[0].status, 'failed');
      assert.ok(body.prePurchase.items[0].reason.includes('模拟购买单据异常'));
      assert.equal(body.prePurchase.items[1].status, 'ok');
      assert.equal(body.prePurchase.items[2].status, 'ok');

      assert.equal(body.transferredSlots, 1);
      assert.equal(body.claimedSlots, 1);
      assert.equal(body.pendingClaimSlots, 0);
    } finally {
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归测试 4：归集中途 ROLE_SYNC 失败抛 502 时 WS 推送 status=error 终态帧且 ControlServer 清理阶段缓存', async () => {
    const gameMock = await startItemMarketMockServer({
      failRoleSyncForUsernames: new Set(['main_ws_err']),
      rolesByUsername: {
        main_ws_err: { id: 1940, nickname: '报错大号', money: 1000 },
        alt_ws_err: {
          id: 2941,
          nickname: '报错小号',
          bagItems: [
            { id: 9991, itemId: 5007, count: 3, isBound: false, itemTmpl: { id: 5007, name: '棉布碎片', type: 3 } },
          ],
        },
      },
    });

    const dataDir = path.join(tempRoot, 'data-ws-error');
    const manager = new AccountManager({
      dataDir,
      clientOptions: {
        reconnectBaseMs: 35,
        reconnectMaxMs: 100,
        heartbeatIntervalMs: 0,
        watchdogIntervalMs: 0,
      },
    });
    const server = new ControlServer({
      accountManager: manager,
      webDistDir: path.join(tempRoot, 'missing-dist'),
      snapshotIntervalMs: 5000,
      panelTickIntervalMs: 5000,
    });
    const { url } = await server.listen({ host: '127.0.0.1', port: 0 });
    const ws = new WebSocket(url.replace(/^http/, 'ws') + '/api/ws');
    const progressFrames = [];

    try {
      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = parseTagged(typeof raw === 'string' ? raw : raw.toString('utf8'));
        if (msg?.type === 'ITEM_TRANSFER_PROGRESS') {
          progressFrames.push(msg.progress);
        }
      });

      const createAcc = async (body) => {
        const res = await fetch(`${url}/api/accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return (await res.json()).account;
      };
      const mainAcc = await createAcc({
        label: '报错大号',
        roleTag: 'main',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'main_ws_err',
        password: 'pw',
      });
      const altAcc = await createAcc({
        label: '报错小号',
        roleTag: 'alt',
        serverUrl: gameMock.serverUrl,
        authType: 'password',
        username: 'alt_ws_err',
        password: 'pw',
      });

      manager.requireSession(mainAcc.id).connect();
      manager.requireSession(altAcc.id).connect();
      await waitFor(
        () =>
          manager.requireSession(mainAcc.id).connectionState === 'online' &&
          manager.requireSession(altAcc.id).connectionState === 'online',
        5000,
        'WS 错误测试账号上线',
      );

      const res = await fetch(`${url}/api/accounts/transfer-items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mainAccountId: mainAcc.id,
          items: [
            { accountId: altAcc.id, kind: 'BAG', id: '9991', itemId: 5007, count: 3, name: '棉布碎片' },
          ],
        }),
      });
      assert.equal(res.status, 502);

      await waitFor(
        () => progressFrames.some((p) => p.status === 'error'),
        3000,
        '收到 ITEM_TRANSFER_PROGRESS error 终态帧',
      );
      const errFrame = progressFrames[progressFrames.length - 1];
      assert.equal(errFrame.status, 'error');
      assert.ok(errFrame.message.includes('读取接收账号背包实况失败'));
      assert.equal(
        server._lastItemTransferProgressPhase.size,
        0,
        '终态帧发送后 ControlServer 应清理 _lastItemTransferProgressPhase 映射',
      );
    } finally {
      ws.terminate();
      await server.close();
      manager.shutdown();
      await gameMock.close();
    }
  });

  it('回归测试 5：isDirectedOneCopperListing 全量负向与优先 target_id 边界校验', () => {
    const mainRoleId = 1001;
    const mainNickname = '乔峰';

    assert.equal(
      isDirectedOneCopperListing(
        { id: 101, mode: 'BARTER', state: 'OPEN', owner_id: 2001, price: 1, currency: 1, target_id: mainRoleId },
        mainRoleId,
        mainNickname,
      ),
      false,
      '非 SALE 模式（BARTER）返回 false',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 102, mode: 'SALE', state: 'SOLD', owner_id: 2001, price: 1, currency: 1, target_id: mainRoleId },
        mainRoleId,
        mainNickname,
      ),
      false,
      '非 OPEN 状态（SOLD）返回 false',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 103, mode: 'SALE', state: 'OPEN', owner_id: mainRoleId, price: 1, currency: 1, target_id: mainRoleId },
        mainRoleId,
        mainNickname,
      ),
      false,
      '大号自己发布的挂单返回 false',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 104, mode: 'SALE', state: 'OPEN', owner_id: 2001, price: 1, currency: 1 },
        mainRoleId,
        mainNickname,
      ),
      false,
      '公开无目标 1 铜挂单返回 false',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 105, mode: 'SALE', state: 'OPEN', owner_id: 2001, price: 2, currency: 1, target_id: mainRoleId },
        mainRoleId,
        mainNickname,
      ),
      false,
      '价格为 2 铜返回 false',
    );
    assert.equal(
      isDirectedOneCopperListing(
        { id: 106, mode: 'SALE', state: 'OPEN', owner_id: 2001, price: 1, currency: 2, target_id: mainRoleId },
        mainRoleId,
        mainNickname,
      ),
      false,
      '元宝货币（currency: 2）返回 false',
    );
    assert.equal(
      isDirectedOneCopperListing(
        {
          id: 107,
          mode: 'SALE',
          state: 'OPEN',
          owner_id: 2001,
          price: 1,
          currency: 1,
          target_id: 9999,
          target_nickname: mainNickname,
        },
        mainRoleId,
        mainNickname,
      ),
      false,
      'target_id 指向其他角色时即使 target_nickname 与大号同名也应以有效 target_id 为准返回 false',
    );
  });
});
