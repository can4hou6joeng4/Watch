import {
  CLAUDE_COMPACT_SUMMARY_PREFIX,
  CLAUDE_THINKING_PREFIX,
  ENCRYPTED_THINKING,
  ensureAssistant,
  formatUnknownTypeCounts,
  preUserRecordsNote,
  pushEvent,
  stripEmptyEvents,
  summarize,
  unknownTypeLabel,
  unwrapMarkedToolInput,
  unwrapUserQuery,
  WATCH_CONTEXT_DISCLOSURE_PREFIX,
} from '../../core/rich.js';
import { iterateFileLines } from '../../core/read-text.js';
import type { ProcessEvent, SessionRef, TokenUsage, UnifiedTurn } from '../../core/types.js';
import { describeClaudeContinuation, probeClaudeContinuation, readContinuedInRecord, type ClaudeContinuationCounts } from './continuation.js';
import {
  claudeFailureDisclosure,
  createClaudeFailureCounts,
  readClaudeSystemRecord,
  recordClaudeSyntheticError,
  type ClaudeFailureCounts,
} from './failure.js';
import { describeQueuedImages, readQueuedUserPrompt } from './queued.js';

/**
 * Claude JSONL → 统一时间线（Rich）：
 * - 跳过 isMeta/isSidechain、坏行；未知顶层记录类型按 type 计数披露，不静默丢
 * - thinking / tool_use 挂到当前助手轮；tool_result 按调用 ID 回到对应助手轮，未配对结果保留并披露
 * - 工具结果里的图片 / 文件 / 未识别块留占位并计数披露，不复制 data / url，不产 attachment
 * - 仅含 tool_result 的 user 记录不当作用户消息
 * - 同一 user turn 内多条 assistant 合并：过程事件累积，文本留最后一条非空
 * - assistant 的 `[思考] …` 记录（build 的 thinking 降级形态）还原成 thinking 事件
 * - `isCompactSummary` 的 user 记录在正文前加来源前缀（它由 Claude Code 生成，不是用户原话）
 * - 未识别的 content block 不整块静默跳过：按类型计数写进正文，只含未知块的记录仍保留为一轮
 * - `continued-in`（会话被转入后台）按整份日志计数，续接文件存在性分档披露，不静默换 id
 * - 顶层 `attachment` 里的 `queued_command`（用户中途发来的消息）**当场**还原成用户轮：
 *   它没有对应的 user 记录，丢掉会让助手回复看起来在回答一个没人问过的问题；
 *   插在日志里的原位置才能让「助手续写」成为它的回复；工具结果另按调用 ID 配对
 * - 丢弃首条 user 之前的记录
 */

/**
 * Claude 会话 .jsonl 的顶层记录类型。`user` / `assistant` 是对话本体；`system` 由 failure.ts
 * 读取；`attachment` / `continued-in` 有各自的读取器；其余是会话状态、标题、检查点、请求遥测
 * 与任务记账——本机 964 个会话的只读采样（只统计类型名与字段名）里它们都不构成对话轮次，
 * Watch 有意不并入。表外类型由 parseClaudeSession() 计数后披露：Claude 新版本新增内容型
 * 顶层记录时，交接不能在没有提示的情况下丢掉。
 */
const KNOWN_TOP_LEVEL_TYPES = new Set([
  'user', 'assistant', 'system', 'attachment', 'continued-in',
  // 历史版本写的 resume 摘要，派生自对话、不是一轮发言（本机采样未出现，老会话可能还有）。
  'summary',
  // 会话状态 / 标题 / 队列与恢复指针。
  'queue-operation', 'last-prompt', 'ai-title', 'custom-title', 'agent-name', 'pr-link',
  'mode', 'permission-mode',
  // 代码模式开关：本机 2.1.325 / 2.1.332 / 2.1.333 都以 always 写入会话文件。
  // 已核对的字段是布尔 replMode、可选 cloudsOnly 与 typedEvents，不含对话正文。
  'repl-mode', 'atis-latch',
  // 文件检查点（Claude Code 自己的回退状态）。
  'file-history-snapshot', 'file-history-delta',
  // 请求回放记录不并入对话；不保证 params / message 与 user / assistant 记录逐项等价。
  // 已核对 2.1.332 / 2.1.333 的 api-request-resumed 只含请求引用 / 状态，恢复读取表标为 ignored；2.1.325 未检出。
  'api-request', 'api-request-blob', 'api-request-shape', 'api-request-resumed',
  // 子代理 / 远程任务记账：正文属于各自的会话或旁路记录，主时间线只读 conversation。
  'started', 'launched', 'result', 'tools-used', 'cost-state',
]);

/** 未知顶层类型的清单展示：有界、转义，防止记录里的类型名把控制字符带进终端。 */
function claudeTypeCounts(counts: Map<string, number>): string {
  const entries = [...counts];
  const shown = entries.slice(0, 8).map(([type, n]) => `${unknownTypeLabel(type, 60)}×${n}`);
  if (entries.length > 8) shown.push(`另有 ${entries.length - 8} 种`);
  return shown.join('、');
}

