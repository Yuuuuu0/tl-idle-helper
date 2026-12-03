/**
 * Tagged JSON 序列化工具：支持嵌套 Map 与 Set 的无损编解码，供前后端 WS 与状态传输同构使用。
 */

/**
 * 判断值是否为 Map（兼容跨 node:vm Realm 实例）。
 *
 * @param {unknown} value 待检测值
 * @returns {boolean} 是否为 Map 实例
 */
function isMapValue(value) {
  return value instanceof Map || Object.prototype.toString.call(value) === '[object Map]';
}

/**
 * 判断值是否为 Set（兼容跨 node:vm Realm 实例）。
 *
 * @param {unknown} value 待检测值
 * @returns {boolean} 是否为 Set 实例
 */
function isSetValue(value) {
  return value instanceof Set || Object.prototype.toString.call(value) === '[object Set]';
}

/**
 * JSON.stringify 替换器，将 Map / Set 包装为带 __tlType 标记的对象。
 *
 * @param {string} _key 当前属性名
 * @param {unknown} val 当前属性值
 * @returns {unknown} 转换后的可序列化值
 */
export function taggedReplacer(_key, val) {
  if (isMapValue(val)) {
    return { __tlType: 'Map', entries: Array.from(val.entries()) };
  }
  if (isSetValue(val)) {
    return { __tlType: 'Set', values: Array.from(val.values()) };
  }
  return val;
}

/**
 * JSON.parse 还原器，将带 __tlType 标记的对象还原为原生 Map / Set。
 *
 * @param {string} _key 当前属性名
 * @param {unknown} val 当前解析值
 * @returns {unknown} 还原后的值
 */
export function taggedReviver(_key, val) {
  if (val && typeof val === 'object') {
    if (val.__tlType === 'Map' && Array.isArray(val.entries)) {
      return new Map(val.entries);
    }
    if (val.__tlType === 'Set' && Array.isArray(val.values)) {
      return new Set(val.values);
    }
  }
  return val;
}

/**
 * 将包含任意层级嵌套 Map / Set 的数据序列化为 Tagged JSON 字符串。
 *
 * @param {unknown} value 待序列化数据
 * @returns {string} Tagged JSON 字符串
 */
export function stringifyTagged(value) {
  return JSON.stringify(value, taggedReplacer);
}

/**
 * 将 Tagged JSON 字符串反序列化为包含原生 Map / Set 的数据对象。
 *
 * @param {string} text Tagged JSON 字符串
 * @returns {unknown} 反序列化结果
 */
export function parseTagged(text) {
  return JSON.parse(text, taggedReviver);
}
