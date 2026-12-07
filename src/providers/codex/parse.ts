import { createHash } from 'node:crypto';
import { ToolResultPairing } from '../../core/tool-pairing.js';
import { clipCodePointsToWidth } from '../../core/display.js';
import { asJsonObject, parseJsonObject } from '../../core/jsonl.js';
import {
  CodexLineageReader,
  describeCodexLineageIssues,
  resolveCodexLineage,
  scanCodexRolloutHeader,
} from './lineage.js';
import {
  ENCRYPTED_THINKING,
  ensureAssistant,
  extractExecCommand,
  formatUnknownTypeCounts,
  normalizeUserText,
  pushEvent,
  stripEmptyEvents,
  summarize,
  WATCH_CONTEXT_DISCLOSURE_PREFIX,
} from '../../core/rich.js';
import type { ProcessEvent, SessionRef, TokenUsage, UnifiedTurn } from '../../core/types.js';
import {
  CODEX_EMPTY_USER_TEXT,
  codexMediaAttachment,
  codexMediaPlaceholder,
  codexMediaRefFromContentItem,
} from './media.js';
import {
  addCount, appendCodexDisclosure, CodexItemNotes, codexLabel, codexToolName,
  codexExecFailure, codexToolOutputText, codexTypeCounts, imageGenerationNote, localShellCommand, webSearchDetail,
  type CodexOutputProjection,
} from './response-items.js';

/**
 * Codex rollout JSONL → 统一时间线（Rich）：
 * - response_item message：user 过滤内部上下文；assistant 最后正文写入 turn.text，较早正文保留来源标记事件
 * - content 块按类型处理：input_text / output_text 拼正文；input_image 可携带时挂 attachment text 事件
 *   （data URI 拆成 mediaType + data，http(s) 原样），file_id 引用 / input_audio / 未识别块写正文占位；
 *   refusal 作为终态正文保留，不能当成「没有回复」
 * - reasoning 的 summary / content、带 namespace 的工具调用与 local_shell action 挂到 assistant.events
 * - 工具输出数组按换行投影，媒体 / 密文只留占位并计数披露；缺调用 ID 时稳定合成并声明
 * - 独立具名输出标为外部上下文；网页搜索 / 协作消息 / 图片生成只记标注文本，不造工具调用
 * - 记账条目忽略，未知 response_item 与未知顶层记录类型分别聚合披露；compaction / context_compaction 只披露不解密
 * - commentary / partial_answer 保留为 text 事件；显式 final_answer 后的阶段文本带标记保留且不覆盖终稿
 * - 较早的 final / 无 phase 正文留在原事件位置并计数披露；phase 缺省保持旧主正文兼容
 * - 最后停在阶段消息的助手轮标记 incomplete，并计数披露未记录最终答复
 * - compacted：Codex 压缩上下文后的摘要记录，只计数并披露，不并入摘要正文（见 describeCodexCompaction）
 * - 整份文件无 response_item message 时，回退 event_msg；agent_message 共享上述阶段处理，
 *   user_message 的 images / file_ids / local_images / audio 字段按同一口径处理
 * - 坏行/空行跳过；首条 user 前只计元信息与暂存独立上下文，其他过程记录跳过
 *
 * 已知边界：现代 rollout 同时写 response_item 与 event_msg 两条流，整份日志只采用前者；
 * 只有旧格式（整份没有 response_item message）才用 event_msg。两条流混在一份文件里时，
 * 后者有内容也拿不到逐轮对应关系，无法安全合并，不做部分并入。
 *
 * 分片历史（第 672 轮）：`history_mode: "paginated"` 的链尾文件只带自己的增量，
 * 更早的对话在同目录的祖先 rollout 里（由 `history_base` 按 rollout id 引用）。
 * 这里先按 `lineage.ts` 把祖先按最旧 → 最新拼起来再解析；读不完整时由
 * `describeCodexLineageIssues()` 走上下文披露，不能把链尾当成整条会话。
 */
export async function parseCodexSession(ref: SessionRef): Promise<UnifiedTurn[]> {
  // 逐行流式读取：rollout 会累积整条会话的全部事件，整份 `readFile` 在超过 V8 字符串上限
  // （约 512 MB）时抛 `Invalid string length`，而流式读取没有这个限制。
  // 首行（session_meta）与正文共用同一条流：分成两次打开会让大会话多读一遍。
  const scanned = await scanCodexRolloutHeader(ref.filePath);
  const lineage = await resolveCodexLineage(ref.filePath, scanned.header);
  const reader = new CodexLineageReader(lineage, scanned.rest ?? undefined);
  const { turns } = await parseCodexLines(reader.lines());
  if (reader.issues.length > 0) {
    appendCodexDisclosure(turns, describeCodexLineageIssues(reader.issues, lineage.segments.length > 1));
  }
  return turns;
}

/**
 * 判断既有 rollout 是否正在依靠 `event_msg` 回退时间线（整份文件没有有效 `response_item`
 * 对话消息，但有至少一条 `event_msg` 对话）。`importTurnsToCodex` 的追加分支用它做
 * fail-closed 拦截：直接追加 `response_item` 行会翻转 `hasResponseMessages`，让旧历史消失。
 *
 * 直接接受行迭代器（第一百二十轮）：追加分支只需要扫描一遍，不需要把既有 rollout 留在内存里；
 * 整份 `readFile` 在超过 V8 字符串上限（约 512 MB）时抛 `Invalid string length`（无 `code`），
 * 完好的大会话会被讲成「读取既有 Codex 会话文件失败」而拒绝追加。字符串形态保留给既有调用点。
 */
export async function isLegacyEventMsgRollout(
  input: string | Iterable<string> | AsyncIterable<string>,
): Promise<boolean> {
  // `string` 自身也是 `Iterable<string>`（逐字符）：必须先按字符串分支切行，不能直接迭代
  const lines = typeof input === 'string' ? input.split('\n') : input;
  return (await parseCodexLines(lines)).usesEventFallback;
}