export async function parseClaudeSession(ref: SessionRef): Promise<UnifiedTurn[]> {
  const turns: UnifiedTurn[] = [];
  let sawUser = false;
  // 首条主线用户消息之前的助手记录 / 纯工具结果记录：只计数，循环结束后披露（第 252 轮）。
  const preUser = { assistant: 0, process: 0 };
  const lastTextEvents = new Map<UnifiedTurn, ProcessEvent>();
  // Claude Code 把一条助手回复按 content block 拆成多行，每行都带同一份完整 usage，
  // 信息层 `claudeSessionUsage()` 按 message.id 取最大一份。搬运层若不做同样的事，
  // 同一 message.id 的行被中途消息 / 其它记录拆到两个助手轮时，写进目标会话的用量会翻倍
  // （第 695 轮审计：来源信息层 {100,10}，转入后目标读回 {200,20}）。
  const usageByMessageId = new Map<string, { turn: UnifiedTurn; usage: TokenUsage }>();
  const continuation: ClaudeContinuationCounts = { count: 0, malformed: 0, sessionId: null };
  // 用户中途发来的消息（顶层 attachment / queued_command）：当场插成用户轮，之后到达的助手记录
  // 经 `ensureAssistant()` 另起一轮，就是这条插话的续写。推迟到循环结束后再插会排到续写**之后**
  // （错序），末轮还会变成没有回复的用户消息，`describeUnansweredTail()` 据此误报「没人答」。
  // 工具调用的归属独立于用户插话；null 表示未完成调用重复使用同一 ID，不能唯一配对。
  const pendingCalls = new Map<string, UnifiedTurn | null>();
  const unpaired: { event: ProcessEvent; reason: string }[] = [];
  const queued: { turn: UnifiedTurn; sourceUuid: string | null }[] = [];
  const userUuids = new Set<string>();
  // 失败记录（system/api_error 与 isApiErrorMessage）只计数，循环结束后合成一条披露：
  // 逐条挂事件会让一个 146 次错误的会话刷满同一句话。
  const failures: ClaudeFailureCounts = createClaudeFailureCounts();
  const toolMedia: ClaudeToolMediaCounts = { images: 0, files: 0, unknown: new Map(), persisted: 0 };
  // 顶层记录类型：认识的有意不并入对话（状态 / 标题 / 检查点 / 请求遥测 / 任务记账），
  // 其余计数披露——Claude 新版本新增内容型顶层记录时不能静默丢掉（与 Codex / Grok / Kimi / Pi 同口径）。
  const unknownTopLevel = new Map<string, number>();
  let lastFailureTimestamp = '';
  // 失败之后是否再没有产生轮次的记录。只有这种**尾部**失败才补空正文助手轮：
  // 中途失败当场造轮时，写入侧会跳过「无正文且无事件」的轮次，目标永远比来源少一轮，
  // 之后每次交接都重复报同一份增量（2026-11-13 合成复现）。
  let tailFailure = false;

  // 逐行流式读取：真实会话可能超过 V8 的字符串上限（本机实测 695 MB），整份 readFile 会抛
  // `Invalid string length`，一条完好的会话因此完全读不了。逐行读没有这个天花板。
  for await (const line of iterateFileLines(ref.filePath)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    // 转入后台记录顺手计数（`continued-in` 不在 user / assistant 分支里，以前被当未知类型丢掉）
    const continued = readContinuedInRecord(record);
    if (continued) {
      if (continued.sessionId) {
        continuation.count += 1;
        continuation.sessionId = continued.sessionId;
      } else {
        continuation.malformed += 1;
      }
      continue;
    }
    // 用户中途发来的消息：还原成用户轮，否则助手接下来那段回复在交接里没有提问对象
    const queuedPrompt = readQueuedUserPrompt(record);
    if (queuedPrompt) {
      if (!sawUser) continue;
      const withImages = queuedPrompt.imageCount > 0
        ? `${queuedPrompt.text}${queuedPrompt.text ? '\n\n' : ''}${describeQueuedImages(queuedPrompt.imageCount)}`
        : queuedPrompt.text;
      const queuedTurn: UnifiedTurn = { role: 'user', text: withImages, timestamp: queuedPrompt.timestamp };
      turns.push(queuedTurn);
      queued.push({ turn: queuedTurn, sourceUuid: queuedPrompt.sourceUuid });
      tailFailure = false;
      continue;
    }
    if (typeof record !== 'object' || record === null) continue;
    const r = record as Record<string, unknown>;
    const type = r.type;
    const timestamp = typeof r.timestamp === 'string' ? r.timestamp : '';
    // 元记录与侧链记录不属于主线对话：失败 / 中止记录同样要在这里挡掉，
    // 否则侧链的一次 API 失败会被算进本会话的失败披露、甚至补出一个空助手轮（第 695 轮审计）。
    if (r.isMeta === true || r.isSidechain === true) continue;
    // Claude Code 的失败记录有两族，都不能静默：
    // ① 顶层 `system` + `subtype: "api_error"`：请求失败（429 / 503 等）与重试耗尽时写入，
    //    本机 59 条里 49 条是 503 十次重试耗尽，44 条会话以「用户轮 + 尾部 api_error」收尾；
    // ② `type: "assistant"` + `isApiErrorMessage: true`：`model: "<synthetic>"`、正文是
    //    `API Error: …` 的机器错误行（本机 269 条，259 条后接下一轮提问、10 条在会话末尾）。
    //    以前它被当作真实助手回复：236 轮里错误语句成了「最终答复」，29 轮还覆盖了真正的回复。
    if (type === 'system') {
      if (sawUser && readClaudeSystemRecord(r, failures)) {
        // 只记事实，循环结束后统一合成一条披露：逐条挂事件会让一个 146 次错误的会话刷满同一句话。
        lastFailureTimestamp = timestamp;
        // 纯 `system/api_error` 收尾时日志里没有助手记录，轮次会停在用户轮上，
        // `unansweredUserTail()` 就会把「上游失败」讲成「可能被中断或还在生成」。
        // 与 OpenCode 失败轮同口径：造一个空正文助手轮承载失败事实，不伪造正文。
        // 是否真的落在尾部要等循环结束才确定（后面可能还有别的助手记录），见 tailFailure。
        tailFailure = true;
      }
      continue;
    }
    if (type === 'assistant' && r.isApiErrorMessage === true) {
      if (!sawUser) continue;
      // 失败轮只保留事实，**不写 turn.text**：正文那句 `API Error: …` 是机器生成的错误行，
      // 写进目标会被接手的一侧当成助手的最终答复。
      // **不在这里补轮**：中断前的真实回复已经建出助手轮时 `ensureAssistant` 复用它，
      // 中途失败（后面还有真实回复）也不该留下一个空轮——写入侧不认全空轮，
      // 目标会永远比来源少一轮，之后每次交接都重复报同一份增量（2026-11-13 合成复现）。
      // 尾部失败由循环结束后的补轮处理。
      recordClaudeSyntheticError(r, failures);
      lastFailureTimestamp = timestamp || lastFailureTimestamp;
      tailFailure = true;
      continue;
    }
    if (type !== 'user' && type !== 'assistant') {
      // 表外类型按 type 计数，循环结束后合成一条披露；不认识的记录不能静默跳过。
      if (typeof type === 'string' && type !== '' && !KNOWN_TOP_LEVEL_TYPES.has(type)) {
        unknownTopLevel.set(type, (unknownTopLevel.get(type) ?? 0) + 1);
      }
      continue;
    }
    if (r.isMeta === true || r.isSidechain === true) continue;

    const content = (r.message as Record<string, unknown> | undefined)?.content;
    const extracted = extractRich(content, timestamp, type, r.watchGeneratedThinking === true, r.watchWrappedToolInput === true, toolMedia);
    if (!extracted) continue;
    const { text, onlyToolResult, events } = extracted;

    if (type === 'user') {
      if (onlyToolResult) {
        if (!sawUser) { preUser.process += 1; continue; } // 首条主线用户消息之前的记录仍跳过，只计数。
        for (const event of events) mountToolResult(event, pendingCalls, unpaired);
        continue;
      }
      sawUser = true;
      // 只有实际保留为主线用户轮的记录才能替代排队消息；被过滤的记录不能让用户发言消失。
      if (typeof r.uuid === 'string') userUuids.add(r.uuid);
      // 压缩摘要不是用户说的话，但它在记录里就是一条 role=user 的行。前缀必须跟着文本走：
      // prompt 文档会被复制走、转入目标会话的也是这段文本，元信息到不了读者那里。
      const userText = unwrapUserQuery(text);
      const userTurn: UnifiedTurn = {
        role: 'user',
        text: r.isCompactSummary === true ? `${CLAUDE_COMPACT_SUMMARY_PREFIX}\n${userText}` : userText,
        timestamp,
      };
      const userEvents = events.filter((event) => event.kind !== 'tool_result');
      if (userEvents.length) userTurn.events = userEvents;
      turns.push(userTurn);
      // 新的提问把「尾部失败」推到中段：这一问之后的失败才会有新的记录，
      // 没有记录时「可能被中断」才是正确说法。
      tailFailure = false;
      // 混有用户正文的记录也逐项配对工具结果，不能留在用户轮后被目标写入器忽略。
      for (const event of events) {
        if (event.kind === 'tool_result') mountToolResult(event, pendingCalls, unpaired);
      }
    } else {
      if (!sawUser) { preUser.assistant += 1; continue; }
      // 真实助手记录到了：此前的失败已经被后续重试接上，「尾部失败」不再成立。
      tailFailure = false;
      const last = ensureAssistant(turns, timestamp, 'claude');
      for (const event of events) {
        pushEvent(last, event);
        if (event.kind === 'tool_call' && event.callId) {
          pendingCalls.set(event.callId, pendingCalls.has(event.callId) ? null : last);
        }
      }
      if (text.trim()) {
        const event: ProcessEvent = {
          kind: 'text',
          summary: text.startsWith(WATCH_CONTEXT_DISCLOSURE_PREFIX) ? text : summarize(text, '过程'),
          detail: text,
          timestamp,
          provider: 'claude',
        };
        pushEvent(last, event);
        // Watch 披露只作上下文事件：空正文失败轮写回后不能变成助手答复，
        // 也不能覆盖前面已有的正文，否则增量对齐会反复追加同一轮。
        if (!text.startsWith(WATCH_CONTEXT_DISCLOSURE_PREFIX)) {
          lastTextEvents.set(last, event);
          last.text = text;
        }
      }
      if (timestamp) last.timestamp = timestamp;
      const usage = readUsage(r.message);
      if (usage) {
        // 与信息层同一口径：同一 message.id 只留合计最大的一份（多行是同一份 usage 的重复）。
        // 没有 id 的记录（顶层 result.usage 之类）仍各自累加。
        const message = r.message as Record<string, unknown> | undefined;
        const messageId = typeof message?.id === 'string' ? message.id : '';
        if (!messageId) {
          last.usage = usage;
        } else {
          const prev = usageByMessageId.get(messageId);
          const total = usage.inputTokens + usage.outputTokens;
          if (!prev) {
            last.usage = usage;
            usageByMessageId.set(messageId, { turn: last, usage });
          } else if (total > prev.usage.inputTokens + prev.usage.outputTokens) {
            // 只清掉这份 id 自己写下的旧值，不碰同一轮上别的来源
            if (prev.turn.usage === prev.usage) prev.turn.usage = undefined;
            last.usage = usage;
            usageByMessageId.set(messageId, { turn: last, usage });
          }
        }
      }
    }
  }
  // 先去重并合并助手轮，再只移除合并后的最终正文事件；此前各段正文仍需保留为过程文本。
  dropDuplicatedQueuedTurns(turns, queued, userUuids, lastTextEvents);
  for (const [turn, finalEvent] of lastTextEvents) {
    if (!finalEvent.summary.startsWith(WATCH_CONTEXT_DISCLOSURE_PREFIX)) {
      turn.events = turn.events?.filter((event) => event !== finalEvent);
    }
  }
  const stripped = stripEmptyEvents(turns);
  // 失败记录挂在**最后一条轮次**上，而不是选一个「安全载体」：改写尾部用户轮的正文会让
  // 下一次交接对不上（r79 的教训），但挂事件是安全的——目标写入后回读仍只保留为事件。
  // 会话末尾没有轮次（首条用户消息之前）时无处可挂，交给零轮拒绝路径。
  //
  // **只在尾部补一个空正文助手轮**（2026-11-13）：这一轮落在尾部时，不补轮会让
  // `unansweredUserTail()` 把「上游失败」讲成「可能被中断或还在生成」；但中途失败当场造轮时，
  // 写入侧与 `assertRoundTrip` 都跳过「无正文且无事件」的轮次，目标永远比来源少一轮，
  // 之后每次交接都重复报同一份增量（合成复现：期望 3 实得 4）。
  if (tailFailure && stripped.at(-1)?.role === 'user') {
    ensureAssistant(stripped, lastFailureTimestamp || stripped.at(-1)!.timestamp, 'claude');
  }
  const failureTail = stripped.at(-1);
  const failureEvent = failureTail ? claudeFailureDisclosure(failures, lastFailureTimestamp || failureTail.timestamp) : null;
  if (failureEvent && failureTail) pushEvent(failureTail, failureEvent);
  const disclosureContext = [...stripped].reverse().find((turn) => turn.role === 'user' || turn.text.trim());
  if (unpaired.length > 0 && disclosureContext) {
    // 空正文助手轮写出 text 事件后，回读会把事件当正文；只挂到真实用户轮或非空助手轮。
    for (const { event, reason } of unpaired) {
      const summary = `[Claude 未配对工具结果：${reason}]`;
      const id = event.callId ? `\n调用 ID：${JSON.stringify(event.callId)}` : '';
      pushEvent(disclosureContext, {
        kind: 'text', summary, detail: `${summary}${id}\n${event.detail ?? event.summary}`,
        timestamp: event.timestamp, provider: event.provider,
      });
    }
    const reasons = [
      `缺少调用 ID ${unpaired.filter((item) => !item.event.callId).length} 条`,
      `未找到未完成调用 ${unpaired.filter((item) => item.reason === '未找到对应的未完成调用').length} 条`,
      `调用 ID 重复 ${unpaired.filter((item) => item.reason === '调用 ID 对应多个未完成调用').length} 条`,
    ]
      .filter((item) => !item.endsWith(' 0 条'))
      .join('、');
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Claude 日志中有 ${unpaired.length} 条工具结果无法确认调用归属（${reasons}），已作为带标记的过程文本保留，不计作已配对结果；可用 watch prompt <来源会话 id> --profile full 查看记录，完整原文请在来源文件或原生 Claude Code 中核对。]`;
    pushEvent(disclosureContext, { kind: 'text', summary: text, detail: text, timestamp: disclosureContext.timestamp, provider: 'claude' });
  }
  const toolMediaTotal = toolMedia.images + toolMedia.files
    + [...toolMedia.unknown.values()].reduce((sum, n) => sum + n, 0);
  if (toolMediaTotal > 0 && disclosureContext) {
    const kinds = [
      toolMedia.images ? `图片 ${toolMedia.images} 个` : '',
      toolMedia.files ? `文件 ${toolMedia.files} 个` : '',
      toolMedia.unknown.size
        ? `未识别块 ${[...toolMedia.unknown.values()].reduce((sum, n) => sum + n, 0)} 个（${[...toolMedia.unknown].slice(0, 3).map(([type, n]) => `${unknownTypeLabel(type, 60)}×${n}`).join('、')}）`
        : '',
    ].filter(Boolean).join('、');
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Claude 的工具结果里有 ${toolMediaTotal} 个媒体或未识别内容块（${kinds}）；Watch 只保留占位文本，不复制原始数据，目标会话里无法还原这些载荷，需要时请在来源文件或原生 Claude Code 中核对。]`;
    pushEvent(disclosureContext, { kind: 'text', summary: text, detail: text, timestamp: disclosureContext.timestamp, provider: 'claude' });
  }
  // Claude Code 的大工具结果被写进 `tool-results/` 旁路文件，记录里只剩预览与路径（约 50K 字符阈值）。
  // Watch 不读旁路文件、也不把它内联进目标会话：那条路径是来源会话目录的私有存储，会被清理，
  // 复制到别的机器后不存在。只带走预览这件事必须披露，否则读者会以为工具输出是完整的。
  if (toolMedia.persisted > 0 && disclosureContext) {
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Claude 有 ${toolMedia.persisted} 条工具结果被 Claude Code 持久化到会话目录的 tool-results/ 旁路文件，记录里只剩预览与旁路文件路径；交接只带走这段预览，完整输出没有并入。旁路文件随来源会话目录保留或清理，换机器后该路径不可用——需要完整内容时请在来源文件或原生 Claude Code 中核对。]`;
    pushEvent(disclosureContext, { kind: 'text', summary: text, detail: text, timestamp: disclosureContext.timestamp, provider: 'claude' });
  }
  const preUserNote = preUserRecordsNote('Claude', preUser.assistant, preUser.process);
  if (preUserNote && disclosureContext) {
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}${preUserNote}]`;
    pushEvent(disclosureContext, { kind: 'text', summary: text, detail: text, timestamp: disclosureContext.timestamp, provider: 'claude' });
  }
  // 未识别的顶层记录类型只计数、不猜测语义：无法确认其中是否包含对话内容，也不能把它们的
  // 字段当正文并入。披露是提示而不是解析支持——读者需要时回来源核对。
  if (unknownTopLevel.size > 0 && disclosureContext) {
    const total = [...unknownTopLevel.values()].reduce((sum, n) => sum + n, 0);
    const text = `${WATCH_CONTEXT_DISCLOSURE_PREFIX}Claude 有 ${total} 条未识别的顶层记录（${claudeTypeCounts(unknownTopLevel)}），Watch 暂不解析：无法确认其中是否包含对话内容，这些记录没有并入交接，请在来源核对。]`;
    pushEvent(disclosureContext, { kind: 'text', summary: text, detail: text, timestamp: disclosureContext.timestamp, provider: 'claude' });
  }
  const detected = await probeClaudeContinuation(continuation, ref.filePath);
  if (detected && disclosureContext) {
    const text = describeClaudeContinuation(detected);
    pushEvent(disclosureContext, { kind: 'text', summary: text, detail: text, timestamp: disclosureContext.timestamp, provider: 'claude' });
  }
  return stripped;
}

