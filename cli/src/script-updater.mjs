import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearRuntimeScriptCache,
  DEFAULT_SCRIPT_PATH,
  LEGACY_REPO_SCRIPT_PATH,
  parseScriptMetadata,
  validateUserscriptSource,
} from './runtime-loader.mjs';
import { atomicWriteFileSync } from './storage.mjs';

/** 上游原版挂机脚本 GitHub 仓库源码页地址（用于浏览器查看源码） */
export const UPSTREAM_GITHUB_PAGE_URL =
  'https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

/** 上游原版挂机脚本 GitHub Releases 页面地址 */
export const UPSTREAM_RELEASES_URL =
  'https://github.com/YatsukiRenka/tl-idle-helper/releases';

/** 默认加速更新链接（通过 GitHub 加速代理直连上游仓库） */
export const DEFAULT_UPSTREAM_PAGE_URL =
  'https://v4.gh-proxy.org/https://github.com/YatsukiRenka/tl-idle-helper/blob/main/tl-autopilot.user.js';

/** 默认加速代理源站地址 */
const DEFAULT_PROXY_ORIGIN = 'https://v4.gh-proxy.org';

/** 默认自动检查缓存有效期（5 分钟） */
const DEFAULT_AUTO_CHECK_TTL_MS = 300000;

/** Releases 单次请求超时上限（8 秒） */
const MAX_RELEASES_FETCH_TIMEOUT_MS = 8000;

/** Releases 多渠道回退总时间预算上限（12 秒） */
const MAX_RELEASES_TOTAL_BUDGET_MS = 12000;

/** Releases 响应体最大允许字节数（2 MB） */
const MAX_RELEASES_RESPONSE_BYTES = 2 * 1024 * 1024;

/** 仅保留油猴脚本正式版本号 Tag（如 v2.3.0、1.6.11.2），排除 cli-v* 与预发布后缀 */
const USERSCRIPT_TAG_RE = /^v?\d+(?:\.\d+)+$/i;

/** 常用 HTML/XML 命名实体映射表 */
const HTML_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  rarr: '→',
  larr: '←',
};

/** 默认加速代理对应的 Raw 直链 */
export const DEFAULT_UPSTREAM_PROXY_RAW_URL =
  'https://v4.gh-proxy.org/https://raw.githubusercontent.com/YatsukiRenka/tl-idle-helper/main/tl-autopilot.user.js';

/** 上游原版挂机脚本 GitHub Raw 直链地址（三级兜底） */
export const DEFAULT_UPSTREAM_RAW_URL =
  'https://raw.githubusercontent.com/YatsukiRenka/tl-idle-helper/main/tl-autopilot.user.js';

/** jsDelivr CDN 备用镜像地址（二级兜底） */
export const FALLBACK_CDN_URL =
  'https://cdn.jsdelivr.net/gh/YatsukiRenka/tl-idle-helper@main/tl-autopilot.user.js';

/**
 * 创建带 HTTP 状态码的业务错误对象。
 *
 * @param {number} statusCode HTTP 状态码
 * @param {string} message 中文错误提示
 * @returns {Error} 附带 statusCode 的错误对象
 */
function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * 计算文本内容的 SHA-256 十六进制摘要。
 *
 * @param {string} text 输入文本
 * @returns {string} 64 位小写 hex 哈希
 */
function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

/**
 * 将 github.com 的 `/blob/` 或 `/raw/` 路径转换为 `raw.githubusercontent.com` 直链。
 *
 * @param {string} urlStr 原始 GitHub URL
 * @returns {string} 转换后的 URL（非 GitHub 网页路径原样返回）
 */