async function parseCodexLines(
  lines: Iterable<string> | AsyncIterable<string>,
): Promise<{ turns: UnifiedTurn[]; usesEventFallback: boolean }> {
  const turns: UnifiedTurn[] = [];
  const pairing = new ToolResultPairing(turns, 'codex', 'Codex');
  const notes = new CodexItemNotes(turns);
  const unknownItems = new Map<string, number>();
  // 顶层 rollout 记录类型：认识的有意不并入对话（元数据 / 用量副本），其余计数披露——
  // Codex 新版本新增内容型顶层记录时不能静默丢掉（与 Grok / Kimi / Pi 的顶层未知披露同口径）。
  const unknownTopLevel = new Map<string, number>();
  const outputCounts = { images: 0, audio: 0, encrypted: 0, unknown: new Map<string, number>() };
  let generatedImages = 0;
  const fallback: UnifiedTurn[] = [];
  let sawUser = false;
  let sawFallbackUser = false;
  let hasResponseMessages = false;
  const finalized = new WeakSet<UnifiedTurn>();
  // 与 Claude 读取侧相同：先按日志顺序挂正文事件，收尾时只移除仍充当主正文的最后一条。
  const bodyTextEvents = new Map<UnifiedTurn, ProcessEvent>();
  const earlierBodies = new WeakSet<ProcessEvent>();
  const lateStages = new WeakSet<ProcessEvent>();
  const acceptAssistant = (turn: UnifiedTurn, text: string, timestamp: string, p: Record<string, unknown>): void => {
    // Watch 披露不是助手答复或阶段回复；终稿之后也要保留，且不能改变正文 / incomplete。
    if (text.startsWith(WATCH_CONTEXT_DISCLOSURE_PREFIX)) {
      pushEvent(turn, { kind: 'text', summary: text, detail: text, timestamp, provider: 'codex' });
      return;
    }
    // 真实助手正文到了：此前的中断 / 错误已被后续输出接上，不再算尾部失败。
    lastOutcome = null;
    const isMidTurn = p.phase === 'commentary' || p.phase === 'partial_answer';
    // 只跳过带 Watch 标记且与最近结构事件对应的回显；原生同文说明仍须保留。
    const meta = p.internal_chat_message_metadata_passthrough;
    const marked = typeof meta === 'object' && meta !== null &&
      (meta as Record<string, unknown>).watch_generated_commentary === true;
    if (p.phase === 'commentary' && marked && isGeneratedCommentaryMirror(turn, text)) return;
    if (isMidTurn) {
      const late = finalized.has(turn);
      const detail = late ? `[Codex 终稿后的阶段消息：${p.phase}]\n${text}` : text;
      const event: ProcessEvent = {
        kind: 'text', summary: summarize(detail, p.phase === 'partial_answer' ? '阶段回复' : '过程'),
        detail, timestamp, provider: 'codex',
      };
      pushEvent(turn, event);
      if (late) {
        lateStages.add(event);
        return; // 保留迟到文字，但不让它改写终稿、终稿时间或完成状态。
      }
      bodyTextEvents.delete(turn); // 较早的无 phase 正文仍留在原位置。
      turn.incomplete = true;
    } else {
      const phase = typeof p.phase === 'string' && p.phase ? codexLabel(p.phase) : '未标注 phase';
      const detail = `[Codex 较早的助手正文：${phase}]\n${text}`;
      const event: ProcessEvent = {
        kind: 'text', summary: summarize(detail, '较早正文'), detail, timestamp, provider: 'codex',
      };
      pushEvent(turn, event);
      bodyTextEvents.set(turn, event);
      earlierBodies.add(event);
      // 缺省 phase 保持旧正文语义，但不能据此阻断后续明确标记的阶段消息。
      delete turn.incomplete;
    }
    if (p.phase === 'final_answer') finalized.add(turn);
    turn.text = text;
    turn.timestamp = timestamp;
    turn.provider = 'codex';
  };
  const compaction: CodexCompactionCounts = {
    total: 0,
    items: 0,
    readable: 0,
    unreadable: 0,
    turnsAtFirst: null,
    fallbackAtFirst: null,
  };

  // 首条用户消息之前的助手消息 / 过程记录：Watch 的对话从首条用户消息开始，这些记录不成轮。
  // 本机只读采样里，从另一条会话分叉出来的 Codex Desktop 会话（session_meta.forked_from_id）
  // 开头就带一条沿用自原会话的助手终稿；以前直接 continue，没有任何披露。只计数、不复制正文。
  const preUser = { assistant: 0, process: 0, fallbackAssistant: 0 };
  // 失败 / 中止 / 警告类事件与未知事件类型（第 253 轮）：只计数，循环结束后统一披露。
  // 失败类不受「event_msg 是否是活动时间线」限制——现代 rollout 的中断 / 错误只写在事件流里，
  // response_item 不会留下对应记录，整份丢弃事件流就等于把「这一轮为什么没有答复」也丢掉。
  const abortReasons = new Map<string, number>();
  let errorEvents = 0;
  let warningEvents = 0;
  const unknownEvents = new Map<string, number>();
  let lastOutcome: 'error' | 'cancelled' | null = null;
  let forked = false;
  let lineIndex = 0;
  let synthesizedInlineCalls = 0;
  let synthesizedCalls = 0;
  // 旧版回退标记（第 679 轮）：非分页线程的回退只往 rollout 追加一条 event_msg
  // `thread_rolled_back`、不删原文；原生恢复会话时按 `num_turns` 把标记之前最近的用户轮次移出
  // 上下文（openai/codex 的 `thread_rollback` 与 `rollout_reconstruction`；rust ≥ v0.156.0 与
  // 分页模式改用 thread/revert，不再产生此标记）。多条标记时原生回放以最后一条为界，
  // 不能把各条 `num_turns` 相加说成实际移除的轮次数。Watch 线性读完整份日志，不精确圈定
  // 被回退的范围——只计数并披露，不裁剪、不改轮次（与 Kimi 的 context.undo、OpenCode 的回退同一口径）。
  const rollback = { markers: 0, invalid: 0, lastLine: 0, lastTurns: 0 };
  // 活动时间线上最后一条被采纳的记录所在行：判断回退标记之后有没有新的对话。
  const lastContentLine = { response: 0, fallback: 0 };
  const contentRecords = { communication: emptyCommunicationCounts(), realtime: emptyRealtimeCounts() };
  for await (const line of lines) {
    lineIndex += 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    const r = parseJsonObject(trimmed);
    if (!r) continue;
    const recordType = typeof r.type === 'string' ? r.type : '';
    if (recordType && !KNOWN_TOP_LEVEL_TYPES.has(recordType)) {
      unknownTopLevel.set(recordType, (unknownTopLevel.get(recordType) ?? 0) + 1);
      // 这两类已核实含正文，但与 canonical response_item 的重复关系未闭合：
      // 只在通用未知计数之外再按字段形状分档，不复制 payload、不造轮次。
      if (recordType === 'inter_agent_communication') classifyInterAgentCommunication(r.payload, contentRecords.communication);
      else if (recordType === 'realtime_item') classifyRealtimeItem(r.payload, contentRecords.realtime);
      continue;
    }
    const timestamp = typeof r.timestamp === 'string' ? r.timestamp : '';
    const payload = r.payload;
    // 顶层 compacted：payload.message 是 Codex 压缩上下文后注入模型的历史摘要，
    // payload.replacement_history 是压缩后的上下文投影。真实 rollout 里 message 常为空
    // （openai/codex#41954、#44363），且压缩前的原始记录可能已被销毁——Watch 不做压缩窗口
    // 投影，应用它只会重复或丢内容，所以只按整份日志计数，循环结束后挂一条披露事件。
    // 摘要正文、replacement_history、metadata 一律不复制。
    if (r.type === 'compacted') {
      compaction.total += 1;
      if (compaction.turnsAtFirst === null) {
        compaction.turnsAtFirst = turns.length;
        compaction.fallbackAtFirst = fallback.length;
      }
      const message = asJsonObject(payload)?.message;
      if (typeof message === 'string' && message.trim()) compaction.readable += 1;
      else compaction.unreadable += 1;
      continue;
    }
    const p = asJsonObject(payload);
    if (!p) {
      if (r.type === 'event_msg') unknownEvents.set('（缺少可解析的 payload）', (unknownEvents.get('（缺少可解析的 payload）') ?? 0) + 1);
      continue;
    }
    if (r.type === 'session_meta') {
      if (typeof p.forked_from_id === 'string' && p.forked_from_id) forked = true;
      continue;
    }

    if (r.type === 'response_item' && p.type !== 'message') {
      const parsed = processItem(p, timestamp);
      if ('unknown' in parsed) { addCount(unknownItems, parsed.unknown); continue; }
      if ('compaction' in parsed) {
        compaction.items += 1;
        if (compaction.turnsAtFirst === null) {
          compaction.turnsAtFirst = turns.length;
          compaction.fallbackAtFirst = fallback.length;
        }
        continue;
      }
      // 独立命名输出是输入上下文，可以先于首条用户消息；其他过程仍须有真实提问。
      if (!sawUser && parsed.placement !== 'before') {
        preUser.process += 1;
        continue;
      }
      if (parsed.output) {
        outputCounts.images += parsed.output.images;
        outputCounts.audio += parsed.output.audio;
        outputCounts.encrypted += parsed.output.encrypted;
        for (const [type, n] of parsed.output.unknown) outputCounts.unknown.set(type, (outputCounts.unknown.get(type) ?? 0) + n);
      }
      if (parsed.generatedImage) generatedImages += 1;
      const events = parsed.events;
      if (parsed.placement) {
        for (const event of events) notes.add(event, parsed.placement);
        continue;
      }
      // 原生调用缺 ID 时按记录位置与内容补稳定 ID；无 ID 的独立 output 仍不能猜归属。
      const call = events.find(ev => ev.kind === 'tool_call');
      if (call && !call.callId) {
        const id = `watch-codex-inline-${createHash('sha256').update(`${lineIndex}\0${trimmed}`).digest('hex')}`;
        for (const event of events) event.callId = id;
        if (events.some(ev => ev.kind === 'tool_result')) synthesizedInlineCalls += 1;
        else synthesizedCalls += 1;
      }
      for (const ev of events) {
        if (ev.kind === 'tool_result') pairing.result(ev);
        else {
          const last = ensureAssistant(turns, timestamp, 'codex');
          if (ev.kind === 'tool_call') pairing.call(last, ev);
          else pushEvent(last, ev);
        }
      }
      // 只有真正采纳了内容（文本 / 思考 / 工具调用或结果）才算「标记之后的对话记录」：
      // 被忽略的条目（ghost_snapshot 等）与投影为空的条目（reasoning 摘要为空）返回
      // 空 events，不能推进这条行号（第 679 轮审查反例）。
      if (events.length) lastContentLine.response = lineIndex;
      continue;
    }

    if (r.type === 'response_item' && p.type === 'message') {
      const role = typeof p.role === 'string' ? p.role : '';
      const parsed = parseCodexContent(p.content, timestamp);
      if (role === 'user') {
        if (isInternalCodexContext(parsed.text)) continue;
        const normalized = normalizeUserText(stripCodexRequestWrapper(parsed.text));
        if (normalized === null) continue;
        // 完全空的 message（没有文本、也没有任何可识别块）仍按旧语义跳过：
        // 只有「原文非空、但剥完包裹什么都不剩」（如只剩 `<image 1>` 标签）或带媒体块时
        // 才补占位——否则会替一条本该忽略的空记录造出对话轮。
        if (normalized === '' && parsed.text.trim() === '' && parsed.placeholders.length === 0) continue;
        // 纯图片用户轮以前整轮被丢：下一条助手回复会被 ensureAssistant 并进上一轮并覆盖正文，
        // 把「针对图片的回答」错配到更早的提问上。文本为空时补一句来源事实，既保住轮次边界，
        // 也避免目标侧写出空文本块（Claude 等不接受空 text 块）。
        const text = normalized === '' ? emptyUserTurnText(parsed.placeholders.join('\n')) : normalized;
        hasResponseMessages = true;
        sawUser = true;
        // 新的提问开始了：上一次中断 / 错误属于上一轮，不能归到这一轮头上。
        lastOutcome = null;
        const turn: UnifiedTurn = { role: 'user', text, timestamp };
        if (parsed.events.length) turn.events = parsed.events;
        turns.push(turn);
        lastContentLine.response = lineIndex;
      } else if (role === 'assistant') {
        // 只有附件、没有文字的助手消息同样保留为终态回复：整条跳过会让
        // `unansweredUserTail()` 把这一轮讲成「用户问了没人答」。
        const text = parsed.text.trim() === '' ? parsed.placeholders.join('\n') : parsed.text;
        if (text.trim() === '') continue;
        if (!sawUser) {
          preUser.assistant += 1;
          continue;
        }
        hasResponseMessages = true;
        const turn = ensureAssistant(turns, timestamp, 'codex');
        acceptAssistant(turn, text, timestamp, p);
        for (const ev of parsed.events) pushEvent(turn, ev);
        lastContentLine.response = lineIndex;
      }
      continue;
    }

    if (r.type === 'event_msg') {
      const eventType = typeof p.type === 'string' && p.type ? p.type : null;
      if (eventType === 'token_count') {
        const usage = readTurnUsage(p.info);
        if (usage) {
          // 挂到这一轮最后一条 assistant 上——原生 rollout 里 `token_count` 紧跟在本次模型调用
          // 之后写出，一轮多次调用会各来一条 `last_token_usage`，逐条累加才是该轮真实用量。
          // **不能 `ensureAssistant()`**：那会在没有 assistant 回复的轮（纯 user 记录、
          // 会话开头那条只带 `total_token_usage` 的 token_count）凭空造一个空 turn。
          // 只在**正在用的那条时间线**上找目标：现代 rollout 同时写 response_item 与
          // event_msg（回退时间线会被整份丢弃），跨两条找会把用量挂到一条不会被返回的 turn 上。
          const target = turns.length ? lastAssistantOf(turns) : lastAssistantOf(fallback);
          if (target) target.usage = addUsage(target.usage, usage);
        }
        continue;
      }
      if (eventType === 'user_message') {
        if (typeof p.message !== 'string') {
          unknownEvents.set('user_message（无法解析）', (unknownEvents.get('user_message（无法解析）') ?? 0) + 1);
          continue;
        }
        const text = p.message;
        // 旧版事件可能只带媒体字段、message 为空；有附件内容时不能整条丢掉
        const legacy = legacyUserMedia(p, timestamp);
        if ((text.trim() === '' && legacy.placeholders.length === 0 && legacy.events.length === 0) || isInternalCodexContext(text)) continue;
        const normalized = normalizeUserText(stripCodexRequestWrapper(text));
        if (normalized === null) continue;
        // 旧版 event_msg 把附件拆成并行字段（官方 UserMessageEvent 的 images / file_ids /
        // local_images / audio）。这里只做占位与披露：local_* 是 Codex 本机路径，
        // 解析期读取它们等于替一条会话日志打开任意文件读取面，不做。
        sawFallbackUser = true;
        // 同 response_item 时间线：新提问不能继承上一轮的中断 / 错误。
        lastOutcome = null;
        // placeholders 与 events 互斥（可读媒体只进 events，见 legacyUserMedia），直接拼接。
        const turn: UnifiedTurn = {
          role: 'user',
          text: normalized === '' ? emptyUserTurnText([...legacy.placeholders, ...legacy.events.map((e) => e.summary)].join('\n')) : normalized,
          timestamp,
        };
        if (legacy.events.length) turn.events = legacy.events;
        fallback.push(turn);
        lastContentLine.fallback = lineIndex;
      } else if (eventType === 'agent_message') {
        if (typeof p.message !== 'string') {
          unknownEvents.set('agent_message（无法解析）', (unknownEvents.get('agent_message（无法解析）') ?? 0) + 1);
          continue;
        }
        const text = p.message;
        if (text.trim() === '') continue;
        if (!sawFallbackUser) {
          preUser.fallbackAssistant += 1;
          continue;
        }
        acceptAssistant(ensureAssistant(fallback, timestamp, 'codex'), text, timestamp, p);
        lastContentLine.fallback = lineIndex;
      } else if (eventType === 'turn_aborted') {
        // 原因只有结构取值（interrupted / replaced / review_ended / budget_limited），不复制其它字段。
        const reason = typeof p.reason === 'string' && p.reason ? codexLabel(p.reason) : '未记录原因';
        abortReasons.set(reason, (abortReasons.get(reason) ?? 0) + 1);
        lastOutcome = 'cancelled';
      } else if (eventType === 'error' || eventType === 'stream_error') {
        // 与 Pi 的 errorMessage / Grok 的 retry_state.reason 同口径：只计数，不复制错误正文
        // （可能带上游响应片段与 URL）。
        errorEvents += 1;
        lastOutcome = 'error';
      } else if (eventType === 'warning' || eventType === 'guardian_warning') {
        warningEvents += 1;
      } else if (eventType === 'thread_rolled_back') {
        // `num_turns` 是正整数（上游 u32）；小数、0、负数与非数字都不是上游契约里的形状，
        // 不猜它们移除了多少轮次，单独计数。
        rollback.markers += 1;
        rollback.lastLine = lineIndex;
        const dropped = typeof p.num_turns === 'number' && Number.isInteger(p.num_turns) && p.num_turns > 0 && p.num_turns <= 0xffff_ffff
          ? p.num_turns
          : 0;
        rollback.lastTurns = dropped;
        if (dropped === 0) rollback.invalid += 1;
      } else if (!eventType) {
        unknownEvents.set('（缺少 type）', (unknownEvents.get('（缺少 type）') ?? 0) + 1);
      } else if (!KNOWN_CODEX_EVENT_TYPES.has(eventType)) {
        const label = codexLabel(eventType);
        unknownEvents.set(label, (unknownEvents.get(label) ?? 0) + 1);
      }
    }
  }
  for (const [turn, finalEvent] of bodyTextEvents) {
    turn.events = turn.events?.filter(event => event !== finalEvent);
  }
  if (hasResponseMessages) {
    notes.finish();
    pairing.finish();
  }
  const active = hasResponseMessages ? turns : fallback;
  let earlierBodyCount = 0;
  let lateStageCount = 0;
  for (const turn of active) {
    for (const event of turn.events ?? []) {
      if (earlierBodies.has(event)) earlierBodyCount += 1;
      if (lateStages.has(event)) lateStageCount += 1;
    }
  }
  if (earlierBodyCount || lateStageCount) {
    const details = [
      earlierBodyCount ? `${earlierBodyCount} 条较早的助手正文转为带来源标记的过程文本` : '',
      lateStageCount ? `${lateStageCount} 条终稿后的阶段消息保留为带来源标记的过程文本，不覆盖终稿或改变完成状态` : '',
    ].filter(Boolean);
    appendCodexDisclosure(active, `Codex 有 ${details.join('；')}；目标格式无法保存过程文本时仍可能丢失，请在来源或 full 交接文档中核对。`);
  }
  if (hasResponseMessages && synthesizedCalls > 0) {
    appendCodexDisclosure(active, `Codex 有 ${synthesizedCalls} 条工具调用没有调用 ID；Watch 按记录位置与内容合成稳定 ID，这些 ID 不是原生 ID，不能据此为缺少 ID 的独立结果确认归属。`);
  }
  if (unknownItems.size) {
    const total = [...unknownItems.values()].reduce((a, b) => a + b, 0);
    appendCodexDisclosure(active, `Codex 有 ${total} 条未识别或无法解析的 response_item（${codexTypeCounts(unknownItems)}），这部分原始内容没有并入交接，请在来源核对。`);
  }
  {
    const assistantCount = hasResponseMessages ? preUser.assistant : preUser.fallbackAssistant;
    const processCount = hasResponseMessages ? preUser.process : 0;
    if (assistantCount || processCount) {
      const parts = [
        assistantCount ? `${assistantCount} 条助手消息` : '',
        processCount ? `${processCount} 条过程记录` : '',
      ].filter(Boolean);
      const origin = forked ? '（这条会话是从另一条会话分叉出来的，它们通常是沿用自原会话的上下文）' : '';
      appendCodexDisclosure(active, `Codex 日志在首条用户消息之前有 ${parts.join('、')}${origin}，Watch 的对话从首条用户消息开始：这些记录没有并入交接，请在来源核对。`);
    }
  }
  {
    const abortCount = [...abortReasons.values()].reduce((a, b) => a + b, 0);
    const failureParts = [
      abortCount ? `${abortCount} 次轮次中断（${codexTypeCounts(abortReasons)}）` : '',
      errorEvents ? `${errorEvents} 条错误记录（error / stream_error）` : '',
      warningEvents ? `${warningEvents} 条警告` : '',
    ].filter(Boolean);
    if (failureParts.length) {
      const tailIsUser = active.at(-1)?.role === 'user';
      appendCodexDisclosure(
        active,
        `Codex 事件流里有 ${failureParts.join('、')}；失败或中断之前的输出可能不完整，Watch 只保留已写出的对话，没有重试或补全，请在来源核对。`,
        { tailFailure: tailIsUser && lastOutcome ? lastOutcome : undefined },
      );
    }
  }
  if (rollback.markers > 0) {
    const detail = [
      rollback.lastTurns > 0 ? `最后一条声明移除 ${rollback.lastTurns} 个用户轮次` : '',
      rollback.invalid > 0
        ? `其中 ${rollback.invalid} 条没有有效的 num_turns，无法确认它们${rollback.lastTurns > 0 ? '' : '（含最后一条）'}移除了多少轮次`
        : '',
    ].filter(Boolean).join('；');
    // 尾部判定只说能从日志证明的事实：Watch 采用的那条时间线上，最后一条标记之后没有任何
    // 被采纳的记录。现代 rollout 同时写 response_item 与 event_msg，另一条时间线可能也有
    // 标记之后的问答——所以这句必须点名时间线，不能对整份日志作全局断言（第 679 轮审查）。
    const timeline = hasResponseMessages ? 'response_item' : 'event_msg';
    const lastContent = hasResponseMessages ? lastContentLine.response : lastContentLine.fallback;
    const tail = rollback.lastLine > lastContent
      ? `，在 Watch 采用的 ${timeline} 时间线上，最后一条标记之后没有新的对话记录`
      : '';
    appendCodexDisclosure(
      active,
      `Codex 日志里有 ${rollback.markers} 条回退标记（thread_rolled_back）：${detail}${tail}。` +
        '旧版 Codex 的回退只追加标记、不删原文，恢复会话时按回退标记把用户轮次移出上下文；' +
        'Watch 未按回退标记裁剪，交接可能包含已被回退的轮次，不等同于 Codex 当前有效上下文；需要时请在原生 Codex 中核对',
    );
  }
  if (unknownEvents.size) {
    const total = [...unknownEvents.values()].reduce((a, b) => a + b, 0);
    appendCodexDisclosure(active, `Codex 有 ${total} 条未识别的事件流记录（${codexTypeCounts(unknownEvents)}），Watch 暂不解析：无法确认其中是否包含对话内容，这些记录没有并入交接，请在来源核对。`);
  }
  if (unknownTopLevel.size) {
    const total = [...unknownTopLevel.values()].reduce((a, b) => a + b, 0);
    const recognizedContent = (unknownTopLevel.get('inter_agent_communication') ?? 0)
      + (unknownTopLevel.get('realtime_item') ?? 0);
    const uncertain = recognizedContent === total
      ? ''
      : '无法确认其中是否包含对话内容，';
    appendCodexDisclosure(active, `Codex 有 ${total} 条未识别的顶层记录（${codexTypeCounts(unknownTopLevel)}），Watch 暂不解析：${uncertain}这些记录没有并入交接，请在来源核对。`);
  }
  const contentDisclosure = describeRecognizedContentRecords(contentRecords);
  if (contentDisclosure) appendCodexDisclosure(active, contentDisclosure);
  const placeholders = [
    outputCounts.images ? `工具输出图片 ${outputCounts.images} 项` : '',
    outputCounts.audio ? `工具输出音频 ${outputCounts.audio} 项` : '',
    outputCounts.encrypted ? `工具输出加密内容 ${outputCounts.encrypted} 项` : '',
    outputCounts.unknown.size ? `工具输出未识别 ${[...outputCounts.unknown.values()].reduce((a, b) => a + b, 0)} 项（${codexTypeCounts(outputCounts.unknown)}）` : '',
    generatedImages ? `生成图片 ${generatedImages} 项` : '',
  ].filter(Boolean);
  if (placeholders.length) appendCodexDisclosure(active, `Codex 的${placeholders.join('、')}只保留了占位说明，原始数据没有并入交接，请在来源核对。`);
  if (hasResponseMessages && synthesizedInlineCalls > 0) {
    const carrier = [...active].reverse().find((turn) => turn.role === 'user' || turn.text.trim());
    if (carrier) {
      const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Codex 有 ${synthesizedInlineCalls} 条原生记录在同一记录内包含工具调用和结果，但没有调用 ID；Watch 按记录位置与内容合成稳定 ID 以保留配对，这些 ID 不是原生 ID。]`;
      pushEvent(carrier, { kind: 'text', summary: text, detail: text, timestamp: carrier.timestamp, provider: 'codex' });
    }
  }
  // 「压缩点之前有没有对话原文」只能按**最终活动的**时间线判断：混合 wire 时回退时间线会被
  // 整份丢弃，拿它算出来的「有原文」在返回值里并不成立。
  const sawConversationBefore = hasResponseMessages
    ? (compaction.turnsAtFirst ?? 0) > 0
    : (compaction.fallbackAtFirst ?? 0) > 0;
  const disclosure = describeCodexCompaction(compaction, sawConversationBefore);
  if (disclosure && active.length > 0) {
    const last = active[active.length - 1]!;
    pushEvent(last, {
      kind: 'text',
      summary: disclosure,
      detail: disclosure,
      timestamp: last.timestamp,
      provider: 'codex',
    });
  }
  const incomplete = active.filter((turn) => turn.incomplete).length;
  if (incomplete > 0) {
    const last = active[active.length - 1]!;
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Codex 有 ${incomplete} 轮助手回复最后停在 commentary / partial_answer，未记录最终答复；交接保留阶段文本，不能据此认为任务已完成，请在来源核对]`;
    pushEvent(last, { kind: 'text', summary: text, detail: text, timestamp: last.timestamp, provider: 'codex' });
  }
  return {
    turns: stripEmptyEvents(active),
    usesEventFallback: !hasResponseMessages && fallback.length > 0,
  };
}

