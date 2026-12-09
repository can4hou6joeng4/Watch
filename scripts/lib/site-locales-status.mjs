/**
 * 语言包的完整性判定（构建与 `scripts/check-site-locales.mjs` 共用，避免两套口径）。
 *
 * 页面外壳的固定文案由 `apply-site-locale.mjs` 的 chrome 表兜底，不要求在语言包里出现；
 * 除此之外，英文源里出现的每一句都必须有条目，否则 `translateContent()` 会在第一个缺键处抛错。
 * 判定结果同时给出孤儿键：语言包里存在、英文源里已经找不到的键——说明文案改过而译文没跟上。
 * 记号（CLI 参数 / 环境变量）另由 `localeTokenIssues()` 判定：缺键会被构建拦住，记号被翻译走不会。
 */

import { isStructuralKey } from './apply-site-locale.mjs';

/** 由 chrome 表兜底、不要求出现在语言包里的固定文案 */
export const CHROME_FALLBACK = new Set([
  'Language', 'Home', 'Frequently Asked Questions', 'Official Sources & Acceptance Records',
  'WATCH TECHNICAL GUIDE / SESSION HANDOFF', 'Published', 'Modified', 'Applies to',
  'Return to Watch Home', 'Download Watch Desktop', 'Checked',
]);

