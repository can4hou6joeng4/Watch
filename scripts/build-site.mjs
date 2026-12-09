import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { agents, content, defaultLocale, defaultLocaleList, evidence, locales, maintainer, repo, samples, siteDate, siteUrl, siteVerification } from './lib/site-content.mjs';
import { alternatePagesFor, buildAllPageManifest, buildHomePageManifest, localizeSiteUrl, renderSitemap, siteBuildDate, validatePageManifest } from './lib/site-pages.mjs';
import { guides as authoredGuides } from './lib/site-guides.mjs';
import { chromeText, loadLocaleDictionary, translateContent, translateGuideLocale } from './lib/apply-site-locale.mjs';
import { collectEnglishStrings, guideDateIssues, guideVersionHistoryIssues, localeGaps, localeTokenIssues } from './lib/site-locales-status.mjs';
import { verifyOgImages } from './lib/site-og.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 站点上的版本号一律取根 package.json：JSON-LD 的 softwareVersion、首页页脚与指南页「适用版本」。
// 这些位置以前各自写死成 0.1.1，连续多个版本都没跟上（2026-11-14 两处补正）。
const packageVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
verifyOgImages(root, packageVersion);
const llmsSource = fs.readFileSync(path.join(root, 'scripts/site-content/llms.txt'), 'utf8');
for (const placeholder of ['__WATCH_VERSION__', '__WATCH_DATE__']) {
  if (!llmsSource.includes(placeholder)) throw new Error(`[site-build] llms.txt 源缺少 ${placeholder}`);
}
const llmsText = llmsSource.replaceAll('__WATCH_VERSION__', packageVersion).replaceAll('__WATCH_DATE__', siteDate);
const decisionMatrix = llmsText.match(/## Intent-to-Route Decision Matrix\n([\s\S]*?)\n## /)?.[1].trim();
if (!decisionMatrix) throw new Error('[site-build] llms.txt 源缺少接力路径决策表');
const localeDir = path.join(root, 'scripts/lib/site-locales');
const authoredLocales = new Set(['zh', 'en']);
// 默认发布的语言清单来自 site-content.mjs（测试共用同一份）；只有 WATCH_ALL_LOCALES=1 才把已登记的全都纳入判定。
// 不能按真值判断：`=0` / `=false` 这种显式关闭也会打开预览模式，反而让缺包被静默跳过。
const allLocalesPreview = process.env.WATCH_ALL_LOCALES === '1';
const activeLocaleList = allLocalesPreview ? Object.keys(locales) : defaultLocaleList;
// 默认发布的翻译语言缺文件或缺键时，停止构建以免发布不完整的站点。
// WATCH_ALL_LOCALES=1 用于预览，允许跳过缺失的语言。
const strictLocales = new Set(allLocalesPreview ? [] : defaultLocaleList.filter((locale) => !authoredLocales.has(locale)));
const english = collectEnglishStrings(content.en, authoredGuides);
// 用户指南写当前行为，逐版本说明只进 Releases；否则每次发版都要回头改旧文案，
// 漏改的「从 v0.1.x 起」会长期留在站点上。构建时直接拦住，语言包 completeness 检查也共用同一判据。
const versionHistory = guideVersionHistoryIssues(authoredGuides);
if (versionHistory.length) {
  const sample = versionHistory.slice(0, 3).map((issue) => `${issue.guide}/${issue.locale}: ${issue.token}`).join('；');
  throw new Error(`[site-build] 指南正文含 ${versionHistory.length} 处 v0.1.x 版本流水（${sample}）：版本历史只进 Releases，正文写当前行为`);
}
// 来源核对日期晚于 modified 时页面会同时印出两个互相矛盾的日期，sitemap / JSON-LD 也停在旧值。
const guideDates = guideDateIssues(authoredGuides);
if (guideDates.length) {
  const sample = guideDates.slice(0, 3).map((issue) => `${issue.guide}/${issue.locale}: accessed ${issue.accessed} > modified ${issue.modified}`).join('；');
  throw new Error(`[site-build] ${guideDates.length} 处指南来源核对日期晚于 modified（${sample}）：核对来源后同步更新该指南的 modified`);
}
// 语言包缺键时 translateContent() 会在第一条就抛错，整轮构建连 zh / en 页面都出不来。
// 这里先判定：齐全的语言参与构建；默认发布的翻译语言缺键直接报错（见 strictLocales），
// 其余不齐全的跳过并逐条打印缺口数（构建日志里可见，不是静默丢弃）。
const skippedLocales = [];
const publishedLocales = Object.fromEntries(Object.entries(locales).filter(([locale]) => {
  if (!activeLocaleList.includes(locale)) return false;
  if (authoredLocales.has(locale)) return true;
  const filename = `${locale}.json`;
  let dictionary;
  try {
    dictionary = loadLocaleDictionary(path.join(localeDir, filename));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (strictLocales.has(locale)) {
      throw new Error(`[site-build] 默认发布语言 ${locale} 缺少语言包 ${filename}，请恢复该文件后再构建`);
    }
    if (defaultLocaleList.includes(locale)) {
      console.warn(`[site-build] 跳过 ${locale}：缺少语言包 ${filename}`);
    }
    return false;
  }
  const { missing } = localeGaps(dictionary, english);
  if (missing.length) {
    if (strictLocales.has(locale)) {
      throw new Error(
        `[site-build] 默认发布语言 ${locale} 的语言包缺 ${missing.length} 条英文源串：补齐译文后再构建（npm run site:locales 列明细）；只想预览可加 WATCH_ALL_LOCALES=1，它会跳过不齐全的语言`,
      );
    }
    skippedLocales.push({ locale, missing: missing.length });
    return false;
  }
  // 记号差异不拦非默认语言（缺几个参数不代表整页不能用），但默认语言必须修好再发：
  // 读者照着译文抄 `--json-findings` 这类被拼坏的参数，会得到不存在的选项。
  const tokenIssues = localeTokenIssues(dictionary);
  if (tokenIssues.length) {
    const sample = tokenIssues.slice(0, 3).map((issue) => `${issue.kind === 'missing' ? '缺少' : '多出'} ${issue.token}`).join('；');
    if (strictLocales.has(locale)) {
      throw new Error(
        `[site-build] 默认发布语言 ${locale} 的语言包记号不一致（${sample}）：CLI 参数与环境变量名要原样保留，改好译文再构建（npm run site:locales 列明细）`,
      );
    }
    console.warn(`[site-build] 语言包 ${locale} 记号不一致（${sample}）：页面照常构建，请修正译文`);
  }
  return true;
}));
for (const { locale, missing } of skippedLocales) {
  console.warn(`[site-build] 跳过 ${locale}：语言包缺 ${missing} 条英文源串（node scripts/check-site-locales.mjs 列明细）`);
}
for (const locale of Object.keys(publishedLocales)) {
  if (authoredLocales.has(locale)) continue;
  const dictionary = loadLocaleDictionary(path.join(localeDir, `${locale}.json`));
  content[locale] = { ...translateContent(content.en, dictionary, locale), lang: publishedLocales[locale].hreflang };
}
const guides = authoredGuides.map((guide) => {
  // 草稿不渲染（页面清单、首页索引与页脚都只取 published），也不能因为缺一条草稿译文
  // 让整轮构建在 translateGuideLocale 里抛错。
  if (guide.status !== 'published') return guide;
  const localized = { ...guide.locales };
  for (const locale of Object.keys(publishedLocales)) {
    if (authoredLocales.has(locale)) continue;
    localized[locale] = translateGuideLocale(guide.locales.en, loadLocaleDictionary(path.join(localeDir, `${locale}.json`)), locale);
  }
  return { ...guide, locales: localized };
});
const site = path.join(root, 'site');
const buildDate = siteBuildDate();
// 页脚与站点级元数据用 siteDate，指南页面却用自己的 modified：siteDate 落后时页脚会宣称旧日期。
const latestGuideDate = guides.filter((guide) => guide.status === 'published').map((guide) => guide.modified).filter(Boolean).sort().at(-1);
if (latestGuideDate && latestGuideDate > siteDate) {
  throw new Error(`[site-build] siteDate（${siteDate}）早于已发布指南的修改日期（${latestGuideDate}）：先更新 scripts/lib/site-content.mjs 的 siteDate`);
}
// 页脚日期经 {date} 占位符渲染：语言包只保留占位符，改 siteDate 不需要重译；丢了占位符要当场失败，不能静默少一个日期。
function footerUpdated(t, locale) {
  if (!t.updated.includes('{date}')) throw new Error(`[site-build] ${locale} 的页脚更新文案缺少 {date} 占位符：${t.updated}`);
  return t.updated.replaceAll('{date}', siteDate);
}
const pageManifest = buildAllPageManifest({ siteUrl, locales: publishedLocales, published: '2026-09-12', modified: siteDate, guides });
validatePageManifest({ pages: pageManifest, siteUrl, locales: publishedLocales, defaultLocale, buildDate });
// 只检查手写的中英 Pages 目录：正文引用不能代替目录链接，可选翻译也不要求手工登记。
const llmsPages = llmsText.match(/^## Pages\r?\n([\s\S]*?)^## /m)?.[1] ?? '';
const llmsPageLinks = new Set(Array.from(llmsPages.matchAll(/^- \[[^\]\r\n]+\]\(([^)\r\n]+)\)/gm), ([, url]) => url));
const missingGuideLinks = pageManifest.filter((page) =>
  page.guideId && authoredLocales.has(page.locale) && !llmsPageLinks.has(page.canonical),
);
if (missingGuideLinks.length) {
  throw new Error(`[site-build] llms.txt 缺少指南链接：${missingGuideLinks.map((page) => page.canonical).join('、')}`);
}
const esc = (text) => String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons.svg#${name}"></use></svg>`;
const link = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}${icon('arrow-up-right')}</a>`;
const commands = {
  cli: ['git clone https://github.com/can4hou6joeng4/Watch.git', 'cd Watch && npm install', 'npm run watch -- status --json', 'npm run watch -- import-codex prepare <claude-id> --cwd /abs/project --desktop-project --experimental --json'],
  desktop: ['npm --prefix desktop install', 'npm run desktop:dev', 'cd desktop && npx tauri build'],
};
const languageMenu = (locale, group) => {
  const pages = pageManifest.filter((candidate) => candidate.alternateGroup === group);
  return `<details class="language-menu"><summary class="language-link">${icon('languages')}<span>${esc(content[locale].language)}</span></summary><div class="language-panel" role="list">${pages.map((candidate) => `<a role="listitem" href="${candidate.path}" lang="${publishedLocales[candidate.locale].hreflang}" hreflang="${publishedLocales[candidate.locale].hreflang}"${candidate.locale === locale ? ' aria-current="true"' : ''}>${esc(publishedLocales[candidate.locale].label)}</a>`).join('')}</div></details>`;
};
const hreflangLinks = (page) => {
  const alternates = alternatePagesFor(page, pageManifest, publishedLocales);
  const defaultPage = alternates.find((candidate) => candidate.locale === defaultLocale);
  return [...alternates.map((candidate) => `<link rel="alternate" hreflang="${publishedLocales[candidate.locale].hreflang}" href="${candidate.canonical}">`), `<link rel="alternate" hreflang="x-default" href="${defaultPage.canonical}">`].join('');
};
function renderPage(page) {
  const { locale } = page;
  const t = content[locale];
  const meta = publishedLocales[locale];
  const canonical = page.canonical;
  const ogImage = `${siteUrl}${meta.ogImage}`;
  const person = { '@type': 'Person', '@id': `${siteUrl}/#maintainer`, name: maintainer.name, url: maintainer.url, jobTitle: 'Developer', address: { '@type': 'PostalAddress', addressLocality: maintainer.locality, addressCountry: 'CN' }, sameAs: [siteUrl, maintainer.github, `${maintainer.github}/Homeport`, `${maintainer.github}/Watch`] };
  const nav = [['simulator', 'workflow', t.demo], ['features', 'layers', t.mechanisms], ['compatibility', 'shield-check', t.compatibility], ['quickstart', 'terminal', t.quickstart], ['guides', 'file-text', t.guides], ['evidence', 'history', t.evidence], ['faq', 'circle-help', t.faq]];
  const jsonld = { '@context': 'https://schema.org', '@graph': [
    person,
    { '@type': 'WebSite', '@id': `${siteUrl}/#website`, url: `${siteUrl}/`, name: 'Watch', alternateName: ['AgentRelay', '值更', 'Watch · 值更'], inLanguage: Object.values(publishedLocales).map((item) => item.hreflang), publisher: { '@id': `${siteUrl}/#maintainer` } },
    { '@type': 'WebPage', '@id': `${canonical}#webpage`, url: canonical, name: t.title, description: t.description, inLanguage: t.lang, datePublished: page.published, dateModified: page.modified, isPartOf: { '@id': `${siteUrl}/#website` }, about: { '@id': `${siteUrl}/#app` }, mainEntity: { '@id': `${siteUrl}/#app` }, hasPart: [{ '@id': `${canonical}#faq` }], primaryImageOfPage: { '@type': 'ImageObject', url: ogImage, width: 1200, height: 630 }, ...(locale === defaultLocale ? {} : { translationOfWork: { '@id': `${pageManifest.find((candidate) => candidate.locale === defaultLocale && candidate.alternateGroup === page.alternateGroup).canonical}#webpage` } }) },
    { '@type': 'SoftwareApplication', '@id': `${siteUrl}/#app`, name: 'Watch', alternateName: ['AgentRelay', '值更', 'Watch · 值更'], url: `${siteUrl}/`, description: t.description, inLanguage: t.lang, applicationCategory: 'DeveloperApplication', applicationSubCategory: 'AI coding agent session handoff', operatingSystem: 'macOS', softwareVersion: packageVersion, softwareRequirements: 'Node.js >= 22.13 (node:sqlite)', datePublished: '2026-09-12', dateModified: siteDate, isAccessibleForFree: true, license: `${repo}/blob/main/LICENSE`, downloadUrl: `${repo}/releases`, offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' }, author: { '@id': `${siteUrl}/#maintainer` }, publisher: { '@id': `${siteUrl}/#maintainer` }, image: ogImage, sameAs: [repo], featureList: ['Local session handoff across Claude Code, Codex, OpenCode, Kimi CLI, Grok and Pi', 'Strict working directory (cwd) verification avoiding worktree collision', 'OpenAI Codex Desktop single-session import with native writer lock probe', 'OpenCode SQLite relational store adapter with transaction rollback isolation', 'Direct text degradation for proprietary agent tool-call events'] },
    { '@type': 'SoftwareSourceCode', '@id': `${siteUrl}/#source`, name: 'Watch', codeRepository: repo, programmingLanguage: ['TypeScript', 'Rust'], runtimePlatform: 'Node.js >= 22.13', license: `${repo}/blob/main/LICENSE`, targetProduct: { '@id': `${siteUrl}/#app` }, author: { '@id': `${siteUrl}/#maintainer` } },
    { '@type': 'FAQPage', '@id': `${canonical}#faq`, url: `${canonical}#faq`, inLanguage: t.lang, isPartOf: { '@id': `${canonical}#webpage` }, mainEntity: t.faqs.map(([question, answer]) => ({ '@type': 'Question', name: question, acceptedAnswer: { '@type': 'Answer', text: answer } })) },
  ] };
  return `<!DOCTYPE html>
<html lang="${t.lang}">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(t.title)}</title><meta name="description" content="${esc(t.description)}"><meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
  <meta name="author" content="${maintainer.name}">${Object.entries(siteVerification).map(([name, value]) => `<meta name="${name}" content="${value}">`).join('')}<link rel="canonical" href="${canonical}">${hreflangLinks(page)}
  <meta property="og:type" content="website"><meta property="og:site_name" content="${esc(t.siteName)}"><meta property="og:locale" content="${meta.ogLocale}">${Object.entries(publishedLocales).filter(([key]) => key !== locale).map(([, item]) => `<meta property="og:locale:alternate" content="${item.ogLocale}">`).join('')}<meta property="og:title" content="${esc(t.title)}"><meta property="og:description" content="${esc(t.description)}"><meta property="og:url" content="${canonical}"><meta property="og:image" content="${ogImage}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${esc(t.ogAlt)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(t.title)}"><meta name="twitter:description" content="${esc(t.description)}"><meta name="twitter:image" content="${ogImage}"><meta name="twitter:image:alt" content="${esc(t.ogAlt)}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any"><link rel="stylesheet" href="/style.css">
  <script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, '\\u003c')}</script>
  <script src="/app.js" defer></script>
  <script src="/signal-field.js" defer></script>
  <script id="demoData" type="application/json">${JSON.stringify({ text: t, agents, samples }).replace(/</g, '\\u003c')}</script>
</head>
<body data-locale="${locale}">
  <a class="skip-link" href="#main">${t.skip}</a>
  <div class="site-content">
    <main id="main">
      <section class="signal-hero" aria-labelledby="hero-title">
        <canvas id="signalCanvas" aria-hidden="true"></canvas>
        <header class="site-topbar"><a class="brand" href="${meta.path}"><img class="brand-mark" src="/watch-mark.svg" alt="" width="30" height="15">Watch<span> / 值更</span></a><nav id="siteNav" aria-label="${esc(t.workspace)}">${nav.slice(0, 4).map(([id, name, text]) => `<a href="#${id}" class="nav-item"><span>${text}</span></a>`).join('')}</nav><div class="topbar-actions">${languageMenu(locale, page.alternateGroup)}${link(repo, 'GitHub')}<a class="nav-start" href="#quickstart">${t.start}</a><button class="icon-button mobile-menu" id="menuButton" aria-label="${esc(t.menu)}" aria-expanded="false" aria-controls="siteNav">${icon('menu')}</button></div><span id="currentSection" class="sr-only">${t.demo}</span></header>
        <div class="hero-content"><p class="eyebrow">${t.heroLabel}</p><h1 id="hero-title">${esc(t.h1)}<span class="h1-sub">${esc(t.h1Sub)}</span></h1><p class="hero-tagline">${t.intro}</p><p class="hero-detail">${t.heroDetail}</p><div class="hero-actions"><a href="#quickstart" class="primary-button">${t.start}${icon('arrow-up-right')}</a><a href="#simulator" class="secondary-button">${t.explore}${icon('arrow-right')}</a></div></div>
        <div class="hero-bottom"><span>CLAUDE / CODEX / OPENCODE / KIMI / PI / GROK</span><a href="#simulator">${t.scroll}${icon('arrow-down')}</a><span>MIT / v${esc(packageVersion)}</span></div>
      </section>
      <section id="simulator" class="site-section demo-section">
        <div class="page-heading"><div><span class="eyebrow">01 / SESSION CONTINUITY</span><h2>${t.demo}</h2><p>${t.introDetail}</p></div><span class="environment-label"><i class="status-dot"></i>${t.demoBadge}</span></div>
        <div class="workflow-strip">${t.stepLabels.map((label, index) => `<div class="workflow-item" data-step="${index}"><span class="step-index">0${index + 1}</span><span>${label}</span>${index < 3 ? icon('arrow-right') : ''}</div>`).join('')}</div>
        <div class="demo-workspace">
          <div class="source-column"><div class="section-heading"><h2>${t.source}</h2><span>01 / SOURCE</span></div>
            <label class="field-label" for="sampleSelect">${t.sample}</label><select id="sampleSelect">${t.sampleNames.map((name, index) => `<option value="${index}">${name}</option>`).join('')}</select>
            <label class="field-label" for="sessionIdInput">${t.sessionId}</label><div class="session-search">${icon('search')}<input id="sessionIdInput" value="11111111-1111-4111-8111-111111111111" spellcheck="false" autocomplete="off"><button class="icon-button" id="resetDemo" title="${esc(t.reset)}" aria-label="${esc(t.reset)}">${icon('refresh-cw')}</button></div>
            <div class="source-identity"><img id="sourceIcon" src="/agents/claude.svg" alt=""><strong id="detectedAgent">Claude Code</strong><span class="badge blue">${t.online}</span></div>
            <div class="cwd-row">${icon('folder')}<code id="detectedCwd">/Users/dev/projects/example-api</code></div>
            <dl class="sample-metrics"><div><dt>${t.messages}</dt><dd id="detectedMessages">24</dd></div><div><dt>${t.tools}</dt><dd id="detectedTools">8</dd></div><div><dt>${t.status}</dt><dd class="text-metric" id="sourceStatus">${t.loaded}</dd></div></dl>
            <div class="context-section"><div class="section-heading"><h3>${t.context}</h3><span>SNAPSHOT</span></div><div class="excerpt-row"><span class="role-label">${t.user}</span><p>${t.userPrompt}</p></div><div class="excerpt-row"><span class="role-label blue">${t.assistant}</span><p>${t.assistantReply}</p></div><div class="tool-list"><span>TOOLS</span><code>Bash</code><code>Edit</code><code>Read</code></div></div>
          </div>
          <div class="target-column"><div class="section-heading"><h2>${t.target}</h2><span>02 / TARGET</span></div><div class="agent-selector" role="radiogroup" aria-label="${esc(t.target)}">${agents.map((agent) => `<button class="agent-option ${agent.id === 'codex' ? 'selected' : ''}" role="radio" aria-checked="${agent.id === 'codex'}" data-target="${agent.id}"><img src="/agents/${agent.id}.svg" alt=""><span>${agent.label}</span><span class="radio-indicator"></span></button>`).join('')}</div>
            <div class="handoff-tool"><div class="handoff-tool-heading"><span class="route-label">${icon('workflow')}<strong id="routeLabel">${t.official}</strong></span><span class="badge">DEMO</span></div><div class="handoff-tool-body"><p class="route-description" id="routeWarning">${t.officialWarning}</p><div class="delivery-row"><span>${t.delivery}</span><div class="segmented" role="group" aria-label="${esc(t.delivery)}"><button data-client="desktop" class="active">${icon('monitor')}${t.desktop}</button><button data-client="terminal">${icon('terminal')}${t.terminal}</button></div></div><div id="demoPlan" class="demo-plan" hidden><span>${t.planLabel}</span><code id="planId">demo-plan / example-api</code></div><div class="demo-actions"><button id="previewButton" class="primary-button">${t.preview}${icon('arrow-right')}</button><button id="confirmButton" class="primary-button" hidden>${t.confirm}${icon('check')}</button><button id="openButton" class="primary-button" hidden>${t.open}${icon('arrow-up-right')}</button><button id="restartButton" class="text-button">${icon('refresh-cw')}${t.reset}</button></div></div></div>
          </div>
        </div>
        <div class="demo-result"><div class="result-topline"><h2>${t.result}</h2><span id="pipelineStatus" class="badge">${t.waiting}</span></div><div class="result-tabs" role="tablist" aria-label="${esc(t.result)}"><button id="logsTab" role="tab" aria-selected="true" aria-controls="simLogs">${icon('list-checks')}${t.logs}</button><button id="structureTab" role="tab" aria-selected="false" aria-controls="simAst">${icon('code')}${t.structure}</button></div><div id="simLogs" role="tabpanel" aria-labelledby="logsTab" class="sim-log" aria-live="polite"><p>${t.logReady}</p></div><div id="simAst" role="tabpanel" aria-labelledby="structureTab" class="event-comparison" hidden><div><span>${t.eventSource}</span><pre id="sourceEvent"></pre></div><div><span>${t.eventTarget}</span><pre id="targetEvent"></pre></div></div><div class="command-output" id="commandOutput" hidden><span>$</span><code id="targetCommand"></code><button class="icon-button" id="copyTarget" title="${esc(t.copy)}" aria-label="${esc(t.copy)}">${icon('copy')}</button></div></div>
        <p class="demo-disclaimer">${icon('info')}${t.demoNotice}</p>
      </section>
      <section id="features" class="site-section"><div class="section-title"><span class="eyebrow">UNDER THE HOOD</span><h2>${t.mechanisms}</h2><p>${t.mechanismIntro}</p></div><div class="mechanism-grid">${t.mechanismItems.map(([name, title, body], index) => `<article class="mechanism-item"><span class="mechanism-icon">${icon(name)}</span><span class="item-index">0${index + 1}</span><h3>${title}</h3><p>${body}</p></article>`).join('')}</div></section>
      <section id="compatibility" class="site-section"><div class="section-title"><span class="eyebrow">ROUTE-SCOPED VALIDATION</span><h2>${t.compatibility}</h2><p>${t.compatibilityIntro}</p></div><div class="filter-bar" role="group" aria-label="${esc(t.compatibility)}">${[['all', t.all], ['limited', t.limited], ['pending', t.pending]].map(([value, label]) => `<button class="filter-button ${value === 'all' ? 'active' : ''}" data-filter="${value}" aria-pressed="${value === 'all'}">${label}</button>`).join('')}<span>COMPATIBILITY.md / REPOSITORY</span></div><div class="table-scroll"><table class="compat-table"><thead><tr><th>${t.path}</th><th>${t.method}</th><th>${t.scope}</th><th>${t.status}</th></tr></thead><tbody>${t.paths.map(([route, method, scope, category, status]) => `<tr data-category="${category}"><td>${route}</td><td>${method}</td><td>${scope}</td><td><span class="badge ${category === 'limited' ? 'green' : 'amber'}">${status}</span></td></tr>`).join('')}</tbody></table></div><div class="section-bottom-link">${link(`${repo}/blob/main/docs/COMPATIBILITY.md`, 'COMPATIBILITY.md')}</div></section>
      <section id="guides" class="site-section"><div class="section-title"><span class="eyebrow">ANSWERS FIRST</span><h2>${t.guides}</h2><p>${t.guidesIntro}</p></div><div class="guide-index">${guides.filter((guide) => guide.status === 'published').map((guide) => { const item = guide.locales[locale]; const href = pageManifest.find((candidate) => candidate.guideId === guide.id && candidate.locale === locale).path; return `<article><h3><a href="${href}">${esc(item.h1)}</a></h3><p>${esc(item.answer)}</p><a class="guide-index-more" href="${href}">${t.readGuide}${icon('arrow-right')}</a></article>`; }).join('')}</div></section>
      <section id="quickstart" class="site-section"><div class="section-title"><span class="eyebrow">DEVELOPER WORKFLOW</span><h2>${t.quickstart}</h2><p>${t.quickIntro}</p></div><div class="quickstart-heading"><div class="segmented" role="tablist" aria-label="${esc(t.quickstart)}"><button id="cliTab" role="tab" aria-selected="true" aria-controls="cliCommands" data-quick="cli" class="active">${icon('terminal')}${t.cli}</button><button id="desktopTab" role="tab" aria-selected="false" aria-controls="desktopCommands" data-quick="desktop">${icon('monitor')}${t.desktopBuild}</button></div><span class="requirements">${t.requirements}</span></div>${Object.entries(commands).map(([key, list]) => `<div id="${key}Commands" class="command-list" role="tabpanel" aria-labelledby="${key === 'cli' ? 'cliTab' : 'desktopTab'}" ${key === 'desktop' ? 'hidden' : ''}>${list.map((command) => `<div class="command-row"><span>$</span><code>${esc(command)}</code><button class="icon-button" data-copy="${esc(command)}" title="${esc(t.copy)}" aria-label="${esc(t.copy)}">${icon('copy')}</button></div>`).join('')}<button class="text-button copy-group" data-copy="${esc(list.join('\n'))}">${icon('copy')}${t.copyAll}</button></div>`).join('')}<p class="troubleshooting">${icon('info')}${t.troubleshooting}</p><div class="section-bottom-link">${link(`${repo}/releases/latest`, t.downloadDesktop)}</div></section>
      <section id="media" class="site-section"><div class="section-title"><span class="eyebrow">REAL OUTPUT / SYNTHETIC SESSIONS</span><h2>${t.media}</h2><p>${t.mediaIntro}</p></div><div class="media-grid"><figure><img src="/media/cli-claude-to-opencode.webp" alt="${esc(t.mediaItems[0][0])}" width="960" height="840" loading="lazy"><figcaption><strong>${esc(t.mediaItems[0][0])}</strong><span>${esc(t.mediaItems[0][1])}</span></figcaption></figure><figure><img src="/media/desktop-imported.webp" alt="${esc(t.mediaItems[1][0])}" width="1280" height="1120" loading="lazy"><figcaption><strong>${esc(t.mediaItems[1][0])}</strong><span>${esc(t.mediaItems[1][1])}</span></figcaption></figure></div></section>
      <section id="evidence" class="site-section"><div class="section-title"><span class="eyebrow">VERIFIABLE RECORDS</span><h2>${t.evidence}</h2><p>${t.evidenceIntro}</p></div><ol class="evidence-list">${evidence.map((item, index) => `<li><time datetime="${item.date}">${item.date}</time><div><h3>${t.evidenceTitles[index]}</h3><p>${t.evidenceDetails[index]}</p></div><span class="evidence-number">0${index + 1}</span></li>`).join('')}</ol></section>
      <section id="faq" class="site-section"><div class="section-title"><span class="eyebrow">QUESTIONS & BOUNDARIES</span><h2>${t.faq}</h2></div><div class="faq-list">${t.faqs.map(([question, answer]) => `<details><summary>${esc(question)}${icon('plus')}</summary><p>${esc(answer)}</p></details>`).join('')}</div></section>
      <section id="antigravity" class="site-section"><div class="section-title"><span class="eyebrow">OFFICIAL ENTRY / NOT INTEGRATED</span><h2>${t.antigravityTitle}</h2><p>${t.antigravityIntro}</p></div><p class="antigravity-status">${icon('info')}${t.antigravityStatus}</p><div class="antigravity-list">${t.antigravityItems.map(([title, command, detail], index) => `<article><span class="item-index">0${index + 1}</span><h3>${esc(title)}</h3><code>${esc(command)}</code><p>${esc(detail)}</p></article>`).join('')}</div><div class="antigravity-links">${link('https://antigravity.google/docs/cli/commands/resume', t.antigravityDocs)}</div></section>
    </main>
    <footer class="site-footer"><div class="footer-main"><div><strong>Watch · 值更</strong><p>${t.footerNote}</p></div><div><span class="nav-caption">${t.fleet}</span>${['Homeport', 'Watch', 'Atlas', 'Sonar', 'Semaphore'].map((name) => link(`https://github.com/can4hou6joeng4/${name}`, name)).join('')}</div><div><span class="nav-caption">${t.docs}</span>${guides.filter((guide) => guide.status === 'published').map((guide) => { const href = pageManifest.find((candidate) => candidate.guideId === guide.id && candidate.locale === page.locale).path; return `<a href="${href}">${esc(guide.locales[page.locale].h1)}</a>`; }).join('')}${link(`${repo}#readme`, 'README')}${link(`${repo}/blob/main/docs/import-codex.md`, 'Codex Import')}${link(`${repo}/blob/main/docs/ARCHITECTURE.md`, 'Architecture')}${link(`${repo}/blob/main/docs/alternatives.md${locale === 'en' ? '#english' : ''}`, chromeText('Comparable Tools', locale))}<a href="/sitemap.xml">Sitemap</a><a href="/robots.txt">Robots</a></div></div><div class="footer-bottom"><span>© 2026 can4hou6joeng4 · ${t.license}</span><span>${footerUpdated(t, locale)} / v${esc(packageVersion)}</span></div></footer>
  </div><div id="copyToast" class="copy-toast" role="status" aria-live="polite" hidden>${icon('check')}<span id="toastMessage"></span></div>
  <noscript><p class="noscript-note">${t.demoNotice} JavaScript is required for the synthetic demo. All project information is available below.</p></noscript>
</body></html>`;
}

function renderGuidePage(page) {
  const { locale, guideId } = page;
  const guide = guides.find((g) => g.id === guideId);
  const t = content[locale];
  const g = guide.locales[locale];
  const meta = publishedLocales[locale];
  const canonical = page.canonical;
  const ogImage = `${siteUrl}${meta.ogImage}`;
  const person = {
    '@type': 'Person',
    '@id': `${siteUrl}/#maintainer`,
    name: maintainer.name,
    url: maintainer.url,
    jobTitle: 'Developer',
    address: { '@type': 'PostalAddress', addressLocality: maintainer.locality, addressCountry: 'CN' },
    sameAs: [siteUrl, maintainer.github, `${maintainer.github}/Homeport`, `${maintainer.github}/Watch`]
  };

  const breadcrumbs = [
    { name: t.crumbHome, url: meta.path },
    { name: t.guides, url: `${meta.path}#guides` },
    { name: g.h1, url: canonical }
  ];

  const jsonld = {
    '@context': 'https://schema.org',
    '@graph': [
      person,
      {
        '@type': 'WebSite',
        '@id': `${siteUrl}/#website`,
        url: `${siteUrl}/`,
        name: 'Watch',
        alternateName: ['AgentRelay', '值更', 'Watch · 值更'],
        inLanguage: Object.values(publishedLocales).map((item) => item.hreflang),
        publisher: { '@id': `${siteUrl}/#maintainer` }
      },
      {
        '@type': 'WebPage',
        '@id': `${canonical}#webpage`,
        url: canonical,
        name: g.title,
        description: g.description,
        inLanguage: meta.hreflang,
        datePublished: page.published,
        dateModified: page.modified,
        isPartOf: { '@id': `${siteUrl}/#website` },
        mainEntity: { '@id': `${canonical}#article` },
        primaryImageOfPage: { '@type': 'ImageObject', url: ogImage, width: 1200, height: 630 },
        ...(locale === defaultLocale ? {} : {
          translationOfWork: {
            '@id': `${pageManifest.find((candidate) => candidate.locale === defaultLocale && candidate.alternateGroup === page.alternateGroup).canonical}#webpage`
          }
        })
      },
      {
        '@type': 'TechArticle',
        '@id': `${canonical}#article`,
        url: canonical,
        headline: g.h1,
        description: g.description,
        inLanguage: meta.hreflang,
        datePublished: page.published,
        dateModified: page.modified,
        isPartOf: { '@id': `${siteUrl}/#website` },
        mainEntityOfPage: canonical,
        author: { '@id': `${siteUrl}/#maintainer` },
        publisher: { '@id': `${siteUrl}/#maintainer` },
        image: ogImage
      },
      {
        '@type': 'BreadcrumbList',
        '@id': `${canonical}#breadcrumb`,
        itemListElement: breadcrumbs.map((crumb, idx) => ({
          '@type': 'ListItem',
          position: idx + 1,
          name: crumb.name,
          item: crumb.url.startsWith('http') ? crumb.url : `${siteUrl}${crumb.url}`
        }))
      },
      ...(g.faq && g.faq.length > 0 ? [{
        '@type': 'FAQPage',
        '@id': `${canonical}#faq`,
        url: `${canonical}#faq`,
        inLanguage: meta.hreflang,
        isPartOf: { '@id': `${canonical}#webpage` },
        mainEntity: g.faq.map((item) => ({
          '@type': 'Question',
          name: item.question,
          acceptedAnswer: { '@type': 'Answer', text: item.answer }
        }))
      }] : []),
      ...(g.blocks.some((b) => b.type === 'steps') ? [{
        '@type': 'HowTo',
        '@id': `${canonical}#howto`,
        name: g.h1,
        description: g.description,
        inLanguage: meta.hreflang,
        isPartOf: { '@id': `${canonical}#webpage` },
        step: g.blocks.find((b) => b.type === 'steps').items.map((step, idx) => ({
          '@type': 'HowToStep',
          position: idx + 1,
          name: step.title,
          text: step.body,
          url: `${canonical}#step-${idx + 1}`
        }))
      }] : [])
    ]
  };

  const renderBlock = (block) => {
    switch (block.type) {
      case 'paragraph':
        return `<p class="guide-paragraph">${esc(block.text)}</p>`;
      case 'callout':
        return `<div class="guide-callout ${block.tone}"><strong>${esc(block.title)}</strong><p>${esc(block.body)}</p></div>`;
      case 'steps':
        return `<ol class="guide-steps">${block.items.map((item, idx) => `<li id="step-${idx + 1}"><h3>${esc(item.title)}</h3><p>${esc(item.body)}</p></li>`).join('')}</ol>`;
      case 'code':
        return `<div class="command-list"><div class="command-row"><code>${esc(block.code)}</code><button class="icon-button" data-copy="${esc(block.code)}" data-copied="${esc(t.copied)}" data-copy-error="${esc(t.copyError)}" title="${esc(t.copy)}" aria-label="${esc(t.copy)}">${icon('copy')}</button></div></div>`;
      case 'table':
        return `<div class="table-scroll"><table class="compat-table"><thead><tr>${block.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${block.rows.map((row) => `<tr>${row.map((cell) => `<td>${esc(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      default:
        // 未知类型必须让构建失败：静默返回空串会把整块内容弄丢，且页面看起来仍然正常。
        throw new Error(`[site-build] 未知指南区块类型：${String(block.type)}（${guideId} / ${locale}）`);
    }
  };

  const faqSection = g.faq && g.faq.length > 0 ? `
    <section class="guide-faq">
      <h2>${esc(t.guideFaq)}</h2>
      <div class="faq-list">
        ${g.faq.map((item) => `<details><summary>${esc(item.question)}${icon('plus')}</summary><p>${esc(item.answer)}</p></details>`).join('')}
      </div>
    </section>
  ` : '';

  const sourcesSection = g.sources && g.sources.length > 0 ? `
    <section class="guide-sources">
      <h2>${esc(t.guideSources)}</h2>
      <ul>
        ${g.sources.map((src) => `<li><a href="${esc(localizeSiteUrl(src.url, locale, pageManifest, siteUrl))}" target="_blank" rel="noopener noreferrer">${esc(src.label)}</a> <span class="eyebrow">(${esc(chromeText('Checked', locale))} ${esc(src.accessed)})</span></li>`).join('')}
      </ul>
    </section>
  ` : '';

  return `<!DOCTYPE html>
<html lang="${meta.hreflang}">
<head>
  <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(g.title)}</title><meta name="description" content="${esc(g.description)}"><meta name="robots" content="index, follow, max-snippet:-1, max-image-preview:large">
  <meta name="author" content="${maintainer.name}">${Object.entries(siteVerification).map(([name, value]) => `<meta name="${name}" content="${value}">`).join('')}<link rel="canonical" href="${canonical}">${hreflangLinks(page)}
  <meta property="og:type" content="article"><meta property="og:site_name" content="${esc(t.siteName)}"><meta property="og:locale" content="${meta.ogLocale}">${Object.entries(publishedLocales).filter(([key]) => key !== locale).map(([, item]) => `<meta property="og:locale:alternate" content="${item.ogLocale}">`).join('')}<meta property="og:title" content="${esc(g.title)}"><meta property="og:description" content="${esc(g.description)}"><meta property="og:url" content="${canonical}"><meta property="og:image" content="${ogImage}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${esc(g.title)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(g.title)}"><meta name="twitter:description" content="${esc(g.description)}"><meta name="twitter:image" content="${ogImage}"><meta name="twitter:image:alt" content="${esc(g.title)}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any"><link rel="stylesheet" href="/style.css">
  <script type="application/ld+json">${JSON.stringify(jsonld).replace(/</g, '\\u003c')}</script>
  <script src="/app.js" defer></script>
</head>
<body data-locale="${locale}">
  <a class="skip-link" href="#main">${t.skip}</a>
  <div class="site-content">
    <header class="site-topbar"><a class="brand" href="${meta.path}"><img class="brand-mark" src="/watch-mark.svg" alt="" width="30" height="15">Watch<span> / 值更</span></a><div class="topbar-actions"><a href="${meta.path}" class="nav-item"><span>${esc(t.backHome)}</span></a>${languageMenu(locale, page.alternateGroup)}${link(repo, 'GitHub')}</div></header>
    <main id="main" class="guide-container">
      <nav class="guide-breadcrumbs" aria-label="Breadcrumb">
        <a href="${meta.path}">${esc(t.crumbHome)}</a>
        <span>/</span>
        <a href="${meta.path}#guides">${esc(t.guides)}</a>
        <span>/</span>
        <span aria-current="page">${esc(g.h1)}</span>
      </nav>
      <header class="guide-header">
        <span class="eyebrow">${esc(t.guideEyebrow)}</span>
        <h1>${esc(g.h1)}</h1>
        <p class="guide-answer">${esc(g.answer)}</p>
        <p class="guide-summary">${esc(g.summary)}</p>
        <div class="guide-meta">
          <span>${esc(t.published)}: ${page.published}</span>
          <span>${esc(t.modified)}: ${page.modified}</span>
          <span>${esc(t.appliesTo)}: Watch v${esc(packageVersion)}</span>
        </div>
      </header>
      <article class="guide-content">
        ${g.blocks.map(renderBlock).join('\n')}
      </article>
      ${faqSection}
      ${sourcesSection}
      <div class="guide-nav-footer">
        <a href="${meta.path}" class="secondary-button">${icon('arrow-right')}${esc(t.returnHome)}</a>
        ${link(`${repo}/releases`, t.downloadDesktop)}
      </div>
    </main>
    <footer class="site-footer"><div class="footer-main"><div><strong>Watch · 值更</strong><p>${t.footerNote}</p></div><div><span class="nav-caption">${t.fleet}</span>${['Homeport', 'Watch', 'Atlas', 'Sonar', 'Semaphore'].map((name) => link(`https://github.com/can4hou6joeng4/${name}`, name)).join('')}</div><div><span class="nav-caption">${t.docs}</span>${guides.filter((guide) => guide.status === 'published').map((guide) => { const href = pageManifest.find((candidate) => candidate.guideId === guide.id && candidate.locale === locale).path; return `<a href="${href}">${esc(guide.locales[locale].h1)}</a>`; }).join('')}${link(`${repo}#readme`, 'README')}${link(`${repo}/blob/main/docs/import-codex.md`, 'Codex Import')}${link(`${repo}/blob/main/docs/ARCHITECTURE.md`, 'Architecture')}${link(`${repo}/blob/main/docs/alternatives.md${locale === 'en' ? '#english' : ''}`, chromeText('Comparable Tools', locale))}<a href="/sitemap.xml">Sitemap</a><a href="/robots.txt">Robots</a></div></div><div class="footer-bottom"><span>© 2026 can4hou6joeng4 · ${t.license}</span><span>${footerUpdated(t, locale)} / v${esc(packageVersion)}</span></div></footer>
  </div>
  <div id="copyToast" class="copy-toast" role="status" aria-live="polite" hidden>${icon('check')}<span id="toastMessage"></span></div>
</body>
</html>`;
}

const require = createRequire(path.join(root, 'desktop/package.json'));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const lucide = require('lucide-react');
const names = ['Workflow', 'ArrowUpRight', 'ArrowRight', 'ArrowDown', 'Layers', 'ShieldCheck', 'Terminal', 'History', 'CircleHelp', 'Menu', 'Languages', 'Search', 'RefreshCw', 'Folder', 'Monitor', 'Check', 'ListChecks', 'Code', 'Copy', 'Info', 'Plus', 'FileText'];
const toId = (name) => name.replace(/[A-Z]/g, (char, index) => `${index ? '-' : ''}${char.toLowerCase()}`);
const sprite = `<svg xmlns="http://www.w3.org/2000/svg"><defs>${names.map((name) => renderToStaticMarkup(React.createElement(lucide[name], { id: toId(name), width: 24, height: 24, strokeWidth: 1.7 }))).join('')}</defs></svg>`;
const renderedPages = pageManifest.map((page) => ({ page, html: page.guideId ? renderGuidePage(page) : renderPage(page) }));
for (const { page, html } of renderedPages) {
  if ((html.match(/<h1\b/g) ?? []).length !== 1) throw new Error(`[site-build] ${page.id} must contain exactly one h1`);
  if (page.guideId) {
    const answer = guides.find((guide) => guide.id === page.guideId).locales[page.locale].answer;
    if (!answer) throw new Error(`[site-build] ${page.id} is missing a citable answer`);
    if (!html.includes(`<p class="guide-answer">${esc(answer)}</p>`)) throw new Error(`[site-build] ${page.id} answer is not the opening paragraph`);
  } else {
    const main = html.slice(html.indexOf('<main'), html.indexOf('<footer'));
    for (const guide of guides.filter((guide) => guide.status === 'published')) {
      const href = pageManifest.find((candidate) => candidate.guideId === guide.id && candidate.locale === page.locale).path;
      if (!main.includes(`href="${href}"`)) throw new Error(`[site-build] ${page.id} main content does not link ${href}`);
    }
  }
  if (!html.includes(`<link rel="canonical" href="${page.canonical}">`)) throw new Error(`[site-build] ${page.id} canonical is missing`);
  for (const alternate of alternatePagesFor(page, pageManifest, publishedLocales)) {
    const expected = `<link rel="alternate" hreflang="${publishedLocales[alternate.locale].hreflang}" href="${alternate.canonical}">`;
    if (!html.includes(expected)) throw new Error(`[site-build] ${page.id} is missing alternate ${alternate.locale}`);
  }
  const defaultPage = pageManifest.find((candidate) => candidate.locale === defaultLocale && candidate.alternateGroup === page.alternateGroup);
  if (!html.includes(`<link rel="alternate" hreflang="x-default" href="${defaultPage.canonical}">`)) {
    throw new Error(`[site-build] ${page.id} is missing x-default`);
  }
}
const sitemap = renderSitemap({ pages: pageManifest, siteUrl, locales: publishedLocales, defaultLocale, buildDate });

const writeIfChanged = (dest, content) => {
  if (fs.existsSync(dest)) {
    const cur = fs.readFileSync(dest);
    const target = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    if (cur.equals(target)) return;
  }
  fs.writeFileSync(dest, content);
};

fs.mkdirSync(path.join(site, 'agents'), { recursive: true });
for (const agent of agents) {
  const dest = path.join(site, `agents/${agent.id}.svg`);
  const src = path.join(root, `desktop/public/${agent.id}.svg`);
  writeIfChanged(dest, fs.readFileSync(src));
}
writeIfChanged(path.join(site, 'icons.svg'), sprite);
writeIfChanged(path.join(site, 'style.css'), fs.readFileSync(path.join(site, 'input.css')));
for (const { page, html } of renderedPages) {
  const dir = path.join(site, page.path.slice(1));
  fs.mkdirSync(dir, { recursive: true });
  // 模板里的空缩进行会留行尾空白，`git diff --check` 会拒收：写盘前统一去掉（对 <pre> 也无损）
  writeIfChanged(path.join(dir, 'index.html'), html.replace(/[ \t]+$/gm, ''));
}
// 构建只写不删会让下线的页面 / 被移除语言的旧页面继续留在 site/ 里被部署
// （_headers 已不再给它们发 Content-Language，页面还会继承别的语言块）。
// 只清理生成的 index.html，静态资源与手工文件一概不碰；清完的空目录一并删掉。
const expectedPages = new Set(renderedPages.map(({ page }) => path.join(site, page.path.slice(1), 'index.html')));
let prunedPages = 0;
const pruneStalePages = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneStalePages(full);
      if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
    } else if (entry.isFile() && entry.name === 'index.html' && !expectedPages.has(full)) {
      fs.rmSync(full);
      prunedPages += 1;
    }
  }
};
pruneStalePages(site);
const notFound = Object.entries(publishedLocales).map(([locale, meta]) => { const t = content[locale]; return `<section lang="${meta.hreflang}"><span class="eyebrow">404 / NOT FOUND</span><h1>${esc(t.notFound)}</h1><p>${esc(t.notFoundText)}</p><a href="${meta.path}" class="primary-button">${esc(t.back)}${icon('arrow-right')}</a></section>`; }).join('');
writeIfChanged(path.join(site, '404.html'), `<!DOCTYPE html><html lang="${publishedLocales.zh.hreflang}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>404 · Watch</title><link rel="stylesheet" href="/style.css"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="any"></head><body class="not-found"><a class="brand" href="/"><img class="brand-mark" src="/watch-mark.svg" alt="" width="30" height="15">Watch</a><main>${notFound}</main></body></html>`);
writeIfChanged(path.join(site, 'sitemap.xml'), sitemap);
function generateLlmsFull({ guides, siteUrl, maintainer, siteDate, packageVersion }) {
  const lines = [
    '# Watch · 值更 (AgentRelay) — Full Context for AI Search & LLMs',
    '',
    `> Canonical Site: ${siteUrl}/ (zh-CN) | ${siteUrl}/en/ (en)`,
    `> Author: ${maintainer.name} (${maintainer.url})`,
    `Version: ${packageVersion}. Generated: ${siteDate}. License: MIT`,
    '',
    '---',
    '',
    '## 1. Core System & Overview',
    '',
    'Watch (Chinese: 值更, also called AgentRelay) is a free, local-only CLI and macOS desktop tool that hands an in-progress AI coding-agent session (conversation history, tool call events, and exact working directory) between Claude Code, OpenAI Codex, OpenCode, Kimi CLI, Pi and Grok CLI when an agent hits account usage limits or gets stuck.',
    '',
    '### Key Safety Constraints',
    '- 100% Local Execution: Watch has no cloud relay, server, or analytics. It reads and writes local disk stores directly.',
    '- Strict CWD Matching: Prevents code edits across different workspaces or Git worktrees.',
    '- Target Writer Guard: Direct writes to Codex compare pre/post content fingerprints on every platform. On macOS only, they also inspect native per-thread writer locks (~/.codex/thread-writer-locks/<id>.lock via lsof) and hold a cooperative lock during the write; Windows and Linux do not have this lock layer, and `watch capabilities` reports it per host platform.',
    '- OpenCode SQLite Isolation: Multi-table writes (the session, message and part tables; session_v2, session_message and session_part on 2.x layouts) execute in one SQLite transaction and roll back on failure; supports WATCH_OPENCODE_DB isolation.',
    '- Tool Call Degradation: Complex proprietary tool call events are downgraded to structured text representations in target agents.',
    '',
    '---',
    '',
    '## 2. Intent-to-Route Decision Matrix',
    '',
    ...decisionMatrix.split('\n'),
    '',
    '---',
    '',
    '## 3. Technical Guides (Full Text & Official Procedures)',
    ''
  ];

  for (const guide of guides.filter((guide) => guide.status === 'published')) {
    const zh = guide.locales.zh;
    const en = guide.locales.en;
    lines.push(`### Guide: ${en.h1} (${zh.h1})`);
    lines.push(`- URL (zh): ${siteUrl}/guides/${zh.slug}/`);
    lines.push(`- URL (en): ${siteUrl}/en/guides/${en.slug}/`);
    lines.push(`- Direct Answer (en): ${en.answer}`);
    lines.push(`- 核心解答 (zh): ${zh.answer}`);
    lines.push('');
    lines.push('#### Procedure Steps:');
    const steps = en.blocks.find((b) => b.type === 'steps');
    if (steps) {
      for (const item of steps.items) {
        lines.push(`1. **${item.title}**: ${item.body}`);
      }
    }
    lines.push('');
    lines.push('#### Frequently Asked Questions:');
    if (en.faq) {
      for (const q of en.faq) {
        lines.push(`- **Q: ${q.question}**`);
        lines.push(`  A: ${q.answer}`);
      }
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n');
}

// 版本、日期由构建注入；两个 AI 阅读入口共用同一份接力路径决策表。
writeIfChanged(path.join(site, 'llms.txt'), llmsText);
writeIfChanged(path.join(site, 'llms-full.txt'), generateLlmsFull({ guides, siteUrl, maintainer, siteDate, packageVersion }));
const headers = fs.readFileSync(path.join(site, '_headers'), 'utf8').split(/\n(?=\/)/).filter((block) => !/^\/[a-z-]+\/\*\n  ! Content-Language/.test(block)).join('\n').trimEnd();
writeIfChanged(path.join(site, '_headers'), `${headers}\n${Object.entries(publishedLocales).filter(([locale]) => publishedLocales[locale].path !== '/').map(([, meta]) => `\n${meta.path}*\n  ! Content-Language\n  Content-Language: ${meta.hreflang}`).join('')}\n`);
console.log(`Generated ${pageManifest.length} canonical pages, sitemap, 404, llms-full.txt, shared CSS, Lucide sprites and provider assets.${prunedPages ? ` Removed ${prunedPages} stale page(s).` : ''}`);

