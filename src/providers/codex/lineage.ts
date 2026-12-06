import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { clipCodePoints, escapeControlChars } from '../../core/display.js';
import { asJsonObject, parseJsonObject, scanUnparsableLines, type BadLinesScan } from '../../core/jsonl.js';
import {
  describePathReadFailureReason,
  isArchivedSessionPath,
  isCompressedSessionPath,
  isMissingPathError,
} from '../../core/read-text.js';
import { parseRolloutFileName } from './build.js';
import { iterateRolloutLines, iterateRolloutLinesWithOffsets } from './compressed.js';

/**
 * Codex 的 paginated 分片历史（`history_mode: "paginated"`）。
 *
 * 一次 revert / fork 会写出**新 rollout 文件**：旧文件保持不动，新文件只带自己的增量
 * 记录，并用 `session_meta.payload.history_base` 指向前一段的 **rollout id**——
 * 也就是上一条文件名里 `_` 后的那一段（普通 rollout 的 thread id 与 rollout id 同值）。
 * 每条记录带顶层 `ordinal`，从上一段的 `end_ordinal_exclusive` 继续编号；
 * `end_byte_offset` 是上一段应保留前缀的字节数（含每行结尾换行）。
 *
 * 只读这个链尾文件会让预览、`watch prompt` 与交接只剩最后一段，最早的任务被静默丢掉。
 * 这里按 id 把祖先分片按「最旧 → 最新」拼起来，并把任何无法完整并入的降级写进 issues，
 * 由调用方披露——不能把「读不出来」讲成「没有」。
 */

export type CodexHistoryBase = {
  /** 父分片的 rollout id（不是文件名里第一个 UUID 的 thread id） */
  rolloutId: string;
  /** 父分片应保留到（不含）的 ordinal */
  endOrdinalExclusive: number;
  /** 父分片应保留前缀的字节数（含每行结尾换行） */
  endByteOffset: number;
};

export type CodexRolloutHeader = {
  filePath: string;
  historyMode: 'legacy' | 'paginated' | 'unknown';
  historyBase: CodexHistoryBase | null;
  /** 首行顶层 ordinal（分片文件从 history_base 的截止点继续编号） */
  firstOrdinal: number | null;
  /** 读不出来 / 首行不是 session_meta 的中文原因 */
  error?: string;
  /** 声明了 history_base 但形状无法解析 */
  historyBaseProblem?: string;
};

export type CodexLineageIssueKind =
  | 'missing-parent'
  | 'unreadable-parent'
  | 'cycle'
  | 'parent-short'
  | 'parent-cutoff-inside-line'
  | 'unreadable-segment'
  | 'unreadable-leaf'
  | 'scan-failed'
  | 'unknown-mode'
  | 'depth-limit';

export type CodexLineageIssue = {
  kind: CodexLineageIssueKind;
  /** 中文原因；路径在上游已转义 */
  detail: string;
  filePath?: string;
};

export type CodexLineageSegment = {
  filePath: string;
  header: CodexRolloutHeader;
  /** 作为祖先时，子分片要求保留的前缀；链尾为 null（整份读取） */
  cutoff: CodexHistoryBase | null;
};

export type CodexLineage = {
  /** 最旧 → 最新 */
  segments: CodexLineageSegment[];
  issues: CodexLineageIssue[];
};

const MAX_LINEAGE_DEPTH = 64;

function finiteNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function headerFromFirstLine(filePath: string, first: string): CodexRolloutHeader {
  const base: CodexRolloutHeader = { filePath, historyMode: 'legacy', historyBase: null, firstOrdinal: null };
  if (!first) return { ...base, error: '文件是空的（没有 session_meta 首行）' };
  const record = parseJsonObject(first);
  if (!record) return { ...base, historyMode: 'unknown', error: '首行不是合法的 JSON 对象' };
  if (record.type !== 'session_meta') {
    return { ...base, historyMode: 'unknown', error: '首行不是 session_meta 记录' };
  }
  const ordinal = finiteNonNegativeInteger(record.ordinal);
  const payload = asJsonObject(record.payload);
  if (!payload) return { ...base, firstOrdinal: ordinal, error: 'session_meta 缺少可解析的 payload' };
  const rawMode = payload.history_mode;
  const historyMode: CodexRolloutHeader['historyMode'] =
    rawMode === undefined || rawMode === null || rawMode === 'legacy'
      ? 'legacy'
      : rawMode === 'paginated'
        ? 'paginated'
        : 'unknown';
  const header: CodexRolloutHeader = { ...base, historyMode, firstOrdinal: ordinal };
  const rawBase = payload.history_base;
  if (rawBase === undefined || rawBase === null) return header;
  const hb = asJsonObject(rawBase);
  const rolloutId = hb?.thread_id;
  const endOrdinalExclusive = finiteNonNegativeInteger(hb?.end_ordinal_exclusive);
  const endByteOffset = finiteNonNegativeInteger(hb?.end_byte_offset);
  if (typeof rolloutId !== 'string' || !rolloutId || endOrdinalExclusive === null || endByteOffset === null) {
    return {
      ...header,
      historyMode: historyMode === 'legacy' ? 'paginated' : historyMode,
      historyBaseProblem:
        'session_meta.history_base 形状无法解析：需要非空字符串 thread_id，以及非负整数的 end_ordinal_exclusive / end_byte_offset',
    };
  }
  return { ...header, historyMode: historyMode === 'legacy' ? 'paginated' : historyMode, historyBase: { rolloutId, endOrdinalExclusive, endByteOffset } };
}

/** 只读首行：普通 rollout 走公共流式读取，`.jsonl.zst` 到首个换行即停。 */
export async function readCodexRolloutHeader(filePath: string): Promise<CodexRolloutHeader> {
  let first = '';
  try {
    for await (const line of iterateRolloutLines(filePath)) {
      if (line.trim()) {
        first = line;
        break;
      }
    }
  } catch (error) {
    return {
      filePath,
      historyMode: 'unknown',
      historyBase: null,
      firstOrdinal: null,
      error: describePathReadFailureReason(error),
    };
  }
  return headerFromFirstLine(filePath, first);
}

export type CodexLeafSource = {
  /** 同一条流里剩余的行（含读首行时一并消费掉的空行） */
  lines: AsyncGenerator<string>;
  /** 关闭底层流（幂等）：行没被消费过时也能释放文件句柄 */
  close: () => Promise<void>;
};

export type CodexHeaderScan = {
  header: CodexRolloutHeader;
  /** 首行读取阶段就失败时为 null，调用方应让 reader 自己打开文件、把原始错误抛出 */
  rest: CodexLeafSource | null;
};

async function* replayLines(consumed: string[], iterator: AsyncIterator<string>): AsyncGenerator<string> {
  let finished = false;
  try {
    for (const line of consumed) yield line;
    for (;;) {
      const step = await iterator.next();
      if (step.done) {
        finished = true;
        return;
      }
      yield step.value;
    }
  } finally {
    if (!finished) await iterator.return?.(undefined);
  }
}

/**
 * 读首行，并把**同一条流**的剩余部分交还。
 *
 * parse 与坏行扫描都要先看首行判断是否分页、再读全文；分成两次打开会让同一条 rollout
 * 被打开两遍（大会话多一次 I/O），也让按读取次数编排的回归看不到真实的读取序列。
 * `for await ... break` 会关闭生成器，所以这里用迭代器协议手动取行。
 * 首行读取本身失败（权限 / 被删）时 `rest` 为 null，调用方照旧让 reader 自己打开文件、
 * 把原始错误抛出来。
 */
export async function scanCodexRolloutHeader(filePath: string): Promise<CodexHeaderScan> {
  const iterator = iterateRolloutLines(filePath)[Symbol.asyncIterator]();
  const consumed: string[] = [];
  let first = '';
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      consumed.push(step.value);
      if (step.value.trim()) {
        first = step.value;
        break;
      }
    }
  } catch (error) {
    return {
      header: {
        filePath,
        historyMode: 'unknown',
        historyBase: null,
        firstOrdinal: null,
        error: describePathReadFailureReason(error),
      },
      rest: null,
    };
  }
  let closed = false;
  return {
    header: headerFromFirstLine(filePath, first),
    rest: {
      lines: replayLines(consumed, iterator),
      close: async () => {
        if (closed) return;
        closed = true;
        await iterator.return?.(undefined);
      },
    },
  };
}