/**
 * 零增量整份重写前的只读探测（适配器的 `nativeRecordsOutsideView`）：数出**不进入 parse
 * 轮次视图**的顶层记录。零增量重写会用视图内的轮次整份替换文件，这些记录（子代理对话、
 * 元数据、会话状态、坏行）只剩单代 `.bak`。
 *
 * 判定必须与上面的主循环同口径，否则会两头出错：
 * - 计多了（假披露）：`queued_command` 在首条用户消息之后会被还原成用户轮；
 *   普通 user / assistant 记录只要 `extractRich` 有可见内容就进了视图。
 * - 计少了（漏披露）：坏行、非对象行、首条用户消息之前的助手 / 纯工具结果记录、
 *   `isApiErrorMessage` 失败记录、`system` 记录、表外顶层类型，主循环都会丢掉。
 *
 * 因此这里复用主循环的 helper（`readContinuedInRecord` / `readQueuedUserPrompt` /
 * `extractRich`），而不是另写一套「看起来像不像对话」的猜测。
 */
export async function claudeRecordsOutsideView(
  ref: SessionRef,
): Promise<{ count: number; summary: string } | null> {
  let count = 0;
  let sawUser = false;
  // extractRich 的媒体计数只是它内部记账：探测不披露、不复制载荷，给一份丢弃用的。
  const scratchMedia: ClaudeToolMediaCounts = { images: 0, files: 0, unknown: new Map(), persisted: 0 };
  for await (const line of iterateFileLines(ref.filePath)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      count += 1;
      continue;
    }
    if (readContinuedInRecord(record)) {
      count += 1;
      continue;
    }
    const queuedPrompt = readQueuedUserPrompt(record);
    if (queuedPrompt) {
      // 与主循环一致：首条用户消息之前的插话被跳过；之后的会变成用户轮，属于视图内。
      if (!sawUser) count += 1;
      continue;
    }
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      count += 1;
      continue;
    }
    const r = record as Record<string, unknown>;
    const type = r.type;
    if (type === 'system') {
      count += 1;
      continue;
    }
    if (type === 'assistant' && r.isApiErrorMessage === true) {
      count += 1;
      continue;
    }
    if (type !== 'user' && type !== 'assistant') {
      count += 1;
      continue;
    }
    if (r.isMeta === true || r.isSidechain === true) {
      count += 1;
      continue;
    }
    const content = (r.message as Record<string, unknown> | undefined)?.content;
    const extracted = extractRich(
      content,
      '',
      type,
      r.watchGeneratedThinking === true,
      r.watchWrappedToolInput === true,
      scratchMedia,
    );
    if (!extracted) {
      count += 1;
      continue;
    }
    if (type === 'user') {
      if (!extracted.onlyToolResult) sawUser = true;
      // 首条用户消息之前的纯工具结果记录只计数、不进视图
      else if (!sawUser) count += 1;
    } else if (!sawUser) {
      count += 1;
    }
  }
  if (count === 0) return null;
  return {
    count,
    summary: `文件里有 ${count} 条记录不在解析视图里（子代理对话、元数据、会话状态或无法解析的行），整份重写会把它们删掉`,
  };
}

