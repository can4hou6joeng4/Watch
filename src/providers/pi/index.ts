import { execFile } from 'node:child_process';
import { assertCommandSessionId, quoteCommandArg } from '../../core/shell-quote.js';
import { describeDetectFailure, isCommandMissing, resolveCli } from '../../core/platform.js';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SessionLookupFailureError } from '../adapter.js';
import { directoryWriteChecks } from '../directory-preflight.js';
import type { ProviderAdapter } from '../adapter.js';
import { digestFile, type FileDigest } from '../../core/atomic.js';
import { escapeControlChars } from '../../core/display.js';
import {
  describeEmptySessionFile,
  describePathReadFailureReason,
  describeSessionReadFailure,
  isMissingPathError,
  probeSessionReadable,
  readTextHeadDetail,
} from '../../core/read-text.js';
import type { TextHeadDetail } from '../../core/read-text.js';
import { parseJsonObject } from '../../core/jsonl.js';
import type { SessionRef, TokenUsage, UnifiedTurn } from '../../core/types.js';
import { parsePiSession, piZeroTurnProblem } from './parse.js';
import { addPiTreeLine, createPiTreeScan, offPathTotal, piTruncatedNote, planPiTree } from './tree.js';
import { iterateFileLines } from '../../core/read-text.js';
import { encodePiProjectDir, importTurnsToPi, piSessionsLayout, piSessionsRoot } from './build.js';

const execFileAsync = promisify(execFile);

export { encodePiProjectDir, piSessionsRoot };

export async function findLatestPiSession(
  cwd: string,
  sessionsRoot?: string,
): Promise<{ ref: SessionRef; updatedAt: number } | null> {
  const all = await listPiSessions(cwd, sessionsRoot);
  return all[0] ?? null;
}

export async function listPiSessions(
  cwd: string,
  sessionsRoot?: string,
): Promise<{ ref: SessionRef; updatedAt: number; preview?: string; previewError?: string }[]> {
  // 注入的根只用于测试 / 调用方，保持项目分组；真实根跟随环境变量、项目设置或默认目录。
  const layout = sessionsRoot === undefined
    ? piSessionsLayout(cwd)
    : { root: sessionsRoot, flat: false, source: 'default' as const };
  const root = layout.root;
  const names = new Set([encodePiProjectDir(cwd)]);
  // 旧 Watch 在 POSIX 上可能写出含冒号或反斜杠的目录；继续读取，不移动或重写旧文件。
  // Windows 不扫描旧编码：这些字符会变成非法目录名或额外路径层级。
  if (process.platform !== 'win32') names.add(`--${cwd.replace(/^\//, '').replaceAll('/', '-')}--`);
  const custom = layout.flat;
  const items = custom ? await listPiSessionDirectory(cwd, root, true) : [];
  // 旧 Watch 曾在自定义目录下再拼项目名；保留只读兼容，原生平铺文件优先。
  const seen = new Set(items.map((item) => item.ref.sessionId));
  for (const name of names) {
    for (const item of await listPiSessionDirectory(cwd, path.join(root, name))) {
      if (!seen.has(item.ref.sessionId)) {
        seen.add(item.ref.sessionId);
        items.push(item);
      }
    }
  }
  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}

