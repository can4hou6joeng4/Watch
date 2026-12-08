import { stat } from 'node:fs/promises';
import { resolve as pathResolve } from 'node:path';
import type { SearchHit, Store } from './store.js';
import { FTS_TEXT_LIMIT, describeStoreErrorReason } from './store.js';
import type { UnifiedTurn } from './types.js';
import type { ParseStats, ProviderAdapter } from '../providers/adapter.js';
import type { EmptiedSession } from './session-coverage.js';
import { escapeControlChars } from './display.js';
import { scanUnparsableJsonLines } from './jsonl.js';
import {
  compressedCopy,
  describePathReadFailureReason,
  describeSessionReadFailureReason,
  expandedCompressedSibling,
  isEmptySessionFileReason,
  isFileSystemErrorCode,
  sessionFilePresence,
} from './read-text.js';

/**
 * 重建 cwd 下各 provider 的 FTS 索引。
 * 增量：`search_index` 里记录的 mtime + size 未变就跳过解析；单会话 parse 失败保留旧行。
 * 索引里记录的原生文件已不存在时清掉该会话，但 `listSessions` 可能有 50 条上限，
 * 不能拿「本轮列表」当删除依据——逐会话文件只认文件是否还在；共享容器
 * （`sharedSessionFile`）里属于当前容器的行按 `findById` 反查，返回 null 才清。
 * 列目录 / 解析失败只跳过并写进可选的 `warnings`，不静默吞掉。
 *
 * `unavailable`（可选）收集这轮**压根没读成**的 provider：调用方拿它把「没有匹配」与
 * 「这一家没查成」分开——只有 warnings 字符串时，正文那句「无结果」照样会被当成结论。
 *
 * `emptied`（可选）收集列表里**文件是 0 字节**的会话：索引里一行内容都没有，命中永远为零。
 * 判定用列表已经给出的 `previewError`（各家列会话时判过，判据与 `describeEmptySessionFile()` 同源），
 * 不在这里再 `stat` 一次，也不把「读不出来」（权限）混进这一档——两者下一步相反。
 */
/**
 * 进索引的文本：轮次正文 + 每条过程记录的摘要与正文。
 *
 * 用户在 `watch search` 里找的常常是**工具输出里的线索**——报错原文、跑过的命令、文件路径。
 * 只索引 `turn.text` 时这些查询会回「无结果」，而记录其实就在会话里：与「读不出来却讲成没有」
 * 是同一类静默缺口。每条记录单独成行，各自受 `FTS_TEXT_LIMIT` 约束，不会因为拼接
 * 把同一轮的正文挤出上限；短记录（思考摘要、工具名）也可能命中，所以 summary 也带上。
 */
export function indexTexts(turns: UnifiedTurn[]): string[] {
  const out: string[] = [];
  for (const t of turns) {
    out.push(t.text);
    for (const e of t.events ?? []) {
      out.push(e.detail ? `${e.summary}\n${e.detail}` : e.summary);
    }
  }
  return out;
}

/** 视图外记录的规模，按 provider 聚合（第 678 轮；目前只有 Pi 的 `/tree` 旁支会产生） */
export type SearchOutsideView = {
  provider: string;
  /** 有视图外记录的会话数 */
  sessions: number;
  /** 这些会话的视图外记录总数 */
  records: number;
  /** 其中的消息条数 */
  messages: number;
  /**
   * 给用户的一句下一步（如 Pi 的 `/tree`）。只在至少一个会话的视图外记录能确认是旁支时给；
   * 全部会话都回溯中断时缺席——那时 /tree 未必能到达这些记录（第 679 轮）。
   */
  hint?: string;
  /** 第 679 轮：其中分支回溯中断、视图外记录的归属无法确认的会话数 */
  truncatedSessions?: number;
  /** 回溯中断的说明（含原因与下一步）；只有 `truncatedSessions` 存在时才有 */
  truncatedNote?: string;
};