/** 只按唯一的未完成调用配对；无法确认归属时暂存原文，结束后挂到可安全写回的轮次。 */
function mountToolResult(
  event: ProcessEvent,
  pendingCalls: Map<string, UnifiedTurn | null>,
  unpaired: { event: ProcessEvent; reason: string }[],
): void {
  let reason: string;
  if (event.callId) {
    const target = pendingCalls.get(event.callId);
    pendingCalls.delete(event.callId);
    if (target) {
      pushEvent(target, event);
      return;
    }
    reason = target === null ? '调用 ID 对应多个未完成调用' : '未找到对应的未完成调用';
  } else {
    reason = '缺少调用 ID';
  }
  unpaired.push({ event, reason });
}

/**
 * 中途消息的去重：只有日志中实际形成主线用户轮的 `uuid == source_uuid` 记录才能替代附件。
 * 分支、meta、无法解析或纯工具结果的 user 记录没有保留用户发言，不能据此移除插话。
 *
 * 插入是在日志原位当场做的，去重时移除冗余用户轮，再按主循环语义合并相邻助手轮。
 * 合并前不得移除各段的最终文本事件；更新最终正文的事件引用后，统一清理，才能保留中间说明。
 */
function dropDuplicatedQueuedTurns(
  turns: UnifiedTurn[],
  queued: { turn: UnifiedTurn; sourceUuid: string | null }[],
  userUuids: Set<string>,
  lastTextEvents: Map<UnifiedTurn, ProcessEvent>,
): void {
  for (const item of queued) {
    if (!item.sourceUuid || !userUuids.has(item.sourceUuid)) continue;
    const index = turns.indexOf(item.turn);
    if (index < 0) continue;
    turns.splice(index, 1);
    const prev = turns[index - 1];
    const next = turns[index];
    if (prev?.role === 'assistant' && next?.role === 'assistant') {
      for (const ev of next.events ?? []) pushEvent(prev, ev);
      if (next.text.trim()) prev.text = next.text;
      const finalEvent = lastTextEvents.get(next);
      if (finalEvent) lastTextEvents.set(prev, finalEvent);
      lastTextEvents.delete(next);
      if (next.timestamp) prev.timestamp = next.timestamp;
      if (next.usage) prev.usage = next.usage;
      if (next.incomplete) prev.incomplete = true;
      turns.splice(index, 1);
    }
  }
}

