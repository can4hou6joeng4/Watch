import type { ProviderAdapter } from '../providers/adapter.js';
import { escapeControlChars } from './display.js';
import { scanUnparsableJsonLines, type BadLinesScan } from './jsonl.js';
import { emptySessionFileReasonFromStat, sessionFilePresence } from './read-text.js';
import type { SessionRef } from './types.js';

/**
 * 用量数据源里有无法解析的行时，给出一句「合计可能偏少」的说明；没有坏行返回 `null`。
 *
 * 各家 `sessionUsage` 都是逐行解析会话文件（grok 读的是同目录的 `updates.jsonl`，见适配器的
 * `sessionUsagePath()`），坏行一律 `continue` 跳过：被截断的最后一笔、被并发写坏的半行都不报错，
 * 于是 `watch usage` 的合计**静默偏少**，`open` 摘要里的 `usage` 与桌面端同样跟着少——两条通道
 * 都分不出「少算了」与「本来就这么多」。
 *
 * 内容这一侧早已披露过：`handoff()`（来源 / 目标）、`planOpenInProvider`、`openSession --from`
 * 都用 `scanUnparsableJsonLines()` 说过「有 N 行无法解析，交接内容可能不完整」。这里补的是同一条
 * 线上**最后没接上的一半**：内容披露了，用量没有。判据仍是那一个函数，不另写一套扫描。
 *
 * opencode 是 SQLite（非 `.jsonl`），`scanUnparsableJsonLines()` 直接返回 0，不会冒这句；
 * 文件不存在（grok 的 `updates.jsonl` 缺失）返回 0，那一档由 `usageSidecarProblem()` 说清。
 * 但**读不出来不是「没有坏行」**（2026-11-14，第 88 轮）：扫描失败时同样给出一句披露，
 * 说明合计可能偏少且无法确认程度，不能把「没扫成」静默成 0。
 */
export async function usageBadLinesReason(
  adapter: ProviderAdapter,
  ref: SessionRef,
  label: string,
): Promise<string | null> {
  return (await usageBadLinesDetail(adapter, ref, label))?.reason ?? null;
}

/**
 * `usageBadLinesReason()` 的结构化版本：调用方既要那句完整说明，也要**行数**。
 *
 * `watch prompt` 把用量数字写进会被复制走的文档，披露句要短（括注在数字后面），而 stderr 上的
 * 警告要完整（带路径与下一步）——同一份扫描喂两个形状，不能为了短句再扫一遍文件。
 * 判据仍只有 `scanUnparsableJsonLines()` 一处。
 *
 * 扫描失败也返回一项（`count` 是已确认的行数，可能为 0）：消费方据此在正文里写「无法确认」，
 * 而不是把「没扫成」当成「没有坏行」。
 *
 * `knownScan`：调用方已经扫过**同一个文件**时传入（`watch inspect` 的内容坏行扫描与用量扫描
 * 在绝大多数 provider 上是同一份 `ref.filePath`），省掉一次整文件重扫。只在用量数据源就是
 * `ref.filePath` 时生效——旁路文件（grok 的 `updates.jsonl`）绝不能拿内容扫描的结果顶替。
 */