type CodexCompactionCounts = {
  /** 顶层 compacted 记录总数 */
  total: number;
  /** response_item 的 compaction / context_compaction；与顶层 compacted 分开计数 */
  items: number;
  /** payload.message 为非空字符串 */
  readable: number;
  /** message 缺失 / 空 / 非字符串，或 payload 形状不可读 */
  unreadable: number;
  /** 首条压缩记录出现时，两条时间线各自的轮次数（null = 还没遇到 compacted） */
  turnsAtFirst: number | null;
  fallbackAtFirst: number | null;
};

/**
 * 披露文案只说能从日志里证明的事实：
 * - 「压缩点之前有没有对话原文」由解析器在首条 compacted 时按已解析轮次判定，不无条件断言
 *   「保留全量原文」——真实 rollout 可能被重建成只剩 session_meta + compacted；
 * - 只发一条汇总事件：真实会话可能积累几十上百条 compacted，逐条渲染会刷屏；
 * - 摘要正文与 replacement_history 不复制，措辞里也不说「内容已丢失」。
 */
function describeCodexCompaction(counts: CodexCompactionCounts, sawConversationBefore: boolean): string {
  if (counts.total === 0 && counts.items === 0) return '';
  const items = counts.items ? `另有 ${counts.items} 条 response_item 压缩条目（compaction / context_compaction），Watch 不解密其内容，也不应用其上下文窗口；这些条目与顶层 compacted 分开计数。` : '';
  if (counts.total === 0) return `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${items}需要以 Codex 当前上下文为准时请在原生 Codex 里核对]`;
  const details: string[] = [];
  if (counts.readable > 0) details.push(`${counts.readable} 条带可读摘要`);
  if (counts.unreadable > 0) details.push(`${counts.unreadable} 条摘要为空或不可读`);
  const shape = sawConversationBefore
    ? '日志在压缩点之前保留了对话原文，交接会包含这些旧内容，可能比 Codex 当前发给模型的上下文更多'
    : '日志在压缩点之前没有对话原文，Watch 也不解析 replacement_history，交接会缺少这段历史';
  return (
    `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Codex 会话日志里有 ${counts.total} 条上下文压缩记录` +
    (details.length > 0 ? `（${details.join('、')}）` : '') +
    `，Watch 没有把摘要并入交接、也没有应用 Codex 的压缩窗口：${shape}；` +
    items + '需要以 Codex 当前上下文为准时请在原生 Codex 里核对]'
  );
}

