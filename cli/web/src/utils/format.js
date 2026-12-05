/**
 * 游戏数值、货币、门派与时间格式化工具，以及剪贴板复制工具。
 * 货币换算与游戏本体保持一致：1 金 = 100 银 = 10000 铜。
 */
import { SECT_NAMES } from '../constants/matrix.js';

/**
 * 根据门派编号获取中文门派名。
 * @param {number|string|null|undefined} sectId 门派编号
 * @returns {string} 门派名称，未知时返回“无门派”
 */
export function formatSectName(sectId) {
  const id = Number(sectId);
  return SECT_NAMES[id] || '无门派';
}

/**
 * 将元宝数量格式化为精确中文千分位整数字符串。
 * @param {number|null|undefined} value 元宝余额
 * @returns {string} 千分位整数文本（如 "12,345"）
 */
export function formatExactYuanbao(value) {
  const n = Number(value);
  const safe = Number.isFinite(n) ? Math.trunc(n) : 0;
  return safe.toLocaleString('zh-CN');
}

/**
 * 将大数值格式化为中文紧凑读数（万 / 亿），与 TLPolicy.statsNumber 保持一致。
 * @param {number|null|undefined} value 数值
 * @returns {string} 格式化后的字符串
 */
export function formatCompactNumber(value) {
  const n = Number(value) || 0;
  const a = Math.abs(n);
  if (a >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}亿`;
  if (a >= 10_000) return `${(n / 10_000).toFixed(a >= 1_000_000 ? 1 : 2)}万`;
  return Math.round(n).toLocaleString('zh-CN');
}

/**
 * 将铜币精确格式化为“X金 Y银 Z铜”，与 TLPolicy.coins 保持一致。
 * @param {number|null|undefined} copper 铜币数值
 * @returns {string} 货币文本
 */
export function formatCoins(copper) {
  const raw = Number(copper);
  if (!Number.isFinite(raw)) return '0铜';
  const n = Number(raw.toFixed(2));
  const a = Math.abs(n);
  const whole = Math.floor(a);
  const digits = String(whole);
  const gold = Number(digits.slice(0, -4));
  const silver = Number(digits.slice(-4, -2));
  const remCopper = Number(((whole % 100) + a - whole).toFixed(2));
  const parts = [
    [gold, '金'],
    [silver, '银'],
    [remCopper, '铜'],
  ]
    .filter(([part]) => part)
    .map(([part, unit]) => `${part}${unit}`);
  return parts.length ? `${n < 0 ? '-' : ''}${parts.join(' ')}` : '0铜';
}

/**
 * 将统计类每小时金币格式化为紧凑金银读数，与 TLPolicy.statsCoins 保持一致。
 * @param {number|null|undefined} copper 铜币数值
 * @returns {string} 紧凑货币文本
 */
export function formatStatsCoins(copper) {
  const n = Number(copper) || 0;
  const a = Math.abs(n);
  if (a >= 100_000_000) return `${(n / 100_000_000).toFixed(2)}万金`;
  if (a >= 10_000) return `${(n / 10_000).toFixed(a >= 1_000_000 ? 1 : 2)}金`;
  return formatCoins(Math.round(n));
}

/**
 * 格式化碎片每小时产量（低于 100 保留 1 位小数）。
 * @param {number|null|undefined} value 每小时碎片数
 * @returns {string} 格式化文本
 */
export function formatFragmentRate(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0.0';
  return n < 100 ? n.toFixed(1) : formatCompactNumber(n);
}

/**
 * 将毫秒时长格式化为易读的中文耗时或倒计时（如 12分08秒 / 1时05分）。
 * @param {number} ms 毫秒数
 * @returns {string} 格式化时长
 */
export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (v) => String(v).padStart(2, '0');
  if (hours > 0) return `${hours}时${pad(minutes)}分${pad(seconds)}秒`;
  if (minutes > 0) return `${minutes}分${pad(seconds)}秒`;
  return `${seconds}秒`;
}

/**
 * 提取区服 URL 的简短主机标识用于展示。
 * @param {string} url 区服完整地址
 * @returns {string} 主机与端口标识
 */
export function formatServerHost(url) {
  if (!url) return '未配置区服';
  try {
    const parsed = new URL(url);
    return parsed.host;
  } catch {
    return String(url);
  }
}

/**
 * 复制文本到系统剪贴板（优先 Clipboard API，降级兼容非 HTTPS 环境）。
 * @param {string} text 要复制的文本
 * @returns {Promise<boolean>} 是否复制成功
 */
export async function copyToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级使用 textarea 复制
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
