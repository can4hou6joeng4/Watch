import { stat } from 'node:fs/promises';
import { ToolResultPairing } from '../../core/tool-pairing.js';
import { iterateFileLines, readRegularFileText } from '../../core/read-text.js';
import { dirname, join } from 'node:path';
import { ensureAssistant, formatUnknownTypeCounts, normalizeUserText, preUserRecordsNote, pushEvent, stripEmptyEvents, summarize, WATCH_CONTEXT_DISCLOSURE_PREFIX } from '../../core/rich.js';
import { asJsonObject, parseJsonObject } from '../../core/jsonl.js';
import { clipCodePoints } from '../../core/display.js';
import { isoFromEpochMs } from '../../core/time.js';
import type { ProcessEvent, SessionRef, UnifiedTurn } from '../../core/types.js';
import { grokFailureDisclosure, grokTailFailed } from './failure.js';
import { describeGrokCheckpoints, grokUpdateScan } from './usage.js';

type ChatLine =
  | { type: 'system'; content: string }
  | { type: 'user'; content: unknown }
  | {
      type: 'assistant';
      content?: string;
      tool_calls?: Array<{ id?: string; name?: string; arguments?: string }>;
      model_id?: string;
    }
  | { type: 'tool_result'; tool_call_id?: string; content?: unknown }
  | {
      type: 'reasoning';
      id?: string;
      summary?: Array<{ type?: string; text?: string }>;
      encrypted_content?: string;
      status?: string;
    }
  | { type: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return asJsonObject(value);
}

/**
 * 消息 `content` → 文本 + 未识别块的计数。
 *
 * grok 的 user / assistant `content` 既可能是字符串，也可能是内容块数组。以前只有
 * `extractUserText()` 处理 user 侧且只认 `type: 'text'` 的块，其余块（图片等）连同内容
 * 一起消失；assistant 侧更直接——`typeof r.content === 'string' ? … : ''`，一条数组形状的
 * 回复会被当成空文本，如果它同时没有 tool_calls，整条回复就此不见。`watch prompt` 与转入的
 * 目标会话里都少一段，而 round-trip 只比 thinking / tool_call / tool_result，拦不住。
 *
 * 未知块按 `type×n` 计数写进正文（与 claude / pi 同一口径），让只含未知块的消息仍然成为一轮。
 * `null` / `undefined` 是正常的「这条消息没有文本」（带 tool_calls 的 assistant 行就是如此），
 * 不计数。
 */
function extractContent(content: unknown): { text: string; unknown: Map<string, number> } {
  const unknown = new Map<string, number>();
  if (typeof content === 'string') return { text: content, unknown };
  if (!Array.isArray(content)) {
    // null / undefined 是「这条消息没有文本」的正常形状（带 tool_calls 的 assistant 行），
    // 不计数；对象 / 数字等坏形状以前与它压成同一档，整段内容消失且没有任何披露。
    if (content !== null && content !== undefined) unknown.set('content 不是数组或字符串', 1);
    return { text: '', unknown };
  }
  const parts: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (b?.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
      continue;
    }
    const type = b && typeof b.type === 'string' && b.type ? b.type : '（非对象内容块）';
    unknown.set(type, (unknown.get(type) ?? 0) + 1);
  }
  return { text: parts.join('\n'), unknown };
}

function unknownBlockNote(unknown: Map<string, number>): string {
  if (unknown.size === 0) return '';
  const total = [...unknown.values()].reduce((a, b) => a + b, 0);
  const counts = formatUnknownTypeCounts(unknown);
  return `[Grok 记录里有 ${total} 个未识别的消息块（${counts}），Watch 暂不解析：这部分原始内容没有并入交接，需要时请在原生 Grok 里查看]`;
}

/**
 * `chat_history.jsonl` 顶层记录类型里 Watch 明确认识的五种。
 *
 * `system` 只承载系统提示，解析时本来就不进入对话；其余四种各有分支。未知类型以前直接
 * 落到循环末尾 `continue`，连同其中的内容一起消失——与消息块未知类型同一类问题，只是
 * 发生在更外层。`plan` 等记录是否属于正常元数据没有公开契约，所以不猜它「一定不重要」：
 * 只计数、在交接披露里点名类型，让读者自己去原生 Grok 核对。
 */
const KNOWN_TOP_LEVEL_TYPES = new Set(['system', 'user', 'assistant', 'tool_result', 'reasoning']);