/**
 * 从 claude message 读真实 usage；缺字段或全 0 返回 undefined（避免把 0 占位当真实值）。
 *
 * 输入量口径必须与 `claudeSessionUsage()`（`usage.ts` 的 `pick()`）一致：`input_tokens` 只是
 * **未命中缓存**的增量，真实输入是「未命中 + 写入缓存 + 命中缓存」三块之和（ccusage 口径）。
 * 两边各算一套时，`open --to <provider>` 的 note 会写「来源 Claude Code 用量 in=370 out=30
 * （已在对账中携带）」，而写进目标会话的是 300/30——**搬运层丢掉了缓存那两块**，note 却让人
 * 以为带过去了。纯缓存命中的会话（明文两块都是 0、`cache_read` 非零）更是被 0/0 判据直接丢掉，
 * 转入别家后变成「这条会话没有用量」。与 codex 侧同源：信息层与搬运层读的不是同一份口径。
 */
function readUsage(message: unknown): TokenUsage | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const usage = (message as Record<string, unknown>).usage;
  if (typeof usage !== 'object' || usage === null) return undefined;
  const u = usage as Record<string, unknown>;
  const cacheCreate = typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;
  const cacheRead = typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
  const hasBase = typeof u.input_tokens === 'number' || typeof u.output_tokens === 'number';
  if (!hasBase && cacheCreate === 0 && cacheRead === 0) return undefined;
  const inputTokens = (typeof u.input_tokens === 'number' ? u.input_tokens : 0) + cacheCreate + cacheRead;
  const outputTokens = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  // 按**合计**判 0：只有缓存命中的记录 input/output 都是 0，但缓存两块非零，不能被误丢。
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  return { inputTokens, outputTokens };
}