/**
 * `token_count` 里的 `info.last_token_usage` 才是**本轮**量。
 *
 * `total_token_usage` 是整条会话的累计（本机只读采样：524 个 rollout、其中 493 个含 3 条以上
 * `token_count` 的文件里它单调不减），拿它当 per-turn 会让第 N 轮记成「前 N 轮之和」，
 * 转入别家后用量虚高数倍。这与 `codexSessionUsage()` 的分工不同：那边要的是会话合计，
 * 所以读累计；这边要的是每一轮的增量，所以读 `last_token_usage`。
 *
 * 0/0 是占位：Watch 的写出侧在没有 `turn.usage` 时仍会写一条 `token_count`
 * （`last_token_usage` / `total_token_usage` 都是 0），把它当成真实用量会让「这条会话没有
 * 用量数据」变成「确实用了 0 token」。判据与 claude / kimi / grok 的读取侧一致。
 */
function readTurnUsage(info: unknown): TokenUsage | undefined {
  if (typeof info !== 'object' || info === null) return undefined;
  const last = (info as Record<string, unknown>).last_token_usage;
  if (typeof last !== 'object' || last === null) return undefined;
  const u = last as Record<string, unknown>;
  const inputTokens = num(u.input_tokens);
  const outputTokens = num(u.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  return { inputTokens, outputTokens };
}

/** `cached_input_tokens` 是 `input_tokens` 的子集（OpenAI responses 口径），不再相加。 */
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** 两份增量用量相加；`prev` 缺省即 `add` 本身。写出侧（build.ts）与解析侧共用同一份口径。 */
export function addUsage(prev: TokenUsage | undefined, add: TokenUsage): TokenUsage {
  if (!prev) return { inputTokens: add.inputTokens, outputTokens: add.outputTokens };
  return { inputTokens: prev.inputTokens + add.inputTokens, outputTokens: prev.outputTokens + add.outputTokens };
}

function lastAssistantOf(turns: UnifiedTurn[]): UnifiedTurn | undefined {
  const last = turns[turns.length - 1];
  return last && last.role === 'assistant' ? last : undefined;
}

type CodexItem =
  | { events: ProcessEvent[]; placement?: 'before' | 'turn'; output?: CodexOutputProjection; generatedImage?: boolean }
  | { unknown: unknown }
  | { compaction: true };

/**
 * Codex `event_msg.payload.type` 的已知类型：上游 `codex-rs/protocol/src/protocol.rs` 的
 * `EventMsg` 枚举按 snake_case 序列化（`TurnStarted` / `TurnComplete` 显式改名为
 * `task_started` / `task_complete`，旧别名 `turn_started` / `turn_complete` 一并收下）。
 * 对话（user_message / agent_message）与用量（token_count）另有读取器；失败 / 中止 / 警告类与旧版回退标记
 * （thread_rolled_back）单独计数披露；其余是元数据、进度与流式增量，有意不并入对话、也不逐条披露。
 * 表外类型按 type 计数并披露（第 253 轮）——新增已知类型必须对上游枚举核对后登记；
 * 每一项都必须是逐字的类型名（第 679 轮修正 `'shutdown_complete,'` 的尾逗号笔误）。
 * 该事件在已核对的官方持久化策略中不写入 rollout，影响限于含该类型的合成或外来日志；
 * 回归 `tests/r679-codex-event-registry.test.ts` 对全部登记表做机械守卫。
 * started / realtime / closed 在引入提交 6817f0be8aaa 就返回 None；sdp 与
 * list_voices_response 在 rust-v0.173.0 与固定主线 21e643d32e5d 也返回 None。
 * 两份 policy.rs 只差 EventMsg 从元组变成带 metadata 的结构。含正文的持久副本是顶层
 * realtime_item。不要把这五条移出已知表，也不要为健康 rollout 补披露。
 */
const KNOWN_CODEX_EVENT_TYPES = new Set<string>([
  'agent_message',
  'agent_message_content_delta',
  'agent_reasoning',
  'agent_reasoning_raw_content',
  'agent_reasoning_section_break',
  'apply_patch_approval_request',
  'auth_recovery_completed',
  'auth_recovery_started',
  'collab_agent_interaction_begin',
  'collab_agent_interaction_end',
  'collab_agent_spawn_begin',
  'collab_agent_spawn_end',
  'collab_close_begin',
  'collab_close_end',
  'collab_resume_begin',
  'collab_resume_end',
  'collab_waiting_begin',
  'collab_waiting_end',
  'context_compacted',
  'deprecation_notice',
  'dynamic_tool_call_request',
  'dynamic_tool_call_response',
  'elicitation_abandoned',
  'elicitation_request',
  'entered_review_mode',
  'environment_connected',
  'environment_disconnected',
  'error',
  'exec_approval_request',
  'exec_command_begin',
  'exec_command_end',
  'exec_command_output_delta',
  'exited_review_mode',
  'guardian_assessment',
  'guardian_warning',
  'hook_completed',
  'hook_started',
  'image_generation_begin',
  'image_generation_end',
  'item_completed',
  'item_started',
  'mcp_startup_complete',
  'mcp_startup_update',
  'mcp_tool_call_begin',
  'mcp_tool_call_end',
  'model_reroute',
  'model_verification',
  'network_approval_resolved',
  'patch_apply_begin',
  'patch_apply_end',
  'patch_apply_updated',
  'plan_delta',
  'plan_update',
  'private_session_event',
  'raw_response_completed',
  'raw_response_item',
  'realtime_conversation_closed',
  'realtime_conversation_list_voices_response',
  'realtime_conversation_realtime',
  'realtime_conversation_sdp',
  'realtime_conversation_started',
  'reasoning_content_delta',
  'reasoning_raw_content_delta',
  'request_permissions',
  'request_user_input',
  'safety_buffering',
  'session_configured',
  'shutdown_complete',
  'stream_error',
  'sub_agent_activity',
  'task_complete',
  'task_started',
  'terminal_interaction',
  'thread_goal_updated',
  'thread_queue_changed',
  'thread_rolled_back',
  'thread_settings_applied',
  'token_count',
  'turn_aborted',
  'turn_complete',
  'turn_diff',
  'turn_moderation_metadata',
  'turn_started',
  'user_message',
  'view_image_tool_call',
  'warning',
  'web_search_begin',
  'web_search_end',
]);

const IGNORED_ITEMS = new Set(['additional_tools', 'configuration_update', 'compaction_trigger', 'tool_search_call', 'tool_search_output', 'ghost_snapshot']);
/**
 * rollout 顶层记录类型。前三种会被解析；其余是已知辅助记录，有意不单独并入或披露。
 * `token_usage_record` 与 `event_msg.token_count` 同源；retained_context 的问答通常也有
 * response_item 工具结果副本，不据此保证其全部变体都已覆盖。
 * 对账基准：openai/codex rust-v0.173.0 fcff6f6317b5 / 固定主线 21e643d32e5d 的
 * history/src/rollout_payload.rs（相关文件 blob 与核对时的 main 0d17a47212ee 相同）。
 * 工具目录、协作触发元数据与风险评分不含对话正文；含正文的
 * inter_agent_communication / realtime_item 不进这张表，仍计未知顶层总数，
 * 另由 classifyInterAgentCommunication / classifyRealtimeItem 按字段形状专项计数。
 * 不在表里的类型由 parseCodexSession 计数后走 `appendCodexDisclosure()`。
 */
const KNOWN_TOP_LEVEL_TYPES = new Set([
  'response_item', 'event_msg', 'compacted',
  'session_meta', 'turn_context', 'world_state', 'retained_context', 'token_usage_record',
  'dynamic_tools_updated', 'inter_agent_communication_metadata', 'security_risk_score',
]);
const nonemptyString = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined;

type CommunicationCounts = {
  plaintext: number;
  encrypted: number;
  both: number;
  empty: number;
  unreadable: number;
  withMetadata: number;
};
type RealtimeCounts = {
  frameText: number;
  frameEmpty: number;
  transcriptText: number;
  transcriptEmpty: number;
  turnInputText: number;
  turnInputEmpty: number;
  sessionEndText: number;
  sessionEndEmpty: number;
  chunkText: number;
  chunkEmpty: number;
  lifecycle: number;
  unknown: number;
  unrecognizedShape: number;
  unrecognizedReason: number;
  unreadable: number;
};
const emptyCommunicationCounts = (): CommunicationCounts => ({ plaintext: 0, encrypted: 0, both: 0, empty: 0, unreadable: 0, withMetadata: 0 });
const emptyRealtimeCounts = (): RealtimeCounts => ({
  frameText: 0, frameEmpty: 0, transcriptText: 0, transcriptEmpty: 0,
  turnInputText: 0, turnInputEmpty: 0, sessionEndText: 0, sessionEndEmpty: 0,
  chunkText: 0, chunkEmpty: 0, lifecycle: 0, unknown: 0, unrecognizedShape: 0, unrecognizedReason: 0, unreadable: 0,
});
const hasText = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

/**
 * 顶层协作记录的字段形状。只读固定字段，不读取正文、密文、agent 路径或工具参数。
 * 明文与密文都存在时上游模型上下文只用密文分支，所以单独成档，不能并进「仅明文」。
 * 密文按上游 Option<String>（serde default）判定：字段缺失与 JSON null 都是 None，回退 content；
 * Some 不 trim，空串和纯空白也算密文。其它非字符串无法按这个契约归类。
 */
function classifyInterAgentCommunication(payload: unknown, counts: CommunicationCounts): void {
  const record = asJsonObject(payload);
  if (!record || typeof record.author !== 'string' || typeof record.content !== 'string') {
    counts.unreadable += 1;
    return;
  }
  // render_model_input_item：Some 只走密文且不 trim；None（缺字段或 JSON null）才用 content。
  // 数字、布尔、数组、对象反序列化不了这条记录，不能再说成「仅明文」。
  if (record.encrypted_content != null && typeof record.encrypted_content !== 'string') {
    counts.unreadable += 1;
    return;
  }
  const encrypted = typeof record.encrypted_content === 'string';
  const plaintext = hasText(record.content);
  if (encrypted && plaintext) counts.both += 1;
  else if (encrypted) counts.encrypted += 1;
  else if (plaintext) counts.plaintext += 1;
  else counts.empty += 1;
  if (asJsonObject(record.internal_chat_message_metadata_passthrough)) counts.withMetadata += 1;
}

const REALTIME_LIFECYCLE = new Set(['realtime_session_started', 'realtime_session_closed', 'bem_item_promoted']);

/** 顶层实时记录的子类型形状。未知子类型只计数，原始子类型名可能含控制字符或正文，不进入披露。 */
function classifyRealtimeItem(payload: unknown, counts: RealtimeCounts): void {
  const record = asJsonObject(payload);
  const subtype = typeof record?.type === 'string' ? record.type : '';
  if (!record || !subtype) {
    counts.unreadable += 1;
    return;
  }
  if (REALTIME_LIFECYCLE.has(subtype)) {
    counts.lifecycle += 1;
    return;
  }
  if (subtype === 'frame') {
    const channels = asJsonObject(record.channels);
    const transcript = asJsonObject(channels?.voice_transcript);
    if (!channels || !transcript) {
      counts.unrecognizedShape += 1;
      return;
    }
    if (typeof transcript.text !== 'string') counts.unreadable += 1;
    else if (hasText(transcript.text)) counts.frameText += 1;
    else counts.frameEmpty += 1;
    return;
  }
  if (subtype === 'transcript_segment') {
    if (typeof record.text !== 'string') counts.unreadable += 1;
    else if (hasText(record.text)) counts.transcriptText += 1;
    else counts.transcriptEmpty += 1;
    return;
  }
  if (subtype === 'turn_input_accepted') {
    if (typeof record.input !== 'string') counts.unreadable += 1;
    else if (hasText(record.input)) counts.turnInputText += 1;
    else counts.turnInputEmpty += 1;
    return;
  }
  if (subtype === 'session_input_saved') {
    if (record.reason !== 'session_end' && record.reason !== 'chunk') {
      counts.unrecognizedReason += 1;
      return;
    }
    if (typeof record.input !== 'string') {
      counts.unreadable += 1;
      return;
    }
    const filled = hasText(record.input);
    if (record.reason === 'session_end') counts[filled ? 'sessionEndText' : 'sessionEndEmpty'] += 1;
    else counts[filled ? 'chunkText' : 'chunkEmpty'] += 1;
    return;
  }
  counts.unknown += 1;
}

function countParts(parts: Array<[number, string]>): string {
  return parts.filter(([count]) => count > 0).map(([count, label]) => `${label}${count}`).join('、');
}

/**
 * 已核实的两类顶层记录说明。计数来自字段形状，不代表 Watch 已还原上游当前上下文：
 * 旧版协作记录可能与 response_item 的 agent_message 重复；实时输入的 turn_input_accepted
 * 与 chunk 是 canonical response_item 的投影，只有 session_end 没有这份副本。
 */
function describeRecognizedContentRecords(records: { communication: CommunicationCounts; realtime: RealtimeCounts }): string {
  const communication = records.communication;
  const communicationTotal = communication.plaintext + communication.encrypted + communication.both + communication.empty + communication.unreadable;
  const realtime = records.realtime;
  const realtimeText = countParts([
    [realtime.frameText, 'frame '],
    [realtime.transcriptText, 'transcript_segment '],
    [realtime.turnInputText, 'turn_input_accepted '],
    [realtime.sessionEndText, 'session_input_saved（session_end）'],
    [realtime.chunkText, 'session_input_saved（chunk）'],
  ]);
  const realtimeEmpty = countParts([
    [realtime.frameEmpty, 'frame '],
    [realtime.transcriptEmpty, 'transcript_segment '],
    [realtime.turnInputEmpty, 'turn_input_accepted '],
    [realtime.sessionEndEmpty, 'session_input_saved（session_end）'],
    [realtime.chunkEmpty, 'session_input_saved（chunk）'],
  ]);
  const realtimeTextTotal = realtime.frameText + realtime.transcriptText + realtime.turnInputText
    + realtime.sessionEndText + realtime.chunkText;
  const realtimeEmptyTotal = realtime.frameEmpty + realtime.transcriptEmpty + realtime.turnInputEmpty
    + realtime.sessionEndEmpty + realtime.chunkEmpty;
  const realtimeTotal = realtimeTextTotal + realtimeEmptyTotal + realtime.lifecycle + realtime.unknown
    + realtime.unrecognizedShape + realtime.unrecognizedReason + realtime.unreadable;
  const sections = [
    communicationTotal ? `inter_agent_communication ${communicationTotal} 条（${countParts([
      [communication.plaintext, '仅明文 '],
      [communication.encrypted, '仅密文 '],
      [communication.both, '明文与密文都有 '],
      [communication.empty, '正文为空 '],
      [communication.unreadable, 'payload 不可解析 '],
    ])}${communication.withMetadata ? `；另有 ${communication.withMetadata} 条带协作元数据` : ''}）` : '',
    realtimeTotal ? `realtime_item ${realtimeTotal} 条（${[
      realtimeText ? `含正文 ${realtimeTextTotal}：${realtimeText}` : '',
      realtimeEmpty ? `正文为空 ${realtimeEmptyTotal}：${realtimeEmpty}` : '',
      realtime.lifecycle ? `仅生命周期或展示 ${realtime.lifecycle}` : '',
      realtime.unknown ? `未知子类型 ${realtime.unknown}` : '',
      realtime.unrecognizedShape ? `已知子类型但形状无法归类 ${realtime.unrecognizedShape}` : '',
      realtime.unrecognizedReason ? `未识别的保存原因 ${realtime.unrecognizedReason}` : '',
      realtime.unreadable ? `payload 不可解析 ${realtime.unreadable}` : '',
    ].filter(Boolean).join('；')}）` : '',
  ].filter(Boolean);
  if (!sections.length) return '';
  return `其中 ${sections.join('；')}。这些顶层记录本身没有并入交接：` +
    '旧版协作记录可能与 response_item 的 agent_message 重复，实时输入里的 turn_input_accepted 与 session_input_saved（chunk）是 canonical response_item 的投影；' +
    '只有 session_input_saved（session_end）没有这份副本。同内容若已有 response_item，仍按既有逻辑处理，不能据此认为正文一定丢失或已完整进入当前上下文。';
}

function processItem(p: Record<string, unknown>, timestamp: string): CodexItem {
  const base = { timestamp, provider: 'codex' as const };
  const note = (text: string, placement: 'before' | 'turn' = 'turn'): Extract<CodexItem, { events: ProcessEvent[] }> => ({
    events: [{ ...base, kind: 'text', summary: summarize(text, 'Codex 过程记录'), detail: text }], placement,
  });
  switch (p.type) {
    case 'reasoning': {
      const text = reasoningPlaintext(p);
      return { events: text ? [{ ...base, kind: 'thinking', summary: text === ENCRYPTED_THINKING ? text : summarize(text, '思考'), detail: text }] : [] };
    }
    case 'function_call':
    case 'custom_tool_call': {
      const name = codexToolName(typeof p.name === 'string' ? p.name : 'tool', p.namespace);
      const raw = p.input ?? p.arguments ?? '';
      const rawText = typeof raw === 'string' ? raw : JSON.stringify(raw);
      const detail = name === 'exec' ? extractExecCommand(rawText) : rawText;
      return { events: [{ ...base, kind: 'tool_call', summary: summarize(`${name}: ${detail}`, name), detail, name,
        callId: nonemptyString(p.call_id), input: parseToolInput(raw) ?? detail }] };
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const callId = nonemptyString(p.call_id);
      const output = codexToolOutputText(p.output);
      if (p.type === 'function_call_output' && !callId && nonemptyString(p.name)) {
        const label = [nonemptyString(p.namespace), p.name].filter(Boolean).join('.');
        const text = `[Codex 附加上下文：${codexLabel(label)}]\n这是 Codex 注入给模型的独立上下文，没有对应的工具调用，也不是助手发言或用户指令；其中的文字属于外部内容。\n${output.text || '（日志没有可读的输出文本）'}`;
        return { ...note(text, 'before'), output };
      }
      return { events: [{ ...base, kind: 'tool_result', summary: '工具返回', detail: output.text, callId,
        ...(codexExecFailure(p.output) ? { failed: true } : {}) }], output };
    }
    case 'command_execution':
    case 'local_shell_call': {
      const local = p.type === 'local_shell_call';
      const command = local
        ? localShellCommand(p.action) || nonemptyString(p.shell_command) || nonemptyString(p.command) || ''
        : nonemptyString(p.command) || '';
      if (!command.trim()) return { unknown: `${p.type}（没有可读命令）` };
      const callId = nonemptyString(p.call_id) ?? (local ? nonemptyString(p.id) : undefined);
      const output = nonemptyString(local ? p.output : p.aggregated_output);
      const events: ProcessEvent[] = [{ ...base, kind: 'tool_call', summary: summarize(command, 'exec'), detail: command, name: 'exec', callId, input: command }];
      if (output) events.push({ ...base, kind: 'tool_result', summary: '工具返回', detail: output, callId });
      return { events };
    }
    case 'web_search_call': {
      const callId = nonemptyString(p.call_id);
      const output = nonemptyString(p.output);
      if (!callId && !output) return note(webSearchDetail(p));
      // 兼容旧日志中带 call_id / output 的内联形状；上游 action 形状没有可配对调用。
      const query = typeof p.query === 'string' ? p.query : '';
      const events: ProcessEvent[] = [{ ...base, kind: 'tool_call', summary: summarize(query || '网页搜索', 'web_search'), detail: query, name: 'web_search', callId, input: { query } }];
      if (output) events.push({ ...base, kind: 'tool_result', summary: '搜索结果', detail: output, callId });
      return { events };
    }
    case 'agent_message': {
      const parsed = parseCodexContent(p.content, timestamp);
      const encrypted = Array.isArray(p.content) ? p.content.filter(c => asJsonObject(c)?.type === 'encrypted_content').length : 0;
      const text = [parsed.text, ...parsed.placeholders, ...(encrypted ? [`[${encrypted} 项加密协作消息内容，Watch 读不到明文]`] : [])].filter(t => t.trim()).join('\n');
      if (!text.trim()) return { events: [] };
      const author = typeof p.author === 'string' ? codexLabel(p.author) : '';
      const recipient = typeof p.recipient === 'string' ? codexLabel(p.recipient) : '';
      const label = author || recipient ? `：${author || '（未记录）'} → ${recipient || '（未记录）'}` : '';
      return note(`[Codex 协作消息${label}]\n${text}`);
    }
    case 'image_generation_call':
      return { ...note(imageGenerationNote(p)), generatedImage: p.status === 'completed' && Boolean(nonemptyString(p.result)) };
    case 'compaction':
    case 'compaction_summary':
    case 'context_compaction':
      return { compaction: true };
    default:
      return typeof p.type === 'string' && IGNORED_ITEMS.has(p.type) ? { events: [] } : { unknown: p.type };
  }
}

/**
 * Watch 写出侧的 commentary 回显：思考写成 `思考: <detail>`，工具调用写成命令本身
 * （非 exec 为 `<name>: <detail>`，超过 200 字符会截断加 `…`）。这些信息已经由
 * reasoning / custom_tool_call 记录承载，解析时不能再变出一条过程文本——否则
 * Watch → Codex → Watch 每次往返都会多出两倍的中间说明。
 */
function isGeneratedCommentaryMirror(turn: UnifiedTurn, text: string): boolean {
  const event = turn.events?.at(-1);
  if (!event) return false;
  if (event.kind === 'thinking') return text.trim() === `思考: ${(event.detail ?? event.summary).trim()}`;
  if (event.kind !== 'tool_call') return false;
  const detail = event.detail ?? event.summary;
  const shown = event.name === 'exec' ? detail : `${event.name ?? 'tool'}: ${detail}`;
  const clipped = clipCodePointsToWidth(shown, 200);
  return text.trim() === clipped.trim();
}

/** 回读 `function_call` / `custom_tool_call` 的入参；写后校验的期望也走这里。 */
export function parseToolInput(raw: unknown): unknown {
  if (raw && typeof raw === 'object') return unwrapLegacyWrappedInput(raw as Record<string, unknown>);
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object')
        return unwrapLegacyWrappedInput(parsed as Record<string, unknown>);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 兼容历史损坏数据：{input:"{\"file_path\":...}"} → 解出内层对象 */
function unwrapLegacyWrappedInput(obj: Record<string, unknown>): unknown {
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== 'input' || typeof obj.input !== 'string') return obj;
  try {
    const inner: unknown = JSON.parse(obj.input);
    if (inner && typeof inner === 'object') return inner;
  } catch {
    return obj;
  }
  return obj;
}

function reasoningPlaintext(p: Record<string, unknown>): string | null {
  const texts: string[] = [];
  for (const entries of [p.summary, p.content]) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      const text = typeof item === 'string' ? item : asJsonObject(item)?.text;
      if (typeof text === 'string' && text.trim()) texts.push(text);
    }
  }
  if (texts.length) return texts.join('\n');
  if (typeof p.encrypted_content === 'string' && p.encrypted_content) return ENCRYPTED_THINKING;
  return null;
}