function lineageKindLabel(kind: CodexLineageIssueKind): string {
  switch (kind) {
    case 'missing-parent': return '找不到更早的分片';
    case 'unreadable-parent': return '更早的分片读不出来';
    case 'cycle': return '分片引用成环';
    case 'parent-short': return '更早的分片未完整覆盖截止点';
    case 'parent-cutoff-inside-line': return '更早的分片存在行内截止点';
    case 'unreadable-segment': return '更早的分片读到一半失败';
    case 'unreadable-leaf': return '当前分片的 session_meta 读不出来';
    case 'scan-failed': return '扫描 Codex 会话目录时有不完整';
    case 'unknown-mode': return 'history_mode 不是 Watch 认识的 legacy / paginated';
    case 'depth-limit': return '分片链超过深度上限';
  }
}

/** 供 parse 的上下文披露使用（内层文案；`appendCodexDisclosure()` 会补前缀与结尾）。 */
export function describeCodexLineageIssues(issues: CodexLineageIssue[], includedAncestors: boolean): string {
  const first = issues[0]!;
  const more = issues.length > 1 ? `；另有 ${issues.length - 1} 处也未能完整并入` : '';
  if (!includedAncestors && issues.every((issue) => issue.kind === 'unknown-mode')) {
    // 没有 history_base、文件整份读完，只有模式取值不认识：不能说「使用分片历史」或
    // 「没有并入更早的分片」——那断言了并不存在的分片。
    return (
      `Codex 这条会话的 history_mode 取值不是 Watch 认识的 legacy / paginated（${first.detail}），` +
      `Watch 按单份文件读取，无法确认是否还有分片历史没有并入${more}。` +
      '这条交接可能缺少更早分片里的对话，不能当成完整历史，请先在原生 Codex 里核对'
    );
  }
  const included = includedAncestors
    ? 'Watch 已按 history_base 尝试并入更早的分片'
    : 'Watch 没有并入更早的分片';
  return (
    `Codex 这条会话使用分片（paginated）历史：${included}，但仍有 ${issues.length} 处无法完整并入` +
    `（${lineageKindLabel(first.kind)}：${first.detail}${more}）。` +
    '这条交接可能缺少更早分片里的对话，不能当成完整历史，请先在原生 Codex 里核对'
  );
}

/** 列表 `previewError`：预览可能只是从中间开始，必须让用户看出来。 */
export function describeCodexLineagePreviewProblem(issues: CodexLineageIssue[], includedAncestors: boolean): string {
  const first = issues[0]!;
  if (!includedAncestors && issues.every((issue) => issue.kind === 'unknown-mode')) {
    // 与 describeCodexLineageIssues 同一判据：没有祖先时不能说「使用分片历史」。
    return (
      `Codex 这条会话的 history_mode 取值不是 Watch 认识的 legacy / paginated（${first.detail}），` +
      `Watch 按单份文件读取，无法确认是否还有分片历史没有并入：预览可能不完整，交接时会披露缺失`
    );
  }
  const scope = includedAncestors
    ? '已按 history_base 并入更早的分片'
    : '更早的分片没有并入';
  return (
    `Codex 这条会话使用分片（paginated）历史，${scope}，但仍有 ${issues.length} 处无法完整读出` +
    `（${lineageKindLabel(first.kind)}：${first.detail}）；预览可能从中间开始，交接时会披露缺失`
  );
}

/** 坏行扫描失败时给 `BadLinesScan.error` 用；不带披露前缀。 */
export function describeCodexLineageScanProblem(issues: CodexLineageIssue[]): string {
  const first = issues[0]!;
  // 「无法完整确认」同时覆盖「分片确实不完整」与「模式取值不认识、不知道有没有分片」，
  // 不把后者断言成前者。
  return `Codex 的历史无法完整确认（${lineageKindLabel(first.kind)}：${first.detail}），坏行统计可能偏少`;
}

