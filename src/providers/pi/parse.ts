import { ToolResultPairing } from '../../core/tool-pairing.js';
import { asJsonObject } from '../../core/jsonl.js';
import { clipCodePoints } from '../../core/display.js';
import { iterateFileLines } from '../../core/read-text.js';
import {
  ensureAssistant,
  formatUnknownTypeCounts,
  normalizeUserText,
  PI_BRANCH_SUMMARY_PREFIX,
  PI_COMPACTION_SUMMARY_PREFIX,
  preUserRecordsNote,
  pushEvent,
  stripEmptyEvents,
  summarize,
  unwrapMarkedToolInput,
  WATCH_CONTEXT_DISCLOSURE_PREFIX,
} from '../../core/rich.js';
import type { ProcessEvent, SessionRef, TokenUsage, UnifiedTurn } from '../../core/types.js';
import type { ParseOptions } from '../adapter.js';
import { isoFromEpochMs } from '../../core/time.js';
import { createPiFailureCounts, piFailureDisclosure, readPiStopReason, type PiFailureCounts } from './failure.js';
import {
  addPiTreeLine,
  createPiTreeScan,
  offPathTotal,
  piTruncatedNote,
  planPiTree,
  type PiTreePlan,
} from './tree.js';

/**
 * Pi 1.7.0（会话格式 version 3）会话 JSONL 的顶层类型（上游
 * `packages/coding-agent/src/core/session-manager.ts` 的 `FileEntry` / `SessionEntry` 联合）。
 * 前七种是纯元数据：不进模型上下文，Watch 也不解析；后五种才可能有内容语义，已有各自的分支。
 * 上游读取器并不校验 `type`，联合之外的记录仍可能为未来格式或第三方写入器产生，
 * 所以不能只因为「不认识」就无声跳过。
 */
const KNOWN_PI_TOP_LEVEL_TYPES = new Set([
  'session',
  'thinking_level_change',
  'model_change',
  'usage',
  'custom',
  'label',
  'session_info',
  'message',
  'compaction',
  'branch_summary',
  'custom_message',
  'context_edit',
]);

function unknownPiTopLevelNote(unknown: Map<string, number>): string {
  if (unknown.size === 0) return '';
  const total = [...unknown.values()].reduce((a, b) => a + b, 0);
  const counts = formatUnknownTypeCounts(unknown);
  return `Pi 会话日志里有 ${total} 条未识别的顶层记录（${counts}），Watch 暂不解析：无法确认其中是否包含对话内容，这些记录没有并入交接；需要时请在原生 Pi 里核对。`;
}

function unparsedMessageNote(unknown: Map<string, number>): string {
  if (unknown.size === 0) return '';
  const total = [...unknown.values()].reduce((a, b) => a + b, 0);
  const counts = formatUnknownTypeCounts(unknown);
  return (
    `Pi 会话日志里有 ${total} 条无法并入交接的 message 记录（role：${counts}），` +
    '其中 bashExecution / custom 在原生 Pi 里可能作为用户上下文参与对话；' +
    'Watch 不复制这类内容，也不伪造用户轮次，需要时请在原生 Pi 里核对。'
  );
}

/**
 * 给用户的下一步（第 678 轮）：Pi 的 `/tree` 只改内存叶，切回后即可在原生里继续查看。
 *
 * 第 679 轮补限定语：「当前分支」是按 **Pi 重新打开时**从文件最后一条记录回溯确定的——
 * Pi 正开着这条会话时内存里的叶可能不同，`/tree` 里看到的分支不一定是 Watch 解析的那条。
 * 这句话会随搜索游标复用，也会进 `--json` 的 `outsideView[].hint`，改文案要同步 r678 / r679
 * 的逐字断言。
 */
export const PI_OUTSIDE_VIEW_HINT =
  '可在 Pi 里用 /tree 切到那条分支后查看（当前分支按 Pi 重新打开时从文件最后一条记录回溯确定）';