/**
 * 旧版 `event_msg.user_message` 的附件字段（官方 `UserMessageEvent`）：
 * `images` / `image_details` / `file_ids` / `image_order` / `local_images` / `audio` /
 * `audio_references` / `audio_order` / `local_audio`。
 *
 * 只读取**能落到统一时间线**的那部分：`images` / `audio` 的 data URI 与 http(s) 链接。
 * `local_images` / `local_audio` 是 Codex 本机路径，`file_ids` 是不透明引用，三者都读不到
 * 原始数据——写占位进正文，不能讲成「附件已带过来」。**解析器不打开这些路径**。
 */
function legacyUserMedia(
  p: Record<string, unknown>,
  timestamp: string,
): { placeholders: string[]; events: ProcessEvent[] } {
  const placeholders: string[] = [];
  const events: ProcessEvent[] = [];
  const collect = (value: unknown, media: 'image' | 'audio'): void => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (typeof entry !== 'string' || !entry) continue;
      const field = media === 'image' ? 'image_url' : 'audio_url';
      const ref = codexMediaRefFromContentItem({ type: media === 'image' ? 'input_image' : 'input_audio', [field]: entry }, media);
      if (!ref) continue;
      const attachment = codexMediaAttachment(ref, media);
      // 两份列表互斥：带 attachment 的媒体只进 events（正文占位由事件 summary 提供），
      // 否则同一占位在空正文拼接时会出现两次（legacy 回退路径实测重复）。
      if (attachment) {
        const placeholder = codexMediaPlaceholder(ref, media);
        events.push({ kind: 'text', summary: placeholder, detail: placeholder, timestamp, provider: 'codex', attachment });
      } else {
        placeholders.push(codexMediaPlaceholder(ref, media));
      }
    }
  };
  collect(p.images, 'image');
  collect(p.audio, 'audio');
  const ids = Array.isArray(p.file_ids) ? p.file_ids.filter((x): x is string => typeof x === 'string').length : 0;
  if (ids > 0) placeholders.push(`[${ids} 个图片 file_id 引用：原始数据不在 rollout 里]`);
  const localImages = Array.isArray(p.local_images) ? p.local_images.length : 0;
  if (localImages > 0) placeholders.push(`[${localImages} 张本地图片：记录里只有本机路径，Watch 不读取这些文件]`);
  const localAudio = Array.isArray(p.local_audio) ? p.local_audio.length : 0;
  if (localAudio > 0) placeholders.push(`[${localAudio} 个本地音频：记录里只有本机路径，Watch 不读取这些文件]`);
  return { placeholders, events };
}