/** 分片根目录：优先认 `sessions/` / `archived_sessions/`，找不到时退回会话文件所在目录。 */
function rolloutRootsFor(filePath: string): { sessionsDir: string; archivedDir: string | null } {
  const resolved = path.resolve(filePath);
  let dir = path.dirname(resolved);
  for (;;) {
    const base = path.basename(dir);
    if (base === 'sessions' || base === 'archived_sessions') {
      const root = path.dirname(dir);
      return { sessionsDir: path.join(root, 'sessions'), archivedDir: path.join(root, 'archived_sessions') };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const only = path.dirname(resolved);
  return { sessionsDir: only, archivedDir: null };
}

async function collectRolloutFiles(
  roots: { sessionsDir: string; archivedDir: string | null },
  issues: CodexLineageIssue[],
): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) return;
      issues.push({
        kind: 'scan-failed',
        detail: `无法列出 ${escapeControlChars(dir)}：${describePathReadFailureReason(error)}`,
        filePath: dir,
      });
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && parseRolloutFileName(full)) files.push(full);
    }
  };
  await walk(roots.sessionsDir);
  if (roots.archivedDir) {
    let entries: Dirent[];
    try {
      entries = await readdir(roots.archivedDir, { withFileTypes: true });
    } catch (error) {
      if (!isMissingPathError(error)) {
        issues.push({
          kind: 'scan-failed',
          detail: `无法列出 ${escapeControlChars(roots.archivedDir)}：${describePathReadFailureReason(error)}`,
          filePath: roots.archivedDir,
        });
      }
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(roots.archivedDir, entry.name);
      if (parseRolloutFileName(full)) files.push(full);
    }
  }
  return files;
}

/** 同一 rollout id 有多份副本（sessions / archived_sessions / 明文与压缩）时优先读可写的明文活副本。 */
function pickCandidate(paths: string[]): string {
  return [...paths].sort((a, b) => {
    const aPath = path.resolve(a);
    const bPath = path.resolve(b);
    const archived = Number(isArchivedSessionPath(aPath)) - Number(isArchivedSessionPath(bPath));
    if (archived !== 0) return archived;
    const compressed = Number(isCompressedSessionPath(aPath)) - Number(isCompressedSessionPath(bPath));
    if (compressed !== 0) return compressed;
    return aPath.localeCompare(bPath);
  })[0]!;
}

/**
 * 解析一条 rollout 的分片链。只有首行声明了 `history_base` 才会扫描会话目录；
 * 普通 rollout 的额外成本是首行多读一次。所有失败都进 `issues`，不抛错——
 * 单个分片坏了不应该让整条会话完全打不开。
 */
