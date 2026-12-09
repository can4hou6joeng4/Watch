#!/usr/bin/env node
/**
 * 语言包完整性核对（只读）。
 *
 * 默认构建遇到缺文件或缺键的默认语言时停止，预览模式可以跳过它们。
 * 这个脚本列出缺失的默认语言包、各语言包缺少的英文源串和已经没有对应源串的孤儿键。
 *
 * 不做翻译，也不改文件。全部齐全时 exit 0；任一语言包不齐全时 exit 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { content, defaultLocaleList, locales } from './lib/site-content.mjs';
import { guides } from './lib/site-guides.mjs';
import { collectEnglishStrings, guideDateIssues, guideVersionHistoryIssues, localeGaps, localeTokenIssues } from './lib/site-locales-status.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localeDir = path.join(root, 'scripts/lib/site-locales');
const sampleLimit = Number(process.env.LOCALE_SAMPLE_LIMIT ?? 5);
const english = collectEnglishStrings(content.en, guides);
const versionHistory = guideVersionHistoryIssues(guides);
if (versionHistory.length) {
  console.log(`指南正文含 ${versionHistory.length} 处 v0.1.x 版本流水：逐版本说明只进 Releases。`);
  for (const issue of versionHistory.slice(0, sampleLimit)) {
    console.log(`  ⚠ ${issue.guide}/${issue.locale} ${issue.token} ← ${JSON.stringify(issue.text.slice(0, 90))}`);
  }
}
const guideDates = guideDateIssues(guides);
if (guideDates.length) {
  console.log(`${guideDates.length} 处指南来源核对日期晚于 modified：页面会印出互相矛盾的日期。`);
  for (const issue of guideDates.slice(0, sampleLimit)) {
    console.log(`  ⚠ ${issue.guide}/${issue.locale} accessed ${issue.accessed} > modified ${issue.modified}`);
  }
}

const files = fs.readdirSync(localeDir).filter((name) => name.endsWith('.json')).sort();
const present = new Set(files.map((name) => name.slice(0, -'.json'.length)));
let incomplete = 0;
let tokenProblem = 0;
for (const file of files) {
  const locale = file.slice(0, -'.json'.length);
  const dictionary = JSON.parse(fs.readFileSync(path.join(localeDir, file), 'utf8'));
  const { missing, orphans, byGuide } = localeGaps(dictionary, english);
  const tokenIssues = localeTokenIssues(dictionary);
  if (tokenIssues.length) tokenProblem += 1;
  const status = missing.length || tokenIssues.length ? 'INCOMPLETE' : 'ok';
  if (missing.length) incomplete += 1;
  console.log(`${locale}: ${status} 源串 ${english.strings.size} · 缺 ${missing.length} · 孤儿键 ${orphans.length} · 记号 ${tokenIssues.length}`);
  for (const [owner, count] of byGuide) console.log(`  缺 ${count} 条 ← ${owner}`);
  for (const text of missing.slice(0, sampleLimit)) console.log(`  · ${JSON.stringify(text.slice(0, 90))}`);
  for (const key of orphans.slice(0, sampleLimit)) console.log(`  ! 孤儿 ${JSON.stringify(key.slice(0, 90))}`);
  for (const issue of tokenIssues.slice(0, sampleLimit)) console.log(`  ⚠ 记号${issue.kind === 'missing' ? '消失' : '多出'} ${JSON.stringify(issue.token)} ← ${JSON.stringify(issue.source.slice(0, 90))}`);
}

// 手写稿（zh / en）没有 JSON 语言包：它们的内容直接写在 site-content.mjs 与 site-guides.mjs 里。
const handWritten = new Set(['zh', 'en']);
const missingPacks = defaultLocaleList.filter((locale) => !handWritten.has(locale) && !present.has(locale));
if (missingPacks.length) {
  console.log(`\n缺少默认发布语言的语言包：${missingPacks.join('、')}。请恢复对应的 JSON 文件后再构建。`);
}

// 已登记到 locales 但既没有语言包、也不在默认清单里的语言：构建时整轮跳过，这里明确列出来，
// 避免「注册表里有、站点上没有」这种状态只存在于构建日志里。
const registeredOnly = Object.keys(locales).filter(
  (locale) => !handWritten.has(locale) && !defaultLocaleList.includes(locale) && !present.has(locale)
);
if (registeredOnly.length) {
  console.log(`\n已登记但未发布：${registeredOnly.join('、')}（无语言包，构建时跳过；补齐后可加入 defaultLocaleList）。`);
}

const dormant = [...present].filter((locale) => !defaultLocaleList.includes(locale));
if (dormant.length) {
  console.log(`\n有语言包但未加入默认清单：${dormant.join('、')}（默认构建不包含，WATCH_ALL_LOCALES=1 时才纳入判定）。`);
}

if (incomplete) {
  console.log(`\n${incomplete} 个语言包缺键：WATCH_ALL_LOCALES=1 的构建会跳过它们并打印同样的缺口数；默认清单里的语言缺键会让 site:build 直接失败。`);
}
if (tokenProblem) {
  console.log(`\n${tokenProblem} 个语言包有记号差异：默认清单里的语言会让 site:build 直接失败，其余语言只在构建日志里警告。`);
}
if (versionHistory.length) {
  console.log(`\n${versionHistory.length} 处指南版本流水会让站点正文随发版陈旧：改成当前行为描述，版本历史只进 Releases。`);
}
if (guideDates.length) {
  console.log(`\n${guideDates.length} 处来源核对日期晚于指南 modified：核对来源后同步更新 modified。`);
}
if (missingPacks.length || incomplete || tokenProblem || versionHistory.length || guideDates.length) process.exit(1);
console.log(`\n全部 ${files.length} 个语言包与英文源一致。`);