/**
 * 第 679 轮：视图外记录的规模说明。`reindexCwd()` 的警告与 CLI 零命中 notes 共用，
 * 保证同一件事在两条通道上说法一致。
 */
export function describeOutsideViewStat(stat: SearchOutsideView): {
  /** 「pi 有 N 个会话的<当前分支之外 / 解析视图之外>还有 M 条记录（其中消息 K 条）」 */
  scale: string;
  /** 回溯中断的补充（以「；」开头）；没有中断会话时为空串 */
  truncated: string;
} {
  const messagesPart = stat.messages > 0 ? `（其中消息 ${stat.messages} 条）` : '';
  // 有任何会话回溯中断时，「当前分支」本身只确认了一部分：这些记录里混有无法确认归属的
  // 祖先，聚合句不能把它们讲成「当前分支之外」的干净旁支。
  const scope = stat.truncatedSessions ? '解析视图之外' : '当前分支之外';
  const truncated =
    stat.truncatedSessions && stat.truncatedNote
      ? `；其中 ${stat.truncatedSessions} 个会话的分支${stat.truncatedNote}`
      : '';
  return {
    scale: `${stat.provider} 有 ${stat.sessions} 个会话的${scope}还有 ${stat.records} 条记录${messagesPart}`,
    truncated,
  };
}

export type SearchCoverage = {
  /** 本次命中列表上限的 provider id（更早的会话根本没枚举到） */
  capped: string[];
  /** 本次至少有一个会话未完整进入索引（解析失败 / 写索引失败 / 含坏行 / 读不出状态 / 非普通文件） */
  incomplete: string[];
  /**
   * 本次在这个 cwd 下枚举到的会话总数（各家 `listSessions` 之和，含 0 字节会话）。
   * 零命中时用来分清「这个写法下一条会话都没有」与「有会话、只是没搜到这个词」——
   * 前者才谈得上「`--cwd` 的写法不对」。
   */
  sessions?: number;
  /**
   * 本次有会话的 `parse()` 视图没有覆盖全部原生记录（目前是 Pi 的 /tree 旁支）的 provider id。
   * 这些记录**没有进搜索索引**：搜不到不等于没聊过（第 678 轮）。
   */
  outsideView: string[];
  /** 视图外记录的规模（只含有已核对出记录的 provider）；`--json` 的顶层 `outsideView` 直接用它 */
  outsideViewStats: SearchOutsideView[];
};