/**
 * `response_item.message.content` 的逐块解析（对齐官方 `ContentItem`：
 * `input_text` / `input_image` / `input_audio` / `output_text`，外加历史记录里的 `refusal`）。
 *
 * 以前这里是 `flattenCodexContent()`：只取每项的 `text`，其余静默丢。后果不止少一段文字——
 * 纯图片用户轮整轮消失，下一条助手回复被 `ensureAssistant()` 并进上一轮并覆盖正文，
 * 「针对图片的回答」于是错配到更早的提问上，且三处防护（round-trip / diffTurns / 展示）
 * 都只看解析结果，看不出来。
 *
 * 口径与 claude / pi 的附件处理一致：
 * - 可携带的图片（data URI 或 http(s)）产出一条带 `attachment` 的 text 事件；**占位不并进
 *   `turn.text`**，否则写回 `input_image` 后反解会多出一份占位（与 claude build 的注释同因）。
 * - 只有 `turn.text` 为空时才用占位兜底（`placeholders`），保证轮次边界不塌、目标侧不会收到空文本块。
 * - 读不到原图的三档（`file_id` 引用 / 音频 / 未知块）如实写进正文：文档会被复制走，
 *   standard 档位也不展开事件，只写事件等于没写。
 */
type CodexContentParse = {
  /** 文本块原文（未经 wrapper / 内部上下文过滤） */
  text: string;
  /** 附件占位（正文为空时用作兜底）与带 attachment 的事件 */
  placeholders: string[];
  events: ProcessEvent[];
};