export async function resolveCodexLineage(filePath: string, leafHeader?: CodexRolloutHeader): Promise<CodexLineage> {
  const leaf = leafHeader ?? (await readCodexRolloutHeader(filePath));
  const segments: CodexLineageSegment[] = [{ filePath, header: leaf, cutoff: null }];
  const issues: CodexLineageIssue[] = [];
  if (!leaf.error && leaf.historyMode === 'unknown') {
    // 只有读得到 session_meta、而 history_mode 的**取值**不认识时才披露。
    // 首行不是 session_meta / 读不出来是另一档（parse 本身会照常处理这些合成或损坏形状），
    // 不能借「未知模式」再造一条假的完整性警告。
    issues.push({
      kind: 'unknown-mode',
      detail: 'session_meta.history_mode 不是 Watch 认识的 legacy / paginated，Watch 按单份文件读取，可能漏掉分片历史',
      filePath,
    });
  }
  if (leaf.historyBaseProblem) {
    issues.push({ kind: 'unreadable-leaf', detail: leaf.historyBaseProblem, filePath });
    return { segments, issues };
  }
  if (!leaf.historyBase) return { segments, issues };

  const scanIssues: CodexLineageIssue[] = [];
  const files = await collectRolloutFiles(rolloutRootsFor(filePath), scanIssues);
  const byId = new Map<string, string[]>();
  const seenPaths = new Set<string>([path.resolve(filePath)]);
  const seenRollouts = new Set<string>();
  const leafParts = parseRolloutFileName(filePath);
  if (leafParts) seenRollouts.add(leafParts.rolloutId.toLowerCase());
  for (const file of files) {
    if (seenPaths.has(path.resolve(file))) continue;
    const parts = parseRolloutFileName(file);
    if (!parts) continue;
    // 只按 **rollout id** 建索引。history_base.thread_id 指向的是父分片的 rollout id
    // （普通 rollout 两个 id 同值，revert 后是文件名 `_` 后的那一段）；按文件名第一个
    // UUID（thread id）建索引会让同一 thread 的兄弟 / 后代分片在父文件缺失时被误当成父辈。
    const id = parts.rolloutId.toLowerCase();
    const list = byId.get(id);
    if (list) list.push(file);
    else byId.set(id, [file]);
  }

  let child = segments[0]!;
  let depth = 0;
  while (child.header.historyBase) {
    depth += 1;
    if (depth > MAX_LINEAGE_DEPTH) {
      // 独立一档：只是超过深度上限被截断。借用 cycle 会把人引去排查不存在的环；
      // 但也不能反过来断言没成环——比上限更长的环在这里与合法长链无法区分。
      issues.push({ kind: 'depth-limit', detail: `历史分片链超过 ${MAX_LINEAGE_DEPTH} 段，已停止解析（更早的部分未读取，无法确认是否成环）`, filePath: child.filePath });
      break;
    }
    const base = child.header.historyBase;
    const candidates = (byId.get(base.rolloutId.toLowerCase()) ?? [])
      .filter((candidate) => !seenPaths.has(path.resolve(candidate)));
    if (candidates.length === 0) {
      // 目录扫描失败时不能断言「没有这个文件」：父分片可能就在列不出的目录里，
      // 否则用户会去翻一个其实存在、只是无权限的文件，而不是修权限。
      issues.push({
        kind: 'missing-parent',
        detail: `找不到引用的更早分片 ${escapeControlChars(clipCodePoints(base.rolloutId, 80).text)}` +
          (scanIssues.length > 0
            ? `（在能列出的 sessions/ 与 archived_sessions/ 里没有这个 rollout 文件名，但另有 ${scanIssues.length} 个目录无法列出，父分片可能就在其中）`
            : `（sessions/ 或 archived_sessions/ 里没有这个 rollout 文件名）`),
        filePath: child.filePath,
      });
      break;
    }
    const chosen = pickCandidate(candidates);
    const chosenParts = parseRolloutFileName(chosen);
    if (chosenParts && seenRollouts.has(chosenParts.rolloutId.toLowerCase())) {
      issues.push({
        kind: 'cycle',
        detail: `历史分片引用成环（rollout ${escapeControlChars(clipCodePoints(chosenParts.rolloutId, 80).text)} 已经出现在这条链里）`,
        filePath: chosen,
      });
      break;
    }
    if (chosenParts) seenRollouts.add(chosenParts.rolloutId.toLowerCase());
    seenPaths.add(path.resolve(chosen));
    const header = await readCodexRolloutHeader(chosen);
    if (header.error) {
      issues.push({ kind: 'unreadable-parent', detail: `更早的分片读不出来：${header.error}`, filePath: chosen });
      break;
    }
    if (header.historyMode === 'unknown') {
      // 与链尾同一口径：祖先的模式取值不认识时，它自己的 history_base 也可能没读全。
      issues.push({
        kind: 'unknown-mode',
        detail: `更早的分片 session_meta.history_mode 不是 Watch 认识的 legacy / paginated，Watch 按单份文件读取，可能漏掉分片历史`,
        filePath: chosen,
      });
    }
    const segment: CodexLineageSegment = { filePath: chosen, header, cutoff: base };
    if (header.historyBaseProblem) {
      segments.push(segment);
      issues.push({
        kind: 'unreadable-parent',
        detail: `更早的分片也声明了分片历史，但 ${header.historyBaseProblem}`,
        filePath: chosen,
      });
      break;
    }
    segments.push(segment);
    child = segment;
  }

  // 链完整走到根时，别处的目录扫描失败不可能影响这条链，不据此发假警。
  // 末段没有 history_base 不代表到根：它自己的 history_base 形状坏了（historyBaseProblem）
  // 时链在这里中断，真正更早的分片可能还在读不出的目录里，扫描问题不能被吞掉。
  const last = segments[segments.length - 1]!;
  const chainComplete = !last.header.historyBase && !last.header.historyBaseProblem;
  if (!chainComplete) issues.push(...scanIssues);
  segments.reverse();
  return { segments, issues };
}

