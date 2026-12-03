/**
 * Tagged JSON 编解码工具（与后端 cli/src/serializer.mjs 保持 100% 协议一致）
 * 无损传输 bridge.state() 中的 Map 与 Set 实例。
 */

/**
 * 将包含 Map 与 Set 的数据编码为 Tagged JSON 字符串。
 * @param {*} value 待序列化的任意值
 * @returns {string} Tagged JSON 字符串
 */
export function stringifyTagged(value) {
  return JSON.stringify(value, function replacer(_key, val) {
    if (val instanceof Map) {
      return { __tlType: 'Map', entries: Array.from(val.entries()) };
    }
    if (val instanceof Set) {
      return { __tlType: 'Set', values: Array.from(val.values()) };
    }
    return val;
  });
}

/**
 * 将 Tagged JSON 字符串无损反序列化，还原其中的 Map 与 Set 对象。
 * @param {string} text Tagged JSON 文本
 * @returns {*} 还原后的对象
 */
export function parseTagged(text) {
  return JSON.parse(text, function reviver(_key, val) {
    if (val && typeof val === 'object') {
      if (val.__tlType === 'Map' && Array.isArray(val.entries)) {
        return new Map(val.entries);
      }
      if (val.__tlType === 'Set' && Array.isArray(val.values)) {
        return new Set(val.values);
      }
    }
    return val;
  });
}