function unknownTopLevelNote(unknown: Map<string, number>): string {
  if (unknown.size === 0) return '';
  const total = [...unknown.values()].reduce((a, b) => a + b, 0);
  const counts = formatUnknownTypeCounts(unknown);
  return `Grok 的 chat_history.jsonl 有 ${total} 条未识别的顶层记录（${counts}），Watch 暂不解析：无法确认其中是否包含对话内容，这些记录没有并入交接；需要时请在原生 Grok 里核对。`;
}

/** 把 `tool_calls[].arguments` 还原成 `ProcessEvent.input`；写后校验的期望也走这里。 */
export function parseToolArguments(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw ?? {};
}

/**
 * 工具结果正文（第 260 轮）：`tool_result.content` 由上游写成字符串，但我们的消息联合里
 * 它是可选的。缺省 / null 以前直接进 `JSON.stringify(undefined)` → 返回 undefined
 * （类型标注写的是 string），随后 `summarize(undefined, …)` 对 undefined 调 `.split`，
 * **整条会话解析抛 TypeError**——`open` / `handoff` / `prompt` 全部失败，用户只会看到
 * 一个与工具结果无关的英文异常。现在缺省与 null 按「没有正文」返回空串（与空字符串
 * content 同一档），其余形状仍序列化。
 */
function parseToolOutput(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    const text = JSON.stringify(raw);
    return typeof text === 'string' ? text : String(raw);
  } catch {
    return String(raw);
  }
}