export async function reindexCwd(
  cwd: string,
  adapters: ProviderAdapter[],
  store: Store,
  warnings?: string[],
  unavailable?: string[],
  emptied?: EmptiedSession[],
  coverage?: SearchCoverage,
  options?: { includeCompressed?: boolean },
): Promise<number> {
  let n = 0;
  for (const adapter of adapters) {
    if (!adapter.listSessions) continue;
    let list;
    try {
      list = await adapter.listSessions(cwd, {
        ...(options?.includeCompressed ? { includeCompressed: true } : {}),
        ...(warnings ? { onWarning: (message: string) => warnings.push(message) } : {}),
      });
    } catch (error) {
      // 列目录失败时无法确认会话状态，保留既有索引；但要披露，否则搜索结果会静默缺一家
      unavailable?.push(adapter.id);
      warnings?.push(
        `${adapter.id} 会话列表读取失败，本次未更新其索引：${describePathReadFailureReason(error)}`,
      );
      continue;
    }
    if (coverage) coverage.sessions = (coverage.sessions ?? 0) + list.length;
    const stats = store.indexedStats(cwd, adapter.id);
    // listSessions 有上限时，更早的会话本轮根本不会被枚举到，索引里也就永远没有它们——
    // 不说清楚，「搜不到」会被当成「没聊过」
    const cap = adapter.listSessionsCap;
    if (cap !== undefined && list.length >= cap) {
      coverage?.capped.push(adapter.id);
      warnings?.push(
        `${adapter.id} 会话数达到列表上限 ${cap}，本次只索引最近的 ${cap} 个会话，更早的会话搜不到`,
      );
    }
    let failed = 0;
    let firstError = '';
    // 文件读得出来、`parse` 也没抛错，但里面有半行 / 坏行时，这些行的内容**不会进索引**：
    // 用户搜不到只能得到「无结果」，而那句话可能正躺在那半行里。与 `prompt` / `usage` 同一判据，
    // 只在本轮真正重新索引的会话上数（缓存的会话文件没变，重读一遍只为数行数是纯浪费）
    let badLineSessions = 0;
    let badLines = 0;
    let firstBadLines = '';
    // 与「文件里有坏行」分开：坏行数不出来时，索引里缺了哪些行是未知的，
    // 不能因为 `bad === 0` 就把这一轮当作完整索引
    let badScanFailed = 0;
    let firstBadScanError = '';
    // 第 678 轮：`parse()` 的视图没有覆盖到的原生记录（Pi 的 /tree 旁支）同样不进索引。
    // 计数由 `parse()` 的 onStats 顺带报告；没报告（线性读取 / 适配器不支持）就是没有这类记录。
    let outsideSessions = 0;
    let outsideRecords = 0;
    let outsideMessages = 0;
    let firstOutsidePath = '';
    let outsideHint = '';
    // 第 679 轮：视图外记录里混有归属无法确认的记录（Pi 的分支回溯中断）的会话数，
    // 以及首个中断说明。两者随游标一起复用，文件没变时披露不能消失。
    let truncatedSessions = 0;
    let firstTruncatedNote = '';
    // 单条文本超过 FTS_TEXT_LIMIT 时只索引前段：超出部分搜不到，必须像坏行一样披露，
    // 且随游标复用（文件没变的下一次 search 不能又回到静默的「无结果」）。
    let clippedSessions = 0;
    let clippedTexts = 0;
    let firstClippedPath = '';
    let unreadable = 0;
    let firstUnreadable = '';
    let occupied = 0;
    let firstOccupied = '';
    let writeFailed = 0;
    let firstWriteError = '';
    for (const s of list) {
      // 0 字节的会话在列表里是「正常的一条」（各家按 `previewError` 说明它空了），索引里却
      // 一行内容都没有：搜索永远命中不了它。放在 `cached` 跳过之前——文件被截断后 size 变了
      // 会被重新解析一遍，但披露的是「这个目录有几条空会话」，与是否本轮重新索引无关。
      if (s.previewError && isEmptySessionFileReason(s.previewError)) {
        emptied?.push({ provider: adapter.id, sessionId: s.ref.sessionId, filePath: s.ref.filePath });
      }
      let st;
      try {
        st = await stat(s.ref.filePath);
      } catch (error) {
        // 列表里有、stat 不到：ENOENT 是这一瞬间被删掉，交给下面的清理；
        // 其余（ENOTDIR / EACCES / EIO…）不能当成没事跳过 —— 这一轮就没更新它，必须披露
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          unreadable += 1;
          firstUnreadable ||= `${escapeControlChars(s.ref.filePath)}（${describePathReadFailureReason(error)}）`;
        }
        continue;
      }
      // 路径在、但被同名目录 / 设备文件占住：既不是「已删除」，也读不出内容。
      // 静默 `continue` 会让这一轮索引不生效且没人知道——与 `doctor` / `chain list` 的说法保持一致
      if (!st.isFile()) {
        occupied += 1;
        firstOccupied ||= escapeControlChars(s.ref.filePath);
        continue;
      }
      const cached = stats.get(s.ref.sessionId);
      // truncatedTexts 为 NULL 的是 v10 之前的旧游标：截断事实未知，不能当作「没有截断」复用，
      // 让它按新口径重新解析一次。
      if (
        cached &&
        cached.truncatedTexts !== null &&
        cached.filePath === s.ref.filePath &&
        cached.mtimeMs === st.mtimeMs &&
        cached.size === st.size
      ) {
        // 文件没变，复用既有索引；坏行数也一起复用（v7 起记在游标行上）——不这么做的话，
        // 披露只会在「恰好触发重建索引」的那一条命令里出现一次，之后又变回静默的「无结果」
        if (cached.badLines > 0) {
          badLineSessions += 1;
          badLines += cached.badLines;
          firstBadLines ||= escapeControlChars(s.ref.filePath);
        }
        const cachedTruncated = cached.truncatedTexts ?? 0;
        if (cachedTruncated > 0) {
          clippedSessions += 1;
          clippedTexts += cachedTruncated;
          firstClippedPath ||= escapeControlChars(s.ref.filePath);
        }
        // 视图外记录数与坏行同理记在游标上：文件没变时不再核对，但披露不能消失。
        // 第 679 轮：回溯中断的说明也随游标复用——否则「文件没变」会把断链永久讲成干净旁支。
        if (cached.outsideView) {
          outsideSessions += 1;
          outsideRecords += cached.outsideView.records;
          outsideMessages += cached.outsideView.messages;
          firstOutsidePath ||= escapeControlChars(s.ref.filePath);
          outsideHint ||= cached.outsideView.hint ?? '';
          if (cached.outsideView.truncated) {
            truncatedSessions += 1;
            firstTruncatedNote ||= cached.outsideView.truncated;
          }
        }
        continue;
      }
      try {
        // 解析成功只说明「视图内」的内容齐全；Pi 这类树形会话的旁支留在文件里、不在 turns 里。
        // 规模由 `parse()` 的 pass 1 顺带报告（第 678 轮）：零额外 I/O。先缓冲、parse 成功返回
        // 后再提交——pass 2 若抛错，走下面的 catch（不写游标、下轮重试），不能让 half-parsed
        // 会话的计数混进本轮披露。
        let stats: ParseStats | undefined;
        const turns = await adapter.parse(s.ref, { onStats: (value) => { stats = value; } });
        let outsideView: { records: number; messages: number; hint?: string; truncated?: string } | undefined;
        if (stats && stats.outsideView !== null && stats.outsideView > 0) {
          outsideView = {
            records: stats.outsideView,
            messages: stats.outsideViewMessages ?? 0,
            ...(stats.outsideViewHint ? { hint: stats.outsideViewHint } : {}),
            ...(stats.outsideViewTruncated ? { truncated: stats.outsideViewTruncated } : {}),
          };
          outsideSessions += 1;
          outsideRecords += stats.outsideView;
          outsideMessages += stats.outsideViewMessages ?? 0;
          firstOutsidePath ||= escapeControlChars(s.ref.filePath);
          outsideHint ||= stats.outsideViewHint ?? '';
          if (stats.outsideViewTruncated) {
            truncatedSessions += 1;
            firstTruncatedNote ||= stats.outsideViewTruncated;
          }
        }
        // `parse` 成功不代表内容齐全：半行 / 坏行被逐行跳过，这些轮次不进索引，搜不到。
        // 判据与 `prompt` / `usage` 同源（默认 `scanUnparsableJsonLines()`；Codex 的压缩
        // 副本走适配器的 `scanBadLines()` 流式解压，opencode 是 SQLite，返回 0）
        const badScan = adapter.scanBadLines
          ? await adapter.scanBadLines(s.ref)
          : await scanUnparsableJsonLines(s.ref.filePath, { allowMissing: false });
        // 扫描读失败时 `badScan.count` 只是出错前已确认的部分：「内容完整」没有依据。
        // 与 parse 失败同一处置——本轮不写游标、下轮重试；照常写索引会把「未知」缓存成
        // `bad_lines = 0`，之后文件不变就再也不会重新披露，等于把「没扫成」永久讲成「没有坏行」。
        if (badScan.error) {
          badScanFailed += 1;
          // `scanUnparsableJsonLines()` 的 error 已带转义后的路径，这里不再拼一次
          firstBadScanError ||= badScan.error;
          continue;
        }
        const bad = badScan.count;
        // 写索引与解析分开计：磁盘满 / 库只读时 `reindexSession` 会抛错，把它算进
        // 「解析失败」会让人去查会话文件，而会话文件一行都没坏——真问题在本地库这一侧
        let truncatedTexts = 0;
        try {
          truncatedTexts = store.reindexSession({
            cwd,
            sessionId: s.ref.sessionId,
            provider: adapter.id,
            filePath: s.ref.filePath,
            texts: indexTexts(turns),
            mtimeMs: st.mtimeMs,
            size: st.size,
            badLines: bad,
            ...(outsideView ? { outsideView } : {}),
          }).truncatedTexts;
        } catch (error) {
          writeFailed += 1;
          firstWriteError ||= describeStoreErrorReason(error);
          continue;
        }
        n += 1;
        if (bad > 0) {
          badLineSessions += 1;
          badLines += bad;
          firstBadLines ||= escapeControlChars(s.ref.filePath);
        }
        if (truncatedTexts > 0) {
          clippedSessions += 1;
          clippedTexts += truncatedTexts;
          firstClippedPath ||= escapeControlChars(s.ref.filePath);
        }
      } catch (error) {
        /* 单文件失败不阻断；不记录游标，下轮重试 */
        failed += 1;
        // parse 顺带把文件读进来：EACCES / EIO 是「读不出来」，不是「内容格式不对」，
        // 反过来讲会让人去查文件内容而不是权限；适配器自己抛的内容错误本来已是中文，原样保留
        firstError ||= isFileSystemErrorCode((error as NodeJS.ErrnoException).code)
          ? describeSessionReadFailureReason(error)
          : error instanceof Error
            ? error.message
            : String(error);
      }
    }
    if (failed > 0) {
      warnings?.push(`${adapter.id} 有 ${failed} 个会话解析失败，索引未更新（首个错误：${firstError}）`);
    }
    if (writeFailed > 0) {
      // 会话文件没坏，坏的是本地库：说成「解析失败」会把人引去查一堆完好的 .jsonl
      warnings?.push(
        `${adapter.id} 有 ${writeFailed} 个会话解析成功、但写入本地搜索索引失败，这部分内容本轮搜不到` +
          `（首个错误：${firstWriteError}）——会话文件本身没有改动，问题在本地库这一侧（磁盘空间、权限或库被占用）；` +
          `旧索引已保留，腾出空间或修好权限后重跑 search 即可`,
      );
    }
    if (badLineSessions > 0) {
      warnings?.push(
        `${adapter.id} 有 ${badLineSessions} 个会话的文件里有 ${badLines} 行无法解析（截断或损坏），` +
          `这些行的内容没有进索引，搜不到（首个：${firstBadLines}）——先确认该文件是否被截断，` +
          `可从备份恢复后重新 search`,
      );
    }
    if (clippedSessions > 0) {
      warnings?.push(
        `${adapter.id} 有 ${clippedSessions} 个会话里有 ${clippedTexts} 条消息超过单条索引上限 ${FTS_TEXT_LIMIT} 字符，` +
          `只有前段进了索引，超出部分搜不到（首个：${firstClippedPath}）`,
      );
    }
    if (badScanFailed > 0) {
      warnings?.push(
        `${adapter.id} 有 ${badScanFailed} 个会话的坏行无法统计（文件读不出来），这些会话是否缺内容无法确认` +
          `（首个：${firstBadScanError}）——先确认这些文件可读，修好后重新 search`,
      );
    }
    if (outsideSessions > 0) {
      // 视图外的记录还在原生文件里，但 `parse()` 没把它们交进索引：搜不到 ≠ 没聊过。
      // 第 679 轮：有会话回溯中断时，聚合句改说「解析视图之外」并附上中断说明——不能把
      // 归属无法确认的记录讲成「当前分支之外」的干净旁支；`/tree` 的下一步只给至少一个
      // 会话确认有旁支的情况（全部中断时不出现，中断说明里已写明它未必能到达）。
      const stat: SearchOutsideView = {
        provider: adapter.id,
        sessions: outsideSessions,
        records: outsideRecords,
        messages: outsideMessages,
        ...(outsideHint ? { hint: outsideHint } : {}),
        ...(truncatedSessions > 0
          ? { truncatedSessions, ...(firstTruncatedNote ? { truncatedNote: firstTruncatedNote } : {}) }
          : {}),
      };
      const { scale, truncated } = describeOutsideViewStat(stat);
      warnings?.push(
        `${scale}，这些记录没有进搜索索引，搜不到（首个：${firstOutsidePath}）${outsideHint ? `——${outsideHint}` : ''}${truncated}`,
      );
      coverage?.outsideView.push(adapter.id);
      coverage?.outsideViewStats.push(stat);
    }
    if (unreadable > 0) {
      warnings?.push(`${adapter.id} 有 ${unreadable} 个会话读不出文件状态，索引未更新（首个：${firstUnreadable}）`);
    }
    if (occupied > 0) {
      warnings?.push(
        `${adapter.id} 有 ${occupied} 个会话路径不是普通文件（被同名目录或设备文件占住了），本次未更新其索引（首个：${firstOccupied}）`,
      );
    }
    if (
      failed > 0 ||
      writeFailed > 0 ||
      badLineSessions > 0 ||
      badScanFailed > 0 ||
      clippedSessions > 0 ||
      unreadable > 0 ||
      occupied > 0
    ) {
      coverage?.incomplete.push(adapter.id);
    }
    let keepFailed = 0;
    let firstKeepError = '';
    let keepOccupied = 0;
    let firstKeepOccupied = '';
    let keepSharedFailed = 0;
    let firstKeepSharedError = '';
    // 共享容器的库文件在不能证明某条会话还在（第 654 轮）：属于当前容器的索引行要按 id
    // 反查，只有 findById 返回 null 才是「已删除」；不属于当前容器（用户切换过
    // WATCH_OPENCODE_DB 之类）时退回下面的文件存在性判断——旧库文件还在，内容仍可读，
    // 不能因为换了容器就从搜索结果里静默删掉。
    const sharedContainerPath = adapter.sharedSessionFile ? adapter.sharedContainerPath?.() : undefined;
    for (const indexed of store.indexedSessions(cwd, adapter.id)) {
      if (sharedContainerPath !== undefined && indexed.filePath === sharedContainerPath && adapter.findById) {
        try {
          if (await adapter.findById(indexed.sessionId)) continue;
        } catch (error) {
          // 没查成不等于已删除：保留旧行并披露，修好存储后重新 search 即可对齐
          keepSharedFailed += 1;
          firstKeepSharedError ||= `${escapeControlChars(indexed.sessionId)}（${describeSessionReadFailureReason(error)}）`;
          continue;
        }
        store.removeIndexedSession(cwd, adapter.id, indexed.sessionId);
        continue;
      }
      let gone = false;
      try {
        const st = await stat(indexed.filePath);
        // 路径被同名目录 / 设备文件占住，不等于「会话已被删除」：按 gone 删索引会让搜索结果
        // 静默变少，而用户看到的只是「这个目录没聊过」。保留旧行并披露
        if (!st.isFile()) {
          keepOccupied += 1;
          firstKeepOccupied ||= escapeControlChars(indexed.filePath);
          continue;
        }
      } catch (error) {
        // 只有 ENOENT 才算「文件已不存在」。权限 / 路径错误下删索引，等于把「读不到」
        // 当成「没有聊过」：搜索结果会静默变少，权限恢复后还得重新全量解析
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          keepFailed += 1;
          firstKeepError ||= `${escapeControlChars(indexed.filePath)}（${describePathReadFailureReason(error)}）`;
          continue;
        }
        // 游标可能仍记着压缩副本：原生继续该会话后 `.zst` 被删、同名明文写回（第 639 轮）。
        // 会话并没有被删除，删索引会让它在本轮没被枚举到时（典型是排在 Codex 50 条上限之外）
        // 从搜索里静默消失；保留旧行，等它再次进入列表时按明文路径重建游标
        // （filePath 对不上会触发重新解析，内容也会随之更新）。
        if (await expandedCompressedSibling(indexed.filePath)) continue;
        // 另一半生命周期：游标里的明文被原生压缩（原文件被删、同名 `.jsonl.zst` 接管）。
        // 内容没有消失，只是换了副本格式；第 616 轮已确立「建过的索引在默认搜索里仍保留」，
        // 这里删行会让本已能搜到的会话静默变成「没聊过」。副本在（含 0 字节）就保留旧行，
        // 下一次 `--include-compressed` 会按副本路径重新解析并重建游标。
        // 复核得到「文件又在了 / 状态读不出来」同样保守保留，只有确认不在且无副本才删。
        const presence = await sessionFilePresence(indexed.filePath);
        if (presence.state !== 'missing' || compressedCopy(presence)) continue;
        gone = true;
      }
      if (gone) store.removeIndexedSession(cwd, adapter.id, indexed.sessionId);
    }
    if (keepFailed > 0) {
      warnings?.push(
        `${adapter.id} 有 ${keepFailed} 个已索引会话读不出文件状态，索引保留未清理（首个：${firstKeepError}）`,
      );
    }
    if (keepOccupied > 0) {
      warnings?.push(
        `${adapter.id} 有 ${keepOccupied} 个已索引会话的路径不是普通文件（被同名目录或设备文件占住了），索引保留未清理（首个：${firstKeepOccupied}）；恢复该路径后重新 search 即可对齐`,
      );
    }
    if (keepSharedFailed > 0) {
      warnings?.push(
        `${adapter.id} 有 ${keepSharedFailed} 个已索引会话无法确认是否还在共享存储里，索引保留未清理（首个：${firstKeepSharedError}）——先修好该存储（权限、路径或库状态）再重新 search`,
      );
    }
  }
  return n;
}