/**
 * 按「最旧 → 最新」产出分片链的原始行。
 *
 * - 祖先分片只保留子分片要求的前缀（有 `ordinal` 按 ordinal，没有则按字节数）；链尾整份读取。
 * - 祖先读到一半失败时记 issue 并继续读更新的分片；链尾读失败照常抛给调用方。
 * - 读完会检查前缀是否真的覆盖到截止点，缺一段就记 `parent-short`——静默少几轮同样是撒谎。
 */
export class CodexLineageReader {
  readonly issues: CodexLineageIssue[];
  private readonly lineage: CodexLineage;
  private readonly leaf: CodexLeafSource | null;
  /**
   * 最近一条祖先分片候选行的编号状态，仅供预览早停时判断缺口。
   * 不在每行预计算：`seenOrdinals` 在逆序前缀下不保证都小于当前编号，
   * `size - 1` 会把真实缺口抵消成 0；消费方在候选处停下时再按集合精确计数。
   */
  private lastGapProbe: { ordinal: number; start: number; seen: ReadonlySet<number> } | null = null;

  constructor(lineage: CodexLineage, leaf?: CodexLeafSource) {
    this.lineage = lineage;
    this.issues = [...lineage.issues];
    this.leaf = leaf ?? null;
  }

  /**
   * 预览在首条用户消息处早停时，祖先分片的 parent-short 还没走到循环末尾，
   * `issues` 里看不到。这里返回候选之前当场就能确认的编号缺口，避免列表
   * 把「从中间开始」的预览当成正常首条消息。
   */
  previewGapBeforeLastLine(): string | null {
    const probe = this.lastGapProbe;
    if (!probe) return null;
    let below = 0;
    for (const seen of probe.seen) {
      if (seen >= probe.start && seen < probe.ordinal) below += 1;
    }
    const missing = probe.ordinal - probe.start - below;
    if (missing <= 0) return null;
    return `Codex 分片历史在预览候选之前已有编号缺口（更早的分片在 ordinal ${probe.ordinal} 之前缺少 ${missing} 个编号），预览可能从中间开始`;
  }