export async function parseGrokSession(ref: SessionRef): Promise<UnifiedTurn[]> {
  const turns: UnifiedTurn[] = [];
  const pairing = new ToolResultPairing(turns, 'grok', 'Grok');
  let sawUser = false;
  // 首条用户消息之前的助手行 / 工具结果 / 思考记录：只计数，解析结束后披露（第 252 轮）。
  const preUser = { assistant: 0, process: 0 };
  // 顶层未知类型按 type×n 汇总，解析结束后写成一条上下文披露；不改轮次正文，
  // 否则来源日志只多一条元数据时 turnKey 会漂移，diffTurns 会把旧提问当成新增重放。
  const unknownTopLevel = new Map<string, number>();
  // 会话级按 callId 去重：CLI 会在行内重复登记调用，resume 重放还会让同一调用跨代再现，
  // 同一 callId 语义上就是一次调用，只保留首次
  const seenCallIds = new Set<string>();
  const seenResultIds = new Set<string>();
  // chat_history.jsonl 行内无时间戳；用同目录 summary.json 的真实 created_at 做会话锚点，
  // 行程内单调 +1ms 递增，避免历史消息被打上 `now()` 造成的重放漂移。
  const anchor = await grokAnchorMs(ref.filePath);
  // 先把可解析的行收齐：锚点若来自文件 mtime，它代表「文件最后一次被写」——
  // 也就是**最后一条记录**的位置，必须知道行数才能把时间铺在它之前（见 grokAnchorMs）
  const records: Record<string, unknown>[] = [];
  // 逐行流式读取：本机 chat_history 最大 32 MB，但格式没有上限，整份 `readFile` 在超过
  // V8 字符串上限（约 512 MB）时会抛 `Invalid string length`，把完好的会话讲成读取失败
  for await (const line of iterateFileLines(ref.filePath)) {
    if (!line.trim()) continue;
    const r = parseJsonObject(line);
    if (r) records.push(r);
  }
  const base = anchor === null ? null : anchor.fromMtime ? anchor.ms - (records.length - 1) : anchor.ms;
  // 锚点越界的条数：`created_at` 恰好落在可表示上限（+275760-09-13T00:00:00.000Z =
  // 8.64e15）时，`Date.parse` 为有限值、第一行合法，第二行 `+index` 就越出 `toISOString()`
  // 的范围并抛 `RangeError`——整条会话解析失败，`watch prompt` / `open` / `switch` 全打不开
  // （第 282 轮，`isoFromEpochMs()` 是现成的守卫）。置空不编造时间，并在这条会话上披露。
  let timestampOverflow = 0;

  for (let lineIndex = 0; lineIndex < records.length; lineIndex += 1) {
    const r = records[lineIndex];
    const type = typeof r.type === 'string' ? r.type : '';
    const stamp = grokTimestamp(base, lineIndex);
    const timestamp = stamp.text;
    if (stamp.overflow) timestampOverflow += 1;

    if (!KNOWN_TOP_LEVEL_TYPES.has(type)) {
      const label = type || '（缺 type）';
      // 存原文：转义、截断与有界汇总统一在渲染时做（formatUnknownTypeCounts）。
      unknownTopLevel.set(label, (unknownTopLevel.get(label) ?? 0) + 1);
      continue;
    }

    if (type === 'user') {
      const extractedContent = extractContent(r.content);
      const text = normalizeUserText(
        [extractedContent.text, unknownBlockNote(extractedContent.unknown)].filter(Boolean).join('\n\n'),
      );
      if (!text) continue;
      sawUser = true;
      turns.push({ role: 'user', text, timestamp });
      continue;
    }

    if (type === 'assistant') {
      if (!sawUser) { preUser.assistant += 1; continue; }
      const extractedContent = extractContent(r.content);
      const content = [extractedContent.text, unknownBlockNote(extractedContent.unknown)]
        .filter(Boolean)
        .join('\n\n');
      const toolCalls = Array.isArray(r.tool_calls) ? r.tool_calls : [];
      // 重放行可能整行只有已出现过的调用：不建空助手轮，否则后面会留下一个
      // 没有任何 tool_call 的轮次，写入侧无法配对（见下方 tool_result 分支）。
      const freshCalls = toolCalls.filter((tc) => {
        const id = typeof asRecord(tc)?.id === 'string' ? (asRecord(tc)!.id as string) : undefined;
        return !(id && seenCallIds.has(id));
      });
      if (!content.trim() && freshCalls.length === 0) continue;

      // Grok 把 tool_calls 和最终文本拆成两条 assistant 行；
      // 解析时合并回同一个 UnifiedTurn，保持 round-trip 稳定。
      if (content.trim() && toolCalls.length === 0) {
        const prev = turns.at(-1);
        if (
          prev?.role === 'assistant' &&
          (prev.events ?? []).some((e) => e.kind === 'tool_call')
        ) {
          prev.text = prev.text ? `${prev.text}\n\n${content}` : content;
          continue;
        }
      }

      const assistant = ensureAssistant(turns, timestamp, 'grok');
      // 同一助手轮可能由多条 assistant 行组成（工具轮前后的说明 + 最终答复）：
      // 后一行覆盖前一行会静默丢掉前面的正文（第 708 轮审计，真实采样 221 行 / 14582 字符）。
      // 与上方工具轮合并分支同一拼接口径；Grok 没有可承载中间说明的 text 事件通道。
      if (content.trim()) assistant.text = assistant.text ? `${assistant.text}\n\n${content}` : content;
      for (const tc of freshCalls) {
        const t = asRecord(tc);
        if (!t) continue;
        const name = typeof t.name === 'string' ? t.name : 'tool';
        const callId = typeof t.id === 'string' ? t.id : undefined;
        // 同一行里也可能重复登记同一调用（Grok CLI 的真实形态），只留首个
        if (callId && seenCallIds.has(callId)) continue;
        if (callId) seenCallIds.add(callId);
        pairing.call(assistant, {
          kind: 'tool_call',
          name,
          callId,
          input: parseToolArguments(t.arguments),
          summary: `${name}: ${clipCodePoints(typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments ?? {}), 200).text}`,
          detail: typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments ?? {}),
          timestamp,
          provider: 'grok',
        });
      }
      continue;
    }

    if (type === 'tool_result') {
      if (!sawUser) { preUser.process += 1; continue; }
      const callId = typeof r.tool_call_id === 'string' ? r.tool_call_id : undefined;
      // 重放历史里同一调用的 result 也会跨代再现，同 id 只留首个
      if (callId && seenResultIds.has(callId)) continue;
      const output = parseToolOutput(r.content);
      const paired = pairing.result({
        kind: 'tool_result',
        callId,
        summary: summarize(output, '工具返回'),
        detail: output,
        timestamp,
        provider: 'grok',
      });
      // 只去重已配对结果的重放；早到的孤立结果不能遮住之后的真实返回。
      if (paired && callId) seenResultIds.add(callId);
      continue;
    }

    if (type === 'reasoning') {
      if (!sawUser) { preUser.process += 1; continue; }
      const last = ensureAssistant(turns, timestamp, 'grok');
      const summaryParts = Array.isArray(r.summary)
        ? r.summary
            .map((s) => {
              const rec = asRecord(s);
              return typeof rec?.text === 'string' ? rec.text : '';
            })
            .filter(Boolean)
            .join('\n')
        : '';
      const text = summaryParts || (r.encrypted_content ? '思考中…（加密）' : '思考中…');
      pushEvent(last, {
        kind: 'thinking',
        summary: summarize(text, '思考中…'),
        detail: text,
        timestamp,
        provider: 'grok',
      });
      continue;
    }
  }

  pairing.finish();
  return attachGrokSidecars(ref.filePath, stripEmptyEvents(turns), unknownTopLevel, preUserRecordsNote('Grok', preUser.assistant, preUser.process), timestampOverflow);
}

