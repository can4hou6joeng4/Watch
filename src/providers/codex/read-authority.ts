import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { escapeControlChars } from '../../core/display.js';
import { describePathReadFailureReason, isMissingPathError } from '../../core/read-text.js';
import type { SessionRef } from '../../core/types.js';
import { codexDir, newestRolloutForThread, parseRolloutFileName, rolloutFilesForThread } from './build.js';
import { codexHomeForSessionFile } from './home.js';
import {
  lookupCodexStateThread,
  readCodexRolloutMetaSummary,
  type CodexStateThreadLookup,
  type CodexStateThreadRow,
  type CodexStateThreadsLookup,
} from './write-authority.js';

/**
 * Codex 读取侧的原生权威（第 675 轮）。
 *
 * 第 673 轮只在写入前核对 `state_*.sqlite` 的 `threads.rollout_path`。读取侧仍按记录的
 * filePath 或文件名顺序选 rollout：`thread/revert` 之后旧分片还在、还能解析，于是
 * `switch` 会把已回退掉的历史当成当前内容交接，`usage` / `status` / `open` / `prompt`
 * 也停在旧分片。这里按原生 resume 的顺序做同一个只读判定：
 *
 * - 状态库行有有效 `rollout_path`（绝对路径，或按 CODEX_HOME 解析）→ 用它；
 * - 没有状态库 / 没有这一行 → 按原生文件名顺序（时间戳 → rollout id）回退；
 * - 状态库读不出来、schema 不认识、行指向坏文件 → 保留现有选择；只有同 thread 多份
 *   rollout（存在歧义）时才披露「无法核对」。
 *
 * 读取永不因状态库失败而阻断；只有「明确指向另一份」才改读并披露。探测全程只读，
 * 不写任何文件、不启动原生客户端；`-shm` / `-wal` 由 `withReadOnlySqlite` 清理。
 */

export type CodexReadTargetDecision = {
  /** 本次应读取的 rollout 路径。 */
  filePath: string;
  /** 换到另一份文件的正面依据（状态库行或文件名顺序）；缺省表示保持记录路径。 */
  basis?: string;
  /** 无法核对、且同 thread 有多份 rollout：读取仍继续，但内容可能不是原生当前状态。 */
  ambiguous?: { reason: string; siblingCount?: number };
};

export type CodexResolvedRecordedRef = {
  ref: SessionRef;
  superseded?: { recordedFilePath: string; resolvedFilePath: string; basis: string };
  /** 改读另一份文件时的完整说明（进 warnings）。 */
  warning?: string;
  /** 无法核对、仍按记录路径读取时的完整说明（进 warnings）。 */
  degraded?: string;
};

function normalizeHistoryMode(raw: string | null): 'legacy' | 'paginated' | 'unknown' {
  if (raw === 'paginated') return 'paginated';
  if (raw === undefined || raw === null || raw === 'legacy') return 'legacy';
  return 'unknown';
}

