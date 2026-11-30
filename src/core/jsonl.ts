import { escapeControlChars } from './display.js';
import { describePathReadFailureReason, isMissingPathError, iterateFileLines } from './read-text.js';

/**
 * 把任意反序列化值收窄为 JSON 普通对象；顶层 null、数组、标量一律返回 null。
 *
 * 与 `scanUnparsableJsonLines` 共用同一判据，防止调用点把 `null`/`[]`/标量当成有效消息或索引记录。
 */
export function asJsonObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 解析单行 JSON 为普通对象；语法错误或非对象 JSON 值（null/数组/标量）统一返回 null。 */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    return asJsonObject(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 单行是否计入「无法解析」：非空且不是 JSON 普通对象（语法坏行与 null/数组/标量同判据）。 */
export function isUnparsableJsonLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed !== '' && parseJsonObject(trimmed) === null;
}

/** `scanUnparsableJsonLines()` 的结果：坏行数与「没扫成」的原因（两者可以同时成立）。 */
export type BadLinesScan = {
  /**
   * 已确认的坏行数。`error` 存在时它不是全文件的计数——出错前读到的行已经数过，
   * 但后面的没读到；调用方可以把两个事实一起说（「已确认 N 行，且未能数完」）。
   */
  count: number;
  /** 扫描没能完成的中文原因（已按 errno 分档）；缺省表示整份文件都扫完了。 */
  error?: string;
};

/**
 * 扫描调用方给定的行源。
 *
 * 给非明文 `.jsonl` 的容器用（目前是 Codex 的 `.jsonl.zst`）：解压由适配器负责，
 * 这里只按同一判据数坏行，并把读 / 解压失败的 errno 与路径按统一格式写进 `error`。
 */
export async function scanUnparsableLines(
  lines: Iterable<string> | AsyncIterable<string>,
  filePath: string,
): Promise<BadLinesScan> {
  let count = 0;
  try {
    for await (const line of lines) {
      if (isUnparsableJsonLine(line)) count++;
    }
    return { count };
  } catch (error) {
    return {
      count,
      error: `${describePathReadFailureReason(error)}：${escapeControlChars(filePath)}`,
    };
  }
}

/**
 * 数一个 JSONL 文件里有多少非空行不是合法 JSON 对象。
 *
 * 各家 `parse` 对坏行一律「跳过继续」：截断的最后一笔、被并发写坏的半行都不会报错，
 * 而 round-trip 校验比对的是「解析后的来源」，跳过的部分在两边都不存在，查不出来。
 * 所以这里单独扫一遍，让调用方把「交接内容可能不完整」披露出去。
 *
 * **必须逐行流式**（2026-11-14，第 88 轮）：以前 `readFile(filePath, 'utf8')` 整份读取，
 * 超过 V8 字符串上限（约 512 MB）时抛 `Invalid string length`，被 `catch` 吞掉后返回 0——
 * 「没扫成」被讲成「没有坏行」，而 r84 的流式 parse 恰恰能正常读这种会话。现在与
 * `iterateFileLines()` 同一条流式路径，峰值内存降到一行。
 *
 * **读失败返回 `{ count, error }`**，由调用方在 warnings / findings 里披露。
 * 默认允许文件缺失（如 Grok 可选的 `updates.jsonl`），此时返回 0。
 * 需要核对本应存在的文件时传 `allowMissing: false`，缺失也会报告原因。
 * 此扫描只处理 `*.jsonl`，其他路径直接返回 0。
 */
export async function scanUnparsableJsonLines(
  filePath: string,
  { allowMissing = true }: { allowMissing?: boolean } = {},
): Promise<BadLinesScan> {
  if (!filePath.endsWith('.jsonl')) return { count: 0 };
  let count = 0;
  try {
    for await (const line of iterateFileLines(filePath)) {
      if (isUnparsableJsonLine(line)) count++;
    }
    return { count };
  } catch (error) {
    if (allowMissing && isMissingPathError(error)) return { count: 0 };
    // 带上路径：这些披露句只给会话 id，不给路径的话「哪个文件读不出来」要靠猜
    return {
      count,
      error: `${describePathReadFailureReason(error)}：${escapeControlChars(filePath)}`,
    };
  }
}

/** 写路径 `--json` 的坏行出口：来源 / 目标各自的已确认坏行数，以及扫描没完成时的原因 */
export type UnparsableLines = { source?: BadLinesScan; target?: BadLinesScan };
export type UnparsableLinesField = { unparsableLines?: UnparsableLines };