function collectStrings(value, out, translatable, key, parent, cellIndex) {
  if (typeof value === 'string') {
    if (value) {
      out.add(value);
      // 结构性取值（slug / type / tone / url、代码块的 language、行数组的结构列、语言标签与来源日期）
      // 翻译时原样保留，不应要求语言包为它们建条目（第 708 / 712 轮审计）
      if (!isStructuralKey(key, parent, cellIndex, value)) translatable.add(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (Array.isArray(item)) {
        for (const [column, cell] of item.entries()) collectStrings(cell, out, translatable, key, parent, column);
      } else {
        collectStrings(item, out, translatable, key, parent);
      }
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [childKey, item] of Object.entries(value)) collectStrings(item, out, translatable, childKey, value);
  }
}

/**
 * 英文源串全集：首页等内容取 `content.en`，指南取每个 `guide.locales.en`（与 build-site 一致）。
 * 同时返回每句所属的指南 id，方便报告里按指南分组。
 *
 * 只收已发布指南：草稿不会被渲染，它的英文段落在语言包里本就不该有译文；
 * 全量收集会让默认发布语言因「缺一条草稿文案」而拒绝构建（第 711 轮审计）。
 */
export function collectEnglishStrings(contentEn, guideList) {
  const strings = new Set();
  // 需要翻译的源串（出现至少一处非结构性位置）；结构性取值仍在 strings 里，用于孤儿键判定
  const translatable = new Set();
  collectStrings(contentEn, strings, translatable);
  const owner = new Map();
  for (const guide of guideList) {
    if (guide.status !== 'published') continue;
    const own = new Set();
    const ownTranslatable = new Set();
    collectStrings(guide.locales.en, own, ownTranslatable);
    for (const text of own) owner.set(text, guide.id);
    for (const text of own) strings.add(text);
    for (const text of ownTranslatable) translatable.add(text);
  }
  return { strings, owner, translatable };
}

/**
 * 用户指南里写「从 v0.1.x 起……」会把逐版本流水带进长期文档；版本一变，读者看到的仍是历史。
 * 只查手写指南的 zh / en 正文（不是首页的版本展示位，也不是 docs/evidence 的验收记录）。
 * 草稿不渲染、也不参与语言包缺键判定，草稿里的版本流水不该让整轮构建失败（第 714 轮审计）。
 */
export function guideVersionHistoryIssues(guideList) {
  const issues = [];
  for (const guide of guideList) {
    if (guide.status !== 'published') continue;
    for (const locale of ['zh', 'en']) {
      const value = guide.locales?.[locale];
      if (!value) continue;
      const strings = new Set();
      collectStrings(value, strings, new Set());
      for (const text of strings) {
        const token = text.match(/\bv0\.1\.\d+\b/i)?.[0];
        if (token) issues.push({ guide: guide.id, locale, token, text: text.slice(0, 120) });
      }
    }
  }
  return issues;
}

/**
 * 指南的 `modified` 不得早于它引用的任何来源核对日期（`sources[].accessed`）。
 * 来源重新核对后忘了改 modified，页面会同时印出「Modified: 2026-10-14」与「(Checked 2026-11-14)」，
 * sitemap / JSON-LD 的 lastmod 也停在旧值，搜索引擎看到的还是旧时间（第 714 轮审计）。
 * 与 collectEnglishStrings 一致：草稿不渲染，不参与判定。
 */
export function guideDateIssues(guideList) {
  const issues = [];
  for (const guide of guideList) {
    if (guide.status !== 'published' || !guide.modified) continue;
    for (const [locale, value] of Object.entries(guide.locales ?? {})) {
      const sources = value && typeof value === 'object' ? value.sources : undefined;
      if (!Array.isArray(sources)) continue;
      for (const source of sources) {
        const accessed = source && typeof source === 'object' ? source.accessed : undefined;
        if (typeof accessed !== 'string' || accessed <= guide.modified) continue;
        issues.push({ guide: guide.id, locale, modified: guide.modified, accessed, label: source.label });
      }
    }
  }
  return issues;
}

/**
 * 英文源串里不该被翻译的记号：CLI 参数（`--flag`）与环境变量名（全大写加下划线）。
 * 译文必须让每个源记号原样出现，也不能出现源串里没有的同形记号——2026-11-23 的核对抓到
 * 德语把 `--json` 拼进 `--json-findings`、把 `--desktop-project` 拼进 `--desktop-project-Pfad`，
 * 读者照着抄会得到不存在的参数。只看「源串里本来就有记号」的条目，避免把正常改写报出来。
 */
const TOKEN_PATTERNS = [/(?<![\w-])--[a-z][a-z0-9-]*(?![\w-])/g, /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g];

function tokensIn(text) {
  const tokens = new Set();
  for (const pattern of TOKEN_PATTERNS) for (const hit of text.matchAll(pattern)) tokens.add(hit[0]);
  return tokens;
}

/** 语言包的记号差异：missing = 源记号在译文里消失，invented = 译文出现源串没有的同形记号 */
export function localeTokenIssues(dictionary) {
  const issues = [];
  for (const [source, target] of Object.entries(dictionary)) {
    if (typeof target !== 'string') continue;
    const wanted = tokensIn(source);
    if (!wanted.size) continue;
    const found = tokensIn(target);
    for (const token of wanted) if (!found.has(token)) issues.push({ source, token, kind: 'missing' });
    for (const token of found) if (!wanted.has(token)) issues.push({ source, token, kind: 'invented' });
  }
  return issues;
}

/** 一个语言包相对英文源的缺口：缺哪些源串（按指南分组）、以及孤儿键 */
export function localeGaps(dictionary, english) {
  // 只要求翻译真正会被翻译的源串：结构性取值 mapValue 原样保留，语言包不为它们建条目。
  // 键存在还不够：空串 / null 会被 mapString 原样返回，页面静默变空白或在下游抛 TypeError。
  const hasUsable = (text) => Object.hasOwn(dictionary, text) && typeof dictionary[text] === 'string' && dictionary[text].trim() !== '';
  const missing = [...english.translatable].filter((text) => !CHROME_FALLBACK.has(text) && !hasUsable(text));
  const orphans = Object.keys(dictionary).filter((key) => !english.strings.has(key));
  const byGuide = new Map();
  for (const text of missing) {
    const owner = english.owner.get(text) ?? '(首页等共享内容)';
    byGuide.set(owner, (byGuide.get(owner) ?? 0) + 1);
  }
  return { missing, orphans, byGuide };
}