export async function usageBadLinesDetail(
  adapter: ProviderAdapter,
  ref: SessionRef,
  label: string,
  { knownScan }: { knownScan?: BadLinesScan } = {},
): Promise<{ count: number; reason: string; scanFailed?: boolean; scanError?: string } | null> {
  const usagePath = adapter.sessionUsagePath?.(ref);
  const filePath = usagePath ?? ref.filePath;
  // 旁路用量文件（Grok 的 updates.jsonl）可以缺失，缺失 = 没有用量记录；
  // 会话自己的文件是本轮刚 parse 过的，缺了就必须报告，不能当成「没有坏行」。
  const allowMissing = usagePath !== undefined && usagePath !== ref.filePath;
  // 用量数据源就是会话文件时，走适配器的 `scanBadLines()`：Codex 的 `.jsonl.zst`
  // 必须流式解压后再数行，直接把压缩字节按行喂给 JSON 判据会把副本整份算成坏行。
  const scan =
    knownScan && filePath === ref.filePath
      ? knownScan
      : filePath === ref.filePath && adapter.scanBadLines
        ? await adapter.scanBadLines(ref)
        : await scanUnparsableJsonLines(filePath, { allowMissing });
  if (scan.error) {
    return {
      count: scan.count,
      scanFailed: true,
      scanError: scan.error,
      reason:
        `${label}的用量数据源 ${escapeControlChars(filePath)} 坏行无法统计：${scan.error}；` +
        `合计可能偏少且无法确认程度——先确认该文件可读再重试，以原生 CLI 显示的用量为准`,
    };
  }
  const bad = scan.count;
  if (bad === 0) return null;
  return {
    count: bad,
    reason:
      `${label}的用量数据源 ${escapeControlChars(filePath)} 有 ${bad} 行无法解析（截断或损坏），这些行的用量没有计入：` +
      `合计可能偏少——先确认该文件是否被截断（可从备份恢复），再以原生 CLI 显示的用量为准`,
  };
}

/**
 * 用量来自**旁路文件**时（`sessionUsagePath(ref) !== ref.filePath`），查一次那个文件本身。
 * 没有旁路文件、或旁路文件就是 `ref.filePath`（绝大多数 provider）时返回 `null`。
 *
 * `sessionUsage` 返回 `null` 有两种含义：「这家原生没有用量记录」与「用量文件是空的」。
 * 消费方（`chainUsage()` 与 `open` 的三处）在 `null` 时会 `stat` 一次 `ref.filePath` 分开，
 * 但 grok 的用量在 `updates.jsonl` 而 `ref.filePath` 是 `chat_history.jsonl`——拿后者去判，
 * 健康的历史文件会把「用量文件已被截成 0 字节」照常判成 present + 非 0 字节，
 * 于是整份报告说「1 个无 usage 数据的会话」，把内容已丢失讲成「这家没有用量数据」
 * （两者的下一步相反：没有数据没什么可做，空文件只能从备份恢复）。
 *
 * **旁路文件不存在是正常事实**（grok 的快照 / 更老会话只有 chat_history，没有 updates.jsonl），
 * 这一档必须保持「没有用量记录」，不能冒「文件丢了」——所以只有 `unknown` / 非普通文件 /
 * 0 字节三档返回原因。
 */
export async function usageSidecarProblem(
  adapter: ProviderAdapter,
  ref: SessionRef,
  label: string,
): Promise<string | null> {
  const usagePath = adapter.sessionUsagePath?.(ref);
  if (!usagePath || usagePath === ref.filePath) return null;
  const presence = await sessionFilePresence(usagePath);
  if (presence.state === 'missing') return null;
  if (presence.state === 'unknown') {
    return (
      `${label}的用量数据源 ${escapeControlChars(usagePath)} 状态无法确认：${presence.reason}；` +
      `合计可能偏少——先确认该文件可读再重试`
    );
  }
  if (!presence.isFile) {
    return (
      `${label}的用量数据源 ${escapeControlChars(usagePath)} 现在不是普通文件（被同名目录或设备文件占住了）；` +
      `合计可能偏少——先恢复该路径再重试`
    );
  }
  const emptied = emptySessionFileReasonFromStat(
    { isFile: () => presence.isFile, size: presence.size },
    usagePath,
    '用量数据源',
  );
  if (!emptied) return null;
  return (
    `${label}的${emptied}；合计已经少了它的用量——如果它本该有数据，` +
    `先从备份恢复该文件再重试（Watch 不会替你重建用量）`
  );
}

/**
 * 内容文件（`parse()` 读的那份）坏行扫描：只在用量来自旁路文件时调用。
 *
 * `usageBadLinesDetail()` 扫的是 `sessionUsagePath()`，grok 指向 `updates.jsonl`；
 * `chat_history.jsonl` 被截断的半行既不会被 parse 报错，也不会计入用量坏行。
 * `zeroTurn` 决定措辞：只有 `usage === null` 的 0 轮分支才能说「解析出 0 轮、不能当空会话」；
 * 已经读到旁路用量时，内容坏行只说明对话可能不完整，不能反过来把用量说成没读到。
 * 同文件 provider 的坏行已由用量侧覆盖，不重复扫。
 */