/** 工具结果里的非文本块：以前在 flattenToolOutput 里整块变空串，截图 / PDF / 未识别块静默消失。 */
interface ClaudeToolMediaCounts {
  images: number;
  files: number;
  unknown: Map<string, number>;
  /** 被 Claude Code 持久化到 `tool-results/` 旁路文件的工具结果条数（正文只剩预览 + 路径）。 */
  persisted: number;
}

/**
 * Claude Code 把超过约 50K 字符的工具结果写进会话目录的 `tool-results/` 旁路文件，
 * 记录里只剩 `<persisted-output>` 包装：大小、旁路文件绝对路径与 2KB 预览，且**没有闭合标签**。
 * 判定要求标记在开头（trim 后）且带 `Full output saved to:`——正文里引用这段文字的普通结果
 * （例如读一篇介绍这个机制的文档）不能被算成持久化。
 */
function isPersistedOutputText(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('<persisted-output>') && trimmed.includes('Full output saved to:');
}

/**
 * 块类型 / media_type 的展示名：与其它未知标签共用 `unknownTypeLabel()`——
 * 先按码点截断再转义。旧实现先 `escapeControlChars()` 再 `slice(0, 60)`：转义序列
 * `\u001B`（6 个字符）骑在边界上会被切成半截，`slice` 还会把 emoji 代理对切开。
 * 这两个值来自会话文件，会跟着正文占位进入 prompt 文档与目标会话（第 285 轮）。
 */
function claudeBlockLabel(value: string, limit = 60): string {
  return unknownTypeLabel(value, limit);
}