/**
 * 把来源 / 目标两侧的坏行扫描收成一个结构化字段（`switch` / `open --from` / `open --to` 共用）。
 *
 * 坏行被各家 `parse` 静默跳过：来源侧意味着写过去的内容可能缺一段，目标侧意味着增量判定
 * 可能偏多、重复追加。两句中文 warnings 早就有，但脚本读到的只是一次普通的成功。
 * 只在有坏行（`count > 0`）或扫描没完成（`error`）时输出对应一侧；两侧都干净时不输出——
 * 所以字段缺席只在扫描完成时才等于「没有坏行」，`error` 存在时 `count` 是下界。
 */
export function unparsableLinesField(
  source?: BadLinesScan | null,
  target?: BadLinesScan | null,
): UnparsableLinesField {
  const pick = (scan?: BadLinesScan | null): BadLinesScan | null =>
    scan && (scan.count > 0 || scan.error)
      ? { count: scan.count, ...(scan.error ? { error: scan.error } : {}) }
      : null;
  const s = pick(source);
  const t = pick(target);
  if (!s && !t) return {};
  return { unparsableLines: { ...(s ? { source: s } : {}), ...(t ? { target: t } : {}) } };
}

/**
 * `scanUnparsableJsonLines()` 的严格版本：读失败直接抛错。
 *
 * 只给「已经确认文件可读」的调用方与测试用；所有用户面入口都应走 `scan` 并在
 * warnings / findings 里披露 `error`——辅助扫描不该因为一个文件读不出来就终止整条命令。
 */
export async function countUnparsableJsonLines(filePath: string): Promise<number> {
  const scan = await scanUnparsableJsonLines(filePath, { allowMissing: false });
  if (scan.error) {
    throw new Error(`无法统计 ${escapeControlChars(filePath)} 的坏行：${scan.error}`);
  }
  return scan.count;
}

/**
 * 「0 轮」这一档统一的原因措辞：坏行优先，扫描读不出来单列，都没有才说可能是合法空会话。
 *
 * parse 跳过坏行后，截断 / 损坏的 JSONL 与 `watch new` 建出的合法空会话都返回 0 轮。
 * 这几档的下一步完全不同（恢复备份 / 先确认可读 / 继续聊），任何只说「刚建出来或内容被清空」
 * 的文案都会把人引错方向。所有 0 轮披露共用这一句，避免各入口再分叉。
 */
export function describeZeroTurnReason(
  scan: BadLinesScan,
  emptyFallback: string,
  consequence?: string,
): string {
  const failure = describeBadLinesScanFailure(
    scan,
    '文件',
    '是否真的只有 0 轮无法确认——先确认该文件可读再重试',
  );
  if (scan.count > 0) {
    return (
      `文件里有 ${scan.count} 行无法解析（截断或损坏），这些内容已被跳过——更可能是文件被截断或损坏，不能当成「刚建出来的空会话」` +
      `${failure ? `；${failure}` : ''}${consequence ? `；${consequence}` : ''}`
    );
  }
  if (failure) return `${failure}${consequence ? `；${consequence}` : ''}`;
  return `${emptyFallback}${consequence ? `；${consequence}` : ''}`;
}

/**
 * 0 轮结论里「打开的是空会话」只对确认干净的空会话成立。
 *
 * parse 跳过坏行后，截断 / 损坏的文件同样解析出 0 轮：此时正文已按 `describeZeroTurnReason`
 * 说过「不能当成刚建出来的空会话」，再补一句「resume 打开的是空会话」就自相矛盾；
 * 扫描没完成时连 0 轮本身都无法确认。这里只在 `count === 0` 且无 `error` 时返回 `claim`，
 * 调用方把「下一步」等其余事实留在 `claim` 之外，仍可照常披露。
 */
export function zeroTurnResumeClaim(scan: BadLinesScan, claim: string): string {
  return scan.count === 0 && !scan.error ? claim : '';
}

/** 以不透明的 `key` 连接边与节点。`provider` 和 `sessionId` 保留库里的原值。 */
export type LineageNode = { key: string; provider: string; sessionId: string };

/**
 * 血缘边：`at` 缺失（或不是有限数字）时为 `null`，不拿 0 冒充 1970 年。
 *
 * 一条边的两端来自同一条 `switch_events`，节点身份不因时间缺失而丢掉。
 */
export type LineageEdge = { from: string; to: string; at: number | null };