async function listPiSessionDirectory(
  cwd: string,
  dir: string,
  filterCwd = false,
): Promise<{ ref: SessionRef; updatedAt: number; previewError?: string }[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 这个 cwd 没聊过 = 目录不存在；读不出来要抛出，让 sessions / recent / doctor 披露，
    // 否则权限或路径出错会被讲成「这个目录没聊过」
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw new Error(
      `无法读取 Pi 会话目录 ${escapeControlChars(dir)}：${describePathReadFailureReason(error)}`,
    );
  }
  const items: { ref: SessionRef; updatedAt: number; previewError?: string }[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue;
    const filePath = path.join(dir, entry);
    try {
      const st = await stat(filePath);
      if (!st.isFile()) continue;
      if (filterCwd) {
        const detail = await piSessionCwdDetail(filePath);
        if (!detail.cwd) {
          throw new Error(`无法确认 Pi 会话文件 ${escapeControlChars(filePath)} 的工作目录：${detail.error ?? '原因未知'}；自定义目录可能由多个项目共享，本次列表不完整`);
        }
        if (!path.isAbsolute(detail.cwd)) {
          throw new Error(`Pi 会话文件 ${escapeControlChars(filePath)} 的工作目录不是绝对路径：${escapeControlChars(detail.cwd)}；无法确认它属于哪个项目，本次列表不完整`);
        }
        if (path.resolve(detail.cwd) !== path.resolve(cwd)) continue;
      }
      const sessionId = sessionIdFromName(entry);
      // 项目分组列表无需读内容；0 字节与「文件在、但读不出来」仍要披露，不能被算作健康会话。
      // `stat` 成功不代表读得出来（`chmod 000` 照常返回），所以判据用与 open / switch 共用的
      // `probeSessionReadable()`（open + fstat，不读内容）；共享自定义目录已在上方读头部确认归属，
      // 那里的读失败会先报无法确认 cwd。
      const previewError = (await probeSessionReadable(filePath)) ?? undefined;
      items.push({
        ref: { provider: 'pi', sessionId, filePath, cwd },
        updatedAt: st.mtimeMs,
        ...(previewError ? { previewError } : {}),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 列目录到取状态之间被删掉算正常；其余读不出来不能静默跳过——列表因此不完整
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw new Error(
        `无法读取 Pi 会话文件状态 ${escapeControlChars(filePath)}：${describePathReadFailureReason(error)}`,
      );
    }
  }
  return items;
}

function sessionIdFromName(name: string): string {
  const base = name.replace(/\.jsonl$/i, '');
  // 文件名是 `<ISO 时间戳>_<sessionId>`，时间戳段不含下划线：必须按第一个下划线切。
  // 用 lastIndexOf 会把含下划线的 sessionId（adopt --session 可绑定任意 id）截断成尾巴，
  // 列表去重与 findById 后缀匹配因此互相矛盾（`a_b` 与 `b` 被当成同一条）。
  const us = base.indexOf('_');
  return us >= 0 ? base.slice(us + 1) : base;
}

/** Pi 的 cwd 写在首条 `type: "session"` 记录里，通常在前几 KB；会话文件本机实测最大 62 MB，
 * 只读头部既避开 V8 字符串上限，也不为取一个字段读整份。
 * `error` 区分「文件读不出来」「文件里确实没有 cwd」与「只查了头部窗口」——反查时前者不能说成「会话不存在」。 */
async function piSessionCwdDetail(filePath: string): Promise<{ cwd: string | null; error?: string }> {
  let head: TextHeadDetail;
  try {
    head = await readTextHeadDetail(filePath, PI_CWD_HEAD_BYTES);
  } catch (error) {
    return { cwd: null, error: describePathReadFailureReason(error) };
  }
  // 只有真读到 0 字节才是「内容已丢失」；非空却解不出字符是另一档（与 claude 第一百一十五轮同口径）
  if (head.bytesRead === 0) return { cwd: null, error: describeEmptySessionFile(filePath) };
  if (head.text.length === 0) {
    return {
      cwd: null,
      error:
        `会话文件不是可解码的 UTF-8 文本（已读到 ${head.bytesRead} 字节，解不出任何字符，` +
        `不是 0 字节）：${escapeControlChars(filePath)}`,
    };
  }
  const segments = head.text.split('\n');
  const completeLines = head.text.endsWith('\n') || head.truncated ? segments.slice(0, -1) : segments;
  for (const line of completeLines) {
    if (!line.trim()) continue;
    // 顶层 null / 数组 / 标量是合法 JSON 但不是记录：以前直接读 `rec.cwd`（null 抛 TypeError），
    // 或遇到 `[]` / `42` 就 break，把其后的 session 头一起跳过——改为只认对象记录，
    // 首个对象仍按「首条可解析记录」语义处理。
    const rec = parseJsonObject(line);
    if (!rec) continue;
    if (typeof rec.cwd === 'string' && rec.cwd) return { cwd: rec.cwd };
    // 首条可解析记录没有 cwd：整份已读到时这是确定的结论
    return head.truncated
      ? {
          cwd: null,
          error:
            `首条可解析记录里没有 cwd 字段（只查了文件头部 ${formatKiB(head.bytesRead)}），` +
            '文件更大，窗口之外还有内容',
        }
      : { cwd: null, error: '首条可解析记录里没有 cwd 字段' };
  }
  return head.truncated
    ? {
        cwd: null,
        error:
          `文件头部 ${formatKiB(head.bytesRead)} 里没有完整的一行可解析记录（首条记录就超过读取窗口）；` +
          '文件更大，窗口之外还有内容',
      }
    : { cwd: null, error: '首条可解析记录里没有 cwd 字段' };
}

/** Pi cwd 探测的头部窗口。首条 session 记录通常在前几 KB。 */
const PI_CWD_HEAD_BYTES = 64 * 1024;

/** 诊断文案里的窗口大小（恰好 64 KiB 时显示 64 KB，不显示 65536 字节） */
function formatKiB(bytes: number): string {
  return bytes % 1024 === 0 ? `${bytes / 1024} KB` : `${bytes} 字节`;
}

/** 按原生 session id 全局反查 Pi 会话：扫各 cwd 目录匹配 `<timestamp>_<id>.jsonl`，cwd 从文件头读；sessionsRoot 可注入 */
export async function findPiSessionById(
  sessionId: string,
  sessionsRoot?: string,
): Promise<{ ref: SessionRef; updatedAt: number } | null> {
  // 全局反查没有 cwd：只看全局设置与默认目录；项目级 sessionDir 覆盖无法被发现（已知边界）。
  let layout: ReturnType<typeof piSessionsLayout>;
  try {
    layout = sessionsRoot === undefined
      ? piSessionsLayout()
      : { root: sessionsRoot, flat: false, source: 'default' };
  } catch (error) {
    throw new SessionLookupFailureError(
      'incomplete',
      `无法确认 Pi 会话目录：${describePathReadFailureReason(error)}`,
    );
  }
  const root = layout.root;
  let dirs: string[];
  try {
    dirs = await readdir(root);
  } catch (error) {
    // 根目录不存在 = 这台机器没用过 Pi，按「没有这个会话」处理；
    // 其余（权限 / I/O）读不出来照常抛，原因交给 resolveById 的 diagnostics
    if (isMissingPathError(error)) return null;
    throw new SessionLookupFailureError(
      'incomplete',
      `无法列出 Pi 会话目录 ${escapeControlChars(root)}：${describePathReadFailureReason(error)}`,
    );
  }
  const unreadable: string[] = [];
  const foundButUnreadable: string[] = [];
  const custom = layout.flat;
  const scanDirs = custom ? ['', ...dirs] : dirs;
  for (const dir of scanDirs) {
    let files: string[];
    try {
      files = dir === '' ? dirs : await readdir(path.join(root, dir));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        unreadable.push(`${escapeControlChars(path.join(root, dir))}（${describePathReadFailureReason(error)}）`);
      }
      continue;
    }
    // 与列表同一解析（第一个下划线之后才是 id）：只按 `_${sessionId}` 后缀匹配会让
    // id `b` 命中文件 `..._a_b.jsonl`（真实 id 是 `a_b`），与列表给出的 id 不一致。
    const hit = files.find((f) => f.endsWith('.jsonl') && sessionIdFromName(f) === sessionId);
    if (!hit) continue;
    const filePath = path.join(root, dir, hit);
    let st;
    try {
      st = await stat(filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        unreadable.push(`${escapeControlChars(filePath)}（${describePathReadFailureReason(error)}）`);
      }
      continue;
    }
    if (!st.isFile()) {
      foundButUnreadable.push(`${escapeControlChars(filePath)}（现在不是普通文件）`);
      continue;
    }
    const { cwd, error } = await piSessionCwdDetail(filePath);
    if (cwd && (!custom || path.isAbsolute(cwd))) return { ref: { provider: 'pi', sessionId, filePath, cwd }, updatedAt: st.mtimeMs };
    // 文件确实在，只是读不出 cwd：结论不能是「会话不存在」
    foundButUnreadable.push(`${escapeControlChars(filePath)}（${cwd ? '工作目录不是绝对路径' : error ?? '原因未知'}）`);
  }
  if (foundButUnreadable.length) {
    throw new SessionLookupFailureError(
      'found-unreadable',
      `找到会话文件 ${escapeControlChars(foundButUnreadable[0])}，但读不出它的工作目录，无法确认会话 ${escapeControlChars(sessionId)}`,
    );
  }
  if (unreadable.length) {
    throw new SessionLookupFailureError(
      'incomplete',
      `在 ${escapeControlChars(root)} 下没找到会话 ${escapeControlChars(sessionId)}，但有 ${unreadable.length} 个位置读不出来，无法确认它是否存在：${escapeControlChars(unreadable[0])}`,
    );
  }
  return null;
}