/** 只留占位与计数，不复制 base64 / url，不产 attachment（工具结果不是附件载体）。 */
function claudeToolMediaPlaceholder(kind: '图片' | '文件', block: Record<string, unknown>): string {
  const src = typeof block.source === 'object' && block.source !== null ? (block.source as Record<string, unknown>) : undefined;
  const media = typeof src?.media_type === 'string' && src.media_type ? claudeBlockLabel(src.media_type) : '';
  const name = media ? `${kind}：${media}` : kind;
  if (typeof src?.data === 'string') return `[${name}，${src.data.length}B]`;
  if (typeof src?.url === 'string') return `[${name}（外部链接）]`;
  return `[${name}]`;
}

/**
 * tool_result 的 content 投影：文本块保留、多个块按换行连接，图片 / 文档 / 未识别块写成占位并计数。
 * 与 Codex 的 `codexToolOutputText` 同一口径——这些载荷不进交接产物，但消失必须可披露。
 */
function claudeToolResultText(output: unknown, counts: ClaudeToolMediaCounts): string {
  const addUnknown = (type: string): void => {
    counts.unknown.set(type, (counts.unknown.get(type) ?? 0) + 1);
  };
  const project = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) {
      if (value && typeof value === 'object') return JSON.stringify(value);
      return '';
    }
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      if (typeof item !== 'object' || item === null) {
        addUnknown('（非对象内容块）');
        parts.push('[未识别内容块：（非对象内容块）]');
        continue;
      }
      const b = item as Record<string, unknown>;
      if (typeof b.text === 'string') {
        parts.push(b.text);
        continue;
      }
      if (b.type === 'image') {
        counts.images += 1;
        parts.push(claudeToolMediaPlaceholder('图片', b));
        continue;
      }
      if (b.type === 'document') {
        counts.files += 1;
        parts.push(claudeToolMediaPlaceholder('文件', b));
        continue;
      }
      if ('content' in b) {
        const nested = project(b.content);
        if (nested.trim()) parts.push(nested);
        continue;
      }
      // 计数键存原文，展示名只在两处渲染时各自截断 + 转义：旧实现把已经转义并截断过的
      // 标签同时存进计数表，披露原样拼回去时半截序列会跟着 warnings 走（第 285 轮）。
      const rawType = typeof b.type === 'string' && b.type ? b.type : '（空类型）';
      const type = claudeBlockLabel(rawType);
      addUnknown(rawType);
      parts.push(`[未识别内容块：${type}]`);
    }
    return parts.filter((part) => part.trim()).join('\n');
  };
  const text = project(output);
  // 计数只为披露：旁路文件不读、不复制、不猜路径是否还在（同 Codex compacted 的取舍）。
  if (isPersistedOutputText(text)) counts.persisted += 1;
  return text;
}