/**
 * `skipped` 是引用损坏、没能进入图的切换记录数。
 *
 * 0 以外必须由调用方披露：图少了一条边仍是「派生结果」，不能静默当成完整血缘。
 * 它计的是记录条数，不是缺字段的个数（一条记录只算一次）。
 */
export type LineageGraph = { nodes: LineageNode[]; edges: LineageEdge[]; skipped: number };

/** 只收形状完整的引用；损坏库里缺字段 / 非字符串的 ref 不能把 `status` 打挂。 */
function lineageRef(value: unknown): { provider: string; sessionId: string } | null {
  if (typeof value !== 'object' || value === null) return null;
  const ref = value as { provider?: unknown; sessionId?: unknown };
  return typeof ref.provider === 'string' &&
    ref.provider !== '' &&
    typeof ref.sessionId === 'string' &&
    ref.sessionId !== ''
    ? { provider: ref.provider, sessionId: ref.sessionId }
    : null;
}

/** 先编码字段内的转义符和分隔符，再转义控制字符，使不同原值始终生成不同键。 */
function lineageKeyPart(value: string): string {
  return escapeControlChars(value.replaceAll('%', '%25').replaceAll('\\', '%5C').replaceAll(':', '%3A'));
}

/**
 * 从已有链历史派生只读的血缘图：节点是确认过的会话身份，边是 switch_events 记下的交接。
 *
 * 与 Möbius（TardisBooo/Mobius）把重复交接记录为 persistent handoff graph、强调从交接
 * 回到来源会话与消息范围而不是只给摘要的做法同向；这里更窄：只从本目录当前链的
 * `history` 派生已确认的会话身份与切换边，不猜被删会话、不把摘要当节点、也不写库。
 * 入参不是数组时返回 null：调用方据此区分「历史读不出来」与「没有历史」（后者是空图）。
 *
 * `key` 的两段分别编码后再拼接，以保留会话身份并避免终端控制字符。下游应直接按 `key` 做等值连接。
 */
export function lineageFromHistory(history: unknown): LineageGraph | null {
  if (!Array.isArray(history)) return null;
  const nodes = new Map<string, LineageNode>();
  const edges: LineageEdge[] = [];
  let skipped = 0;
  const keyOf = (ref: { provider: string; sessionId: string }): string =>
    `${lineageKeyPart(ref.provider)}:${lineageKeyPart(ref.sessionId)}`;
  const addNode = (ref: { provider: string; sessionId: string }): void => {
    const key = keyOf(ref);
    if (!nodes.has(key)) nodes.set(key, { key, provider: ref.provider, sessionId: ref.sessionId });
  };
  for (const event of history) {
    if (typeof event !== 'object' || event === null) {
      skipped++;
      continue;
    }
    const { fromRef, toRef, createdAt } = event as {
      fromRef?: unknown;
      toRef?: unknown;
      createdAt?: unknown;
    };
    const to = lineageRef(toRef);
    if (!to) {
      // 没有目标就没有可确认的身份，整条记录进不了图；计数后交给调用方披露。
      skipped++;
      continue;
    }
    const hasFrom = fromRef !== null && fromRef !== undefined;
    const from = lineageRef(fromRef);
    if (hasFrom && !from) {
      // 目标仍是一个确认过的身份，先记节点；边因来源损坏而省略，但要计数。
      addNode(to);
      skipped++;
      continue;
    }
    // 没有来源的 switch_events 仍然确认了一个会话身份（adopt / new 的首次绑定）；只记节点。
    if (!from) {
      addNode(to);
      continue;
    }
    addNode(from);
    addNode(to);
    edges.push({
      from: keyOf(from),
      to: keyOf(to),
      at: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null,
    });
  }
  return { nodes: [...nodes.values()], edges, skipped };
}

/**
 * 扫描没完成时的披露句；扫完了返回 `null`。
 *
 * `subject` 由调用方带上会话 / 链的标识（不含路径，路径在 `error` 前的场景里已由各处声明）；
 * `consequence` 说明「数不出坏行」在这次操作里意味着什么、下一步做什么——同一句
 * 「无法统计」在交接、增量判定、索引、对账里的后果不一样，不能一处写死。
 */
export function describeBadLinesScanFailure(
  scan: BadLinesScan,
  subject: string,
  consequence: string,
): string | null {
  if (!scan.error) return null;
  return `${subject}的坏行无法统计：${scan.error}；${consequence}`;
}