/** 索引里「来自另一个共享库」的命中：记录路径是旧库，当前库按 id 反查不到。 */
export type OtherContainerHit = {
  provider: string;
  displayName: string;
  sessionId: string;
  recordedPath: string;
  currentPath: string;
};

/** 命中标记的键：同一会话可能有多条片段命中，必须逐条认得出是同一个会话。 */
export function otherContainerHitKey(provider: string, sessionId: string): string {
  return `${provider}\u0000${sessionId}`;
}

/**
 * 标出索引里来自**另一个共享库**的命中（第 656 轮）。
 *
 * `reindexCwd()` 从第 654 轮起对共享容器分两档：属于当前容器的行按 `findById` 反查，
 * null 才清；不属于当前容器的行（两次 search 之间换过 `WATCH_OPENCODE_DB` / 数据目录）
 * 按库文件存在性保留——旧库还在、内容仍可读，删掉会让命中静默变少。但这些行现在
 * **打不开**：`watch open` / `watch prompt` 只在当前容器里按 id 反查，命中片段看起来
 * 完全可用，用户会以为 id 抄错或会话被删。r655 已让打开类入口说「不是当前使用的库」，
 * 搜索这里是最后一个沉默的入口。
 *
 * 判定：记录路径与当前库路径相同 → 当前库，不标；不同 → 先按 id 反查当前库，找到说明
 * 只是路径字符串变了（改名 / 软链），不标；返回 null 才标。反查抛错（库被锁 / 坏掉）时
 * 无法确认，不标也不删——与 r654 / r655 同一口径，不能把「没查成」讲成「在另一个库」。
 */