/**
 * 把同目录 `updates.jsonl` 里的逐轮用量挂回 assistant 轮，并披露上下文压缩次数。
 *
 * 用量不在 `chat_history.jsonl`（本函数读的那份），而在 `updates.jsonl`——原生 `/resume`
 * 与 session restore 的权威日志，写出侧 `buildGrokUpdateLines()` 也把 `turn.usage` 写在那里。
 * 以前这里从不填 `turn.usage`，于是 **grok → 任何别家的转入一律写 0/0**，而同一次 `open`
 * 的 note 还写着「来源 Grok 用量 in=… out=…（已在对账中携带）」——信息层读了、搬运层没读。
 * 与 codex `token_count` / claude 缓存两块完全同源。
 *
 * **数量对不上就不挂**：`turn_completed` 与 assistant 轮一一对应（写出侧每轮恰好一条），
 * 数量不等说明有一侧被截断或重放，按顺序硬套会把第 N 轮的用量挂到别人头上——宁可不填，
 * 也不能编一个看似合理却错位的数（同 pi 不猜多 assistant 轮的既有取舍）。
 *
 * **`compaction_checkpoint` 只披露、不还原**：它表示 Grok 压缩过上下文。第 257 轮起按
 * `checkpoint_file`（只允许会话目录 `compaction_checkpoints/` 下的相对路径）只读规模：
 * `compacted_history` 的条数与 role 计数、schema_version；快照正文一律不复制、不拼进交接。
 * 文件缺失 / 路径不安全 / 读取失败 / 无法解析 / 体积过大分别计数披露。披露写成
 * `WATCH_CONTEXT_DISCLOSURE_PREFIX` 事件，由 `findContextDisclosure()` 汇入
 * prompt 头部、handoff warnings 与 open 三处。
 *
 * 读不出来同样不挂且不抛：用量是辅助数据，`updates.jsonl` 坏了不该让可读的内容交接失败；
 * 信息层 `grokSessionUsage()` 会在 `usage` / `open` 的 `warnings` 里单独报这个读取失败。
 */