/**
 * 信息层：链上这条 pi 会话一共用了多少 token。
 *
 * 口径刻意与搬运层复用同一个 `parsePiSession()`，而不是直接累加每条 assistant 消息的
 * `message.usage`：
 * ① `readPiUsage()` 已按 pi 自己的口径把缓存两块加回输入（`input + cacheRead + cacheWrite`，
 *    `cacheWrite1h` 是 `cacheWrite` 的子集不重复加），两条路径共用一份折算，不会再分叉；
 * ② `importTurnsToPi()` 在带工具的轮次里把**同一份** usage 写在两条 assistant 消息上
 *    （tool-call 一条、final text 一条，pi TUI footer 要求每条都带），直接按消息累加会翻倍，
 *    而 parse 已把它们合并成一个 turn、用量只留一份；
 * ③ 0/0 占位在 `readPiUsage()` 里已被丢弃，不会把「源侧没有用量」算成真实 0 token。
 *
 * 已知边界：原生一轮里发生多次 API 调用时，parse 的合并规则取**最后一次调用**的用量
 * （与 claude 的 parse 一致，见 `parse.ts` 的注释），这里同样如此。宁可少算，也不用
 * 「usage 完全相同就当成重复」这种启发式去猜——真正的多次调用可以有任意数值。
 * 这样信息层与搬运层始终是同一份数字：`watch usage` 说用了多少，转出去就是多少。
 *
 * 没有 assistant usage 时返回 null（表示「原生没有用量记录」），读不出来照常抛出——
 * 与另外五家 `sessionUsage` 的约定一致，`chainUsage()` 会据此区分 `totalMissingUsage`
 * 与读取失败。
 */