function extractRich(
  content: unknown,
  timestamp: string,
  role: 'user' | 'assistant',
  watchGeneratedThinking: boolean,
  watchWrappedToolInput: boolean,
  toolMedia: ClaudeToolMediaCounts,
): { text: string; onlyToolResult: boolean; events: ProcessEvent[] } | null {
  let blocks: unknown[];
  if (typeof content === 'string') {
    blocks = [{ type: 'text', text: content }];
  } else if (Array.isArray(content)) {
    blocks = content;
  } else if (content === undefined) {
    return null;
  } else {
    // content 既不是字符串也不是数组（对象 / 数字 / null）：同文件对数组内的坏块会计数披露，
    // 外层坏形状以前却整条记录静默消失。合成一个未识别块，让占位写进正文、记录仍成为一轮。
    blocks = [{ type: 'content 不是数组或字符串' }];
  }
  const parts: string[] = [];
  const events: ProcessEvent[] = [];
  // 未识别的 content block（`document` / `server_tool_use` / 新版本新增的类型）以前走 switch 的
  // 隐式 default，**整个块连同内容一起消失**：文档里少一段、转入目标会话时也少一段，而
  // `watch prompt` / `open` 看起来完全正常。OpenCode 2.x 早就按「计数 + 写进内容」处理同类情况，
  // 这里对齐。
  const unknown = new Map<string, number>();
  let sawVisible = false;
  let onlyToolResult = true;
  const base = { timestamp, provider: 'claude' as const };

  for (const block of blocks) {
    // 数组元素不是对象（null / 字符串 / 数字）以前直接 continue：连类型都没有，纯坏块
    // 的 user 记录整条消失，后续助手回复会被目标当成首轮。与未知 block 类型同档计数。
    if (typeof block !== 'object' || block === null) {
      unknown.set('（非对象内容块）', (unknown.get('（非对象内容块）') ?? 0) + 1);
      continue;
    }
    const b = block as Record<string, unknown>;
    switch (b.type) {
      case 'text':
        // text 不是字符串（损坏 / 半截记录）以前既不计数也不写占位：整条记录被当成空记录
        // 丢掉，只含坏块的 user 记录连轮次都不成，后续真实助手回复也跟着消失。与未知块
        // 同档计数，占位在循环末尾写进正文，记录仍成为一轮。
        if (typeof b.text !== 'string') {
          unknown.set('text（text 不是字符串）', (unknown.get('text（text 不是字符串）') ?? 0) + 1);
          break;
        }
        if (b.text !== '') {
          // build 把 thinking 写成 `[思考] <detail>` 文本（伪造 thinking 块缺 signature 会让
          // `claude --resume` 报错）。这里只还原 **带 `watchGeneratedThinking` 标记** 的记录，
          // 否则「Claude → 其他 Agent」会静默丢掉思考内容；**不能只凭前缀**：原生助手正文
          // 完全可能以 `[思考] ` 开头，那种回复会被误判成 thinking 事件、正文随之改变。
          // 旧版 Watch 写出的无标记记录按普通文本保留（内容不丢，只是不再还原成 thinking）。
          if (role === 'assistant' && watchGeneratedThinking && b.text.startsWith(CLAUDE_THINKING_PREFIX)) {
            const thinking = b.text.slice(CLAUDE_THINKING_PREFIX.length).trim();
            if (thinking) {
              sawVisible = true;
              onlyToolResult = false;
              events.push({ ...base, kind: 'thinking', summary: summarize(thinking, '思考'), detail: thinking });
              break;
            }
          }
          parts.push(b.text);
          sawVisible = true;
          onlyToolResult = false;
        }
        break;
      case 'thinking': {
        sawVisible = true;
        onlyToolResult = false;
        const thinking = typeof b.thinking === 'string' ? b.thinking : '';
        const detail = thinking.trim() ? thinking : ENCRYPTED_THINKING;
        events.push({
          ...base,
          kind: 'thinking',
          summary: thinking.trim() ? summarize(thinking, '思考') : ENCRYPTED_THINKING,
          detail,
        });
        break;
      }
      case 'redacted_thinking':
        sawVisible = true;
        onlyToolResult = false;
        events.push({ ...base, kind: 'thinking', summary: ENCRYPTED_THINKING, detail: ENCRYPTED_THINKING });
        break;
      case 'tool_use': {
        sawVisible = true;
        onlyToolResult = false;
        const name = typeof b.name === 'string' ? b.name : 'tool';
        const callId = typeof b.id === 'string' ? b.id : undefined;
        // `tool_use.input` 必须是对象，写入侧把非对象入参包成 `{ input: 原值 }` 并在记录顶层写
        // `watchWrappedToolInput`。只还原带标记的 assistant 记录：同形的原生入参不靠形状猜。
        // 改键名或标记要 writer / parser 同改（`build.ts` 的 tool_call 分支）。
        const input = role === 'assistant' && watchWrappedToolInput ? unwrapMarkedToolInput(b.input, 'input') : b.input;
        const detail = typeof input === 'string' ? input : JSON.stringify(input ?? {});
        events.push({
          ...base,
          kind: 'tool_call',
          summary: summarize(detail, name),
          detail,
          name,
          callId,
          input,
        });
        break;
      }
      case 'tool_result': {
        sawVisible = true;
        const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined;
        const detail = claudeToolResultText(b.content, toolMedia);
        events.push({
          ...base,
          kind: 'tool_result',
          summary: '工具返回',
          detail,
          callId,
          // 原生 `is_error`：失败结果必须留住这个事实，否则失败的文件写入会被
          // 「改动概览」当成一次真实改动（本机 60 条会话里 255 条失败结果）。
          // 只在明确为 true 时标记；缺省（老记录 / 非 Claude 记录）保持 undefined。
          ...(b.is_error === true ? { failed: true } : {}),
        });
        break;
      }
      case 'image': {
        // 图像的「存在性占位文本」只进事件（summary/detail），不进 turn.text：
        // 否则写回还原 image block 后反解会生成两份占位（文本倍增，round-trip 对不上）。
        // attachment 携带原始数据，同侧 build 还原 image block；跨侧不支持时降级为仅事件摘要。
        sawVisible = true;
        onlyToolResult = false;
        const src =
          typeof b.source === 'object' && b.source !== null ? (b.source as Record<string, unknown>) : undefined;
        const media = typeof src?.media_type === 'string' && src.media_type ? src.media_type : 'image';
        const placeholder = (() => {
          if (typeof src?.data === 'string') return `[图片：${media}，${src.data.length}B]`;
          if (typeof src?.url === 'string') return `[图片：${media}（外部链接）]`;
          return `[图片：${media}]`;
        })();
        const attachment =
          typeof src?.data === 'string'
            ? { kind: 'image' as const, mediaType: media, data: src.data }
            : typeof src?.url === 'string'
              ? { kind: 'image' as const, mediaType: media, url: src.url }
              : undefined;
        if (attachment) {
          events.push({ ...base, kind: 'text', summary: placeholder, detail: placeholder, attachment });
        } else {
          // source 里既没有 data 也没有 url：还原不了原始图片，但占位必须留下——
          // 以前这里整块消失（sawVisible 已置真，连空记录都不会被别人发现）。
          events.push({ ...base, kind: 'text', summary: placeholder, detail: placeholder });
        }
        break;
      }
      default: {
        const unknownType = typeof b.type === 'string' && b.type ? b.type : '（空类型）';
        unknown.set(unknownType, (unknown.get(unknownType) ?? 0) + 1);
        break;
      }
    }
  }
  // 未识别块的占位写进正文而不是只进事件：正文会被 `watch prompt` 复制走、也会作为文本转入
  // 目标会话，只有跟着文本走才到得了读者眼前。写成占位也让它所在的 user / assistant 记录不被
  // 当成「空记录」丢掉（只含未知块的 user 消息正是最容易整条消失的一档）。
  if (unknown.size > 0) {
    const total = [...unknown.values()].reduce((a, b) => a + b, 0);
    const counts = formatUnknownTypeCounts(unknown);
    parts.push(
      `[Claude 记录里有 ${total} 个未识别的消息块（${counts}），Watch 暂不解析：这部分原始内容没有并入交接，需要时请在原生 Claude Code 里查看]`,
    );
    sawVisible = true;
    onlyToolResult = false;
  }
  const text = parts
    .filter((p) => p.trim() !== '')
    .join('\n\n');
  if (!sawVisible) return null;
  return { text, onlyToolResult, events };
}