export async function usageContentBadLinesDetail(
  adapter: ProviderAdapter,
  ref: SessionRef,
  label: string,
  options: { zeroTurn?: boolean } = {},
): Promise<{ count: number; reason: string; scanFailed?: boolean; scanError?: string } | null> {
  const usagePath = adapter.sessionUsagePath?.(ref);
  if (!usagePath || usagePath === ref.filePath) return null;
  const zeroTurn = options.zeroTurn === true;
  const scan = await scanUnparsableJsonLines(ref.filePath, { allowMissing: false });
  const description = escapeControlChars(ref.filePath);
  if (scan.error) {
    return {
      count: scan.count,
      scanFailed: true,
      scanError: scan.error,
      reason:
        `${label}的内容文件 ${description} 坏行无法统计：${scan.error}；` +
        (zeroTurn
          ? '无法确认它是不是合法空会话'
          : '无法确认对话内容是否完整') +
        '——先确认该文件可读再重试' +
        (zeroTurn ? '' : '；这条会话的用量仍来自旁路文件并已计入合计'),
    };
  }
  if (scan.count === 0) return null;
  return {
    count: scan.count,
    reason:
      `${label}的内容文件 ${description} 有 ${scan.count} 行无法解析（截断或损坏），` +
      (zeroTurn
        ? '解析出 0 轮：不能当作合法空会话（Watch 无法确认它本来有内容还是没有）'
        : '对话内容可能不完整；这条会话的用量仍来自旁路文件并已计入合计') +
      '——可在原生 CLI 里打开确认，或从备份恢复该文件再重试',
  };
}

/**
 * `parse()` 读的内容文件本身的可用性：只在用量来自旁路文件、且 `usage !== null` 时调用。
 *
 * `chainUsage()` 的 presence / 0 字节检查原先整块挂在 `usage === null` 分支里：
 * grok 的内容文件被截成 0 字节、被删掉或被同名目录占住，只要 `updates.jsonl` 还留着用量，
 * 报告就照常给出合计、一句警告都没有——「对话已经没了」在 usage 这条线上完全看不见。
 * 这里复用 `sessionFilePresence()` 的同一套分档，但结果只进 warnings /
 * `byProvider[].contentProblem`，不改 count、不动 total：用量确实读到了，
 * 不能把「内容丢了」说成「用量也没统计」。
 */
export async function usageContentFileProblem(
  adapter: ProviderAdapter,
  ref: SessionRef,
  label: string,
): Promise<string | null> {
  const usagePath = adapter.sessionUsagePath?.(ref);
  if (!usagePath || usagePath === ref.filePath) return null;
  const presence = await sessionFilePresence(ref.filePath);
  const description = escapeControlChars(ref.filePath);
  if (presence.state === 'missing') {
    return (
      `${label}的内容文件 ${description} 已不存在；对话内容已丢失，` +
      `这条会话的用量仍来自旁路文件并已计入合计——如果它本该有内容，` +
      `先从备份恢复该文件再重试（Watch 不会替你重建对话内容）`
    );
  }
  if (presence.state === 'unknown') {
    return (
      `${label}的内容文件 ${description} 状态无法确认：${presence.reason}；` +
      `无法确认对话内容是否完整——先确认该文件可读再重试`
    );
  }
  if (!presence.isFile) {
    return (
      `${label}的内容文件 ${description} 现在不是普通文件（被同名目录或设备文件占住了）；` +
      `无法确认对话内容是否完整——先恢复该路径再重试`
    );
  }
  const emptied = emptySessionFileReasonFromStat(
    { isFile: () => presence.isFile, size: presence.size },
    ref.filePath,
    '内容文件',
  );
  if (!emptied) return null;
  return (
    `${label}的${emptied}；对话内容已丢失，` +
    `这条会话的用量仍来自旁路文件并已计入合计——如果它本该有内容，` +
    `先从备份恢复该文件再重试（Watch 不会替你重建对话内容）`
  );
}