async function piSessionUsage(ref: SessionRef): Promise<TokenUsage | null> {
  let turns: UnifiedTurn[];
  try {
    turns = await parsePiSession(ref);
  } catch (error) {
    // 读不出来不等于「原生没有 usage 字段」：按会话文件的口径翻成中文再抛，交给 chainUsage / open 披露
    throw new Error(describeSessionReadFailure(ref.filePath, error));
  }
  let inputTokens = 0;
  let outputTokens = 0;
  let saw = false;
  for (const turn of turns) {
    if (!turn.usage) continue;
    saw = true;
    inputTokens += turn.usage.inputTokens;
    outputTokens += turn.usage.outputTokens;
  }
  return saw ? { inputTokens, outputTokens } : null;
}

/**
 * 第 676 轮：`parse()` 只投影当前叶路径，被 `/tree` 回退掉的旁支不在 `turns` 里。
 * 用量合计与零增量整份重写都按 `turns` 走，等于把旁支当不存在——这里显式报出它们的规模。
 * 读取失败不返回 null（那会被当成「没有旁支」），而是给出「无法核对」的说明。
 */
async function piRecordsOutsideView(
  ref: SessionRef,
): Promise<{ count: number; summary: string } | null> {
  const scan = createPiTreeScan();
  try {
    for await (const line of iterateFileLines(ref.filePath)) addPiTreeLine(scan, line);
  } catch (error) {
    return {
      count: 0,
      summary: `无法核对 Pi 会话文件里当前分支之外的记录（${describeSessionReadFailure(ref.filePath, error)}），合计与重写可能只覆盖当前分支`,
    };
  }
  const plan = planPiTree(scan);
  if (plan.kind !== 'tree') return null;
  const total = offPathTotal(plan.offPath);
  if (total === 0) return null;
  const detail = [
    plan.offPath.messages ? `消息 ${plan.offPath.messages} 条` : '',
    plan.offPath.summaries ? `摘要 ${plan.offPath.summaries} 条` : '',
    plan.offPath.context ? `上下文 ${plan.offPath.context} 条` : '',
    plan.offPath.other ? `其它 ${plan.offPath.other} 条` : '',
  ]
    .filter(Boolean)
    .join('、');
  return {
    count: total,
    summary: plan.truncated
      ? // 第 679 轮：回溯中断时 offPath 里混有无法确认归属的记录（可能是被截断的祖先），
        // 不能讲成「当前分支之外」的干净旁支——usage / open 会原样引用这句。
        `Pi 会话文件里有 ${total} 条记录不在已确认的当前路径上（${detail}），用量合计与整份重写都不会覆盖它们；${piTruncatedNote(plan.truncated)}`
      : `Pi 当前分支之外还有 ${total} 条记录（${detail}），用量合计与整份重写都不会覆盖它们`,
  };
}