export async function parsePiSession(ref: SessionRef, opts?: ParseOptions): Promise<UnifiedTurn[]> {
  const turns: UnifiedTurn[] = [];
  const pairing = new ToolResultPairing(turns, 'pi', 'Pi');
  let sawUser = false;
  // 首条用户消息之前的助手消息 / 工具结果：只计数，解析结束后披露（第 252 轮）。
  const preUser = { assistant: 0, process: 0 };
  // 整份日志里 context_edit / custom_message 的计数（见循环里的注释）
  const contextEntries: PiContextEntryCounts = {
    removed: 0,
    replaced: 0,
    unknownEdits: 0,
    customMessages: 0,
    customImages: 0,
  };
  // 失败 / 中止记录只计数，循环结束后合成一条披露：逐条挂事件会让一个 217 次失败的会话
  // 刷满同一句话。`tailFailure` 记录最后一次失败之后是否再没有出现真实回复。
  const failures: PiFailureCounts = createPiFailureCounts();
  // 入参无法解析的工具调用：整份日志只出一条上下文披露，逐条挂会让长会话刷满同一句话。
  const argumentErrors: PiToolArgumentErrorCounts = { count: 0, tools: new Map() };
  let tailFailure = false;
  let lastFailureTimestamp = '';
  // 顶层未知类型按 type×n 汇总；只计数、不复制记录正文，也不改轮次正文（否则旧轮次的
  // turnKey 会漂移，diffTurns 会把旧提问当新增重放）。与 Grok 的同类披露同口径。
  const unknownTopLevel = new Map<string, number>();
  // `type: message` but a role outside the three parsed kinds is still model-visible in upstream
  // Pi; count it here instead of dropping it silently.
  const unparsedMessages = new Map<string, number>();

  // 第 676 轮：Pi 是单文件 append-only 树，叶不持久化（上游 `_buildIndex()` 把叶定为
  // 文件最后一条非 session 记录）。先做一遍只留 id / parentId 的轻量扫描算出当前叶路径
  // （`planPiTree`），主循环只解析路径上的记录。两遍都流式读取：不把整份日志读进内存，
  // 也不保留正文副本；路径外记录在 pass 1 已按类别计数，结尾统一披露。
  const scan = createPiTreeScan();
  for await (const line of iterateFileLines(ref.filePath)) addPiTreeLine(scan, line);
  const tree = planPiTree(scan);
  // 第 678 轮：把「当前分支之外还有多少记录」交给调用方（搜索索引据此披露「这些内容没进
  // 索引」，不让「搜不到」被读成「没聊过」）。计数来自 pass 1 的规划，零额外 I/O；
  // parse 若在 pass 2 失败，调用方按既有 parse 失败处置，不会把这份计数写进游标。
  // 第 679 轮：回溯中断时 offPath 里混有**无法确认归属**的记录（可能是被截断的祖先），
  // 不能只给 /tree 的肯定下一步——改报中断原因，让搜索 / usage / open 三个出口都带上限定。
  if (tree.kind === 'tree') {
    const outside = offPathTotal(tree.offPath);
    if (outside > 0) {
      opts?.onStats?.({
        outsideView: outside,
        outsideViewMessages: tree.offPath.messages,
        ...(tree.truncated
          ? { outsideViewTruncated: piTruncatedNote(tree.truncated) }
          : { outsideViewHint: PI_OUTSIDE_VIEW_HINT }),
      });
    } else {
      // 回溯中断但所有记录都在路径上（成环 / 自环）：索引是完整的，没有视图外记录要披露。
      opts?.onStats?.({ outsideView: 0, outsideViewMessages: 0 });
    }
  } else {
    opts?.onStats?.({ outsideView: null });
  }
  // 逐行流式读取：本机会话最大 62 MB，整份 `readFile` 在超过 V8 字符串上限（约 512 MB）时
  // 会抛 `Invalid string length`，把完好的大会话讲成「读不出来」。
  // pass 2 按「非 session 对象记录」的下标与 pass 1 对齐（`pathIndices`），并统计条数：
  // 两遍之间文件若被 Pi 追加 / 改写，差值要披露，不能静默只解析其中一份快照。
  let pass2Records = 0;
  for await (const line of iterateFileLines(ref.filePath)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    // 与 scanUnparsableJsonLines() 同一判据：null / 数组 / 标量是「坏行」，
    // 由既有坏行通道披露，不能在这里再算成「缺 type 的顶层记录」。
    const r = asJsonObject(record);
    if (!r) continue;
    const rawTypeValue = r.type;
    const rawType = typeof rawTypeValue === 'string' ? rawTypeValue : '';
    if (rawType !== 'session') pass2Records += 1;
    // 树投影：pass 1 已按上游判据算好当前叶路径；被 /tree 回退掉的旁支与第二棵根之前的
    // 记录不参与任何解析或计数（它们不是 Pi 当前发给模型的上下文），统一在结尾披露。
    // header（type: session）不是树节点，照旧忽略。用下标而不是 id 判定：重复 id 时
    // 只有上游 byId 命中的那一条在路径上。
    if (tree.kind === 'tree' && rawType !== 'session') {
      if (!tree.pathIndices.has(pass2Records - 1)) continue;
    }
    if (!KNOWN_PI_TOP_LEVEL_TYPES.has(rawType)) {
      // 缺 type 与 type 不是字符串是两种不同形状，分开点名，避免把人引向错误的核对方向。
      const label =
        rawType || (rawTypeValue === undefined ? '（缺 type）' : '（type 不是字符串）');
      // 存原文：转义、截断与有界汇总统一在渲染时做（formatUnknownTypeCounts），
      // 避免先转义后截断切出半截 \u001B 序列。
      unknownTopLevel.set(label, (unknownTopLevel.get(label) ?? 0) + 1);
      continue;
    }

    // pi 把压缩 / 分支摘要写成独立条目（`sessionEntryToContextMessages()` 会把它们注入上下文），
    // 以前只认 `type: 'message'`，整段摘要连同「上下文被压缩过」这件事一起消失。还原成一轮
    // 带来源前缀的用户消息：前缀既防目标助手把机器总结当成用户指令，也标明来源。只有
    // `PI_COMPACTION_SUMMARY_PREFIX` 是 `--since-compact` 的边界痕迹（与 Pi 的
    // `buildContextEntries` 只认 compaction 一致）；branch_summary 总结的是另一条分支，
    // 不能当裁剪边界。摘要为空时仍留下声明，不把这次压缩吞掉。
    if (r.type === 'compaction' || r.type === 'branch_summary') {
      const summary = typeof r.summary === 'string' ? r.summary.trim() : '';
      const prefix = r.type === 'compaction' ? PI_COMPACTION_SUMMARY_PREFIX : PI_BRANCH_SUMMARY_PREFIX;
      const timestamp = typeof r.timestamp === 'string' ? r.timestamp : '';
      turns.push({
        role: 'user',
        text: `${prefix}\n${summary || '（摘要内容为空）'}`,
        timestamp,
      });
      sawUser = true;
      continue;
    }

    // `context_edit` / `custom_message` 会改变 Pi 当前发给模型的上下文，但 Watch 没有应用
    // 压缩窗口与 context_edit 的投影，不能安全地照搬（见 rich.ts 的
    // `WATCH_CONTEXT_DISCLOSURE_PREFIX`）。这里只按当前分支计数，循环结束后把一条披露
    // 事件挂到最后一条已解析轮次上。
    if (r.type === 'context_edit') {
      const replacement = r.replacement;
      if (replacement === null) contextEntries.removed += 1;
      else if (hasReplacementContent(replacement)) contextEntries.replaced += 1;
      else contextEntries.unknownEdits += 1;
      continue;
    }
    if (r.type === 'custom_message') {
      contextEntries.customMessages += 1;
      contextEntries.customImages += countImageBlocks(r.content);
      continue;
    }

    if (r.type !== 'message') continue;
    const msg = asJsonObject(r.message);
    if (!msg) continue;
    const role = msg.role;
    // 上游 `convertToLlm()` 会把 `bashExecution`（`!` 命令）与迁移后的 `custom`（原
    // hookMessage）作为用户文本送进模型上下文。Watch 的 UnifiedTurn 没有对应类型，
    // 以前这两类以及形状认不出的 message 都直接 `continue`，内容连计数都没有。
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') {
      const label = typeof role === 'string' && role ? role : '（缺 role）';
      unparsedMessages.set(label, (unparsedMessages.get(label) ?? 0) + 1);
      continue;
    }
    const timestamp =
      typeof r.timestamp === 'string'
        ? r.timestamp
        : typeof msg.timestamp === 'number'
          ? // 越界数值（1e30 / 单位写错）只让这一条消息失去时间戳，不能让整条会话解析抛错
            isoFromEpochMs(msg.timestamp)
          : '';
    // pi 的 UserMessage.content 类型是 `string | (TextContent | ImageContent)[]`（pi-ai 的 types.ts），
    // 纯字符串以前被 `Array.isArray ? … : []` 折成空数组，整条用户消息连同内容消失。
    // 对象 / 数字 / null 至今仍走同一条静默路径（用户轮因空文本被跳过，助手回复还会错挂到
    // 上一条提问上）：外层形状认不出时合成一个未识别块，交给 extractBlocks 的计数占位讲出来，
    // 消息本身也仍成为一轮（与数组内未知块同口径），不猜它的语义。缺字段维持原样。
    const content = Array.isArray(msg.content)
      ? msg.content
      : typeof msg.content === 'string'
        ? [{ type: 'text', text: msg.content }]
        : msg.content === undefined
          ? []
          : [{ type: 'content 不是数组或字符串' }];
    const extracted = extractBlocks(content, timestamp, argumentErrors);

    if (role === 'user') {
      const text = normalizeUserText(extracted.text);
      if (!text) continue;
      sawUser = true;
      // 新的提问把上一轮失败推到中段：这一问之后若再没有记录，「可能被中断」才是正确说法。
      tailFailure = false;
      // 图片块的 attachment 挂在这里，转入支持附件的目标（claude / opencode）时才带得过去。
      turns.push({ role: 'user', text, timestamp, ...(extracted.events.length ? { events: extracted.events } : {}) });
      continue;
    }
    if (role === 'toolResult') {
      if (!sawUser) { preUser.process += 1; continue; }
      const callId = typeof msg.toolCallId === 'string' ? msg.toolCallId : undefined;
      const name = typeof msg.toolName === 'string' ? msg.toolName : undefined;
      pairing.result({
        kind: 'tool_result',
        summary: clipCodePoints(extracted.text, 80).text || 'tool result',
        detail: extracted.text || undefined,
        timestamp,
        provider: 'pi',
        name,
        callId,
        // 原生 `isError`：本机 10 条会话 1571 条 toolResult 里 30 条为 true。
        // 失败的文件写入不得进「改动概览」，失败的命令仍算「运行过」。
        ...(msg.isError === true ? { failed: true } : {}),
      });
      continue;
    }
    if (role !== 'assistant') continue;
    if (!sawUser) { preUser.assistant += 1; continue; }
    const usage = readPiUsage(msg);

    // 失败 / 中止记录：只计数，循环结束后统一披露（逐条建事件会让 217 次失败的会话刷满同一句）。
    // **先判定再决定是否建轮**：失败记录带真实内容（thinking / text / toolCall）时仍按普通轮次
    // 保留，只是补充披露；空 content 的失败记录不建轮——写入侧与 `assertRoundTrip` 都跳过
    // 「无正文且无事件」的轮次，建出来就写不进目标，含失败记录的会话每次交接都重复报增量
    // （2026-11-13 合成复现：期望 3 实得 4）。
    const stop = msg.stopReason;
    const failed = stop === 'error' || stop === 'aborted' || stop === 'length';
    const hasContent = extracted.text.trim() !== '' || extracted.events.length > 0;
    // 空 content 的**流式占位**不建轮：pending / deferred 是还没写完的暂态，toolUse 正常
    // 应当带 toolCall 内容。建出来只会被当成一条空回复，并让每次交接都报假增量。
    if (!hasContent && (stop === 'pending' || stop === 'deferred' || stop === 'toolUse')) continue;
    if (failed && !hasContent) {
      readPiStopReason(msg, failures, false);
      if (timestamp) lastFailureTimestamp = timestamp;
      tailFailure = true;
      continue;
    }
    // `stop` / 缺省的空记录仍保留：Watch 自己写出的失败承载轮就是空 assistant，
    // 原生也可能以一条空回复结束；跳过会让 round-trip 与再次交接永远差一轮。
    readPiStopReason(msg, failures, hasContent);

    // Pi build 会把有 tool 的 assistant final text 拆成一条独立 message 跟在 toolResult 后面，
    // 解析时合并回同一个 UnifiedTurn，避免一个回合变成两个 assistant 回合。
    const prev = turns.at(-1);
    if (
      prev?.role === 'assistant' &&
      extracted.events.length === 0 &&
      extracted.text.trim() &&
      (prev.events?.length ?? 0) > 0 &&
      !prev.text.trim()
    ) {
      prev.text = extracted.text;
      if (timestamp) prev.timestamp = timestamp;
      // 写出侧在带工具的轮次里把**同一份** usage 写在这两条 assistant 消息上
      // （pi TUI footer 要求每条 assistant 都带 usage），所以这里覆盖成同一个值，
      // 不会翻倍；原生多轮 API 调用时这条规则等价于「取最后一次调用的用量」，
      // 与 claude 的 parse 一致，不猜中间各次的分摊。
      if (usage) prev.usage = usage;
      tailFailure = failed;
      continue;
    }

    const last = ensureAssistant(turns, timestamp, 'pi');
    for (const ev of extracted.events) {
      if (ev.kind === 'tool_call') pairing.call(last, ev);
      else pushEvent(last, ev);
    }
    if (extracted.text.trim()) {
      // 同一助手轮里「说明文字 + 工具调用」之后又来了新的说明文字时，正文只会保留最后一段；
      // 被覆盖的中间说明以前直接从时间线消失（`watch prompt` 少一段、转入 claude / codex
      // 时也少一段），而 round-trip 只比最终正文，拦不住。与 claude parse 同口径：把被覆盖的
      // 正文留成 text 事件，最终正文仍取最后一段。纯流式重复（两段完全相同）不重复记录。
      if (last.text.trim() && last.text !== extracted.text) {
        pushEvent(last, {
          kind: 'text',
          summary: summarize(last.text, '过程'),
          detail: last.text,
          timestamp: last.timestamp,
          provider: 'pi',
        });
      }
      last.text = extracted.text;
    }
    if (timestamp) last.timestamp = timestamp;
    if (usage) last.usage = usage;
    tailFailure = failed;
  }
  pairing.finish();
  // 尾部失败补一个空正文助手轮承载披露，理由与 Claude（r80）一致：不补轮时最后仍是用户轮，
  // `unansweredUserTail()` 会把「上游失败」讲成「可能被中断或还在生成」。**只在尾部补**：
  // 中途失败当场造轮的话，这一轮既无正文也无事件，写入侧 / round-trip 的 wanted 过滤都会
  // 跳过它，含失败记录的会话每次交接都重复报同一份增量（2026-11-13 合成复现）。
  // 披露事件跟着这个轮次写进目标（pi 的 build 不搬 text 事件，但轮次本身在，正文仍为空）。
  const stripped = stripEmptyEvents(turns);
  if (tailFailure && stripped.at(-1)?.role === 'user') {
    ensureAssistant(stripped, lastFailureTimestamp || stripped.at(-1)!.timestamp, 'pi');
  }
  const failureTail = stripped.at(-1);
  const failureEvent = failureTail
    ? piFailureDisclosure(failures, lastFailureTimestamp || failureTail.timestamp)
    : null;
  if (failureEvent && failureTail) pushEvent(failureTail, failureEvent);
  const disclosure = describePiContextEntries(contextEntries);
  if (disclosure && stripped.length > 0) {
    const last = stripped.at(-1)!;
    pushEvent(last, {
      kind: 'text',
      summary: disclosure,
      detail: disclosure,
      timestamp: last.timestamp,
      provider: 'pi',
    });
  }
  const argumentErrorNote = describePiToolArgumentErrors(argumentErrors);
  if (argumentErrorNote && stripped.length > 0) {
    const last = stripped.at(-1)!;
    pushEvent(last, {
      kind: 'text',
      summary: `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${clipCodePoints(argumentErrorNote, 120).text}]`,
      detail: `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${argumentErrorNote}]`,
      timestamp: last.timestamp,
      provider: 'pi',
    });
  }
  const topLevelNote = unknownPiTopLevelNote(unknownTopLevel);
  if (topLevelNote && stripped.length > 0) {
    const last = stripped.at(-1)!;
    pushEvent(last, {
      kind: 'text',
      summary: `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${clipCodePoints(topLevelNote, 120).text}]`,
      detail: `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${topLevelNote}]`,
      timestamp: last.timestamp,
      provider: 'pi',
    });
  }
  const preUserNote = preUserRecordsNote('Pi', preUser.assistant, preUser.process);
  if (preUserNote && stripped.length > 0) {
    const last = stripped.at(-1)!;
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${preUserNote}]`;
    pushEvent(last, { kind: 'text', summary: clipCodePoints(text, 120).text, detail: text, timestamp: last.timestamp, provider: 'pi' });
  }
  const messageNote = unparsedMessageNote(unparsedMessages);
  if (messageNote && stripped.length > 0) {
    const last = stripped.at(-1)!;
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${messageNote}]`;
    pushEvent(last, {
      kind: 'text',
      summary: clipCodePoints(text, 120).text,
      detail: text,
      timestamp: last.timestamp,
      provider: 'pi',
    });
  }
  // 两遍之间文件增长 / 缩短：树投影按 pass 1 的叶路径过滤，pass 2 才出现的记录会被跳过，
  // 必须把「本次只解析到某一刻」说出来（线性模式增长时 pass 2 会照常解析，不算丢失）。
  const drift = pass2Records - scan.records.length;
  const driftNote =
    drift > 0
      ? tree.kind === 'tree'
        ? `读取期间文件又多了 ${drift} 条记录（Pi 可能正在写入），本次没有并入`
        : ''
      : drift < 0
        ? `读取期间文件少了 ${-drift} 条记录（可能被改写或截断），本次解析可能不完整`
        : '';
  const treeText = describePiTreePlan(tree);
  const treeNote = [treeText, driftNote].filter(Boolean).join('；');
  if (treeNote && stripped.length > 0) {
    const last = stripped.at(-1)!;
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${treeNote}]`;
    pushEvent(last, {
      kind: 'text',
      summary: clipCodePoints(text, 120).text,
      detail: text,
      timestamp: last.timestamp,
      provider: 'pi',
    });
  }
  return stripped;
}

/**
 * 分支投影的披露文案。只说能从文件证明的事实（叶 = 文件最后一条、路径外记录计数），
 * 不猜「用户现在还在不在那条分支上」——Pi 的叶是内存态，不落盘，文件里没有权威指针。
 * 不改任何轮次正文，避免旧轮次的 turnKey 漂移。
 */
function describePiTreePlan(plan: PiTreePlan): string {
  if (plan.kind === 'linear') {
    if (plan.legacy) return '';
    return (
      `${plan.reason}：Watch 无法确认 Pi 重新打开时的当前分支，按文件顺序线性解析，` +
      '可能把已回退或已切换掉的分支内容也并入交接；需要以 Pi 当前分支为准时请在原生 Pi 里核对'
    );
  }
  const total = offPathTotal(plan.offPath);
  if (total === 0) {
    if (!plan.truncated) return '';
    // 回溯中断时已访问的记录全在路径上（先 add 再判父链），一条都没被排除：
    // 不能声称「更早的记录没有并入」，只能说树结构异常、上游重新打开时可能还原不完整。
    return (
      `Pi 会话日志的分支树从文件最后一条记录向上回溯时中断（${plan.truncated}），` +
      '文件里的记录已全部并入交接，但树结构异常，Pi 重新打开时可能无法还原完整上下文、/tree 未必能完整显示这棵树；需要以原生 Pi 为准核对'
    );
  }
  const details: string[] = [];
  if (plan.offPath.messages) details.push(`消息 ${plan.offPath.messages} 条`);
  if (plan.offPath.summaries) details.push(`压缩或分支摘要 ${plan.offPath.summaries} 条`);
  if (plan.offPath.context) details.push(`上下文记录 ${plan.offPath.context} 条`);
  if (plan.offPath.other) details.push(`其它记录 ${plan.offPath.other} 条`);
  if (plan.truncated) {
    // 第 679 轮：回溯中断时这些记录里混有归属无法确认的祖先，不能讲成「干净的旁支」，
    // 也不能承诺 /tree 能到达它们。
    return (
      'Pi 会话日志是一棵分支树：Watch 按 Pi 重新打开时的当前分支解析（从文件最后一条记录沿 parentId 回溯），' +
      `另有 ${total} 条记录不在已确认的路径上（${details.join('、')}），没有并入交接；${piTruncatedNote(plan.truncated)}`
    );
  }
  return (
    'Pi 会话日志是一棵分支树：Watch 按 Pi 重新打开时的当前分支解析（从文件最后一条记录沿 parentId 回溯），' +
    `另有 ${total} 条记录不在该分支上（${details.join('、')}），没有并入交接；它们仍在原生文件里，${PI_OUTSIDE_VIEW_HINT}`
  );
}

/**
 * 「解析出 0 轮，但不是合法空会话」的反证（适配器 `zeroTurnProblem` 钩子，第 676 轮）。
 *
 * 合法空会话是只有 session 头、没有记录的文件（原生刚新建）或 Watch 写出的占位用户轮
 * （parse 会得到 1 轮）。文件里有记录却解析出 0 轮时，内容可能在别的分支上、也可能
 * 只有助手 / 工具记录：两种都不是「本来就没有内容」，usage / switch / open 的
 * 0 轮文案不能把它们讲成「可能已被清空」。返回 null 才是合法空会话。
 */
export async function piZeroTurnProblem(ref: SessionRef): Promise<string | null> {
  const scan = createPiTreeScan();
  for await (const line of iterateFileLines(ref.filePath)) addPiTreeLine(scan, line);
  if (scan.records.length === 0) return null;
  const plan = planPiTree(scan);
  const messages = scan.records.filter((record) => record.type === 'message').length;
  if (plan.kind === 'tree') {
    const total = offPathTotal(plan.offPath);
    if (total > 0) {
      if (plan.truncated) {
        // 第 679 轮：回溯中断时这些记录既可能是旁支、也可能是被截断的祖先，
        // 不能说「内容在其它分支里」，也不能承诺 /tree 能切到。
        return (
          `文件里有 ${scan.records.length} 条记录，但当前分支（文件最后一条记录沿 parentId 回溯）上没有可交接的对话内容；` +
          `另有 ${total} 条记录不在已确认的路径上——内容可能在其它分支或更早的记录里，${piTruncatedNote(plan.truncated)}，再重试`
        );
      }
      return (
        `文件里有 ${scan.records.length} 条记录，但当前分支（文件最后一条记录沿 parentId 回溯）上没有可交接的对话内容；` +
        `另有 ${total} 条记录不在该分支上——内容可能还在 Pi 的其它分支里，先在原生 Pi 里用 /tree 切到有对话的分支确认，再重试`
      );
    }
    return (
      `文件里有 ${scan.records.length} 条记录，但当前分支上没有可交接的对话内容` +
      `${messages === 0 ? '（没有对话消息，只有元数据或上下文记录）' : '（可能只记录了助手或工具内容）'}——` +
      '先在原生 Pi 里打开这条会话确认'
    );
  }
  if (!plan.legacy) {
    return (
      `文件里有 ${scan.records.length} 条记录，但${plan.reason}，无法确认 Pi 重新打开时的当前分支，` +
      '也没有解析出可交接的对话内容——先在原生 Pi 里打开这条会话确认'
    );
  }
  return (
    `文件里有 ${scan.records.length} 条记录，但没有可交接的对话内容` +
    `${messages === 0 ? '（没有对话消息）' : '（可能只有助手或工具内容）'}——先在原生 Pi 里打开这条会话确认`
  );
}

type PiContextEntryCounts = {
  /** replacement === null：该条不再贡献上下文 */
  removed: number;
  /** 有字符串 / 数组 content 的替换 */
  replaced: number;
  /** replacement 存在但形状认不出 */
  unknownEdits: number;
  customMessages: number;
  customImages: number;
};

/** 替换载荷是否带可识别的 content（只判形状，不读内容）。 */
function hasReplacementContent(replacement: unknown): boolean {
  if (typeof replacement !== 'object' || replacement === null) return false;
  const content = (replacement as Record<string, unknown>).content;
  return typeof content === 'string' || Array.isArray(content);
}

function countImageBlocks(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let images = 0;
  for (const block of content) {
    if (typeof block === 'object' && block !== null && (block as Record<string, unknown>).type === 'image') images += 1;
  }
  return images;
}

/**
 * 披露文案：计数是当前叶路径上的条目（第 676 轮起旁支已在主循环前过滤，不进任何计数）；
 * 只说「这些条目存在、Watch 没有应用」，不声称能还原 Pi 应用编辑后的最终上下文——
 * 编辑与扩展消息的正文、图片 base64、details 都不复制。
 */
/** 入参无法解析为 JSON 对象的工具调用计数（pi-ai ToolCall.argumentsError）。 */
type PiToolArgumentErrorCounts = { count: number; tools: Map<string, number> };

/**
 * 入参解析失败的工具调用：`arguments` 是 `{}`、原始文本在 `argumentsError` 里（pi-ai 类型契约）。
 * 只计数与工具名，不复制错误文本（它包含模型发出的原始参数，可能很长）；披露走上下文完整性通道。
 */
function describePiToolArgumentErrors(counts: PiToolArgumentErrorCounts): string {
  if (counts.count === 0) return '';
  const tools = formatUnknownTypeCounts(counts.tools);
  return (
    `Pi 会话日志里有 ${counts.count} 个工具调用的入参不是合法的 JSON 对象（原生 argumentsError，涉及 ${tools}），` +
    'Watch 按原生契约以空对象保存：这些调用的原始入参文本没有并入交接，需要时请在原生 Pi 里核对'
  );
}

function describePiContextEntries(counts: PiContextEntryCounts): string {
  const parts: string[] = [];
  const edits = counts.removed + counts.replaced + counts.unknownEdits;
  if (edits > 0) {
    const detail: string[] = [];
    if (counts.removed) detail.push(`删除 ${counts.removed} 条`);
    if (counts.replaced) detail.push(`替换 ${counts.replaced} 条`);
    if (counts.unknownEdits) detail.push(`形状无法识别 ${counts.unknownEdits} 条`);
    parts.push(`${edits} 条上下文编辑（${detail.join('、')}）`);
  }
  if (counts.customMessages > 0) {
    parts.push(`${counts.customMessages} 条扩展消息${counts.customImages ? `（含图片 ${counts.customImages} 张）` : ''}`);
  }
  if (parts.length === 0) return '';
  return (
    `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Pi 会话日志里有 ${parts.join(' 和 ')}，` +
    'Watch 没有应用这些编辑、也没有并入扩展内容：本交接保留的是原始日志，' +
    '可能比 Pi 当前发给模型的上下文多出已被删除或改写的旧内容，同时缺少扩展提供的内容；' +
    '需要以 Pi 当前上下文为准时请在原生 Pi 里核对]'
  );
}

/**
 * 从 pi 的 assistant `message.usage` 读真实用量；缺字段或合计为 0 返回 undefined。
 *
 * 字段口径取自 pi 自己的代码（`@earendil-works/pi-coding-agent` 的 `usage-totals.js` /
 * `pi-ai` 的 `calculateCost()`）：`input` 只是**未命中缓存**的增量，`cacheRead` / `cacheWrite`
 * 另计，真实输入是三者之和（与 `claudeSessionUsage()`、ccusage 同一口径）；
 * `cacheWrite1h` 是 `cacheWrite` 的**子集**（1h TTL 那一部分，`calculateCost` 用它只做计价拆分），
 * 再加一次就会凭空多算；`reasoning` 同理已含在 `output` 里。
 *
 * 以前这里从不读 usage，于是 **pi → 任何别家的转入一律写 0/0**，而 `importTurnsToPi()` 一直
 * 把 `turn.usage` 写进 `message.usage`——自己转出的会话反倒能被别家读回用量，反向却不行。
 * 与 claude 缓存两块、codex `last_token_usage`、grok `updates.jsonl` 完全同源。
 *
 * 0/0 是写出侧没有源侧用量时的占位（`pushMessage()` 的兜底），不能当成「确实用了 0 token」。
 */
function readPiUsage(msg: Record<string, unknown>): TokenUsage | undefined {
  const usage = msg.usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const inputTokens = num(u.input) + num(u.cacheRead) + num(u.cacheWrite);
  const outputTokens = num(u.output);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  return { inputTokens, outputTokens };
}

/**
 * 消息内容块 → 文本 + 过程事件。
 *
 * pi-ai 的消息块联合只有 text / thinking / toolCall / image 四种，但「只认识这几种」不等于
 * 「其余可以静默丢」。以前这里没有 image 分支、也没有兜底：图片块连同原始数据消失（只发图片的
 * 用户消息整条不见），未知类型的块同样无声无息——`watch prompt` 与转入的目标会话里都少一段，
 * 而 round-trip 只看 thinking / tool_call / tool_result，拦不住。
 *
 * 图片：占位文本进 `texts`（pi 的写回只搬文本，占位是这条图片在 pi 侧唯一留得下的痕迹），
 * 同时挂一条带 `attachment` 的 text 事件，转入 claude / opencode 时由它们的 build 还原成图片块；
 * pi 自己不还原附件，由 `describeAttachmentLoss()` 按目标能力披露。
 * 未知类型：按类型计数写进正文（与 claude parse 同一口径），让只含未知块的消息仍然成为一轮。
 */
function extractBlocks(
  blocks: unknown[],
  timestamp: string,
  argErrors: PiToolArgumentErrorCounts,
): { text: string; events: ProcessEvent[] } {
  const texts: string[] = [];
  const events: ProcessEvent[] = [];
  const unknown = new Map<string, number>();
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) {
      unknown.set('（非对象内容块）', (unknown.get('（非对象内容块）') ?? 0) + 1);
      continue;
    }
    const b = block as Record<string, unknown>;
    const type = b.type;
    if (type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else if (type === 'thinking') {
      const thinking = typeof b.thinking === 'string' ? b.thinking : '';
      events.push({
        kind: 'thinking',
        summary: thinking ? summarize(thinking, '思考中…') : '思考中…',
        detail: thinking || undefined,
        timestamp,
        provider: 'pi',
      });
    } else if (type === 'toolCall') {
      const name = typeof b.name === 'string' ? b.name : 'tool';
      const callId = typeof b.id === 'string' ? b.id : undefined;
      // pi-ai 的 ToolCall 在参数不是合法 JSON 对象时给 `{}` + 非空 `argumentsError`：
      // 原样写 `{}` 会让目标看起来「这次调用真的没有入参」。只计数与工具名，不复制错误正文。
      const argumentsError = typeof b.argumentsError === 'string' ? b.argumentsError.trim() : '';
      if (argumentsError) {
        argErrors.count += 1;
        // 存原文：转义、截断与有界汇总统一在渲染时做（formatUnknownTypeCounts）。
        argErrors.tools.set(name, (argErrors.tools.get(name) ?? 0) + 1);
      }
      events.push({
        kind: 'tool_call',
        summary: `${name}`,
        timestamp,
        provider: 'pi',
        name,
        callId,
        // 只认 Watch 自己的块级标记才还原包装（`{ input: "…" }` 也是 Pi 自由文本工具的
        // 原生形状，靠同形猜测会把原生数据错误拆包）；旧版无标记的照旧当对象读。
        input: b.watchWrappedInput === true ? unwrapMarkedToolInput(b.arguments, 'input') : b.arguments,
      });
    } else if (type === 'image') {
      // 字段口径来自 pi-ai 的 ImageContent：`{ type: 'image', data: base64, mimeType }`
      const media = typeof b.mimeType === 'string' && b.mimeType ? b.mimeType : 'image';
      const placeholder =
        typeof b.data === 'string' ? `[图片：${media}，${b.data.length}B]` : `[图片：${media}]`;
      texts.push(placeholder);
      if (typeof b.data === 'string') {
        events.push({
          kind: 'text',
          summary: placeholder,
          detail: placeholder,
          timestamp,
          provider: 'pi',
          attachment: { kind: 'image', mediaType: media, data: b.data },
        });
      }
    } else if (type === 'text' && b.text == null && typeof b.content === 'string') {
      texts.push(b.content);
    } else {
      const unknownType = typeof type === 'string' && type ? type : '（空类型）';
      unknown.set(unknownType, (unknown.get(unknownType) ?? 0) + 1);
    }
  }
  // 未识别块的占位跟着文本走：`watch prompt` 的文档会被复制走，standard 档位也不展开事件。
  if (unknown.size > 0) {
    const total = [...unknown.values()].reduce((a, b) => a + b, 0);
    const counts = formatUnknownTypeCounts(unknown);
    texts.push(
      `[Pi 记录里有 ${total} 个未识别的消息块（${counts}），Watch 暂不解析：这部分原始内容没有并入交接，需要时请在原生 Pi 里查看]`,
    );
  }
  return { text: texts.join('\n'), events };
}