function convertGitHubBlobToRaw(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return urlStr;
  }
  if (parsed.hostname !== 'github.com') return parsed.toString();
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/([^/]+)\/(.+)$/);
  if (!match) return parsed.toString();
  const [, owner, repo, ref, filePath] = match;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`;
}

/**
 * 规范化用户提供的上游脚本地址：
 * 1. 自动将直接的或带代理前缀的 GitHub `/blob/<ref>/<path>` 链接转换为 `raw.githubusercontent.com` 直链；
 * 2. 若命中默认上游脚本，自动构建 `gh-proxy 加速 → jsDelivr 镜像 → GitHub Raw` 多级回退链。
 *
 * @param {string} [rawUrl] 用户输入的上游地址（留空使用默认加速地址）
 * @returns {{ displayUrl: string, primaryUrl: string, candidateUrls: Array<string> }} 规范化后的拉取方案
 */
export function normalizeUpstreamUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  const inputUrl = trimmed || DEFAULT_UPSTREAM_PAGE_URL;
  let parsed;
  try {
    parsed = new URL(inputUrl);
  } catch {
    throw createHttpError(400, '上游脚本地址格式无效，请填写有效的 http 或 https 链接');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createHttpError(400, '上游脚本地址仅支持 http 或 https 协议');
  }

  let primaryUrl = parsed.toString();
  if (parsed.hostname === 'github.com') {
    primaryUrl = convertGitHubBlobToRaw(primaryUrl);
  } else {
    // 兼容形如 https://v4.gh-proxy.org/https://github.com/<owner>/<repo>/blob/<ref>/<path> 的代理前缀链接
    const proxyEmbeddedMatch = parsed.pathname.match(/^\/(https?:\/\/.+)$/);
    if (proxyEmbeddedMatch) {
      const convertedTarget = convertGitHubBlobToRaw(proxyEmbeddedMatch[1]);
      primaryUrl = `${parsed.origin}/${convertedTarget}`;
    }
  }

  let candidateUrls = [primaryUrl];
  if (primaryUrl === DEFAULT_UPSTREAM_PROXY_RAW_URL) {
    candidateUrls = [DEFAULT_UPSTREAM_PROXY_RAW_URL, FALLBACK_CDN_URL, DEFAULT_UPSTREAM_RAW_URL];
  } else if (primaryUrl === DEFAULT_UPSTREAM_RAW_URL) {
    candidateUrls = [DEFAULT_UPSTREAM_RAW_URL, DEFAULT_UPSTREAM_PROXY_RAW_URL, FALLBACK_CDN_URL];
  }

  return {
    displayUrl: inputUrl,
    primaryUrl,
    candidateUrls,
  };
}

/**
 * 按点分数字段比较两个油猴脚本版本号（如 `1.6.11.2` 与 `1.6.12`）。
 *
 * @param {string} versionA 版本号 A
 * @param {string} versionB 版本号 B
 * @returns {number} A > B 返回 1，相等返回 0，A < B 返回 -1
 */
export function compareVersions(versionA, versionB) {
  const partsA = String(versionA || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((seg) => Number.parseInt(seg, 10) || 0);
  const partsB = String(versionB || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((seg) => Number.parseInt(seg, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const a = partsA[i] ?? 0;
    const b = partsB[i] ?? 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

/**
 * 判断传入的源地址是否为空或等价默认上游地址。
 *
 * @param {string} [rawUrl] 用户输入的上游地址
 * @returns {boolean} 是否命中默认源
 */
function isDefaultSourceUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  return !trimmed || trimmed === DEFAULT_UPSTREAM_PAGE_URL;
}

/**
 * 从脚本源地址解析 GitHub 仓库信息与可选加速代理源站；非 GitHub 地址返回 null。
 *
 * @param {string} [rawUrl] 上游脚本地址（留空取默认源）
 * @returns {{ owner: string, repo: string, proxyOrigin: string | null } | null} 仓库解析结果
 */
export function parseGitHubRepoInfo(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  const inputUrl = trimmed || DEFAULT_UPSTREAM_PAGE_URL;
  let parsed;
  try {
    parsed = new URL(inputUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  let proxyOrigin = null;
  let target = parsed;
  const proxyEmbeddedMatch = parsed.pathname.match(/^\/(https?:\/\/.+)$/);
  if (proxyEmbeddedMatch) {
    try {
      target = new URL(proxyEmbeddedMatch[1]);
      proxyOrigin = parsed.origin;
    } catch {
      return null;
    }
  }

  const host = target.hostname.toLowerCase();
  let owner = '';
  let repo = '';
  if (host === 'github.com' || host === 'www.github.com') {
    const match = target.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/|$)/);
    if (!match) return null;
    owner = match[1];
    repo = match[2].replace(/\.git$/i, '');
  } else if (host === 'raw.githubusercontent.com') {
    const match = target.pathname.match(/^\/([^/]+)\/([^/]+)\/.+/);
    if (!match) return null;
    owner = match[1];
    repo = match[2];
  } else if (host === 'cdn.jsdelivr.net') {
    const match = target.pathname.match(/^\/gh\/([^/]+)\/([^/@]+)(?:@[^/]+)?(?:\/|$)/);
    if (!match) return null;
    owner = match[1];
    repo = match[2];
  } else {
    return null;
  }

  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    return null;
  }
  return { owner, repo, proxyOrigin };
}

/**
 * 单遍解码 HTML/XML 实体（支持命名实体与十进制/十六进制字符引用，避免二次解码）。
 *
 * @param {string} text 原始文本
 * @returns {string} 解码后文本
 */
function decodeHtmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const code =
        entity[1] === 'x' || entity[1] === 'X'
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    const lower = entity.toLowerCase();
    return Object.prototype.hasOwnProperty.call(HTML_ENTITY_MAP, lower)
      ? HTML_ENTITY_MAP[lower]
      : match;
  });
}

/**
 * 清理行内 Markdown 链接与冗余空白，保留可读文本。
 *
 * @param {string} text 原始行内 Markdown
 * @returns {string} 简化后的可读文本
 */
function cleanInlineMarkdown(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

/**
 * 从单条列表文案中提取是否带有 `【重要】` 标记，并返回去除前缀后的纯文本。
 *
 * @param {string} rawText 原始条目文本
 * @returns {{ text: string, important: boolean }} 标准化条目结果
 */
function parseImportantItemText(rawText) {
  let text = cleanInlineMarkdown(rawText);
  let important = false;
  text = text.replace(/^\*\*【重要】\s*([^*]*?)\*\*/, '【重要】$1');
  const importantMatch = text.match(/^(?:\*\*)?【重要】(?:\*\*)?\s*/);
  if (importantMatch) {
    important = true;
    text = text.slice(importantMatch[0].length).trim();
  }
  return { text, important };
}

/**
 * 校验并净化 Release 页面外链地址，仅放行 http/https 协议并兼容 GitHub 相对路径，阻断 javascript: 等伪协议。
 *
 * @param {string} rawUrl 原始外链
 * @param {string} fallbackUrl 安全兜底链接
 * @returns {string} 安全的 http/https 链接
 */
function sanitizeReleaseHtmlUrl(rawUrl, fallbackUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return fallbackUrl;
  try {
    const parsed = trimmed.startsWith('/')
      ? new URL(trimmed, 'https://github.com')
      : new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // 非法 URL 走安全兜底链接
  }
  return fallbackUrl;
}

/**
 * 将 Release Notes Markdown 解析为按小节与条目分组的结构化数据。
 *
 * @param {string} body Release Notes Markdown 正文
 * @returns {{ sections: Array<{ title: string, items: Array<{ text: string, important: boolean, children: Array<string> }> }>, important: boolean }} 结构化变更说明
 */
export function parseReleaseNotes(body) {
  const lines = String(body || '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  const fallbackParagraphs = [];
  let currentSection = null;
  let lastItem = null;
  let inCodeFence = false;

  const ensureSection = (title = '更新说明') => {
    if (!currentSection) {
      currentSection = { title, items: [] };
      sections.push(currentSection);
    }
    return currentSection;
  };

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (/^```/.test(trimmedLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmedLine) continue;

    // 识别 ## / ### 小节标题
    const headingMatch = trimmedLine.match(/^#{2,3}\s+(.+)$/);
    if (headingMatch) {
      const title = cleanInlineMarkdown(headingMatch[1].replace(/\s+#+$/, '').trim()) || '更新说明';
      currentSection = { title, items: [] };
      sections.push(currentSection);
      lastItem = null;
      continue;
    }

    // 将行首制表符折算为 2 个空格以兼容不同缩进风格，同时支持无序与有序列表
    const expandedLine = rawLine.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length));
    const listMatch = expandedLine.match(/^( *)(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (listMatch) {
      const indent = listMatch[1].length;
      const rawContent = listMatch[2].trim();
      if (indent >= 2 && lastItem) {
        const childText = cleanInlineMarkdown(rawContent);
        if (childText) {
          lastItem.children.push(childText);
        }
        continue;
      }
      const { text, important } = parseImportantItemText(rawContent);
      if (text) {
        const item = { text, important, children: [] };
        ensureSection('更新说明').items.push(item);
        lastItem = item;
      }
      continue;
    }

    // 忽略水平分隔线与 GitHub 自动附加的 Full Changelog 对比链接
    if (/^(?:[-*_]){3,}$/.test(trimmedLine)) continue;
    if (/^(?:\*\*)?Full Changelog(?:\*\*)?\s*:/i.test(trimmedLine)) continue;
    if (/^#\s+/.test(trimmedLine)) continue;

    fallbackParagraphs.push({
      sectionTitle: currentSection?.title || '更新说明',
      text: trimmedLine,
    });
  }

  const nonEmptySections = sections.filter((sec) => sec.items.length > 0);
  if (fallbackParagraphs.length > 0) {
    const includeAllParagraphs = nonEmptySections.length === 0;
    const byTitle = new Map(nonEmptySections.map((sec) => [sec.title, sec]));
    for (const para of fallbackParagraphs) {
      const { text, important } = parseImportantItemText(para.text);
      if (!text || (!includeAllParagraphs && !important)) continue;
      let sec = byTitle.get(para.sectionTitle);
      if (!sec) {
        sec = { title: para.sectionTitle, items: [] };
        byTitle.set(para.sectionTitle, sec);
        nonEmptySections.unshift(sec);
      }
      if (includeAllParagraphs) {
        sec.items.push({ text, important, children: [] });
      } else {
        sec.items.unshift({ text, important, children: [] });
      }
    }
  }

  const important = nonEmptySections.some((sec) => sec.items.some((item) => item.important));
  return {
    sections: nonEmptySections,
    important,
  };
}

/**
 * 将 GitHub Releases Atom 中的 HTML 正文还原为等价 Markdown，以便复用同一套结构化解析逻辑。
 *
 * @param {string} html 已解开 XML 转义的 HTML 内容
 * @returns {string} 还原后的 Markdown 文本
 */
function htmlToMarkdown(html) {
  const cleaned = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/\r\n?/g, '\n');

  const tokens = cleaned.split(/(<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^<>]*?)?\/?>)/g);
  let out = '';
  let listDepth = 0;
  let inPre = false;
  let justOpenedListItem = false;
  let activeLink = null;

  const appendRaw = (chunk) => {
    if (!chunk) return;
    if (activeLink) {
      activeLink.parts.push(chunk);
    } else {
      out += chunk;
    }
  };

  const currentTail = () => (activeLink ? activeLink.parts.join('') : out);

  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('<') && token.endsWith('>')) {
      const tagMatch = token.match(/^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)([^>]*)>$/);
      if (!tagMatch) continue;
      const isClosing = tagMatch[1] === '/';
      const tag = tagMatch[2].toLowerCase();
      const attrs = tagMatch[3] || '';

      if (tag === 'ul' || tag === 'ol') {
        if (!isClosing) {
          listDepth += 1;
          justOpenedListItem = false;
          appendRaw('\n');
        } else {
          listDepth = Math.max(0, listDepth - 1);
          justOpenedListItem = false;
          appendRaw('\n');
        }
        continue;
      }

      if (tag === 'li') {
        if (!isClosing) {
          const indent = '  '.repeat(Math.max(0, listDepth - 1));
          appendRaw(`\n${indent}- `);
          justOpenedListItem = true;
        } else {
          justOpenedListItem = false;
          appendRaw('\n');
        }
        continue;
      }

      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
        if (!isClosing) {
          const hashes = tag === 'h1' ? '#' : tag === 'h2' ? '##' : '###';
          justOpenedListItem = false;
          appendRaw(`\n\n${hashes} `);
        } else {
          appendRaw('\n');
        }
        continue;
      }

      if (tag === 'p' || tag === 'div') {
        if (!isClosing) {
          if (!justOpenedListItem) {
            appendRaw('\n');
          }
        } else {
          justOpenedListItem = false;
          appendRaw('\n');
        }
        continue;
      }

      if (tag === 'br') {
        justOpenedListItem = false;
        appendRaw('\n');
        continue;
      }

      if (tag === 'pre') {
        if (!isClosing) {
          inPre = true;
          justOpenedListItem = false;
          appendRaw('\n```\n');
        } else {
          inPre = false;
          appendRaw('\n```\n');
        }
        continue;
      }

      if (tag === 'code') {
        if (!inPre) {
          justOpenedListItem = false;
          appendRaw('`');
        }
        continue;
      }

      if (tag === 'a') {
        if (!isClosing) {
          const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
          const href = decodeHtmlEntities(hrefMatch?.[1] || hrefMatch?.[2] || '').trim();
          activeLink = { href, parts: [] };
        } else if (activeLink) {
          const label = activeLink.parts.join('').trim();
          const href = activeLink.href;
          activeLink = null;
          if (label) {
            justOpenedListItem = false;
            if (/^https?:\/\//i.test(href)) {
              appendRaw(`[${label}](${href})`);
            } else {
              appendRaw(label);
            }
          }
        }
        continue;
      }

      continue;
    }

    // 处理普通文本节点
    const decoded = decodeHtmlEntities(token);
    if (inPre) {
      appendRaw(decoded);
      continue;
    }
    let normalized = decoded.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ');
    const tail = currentTail();
    if (!tail || /(?:^|\n)(?: *-\s*|#{2,3}\s*)$/.test(tail) || tail.endsWith('\n')) {
      normalized = normalized.replace(/^ +/, '');
    }
    if (!normalized) continue;
    justOpenedListItem = false;
    appendRaw(normalized);
  }

  if (activeLink) {
    const label = activeLink.parts.join('').trim();
    if (label) out += label;
  }

  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 提取 XML 元素正文，自动兼容 CDATA 包裹与实体转义内容。
 *
 * @param {string} xmlFragment XML 片段
 * @param {string} tagName 标签名
 * @returns {{ raw: string, isCdata: boolean } | null} 提取结果
 */