function parseCodexContent(content: unknown, timestamp: string): CodexContentParse {
  if (typeof content === 'string') return { text: content, placeholders: [], events: [] };
  if (!Array.isArray(content)) return { text: '', placeholders: [], events: [] };
  const texts: string[] = [];
  const placeholders: string[] = [];
  const events: ProcessEvent[] = [];
  const unknown = new Map<string, number>();
  const addUnknown = (type: unknown): void => {
    const key = typeof type === 'string' && type ? type : '（空类型）';
    unknown.set(key, (unknown.get(key) ?? 0) + 1);
  };
  for (const item of content) {
    if (typeof item === 'string') {
      texts.push(item);
      continue;
    }
    const b = asJsonObject(item);
    if (!b) {
      addUnknown('（非对象内容块）');
      continue;
    }
    if (b.type === 'input_text' || b.type === 'output_text') {
      if (typeof b.text === 'string' && b.text !== '') texts.push(b.text);
      continue;
    }
    if (b.type === 'input_image' || b.type === 'input_audio') {
      const media = b.type === 'input_image' ? 'image' : 'audio';
      const ref = codexMediaRefFromContentItem(b, media)!;
      if (ref.kind === 'unreadable') {
        // 读不到原图 / 原音频（file_id 或不认识的链接）：没有可挂的 attachment，
        // 只能把事实写进正文——写成事件会在 standard 档位里整条消失。
        texts.push(ref.placeholder);
        continue;
      }
      placeholders.push(codexMediaPlaceholder(ref, media));
      const attachment = codexMediaAttachment(ref, media);
      if (attachment) {
        const placeholder = codexMediaPlaceholder(ref, media);
        events.push({ kind: 'text', summary: placeholder, detail: placeholder, timestamp, provider: 'codex', attachment });
      }
      continue;
    }
    if (b.type === 'refusal') {
      // 拒绝回复是终态答复，不是「没有回复」：只当事件会让人误以为这一轮被中断，
      // 而 `unansweredUserTail()` 还会把会话讲成「用户问了没人答」。
      const refusal = typeof b.refusal === 'string' ? b.refusal.trim() : '';
      texts.push(refusal ? `[Codex 拒绝了这次请求] ${refusal}` : '[Codex 拒绝了这次请求（未记录原因）]');
      continue;
    }
    if (b.type === 'encrypted_content') continue;
    // 历史记录里存在没有 type 的文本块（旧 flatten 的兼容面）；有 text 就照文本读。
    if (typeof b.text === 'string' && b.text !== '') {
      texts.push(b.text);
      continue;
    }
    addUnknown(b.type);
  }
  if (unknown.size > 0) {
    const total = [...unknown.values()].reduce((a, b) => a + b, 0);
    const counts = formatUnknownTypeCounts(unknown);
    texts.push(
      `[Codex 记录里有 ${total} 个未识别的消息块（${counts}），Watch 暂不解析：这部分原始内容没有并入交接，需要时请在原生 Codex 里查看]`,
    );
  }
  return {
    text: texts.filter((t) => t.trim() !== '').join('\n\n'),
    placeholders,
    events,
  };
}