async function pathKey(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function withoutZst(filePath: string): string {
  return filePath.endsWith('.jsonl.zst') ? filePath.slice(0, -'.zst'.length) : filePath;
}

/**
 * 两份路径是否指向同一份 rollout。明文与同名 `.jsonl.zst` 是同一份 rollout 的两种形态
 *（原生 `existing_rollout_path()` 也这样看）：记录指向哪一份就按哪一份读——`.zst` 仍在时
 * 不得改读同名明文（第 623 / 636 轮的只读边界），`.zst` 不在时的展开由链层的
 * `expandedCompressedSibling()` 处理。
 */
async function sameRolloutPath(a: string, b: string): Promise<boolean> {
  if ((await pathKey(a)) === (await pathKey(b))) return true;
  return (await pathKey(withoutZst(a))) === (await pathKey(withoutZst(b)));
}

async function regularFile(filePath: string): Promise<boolean> {
  try {
    // 读取侧跟随符号链接（与原生 open 一致）；FIFO / 设备文件 / 目录仍会被 isFile 拒绝。
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * 状态库行指向压缩副本、但同名明文已重新展开时优先明文（原生 `existing_rollout_path()` 的顺序）。
 * 调用方用 `sameRolloutPath()` 比较：记录本身仍指向同一份 rollout 的 `.zst` 时不会因此改读明文
 *（第 636 轮的只读边界）。
 */
async function preferPlainSibling(filePath: string): Promise<string> {
  if (!filePath.endsWith('.jsonl.zst')) return filePath;
  const plain = filePath.slice(0, -'.zst'.length);
  return (await regularFile(plain)) ? plain : filePath;
}

type RowResolution = { ok: true; filePath: string } | { ok: false; reason: string };

/** 状态库行指向的路径现在是什么状态：不存在 / 不是普通文件 / 读不出来要分开说。
 * 全部按「不存在或不是普通文件」会把 EACCES 讲成被删，下一步还会误指去修状态库。 */
async function inspectStateRowPath(filePath: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? { ok: true } : { ok: false, reason: '不是普通文件（被目录或设备文件占住了？）' };
  } catch (error) {
    if (isMissingPathError(error)) return { ok: false, reason: '已不存在' };
    return { ok: false, reason: `读不出来（${describePathReadFailureReason(error)}）` };
  }
}

/** 把状态库行解析成可读取的 rollout：路径解析、普通文件、首行 session_meta 归属校验。 */
async function resolveStateRowPath(
  home: string,
  threadId: string,
  row: CodexStateThreadRow,
): Promise<RowResolution> {
  const raw = row.rolloutPath;
  if (!raw) return { ok: false, reason: '状态库这一行没有 rollout_path' };
  const rowPath = path.isAbsolute(raw) ? raw : path.resolve(home, raw);
  const inspected = await inspectStateRowPath(rowPath);
  if (!inspected.ok) {
    return {
      ok: false,
      reason: `状态库指向的 rollout ${escapeControlChars(rowPath)} ${inspected.reason}`,
    };
  }
  const meta = await readCodexRolloutMetaSummary(rowPath);
  if (!meta.ok) {
    return { ok: false, reason: `状态库指向的 rollout ${escapeControlChars(rowPath)} 读不出来（${meta.reason}）` };
  }
  if (meta.sessionId !== null && meta.sessionId !== threadId) {
    return {
      ok: false,
      reason: `状态库指向的 rollout ${escapeControlChars(rowPath)} 的 session_meta.id 与线程 id 不一致`,
    };
  }
  return { ok: true, filePath: await preferPlainSibling(rowPath) };
}

/** 同 thread 的 rollout 文件（旧 → 新），扫描失败时返回原因。
 *
 * 必须把 `compressed` 数组传进去（与写入侧第 673 轮同一口径）：Codex 会把闲置线程
 * 压成 `.jsonl.zst` 并删掉明文，漏传时 `newestRolloutForThread()` 在残缺集合里
 * 选“最新”，会把记录从当前 `.zst` 反向改读到旧明文；坏状态库的歧义计数也会少掉
 * 压缩副本（第 675 轮复核）。 */
async function siblingsForThread(
  home: string,
  threadId: string,
): Promise<{ paths: string[]; error?: string }> {
  const errors: string[] = [];
  try {
    const compressed: string[] = [];
    const paths = await rolloutFilesForThread(path.join(home, 'sessions'), threadId, errors, compressed);
    return { paths, ...(errors.length ? { error: errors[0] } : {}) };
  } catch (error) {
    return { paths: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function lookupFailureReason(lookup: Exclude<CodexStateThreadLookup, { kind: 'row' } | { kind: 'no-row' | 'no-db' }>): string {
  return lookup.kind === 'unsupported'
    ? `原生状态库 ${escapeControlChars(lookup.dbPath)} 不支持读取（${lookup.reason}）`
    : lookup.dbPath
      ? `原生状态库 ${escapeControlChars(lookup.dbPath)} 读不出来（${lookup.reason}）`
      : `原生状态库读不出来（${lookup.reason}）`;
}

function batchLookupForThread(
  batch: CodexStateThreadsLookup,
  threadId: string,
): CodexStateThreadLookup {
  switch (batch.kind) {
    case 'rows': {
      const row = batch.rows.get(threadId);
      return row ? { kind: 'row', dbPath: batch.dbPath, row } : { kind: 'no-row', dbPath: batch.dbPath };
    }
    case 'no-db':
      return { kind: 'no-db' };
    case 'unsupported':
    case 'error':
      return batch;
  }
}

/**
 * 列表 / 反查用：`filenamePick` 已经是按原生文件名规则选出的那一份，这里只判断
 * 状态库是否明确指向另一份当前 rollout。不做额外的全盘扫描。
 */
export async function resolveCodexCurrentRollout(
  home: string,
  threadId: string,
  filenamePick: string,
  lookup: CodexStateThreadLookup,
  siblingCount?: number,
): Promise<CodexReadTargetDecision> {
  if (lookup.kind === 'row') {
    const resolved = await resolveStateRowPath(home, threadId, lookup.row);
    if (resolved.ok) {
      if (await sameRolloutPath(resolved.filePath, filenamePick)) {
        return { filePath: filenamePick };
      }
      return {
        filePath: resolved.filePath,
        basis: `状态库 ${escapeControlChars(lookup.dbPath)} 的 threads.rollout_path`,
      };
    }
    // 调用方没给份数（按 id 反查的路径）时，只在状态库行不可用这一档补扫一次：
    // 否则「同 thread 有 2 份却静默按文件名读」就漏掉了降级披露。
    const count = siblingCount ?? (await siblingsForThread(home, threadId)).paths.length;
    if (normalizeHistoryMode(lookup.row.historyMode) === 'paginated' || count > 1) {
      return {
        filePath: filenamePick,
        ambiguous: { reason: resolved.reason, siblingCount: count },
      };
    }
    return { filePath: filenamePick };
  }
  if (lookup.kind === 'unsupported' || lookup.kind === 'error') {
    const count = siblingCount ?? (await siblingsForThread(home, threadId)).paths.length;
    if (count > 1) {
      return {
        filePath: filenamePick,
        ambiguous: { reason: lookupFailureReason(lookup), siblingCount: count },
      };
    }
  }
  return { filePath: filenamePick };
}

/**
 * 链记录 / 映射记录用：`recordedPath` 可能是一份旧分片，需要按原生规则重新选。
 *
 * - 状态库行有效且指向另一份 → 改读并给 `superseded` + `warning`；
 * - 没有状态库 / 没有这一行 → 按文件名顺序回退，选中的不是记录路径时同样改读并披露依据；
 * - 状态库不可读 / 行不可用 → 保留记录路径；同 thread 多份时给 `degraded`。
 */
export async function resolveCodexRecordedRef(
  ref: SessionRef,
): Promise<CodexResolvedRecordedRef | undefined> {
  const parts = parseRolloutFileName(ref.filePath);
  if (!parts || parts.threadId !== ref.sessionId) return undefined;
  // 记录文件本身不见了是「被改名 / 移动」这一档，不是「同一线程有更新的 rollout 取代了它」：
  // 链层（`resolveMovedSessionRef`）要按 id 反查并区分归档目录、压缩副本与无法确认，
  // 这些语义这里给不了。只裁决「记录文件还在、但原生当前已不是它」这一种情形。
  if (!(await regularFile(ref.filePath))) return undefined;
  const home = codexHomeForSessionFile(ref.filePath) ?? codexDir();
  const lookup = await lookupCodexStateThread(home, parts.threadId);

  const superseded = (resolvedFilePath: string, basis: string): CodexResolvedRecordedRef => ({
    ref: { ...ref, filePath: resolvedFilePath },
    superseded: { recordedFilePath: ref.filePath, resolvedFilePath, basis },
    warning:
      `Codex 会话 ${escapeControlChars(ref.sessionId)} 的记录路径已被同一线程的更新 rollout 取代` +
      `（记录：${escapeControlChars(ref.filePath)}；原生当前：${escapeControlChars(resolvedFilePath)}；依据：${basis}）：` +
      '本次按原生当前 rollout 读取；链记录若仍指向旧路径，可用 ' +
      `watch adopt codex --session ${escapeControlChars(ref.sessionId)} 改指` +
      '（作为来源的下一次 switch 会按原生当前 rollout 抽取并改指；作为写入目标前必须先 adopt 重新绑定）',
  });

  const degraded = (reason: string, siblingCount?: number): CodexResolvedRecordedRef => ({
    ref,
    degraded:
      `无法核对 Codex 会话 ${escapeControlChars(ref.sessionId)} 当前由哪一份 rollout 承载（${reason}` +
      `${siblingCount !== undefined ? `；同一线程有 ${siblingCount} 份 rollout` : ''}）：` +
      `本次仍按记录路径 ${escapeControlChars(ref.filePath)} 读取，内容可能不是原生当前状态——` +
      '先在 Codex 里打开该会话确认，或修复原生状态库 state_*.sqlite 后重试',
  });

  if (lookup.kind === 'row') {
    const resolved = await resolveStateRowPath(home, parts.threadId, lookup.row);
    if (resolved.ok) {
      if (await sameRolloutPath(resolved.filePath, ref.filePath)) return undefined;
      return superseded(
        resolved.filePath,
        `状态库 ${escapeControlChars(lookup.dbPath)} 的 threads.rollout_path`,
      );
    }
    const declared = normalizeHistoryMode(lookup.row.historyMode);
    if (declared === 'paginated') {
      const siblings = await siblingsForThread(home, parts.threadId);
      const reason = siblings.error
        ? `${resolved.reason}；按文件名核对时又读不出来（${siblings.error}）`
        : resolved.reason;
      return degraded(reason, siblings.paths.length > 1 ? siblings.paths.length : undefined);
    }
    // legacy / unknown：原生按文件系统回退。行不可用时按文件名顺序重新选。
    const siblings = await siblingsForThread(home, parts.threadId);
    if (siblings.error) return degraded(`${resolved.reason}；按文件名回退时又读不出来（${siblings.error}）`);
    const newest = newestRolloutForThread(siblings.paths, parts.threadId);
    if (!newest) return degraded(resolved.reason);
    if (await sameRolloutPath(newest, ref.filePath)) return undefined;
    return superseded(newest, `文件名顺序（${resolved.reason}，时间戳 → rollout id）`);
  }

  if (lookup.kind === 'no-db' || lookup.kind === 'no-row') {
    const siblings = await siblingsForThread(home, parts.threadId);
    if (siblings.error) return degraded(siblings.error);
    const newest = newestRolloutForThread(siblings.paths, parts.threadId);
    if (!newest || (await sameRolloutPath(newest, ref.filePath))) return undefined;
    return superseded(
      newest,
      `文件名顺序（${lookup.kind === 'no-db' ? '没有状态库' : '状态库没有这条线程'}，时间戳 → rollout id）`,
    );
  }

  // unsupported / error：读取不阻断；同 thread 有多份时才披露歧义。
  const siblings = await siblingsForThread(home, parts.threadId);
  const count = siblings.paths.length;
  if (siblings.error) {
    return degraded(`${lookupFailureReason(lookup)}；并按文件名核对时读不出来（${siblings.error}）`);
  }
  if (count > 1) return degraded(lookupFailureReason(lookup), count);
  return undefined;
}

export { batchLookupForThread };