function extractXmlTagContent(xmlFragment, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = re.exec(xmlFragment);
  if (!match) return null;
  const inner = match[1];
  const cdataMatch = inner.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cdataMatch) {
    return { raw: cdataMatch[1], isCdata: true };
  }
  return { raw: inner, isCdata: false };
}

/**
 * 解析 GitHub `releases.atom` XML 订阅源为统一的原始 Release 列表。
 *
 * @param {string} xmlText Atom XML 文本
 * @param {{ owner: string, repo: string }} repoInfo 仓库信息
 * @returns {Array<{ tagName: string, name: string, publishedAt: string | null, htmlUrl: string, body: string, draft: boolean, prerelease: boolean }>}
 */
function parseReleasesAtomXml(xmlText, repoInfo) {
  const xml = String(xmlText || '');
  if (!/<feed\b/i.test(xml) || !/<\/feed>/i.test(xml)) {
    throw new Error('上游返回的不是有效的 Atom XML 订阅源');
  }

  const results = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match;
  while ((match = entryRe.exec(xml)) !== null) {
    const entryXml = match[1];

    // 提取 <link href="...">，优先 rel="alternate"
    let htmlUrl = '';
    const linkRe = /<link\b([^>]*?)\/?>/gi;
    let linkMatch;
    while ((linkMatch = linkRe.exec(entryXml)) !== null) {
      const attrs = linkMatch[1];
      const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const href = decodeHtmlEntities(hrefMatch?.[1] || hrefMatch?.[2] || '').trim();
      if (!href) continue;
      if (!htmlUrl || /\brel\s*=\s*(?:"alternate"|'alternate')/i.test(attrs)) {
        htmlUrl = href;
        if (/\brel\s*=\s*(?:"alternate"|'alternate')/i.test(attrs)) break;
      }
    }

    const idNode = extractXmlTagContent(entryXml, 'id');
    const idText = idNode ? (idNode.isCdata ? idNode.raw : decodeHtmlEntities(idNode.raw)).trim() : '';

    let tagName = '';
    const linkTagMatch = htmlUrl.match(/\/releases\/tag\/([^/?#]+)/);
    if (linkTagMatch) {
      try {
        tagName = decodeURIComponent(linkTagMatch[1]);
      } catch {
        tagName = linkTagMatch[1];
      }
    } else if (idText) {
      const seg = idText.split('/').pop() || '';
      try {
        tagName = decodeURIComponent(seg);
      } catch {
        tagName = seg;
      }
    }
    tagName = tagName.trim();
    if (!tagName) continue;

    const titleNode = extractXmlTagContent(entryXml, 'title');
    const name =
      (titleNode ? (titleNode.isCdata ? titleNode.raw : decodeHtmlEntities(titleNode.raw)).trim() : '') ||
      tagName;

    const updatedNode = extractXmlTagContent(entryXml, 'updated') || extractXmlTagContent(entryXml, 'published');
    const publishedAt = updatedNode
      ? (updatedNode.isCdata ? updatedNode.raw : decodeHtmlEntities(updatedNode.raw)).trim() || null
      : null;

    const contentNode = extractXmlTagContent(entryXml, 'content');
    let body = '';
    if (contentNode) {
      const htmlBody = contentNode.isCdata ? contentNode.raw : decodeHtmlEntities(contentNode.raw);
      body = htmlToMarkdown(htmlBody);
    }

    const fallbackHtmlUrl = `https://github.com/${repoInfo.owner}/${repoInfo.repo}/releases/tag/${encodeURIComponent(tagName)}`;
    results.push({
      tagName,
      name,
      publishedAt,
      htmlUrl: sanitizeReleaseHtmlUrl(htmlUrl, fallbackHtmlUrl),
      body,
      draft: false,
      prerelease: false,
    });
  }

  return results;
}

/**
 * 过滤并按版本区间聚合脚本正式 Release 列表，输出接口契约定义的结构化数组。
 *
 * @param {Array<{ tagName: string, name: string, publishedAt: string | null, htmlUrl: string, body: string, draft: boolean, prerelease: boolean }>} rawReleases 原始 Release 列表
 * @param {{ localVersion: string, remoteVersion: string, comparison: number, hasUpdate: boolean }} versionContext 版本比对上下文
 * @returns {Array<object>} 按版本降序排列的聚合 Release 列表
 */
function filterAndFormatReleases(rawReleases, { localVersion, remoteVersion, comparison, hasUpdate }) {
  const seenTags = new Set();
  const validScriptReleases = [];

  for (const rel of rawReleases) {
    if (!rel || rel.draft || rel.prerelease) continue;
    const tagName = String(rel.tagName || '').trim();
    if (!USERSCRIPT_TAG_RE.test(tagName)) continue;
    if (seenTags.has(tagName)) continue;
    seenTags.add(tagName);

    const version = tagName.replace(/^v/i, '');
    validScriptReleases.push({
      tagName,
      version,
      name: String(rel.name || '').trim() || tagName,
      publishedAt: rel.publishedAt || null,
      htmlUrl: String(rel.htmlUrl || '').trim(),
      body: String(rel.body || ''),
    });
  }

  validScriptReleases.sort((a, b) => compareVersions(b.version, a.version));

  let matched = [];
  if (comparison > 0) {
    const hasValidLocalVersion =
      Boolean(localVersion) && localVersion !== '0.0.0' && localVersion !== '未知';
    if (hasValidLocalVersion) {
      matched = validScriptReleases
        .filter(
          (rel) =>
            compareVersions(rel.version, localVersion) > 0 &&
            compareVersions(rel.version, remoteVersion) <= 0,
        )
        .slice(0, 10);
    } else {
      matched = validScriptReleases
        .filter((rel) => compareVersions(rel.version, remoteVersion) <= 0)
        .slice(0, 3);
    }
  } else if (comparison === 0 && hasUpdate) {
    matched = validScriptReleases
      .filter((rel) => compareVersions(rel.version, remoteVersion) === 0)
      .slice(0, 1);
  }

  return matched.map((rel) => {
    const parsedNotes = parseReleaseNotes(rel.body);
    return {
      tagName: rel.tagName,
      version: rel.version,
      name: rel.name,
      publishedAt: rel.publishedAt,
      htmlUrl: rel.htmlUrl,
      important: parsedNotes.important,
      body: rel.body,
      sections: parsedNotes.sections,
    };
  });
}

/**
 * 挂机脚本在线检查更新、安全校验、备份回滚与热重载管理器。
 */
export class ScriptUpdater {
  /**
   * 创建脚本更新管理器实例。
   *
   * @param {object} [options] 配置项
   * @param {string} [options.scriptPath] 本地 tl-autopilot.user.js 文件路径
   * @param {Function} [options.onUpdated] 脚本落盘并清理缓存后的热重载回调
   * @param {Function} [options.fetchImpl] 可注入的 fetch 实现（便于单元测试）
   * @param {number} [options.timeoutMs=15000] 单次上游下载超时毫秒数
   * @param {number} [options.autoCheckTtlMs=300000] 自动检查更新结果缓存有效期（毫秒）
   */
  constructor({
    scriptPath = DEFAULT_SCRIPT_PATH,
    onUpdated = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = 15000,
    autoCheckTtlMs = DEFAULT_AUTO_CHECK_TTL_MS,
  } = {}) {
    this.scriptPath = path.resolve(scriptPath || DEFAULT_SCRIPT_PATH);
    this.backupPath = `${this.scriptPath}.bak`;
    this.onUpdated = typeof onUpdated === 'function' ? onUpdated : null;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.autoCheckTtlMs =
      Number.isFinite(autoCheckTtlMs) && autoCheckTtlMs >= 0
        ? autoCheckTtlMs
        : DEFAULT_AUTO_CHECK_TTL_MS;
    this.busy = false;
    this.lastCheck = null;
    this._lastCheckMeta = null;
    this._autoCheckPromise = null;
    this._mutationEpoch = 0;
  }

  /**
   * 读取本地脚本与备份文件的当前版本、体积、哈希和更新时间状态。
   *
   * @returns {object} 本地脚本状态摘要
   */
  getStatus() {
    const localInfo = this._readFileInfo(this.scriptPath);
    const backupInfo = this._readFileInfo(this.backupPath);
    return {
      scriptPath: this.scriptPath,
      currentVersion: localInfo?.version || '未知',
      name: localInfo?.name || 'tl-autopilot.user.js',
      size: localInfo?.size || 0,
      updatedAt: localInfo?.updatedAt || null,
      sha256: localInfo?.sha256 || '',
      hasBackup: Boolean(backupInfo),
      backupVersion: backupInfo?.version || null,
      backupUpdatedAt: backupInfo?.updatedAt || null,
      defaultSourceUrl: DEFAULT_UPSTREAM_PAGE_URL,
      upstreamRepoUrl: UPSTREAM_GITHUB_PAGE_URL,
      defaultRawUrl: DEFAULT_UPSTREAM_PROXY_RAW_URL,
      releasesUrl: UPSTREAM_RELEASES_URL,
      busy: this.busy,
      lastCheck: this.lastCheck,
    };
  }

  /**
   * 确保运行期本地脚本文件已就绪（供 CLI 启动或全新环境冷启动调用）：
   * 1. 若目标路径已存在合法脚本，直接复用；
   * 2. 若旧版仓库根目录遗留有效脚本，自动平滑迁移拷贝到数据目录；
   * 3. 否则通过默认加速源自动下载并校验写入。
   *
   * @param {{ legacyPath?: string | null, sourceUrl?: string }} [options] 初始化选项
   * @returns {Promise<{ ready: true, action: 'existing' | 'migrated' | 'downloaded', version: string, scriptPath: string, resolvedUrl?: string }>}
   */
  async ensureScriptReady({ legacyPath = LEGACY_REPO_SCRIPT_PATH, sourceUrl } = {}) {
    fs.mkdirSync(path.dirname(this.scriptPath), { recursive: true });

    const existing = this._readFileInfo(this.scriptPath);
    if (existing?.source) {
      try {
        validateUserscriptSource(existing.source, this.scriptPath);
        return {
          ready: true,
          action: 'existing',
          version: existing.version || '未知',
          scriptPath: this.scriptPath,
        };
      } catch {
        // 本地脚本损坏时继续尝试迁移或重新下载
      }
    }

    if (legacyPath) {
      const resolvedLegacy = path.resolve(legacyPath);
      if (resolvedLegacy !== this.scriptPath && fs.existsSync(resolvedLegacy)) {
        const legacyInfo = this._readFileInfo(resolvedLegacy);
        if (legacyInfo?.source) {
          try {
            validateUserscriptSource(legacyInfo.source, resolvedLegacy);
            atomicWriteFileSync(this.scriptPath, legacyInfo.source);
            clearRuntimeScriptCache(this.scriptPath);
            return {
              ready: true,
              action: 'migrated',
              version: legacyInfo.version || '未知',
              scriptPath: this.scriptPath,
            };
          } catch {
            // 历史文件异常则降级为在线下载
          }
        }
      }
    }

    const remote = await this._fetchRemoteSource(sourceUrl);
    atomicWriteFileSync(this.scriptPath, remote.source);
    clearRuntimeScriptCache(this.scriptPath);
    return {
      ready: true,
      action: 'downloaded',
      version: remote.meta.version,
      scriptPath: this.scriptPath,
      resolvedUrl: remote.resolvedUrl,
    };
  }

  /**
   * 读取指定脚本文件的基础信息；不存在时返回 null。
   *
   * @param {string} filePath 文件绝对路径
   * @returns {{ version: string, name: string, size: number, updatedAt: string, sha256: string, source: string } | null}
   */
  _readFileInfo(filePath) {
    if (!fs.existsSync(filePath)) return null;
    try {
      const source = fs.readFileSync(filePath, 'utf8');
      const stat = fs.statSync(filePath);
      const meta = parseScriptMetadata(source);
      return {
        version: meta.version || '',
        name: meta.name || path.basename(filePath),
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
        sha256: sha256Text(source),
        source,
      };
    } catch {
      return null;
    }
  }

  /**
   * 从上游主地址与备用镜像拉取并严格校验挂机脚本源码。
   *
   * @param {string} [sourceUrl] 上游地址
   * @returns {Promise<{ source: string, meta: object, size: number, sha256: string, resolvedUrl: string, displayUrl: string }>}
   */
  async _fetchRemoteSource(sourceUrl) {
    const { displayUrl, candidateUrls } = normalizeUpstreamUrl(sourceUrl);
    const errors = [];

    for (const url of candidateUrls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const res = await this.fetchImpl(url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            Accept: 'text/plain, application/javascript, */*',
            'Cache-Control': 'no-cache',
            'User-Agent': 'tl-idle-helper-cli-updater/1.0',
          },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        }
        const source = await res.text();
        const validated = validateUserscriptSource(source, url);
        return {
          source,
          meta: validated.meta,
          size: validated.size,
          sha256: sha256Text(source),
          resolvedUrl: url,
          displayUrl,
        };
      } catch (err) {
        const msg = err?.name === 'AbortError' ? `请求超时（>${Math.round(this.timeoutMs / 1000)}秒）` : err?.message || '网络请求失败';
        errors.push(`${url} -> ${msg}`);
      } finally {
        clearTimeout(timer);
      }
    }

    throw createHttpError(502, `拉取或校验上游脚本失败：${errors.join('；')}`);
  }

  /**
   * 按 `gh-proxy JSON API → 直连 JSON API → gh-proxy Atom XML → 直连 Atom XML` 回退链拉取并筛选 GitHub Releases。
   * 任意或全部渠道失败均不抛出异常，而是通过 `releasesError` 返回简短中文提示。
   *
   * @param {{ owner: string, repo: string, proxyOrigin: string | null }} repoInfo GitHub 仓库信息
   * @param {{ localVersion: string, remoteVersion: string, comparison: number, hasUpdate: boolean }} versionContext 版本比对上下文
   * @returns {Promise<{ releases: Array<object>, releasesError: string | null }>} Releases 拉取结果
   */
  async _fetchGitHubReleases(repoInfo, versionContext) {
    const { owner, repo, proxyOrigin } = repoInfo;
    const proxyBase = (proxyOrigin || DEFAULT_PROXY_ORIGIN).replace(/\/+$/, '');
    const releaseTimeoutMs = Math.min(this.timeoutMs, MAX_RELEASES_FETCH_TIMEOUT_MS);
    const totalBudgetMs = Math.min(
      Math.max(releaseTimeoutMs, 1000),
      MAX_RELEASES_TOTAL_BUDGET_MS,
    );
    const deadlineMs = Date.now() + totalBudgetMs;
    const candidates = [
      {
        kind: 'json',
        viaProxy: true,
        url: `${proxyBase}/https://api.github.com/repos/${owner}/${repo}/releases?per_page=20`,
      },
      {
        kind: 'json',
        viaProxy: false,
        url: `https://api.github.com/repos/${owner}/${repo}/releases?per_page=20`,
      },
      {
        kind: 'atom',
        viaProxy: true,
        url: `${proxyBase}/https://github.com/${owner}/${repo}/releases.atom`,
      },
      {
        kind: 'atom',
        viaProxy: false,
        url: `https://github.com/${owner}/${repo}/releases.atom`,
      },
    ];

    let proxyUnreachable = false;
    let lastErrorMessage = '网络请求失败';
    for (const candidate of candidates) {
      if (candidate.viaProxy && proxyUnreachable) {
        continue;
      }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 50) {
        lastErrorMessage = `请求超时（>${Math.round(totalBudgetMs / 1000)}秒）`;
        break;
      }
      const attemptTimeoutMs = Math.min(releaseTimeoutMs, remainingMs);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
      timer.unref?.();
      let receivedHttpResponse = false;
      try {
        const res = await this.fetchImpl(candidate.url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            Accept:
              candidate.kind === 'json'
                ? 'application/vnd.github+json'
                : 'application/atom+xml, application/xml, text/xml, */*',
            'Cache-Control': 'no-cache',
            'User-Agent': 'tl-idle-helper-cli-updater/1.0',
          },
        });
        receivedHttpResponse = true;
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        }
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_RELEASES_RESPONSE_BYTES) {
          throw new Error('Releases 响应体积超出安全上限');
        }
        let rawReleases;
        if (candidate.kind === 'json') {
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new Error('返回内容不是有效的 JSON');
          }
          if (!Array.isArray(parsed)) {
            throw new Error(parsed?.message || 'GitHub Releases API 返回格式异常');
          }
          rawReleases = parsed.map((item) => {
            const tagName = String(item?.tag_name || '').trim();
            const fallbackUrl = `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`;
            return {
              tagName,
              name: String(item?.name || '').trim(),
              publishedAt: item?.published_at || item?.created_at || null,
              htmlUrl: sanitizeReleaseHtmlUrl(item?.html_url, fallbackUrl),
              body: String(item?.body || ''),
              draft: Boolean(item?.draft),
              prerelease: Boolean(item?.prerelease),
            };
          });
        } else {
          rawReleases = parseReleasesAtomXml(text, repoInfo);
        }

        return {
          releases: filterAndFormatReleases(rawReleases, versionContext),
          releasesError: null,
        };
      } catch (err) {
        if (candidate.viaProxy && !receivedHttpResponse) {
          proxyUnreachable = true;
        }
        lastErrorMessage =
          err?.name === 'AbortError'
            ? `请求超时（>${Math.round(attemptTimeoutMs / 1000)}秒）`
            : err?.message || '网络请求失败';
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      releases: [],
      releasesError: `拉取更新说明失败（${lastErrorMessage}）`,
    };
  }

  /**
   * 执行一次实时上游版本比对，并在发现 GitHub 仓库存在可用更新时附加拉取结构化 Releases 变更说明。
   *
   * @param {{ sourceUrl?: string, isDefaultSource: boolean }} options 检查参数
   * @returns {Promise<object>} 实时检查结果与最新状态
   */
  async _performCheck({ sourceUrl, isDefaultSource }) {
    const epochAtStart = this._mutationEpoch;
    const remote = await this._fetchRemoteSource(sourceUrl);
    const local = this._readFileInfo(this.scriptPath);
    const localVersion = local?.version || '0.0.0';
    const localSha256 = local?.sha256 || '';
    const comparison = compareVersions(remote.meta.version, localVersion);
    const contentChanged = !local || remote.sha256 !== localSha256;
    const hasUpdate = comparison > 0 || (comparison === 0 && contentChanged);

    const repoInfo = parseGitHubRepoInfo(sourceUrl);
    const releasesUrl = repoInfo
      ? `https://github.com/${repoInfo.owner}/${repoInfo.repo}/releases`
      : UPSTREAM_RELEASES_URL;

    let releases = [];
    let releasesError = null;
    if (hasUpdate && repoInfo) {
      const releaseRes = await this._fetchGitHubReleases(repoInfo, {
        localVersion,
        remoteVersion: remote.meta.version,
        comparison,
        hasUpdate,
      });
      releases = releaseRes.releases;
      releasesError = releaseRes.releasesError;
    }

    const hasImportantUpdate = Boolean(hasUpdate && releases.some((r) => r.important));
    const checkResult = {
      checkedAt: new Date().toISOString(),
      sourceUrl: remote.displayUrl,
      resolvedUrl: remote.resolvedUrl,
      localVersion,
      remoteVersion: remote.meta.version,
      remoteSize: remote.size,
      remoteSha256: remote.sha256,
      comparison,
      contentChanged,
      hasUpdate,
      hasImportantUpdate,
      releasesUrl,
      releases,
      releasesError,
    };

    // 若检查飞行期间发生了 applyUpdate / rollback 落盘变更，不以陈旧快照覆盖最新 lastCheck
    if (this._mutationEpoch === epochAtStart) {
      this.lastCheck = checkResult;
      this._lastCheckMeta = {
        checkedAtMs: Date.now(),
        isDefaultSource,
        localVersion,
        localSha256,
      };
    } else if (this.lastCheck) {
      return {
        ok: true,
        cached: false,
        ...this.lastCheck,
        status: this.getStatus(),
      };
    }

    return {
      ok: true,
      cached: false,
      ...checkResult,
      status: this.getStatus(),
    };
  }

  /**
   * 在线检查上游挂机脚本是否有新版本或内容变更（仅拉取比对，不修改本地文件）。
   * 当 `auto === true` 且使用默认源时，支持有效期缓存命中与并发检查去重。
   *
   * @param {{ sourceUrl?: string, auto?: boolean }} [options] 检查选项
   * @returns {Promise<object>} 检查对比结果与最新状态
   */
  async checkForUpdate({ sourceUrl, auto = false } = {}) {
    const isAuto = Boolean(auto);
    const useDefaultSource = isDefaultSourceUrl(sourceUrl);

    if (isAuto && useDefaultSource) {
      const local = this._readFileInfo(this.scriptPath);
      const currentVersion = local?.version || '0.0.0';
      const currentSha256 = local?.sha256 || '';
      if (
        this.lastCheck &&
        this._lastCheckMeta &&
        this._lastCheckMeta.isDefaultSource &&
        this.autoCheckTtlMs > 0 &&
        Date.now() - this._lastCheckMeta.checkedAtMs < this.autoCheckTtlMs &&
        this._lastCheckMeta.localVersion === currentVersion &&
        this._lastCheckMeta.localSha256 === currentSha256
      ) {
        return {
          ok: true,
          cached: true,
          ...this.lastCheck,
          status: this.getStatus(),
        };
      }

      if (this._autoCheckPromise) {
        return this._autoCheckPromise;
      }

      const pending = this._performCheck({ sourceUrl, isDefaultSource: true }).finally(() => {
        if (this._autoCheckPromise === pending) {
          this._autoCheckPromise = null;
        }
      });
      this._autoCheckPromise = pending;
      return pending;
    }

    return this._performCheck({ sourceUrl, isDefaultSource: useDefaultSource });
  }

  /**
   * 拉取上游脚本、完成安全编译校验、备份旧版、原子写入并无感热重载所有在线账号运行时。
   *
   * @param {{ sourceUrl?: string, force?: boolean }} [options] 更新选项
   * @returns {Promise<object>} 更新与热重载结果
   */
  async applyUpdate({ sourceUrl, force = false } = {}) {
    if (this.busy) {
      throw createHttpError(409, '脚本正在更新或回滚中，请稍候');
    }
    this.busy = true;
    try {
      const remote = await this._fetchRemoteSource(sourceUrl);
      const local = this._readFileInfo(this.scriptPath);
      const previousVersion = local?.version || '0.0.0';
      const comparison = compareVersions(remote.meta.version, previousVersion);
      const contentChanged = !local || remote.sha256 !== local.sha256;
      const repoInfo = parseGitHubRepoInfo(sourceUrl);
      const releasesUrl = repoInfo
        ? `https://github.com/${repoInfo.owner}/${repoInfo.repo}/releases`
        : UPSTREAM_RELEASES_URL;
      const useDefaultSource = isDefaultSourceUrl(sourceUrl);

      const baseCheckRecord = {
        checkedAt: new Date().toISOString(),
        sourceUrl: remote.displayUrl,
        resolvedUrl: remote.resolvedUrl,
        localVersion: previousVersion,
        remoteVersion: remote.meta.version,
        remoteSize: remote.size,
        remoteSha256: remote.sha256,
        comparison,
        contentChanged,
        hasUpdate: comparison > 0 || (comparison === 0 && contentChanged),
        hasImportantUpdate: false,
        releasesUrl,
        releases: [],
        releasesError: null,
      };

      if (!force && !contentChanged) {
        this._mutationEpoch += 1;
        this._autoCheckPromise = null;
        this.lastCheck = baseCheckRecord;
        this._lastCheckMeta = {
          checkedAtMs: Date.now(),
          isDefaultSource: useDefaultSource,
          localVersion: previousVersion,
          localSha256: local?.sha256 || '',
        };
        return {
          ok: true,
          updated: false,
          alreadyLatest: true,
          previousVersion,
          currentVersion: previousVersion,
          resolvedUrl: remote.resolvedUrl,
          reloadedCount: 0,
          resumedCount: 0,
          status: this.getStatus(),
        };
      }

      if (local?.source) {
        atomicWriteFileSync(this.backupPath, local.source);
      }

      atomicWriteFileSync(this.scriptPath, remote.source);
      clearRuntimeScriptCache(this.scriptPath);

      let reloadStats = { total: 0, reloadedCount: 0, resumedCount: 0 };
      if (this.onUpdated) {
        try {
          reloadStats = (await this.onUpdated({
            previousVersion,
            currentVersion: remote.meta.version,
          })) || reloadStats;
        } catch (reloadErr) {
          // 热重载失败时自动回退旧脚本，避免账号全部停摆
          if (local?.source) {
            atomicWriteFileSync(this.scriptPath, local.source);
            clearRuntimeScriptCache(this.scriptPath);
            await this.onUpdated({
              previousVersion: remote.meta.version,
              currentVersion: previousVersion,
            }).catch(() => {});
          }
          throw createHttpError(500, `新版脚本热重载失败，已自动回滚至 v${previousVersion}：${reloadErr.message}`);
        }
      }

      this._mutationEpoch += 1;
      this._autoCheckPromise = null;
      this.lastCheck = {
        ...baseCheckRecord,
        localVersion: remote.meta.version,
        comparison: 0,
        contentChanged: false,
        hasUpdate: false,
        hasImportantUpdate: false,
        releases: [],
        releasesUrl,
        releasesError: null,
      };
      this._lastCheckMeta = {
        checkedAtMs: Date.now(),
        isDefaultSource: useDefaultSource,
        localVersion: remote.meta.version,
        localSha256: remote.sha256,
      };

      return {
        ok: true,
        updated: true,
        alreadyLatest: false,
        previousVersion,
        currentVersion: remote.meta.version,
        resolvedUrl: remote.resolvedUrl,
        reloadedCount: reloadStats.reloadedCount ?? 0,
        resumedCount: reloadStats.resumedCount ?? 0,
        status: this.getStatus(),
      };
    } finally {
      this.busy = false;
    }
  }

  /**
   * 将本地脚本回滚至最近一次更新前自动保存的 `.bak` 备份版本，并无感热重载全部账号。
   *
   * @returns {Promise<object>} 回滚结果与最新状态
   */
  async rollback() {
    if (this.busy) {
      throw createHttpError(409, '脚本正在更新或回滚中，请稍候');
    }
    this.busy = true;
    try {
      const backup = this._readFileInfo(this.backupPath);
      if (!backup) {
        throw createHttpError(400, '尚未找到可回滚的历史备份版本');
      }
      validateUserscriptSource(backup.source, this.backupPath);
      const local = this._readFileInfo(this.scriptPath);
      const previousVersion = local?.version || '未知';

      atomicWriteFileSync(this.scriptPath, backup.source);
      clearRuntimeScriptCache(this.scriptPath);

      const reloadStats = this.onUpdated
        ? (await this.onUpdated({
            previousVersion,
            currentVersion: backup.version,
            rollback: true,
          })) || {}
        : {};

      this._mutationEpoch += 1;
      this._autoCheckPromise = null;
      this.lastCheck = null;
      this._lastCheckMeta = null;

      return {
        ok: true,
        rolledBack: true,
        previousVersion,
        currentVersion: backup.version,
        reloadedCount: reloadStats.reloadedCount ?? 0,
        resumedCount: reloadStats.resumedCount ?? 0,
        status: this.getStatus(),
      };
    } finally {
      this.busy = false;
    }
  }
}