async function attachGrokSidecars(
  chatPath: string,
  turns: UnifiedTurn[],
  unknownTopLevel: Map<string, number>,
  preUserNote: string | null = null,
  timestampOverflow = 0,
): Promise<UnifiedTurn[]> {
  // 不让纯工具轮的空正文被披露文本替换；有真实用户轮或非空助手正文才挂载声明。
  const carrier = [...turns].reverse().find((turn) => turn.role === 'user' || turn.text.trim());
  const disclose = (message: string): void => {
    if (!carrier) return;
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${message}]`;
    pushEvent(carrier, { kind: 'text', summary: text, detail: text, timestamp: carrier.timestamp, provider: 'grok' });
  };
  // 先挂顶层未知类型：`updates.jsonl` 读失败时本函数会提前返回，若放在旁路扫描之后，
  // 这条只依赖 chat_history 的事实也会跟着消失。
  const unknownNote = unknownTopLevelNote(unknownTopLevel);
  if (unknownNote) disclose(unknownNote);
  // 同样只依赖 chat_history：放在旁路扫描之前，updates.jsonl 读失败时不跟着消失。
  if (preUserNote) disclose(preUserNote);
  if (timestampOverflow > 0) {
    disclose(`Grok 的会话锚点与可表示时间范围冲突：有 ${timestampOverflow} 条记录按锚点推算的时间超出可表示范围（summary.json 的 created_at 可能已损坏），这些记录没有时间戳；对话内容照常保留。`);
  }
  let scan: Awaited<ReturnType<typeof grokUpdateScan>>;
  try {
    scan = await grokUpdateScan(join(dirname(chatPath), 'updates.jsonl'));
  } catch (error) {
    disclose(`Grok 的 updates.jsonl 读取失败，无法确认上下文压缩记录、逐轮用量与工具失败状态；本次仅保留 chat_history.jsonl 中可读的对话。${error instanceof Error ? error.message : String(error)}`);
    return turns;
  }
  if (!scan) return turns;
  if (scan.usages.length > 0) {
    const assistants = turns.filter((t) => t.role === 'assistant');
    // 三份数量必须同时对齐才挂：结束记录、带用量的记录、助手轮。只要失败轮或空回复让其中
    // 任何一个不等，按顺序套就会把第 N 轮的用量挂到别人头上。
    const aligned =
      scan.failures.turnCompletions === assistants.length && scan.usages.length === assistants.length;
    if (aligned) {
      for (let i = 0; i < assistants.length; i++) assistants[i].usage = scan.usages[i];
    } else {
      // 对不上就不挂（见上方注释），但**不能不说**：目标会话里每轮都是 0/0，
      // 而 `watch open` 的 note 还写着「来源 Grok 用量 …（已在对账中携带）」，
      // 两处口径互相矛盾。失败轮没有 usage 时正好落进这一档。
      disclose(
        `Grok 日志里有 ${scan.failures.turnCompletions} 条轮次结束记录、${scan.usages.length} 条带用量，` +
        `但只解析出 ${assistants.length} 个助手轮，数量对不上：逐轮用量无法对应，这次交接不携带逐轮用量` +
        `（会话合计用量由 watch usage / open 单独列出）；不按顺序硬套是为了避免把某一轮的用量挂到另一轮头上。`,
      );
    }
  }
  // 工具失败（第 333 轮）：`updates.jsonl` 的 `tool_call_update.status` 是原生结构化枚举。
  // 只按 `toolCallId` 对应到 chat_history 里的结果事件，不按位置硬套——对不上的多半是子代理、
  // 压缩前或没写进对话记录的调用，套错会把失败挂到别的调用上；但**不能不说**，失败计数
  // 否则会悄悄偏少。
  if (scan.failedToolCalls.size > 0 || scan.failedToolCallsWithoutId > 0) {
    const unmatched = new Set(scan.failedToolCalls);
    for (const turn of turns) {
      for (const event of turn.events ?? []) {
        if (event.kind !== 'tool_result' || !event.callId) continue;
        if (unmatched.delete(event.callId)) event.failed = true;
      }
    }
    const lost = unmatched.size + scan.failedToolCallsWithoutId;
    if (lost > 0) {
      disclose(
        `Grok 的 updates.jsonl 有 ${lost} 个失败的工具调用在对话记录里找不到对应结果` +
        `（可能是子代理、压缩前或没有写进 chat_history.jsonl 的调用），无法在交接里标记为失败；` +
        `按调用 ID 对得上的失败结果已照常标记。`,
      );
    }
  }
  // 尾部失败 + 解析停在用户轮：下游 `describeUnansweredTail` 会说「可能被中断或还在生成」，
  // 这句在这里是**错的**（日志已明确写了 error / cancelled）。Grok 的 parse 必须跳过空助手行
  // （重放去重依赖它），不能像 Claude / Pi 那样补空轮承载披露，所以在披露里点明真原因。
  const tailUnanswered = grokTailFailed(scan.failures) && turns.at(-1)?.role === 'user';
  const failureEvent = grokFailureDisclosure(scan.failures, carrier?.timestamp ?? '', tailUnanswered);
  if (failureEvent && carrier) pushEvent(carrier, failureEvent);
  // 坏行本身已经由用量层（`usageBadLines`）在 prompt 头部 / open / handoff / usage 四处披露，
  // 这里不再单独重复一句；但坏行可能吞掉 compaction_checkpoint，压缩计数就只是下界——
  // 那句话必须挂在压缩披露里，不能把「读到 N 次」讲成「一共 N 次」。
  if (scan.compactions > 0) {
    const checkpointDetail = describeGrokCheckpoints(scan.checkpoints);
    disclose(
      `Grok 的 updates.jsonl 记录了 ${scan.compactions} 次上下文压缩（compaction_checkpoint）` +
      (scan.badLines > 0 ? `；另有 ${scan.badLines} 行无法解析，实际压缩次数可能更多` : '') +
      (checkpointDetail ? `；${checkpointDetail}` : '') +
      `；Watch 的解析以 chat_history.jsonl 为准，压缩摘要与压缩后重建的上下文没有并入这次交接：` +
      `目标会话看到的可能是压缩前的历史，与 Grok 当前实际使用的上下文不一致，需要精确续接时请在原生 Grok 中核对。`,
    );
  }
  if (scan.rewinds > 0) {
    disclose(
      `Grok 的 updates.jsonl 记录了 ${scan.rewinds} 次回退（rewind_marker）；Watch 不重建回退后的上下文投影：` +
      `交接保留日志原文，可能比 Grok 当前实际使用的上下文更多，需要精确续接时请在原生 Grok 中核对。`,
    );
  }
  if (scan.imagesDropped > 0) {
    disclose(`Grok 的 updates.jsonl 记录了 ${scan.imagesDropped} 张图片被丢弃（image_dropped）：这些图片不在 chat_history.jsonl 里，无法并入交接。`);
  }
  if (scan.unknownUpdates.size > 0) {
    const total = [...scan.unknownUpdates.values()].reduce((a, b) => a + b, 0);
    const counts = formatUnknownTypeCounts(scan.unknownUpdates);
    disclose(`Grok 的 updates.jsonl 有 ${total} 条未识别的会话更新（${counts}），Watch 暂不解析：无法确认其中是否包含对话内容，这些记录没有并入交接，请在来源核对。`);
  }
  return turns;
}

async function readGrokCreatedAt(filePath: string): Promise<string | null> {
  try {
    // 不能直接 readFile：summary.json 被 FIFO 占住时 open 会永久等待写端。
    const summary = parseJsonObject(await readRegularFileText(join(dirname(filePath), 'summary.json')));
    return typeof summary?.created_at === 'string' && summary.created_at ? summary.created_at : null;
  } catch {
    return null;
  }
}

/**
 * 会话锚点（毫秒）：优先 `summary.json` 的 `created_at`，缺失 / 解析不了时退回会话文件的修改时间。
 *
 * 退回 mtime 而不是 `now()`（2026-11-10）：行内没有逐轮时间戳，`now()` 会让**同一条会话每次解析
 * 都得到不同的时间**——`watch prompt` 的「时间范围」于是声称这段对话发生在你执行命令的那一刻，
 * `open --to` / `switch` 写进目标会话的也是那一刻；重复执行两次，目标时间戳还会跟着漂移。
 * mtime 是真实的磁盘事实（`listGrokSessions()` 给 `updatedAt` 的兜底同样是它），稳定、可复现。
 *
 * 两种锚点的**方向相反**，调用方必须区分：`created_at` 是会话**开始**的时间，逐行 +1ms 往后铺；
 * mtime 是文件**最后一次被写**的时间（≈最后一条记录），往前铺 `- (行数-1)`。否则首条记录
 * 比 updatedAt 还晚 1ms，`watch prompt` 会把这一小段倒挂报成「起始时间不可用，可能是占位值」——
 * 又是一个没验证过的原因。
 */
async function grokAnchorMs(filePath: string): Promise<{ ms: number; fromMtime: boolean } | null> {
  const created = await readGrokCreatedAt(filePath);
  if (created) {
    const t = Date.parse(created);
    if (!Number.isNaN(t)) return { ms: t, fromMtime: false };
  }
  try {
    return { ms: (await stat(filePath)).mtimeMs, fromMtime: true };
  } catch {
    // 文件都 stat 不到时 `readFile` 早已抛错，这里只是兜底
    return null;
  }
}

function grokTimestamp(anchor: number | null, index: number): { text: string; overflow: boolean } {
  if (anchor === null) return { text: isoTimestamp(), overflow: false };
  // `Number.isFinite(anchor + index)` 不够：8.64e15 是 Date 的可表示上限，超出后
  // `.toISOString()` 抛 RangeError。越界的行时间戳置空（= 项目统一的「没有时间戳」），
  // 由调用方计数披露，不退回 now()、也不截到边界值冒充真实时间。
  const text = isoFromEpochMs(anchor + index);
  return { text, overflow: text === '' };
}

function isoTimestamp(): string {
  return new Date().toISOString();
}
