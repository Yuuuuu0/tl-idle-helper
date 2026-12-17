/**
 * 多账号矩阵后端 REST API 客户端（100% 对齐 Contract v1 / v2）。
 */
import { parseTagged } from '../utils/serializer.js';

/**
 * 执行 REST HTTP 请求并统一解包 Tagged JSON 与中文错误信息。
 * @param {string} url 请求路径
 * @param {RequestInit} [options] fetch 配置项
 * @returns {Promise<any>} 响应体对象
 */
async function request(url, options = {}) {
  const headers = {
    ...(options.body != null ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };

  const response = await fetch(url, {
    ...options,
    headers,
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = parseTagged(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!response.ok) {
    const message = data?.error || `请求失败（HTTP ${response.status}）`;
    const err = new Error(message);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

/**
 * 获取全部账号摘要列表。
 * @returns {Promise<{ accounts: Array<object> }>}
 */
export function fetchAccounts() {
  return request('/api/accounts');
}

/**
 * 新增游戏账号实例。
 * @param {object} payload 新增账号参数
 * @returns {Promise<{ account: object }>}
 */
export function createAccount(payload) {
  return request('/api/accounts', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 更新账号配置或登录凭证（密码 / SessionToken / sessionJson）。
 * @param {string} id 账号实例 ID
 * @param {object} payload 局部更新字段
 * @returns {Promise<{ account: object }>}
 */
export function updateAccount(id, payload) {
  return request(`/api/accounts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

/**
 * 删除账号实例。
 * @param {string} id 账号实例 ID
 * @param {{ keepData?: boolean }} [options] 是否保留历史持久化数据
 * @returns {Promise<{ ok: boolean }>}
 */
export function deleteAccount(id, options = {}) {
  const qs = options.keepData ? '?keepData=true' : '';
  return request(`/api/accounts/${encodeURIComponent(id)}${qs}`, {
    method: 'DELETE',
  });
}

/**
 * 向指定账号下发连接、让位、托管或清理动作。
 * @param {string} id 账号实例 ID
 * @param {string} action 动作名（connect/disconnect/yield/resume/startAutopilot/pauseAutopilot 等）
 * @param {object} [payload] 动作附加参数
 * @returns {Promise<{ ok: boolean, account: object }>}
 */
export function sendAccountAction(id, action, payload = {}) {
  return request(`/api/accounts/${encodeURIComponent(id)}/action`, {
    method: 'POST',
    body: JSON.stringify({ action, payload }),
  });
}

/**
 * 保存单个账号的 TLPanel 策略配置。
 * @param {string} id 账号实例 ID
 * @param {object} config 完整 prefs 对象
 * @param {boolean} [preserveData=false] 是否保留历史统计数据
 * @returns {Promise<{ ok: boolean, prefs: object }>}
 */
export function saveAccountConfig(id, config, preserveData = false) {
  return request(`/api/accounts/${encodeURIComponent(id)}/config`, {
    method: 'POST',
    body: JSON.stringify({ config, preserveData }),
  });
}

/**
 * 将源账号的整份策略或指定模块配置批量克隆至多个目标账号。
 * @param {{ sourceAccountId: string, targetAccountIds: string[], sections: string[] }} payload 克隆请求参数
 * @returns {Promise<{ ok: boolean, updatedIds: string[] }>}
 */
export function cloneAccountConfig(payload) {
  return request('/api/accounts/clone-config', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 导出单个账号的全量配置、精简配置或日志文本。
 * @param {string} id 账号实例 ID
 * @param {'full'|'config'|'logs'} kind 导出类型
 * @returns {Promise<{ data?: any, text?: string }>}
 */
export function exportAccountData(id, kind) {
  return request(`/api/accounts/${encodeURIComponent(id)}/export?kind=${encodeURIComponent(kind)}`);
}

/**
 * 导入配置与全量数据至单个账号。
 * @param {string} id 账号实例 ID
 * @param {{ config?: object, data?: object, logs?: Array<object>, preserveData?: boolean }} payload 导入数据
 * @returns {Promise<{ ok: boolean }>}
 */
export function importAccountData(id, payload) {
  return request(`/api/accounts/${encodeURIComponent(id)}/import`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 对全矩阵或指定账号集合执行批量动作（startAutopilot/pauseAutopilot/connect/resume/yield/disconnect）。
 * @param {{ action: string, accountIds?: string[], staggerMs?: number, payload?: object }} payload 批量动作参数
 * @returns {Promise<{ ok: boolean, action: string, affectedIds: string[], skippedIds: string[], accounts: Array<object> }>}
 */
export function batchAccountAction(payload) {
  return request('/api/accounts/batch-action', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 导出全矩阵编队与各账号策略备份包。
 * @param {boolean} [includeCredentials=false] 是否包含密码与 SessionToken
 * @returns {Promise<{ data: object }>}
 */
export function exportMatrixBundle(includeCredentials = false) {
  const qs = includeCredentials ? '?includeCredentials=1' : '';
  return request(`/api/matrix/export${qs}`);
}

/**
 * 导入全矩阵备份包（合并更新现有账号或新建缺失账号）。
 * @param {object} bundle tl-cli-matrix 格式备份对象
 * @param {'merge'|'create_only'} [mode='merge'] 导入模式
 * @returns {Promise<{ ok: boolean, createdCount: number, updatedCount: number, skippedCount: number, skippedWithoutCredentials: string[], accounts: Array<object> }>}
 */
export function importMatrixBundle(bundle, mode = 'merge') {
  return request('/api/matrix/import', {
    method: 'POST',
    body: JSON.stringify({ bundle, mode }),
  });
}

/**
 * 查询本地挂机脚本 tl-autopilot.user.js 的当前版本、文件状态、Releases 链接与历史备份信息。
 * @returns {Promise<object>} 脚本状态摘要
 */
export function fetchScriptStatus() {
  return request('/api/script/status');
}

/**
 * 在线检查上游仓库的挂机脚本最新版本、内容差异与 GitHub Releases 结构化变更说明（不修改本地文件）。
 * @param {{ sourceUrl?: string, auto?: boolean }} [payload] 可选自定义上游链接与开页自动检测标记
 * @returns {Promise<object>} 检查结果（含本地/远程版本、对比结论、releases 与 status）
 */
export function checkScriptUpdate(payload = {}) {
  const body = {};
  if (typeof payload?.sourceUrl === 'string' && payload.sourceUrl.trim()) {
    body.sourceUrl = payload.sourceUrl.trim();
  }
  if (typeof payload?.auto === 'boolean') {
    body.auto = payload.auto;
  }
  return request('/api/script/check', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * 下载并校验上游挂机脚本，自动备份旧版并无感热重载全部运行中的账号。
 * @param {{ sourceUrl?: string, force?: boolean }} [payload] 更新选项
 * @returns {Promise<object>} 更新与热重载结果
 */
export function applyScriptUpdate(payload = {}) {
  return request('/api/script/update', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 将本地挂机脚本回滚至最近一次更新前保存的备份版本并热重载。
 * @returns {Promise<object>} 回滚结果
 */
export function rollbackScriptUpdate() {
  return request('/api/script/rollback', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/**
 * 启动指定账号的弹窗接管会话（自动停战让位、挂起自动托管并签发短期接管票据与游戏地址）。
 * @param {string} id 账号实例 ID
 * @returns {Promise<{ ok: boolean, playUrl: string, ticket: string, account: object, seq?: number }>}
 */
export function startAccountTakeover(id) {
  return request(`/api/accounts/${encodeURIComponent(id)}/takeover`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/**
 * 通知后端接管游戏窗口已关闭，立即回收代理连接并恢复无头挂机托管（幂等）。
 * @param {string} id 账号实例 ID
 * @param {string} [reason='window_closed'] 结束接管原因
 * @returns {Promise<{ ok: boolean, account: object, seq?: number }>}
 */
export function closeAccountTakeover(id, reason = 'window_closed') {
  return request(`/api/accounts/${encodeURIComponent(id)}/takeover/close`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

/**
 * 执行小号元宝或金币一键归集给大号（大号自动备齐首乌丹并逐一定向挂单，小号购买领回后大号统一收款）。
 * 元宝模式（默认，1% 税）载荷：{ mainAccountId, altAccountIds, reserveYuanbao }；
 * 金币模式（5% 税，单位铜币）载荷：{ mainAccountId, altAccountIds, currency: 'gold', reserveCopper }。
 * @param {{
 *   mainAccountId: string,
 *   altAccountIds?: string[],
 *   currency?: 'yuanbao'|'gold',
 *   reserveYuanbao?: number,
 *   reserveCopper?: number
 * }} payload 归集参数
 * @returns {Promise<{
 *   ok: boolean,
 *   currency?: 'yuanbao'|'gold',
 *   mainAccountId: string,
 *   totalGross: number,
 *   totalFee: number,
 *   totalNet: number,
 *   claimedYuanbao?: number,
 *   claimedCopper?: number,
 *   autoSupply?: { withdrawnFromWarehouse?: number, boughtFromShop?: number },
 *   results: Array<{
 *     accountId: string,
 *     label?: string,
 *     roleName?: string,
 *     status: 'ok'|'skipped'|'failed',
 *     grossYuanbao?: number,
 *     feeYuanbao?: number,
 *     netYuanbao?: number,
 *     grossCopper?: number,
 *     feeCopper?: number,
 *     netCopper?: number,
 *     reason?: string
 *   }>,
 *   accounts?: Array<object>,
 *   seq?: number
 * }>}
 */
export function transferMatrixYuanbao(payload) {
  return request('/api/accounts/transfer-yuanbao', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 获取同区服来源账号背包未绑定物品归集预览与目标接收账号容量信息。
 * @param {string|null|undefined} [mainAccountId] 可选目标接收账号 ID
 * @returns {Promise<object>} 物品归集预览对象
 */
export function fetchTransferItemsPreview(mainAccountId) {
  const id = typeof mainAccountId === 'string' ? mainAccountId.trim() : '';
  const url = id
    ? `/api/accounts/transfer-items/preview?mainAccountId=${encodeURIComponent(id)}`
    : '/api/accounts/transfer-items/preview';
  return request(url);
}

/**
 * 执行小号背包未绑定物品一键归集给目标账号（1 铜币九州商会定向交易）。
 * @param {{
 *   mainAccountId: string,
 *   items: Array<{
 *     accountId: string,
 *     kind: string,
 *     id: string,
 *     itemId: number,
 *     count: number,
 *     name: string
 *   }>
 * }} payload 物品归集请求参数
 * @returns {Promise<object>} 归集汇总、逐号逐项执行明细及最新账号列表
 */
export function transferMatrixItems(payload) {
  return request('/api/accounts/transfer-items', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 获取全矩阵共享的游戏物品清单与分类计数。
 * @returns {Promise<{ items: Array<object>, categories: Array<object>, totalCount: number, lastSyncedAt: number|null }>}
 */
export function fetchItemCatalog() {
  return request('/api/item-catalog');
}

/**
 * 主动触发后端从游戏前端静态资源与在线账号拉取同步最新物品清单。
 * @param {{ accountId?: string, serverUrl?: string, skipFrontend?: boolean }} [payload] 同步选项
 * @returns {Promise<{ ok: boolean, summary: object, items: Array<object>, categories: Array<object>, totalCount: number, lastSyncedAt: number|null }>}
 */
export function syncItemCatalog(payload = {}) {
  return request('/api/item-catalog/sync', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 获取指定账号的背包 3 级及以上宝石一键最优合成预览与配置。
 * @param {string} id 账号实例 ID
 * @returns {Promise<object>} 预览对象
 */
export function fetchGemSynthPreview(id) {
  return request(`/api/accounts/${encodeURIComponent(id)}/gem-synth/preview`);
}

/**
 * 保存指定账号的一键宝石合成勾选与补符配置。
 * @param {string} id 账号实例 ID
 * @param {object} config 合成配置
 * @returns {Promise<{ ok: boolean, config: object, preview: object }>}
 */
export function saveGemSynthConfig(id, config) {
  return request(`/api/accounts/${encodeURIComponent(id)}/gem-synth/config`, {
    method: 'PUT',
    body: JSON.stringify(config || {}),
  });
}

/**
 * 触发指定账号执行背包 3 级及以上宝石一键最优合成。
 * @param {string} id 账号实例 ID
 * @param {object} config 本次合成配置（执行前自动持久化）
 * @returns {Promise<object>} 执行结果统计与最新预览
 */
export function executeGemSynth(id, config) {
  return request(`/api/accounts/${encodeURIComponent(id)}/gem-synth/execute`, {
    method: 'POST',
    body: JSON.stringify(config || {}),
  });
}

/**
 * 拉取指定账号的宝石合成累计历史记录与数学期望对比统计。
 * @param {string} id 账号实例 ID
 * @returns {Promise<object>} 历史统计与明细记录
 */
export function fetchGemSynthHistory(id) {
  return request(`/api/accounts/${encodeURIComponent(id)}/gem-synth/history`);
}

/**
 * 清空指定账号的宝石合成累计历史记录。
 * @param {string} id 账号实例 ID
 * @returns {Promise<object>} 清空后的历史统计视图
 */
export function clearGemSynthHistory(id) {
  return request(`/api/accounts/${encodeURIComponent(id)}/gem-synth/history`, {
    method: 'DELETE',
  });
}

/**
 * 获取物品回收模板、可回收物品池与最近执行记录。
 * @returns {Promise<{ templates: Array<object>, pool: Array<object>, history: Array<object>, runningAccountIds: string[] }>}
 */
export function fetchRecycleView() {
  return request('/api/matrix/recycle');
}

/**
 * 新增或更新物品回收模板（无 id 时新建）。
 * @param {object} template 回收模板
 * @returns {Promise<{ template: object, templates: Array<object> }>}
 */
export function saveRecycleTemplate(template) {
  return request('/api/matrix/recycle/templates', {
    method: 'PUT',
    body: JSON.stringify(template || {}),
  });
}

/**
 * 删除物品回收模板。
 * @param {string} id 模板 ID
 * @returns {Promise<{ templates: Array<object> }>}
 */
export function deleteRecycleTemplate(id) {
  return request(`/api/matrix/recycle/templates/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/**
 * 按模板立即执行或预览物品回收。
 * @param {{ templateId: string, accountIds?: string[], dryRun?: boolean }} payload 执行参数
 * @returns {Promise<{ results: Array<object>, view: object }>}
 */
export function runRecycleTemplate(payload) {
  return request('/api/matrix/recycle/run', {
    method: 'POST',
    body: JSON.stringify(payload || {}),
  });
}

/**
 * 清空物品回收执行记录。
 * @returns {Promise<{ ok: boolean }>}
 */
export function clearRecycleHistory() {
  return request('/api/matrix/recycle/history', { method: 'DELETE' });
}