export async function classifyOtherContainerHits(
  hits: SearchHit[],
  adapters: ProviderAdapter[],
): Promise<{ marked: Map<string, OtherContainerHit>; warnings: string[] }> {
  const marked = new Map<string, OtherContainerHit>();
  const warnings: string[] = [];
  const byProvider = new Map<string, SearchHit[]>();
  for (const h of hits) {
    const list = byProvider.get(h.provider);
    if (list) list.push(h);
    else byProvider.set(h.provider, [h]);
  }
  for (const adapter of adapters) {
    if (!adapter.sharedSessionFile || !adapter.findById || !adapter.sharedContainerPath) continue;
    const providerHits = byProvider.get(adapter.id);
    if (!providerHits?.length) continue;
    let currentPath: string;
    try {
      currentPath = adapter.sharedContainerPath();
    } catch (error) {
      // 当前库路径都解析不出来时无法判断谁在另一个库：不标，但「没判定」必须说出来，
      // 否则命中看起来完全可用，用户打开时才发现打不开。
      warnings.push(
        `无法解析当前 ${adapter.displayName} 库路径（${escapeControlChars(error instanceof Error ? error.message : String(error))}），` +
          '本次没有判定命中的库归属：这些命中既未标记为跨库、也未删除，打开前先确认库可用',
      );
      continue;
    }
    const seen = new Set<string>();
    const paths = new Map<string, number>();
    let unconfirmed = 0;
    let unconfirmedReason = '';
    for (const h of providerHits) {
      if (seen.has(h.sessionId)) continue;
      seen.add(h.sessionId);
      if (pathResolve(h.filePath) === pathResolve(currentPath)) continue;
      try {
        if (await adapter.findById(h.sessionId)) continue; // 路径变了但会话在当前库里（改名 / 软链）
      } catch (error) {
        // 反查没查成：无法确认属于哪个库。不标（别把没查成讲成另一个库），但计数披露，
        // 与 reindexCwd 对同一失败「保留旧行并警告」的处置一致。
        unconfirmed += 1;
        if (!unconfirmedReason) unconfirmedReason = error instanceof Error ? error.message : String(error);
        continue;
      }
      marked.set(otherContainerHitKey(h.provider, h.sessionId), {
        provider: adapter.id,
        displayName: adapter.displayName,
        sessionId: h.sessionId,
        recordedPath: h.filePath,
        currentPath,
      });
      paths.set(h.filePath, (paths.get(h.filePath) ?? 0) + 1);
    }
    if (unconfirmed) {
      warnings.push(
        `搜索命中里有 ${unconfirmed} 条会话无法确认属于当前还是另一个 ${adapter.displayName} 库：按 id 反查当前库失败（${escapeControlChars(unconfirmedReason)}）；` +
          '这些命中既未标记为跨库、也未删除，打开前先确认库可用',
      );
    }
    if (!paths.size) continue;
    const sorted = [...paths.entries()].sort((a, b) => b[1] - a[1]);
    const samples = sorted.slice(0, 2).map(([p]) => escapeControlChars(p));
    const more = sorted.length > 2 ? `，另有 ${sorted.length - 2} 个库` : '';
    const count = sorted.reduce((n, [, c]) => n + c, 0);
    warnings.push(
      `搜索命中里有 ${count} 条会话来自另一个 ${adapter.displayName} 库（记录的是 ${samples.join('、')}${more}，当前使用的是 ${escapeControlChars(currentPath)}）：` +
        `这些会话在当前库里按 id 反查不到，watch open / watch prompt 打不开它们——要读这些命中，先把 ${adapter.displayName} 的库指回记录的那个路径` +
        `${adapter.id === 'opencode' ? '（WATCH_OPENCODE_DB，或恢复原来的数据目录）' : ''}再重试`,
    );
  }
  return { marked, warnings };
}