export const piAdapter: ProviderAdapter = {
  id: 'pi',
  displayName: 'Pi',
  toolFailureSupport: 'assistant',
  // 预检 / doctor 有 cwd 时读取项目设置；没有 cwd 时只看全局设置与默认目录。
  ...directoryWriteChecks('pi', (cwd) => piSessionsLayout(cwd).root),

  async detect(): Promise<boolean> {
    try {
      await execFileAsync(resolveCli('pi'), ['--version'], { timeout: 10_000 });
      return true;
    } catch (error) {
      if (isCommandMissing(error)) return false;
      throw new Error(describeDetectFailure('pi', error));
    }
  },

  parse: parsePiSession,
  importTurns: (turns, cwd, into, opts) => importTurnsToPi(turns, cwd, into, opts),

  contentFingerprint(ref: SessionRef): Promise<FileDigest | null> {
    return digestFile(ref.filePath);
  },
  findLatestSession: findLatestPiSession,
  listSessions: (cwd) => listPiSessions(cwd),
  sessionUsage: piSessionUsage,
  // 第 676 轮：叶路径投影后，0 轮可能只是「内容都在旁支上」——不能当合法空会话。
  zeroTurnProblem: piZeroTurnProblem,
  // 用量合计与零增量整份重写按 parse 的视图走；旁支记录必须显式披露，不能当不存在。
  nativeRecordsOutsideView: piRecordsOutsideView,

  /** nezha 式启动：预写一条占位 user 消息，让 `pi --session <id>` 进 PTY 后能直接交互 */
  async createEmptySession(cwd: string): Promise<SessionRef> {
    const turn: import('../../core/types.js').UnifiedTurn = {
      role: 'user',
      text: '我们开始吧。',
      timestamp: new Date().toISOString(),
    };
    return importTurnsToPi([turn], cwd);
  },

  async start(): Promise<never> {
    throw new Error('pi 仅支持 TUI resume，请用 watch switch pi');
  },
  async send(): Promise<never> {
    throw new Error('pi 仅支持 TUI resume，请用 watch switch pi');
  },

  resumeCommand(ref: SessionRef, windows?: boolean): string {
    assertCommandSessionId(ref.sessionId);
    return `pi --session ${quoteCommandArg(ref.sessionId, windows)}`;
  },

  findById: findPiSessionById,
};