  async *lines(): AsyncGenerator<string> {
    const segments = this.lineage.segments;
    try {
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index]!;
        const isLeaf = index === segments.length - 1;
        try {
          if (isLeaf && this.leaf) {
            this.lastGapProbe = null;
            yield* this.leaf.lines;
          } else {
            yield* this.segmentLines(segment, isLeaf);
          }
        } catch (error) {
          if (isLeaf) throw error;
          this.issues.push({
            kind: 'unreadable-segment',
            detail: `更早的分片读到一半失败：${describePathReadFailureReason(error)}`,
            filePath: segment.filePath,
          });
        }
      }
    } finally {
      // 预览命中祖先分片就停时，共享的链尾流还没被消费，必须在这里关掉。
      await this.leaf?.close();
    }
  }

  private async *segmentLines(segment: CodexLineageSegment, isLeaf: boolean): AsyncGenerator<string> {
    const cutoff = segment.cutoff;
    if (!cutoff) {
      this.lastGapProbe = null;
      yield* iterateRolloutLines(segment.filePath);
      return;
    }
    this.lastGapProbe = null;
    let bytes = 0;
    let lastOrdinal: number | null = null;
    let stoppedInsideLine = false;
    let sawOrdinal = false;
    let coveredByOrdinal = false;
    // 覆盖判断按“去重后已见编号是否填满 [起始编号, 截止点)”来做：只看最大编号 +1
    // 会把 0、2、1 这类乱序序列误判成已覆盖，从而丢掉仍在范围内的记录。
    const seenOrdinals = new Set<number>();
    let ordinalCoverageStart: number | null = segment.header.firstOrdinal;
    let stoppedForByteCutoff = false;
    // 只有「首行声明了起始编号、此前编号严格递增且去重后连续」时，才能把
    // 「覆盖完成 + 读满字节前缀」当作停止依据：Codex 的顺序写入保证越界编号之后
    // 不会再有范围内记录。首行没有 ordinal，或已读到重复 / 更低编号 / 越界编号时，
    // 分片已经不符合那个前提，改为只按编号过滤扫描到末尾，避免静默丢掉仍在范围内的记录。
    let ordinalTrusted = segment.header.firstOrdinal !== null;
    // 物理读取位置：与 `bytes`（已并入前缀）分开。越界编号行不会并入，却真实占用字节，
    // 行内截止判断必须看它，否则截止点正好落在被跳过行的末尾时会被误报成「行内」。
    let position = 0;
    for await (const { line, endByteOffset } of iterateRolloutLinesWithOffsets(segment.filePath)) {
      const lineStart = position;
      position = endByteOffset;
      const trimmed = line.trim();
      const ordinal = trimmed ? finiteNonNegativeInteger(parseJsonObject(trimmed)?.ordinal) : null;
      if (ordinal !== null) {
        // 编号与字节前缀都读满后才能停：字节前缀内还可能有乱序 / 重复的合法编号。
        if (ordinalTrusted && coveredByOrdinal && bytes >= cutoff.endByteOffset) break;
        if (ordinal >= cutoff.endOrdinalExclusive) {
          // 可信序列在编号与字节前缀都读满后遇到越界编号即可停；否则说明这份分片
          // 与顺序写入的形状不符，改全量扫描（后续仍可能有范围内的编号）。
          if (ordinalTrusted && coveredByOrdinal && bytes >= cutoff.endByteOffset) break;
          ordinalTrusted = false;
          continue;
        }
        sawOrdinal = true;
        const previousOrdinal = lastOrdinal;
        lastOrdinal = ordinal;
        // 首行声明起点时，「可信」还要求此前编号严格递增：前缀内出现 0、2、1
        // 这类逆序同样说明文件不是顺序写入，不能靠覆盖完成就早停。
        if (previousOrdinal !== null && ordinal < previousOrdinal) ordinalTrusted = false;
        // 首行没有顶层 ordinal 时（旧样本），以本段实际出现的第一个编号为起点；
        // 否则以文件声明的编号起点为准，避免把缺失的起始编号当成已覆盖。
        if (ordinalCoverageStart === null) {
          ordinalCoverageStart = ordinal;
        } else if (ordinal < ordinalCoverageStart) {
          ordinalCoverageStart = ordinal;
          ordinalTrusted = false;
        }
        if (seenOrdinals.has(ordinal)) ordinalTrusted = false;
        seenOrdinals.add(ordinal);
        coveredByOrdinal =
          seenOrdinals.size >= cutoff.endOrdinalExclusive - ordinalCoverageStart;
      } else if (endByteOffset > cutoff.endByteOffset) {
        // 行内截止是诊断事实：即使之前已见过有效 ordinal，也要披露这一行没有并入。
        // 截止点正好在行边界（行首或行尾）不算行内。
        if (!stoppedInsideLine && lineStart < cutoff.endByteOffset) {
          stoppedInsideLine = true;
          this.issues.push({
            kind: 'parent-cutoff-inside-line',
            detail: `第 ${cutoff.endByteOffset} 字节的截止点落在无编号行内，没有并入该行`,
            filePath: segment.filePath,
          });
        }
        // 有编号时以 ordinal 为准；字节截止只是诊断线索，避免无编号坏行挡住后续编号。
        // 可信序列覆盖完成就停，别再解压尾部；否则继续找范围内的编号。
        if (sawOrdinal) {
          if (ordinalTrusted && coveredByOrdinal) break;
          continue;
        }
        // 纯字节祖先读满完整行前缀后，字节截止就是这一段的有效边界，不再解压舍弃尾部；
        // 截止落在无编号行内时仍继续找编号，不能把「行内」误当成「已读满」。
        if (bytes >= cutoff.endByteOffset) {
          stoppedForByteCutoff = true;
          break;
        }
        continue;
      }
      bytes = endByteOffset;
      this.lastGapProbe = ordinal !== null && ordinalCoverageStart !== null
        ? { ordinal, start: ordinalCoverageStart, seen: seenOrdinals }
        : null;
      yield line;
      // 编号范围与字节前缀都已读满、且序列仍可信时才停：否则可能丢掉仍在范围内的记录，
      // 也会让行内截止披露失去依据。
      if (ordinalTrusted && coveredByOrdinal && bytes >= cutoff.endByteOffset) break;
    }
    if (isLeaf) return;
    const firstOrdinal = segment.header.firstOrdinal;
    if (lastOrdinal === null && firstOrdinal !== null && firstOrdinal > cutoff.endOrdinalExclusive) {
      // 祖先自己的编号起点已经超过子分片要求的截止点：没有可并入的编号前缀，
      // 原因是 history_base 与分片编号不一致，不是文件被截断。必须排在字节前缀
      // 判断之前：无编号记录可以把 bytes 推到截止点，却改变不了编号事实。
      this.issues.push({
        kind: 'parent-short',
        detail: `更早的分片从 ordinal ${firstOrdinal} 开始，超过截止点 ${cutoff.endOrdinalExclusive}` +
          `（history_base 与分片编号不一致），没有可并入的编号前缀` +
          (bytes > 0 ? `；已按字节前缀并入 ${bytes} 字节的无编号记录，归属无法确认` : ''),
        filePath: segment.filePath,
      });
      return;
    }
    if (stoppedForByteCutoff) return;
    // 编号覆盖不能单独证明祖先已读完：声明前缀里可能还有无编号记录，
    // 文件在读完它们之前就结束时同样要披露 parent-short。
    if (coveredByOrdinal && (bytes >= cutoff.endByteOffset || stoppedInsideLine)) return;
    // 见过编号后就不能再用「最大编号 +1」兜底：覆盖集合已判定不完整时，
    // 0、2 缺 1 这类缺口必须披露 parent-short，不能被末条编号掩盖。
    if (lastOrdinal === null && (stoppedInsideLine || bytes >= cutoff.endByteOffset)) return;
    const detail = lastOrdinal !== null && !coveredByOrdinal
      ? `更早的分片只到 ordinal ${lastOrdinal}，没有覆盖到截止点 ${cutoff.endOrdinalExclusive}（应保留到该 ordinal 之前）`
      : `更早的分片只并入第 ${bytes} 字节，没有覆盖到截止点第 ${cutoff.endByteOffset} 字节` +
        `（文件可能被截断，或 history_base 与分片内容不一致）`;
    this.issues.push({ kind: 'parent-short', detail, filePath: segment.filePath });
  }
}

/** 坏行统计按整条分片链扫描；祖先读不出来时返回 error（调用方披露为「统计可能偏少」）。 */
export async function scanCodexLineageBadLines(filePath: string): Promise<BadLinesScan> {
  // 独立重读，以便发现解析后发生的读取故障；不保证两次读取来自同一快照。
  const lineage = await resolveCodexLineage(filePath);
  if (lineage.segments.length === 1 && lineage.issues.length === 0) {
    return scanUnparsableLines(iterateRolloutLines(filePath), filePath);
  }
  const reader = new CodexLineageReader(lineage);
  const scan = await scanUnparsableLines(reader.lines(), filePath);
  if (scan.error) return scan;
  if (reader.issues.length > 0) {
    return { count: scan.count, error: describeCodexLineageScanProblem(reader.issues) };
  }
  return scan;
}
