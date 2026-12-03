/**
 * 主账号 OAuth game_session JSON 解析与提交字段裁剪工具。
 */

/**
 * 解析粘贴的 game_session JSON 文本（兼容外层带引号的二次序列化字符串）。
 * @param {string} rawText 用户粘贴的原始文本
 * @returns {{ ok: boolean, empty?: boolean, username: string, sessionToken: string, error: string }}
 */
export function parseGameSessionJson(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { ok: false, empty: true, username: '', sessionToken: '', error: '' };
  }

  try {
    let parsed = JSON.parse(text);
    if (typeof parsed === 'string') {
      parsed = JSON.parse(parsed);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, username: '', sessionToken: '', error: '内容不是有效的 JSON 对象' };
    }
    const username = typeof parsed.username === 'string' ? parsed.username.trim() : '';
    const sessionToken = typeof parsed.sessionToken === 'string' ? parsed.sessionToken.trim() : '';
    if (!username && !sessionToken) {
      return {
        ok: false,
        username: '',
        sessionToken: '',
        error: '未检测到 username 或 sessionToken 字段',
      };
    }
    return { ok: true, username, sessionToken, error: '' };
  } catch {
    return {
      ok: false,
      username: '',
      sessionToken: '',
      error: 'JSON 格式无效，请完整复制 game_session 对象',
    };
  }
}

/**
 * 决定 OAuth 提交负载中是否附带原始 sessionJson：
 * 当 sessionJson 已成功解析回填且 username 与 sessionToken 均非空时返回空字符串 ''，
 * 避免原始文本静默覆盖用户回填后的手动微调；仅在字段尚未齐全时透传原文交由后端兜底处理。
 * @param {{ authType: string, sessionJson: string, parsedOk: boolean, username: string, sessionToken: string }} params 提交上下文
 * @returns {string} 应提交的 sessionJson 值
 */
export function resolveSessionJsonForSubmit({
  authType,
  sessionJson,
  parsedOk,
  username,
  sessionToken,
}) {
  if (authType !== 'session') return '';
  const trimmedJson = String(sessionJson || '').trim();
  if (!trimmedJson) return '';
  const hasBothFields = Boolean(String(username || '').trim() && String(sessionToken || '').trim());
  if (parsedOk && hasBothFields) {
    return '';
  }
  return trimmedJson;
}