/** 用户消息正文为空时的兜底：先给附件占位，再给「记录里只剩包裹」的说明。 */
function emptyUserTurnText(fallback: string): string {
  return fallback || CODEX_EMPTY_USER_TEXT;
}

/** Codex 把 AGENTS.md、环境上下文等内部信息包装成 user 消息，不属于对话（对齐 is_internal_codex_context）。
 *  写出侧的 round-trip 期望共用这一判定，两边分叉会让合法的内部上下文轮被自己的校验拒掉。 */
export function isInternalCodexContext(text: string): boolean {
  const trimmed = text.trim();
  const firstLine = (trimmed.split('\n')[0] ?? '').trim().replace(/^#+/, '').trim();
  return (
    (firstLine.startsWith('AGENTS.md instructions') && trimmed.includes('<INSTRUCTIONS>')) ||
    (firstLine === '<environment_context>' && trimmed.includes('</environment_context>')) ||
    (firstLine === '<recommended_plugins>' && trimmed.includes('</recommended_plugins>')) ||
    (firstLine === '<user_instructions>' && trimmed.includes('</user_instructions>'))
  );
}

/** 带附件的用户消息把真实请求包在 `## My request for Codex:` 之后（对齐官方 `extract_prompt_request_with_offset`）。
 *  写出侧的 round-trip 期望共用这一投影。 */
export function stripCodexRequestWrapper(text: string): string {
  const MARKER = '## My request for Codex:';
  // 官方用 `rsplit_once`：取**最后**一个 marker，marker 之前是注入的上下文。旧实现取第一个，
  // 于是用户正文里本身出现这句（引用对话、贴日志）时会被当成 marker，前半段全部丢失。
  const idx = text.lastIndexOf(MARKER);
  if (idx === -1) return text;
  return text
    .slice(idx + MARKER.length)
    .split('\n')
    .filter((line) => {
      const t = line.trimStart();
      return !t.startsWith('<image') && !t.startsWith('</image');
    })
    .join('\n')
    .trim();
}


/**
 * `parse()` 返回 0 轮时，判断这份 rollout 有没有「曾经发生过对话」的反证。
 *
 * 合法空会话（`watch new codex`）只有 `session_meta`，不带压缩记录；`compacted` 的语义是
 * 上下文压缩后写入的历史摘要，只可能出现在已有对话之后。真实 rollout 还可能被重建成
 * 只剩 `session_meta + compacted`，这时 parse 返回 0 轮正是压缩前原文已不在的证据——
 * 若被 `watch usage` 记成「合法空会话」，用户会以为这条会话从没聊过。
 *
 * 只认两类高置信度痕迹：顶层 `compacted` 与 response_item 的
 * `compaction` / `context_compaction`。扫描的是与 parse 相同的分片链（祖先按
 * `history_base` 前缀截断，链尾整份读取）——压缩痕迹可能只留在祖先的前缀里。
 * `session_meta + turn_context / token_count` 可能只是一次启动或中断，证据不足，
 * 返回 null。摘要正文与 replacement_history 一律不复制。
 */
export async function codexZeroTurnProblem(ref: SessionRef): Promise<string | null> {
  const lineage = await resolveCodexLineage(ref.filePath);
  // 必须与 parse 读同一条分片链：压缩痕迹可能只留在祖先分片的前缀里，
  // 只看链尾会把「整段历史已被压缩掉」讲成「合法空会话」。
  const reader = new CodexLineageReader(lineage);
  let total = 0;
  let items = 0;
  let readable = 0;
  for await (const line of reader.lines()) {
    const r = parseJsonObject(line.trim());
    if (!r) continue;
    if (r.type === 'compacted') {
      total += 1;
      const message = asJsonObject(r.payload)?.message;
      if (typeof message === 'string' && message.trim()) readable += 1;
      continue;
    }
    if (r.type === 'response_item') {
      const p = asJsonObject(r.payload);
      // 与 processItem 的压缩分支同一集合：漏掉 compaction_summary 会让带压缩记录的
      // 日志在 parse（0 轮、压缩过）与零轮反证（合法空会话）之间得到相反结论。
      if (p && (p.type === 'compaction' || p.type === 'compaction_summary' || p.type === 'context_compaction')) items += 1;
    }
  }
  // history_mode 取值不认识、且没有解析出任何祖先时，文件其实整份读完：
  // 不能说「使用分片历史」「更早的分片无法并入」，那会把人引去查不存在的分片。
  const unknownModeOnly = reader.issues.length > 0 && lineage.segments.length === 1 &&
    reader.issues.every((issue) => issue.kind === 'unknown-mode');
  if (total === 0 && items === 0) {
    // 分片链读不完整时，0 轮不代表「合法空会话」：更早分片里的对话没有并入，
    // 甚至可能整条历史都在读不出来的祖先里。
    if (reader.issues.length > 0) {
      const first = reader.issues[0]!;
      if (unknownModeOnly) {
        return (
          `这份 Codex 日志的 history_mode 取值不是 Watch 认识的 legacy / paginated，又没有解析出任何对话轮次（${first.detail}）：` +
          `Watch 按单份文件读取，无法确认是否还有分片历史没有并入，不能当作合法空会话——需要在原生 Codex 里核对`
        );
      }
      return (
        `这份 Codex 日志使用分片（paginated）历史，但没有解析出任何对话轮次，且更早的分片无法完整并入` +
        `（${first.detail}）：不能当作合法空会话——` +
        `更早分片里的历史没有并入，需要时请在原生 Codex 里核对`
      );
    }
    return null;
  }
  const details: string[] = [];
  if (total > 0) details.push(`${total} 条顶层压缩记录${readable > 0 ? `（${readable} 条带可读摘要）` : ''}`);
  if (items > 0) details.push(`${items} 条压缩条目`);
  // 压缩痕迹已经足以否证「合法空会话」，但分片链自己的问题（缺失父分片、前缀被截断、
  // 读到一半失败）不能被它盖住：两条原因都决定用户下一步该查什么。
  const chainNote = reader.issues.length > 0
    ? unknownModeOnly
      ? `；另外 history_mode 取值不是 Watch 认识的 legacy / paginated（${reader.issues[0]!.detail}），无法确认是否还有分片历史没有并入`
      : `，且更早的分片无法完整并入（${reader.issues[0]!.detail}` +
        `${reader.issues.length > 1 ? `；另有 ${reader.issues.length - 1} 项` : ''}）`
    : '';
  return (
    `这条 Codex 会话里有 ${details.join('、')}，但没有解析出任何对话轮次：` +
    `不能当作合法空会话——压缩摘要与压缩前的历史都没有并入${chainNote}，` +
    `需要时请在原生 Codex 里核对`
  );
}
