import { realpath, stat } from 'node:fs/promises';
import { resolve as pathResolve } from 'node:path';
import { describeWriteFailureReason, type FileDigest } from './core/atomic.js';
import { assertTargetUnchanged, describeVanishedTarget, blockedHint, describeSourceChangedDuringHandoff, diffTurns, HandoffBlockedError, probeNativeRecordsOutsideView, probeSharedContainerSession, probeZeroTurnProblem, snapshotSourceState, sourceChangeSince, sourceDriftFields, targetRecreatedField, type SourceChangeSince, type SourceDriftFields, type SourceStateSnapshot, type TargetRecreatedField } from './core/handoff.js';
import { contentLossField, contentLossOf, contextDisclosuresField, sourceContextDisclosuresOnly, type ContextDisclosures, type ContextDisclosuresField, emptySessionsField, sourceEmptySessionOnly, type EmptySessions, type EmptySessionsField, sourceUnfinishedField, type SourceUnfinished, type SourceUnfinishedField, targetUnfinishedField, type TargetUnfinished, type TargetUnfinishedField, countAttachmentLoss, countBashControlLoss, countTextEventLoss, countToolFailureLoss, type ContentLoss, type ContentLossField, describeAttachmentLoss, describeBashControlLoss, describeTextEventLoss, describeToolFailureLoss, describeDanglingToolCalls, describeUnansweredTail, describeResumeTargetUnfinished, dedupeCallEvents, findContextDisclosure, countPairedTurnsMissingEvents } from './core/rich.js';
import { Store, describeStoreErrorReason, describeStoreOpenFailure, peekIndexedSessionsUnderCwd, watchDbPath, type IndexedSessionRecord } from './core/store.js';
import { clipCodePoints } from './core/display.js';
import { IS_WIN, normalizePath, stripDevicePrefix } from './core/platform.js';
import { trimUserKey } from './core/cli-input.js';
import type { SessionRef, TokenUsage, UnifiedTurn } from './core/types.js';
import type { ProviderAdapter } from './providers/adapter.js';
import { cliDetectFailedBlock, cliMissingBlock, PreflightBlockedError, SessionLookupFailureError } from './providers/adapter.js';
import type { SessionLookupFailureKind } from './providers/adapter.js';
import { getAdapter, listAdapters, unknownProviderMessage } from './providers/registry.js';
import { describeBadLinesScanFailure, describeZeroTurnReason, scanUnparsableJsonLines, unparsableLinesField, zeroTurnResumeClaim, type BadLinesScan, type UnparsableLines, type UnparsableLinesField } from './core/jsonl.js';
import { describeInferredTimeWrite } from './core/time.js';
import { usageBadLinesReason, usageSidecarProblem } from './core/usage-integrity.js';
import { collectUnattributable, unattributablePickWarning } from './core/session-coverage.js';
import {
  compressedCopy,
  compressedRetryAdvice,
  describePathReadFailureReason,
  describeReadFailureOrSelf,
  describeSessionReadFailure,
  describeSessionReadFailureReason,
  expandedCompressedSibling,
  isArchivedSessionPath,
  isEmptySessionFileReason,
  isCompressedSessionPath,
  isFileSystemErrorCode,
  probeSessionReadable,
  sessionFilePresence,
} from './core/read-text.js';
import { sessionCwdInspection, type CwdInspection } from './core/cwd.js';
import { escapeControlChars } from './core/display.js';
import { commandControlWarnings } from './core/terminal-command.js';
import { psQuote, sessionIdCommandProblem, shellQuote } from './core/shell-quote.js';
export { psQuote, shellQuote };

/**
 * 按 id 反查不到会话时的「下一步」，所有按 id 反查的路径共用
 * （`open <id>` / `open --from` / `open <id> --to` / `adopt --session`）。
 *
 * 各写一句的结果是 `open <id> --to <provider>` 只剩一句「未找到会话: <id>」：用户既没有
 * 办法核对那串 id，也不知道这次到底有没有写入，而它偏偏是唯一会真往目标 provider 写内容的
 * 那条。同一句话写多遍也是本仓库反复修过的维护陷阱——改一处漏几处，下次还会再分叉。
 * `adopt --session` 是最晚归位的一处（它同样是写路径，会写 switch_events、动链尾）。
 */
export const LOOKUP_NEXT_STEP =
  '可用 watch sessions 或 watch recent 核对会话 id，若它在别的目录请用 watch recent --cwd <目录> 查看';

/** `watch open` 的返回协议：桌面 GUI 通过 CLI `--json` 消费 */
export type SessionSummary = {
  turnCount: number;
  userTurnCount: number;
  assistantTurnCount: number;
  firstUserPrompt?: string;
  lastUserPrompt?: string;
  lastAssistantReply?: string;
  hasThinking: boolean;
  hasTools: boolean;
  hasAttachments: boolean;
  /** 会话里出现过的工具名，最多 5 个（展示上限） */
  toolNames: string[];
  /** 去重后的工具总数；大于 toolNames.length 时说明列表被截断 */
  toolCount: number;
};

export type OpenSessionResult = {
  ok: boolean;
  error?: string;
  provider?: string;
  cwd?: string;
  sessionId?: string;
  filePath?: string;
  /**
   * `filePath` 指向 Codex 的 `.jsonl.zst` 压缩副本（按解压流只读解析）。
   * 结构化的存储形态：脚本不必靠后缀判断，也不会把副本大小 / mtime 当成展开后的会话。
   */
  compressed?: true;
  /**
   * `filePath` 指向 Codex 的归档 rollout（`<CODEX_HOME>/archived_sessions/`，第 669 轮）：
   * 归档会话原生默认不列、`codex resume` 也不恢复，Watch 只按只读来源解析它。
   * 与 `compressed` 同类，是结构化的存储形态事实；写入任何目标前都要先取消归档。
   */
  archived?: true;
  cd?: string;
  resumeCommand?: string;
  command?: string;
  mergedTurns?: number;
  /** --from 来源会话的 token 用量（source 支持时才携带；用于跨侧对账展示） */
  sourceUsage?: TokenUsage | null;
  /** 当前反查会话的 token 用量 */
  usage?: TokenUsage | null;
  /** 会话切面遥测摘要（轮次、首尾片段、思考/工具调用标识） */
  summary?: SessionSummary | null;
  /** 结果说明（做了什么：已并入 N 轮 / 无需并入 / 返回链上会话…），文本模式打 stdout */
  notes?: string[];
  /**
   * 会话记录的工作目录不可用时的结构化状态（与 status / new / chain 写操作同字段）。
   * 命令本身成功、cd 与 resume 都已给出，但 `cd` 会失败；健康目录不输出。
   */
  cwdState?: CwdInspection;
  /**
   * 本地映射库没打开时为 false（与 status / sessions / usage / recent / 写操作同字段）：
   * 这次反查是全盘扫描，命中也没有写回映射。命令本身成功；库正常时不输出。
   */
  storeAvailable?: false;
  /**
   * 目标会话在写入前被移走，本次改为新建（与 switch 同字段）：`sessionId` 已是新会话，
   * 原 id 在这里；新会话只有这次写入的内容，原目标的旧历史没有并入。
   */
  targetRecreated?: { previousSessionId: string };
  /**
   * `open --from` 真的并入了内容、而两个会话记录的工作目录不同：内容来自另一个项目，
   * resume 后会在 `targetCwd` 里继续。目录被移动 / 改名时这是对的，但更常见的成因是 id 抄错；
   * 只有中文 warnings 时脚本看到的只是一次普通的「已并入 N 轮」。路径保留原值。
   */
  crossDirectory?: { sourceCwd: string; targetCwd: string };
  /**
   * 按 id 反查时「命中了文件却读不出来 / 没查全」的逐家结论（与文本第一句同源）。
   * 失败结果只给中文 `error` 时，脚本无从知道 id 其实是对的、要修的是文件；
   * `emptyFile: true` 另说明这一家是 0 字节、内容已丢失。没有这类 miss 时不输出。
   */
  lookupMisses?: LookupMiss[];
  /**
   * 来源 / 目标会话文件里有无法解析的行（被 parse 跳过），或坏行扫描没完成（与 switch 同字段）：
   * 来源侧 = 并入 / 转入的内容可能不完整；目标侧 = 增量判定可能偏多、可能重复追加既有内容。
   * `error` 存在时 `count` 只是下界。两侧都干净时不输出。
   */
  unparsableLines?: UnparsableLines;
  /**
   * 带不到目标的内容按类别计数（与 switch 同字段）：附件只剩占位文本、独立过程文本不保存、
   * 工具失败标记不作为原生状态写入、Bash 的工作目录 / 超时 / 后台标记放不下。与对应的中文
   * warnings 同一处取数；`--check` 给的是「执行后会少什么」。四类都没有时不输出。
   */
  contentLoss?: ContentLoss;
  /**
   * 来源会话没收尾（与 switch 同字段）：`danglingToolCalls` 是没有结果的工具调用数，
   * `unansweredTail` 表示最后停在用户消息上（`cancelled` / `error` 来自来源日志，`unknown` = 日志没标明）。
   * 与对应的中文 warnings 同一处判定；并入 / 转入照常成功，接手的一侧看到的那一轮是做了一半的。
   * 两种形状都没有时不输出。
   */
  sourceUnfinished?: SourceUnfinished;
  /**
   * 结果里那条 resume 指向的会话自己没收尾（与 switch 同字段、键同 `sourceUnfinished`）：
   * 单独 `open <id>`、`--from` 的目标、`--to` 的同家快路径 / 链上配对 / 复用的既有会话。
   * 工具调用没有结果一直算；最后停在用户消息上只在这次没并入内容时算。与对应的中文 warnings
   * 同一处判定；`--to` 新建时没有既有目标，不输出。
   */
  targetUnfinished?: TargetUnfinished;
  /**
   * 解析器对来源 / 目标会话做的上下文完整性声明条数（与 switch 同字段）：压缩记录、转入后台、
   * 未识别的记录类型、失败的请求等，文字在 warnings 里。`source` 是被读取内容的一侧，
   * `target` 是结果里那条 resume 指向的既有会话（单独 `open <id>` 只有 target）。
   * 与对应的 warnings 同一处取数；没有声明的一侧不输出，目标是这次新建的会话时不给 target。
   */
  contextDisclosures?: ContextDisclosures;
  /**
   * 读到时（写入之前）是空会话的一侧：`zero-byte` = 文件 0 字节（内容已丢失），`zero-turns` = 文件有内容
   * 却解析出 0 轮。`source` 是被读取内容的一侧（`--from` 的来源、`--to` 的来源——后者此时 `ok:false`），
   * `target` 是结果里那条 resume 指向的既有会话（单独 `open <id>`、`--from` 的目标、`--to` 的同家快路径）。
   * 与对应的中文 warnings / error 同一处判定：`mergedTurns: 0` 分不出「来源是空的」与「内容已全部包含」，
   * 这个字段能。两侧都有内容时不输出，目标是这次新建的会话时不给 target。
   */
  emptySessions?: EmptySessions;
  /**
   * 目标会话里已有、与来源同文本的回复中，缺少来源过程事件（思考 / 过程文本 / 工具调用等）的轮数。
   * 这些轮次按文本对齐被判为「已包含」而跳过，过程事件不会写进目标——`mergedTurns` 与
   * 「内容已全部包含」都看不出这一点。`--from` 与 `--to` 的链上配对 / 复用落点给；只数目标格式
   * 写得出的事件，与对应的中文 warnings 同一处取数。为 0、或目标是这次新建的会话时不输出。
   */
  pairedTurnsMissingEvents?: number;
  /** 来源会话在 --from 并入 / --to 转入期间被写入过（stat 字节数与方向），与 switch / prompt 同字段 */
  sourceDrift?: SourceChangeSince;
  /** 来源会话在期间「量不出来」有没有变化，附原因；与 sourceDrift 互斥 */
  sourceDriftUnknown?: string;
  /**
   * 降级原因（读取失败、复用扫描失败、链上配对读不出…）：说明「为什么是这个结果」，
   * 不是结果本身。文本模式一律打到 stderr，避免和可复制的结果行混在 stdout。
   */
  warnings?: string[];
  /** 目标被占用等写入拒绝：结构化原因（未写入任何内容，可重试） */
  blocked?: {
    code: string;
    sessionId?: string;
    holders?: { pid: number; command: string }[];
    hint?: string;
  };
  /** 点击前预检（`--check`）：是否可写 */
  writable?: boolean;
  /**
   * 本次转入落到哪种目标（`--check` 预检与 `open --to` 执行同字段）：
   * resume = 来源即目标、什么都没写；chain = 链上配对会话；reuse = 内容匹配到的既有会话；
   * new = 新建。`turnCount` 是计划写入的轮数。执行结果里它说的是**规划时的落点**：
   * 目标在写入前被移走而改为新建时另有 `targetRecreated`，kind 不改写成 new。
   */
  plan?: PublicOpenPlan;
};

/**
 * 复用扫描没查全的原因（只在 `plan.kind === 'new'` 时有意义）：
 * list-failed = 目标会话列表读取失败；candidates-unreadable = 有候选会话解析失败、没参与匹配；
 * capped = 会话数达到列表上限，只在最近 N 个里找；unattributable = 有不属于任何目录的会话文件被跳过。
 */
export type ReuseScanGap = 'list-failed' | 'candidates-unreadable' | 'capped' | 'unattributable';

/**
 * 链上有一条目标 provider 的配对会话、这次却没有沿用它的原因：
 * zero-byte = 文件 0 字节（内容已丢失）；zero-turns = 文件有内容却解析出 0 轮；
 * unreadable = 读取 / 解析失败；compressed = 只剩完好的同名压缩副本（让原生重新展开后可再用）；
 * compressed-empty = 只剩 0 字节的压缩副本；diverged = 它缺少来源一半或更多的轮次，不按同一条线沿用；
 * gone = 共享容器里已查不到这条会话（库文件还在或已不在，会话本身不在了）；
 * unconfirmed = 无法确认这条会话是否还在共享容器里（反查失败，或链记录绑定的库不是当前使用的库）。
 */
export type ChainPairSkipReason = 'zero-byte' | 'zero-turns' | 'unreadable' | 'compressed' | 'compressed-empty' | 'diverged' | 'gone' | 'unconfirmed';
export type ChainPairSkipped = { sessionId: string; reason: ChainPairSkipReason };

export type PublicOpenPlan = {
  kind: 'resume' | 'chain' | 'reuse' | 'new';
  turnCount: number;
  /**
   * 落点是 reuse / new，但链上其实有一条配对会话没被沿用：链绑定仍指向它（`open` 不写链记录），
   * 之后的 switch 还会落回那条会话，而这次可能多出一份重复会话。只有中文 warnings 的话，
   * 脚本分不出「链上本来就没有配对」与「有配对但这次跳过了」。沿用了或链上没有配对时不输出。
   */
  chainPairSkipped?: ChainPairSkipped;
  /**
   * 新建并不等于「确认没有可复用的」：复用扫描没查全时这里列出原因，项目里可能因此多出
   * 一份重复会话。扫描完整（或落点不是 new）时不输出；只有中文 warnings 的话，脚本会把
   * 「没找到」与「没查全」读成同一个结论。
   */
  reuseScanIncomplete?: ReuseScanGap[];
};

function publicPlan(plan: OpenPlan): PublicOpenPlan {
  return {
    kind: plan.kind,
    turnCount: plan.turns.length,
    ...(plan.chainPairSkipped ? { chainPairSkipped: plan.chainPairSkipped } : {}),
    ...(plan.kind === 'new' && plan.reuseScanGaps?.length ? { reuseScanIncomplete: plan.reuseScanGaps } : {}),
  };
}

/** 把写入拒绝异常转成结构化 blocked（其余错误返回 undefined） */
function blockedFrom(error: unknown): OpenSessionResult['blocked'] | undefined {
  if (error instanceof PreflightBlockedError) {
    const { code, sessionId, holders, hint } = error.block;
    return { code, sessionId, holders, hint };
  }
  if (error instanceof HandoffBlockedError) {
    // 压缩副本 / 0 字节副本的下一步与「文件被删」不同，异常自己带着更准确的那句
    return { code: error.code, hint: error.hint ?? blockedHint(error.code) };
  }
  return undefined;
}

/** 映射快返的「文件还在吗」：只有 ENOENT / ENOTDIR 才是「不在了」。
 * `EACCES` 等读不出来的情况照常抛出，由 resolveById 记进 diagnostics —— 把权限问题当成文件被删，
 * 会让人以为是会话丢了，而不是去看目录权限。
 * 路径在但不是普通文件（被同名目录 / 设备文件占住）单独一档：它不能当命中，也不能当「被删」 */
async function probeMappedFile(p: string): Promise<'present' | 'gone' | 'not-file'> {
  try {
    return (await stat(p)).isFile() ? 'present' : 'not-file';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 只有「路径上确实没有东西」算不存在；EACCES 等读不出来照常抛，由调用方记进 diagnostics
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'gone';
    throw error;
  }
}

/**
 * 映射库可用则打开（默认 ~/.watch/watch.db）；打不开返回 null 降级纯扫描，不阻塞反查。
 *
 * 降级本身是设计（接力照常），但不能静默：打不开意味着这次反查是全盘扫描、命中也不会写回映射，
 * 用户只会觉得「每次都很慢」而不知道本地库坏了。原因经 `describeStoreOpenFailure()` 说清。
 */
function openMappingDb(warnings?: string[]): Store | null {
  const dbPath = watchDbPath();
  try {
    return new Store(dbPath);
  } catch (error) {
    warnings?.push(
      `本地映射库打不开（${describeStoreOpenFailure(dbPath, error)}）；本次反查为全盘扫描，结果也不会写回映射，下次仍需重新扫描`,
    );
    return null;
  }
}

/** 反查里一家「没查成」的结构化结论：见 `SessionLookupFailureKind` */
export type LookupMiss = {
  provider: string;
  kind: SessionLookupFailureKind;
  reason: string;
  /** `found-unreadable` 且原因是 0 字节：内容已丢失，下一步是备份恢复而不是修权限 */
  emptyFile?: true;
};

/**
 * 「未找到会话」这句结论只在**每家都确实没有这个 id** 时才成立。
 *
 * 适配器按 id 命中文件却读不出来（`found-unreadable`）、或者目录 / 索引 / 库整片读不出来
 * 压根没查全（`incomplete`）时，它抛出的原因以前只被拼进「未找到会话: <id>。请确认 id 正确…」
 * 后面的括号里——第一句就把人引去核对一串没写错的 uuid，或者引去重装一个装着的 CLI。
 * 这里按两种处境改写第一句，三条按 id 反查的路径（`open <id>` / `--from` / `--to`）共用。
 *
 * 返回 null = 各家都干净地没有这个会话，调用方保留原来的「未找到」文案。
 */
export function lookupMissHeadline(
  subject: string,
  id: string,
  misses: LookupMiss[],
  providerId?: string,
): string | null {
  const scope = providerId ? `（--provider ${providerId} 已限定在这一家）` : '';
  const found = misses.filter((m) => m.kind === 'found-unreadable');
  if (found.length) {
    const list = found.map((m) => `${m.provider}：${m.reason}`).join('；');
    // 尾句不能预设「文件坏了」：压缩副本那一档文件完好，只是本版不读压缩格式，
    // 说「先修好这条会话」会与原因里的「不要直接删除或改名」自相矛盾。
    // 0 字节文件的下一步又和权限相反（内容已丢失，只能恢复或重开），单独补一句。
    // 优先读结构化字段，再回退到文本（兼容尚未声明 emptyFile 的适配器）
    const anyEmpty = found.some((m) => m.emptyFile || isEmptySessionFileReason(m.reason));
    return (
      `${subject} ${escapeControlChars(id)} 找到了，但读不出来${scope}：${list}。` +
      (anyEmpty
        ? '这不是 id 写错——其中 0 字节文件的内容已丢失，只能从备份恢复或重新开一次会话；其余按上面的原因处理后再重试'
        : '这不是 id 写错——按上面的原因处理后再重试，或用原生 CLI 确认它还能不能打开')
    );
  }
  const incomplete = misses.filter((m) => m.kind === 'incomplete');
  if (incomplete.length) {
    const list = incomplete.map((m) => `${m.provider}：${m.reason}`).join('；');
    return `无法确认${subject} ${escapeControlChars(id)} 是否存在${scope}：${list}。先把这些会话存储修到可读再重试`;
  }
  return null;
}

/**
 * headline 已经逐家写过 misses 的原因（`<provider>：<reason>`），lookup 里同一条
 * `<provider> 反查失败：<reason>` 不再重复；其余诊断（映射库读 / 刷新 / 写入失败、
 * 裸 Error 的反查失败）只存在 lookup 里，必须带出，否则第一句只说了一家。
 */
function lookupWithoutMissDuplicates(lookup: string[], misses: LookupMiss[]): string[] {
  const covered = new Set(misses.map((m) => `${m.provider} 反查失败：${m.reason}`));
  return lookup.filter((entry) => !covered.has(entry));
}

/**
 * 按原生 session id 全局反查；providerId 指定时只在对应 provider 里查。
 * store 提供时：先查本地映射表快返（记住的 cwd/filePath 且文件仍在），
 * miss 才全盘扫描各 provider 原生库，命中即写回映射，下次免扫。
 *
 * `lookupMisses` 收集「没查成」的结构化结论（见 `LookupMiss`）：失败原因进 `diagnostics`
 * 是给人看的，`lookupMisses` 是给调用方改第一句结论用的——两者不能互相替代。
 *
 * `mappingDiagnostics` 只收**映射侧**的毛病（映射读不出来 / 刷新失败 / 写入失败 / 文件状态读不出来）：
 * 调用方命中后想保留它们，未命中时又想按「没查成」另作处理。以前命中就整块丢掉，
 * 映射刷新失败于是只表现为「本地库里的时间戳一直不更新」，没有任何提示。
 *
 * `hitDiagnostics` 只收**命中适配器自身**的降级警告（如 Codex 原生 rollout 权威无法核对）：
 * 与「别家反查失败」分开，命中后调用方可以只保留这一份，而不必拿别家存储的毛病打扰用户。
 */
export async function resolveById(
  sessionId: string,
  providerId?: string,
  store?: Store | null,
  adapters: ProviderAdapter[] = listAdapters(),
  diagnostics?: string[],
  lookupMisses?: LookupMiss[],
  mappingDiagnostics?: string[],
  hitDiagnostics?: string[],
): Promise<{ adapter: ProviderAdapter; found: { ref: SessionRef; updatedAt: number } } | null> {
  // 会话 id 一律是各家 CLI 生成的 UUID，不会以空白开头结尾；而命令行里的首尾空白在终端里
  // 看不见（从 `watch sessions` / `chain list` 的表格里连空格复制、`$(…)` 带出换行都很常见）。
  // 归一化在这里做一次，`open " <id> "` / `--from` / `--to` / `adopt --session` 四条路径全覆盖；
  // 不 trim 就会「id 一个字没抄错，却回未找到会话」——见 `src/core/cli-input.ts`
  sessionId = sessionId.trim();
  const candidates = providerId
    ? ([getAdapter(providerId)].filter((a): a is ProviderAdapter => Boolean(a)) ?? [])
    : adapters.filter((a) => typeof a.findById === 'function');
  if (providerId && !candidates.length) return null;

  // 映射侧的问题同时进两个通道：`diagnostics` 给「没找到」时的第一句结论，
  // `mappingDiagnostics` 给命中后仍要披露的调用方（映射与原生存储已经不同步了）
  const noteMapping = (message: string): void => {
    diagnostics?.push(message);
    mappingDiagnostics?.push(message);
  };

  if (store) {
    for (const a of candidates) {
      // 共享存储文件（OpenCode 的 SQLite 库）：映射只记了容器路径，`stat` 通过证明不了
      // 这条会话还在——按映射快返会把一条已被原生删除的会话讲成「找到了」，`recent`
      // 还会把它的数据库 mtime 当成会话时间。跳过缓存，交给 findById 查原生存储确认。
      if (a.sharedSessionFile) continue;
      // 库查询与「探测映射文件」分开 catch：前者是本地库问题（按库的说法翻），后者是会话
      // 文件问题（按会话文件的说法翻），混成一句会把「文件没权限」讲成「本地库坏了」
      let loc: ReturnType<Store['getSessionLocation']>;
      try {
        loc = store.getSessionLocation(a.id, sessionId);
      } catch (error) {
        noteMapping(`${a.id} 映射读失败：${describeStoreErrorReason(error)}`);
        continue;
      }
      // Windows canonicalize 会给路径加 `\\?\` 前缀，探测其去前缀形式
      const filePath = loc && IS_WIN ? stripDevicePrefix(loc.filePath) : loc?.filePath;
      let state: 'gone' | 'present' | 'not-file';
      try {
        state = loc && filePath ? await probeMappedFile(filePath) : 'gone';
      } catch (error) {
        // 读不出来不能等同「没有这个会话」：记进 diagnostics，全扫也没找到时能说清原因
        noteMapping(
          `${a.id} 会话 ${sessionId} 的映射记录指向的文件状态读不出来（${escapeControlChars(filePath ?? '')}）：${describeSessionReadFailureReason(error)}；已改为全盘扫描`,
        );
        continue;
      }
      if (loc && filePath && state === 'present') {
        // 映射只说明「上次见到的路径」，原生可能已因 `thread/revert` 改指另一份 rollout
        //（第 675 轮）。读取前按适配器声明的原生权威核对一次；核对失败只披露，不阻断打开。
        let mappedRef: SessionRef = { provider: a.id, sessionId, filePath: loc.filePath, cwd: loc.cwd };
        try {
          const readRef = await a.resolveReadRef?.(mappedRef);
          if (readRef) {
            if (readRef.warning) noteMapping(readRef.warning);
            if (readRef.degraded) noteMapping(readRef.degraded);
            mappedRef = readRef.ref;
          }
        } catch (error) {
          // 权威核对是附加信息：抛错不能把「映射命中」变成「未找到」
          noteMapping(`${a.id} 会话 ${escapeControlChars(sessionId)} 的原生当前 rollout 核对失败：${describeSessionReadFailureReason(error)}；本次按映射记录的路径打开`);
        }
        try {
          store.rememberSessionLocation(a.id, mappedRef, Date.now());
        } catch (error) {
          // 不影响本次反查，但本地库从此一直记得「很久没见」：只要写不进去就一直命中映射、
          // 也不会有任何提示。库坏了要让人知道，别等用户自己感觉到「越用越慢」
          noteMapping(
            `${a.id} 会话 ${escapeControlChars(sessionId)} 的映射刷新失败（${describeStoreErrorReason(error)}）；本次仍从映射命中，但本地库里的时间戳没更新`,
          );
        }
        return {
          adapter: a,
          found: {
            ref: mappedRef,
            updatedAt: loc.lastSeenAt,
          },
        };
      }
      if (loc && filePath && state === 'not-file') {
        // 与 `recent` / `sessions --chain` / `search` 索引清理同一档说法：路径被同名目录或
        // 设备文件占住既不是「会话没了」也不是可用文件，全扫也找不到时要能说清原因
        noteMapping(
          `${a.id} 会话 ${sessionId} 的映射记录指向的路径现在不是普通文件（被同名目录或设备文件占住了）：${escapeControlChars(loc.filePath)}；已改为全盘扫描`,
        );
      }
    }
  }

  for (const a of candidates) {
    if (!a.findById) continue;
    try {
      const found = await a.findById(sessionId);
      if (found) {
        // 反查成功但原生权威核对不了（Codex 状态库坏 + 同 thread 多份）时，适配器把
        // 降级事实放在 warnings；不能因为找到了就丢掉，否则 prompt / 首次 open 静默读旧分片。
        for (const warning of found.warnings ?? []) {
          diagnostics?.push(warning);
          hitDiagnostics?.push(warning);
        }
        // 共享存储文件（OpenCode）：filePath 是整份库，记下来既证明不了会话存在，
        // 又会让 `recent` 把库的 mtime 当会话时间——不写映射，下次仍按 id 查原生存储。
        if (store && !a.sharedSessionFile) {
          try {
            store.rememberSessionLocation(a.id, found.ref);
          } catch (error) {
            // 同上：写不进去不影响这次打开，但下次仍要重新全盘扫描。不披露就只剩「慢」这一个症状
            noteMapping(
              `${a.id} 会话 ${escapeControlChars(sessionId)} 的映射写入失败（${describeStoreErrorReason(error)}）；本次反查结果未记入本地库，下次 open 仍需重新全盘扫描`,
            );
          }
        }
        return { adapter: a, found };
      }
    } catch (error) {
      // 一家存储读失败不该拖垮反查，但必须披露：否则「没找到」和「没查成」分不清。
      // 这里不假定对象是会话文件（findById 可能死在目录 / 索引 / 库上），所以按路径来说；
      // 适配器自己写好的中文原因原样保留，只有漏网的 fs errno 才翻成中文。
      const reason = describePathReadFailureReason(error);
      diagnostics?.push(`${a.id} 反查失败：${reason}`);
      // 同一份原因再记一条结构化结论：调用方要据它决定第一句说「未找到」还是「找到了但读不出来」。
      // 只认适配器显式抛出的 kind——裸 Error 分不出「按 id 命中了文件」与「目录没读成」。
      if (error instanceof SessionLookupFailureError) {
        lookupMisses?.push({
          provider: a.id,
          kind: error.kind,
          reason,
          // 判据优先用适配器显式声明的 emptyFile：Codex 的 0 字节 rollout / 0 字节压缩副本
          // 说的是「文件是空的（没有 session_meta 首行）」，原文判据认不出来
          ...(error.emptyFile || isEmptySessionFileReason(reason) ? { emptyFile: true as const } : {}),
        });
      }
      continue;
    }
  }
  return null;
}

/**
 * `--provider` 指定的那一家没有这个 id 时，别家可能有：跨家再反查一次，别把
 * 「provider 写错」讲成「id 写错」。`cmdAdopt` 早就是这么做的（会话属于别家会指名），
 * `open` 一直没有，两条路径对同一种参数错误给出两种说法。
 *
 * 只跳过被点名的 provider；别家读不出来既不算命中、也不能当成「这家没有」——
 * 记进 unreadable，没命中时一并披露，不凭空断言「谁都不认识这个 id」。
 */
async function findOwnerElsewhere(
  sessionId: string,
  provider: string,
  adapters: ProviderAdapter[],
): Promise<{ owner: string | null; unreadable: string[] }> {
  const unreadable: string[] = [];
  for (const a of adapters) {
    if (a.id === provider || !a.findById) continue;
    try {
      if (await a.findById(sessionId)) return { owner: a.id, unreadable };
    } catch (error) {
      unreadable.push(`${a.id}（${describePathReadFailureReason(error)}）`);
    }
  }
  return { owner: null, unreadable };
}

/**
 * 读会话文件失败的用户面原因：fs 错误（EACCES / EIO…）说成「读不出来」，
 * 其余保留适配器自己给的说明（内容格式问题本来就是中文）。
 *
 * 用量 / 摘要都是附加信息，失败不阻断打开；但把 `EACCES: permission denied, open '…'`
 * 原样塞进 warnings 会让人以为会话坏了，实际要修的是权限。
 */
function fileReadReason(error: unknown): string {
  return describeReadFailureOrSelf(error);
}

/**
 * 会话解析失败后的「文件到底怎么了」：原 `.jsonl` 真的不在，还是只剩同名 `.jsonl.zst`。
 *
 * parse 抛 ENOENT 时，`describeReadFailureOrSelf()` 只会说「会话文件已不存在」——若它其实
 * 是 Codex 压缩后的本地线程，这句话会把人引去重建会话或白换一次绑定（同一个状态在
 * `switch` / `doctor` 从 275–284 轮起就会按 `compressedCopy()` 分档，`open` 一直没接）。
 * 只 stat 一次；没找到副本时原样返回，不改变既有文案。`reason` 带「复查时发现」，
 * 因为 parse 与 stat 之间有时间差（文件可能刚好被压缩或恢复）。
 */
async function describeParseFailure(
  filePath: string,
  error: unknown,
): Promise<{ reason: string; next?: string; compressed?: 'intact' | 'empty' }> {
  const copy = compressedCopy(await sessionFilePresence(filePath));
  if (!copy) return { reason: describeReadFailureOrSelf(error) };
  return {
    reason: `${describeReadFailureOrSelf(error)}；复查时发现文件${copy.note}`,
    next: compressedRetryAdvice(copy, '再重试'),
    compressed: copy.kind,
  };
}

/**
 * 「未找到会话」时能直接照着改的下一步：路径当成了 id、或者只抄了 id 的前半截。
 *
 * 这两种都是抄写问题，不是「会话没了」：给一句「确认 id 正确」等于让用户对着同一串东西
 * 再看一遍。候选来自本地映射与搜索索引（第 658 轮）：两边都可能不完整或过期，
 * 文案必须说明，不能把「没记过」讲成「只有这些」。
 */
function idTypoHint(mapping: Store | null, raw: string): string | null {
  if (raw.includes('/') || raw.includes('\\')) {
    return (
      '你给的是路径，不是 session id：watch open 只认各家 CLI 生成的会话 id' +
      '（Claude Code / Codex 是 uuid，OpenCode 以 ses_ 开头），先按 watch sessions 里那一行 id 来开'
    );
  }
  if (!mapping) return null;
  let hits: { provider: string; sessionId: string; cwd: string }[];
  try {
    hits = mapping.findSessionIdsByPrefix(raw, 3);
  } catch {
    // 映射读不出来不改变「未找到」这个结论，正文已有的库提示足够
    return null;
  }
  if (!hits.length) return null;
  const list = hits
    .map((h) => `${escapeControlChars(h.sessionId)}（${h.provider}，${escapeControlChars(h.cwd)}）`)
    .join('；');
  return (
    `你给的更像前缀：本地映射或搜索索引里有 ${hits.length} 个会话 id 以它开头——${list}；` +
    'watch open 要完整 id，可直接照抄上面这个。映射只记 Watch 反查过的会话，搜索索引只覆盖搜过的目录且可能过期，可能还有别的'
  );
}

/**
 * 「未找到会话」时，用本地搜索索引补一句「这个 id 不是抄错的」。
 *
 * 共享存储（OpenCode）换过库后，按 id 只查当前库（第 655 轮）：旧库里的会话会落到
 * 「未找到会话…请确认 id 正确」，像是抄错或会话被删。第 656 轮已让搜索命中标出这一档，
 * 但直接从笔记 / 滚动历史拿 id 的用户看不到那条警告。索引行记着建索引时的库路径与目录，
 * 这里只报这份记录，并明说索引可能过期——不能拿缓存冒充原生存储的当前结论。
 *
 * 逐会话文件的适配器也是同一档（第 659 轮）：换过 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` /
 * `GROK_HOME` / `KIMI_CODE_HOME` / Pi 的目录变量后，会话文件还在旧目录里，索引也记着它，
 * 但当前只扫描新目录，`open` 同样只回「未找到会话」。以前这里只处理共享容器（理由是不符
 * `sharedSessionFile` 的适配器可以靠映射兜底），可映射只记 Watch 反查过的会话，搜索过的
 * 目录里没打开过的会话不会进映射——于是「索引里有、映射里没有」时依然沉默。
 * 逐会话文件没有单一「当前库」可比，所以只陈述「文件还在、这次反查没有命中」，
 * 给出目录变量名让用户换回去，不替索引猜测它属于哪个根，也不把别家没查成讲成没有。
 *
 * 第 660 轮起 `prompt` / `inspect` 经只读 peek 复用同一份渲染；第 661 轮起
 * `adopt --session` 也用它——四条按 id 反查的路径至此同一口径。
 */
const SESSION_DIR_ENV_NAMES: Record<string, string> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  grok: 'GROK_HOME',
  kimi: 'KIMI_CODE_HOME',
  pi: 'PI_CODING_AGENT_DIR / PI_CODING_AGENT_SESSION_DIR',
};

export async function indexedElsewhereHint(mapping: Store | null, sessionId: string): Promise<string | null> {
  if (!mapping) return null;
  let rows: IndexedSessionRecord[];
  try {
    rows = mapping.findIndexedSessionRecords(sessionId);
  } catch {
    // 索引读不出来不改变「未找到」这个结论，正文已有的库提示足够
    return null;
  }
  return indexedSessionRecordsHint(rows);
}

/**
 * 索引补句的渲染部分：`open`（经 `Store`）与 `prompt` / `inspect`（经
 * `peekIndexedSessionRecords()` 只读打开）共用同一份判定与文案（第 660 轮）。
 *
 * 只报索引里记着什么、文件现在还在不在；不把缓存讲成原生存储的当前结论。
 * 文件已不在时返回 null（「换回去」帮不上忙，也不该暗示它还在）。
 */
export async function indexedSessionRecordsHint(rows: readonly IndexedSessionRecord[]): Promise<string | null> {
  for (const row of rows) {
    const adapter = getAdapter(row.provider);
    if (!adapter) continue;
    // 记录可能是 `.jsonl.zst`，而原生继续该会话时已重新展开成同名明文并删掉副本（第 666 轮；
    // status / switch / usage / recent 都按同一判据）。继续 stat 旧路径会得到「文件已不在」，
    // 补句就此消失——明文就在原处，换回原目录就能读。
    const expanded = await expandedCompressedSibling(row.filePath);
    const presentPath = expanded ?? row.filePath;
    // 记录的文件已不在时「换回去」帮不上忙，也不该暗示它还在：退回通用文案
    const presence = await sessionFilePresence(presentPath);
    if (presence.state !== 'present' || !presence.isFile) continue;
    const recorded = pathResolve(presentPath);
    const expandedNote = expanded ? '；索引记的压缩副本已重新展开为同名明文' : '';
    const label = adapter.displayName;
    if (!adapter.sharedSessionFile || !adapter.sharedContainerPath) {
      const envName = SESSION_DIR_ENV_NAMES[adapter.id];
      const envNote = envName
        ? `（如果刚改过 ${envName} 或换了默认数据目录，先换回建索引时用的那个再试）`
        : '（如果刚换过这家 CLI 的配置 / 数据目录，先换回建索引时用的那个再试）';
      return (
        `本地搜索索引里记着这条会话（${label}，文件 ${escapeControlChars(recorded)}，目录 ${escapeControlChars(row.cwd)}${expandedNote}），文件现在还在；` +
        `但这次按 id 反查没有命中${envNote}；索引可能已过期，重跑 watch search 可刷新`
      );
    }
    let current: string;
    try {
      current = pathResolve(adapter.sharedContainerPath());
    } catch {
      continue; // 当前库路径都解析不出来：无法比较，不猜
    }
    if (recorded === current) {
      return (
        `本地搜索索引里记着这条会话（${label} 库 ${escapeControlChars(current)}，目录 ${escapeControlChars(row.cwd)}），` +
        `但当前库里按 id 已查不到——可能已在原生里删除；索引可能已过期，重跑 watch search 可刷新`
      );
    }
    const envNote = adapter.id === 'opencode' ? '（WATCH_OPENCODE_DB，或恢复原来的数据目录）' : '';
    return (
      `本地搜索索引里记着这条会话，记录的是另一个 ${label} 库（${escapeControlChars(recorded)}）；` +
      `当前使用的是 ${escapeControlChars(current)}${envNote}——先把库换回记录的那个路径再试；` +
      '索引可能已过期，重跑 watch search 可刷新'
    );
  }
  return null;
}

/**
 * 列表侧补句（第 662 轮）：`sessions` / `recent` / `status` 在当前目录零结果时，
 * 用本地搜索索引回答「是没聊过，还是没扫到这里」。
 *
 * 与按 id 补句（第 657–661 轮）同一份事实来源：逐会话文件适配器换过 `CLAUDE_CONFIG_DIR` /
 * `CODEX_HOME` 等目录变量后，原生扫描只看新目录，索引里却记着旧目录的会话与文件路径。
 * 列表命令没有 id 可反查，这里按 `--cwd`（连同 realpath 的另一种写法）从索引聚合：
 * 只报「索引记着、文件仍在」的会话，并明说索引可能过期。文件已不在 / 只记着压缩副本时
 * 不补句——前者换回去也没用，后者是列表本来就不列（要 `--include-compressed`），
 * 拿它当「没扫到」是假结论。
 *
 * 只在调用方**已经确认零结果**时才调：健康目录每次查询都多一轮索引读取与 stat 是白花。
 *
 * 第 663 轮起可带 `providerId`：`sessions` 在整份列表不空时逐家调用——混合使用多家的目录里，
 * 只有一家的配置目录换过时全局零结果补句不会触发，那一家的会话却在列表里静默消失。
 */
export async function indexedCwdHint(
  mapping: Store | null,
  cwd: string,
  options: { providerId?: string } = {},
): Promise<string | null> {
  if (!mapping) return null;
  const limit = 20;
  const providerId = options.providerId;
  const spellings = await cwdSpellings(cwd);
  const seenCwd = new Set<string>();
  const rows: IndexedSessionRecord[] = [];
  try {
    for (const spelling of spellings) {
      const key = normalizePath(spelling);
      if (seenCwd.has(key)) continue;
      seenCwd.add(key);
      rows.push(...mapping.findIndexedSessionsUnderCwd(spelling, limit, providerId));
    }
  } catch {
    // 索引读不出来不改变「零结果」这个结论，正文已有的库提示足够
    return null;
  }
  return indexedCwdRecordsHint(rows, limit);
}

/**
 * 列表侧补句的渲染部分（第 662 轮；第 665 轮抽出，供只读 peek 复用）。
 *
 * 只报索引里记着什么、文件现在还在不在；不把缓存讲成原生存储的当前结论。
 * 文件已不在 / 只记着压缩副本 / 不认识的 provider 都不计入。
 */
export async function indexedCwdRecordsHint(
  rows: readonly IndexedSessionRecord[],
  limit = 20,
): Promise<string | null> {
  const seenSession = new Set<string>();
  const presentByProvider = new Map<string, { row: IndexedSessionRecord; path: string }>();
  let presentCount = 0;
  let expandedCount = 0;
  for (const row of rows) {
    const key = `${row.provider}:${row.sessionId}`;
    if (seenSession.has(key)) continue;
    seenSession.add(key);
    if (!getAdapter(row.provider)) continue;
    // 记录里的压缩副本已被原生重新展开时按明文判断（第 666 轮）：列表本来不列压缩副本，
    // 但同名明文会列——这时沉默会把「换回原目录就能列出」讲成「这个目录没聊过」。
    const expanded = await expandedCompressedSibling(row.filePath);
    if (!expanded && isCompressedSessionPath(row.filePath)) continue;
    const presentPath = expanded ?? row.filePath;
    const presence = await sessionFilePresence(presentPath);
    if (presence.state !== 'present' || !presence.isFile) continue;
    presentCount += 1;
    if (expanded) expandedCount += 1;
    if (!presentByProvider.has(row.provider)) presentByProvider.set(row.provider, { row, path: presentPath });
  }
  if (!presentCount) return null;
  const labels: string[] = [];
  const envNames: string[] = [];
  for (const provider of presentByProvider.keys()) {
    const adapter = getAdapter(provider);
    if (adapter) labels.push(adapter.displayName);
    const envName = SESSION_DIR_ENV_NAMES[provider];
    if (envName && !envNames.includes(envName)) envNames.push(envName);
  }
  const example = pathResolve([...presentByProvider.values()][0]!.path);
  const capNote = rows.length >= limit ? `索引最多统计最近 ${limit} 条；` : '';
  const expandedNote = expandedCount
    ? `其中 ${expandedCount} 条记录里的压缩副本已被原生重新展开，按同名明文统计；`
    : '';
  const envNote = envNames.length
    ? `如果刚改过 ${envNames.join(' / ')} 或换了默认数据目录，先换回建索引时用的那个再试`
    : '如果刚换过这家的配置 / 数据目录或共享存储路径，先换回建索引时用的那个再试';
  return (
    `本地搜索索引里记着这个目录的 ${presentCount} 条会话（${labels.join('、')}；${capNote}${expandedNote}文件仍在，如 ${escapeControlChars(example)}），` +
    `但这次没有列出它们；${envNote}；索引可能已过期，重跑 watch search 可刷新`
  );
}

/**
 * 按目录查索引时的两种写法：原字符串与 realpath 结果（去重后）。
 * 路径本身不可用时只保留原字符串——cwdProblem() 已经说过，这里不重复判断。
 */
async function cwdSpellings(cwd: string): Promise<string[]> {
  const spellings = [cwd];
  try {
    const real = await realpath(cwd);
    if (normalizePath(real) !== normalizePath(cwd)) spellings.push(real);
  } catch {
    // 路径本身不可用：cwdProblem() 已经说过；索引补句只按原字符串查
  }
  return spellings;
}

/**
 * 只读版列表侧补句（第 665 轮）：`watch prompt` 自动挑选失败时调用。
 *
 * `prompt` 承诺只读（不建本地库、不跑迁移），所以走 `peekIndexedSessionsUnderCwd()`
 * 而不是 `Store`。库不存在 / 读不出来 / 不是 Watch 的库时不补句——照旧回答
 * 「没找到会话」，不把缓存讲成原生存储的当前结论。
 */
export async function peekIndexedCwdHint(
  dbPath: string,
  cwd: string,
  options: { providerId?: string } = {},
): Promise<string | null> {
  const limit = 20;
  const providerId = options.providerId;
  const rows: IndexedSessionRecord[] = [];
  const seenCwd = new Set<string>();
  for (const spelling of await cwdSpellings(cwd)) {
    const key = normalizePath(spelling);
    if (seenCwd.has(key)) continue;
    seenCwd.add(key);
    rows.push(...peekIndexedSessionsUnderCwd(dbPath, spelling, limit, providerId));
  }
  return indexedCwdRecordsHint(rows, limit);
}

/**
 * 解析出 0 轮时再探一次文件：0 字节是内容已丢失，与「这条会话本来就没有内容」是两回事。
 *
 * 只有 cwd 不来自文件内容的适配器会带着一条 0 字节的文件走到 `open` 的这几条分支上
 * （grok 从目录名解出 cwd、kimi 从索引读），claude / codex / pi 在 `findById` 就因为读不出
 * cwd 抛 `found-unreadable` 了——于是同一个状态在 `open <id>` 上被讲成「没有可转入的内容」
 * 或干脆什么都不说，而 `sessions` / `status` / `switch` 从 275–284 轮起都会说「0 字节，内容已丢失」。
 * 判据仍只有一处（`probeSessionReadable()` + `isEmptySessionFileReason()`）。
 */
async function zeroByteSessionReason(ref: SessionRef): Promise<string | null> {
  const reason = await probeSessionReadable(ref.filePath);
  return reason && isEmptySessionFileReason(reason) ? reason : null;
}

/**
 * 拼接可复制的 cd：isWin=true 用 PowerShell，其它用 POSIX。纯函数供单测两平台。
 *
 * Windows PowerShell 的 `Set-Location` 默认产生 **non-terminating** 错误：目标目录被删 /
 * 无权访问时，紧随其后的 resume 命令仍会执行，Agent 于是在原目录里启动，而 Watch 已经
 * 报「恢复命令已生成」。`-ErrorAction Stop` 把它升级成终止错误，`$?` 判断再显式退出，
 * 确保目录切换成功之前不会启动 Agent（桌面端 `handoff-ui.ts` 的 buildCommand 同规则）。
 */
export function buildCdFor(cwd: string, isWin: boolean): string {
  return isWin
    ? `Set-Location -LiteralPath ${psQuote(cwd)} -ErrorAction Stop; if (-not $?) { exit 1 }`
    : `cd ${shellQuote(cwd)}`;
}

/** 拼接可复制的完整命令（cd → resume）。Windows：`;` 分隔；POSIX：`&&` */
export function buildCommandFor(cd: string, resumeCommand: string, isWin: boolean): string {
  return isWin ? `${cd}; ${resumeCommand}` : `${cd} && ${resumeCommand}`;
}

const buildCd = (cwd: string): string => buildCdFor(cwd, IS_WIN);
const buildCommand = (cd: string, resumeCommand: string): string => buildCommandFor(cd, resumeCommand, IS_WIN);

/**
 * 目标 / 来源会话落在 Codex 归档目录时的一句话（第 669 轮）。
 *
 * 归档是**只读事实**：原生 `archive_thread.rs` 把 rollout rename 进扁平的
 * `<CODEX_HOME>/archived_sessions/`，`resolve_current()` 默认排除归档、`codex resume`
 * 也只认活跃目录。所以 Watch 读得出来、也能把内容转出去，但不能把它当作 resume 目标、
 * 也不能往里写——那会写进一个原生里看不到也续不上的文件。
 */
export function describeArchivedSession(ref: SessionRef): string {
  return (
    `会话 ${escapeControlChars(ref.sessionId)} 已归档（${escapeControlChars(ref.filePath)}）：` +
    '归档会话在 Codex 里默认不列、resume 也不恢复它；Watch 按只读来源解析它的内容，不会写入这个文件——' +
    '要在原生里继续这条会话，先在 Codex 里取消归档（恢复）；若要把它转到别家，用 watch open <id> --to <provider> 新建目标会话'
  );
}

/**
 * 恢复目标无法拼进命令时，`open` 三条路径（打开 / 转入 / 预检）共用的拒绝文案。
 *
 * 这些位置都还没有写会话文件或链记录（`--from` 的并入、`open --to` 的写入都在守卫之后），
 * 但此前只回适配器守卫的短句：用户看不出「这次什么都没写」，也不知道去哪儿换一条会话
 *（与 `watch adopt` / `watch switch` 的写前守卫同一口径，第 609 轮）。
 * 本地映射库可能在反查阶段更新过，所以只承诺「会话文件与链记录」没动，不说「没碰过磁盘」。
 */
function uncommandableTargetMessage(ref: SessionRef, problem: string, providerId?: string): string {
  return (
    `无法${providerId ? '转入' : '打开'} ${escapeControlChars(ref.sessionId)}：${problem}；` +
    `本次未写入任何内容（会话文件与链记录都没有改动）——` +
    `用 watch sessions 换一条不以 '-' 开头的会话 id` +
    (providerId ? `，或用 watch adopt ${providerId} --session <会话 id> 换绑` : '')
  );
}

/**
 * 反查 session id 出 cwd 与打开命令；opts.from 指定来源会话时，先把来源增量并入目标会话再输出。
 * 不抛异常，失败以 { ok:false, error } 返回。
 */
export async function openSession(
  targetId: string,
  opts?: { from?: string; provider?: string },
  store?: Store | null,
  adapters: ProviderAdapter[] = listAdapters(),
): Promise<OpenSessionResult> {
  const { from: rawFrom, provider } = opts ?? {};
  // 会话 id 的首尾空白在这里就去掉（见 `src/core/cli-input.ts`）：下面的 `from === targetId` 判断、
  // 以及所有回显 `targetId` / `from` 的报错都该用归一后的值——否则「同一个会话」会被判成两个不同 id，
  // 报错里也会印出一串带空白、看着像抄错的 uuid
  targetId = trimUserKey(targetId);
  const from = rawFrom === undefined ? undefined : trimUserKey(rawFrom);
  // --provider 拼错（如 Claude / codx）时 resolveById 会一家都不查就返回 null，
  // 报「未找到会话」会让人以为会话没了；先在注册表里确认这家存在。
  if (provider && !adapters.some((a) => a.id === provider)) {
    return {
      ok: false,
      error: unknownProviderMessage(provider, adapters),
    };
  }
  const warnings: string[] = [];
  const mapping = store ?? openMappingDb(warnings);
  const lookup: string[] = [];
  const misses: LookupMiss[] = [];
  const target = await resolveById(targetId, provider, mapping, adapters, lookup, misses);
  if (!target) {
    // 映射库打不开也要进「未找到」的说明：否则用户只看到「没找到」，不知道这次是全盘扫描、
    // 也不知道本地库坏了（成功路径走 warnings）
    const detail = [...warnings, ...lookup].length ? `（${[...warnings, ...lookup].join('；')}）` : '';
    // 链 id 与会话 id 都是 UUID，chain list 里还印在同一行：直接说「未找到会话」会让人
    // 去核对那串 id 有没有抄错，而链永远不会被反查命中
    const chainUse = mapping && !provider ? mapping.describeChainIdMisuse(targetId) : null;
    // `--provider` 写错时（id 其实属于别家）单说「未找到会话」会让人去核对那串 id，
    // 而它是对的：跨家反查一次，命中就指名真实 provider 并给出可照抄的下一步。
    const elsewhere = provider ? await findOwnerElsewhere(targetId, provider, adapters) : { owner: null, unreadable: [] };
    if (elsewhere.owner) {
      return {
        ok: false,
        error:
          `会话 ${escapeControlChars(targetId)} 属于 ${elsewhere.owner}，不是 ${provider}；` +
          `请用 watch open ${escapeControlChars(targetId)} --provider ${elsewhere.owner}，或去掉 --provider 按 id 全局反查${detail}`,
      };
    }
    const unchecked = elsewhere.unreadable.length
      ? `另有 ${elsewhere.unreadable.length} 家没能查（${elsewhere.unreadable.join('、')}），无法确认它是否属于那些 provider`
      : '';
    // 有一家按 id 命中了文件却读不出来（或压根没查全）时，「未找到会话…请确认 id 正确」
    // 就是错的第一句：id 往往是对的，要修的是那个文件 / 那个目录。
    const headline = lookupMissHeadline('会话', targetId, misses, provider);
    if (headline) {
      // 原因已经在第一句里逐家说过，这里补 misses 之外的说明（映射库打不开、裸 Error 的反查失败等）
      const extraParts = [...warnings, ...lookupWithoutMissDuplicates(lookup, misses)];
      const extra = extraParts.length ? `（${extraParts.join('；')}）` : '';
      return {
        ok: false,
        error: `${chainUse ? `${chainUse}；` : ''}${headline}${unchecked ? `。${unchecked}` : ''}${extra}`,
        ...(misses.length ? { lookupMisses: misses } : {}),
      };
    }
    // 抄写问题（拿路径当 id、只抄了前缀）单独给下一步：这一档 id 确实不存在，
    // 但「确认 id 正确」帮不上忙——用户需要的是去哪儿把那串完整 id 找回来
    const typo = idTypoHint(mapping, targetId);
    // id 可能来自另一份 OpenCode 库的搜索索引（换过 WATCH_OPENCODE_DB）：
    // 「确认 id 正确」同样是错的第一句，索引能说清它记在哪个库里
    const indexed = await indexedElsewhereHint(mapping, targetId);
    return {
      ok: false,
      error: `${chainUse ? `${chainUse}；` : ''}未找到会话: ${escapeControlChars(targetId)}${provider ? `（provider=${provider}）` : ''}。${typo ? `${typo}。` : ''}${indexed ? `${indexed}。` : ''}请确认 id 正确且对应 CLI 已安装登录。${LOOKUP_NEXT_STEP}${unchecked ? `。${unchecked}` : ''}${detail}`,
    };
  }
  // 恢复命令最后才输出，但非法目标必须在 --from 写入之前拒绝。
  const commandProblem = sessionIdCommandProblem(target.found.ref.sessionId);
  if (commandProblem) {
    warnings.push(...lookup);
    return {
      ok: false,
      error: uncommandableTargetMessage(target.found.ref, commandProblem),
      ...(warnings.length ? { warnings } : {}),
    };
  }
  const notes: string[] = [];
  let merged = 0;
  let srcDrift: SourceDriftFields = {};
  let recreated: TargetRecreatedField = {};
  let crossDirectory: { sourceCwd: string; targetCwd: string } | null = null;
  let badLines: UnparsableLinesField = {};
  let lossField: ContentLossField = {};
  let unfinished: SourceUnfinishedField = {};
  let targetUnfinished: TargetUnfinishedField = {};
  let contextField: ContextDisclosuresField = {};
  let emptyField: EmptySessionsField = {};
  let pairedMissing: { pairedTurnsMissingEvents?: number } = {};
  let sourceUsage: TokenUsage | null = null;
  // 记录的目录可能已被移动 / 删除：会话内容照常可读、转入也能写成，但返回的 cd 会在第一步失败
  const cwdInspection = await sessionCwdInspection(target.found.ref.cwd);
  const cwdIssue = cwdInspection.note;
  if (cwdIssue) warnings.push(cwdIssue);

  // 来源与目标是同一个会话：diffTurns 必然为空，旧实现会报「已全部包含在自身中，无需并入」，
  // 看着像成功、实际什么都没做。这是参数错误，直接说清楚。
  if (from && from === targetId) {
    return { ok: false, error: `--from 与 <session-id> 是同一个会话: ${escapeControlChars(targetId)}；请把来源换成另一侧的会话` };
  }

  if (from) {
    // 目标会话已归档（Codex `archived_sessions/`）：归档会话原生不列、resume 也不恢复它，
    // 往里写入在原生里看不到。与压缩副本同一位置（解析来源之前）拒绝，适配器层还有同一道守卫。
    if (isArchivedSessionPath(target.found.ref.filePath)) {
      return {
        ok: false,
        error:
          `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）已归档（${escapeControlChars(target.found.ref.filePath)}）：` +
          `归档会话在原生里默认不列、resume 也不恢复它，Watch 不能把 --from 的内容写进去；本次未写入任何内容——` +
          `先在 ${target.adapter.displayName} 里取消归档（恢复）这个会话再重试，或改用 watch open <来源会话 id> --to ${target.adapter.id} 另建目标会话`,
        blocked: {
          code: 'target_archived',
          sessionId: target.found.ref.sessionId,
          hint:
            `未写入任何内容；先在 ${target.adapter.displayName} 里取消归档（恢复）这个会话再重试，` +
            `或改用 watch open <来源会话 id> --to ${target.adapter.id} 另建目标会话。`,
        },
        ...(warnings.length || lookup.length ? { warnings: [...warnings, ...lookup] } : {}),
      };
    }
    // 目标会话文件本身就是压缩副本（不是「原 .jsonl 不在、只剩 .zst」那一档）：只能只读解析。
    // 在解析来源之前拒绝，别让一次注定失败的写入先读一遍来源、最后才说目标不能写；
    // 适配器层还有一道同样的守卫（switch / 复用目标等其它写入路径共用）。
    if (isCompressedSessionPath(target.found.ref.filePath)) {
      return {
        ok: false,
        error:
          `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）的文件是压缩副本（.jsonl.zst）：` +
          `Watch 只按解压流读取它，不能把 --from 的内容写进去；本次未写入任何内容——` +
          `先在 ${target.adapter.displayName} 里继续这个会话让它重新展开为 .jsonl 再重试，` +
          `或改用 watch open <来源会话 id> --to ${target.adapter.id} 另建目标会话`,
        // 与 open --to 的预检/执行共用同一个 code：脚本按 blocked 分支时不必解析中文错误。
        blocked: {
          code: 'target_compressed',
          sessionId: target.found.ref.sessionId,
          hint:
            `未写入任何内容；先在 ${target.adapter.displayName} 里继续这个会话让它重新展开为 .jsonl 再重试，` +
            `或改用 watch open <来源会话 id> --to ${target.adapter.id} 另建目标会话。`,
        },
        ...(warnings.length || lookup.length ? { warnings: [...warnings, ...lookup] } : {}),
      };
    }
    const beforeSource = lookup.length;
    const srcMisses: LookupMiss[] = [];
    const source = await resolveById(from, undefined, mapping, adapters, lookup, srcMisses);
    if (!source) {
      // warnings（映射库打不开等）与 lookup 一样要进说明：只回「未找到来源会话」会把
      // 这次其实没查全的原因藏起来，用户只能反复核对那串抄得没错的 id。
      const detail = [...warnings, ...lookup].length ? `（${[...warnings, ...lookup].join('；')}）` : '';
      // 来源侧与目标侧是同一件事：链 id 与会话 id 都是 UUID、`chain list` 还把它们印在同一行，
      // 只回「未找到来源会话」会让人反复核对那串抄得没错的 id。目标侧早就认链 id，这里补齐。
      const chainUse = mapping ? mapping.describeChainIdMisuse(from) : null;
      // 来源那家按 id 命中了文件却读不出来（或压根没查全）时，「未找到来源会话…请确认 id 正确」
      // 是错的第一句——它与目标侧共用同一套改写
      const headline = lookupMissHeadline('来源会话', from, srcMisses);
      if (headline) {
        // 来源侧原因已逐家写在第一句里；目标侧那几家照旧全带，来源侧只补 misses 之外的诊断
        const prior = lookup.slice(0, beforeSource);
        const extraParts = [...warnings, ...prior, ...lookupWithoutMissDuplicates(lookup.slice(beforeSource), srcMisses)];
        const extra = extraParts.length ? `（${extraParts.join('；')}）` : '';
        return {
          ok: false,
          error: `${chainUse ? `${chainUse}；` : ''}${headline}${extra}；本次未写入任何内容`,
          ...(srcMisses.length ? { lookupMisses: srcMisses } : {}),
        };
      }
      // 与目标侧同一套抄写提示：来源侧同样会拿到路径或半截 id
      const typo = idTypoHint(mapping, from);
      const indexed = await indexedElsewhereHint(mapping, from);
      return {
        ok: false,
        error: chainUse
          ? `未找到来源会话: ${escapeControlChars(from)}；${chainUse}${typo ? `；${typo}` : ''}${indexed ? `；${indexed}` : ''}${detail}`
          : `未找到来源会话: ${escapeControlChars(from)}。${typo ? `${typo}。` : ''}${indexed ? `${indexed}。` : ''}请确认 id 正确，且该会话属于已安装登录的 CLI；${LOOKUP_NEXT_STEP}${detail}`,
      };
    }
    // 来源快照：parse 之前取、写完之后再比（下面那个 catch 会提前返回，所以声明在它外面）
    let srcSnapshot: SourceStateSnapshot | null = null;
    try {
      // 来源 usage 聚合携带：source 支持 sessionUsage 时读出，跨侧对账展示（写回各 build 仍为零占位）
      if (typeof source.adapter.sessionUsage === 'function') {
        sourceUsage =
          (await source.adapter.sessionUsage(source.found.ref).catch((error: unknown) => {
            // 与目标侧一致：读失败不能和「原生没有 usage」一样静默成 null
            warnings.push(
              `来源 ${source.adapter.displayName} 用量读取失败：${fileReadReason(error)}`,
            );
            return null;
          })) ?? null;
        if (sourceUsage) {
          notes.push(
            `来源 ${source.adapter.displayName} 用量 in=${sourceUsage.inputTokens} out=${sourceUsage.outputTokens}（已在对账中携带）`,
          );
        }
        // 视图投影（Pi 的叶路径）让这份用量只覆盖当前分支；旁支里的真实用量不能被讲成「没有」。
        const sourceOutsideView = await probeNativeRecordsOutsideView(source.adapter, source.found.ref);
        if (sourceOutsideView) {
          warnings.push(
            `来源 ${source.adapter.displayName} 会话 ${escapeControlChars(source.found.ref.sessionId)}：${sourceOutsideView.summary}`,
          );
        }
        // 合计里少算了坏行那一部分：不说明的话，这个数会被当成来源的真实用量
        const badUsage = await usageBadLinesReason(
          source.adapter,
          source.found.ref,
          `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）`,
        );
        if (badUsage) warnings.push(badUsage);
        // 用量来自旁路文件时，`usage === null` 还可能是「用量文件被截成 0 字节」：
        // 与「原生没有用量记录」逐字相同，不说就会被当成这条会话真的没有用量
        const sidecar = await usageSidecarProblem(
          source.adapter,
          source.found.ref,
          `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）`,
        );
        if (sidecar) warnings.push(sidecar);
      }
      // 来源 / 目标解析各自捕获：它们都是「读」，让它们落进下面管写入的 catch 会被
      // 说成「并入新内容失败：无权写入」，把读失败讲成写失败、还指向错误的下一步
      // 快照要在 parse 之前取：来源侧没有 TOCTOU 守卫，用户在原生 CLI 里继续说话、
      // 或另一条命令正在追加时，读到的是这一刻的内容，而结果只说「已并入 N 轮」
      srcSnapshot = await snapshotSourceState(source.found.ref.filePath);
      let srcTurns: UnifiedTurn[];
      try {
        srcTurns = await source.adapter.parse(source.found.ref);
      } catch (error) {
        // 已经发生的降级（用量读取失败、坏行扫描失败等）不能因为这次读失败就丢掉：
        // 与写入失败的 catch 同一条规则——失败不代表降级事实没发生。`lookup` 里的
        // 映射诊断（坏库 / 映射路径读不出来）同样要跟着失败结果回去。
        // 只剩压缩副本时说明「让原生重新展开」，不说成文件已丢失。
        const detail = await describeParseFailure(source.found.ref.filePath, error);
        return {
          ok: false,
          error:
            `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）读取失败：${detail.reason}；本次未写入任何内容` +
            (detail.next ? `——${detail.next}` : ''),
          ...(warnings.length || lookup.length ? { warnings: [...warnings, ...lookup] } : {}),
        };
      }
      // 整份来源的上下文差异不随增量裁剪；即使没有新轮次，也不能丢掉这条声明。
      const contextDisclosure = findContextDisclosure(srcTurns);
      if (contextDisclosure) warnings.push(contextDisclosure.summary);
      // 目标那一侧还没读：先记来源，后面读目标失败时这一半也不会丢
      contextField = contextDisclosuresField(srcTurns, null);
      const srcBadScan = await scanSourceBadLines(source.found.ref, source.adapter);
      // 目标那一侧还没扫：先记来源，后面读目标失败时这一半也不会丢
      badLines = unparsableLinesField(srcBadScan, null);
      if (srcBadScan.count > 0) {
        warnings.push(
          `来源会话 ${escapeControlChars(source.found.ref.sessionId)} 有 ${srcBadScan.count} 行无法解析（截断或损坏），已跳过；并入内容可能不完整`,
        );
      }
      // 辅助扫描读不出来不等于「没有坏行」：扫不成也要说，否则这句「内容完整」是猜的
      const srcBadScanFailure = describeBadLinesScanFailure(
        srcBadScan,
        `来源会话 ${escapeControlChars(source.found.ref.sessionId)}`,
        '并入内容是否完整无法确认——先确认该文件可读再重试',
      );
      if (srcBadScanFailure) warnings.push(srcBadScanFailure);
      // 写前快照必须在目标 parse **之前**取：parse 之后到写入之间还有坏行扫描等步骤，
      // 期间被外部追加的内容会被算进快照，而 `dstTurns` 是旧的——diffTurns 据此判出的增量
      // 会与已存在的记录重复，assertTargetUnchanged 却因为快照已含新内容而放行。
      // 来源侧（上面的 srcSnapshot）同样是先快照再 parse。
      const dstDigest = (await target.adapter.contentFingerprint?.(target.found.ref)) ?? null;
      let dstTurns: UnifiedTurn[];
      try {
        dstTurns = await target.adapter.parse(target.found.ref);
      } catch (error) {
        // 与来源侧同一规则：`lookup` 的映射诊断不能只在成功路径出现；
        // 目标只剩压缩副本时同样说明「让原生重新展开」而不是重建。
        const detail = await describeParseFailure(target.found.ref.filePath, error);
        return {
          ok: false,
          error:
            `目标会话 ${escapeControlChars(target.found.ref.sessionId)}（${target.adapter.displayName}）读取失败：${detail.reason}；本次未写入任何内容` +
            (detail.next ? `——${detail.next}` : ''),
          ...(warnings.length || lookup.length ? { warnings: [...warnings, ...lookup] } : {}),
        };
      }
      // 目标自身的上下文差异（OpenCode 回退标记 / Pi context_edit / Codex compacted 等）不在
      // 增量里：零增量时结论会变成「内容已全部包含」，不单独读一遍就会把目标的差异盖掉。
      // 两侧同文（同一家、同计数的整份日志披露）只留一条，避免 warnings 里整段重复。
      const targetContextDisclosure = findContextDisclosure(dstTurns);
      if (targetContextDisclosure && !warnings.includes(targetContextDisclosure.summary)) {
        warnings.push(targetContextDisclosure.summary);
      }
      // 两侧同文时 warnings 只留一条，字段仍各记各的：它说的是「哪一侧有声明」
      contextField = contextDisclosuresField(srcTurns, dstTurns);
      // 解析出 0 轮不代表「这条会话本来就没有内容」：grok / kimi 这类 cwd 不来自文件内容的
      // 适配器会带着一条 0 字节的文件一路走到这里。以前 0 字节来源只得到一句「内容已全部包含在
      // 目标中，无需并入」——看着像一次真的并入，实际来源的历史早就没了。
      const sourceZeroByte = srcTurns.length === 0 ? await zeroByteSessionReason(source.found.ref) : null;
      const targetZeroByte = dstTurns.length === 0 ? await zeroByteSessionReason(target.found.ref) : null;
      // 解析出 0 轮、文件却不是 0 字节：合法空会话（`watch new` 建出的 / 刚在原生里新建的）与
      // 「内容被清空、只剩占位头」两种形状都长这样。0 字节档从 283 轮起已有警告，这一档在
      // 零增量时却会被写成「内容已全部包含」——来源什么都没并入，与「来源 0 轮必须披露」相悖。
      // 适配器的 zeroTurnProblem 反证优先于「可能已被清空」（Pi 内容可能都在旁支上）。
      const sourceZeroTurns = srcTurns.length === 0 && !sourceZeroByte;
      const sourceZeroProblem = sourceZeroTurns ? await probeZeroTurnProblem(source.adapter, source.found.ref) : null;
      const targetZeroProblem =
        dstTurns.length === 0 && !targetZeroByte ? await probeZeroTurnProblem(target.adapter, target.found.ref) : null;
      // 与下面几句警告同一处判定：读到时（写入之前）哪一侧是空的
      emptyField = emptySessionsField(
        sourceZeroByte ? 'zero-byte' : sourceZeroTurns ? 'zero-turns' : null,
        targetZeroByte ? 'zero-byte' : dstTurns.length === 0 ? 'zero-turns' : null,
      );
      if (sourceZeroByte && targetZeroByte) {
        // 两条独立的「0 字节」警告会自相矛盾：一边说目标未被改动、没有可并入的内容，
        // 一边说「本次并入的只有来源的内容」——而来源同样是空的，实际什么都没写。
        warnings.push(
          `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）与目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）` +
            `的文件都是空的（内容已丢失）：这次没有任何可并入的内容，目标也不会被写入——两条会话的历史都需要从各自的备份恢复（Watch 不会替你们重建）`,
        );
      } else {
        if (sourceZeroByte) {
          warnings.push(
            `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）的${sourceZeroByte}；` +
              `这次没有任何可并入的内容，目标会话 ${escapeControlChars(targetId)} 未被改动——如果这条会话本该有内容，先从备份恢复该文件再重试（Watch 不会替你重建历史）`,
          );
        }
        if (sourceZeroTurns) {
          warnings.push(
            `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）解析出 0 轮，没有可并入的内容：` +
              // 与 switch / prompt / --to 同一判据：parse 跳过坏行后截断文件同样是 0 轮，
              // 只说「可能已被清空」会和同一屏的坏行警告互相矛盾；适配器反证优先。
              `${describeZeroTurnReason(srcBadScan, sourceZeroProblem ?? '可能是刚建出来的空会话，也可能内容已被清空')}；` +
              `本次未写入任何内容，目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）未被改动——` +
              `如果这条会话本该有内容，先在 ${source.adapter.displayName} 里打开它确认，或从备份恢复该文件（Watch 不会替你重建历史）；` +
              `如果只是挑错了会话，核对 --from 的会话 id 是否真的要并进来`,
          );
        }
        if (targetZeroByte) {
          warnings.push(
            `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）的${targetZeroByte}；` +
              (srcTurns.length === 0
                ? `它原有的历史已经没了，而来源也没有可并入的内容——这次什么都没写；如果目标会话本该有内容，先从备份恢复该文件（Watch 不会替你重建历史）`
                : `它原有的历史已经没了；如果这次写入成功，并入的只有来源的内容——如果目标会话本该有内容，先从备份恢复该文件再重试（Watch 不会替你重建历史）`),
          );
        }
      }
      warnUnfinishedTurns(
        srcTurns,
        `来源会话 ${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）`,
        (msg) => warnings.push(msg),
      );
      unfinished = sourceUnfinishedField(srcTurns);
      const dstBadScan = await scanUnparsableJsonLines(target.found.ref.filePath, { allowMissing: false });
      badLines = unparsableLinesField(srcBadScan, dstBadScan);
      if (dstBadScan.count > 0) {
        warnings.push(
          `目标会话 ${escapeControlChars(target.found.ref.sessionId)} 有 ${dstBadScan.count} 行无法解析（截断或损坏）：增量判定可能偏多，可能重复追加既有内容`,
        );
      }
      const dstBadScanFailure = describeBadLinesScanFailure(
        dstBadScan,
        `目标会话 ${escapeControlChars(target.found.ref.sessionId)}`,
        '增量判定是否偏多无法确认——先确认该文件可读再重试',
      );
      if (dstBadScanFailure) warnings.push(dstBadScanFailure);
      const outgoing = diffTurns(srcTurns, dstTurns);
      // `diffTurns` 按 role + 文本 + callId 对齐：目标已有一段同文本、但没有来源那份思考 /
      // 过程文本的回复时，这一轮被判成「已包含」而跳过——过程事件静默消失，`notes` 还会说
      // 「内容已全部包含」。这条路径不做整份重写（目标格式未必存得下这些事件，且每次
      // `--from` 都会重演一次），但必须披露有多少轮只并入了文本。
      const missingEvents = countPairedTurnsMissingEvents(srcTurns, dstTurns, target.adapter);
      if (missingEvents > 0) {
        pairedMissing = { pairedTurnsMissingEvents: missingEvents };
        warnings.push(
          `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）已有 ${missingEvents} 轮与来源同文本的回复，` +
            `但缺少来源里的过程事件（思考 / 过程文本 / 工具调用等）：这些轮次按文本对齐被判为「已包含」，对应过程事件不会写进目标` +
            `；需要完整过程记录时可用 watch prompt ${escapeControlChars(from)} --profile full 查看来源原文`,
        );
      }
      // 与 switch 同一口径：附件原始数据不进 round-trip，目标侧不支持时只会静默剩下占位文本
      const attachmentLoss = describeAttachmentLoss(srcTurns, target.adapter);
      if (attachmentLoss) warnings.push(attachmentLoss);
      const bashControlLoss = describeBashControlLoss(srcTurns, target.adapter);
      if (bashControlLoss) warnings.push(bashControlLoss);
      // 与上面两句警告同一处取数；过程文本 / 失败标记要等真的写入后才补上
      const sourceLoss = {
        attachments: countAttachmentLoss(srcTurns, target.adapter),
        bashControls: countBashControlLoss(srcTurns, target.adapter),
      };
      lossField = contentLossField(sourceLoss);
      // 目标就是这条即将 resume 的会话：它自己没收尾要说，与来源那一侧各说各的
      warnResumeTargetUnfinished(dstTurns, `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）`, outgoing.length, (msg) =>
        warnings.push(msg),
      );
      targetUnfinished = targetUnfinishedField(dstTurns, outgoing.length);
      if (outgoing.length === 0) {
        // 目标自己解析出 0 轮（文件不是 0 字节）而这次又什么都没并入：结果里的 resume 打开的是一条
        // 空会话。单独 `open <id>` 对同一条会话会说，这里以前只说来源那一侧——目标的状态无人提及。
        if (dstTurns.length === 0 && !targetZeroByte) {
          const dstZeroConsequence =
            (targetZeroProblem ? '' : zeroTurnResumeClaim(dstBadScan, `下面这条 resume 命令打开的是空会话——`)) +
            `如果它本该有历史，先在 ${target.adapter.displayName} 里打开它确认，或从备份恢复该文件（Watch 不会替你重建历史）`;
          warnings.push(
            `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）解析出 0 轮（没有可继续的对话），这次也没有并入任何内容：` +
              // 干净的空目标保留原口径；只有坏行或扫描失败时才改说文件事实，避免把「没扫完」讲成合法空会话；
              // 适配器反证（Pi 内容在旁支 / Codex 只剩压缩记录）优先于「可能已被清空」。
              (dstBadScan.count > 0 || dstBadScan.error
                ? describeZeroTurnReason(
                    dstBadScan,
                    targetZeroProblem ?? '可能是刚建出来的空会话，也可能内容已被清空',
                    dstBadScan.error ? '' : dstZeroConsequence,
                  )
                : `${targetZeroProblem ? `${targetZeroProblem}；` : ''}${dstZeroConsequence}`),
          );
        }
        notes.push(
          sourceZeroByte
            ? `${escapeControlChars(from)} 的会话文件是空的（内容已丢失），没有可并入的内容`
            : sourceZeroTurns
              ? `${escapeControlChars(from)} 解析出 0 轮，没有可并入的内容`
              : `${escapeControlChars(from)} 的内容已全部包含在 ${escapeControlChars(targetId)} 中，无需并入`,
        );
      } else {
        const dedup = dedupeCallEvents(outgoing);
        // 工作目录要在写入之前取：`importTurns` 之后 `target.found` 会换成它返回的 ref
        const sourceCwd = source.found.ref.cwd;
        const targetCwd = target.found.ref.cwd;
        await target.adapter.preflight?.({ ref: target.found.ref, cwd: target.found.ref.cwd });
        const lock = await target.adapter.acquireWriteLock?.({ ref: target.found.ref });
        // 锁路径准备失败等可修故障：降级为只探测，但必须披露（与 switch 同一口径）
        if (lock?.warning) warnings.push(lock.warning);
        const guard = lock?.guard;
        try {
          await assertTargetUnchanged(target.adapter, target.found.ref, dstDigest, '并入');
          const textLoss = describeTextEventLoss(dedup, target.adapter);
          const failureLoss = describeToolFailureLoss(dedup, target.adapter);
          const newRef = await target.adapter.importTurns(dedup, target.found.ref.cwd, target.found.ref, {
            onWarning: (message) => warnings.push(message),
          });
          if (textLoss) warnings.push(textLoss);
          if (failureLoss) warnings.push(failureLoss);
          // provider 生成的新 ID 只有写入后才知道；不能等到末端 resumeCommand 才拒绝。
          // 目标文件已经写入，结果必须说明这一点，不能退成普通「并入新内容失败」。
          const newRefProblem = sessionIdCommandProblem(newRef.sessionId);
          if (newRefProblem) {
            return {
              ok: false,
              error: `目标会话已写入 ${escapeControlChars(newRef.sessionId)}，但没有生成恢复命令：${newRefProblem}；这次写入已经发生，请用 watch sessions 查看该会话`,
              ...(warnings.length || lookup.length ? { warnings: [...warnings, ...lookup] } : {}),
            };
          }
          lossField = contentLossField({
            ...sourceLoss,
            textEvents: countTextEventLoss(dedup, target.adapter),
            toolFailures: countToolFailureLoss(dedup, target.adapter),
          });
          const vanished = describeVanishedTarget(target.found.ref, newRef, target.adapter.displayName);
          if (vanished) warnings.push(vanished);
          recreated = targetRecreatedField(target.found.ref, newRef);
          // 旧目标被移走、这次落在新建的会话上：里面只有本次写入的内容，旧目标的断点不属于它
          if (recreated.targetRecreated) {
            targetUnfinished = {};
            contextField = sourceContextDisclosuresOnly(contextField.contextDisclosures);
            emptyField = sourceEmptySessionOnly(emptyField.emptySessions);
            pairedMissing = {};
          }
          merged = dedup.length;
          notes.push(
            `已把 ${escapeControlChars(from)} 的 ${merged} 轮新内容${vanished ? '写入' : '并入'} ` +
              `${target.adapter.displayName} ${vanished ? '新会话' : '会话'} ${escapeControlChars(newRef.sessionId)}`,
          );
          if (source.adapter.timingNote) {
            notes.push(describeInferredTimeWrite(source.adapter.timingNote, merged));
          }
          // 目标解析出 0 轮、文件却不是 0 字节：可能是刚建出来的空会话（并入即它的第一批内容），
          // 也可能是内容被清空只剩占位头的会话。无法区分，按事实说清「这是它的全部内容」，
          // 让「本该有更早历史」的人知道该去恢复备份。文件里有坏行（或坏行扫不成）时这句
          // 断言不成立：坏行里的内容可能正是被截断的历史。
          if (!vanished && targetZeroByte === null && dstTurns.length === 0) {
            const zeroDestRest =
              dstBadScan.count > 0
                ? `文件里有 ${dstBadScan.count} 行无法解析（截断或损坏），本次并入的 ${merged} 轮不能算作它的全部内容`
                : dstBadScanFailure
                  ? `坏行扫描未能完成，无法确认本次并入的 ${merged} 轮是否已包含它的全部内容`
                  : `本次并入的 ${merged} 轮就是它的全部内容`;
            notes.push(
              `目标会话 ${escapeControlChars(targetId)}（${target.adapter.displayName}）解析出 0 轮（没有可复用的对话）：${zeroDestRest}` +
                `——如果它本该有更早的历史，先从备份恢复该文件再重试（Watch 不会替你重建历史）`,
            );
          }
          // 两个会话记录的工作目录不同：内容来自另一个项目，却写进了这一侧的会话。
          // 项目目录被移动 / 改名时这是对的（旧记录里的 cwd 已失效），但更常见的成因是 id 抄错。
          // 以前这里零披露——`--json` 连 warnings 都没有，用户不会发现自己刚把别处的项目并了进来。
          if (normalizePath(sourceCwd) !== normalizePath(targetCwd)) {
            crossDirectory = { sourceCwd, targetCwd };
            warnings.push(
              `来源会话 ${escapeControlChars(from)}（${source.adapter.displayName}）记录的工作目录是 ${escapeControlChars(sourceCwd)}，与目标会话 ${escapeControlChars(targetId)} 的 ${escapeControlChars(targetCwd)} 不同：这 ${merged} 轮内容现在在目标那一侧，resume 后会在 ${escapeControlChars(targetCwd)} 里继续` +
                `；若只是抄错了会话 id，先核对来源会话是否本来就该并进来——要把某个会话带到它自己那个目录继续，用 watch open <会话 id> --to <provider>（目标会在来源目录里新建）`,
            );
          }
          target.found = { ref: newRef, updatedAt: 0 };
        } finally {
          await guard?.release();
        }
      }
    } catch (error) {
      const blocked = blockedFrom(error);
      const raw = error instanceof Error ? error.message : String(error);
      // 写入被阻断走结构化 blocked（文案已是中文）；其余多半是写盘失败，原文只有英文 errno。
      // 已累积的 warnings（例如协作写锁目录故障）与 lookup 里的映射诊断必须跟着失败结果
      // 一起返回：写入失败不代表那条降级事实没发生，丢掉它会让用户以为这次本来是有锁保护的、
      // 或以为映射库是好的。
      const carried = warnings.length || lookup.length ? { warnings: [...warnings, ...lookup] } : {};
      return blocked
        ? { ok: false, error: raw, blocked, ...carried }
        : { ok: false, error: `并入新内容失败: ${describeWriteFailureReason(error) ?? raw}`, ...carried };
    }
    // 写完了再比一次来源：期间被追加的话，并进去的只是开始那一刻的内容。
    // 只在真的并入了内容时说——一句都没并时这句「并进去的是…」会自相矛盾。
    if (merged > 0) {
      const change = await sourceChangeSince(source.found.ref.filePath, srcSnapshot);
      srcDrift = sourceDriftFields(change);
      const drift = await describeSourceChangedDuringHandoff(
        source.found.ref.filePath,
        srcSnapshot,
        `${escapeControlChars(source.found.ref.sessionId)}（${source.adapter.displayName}）`,
        '并入',
        change,
      );
      if (drift) warnings.push(drift);
    }
  }
  let usage: TokenUsage | null = null;
  let summary: SessionSummary | null = null;
  if (!from) {
    if (typeof target.adapter.sessionUsage === 'function') {
      usage =
        (await target.adapter.sessionUsage(target.found.ref).catch((error: unknown) => {
          // 「原生没有 usage」与「读取失败」都是 null，后者必须说明
          warnings.push(
            `${target.adapter.displayName} 用量读取失败：${fileReadReason(error)}`,
          );
          return null;
        })) ?? null;
      // 摘要里的 usage 同样是合计：坏行被跳过时这一项会静默偏少
      const badUsage = await usageBadLinesReason(
        target.adapter,
        target.found.ref,
        `会话 ${escapeControlChars(target.found.ref.sessionId)}（${target.adapter.displayName}）`,
      );
      if (badUsage) warnings.push(badUsage);
      const sidecar = await usageSidecarProblem(
        target.adapter,
        target.found.ref,
        `会话 ${escapeControlChars(target.found.ref.sessionId)}（${target.adapter.displayName}）`,
      );
      if (sidecar) warnings.push(sidecar);
    }
    try {
      const turns = await target.adapter.parse(target.found.ref);
      // 纯打开也会返回 resume 命令，必须携带未完成或上下文差异的完整声明。
      const contextDisclosure = findContextDisclosure(turns);
      if (contextDisclosure) warnings.push(contextDisclosure.summary);
      contextField = contextDisclosuresField(null, turns);
      // 0 轮不一定是「这条会话本来就没内容」（grok / kimi 的 cwd 不来自文件内容，0 字节也能走到这里）：
      // 不探一次，`open` 就会对着一条内容已经丢了的会话打印一条看起来完全正常的 resume
      if (turns.length === 0) {
        const empty = await zeroByteSessionReason(target.found.ref);
        emptyField = emptySessionsField(null, empty ? 'zero-byte' : 'zero-turns');
        if (empty) {
          warnings.push(
            `会话 ${escapeControlChars(target.found.ref.sessionId)}（${target.adapter.displayName}）的${empty}；` +
              `下面这条 resume 命令虽然能打开它，但历史内容已经没有了——如果它本该有内容，先从备份恢复这个文件（Watch 不会替你重建历史）`,
          );
        } else {
          // 文件可读、parse 也成功，却 0 轮：`watch new` 建出的合法空会话、内容被清空只剩占位头，
          // 以及末尾被截断的 JSONL（parse 跳过坏行）都长这样；显式扫一次坏行，按事实分档。
          // 适配器的 zeroTurnProblem 反证优先于「可能已被清空」（Pi 内容可能都在旁支上）。
          const zeroScan = await scanUnparsableJsonLines(target.found.ref.filePath, { allowMissing: false });
          badLines = unparsableLinesField(null, zeroScan);
          const zeroProblem =
            zeroScan.count === 0 && !zeroScan.error
              ? await probeZeroTurnProblem(target.adapter, target.found.ref)
              : null;
          warnings.push(
            `会话 ${escapeControlChars(target.found.ref.sessionId)}（${target.adapter.displayName}）解析出 0 轮（没有可继续的对话）：` +
              describeZeroTurnReason(
                zeroScan,
                zeroProblem ?? '可能是刚建出来的空会话，也可能内容已被清空',
                zeroScan.error
                  ? ''
                  : (zeroProblem ? '' : zeroTurnResumeClaim(zeroScan, `下面这条 resume 命令打开的是空会话——`)) +
                    `如果它本该有历史，先在 ${target.adapter.displayName} 里打开它确认，或从备份恢复该文件（Watch 不会替你重建历史）`,
              ),
          );
        }
      }
      // 即将 resume 的这个会话本身就停在做了一半的工具调用上：resume 后客户端多半也停在那里
      warnUnfinishedTurns(
        turns,
        `会话 ${escapeControlChars(target.found.ref.sessionId)}（${target.adapter.displayName}）`,
        (msg) => warnings.push(msg),
      );
      // 单独打开：没有并入发生，两种形状都算（与上面两句警告同一批轮次）
      targetUnfinished = targetUnfinishedField(turns, 0);
      const userTurns = turns.filter((t) => t.role === 'user' && t.text.trim());
      const assistantTurns = turns.filter(
        (t) => t.role === 'assistant' && (t.text.trim() || (t.events?.length ?? 0) > 0),
      );
      const hasThinking = turns.some((t) => t.events?.some((e) => e.kind === 'thinking'));
      const toolEvents = turns.flatMap((t) => (t.events ?? []).filter((e) => e.kind === 'tool_call'));
      const hasAttachments = turns.some((t) => t.events?.some((e) => Boolean(e.attachment)));
      const allToolNames = Array.from(
        new Set(toolEvents.map((e) => (e.summary || '').split(' ')[0]).filter(Boolean)),
      );
      summary = {
        turnCount: turns.length,
        userTurnCount: userTurns.length,
        assistantTurnCount: assistantTurns.length,
        firstUserPrompt: userTurns.at(0) ? clipCodePoints(userTurns[0].text, 160).text : undefined,
        lastUserPrompt: userTurns.at(-1) ? clipCodePoints(userTurns[userTurns.length - 1].text, 160).text : undefined,
        lastAssistantReply: assistantTurns.at(-1)
          ? clipCodePoints(assistantTurns[assistantTurns.length - 1].text, 240).text
          : undefined,
        hasThinking,
        hasTools: toolEvents.length > 0,
        hasAttachments,
        // 只展示前 5 个，同时带上总数，桌面端才能说「等 N 种」而不是把截断当成全部
        toolNames: allToolNames.slice(0, 5),
        toolCount: allToolNames.length,
      };
    } catch (error) {
      // 摘要只是附加信息，不阻断打开。但文件读不出来（权限 / 路径）不是「内容解析不了」：
      // 下面那条 resume 命令要读的就是这个文件，照抄一执行就会失败——只说「摘要解析失败」
      // 会让人以为会话本身没事（第 345 轮审计）。
      // 只剩压缩副本时把「执行会失败」换成副本事实：完好的 `.zst` 会被原生 resume 重新展开，
      // 那条命令反而是修法（第 347 轮）。
      if (isFileSystemErrorCode((error as NodeJS.ErrnoException).code)) {
        const detail = await describeParseFailure(target.found.ref.filePath, error);
        warnings.push(
          `会话读取失败，未展示轮次与工具信息：${detail.reason}；` +
            (detail.next
              ? `下面这条 resume 命令要读的也是这个文件——${detail.next}`
              : `下面这条 resume 命令要读的就是这个文件，执行同样会失败——先修好文件权限或路径再重试`),
        );
      } else {
        // 非文件系统错误（格式 / 库结构 / 适配器异常）下文件可能仍在，resume 未必失败，
        // 所以不能说「执行同样会失败」；但 Watch 同样没能核对内容——会话是否为空、
        // 是否停在半截都无从得知。文本模式 stdout 只有 cd 与 resume 两行，
        // 不在这句里说，读者只看正文就会以为内容已核对过（与 switch 第 362 轮同一口径）。
        warnings.push(
          `会话摘要解析失败，未展示轮次与工具信息：${fileReadReason(error)}；` +
            '下面这条 resume 命令仍指向同一个会话，但 Watch 未能核对它的内容——打开后以原生客户端的显示为准',
        );
      }
    }
  }

  // 反查过程中的降级（映射写不进去、某家存储读不出来）在成功路径同样要说：
  // 只把它们留在「未找到」的错误文案里，一旦找到了就永远看不到——而这些降级恰好
  // 只会在慢下来、扫不全时才被用户察觉
  warnings.push(...lookup);

  const cd = buildCd(target.found.ref.cwd);
  const resumeCommand = target.adapter.resumeCommand(target.found.ref);
  warnings.push(...commandControlWarnings(cd, resumeCommand));
  const archived = isArchivedSessionPath(target.found.ref.filePath);
  if (archived) warnings.push(describeArchivedSession(target.found.ref));
  return {
    ok: true,
    provider: target.adapter.id,
    cwd: target.found.ref.cwd,
    sessionId: target.found.ref.sessionId,
    filePath: target.found.ref.filePath,
    ...(archived ? { archived: true as const } : {}),
    ...(isCompressedSessionPath(target.found.ref.filePath) ? { compressed: true as const } : {}),
    cd,
    resumeCommand,
    command: buildCommand(cd, resumeCommand),
    mergedTurns: merged,
    sourceUsage,
    usage,
    summary,
    notes,
    ...(crossDirectory ? { crossDirectory } : {}),
    ...recreated,
    ...badLines,
    ...lossField,
    ...unfinished,
    ...targetUnfinished,
    ...contextField,
    ...emptyField,
    ...pairedMissing,
    ...srcDrift,
    // 与 status / new / chain 写操作同一字段：命令成功、命令已给出，但 cd 会在不可用目录上失败
    ...(cwdInspection.probe.state !== 'ok' ? { cwdState: cwdInspection.probe } : {}),
    // 映射库没打开：只有中文 warnings 的话，脚本 / 桌面端分不出「这次没写回映射」
    ...(mapping ? {} : { storeAvailable: false as const }),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** 在 cwd 的链记录里找来源会话所属链的另一侧配对会话（取 createdAt 最新）；不在链上返回 null */
function findChainPaired(
  store: Store,
  sourceProvider: string,
  sourceSessionId: string,
  targetProvider: string,
  cwd: string,
): SessionRef | null {
  let pair: SessionRef | null = null;
  let at = -1;
  for (const c of store.listChains(cwd)) {
    for (const h of store.listSwitchEvents(c.id)) {
      const isSource =
        (h.fromProvider === sourceProvider && h.fromRef?.sessionId === sourceSessionId) ||
        (h.toProvider === sourceProvider && h.toRef?.sessionId === sourceSessionId);
      if (!isSource) continue;
      const cand =
        h.fromProvider === targetProvider ? h.fromRef : h.toProvider === targetProvider ? h.toRef : null;
      if (cand && h.createdAt > at) {
        pair = cand;
        at = h.createdAt;
      }
    }
  }
  return pair;
}

/**
 * 规划失败时把规划阶段收集到的说明（通常是「本地映射库打不开」这类降级原因）附到错误后面。
 *
 * 成功路径一直带 `warnings`（`openInProvider` / `checkOpenInProvider` 都从同一个
 * `diagnostics` 数组取），失败分支却是 `return { ok:false, error: planned.error }`，
 * 整个数组被丢掉：同一个陌生 id、同一份坏库，`watch open <id>` 会说「（本地映射库打不开…）」，
 * `watch open <id> --to codex` 一个字都不提——而后者正是要走映射快路径的那条。
 * 用与 `openSession` 同一格式 `（…；…）`，空数组时原样返回，不多出空括号。
 */
function attachDiagnostics(error: string, diagnostics: string[]): string {
  return diagnostics.length ? `${error}（${diagnostics.join('；')}）` : error;
}

/** 转入计划：只读解析的结果（不写入任何内容） */
export type OpenPlan = {
  kind: 'resume' | 'chain' | 'reuse' | 'new';
  /** resume/chain/reuse 时的目标会话；new 时为空 */
  targetRef?: SessionRef;
  /** 待写入增量；为空表示无需写入（直接打开既有会话） */
  turns: UnifiedTurn[];
  merged: number;
  /** 解析时抓的目标指纹（TOCTOU 用）；new 时为 null */
  snapshot: FileDigest | null;
  note?: string;
  /**
   * 同家 resume 快路径的目标会话读不出来时的原因（`describeReadFailureOrSelf`）。
   * 这条路径没有可写入的内容要拒绝，但下面那条 resume 命令要读的就是这个文件——
   * `describePlan()` 据此把「直接恢复原会话」改写成「执行会失败、先按原因处理」。
   */
  resumeUnreadable?: string;
  /**
   * 同家 resume 快路径读失败、且复查时只剩同名压缩副本时的副本形态（`compressedCopy()`）。
   * 与普通读失败不同：完好副本可以靠原生 resume 重新展开，这条命令反而**可能成功**，
   * 不能沿用 resumeUnreadable 的「执行会失败」。
   */
  resumeCompressed?: 'intact' | 'empty';
  /** new 时：复用扫描没查全的原因（见 `ReuseScanGap`）；查全了为空或缺省 */
  reuseScanGaps?: ReuseScanGap[];
  /** reuse / new 时：链上有配对会话却没沿用的原因（见 `ChainPairSkipped`）；沿用了或没有配对时缺省 */
  chainPairSkipped?: ChainPairSkipped;
  /** 来源 / 目标的坏行扫描（见 `unparsableLinesField`），两侧干净时缺省 */
  unparsableLines?: UnparsableLines;
  /** 来源会话没收尾（见 `sourceUnfinishedField`）；resume 快路径没有来源，已收尾时缺省 */
  sourceUnfinished?: SourceUnfinished;
  /** 即将 resume 的既有目标会话没收尾（见 `targetUnfinishedField`）；new 没有既有目标 */
  targetUnfinished?: TargetUnfinished;
  /** 来源 / 既有目标的上下文完整性声明条数（见 `contextDisclosuresField`）；没有声明时缺省 */
  contextDisclosures?: ContextDisclosures;
  /** resume 快路径要恢复的会话读到时是空的（见 `emptySessionsField`）；有内容时缺省 */
  emptySessions?: EmptySessions;
  /** chain / reuse 时：既有目标里同文本、却缺来源过程事件的轮数；为 0 时缺省 */
  pairedTurnsMissingEvents?: number;
};

type PlannedOpen =
  | {
      ok: true;
      adapter: ProviderAdapter;
      sourceRef: SessionRef;
      sourceProvider: string;
      cwd: string;
      /** 来源快照基线，取在读取来源内容之前；resume 快路径不写文件，用不到但一并带上 */
      sourceSnapshot: SourceStateSnapshot | null;
      /** 记录的工作目录不可用时的结构化状态；健康目录为 undefined */
      cwdState?: CwdInspection;
      plan: OpenPlan;
    }
  // 空来源的拒绝结果也携带已确认的空会话状态和坏行扫描结果；反查失败时另带逐家结构化结论。
  | ({ ok: false; error: string } & Pick<OpenSessionResult, 'emptySessions' | 'unparsableLines' | 'lookupMisses'>);

/**
 * 会话没收尾的两种形状，`diffTurns` 与 round-trip 都查不出来——只能主动披露：
 *   1. 工具调用没有结果（中断 / 仍在运行 / resume 重放过半截调用）；
 *   2. 最后停在用户消息上、没有对应的助手回复（用户说完就被打断 / 文件被截断）。
 * 两处文案都在 `rich.ts`，`switch` 用的是同一对函数，措辞不会在 CLI 与桌面端跑偏。
 */
function warnUnfinishedTurns(turns: UnifiedTurn[], label: string, push: (msg: string) => void): void {
  for (const message of [describeDanglingToolCalls(turns, label), describeUnansweredTail(turns, label)]) {
    if (message) push(message);
  }
}

/**
 * **目标**会话是即将被 resume 的那一条（`--from` 并入既有会话、`--to` 复用或链上配对），
 * 可它自己停在做了一半的一轮上时，以前一句都不提——`open <同一个 id>` 单独打开时明明会说
 * （那里 label 是「会话 …（…）」），同一条会话换个入口就两种说法。
 *
 * 判定分两档，都不误报：
 * - 工具调用没有结果：它在会话中途，**这次并入多少轮都不会闭合**，所以一直说；
 * - 最后停在用户消息上：并入增量之后最后一条 turn 已不是它，「最后停在用户消息上」会变成假话，
 *   所以只在这轮**零增量**（也就是「直接打开」）时说。
 *
 * 结尾那句也换掉：这里没有交接发生，说「交接后那一轮不完整」会让人以为刚写进了坏内容。
 */
function warnResumeTargetUnfinished(
  turns: UnifiedTurn[],
  label: string,
  merged: number,
  push: (msg: string) => void,
): void {
  for (const message of describeResumeTargetUnfinished(turns, label, merged)) push(message);
}

/**
 * 来源会话的坏行扫描优先由适配器完成：明文 Codex 链尾也可能引用更早的分片。
 * 目标侧仍走原有扫描（见 `warnTargetBadLines`）。
 */
async function scanSourceBadLines(ref: SessionRef, adapter: ProviderAdapter): Promise<BadLinesScan> {
  if (adapter.scanBadLines) {
    return adapter.scanBadLines(ref);
  }
  return scanUnparsableJsonLines(ref.filePath, { allowMissing: false });
}

/**
 * 目标会话里的坏行会被 parse 跳过，于是 `diffTurns(来源, 目标)` 把「已有但解析不出」的内容
 * 当成缺失、再追加一遍；round-trip 也查不出来（比对的是解析结果）。只能在这里主动披露。
 */
async function warnTargetBadLines(
  ref: SessionRef,
  target: ProviderAdapter,
  diagnostics?: string[],
): Promise<BadLinesScan> {
  const scan = await scanUnparsableJsonLines(ref.filePath, { allowMissing: false });
  if (scan.count > 0) {
    diagnostics?.push(
      `目标会话 ${escapeControlChars(ref.sessionId)}（${target.displayName}）有 ${scan.count} 行无法解析（截断或损坏）：增量判定可能偏多，可能重复追加既有内容`,
    );
  }
  const scanFailure = describeBadLinesScanFailure(
    scan,
    `目标会话 ${escapeControlChars(ref.sessionId)}（${target.displayName}）`,
    '增量判定是否偏多无法确认——先确认该文件可读再重试',
  );
  if (scanFailure) diagnostics?.push(scanFailure);
  return scan;
}

/** 链上/复用配对后，提示目标会话同文本轮次里未携带的来源过程事件（与 `--from` 口径一致） */
function warnPairedMissingEvents(
  sourceTurns: UnifiedTurn[],
  targetTurns: UnifiedTurn[],
  targetRef: SessionRef,
  target: ProviderAdapter,
  sourceId: string,
  diagnostics?: string[],
): { pairedTurnsMissingEvents?: number } {
  const missingEvents = countPairedTurnsMissingEvents(sourceTurns, targetTurns, target);
  if (missingEvents > 0) {
    diagnostics?.push(
      `目标会话 ${escapeControlChars(targetRef.sessionId)}（${target.displayName}）已有 ${missingEvents} 轮与来源同文本的回复，` +
        `但缺少来源里的过程事件（思考 / 过程文本 / 工具调用等）：这些轮次按文本对齐被判为「已包含」，对应过程事件不会写进目标` +
        `；需要完整过程记录时可用 watch prompt ${escapeControlChars(sourceId)} --profile full 查看来源原文`,
    );
  }
  // 与上面那句警告同一处取数
  return missingEvents > 0 ? { pairedTurnsMissingEvents: missingEvents } : {};
}

/**
 * 只读解析「把 sourceId 转入 providerId」会落到哪个目标会话、需要写多少轮。
 * 决策顺序与旧实现一致：属主即目标（resume）→ 链上配对 → 内容复用 → 新建。
 */
async function planOpenInProvider(
  sourceId: string,
  providerId: string,
  mapping: Store | null,
  diagnostics?: string[],
): Promise<PlannedOpen> {
  // `resolveById` 内部也会归一，但这条路径的报错要回显 `sourceId`（「未找到来源会话: …」）、
  // 还要拿它去查 `describeChainIdMisuse()`，都得是省掉首尾空白的那个值
  sourceId = trimUserKey(sourceId);
  // 先校验目标 provider：拼错时再怎么说「未找到会话」都跑偏了，
  // 用户会去查会话 id，而不是回头看 --to 的拼写。
  const target = getAdapter(providerId);
  if (!target) return { ok: false, error: unknownProviderMessage(providerId) };
  // 反查失败原因只在「真的没找到」时报；命中了就别拿别家存储的毛病打扰用户。
  // 但**映射侧**的毛病是另一回事：映射读 / 刷新 / 写入失败说明本地库与原生存储已经不同步，
  // 命中也照样要披露（以前整块随 `lookup` 丢掉，用户只能感觉到「越用越慢」）
  const lookup: string[] = [];
  const mappingNotes: string[] = [];
  const hitNotes: string[] = [];
  const misses: LookupMiss[] = [];
  const source = await resolveById(sourceId, undefined, mapping, undefined, lookup, misses, mappingNotes, hitNotes);
  if (!source) {
    const detail = lookup.length ? `（${lookup.join('；')}）` : '';
    // 与 openSession 同理：这条路径也会被链 id 撞上（`open <链 id> --to codex`）
    const chainUse = mapping ? mapping.describeChainIdMisuse(sourceId) : null;
    // 来源那家按 id 命中了文件却读不出来（或压根没查全）时，「未找到来源会话…请确认 id 正确」
    // 是错的第一句：id 往往是对的，要修的是那个文件 / 那个目录
    const headline = lookupMissHeadline('来源会话', sourceId, misses);
    if (headline) {
      // 与 openSession 同口径：misses 之外的反查诊断（映射侧、裸 Error）也要带出
      const extraParts = lookupWithoutMissDuplicates(lookup, misses);
      const extra = extraParts.length ? `（${extraParts.join('；')}）` : '';
      return {
        ok: false,
        error: `${chainUse ? `${chainUse}；` : ''}${headline}${extra}；本次未写入任何内容`,
        ...(misses.length ? { lookupMisses: misses } : {}),
      };
    }
    // 这是**来源**那一侧：命令还给了 --to <provider>，只说「未找到会话」看不出是哪一侧没找到，
    // 更看不出这次有没有已经往目标写进去（决策顺序里来源先解析，所以确实什么都没写）
    const typo = idTypoHint(mapping, sourceId);
    const indexed = await indexedElsewhereHint(mapping, sourceId);
    return {
      ok: false,
      error: `${chainUse ? `${chainUse}；` : ''}未找到来源会话: ${escapeControlChars(sourceId)}${detail}。${typo ? `${typo}。` : ''}${indexed ? `${indexed}。` : ''}请确认 id 正确且该会话属于已安装登录的 CLI；${LOOKUP_NEXT_STEP}。本次未写入任何内容`,
    };
  }
  // 来源命中了：映射侧与命中适配器自身的降级问题仍要进本次诊断（`--check` 与执行都会带出）。
  // 没命中时它们已经在 `lookup` 里拼进错误，不重复加；别家反查失败的原因有意不带出。
  for (const note of [...hitNotes, ...mappingNotes]) diagnostics?.push(note);
  const cwd = source.found.ref.cwd;
  // 预检与写入都用这个目录：它不在了要提前说，别等用户照着一句必失败的 cd 去执行
  const cwdInspection = await sessionCwdInspection(cwd);
  if (cwdInspection.note) diagnostics?.push(cwdInspection.note);
  const sourceRef = source.found.ref;
  const sourceProvider = source.adapter.id;
  // 来源快照基线必须在**任何内容读取之前**取：来源侧没有 TOCTOU 守卫，规划期间用户在原生 CLI
  // 里继续说话、或另一条命令正在追加时，新增轮次既不会转过去、也检测不到。以前这句在
  // `planOpenInProvider` 返回之后才取（规划里已经 parse 过来源），把追加后的状态当成了基线，
  // 写完后比对永远相同；`--from` 那条路径一直是 parse 之前取（见本文件 srcSnapshot 处）。
  const sourceSnapshot = await snapshotSourceState(sourceRef.filePath);
  const base = {
    ok: true as const,
    adapter: target,
    sourceRef,
    sourceProvider,
    cwd,
    sourceSnapshot,
    ...(cwdInspection.probe.state !== 'ok' ? { cwdState: cwdInspection.probe } : {}),
  };

  // 属主即目标：无需转化，直接 resume
  if (sourceProvider === providerId) {
    // 这条快路径要 resume 的就是来源会话自己，可它以前既不解析也不披露：同一条会话改用
    // `open <id>` 单独打开时明明会说「有 N 次工具调用没有结果」，带上 `--to <同一个 provider>`
    // 就变成一句「来源即目标，直接恢复原会话」——用户从 `--check` 到执行都拿不到任何线索。
    // `diagnostics` 同时喂给预检与写入，所以 `--check` 也会提前说。
    let resumeUnreadable: string | null = null;
    let resumeCompressed: 'intact' | 'empty' | null = null;
    let resumeTargetUnfinished: TargetUnfinishedField = {};
    let resumeContext: ContextDisclosuresField = {};
    let resumeEmpty: EmptySessionsField = {};
    let resumeBadLines: UnparsableLinesField = {};
    try {
      const ownTurns = await source.adapter.parse(sourceRef);
      // 上下文完整性（被转入后台 / Pi context_edit / Codex compacted）是整份日志的差异，
      // 单开 `open <id>` 会披露，这条「来源即目标」的快路径同样不能省——resume 的就是它。
      const ownContext = findContextDisclosure(ownTurns);
      if (ownContext) diagnostics?.push(ownContext.summary);
      resumeContext = contextDisclosuresField(null, ownTurns);
      // 这条快路径要 resume 的就是来源会话自己：0 轮时同样探一次，否则一条 0 字节的会话
      // 会得到「来源即目标，直接恢复原会话」而没有任何「内容已丢失」的说明
      if (ownTurns.length === 0) {
        const empty = await zeroByteSessionReason(sourceRef);
        resumeEmpty = emptySessionsField(null, empty ? 'zero-byte' : 'zero-turns');
        if (empty) {
          diagnostics?.push(
            `目标会话 ${escapeControlChars(sourceRef.sessionId)}（${target.displayName}）的${empty}；` +
              `这次要 resume 的就是它，历史内容已经没有了——如果它本该有内容，先从备份恢复这个文件再重试（Watch 不会替你重建历史）`,
          );
        } else {
          // 与 `open <id>` 单独打开同一档：可读、parse 成功却 0 轮，可能刚建出来，也可能内容已被清空
          // 或末尾损坏；显式扫一次坏行后再分档。`--check` 也吃这份 diagnostics，预检会提前说。
          const ownZeroScan = await scanSourceBadLines(sourceRef, source.adapter);
          resumeBadLines = unparsableLinesField(null, ownZeroScan);
          const ownZeroProblem =
            ownZeroScan.count === 0 && !ownZeroScan.error ? await probeZeroTurnProblem(source.adapter, sourceRef) : null;
          diagnostics?.push(
            `目标会话 ${escapeControlChars(sourceRef.sessionId)}（${target.displayName}）解析出 0 轮（没有可继续的对话）：` +
              describeZeroTurnReason(
                ownZeroScan,
                ownZeroProblem ?? '可能是刚建出来的空会话，也可能内容已被清空',
                ownZeroScan.error
                  ? ''
                  : `这次要 resume 的就是它——如果它本该有历史，先在 ${target.displayName} 里打开它确认，或从备份恢复该文件（Watch 不会替你重建历史）`,
              ),
          );
        }
      }
      warnResumeTargetUnfinished(ownTurns, `目标会话 ${escapeControlChars(sourceRef.sessionId)}（${target.displayName}）`, 0, (msg) =>
        diagnostics?.push(msg),
      );
      resumeTargetUnfinished = targetUnfinishedField(ownTurns, 0);
    } catch (error) {
      // 解析不了不等于没问题：这次 resume 落在这条会话上，至少要说明「没能确认」。
      // 原因同时进计划：notes 的「直接恢复原会话」要按它改口，否则执行与 --check 都在
      // 一次读不出内容的 resume 上面写「正常恢复」。只剩压缩副本时是例外——原生的
      // resume 可能把它重新展开，`describePlan()` 按副本形态另说，不写「执行会失败」。
      const detail = await describeParseFailure(sourceRef.filePath, error);
      resumeUnreadable = detail.reason;
      if (detail.compressed) resumeCompressed = detail.compressed;
      diagnostics?.push(
        `目标会话 ${escapeControlChars(sourceRef.sessionId)}（${target.displayName}）读取失败：${detail.reason}；` +
          `无法确认它是否停在做了一半的一轮上（这次要 resume 的就是它）`,
      );
    }
    return {
      ...base,
      plan: {
        kind: 'resume',
        targetRef: sourceRef,
        turns: [],
        merged: 0,
        snapshot: null,
        ...(resumeUnreadable ? { resumeUnreadable } : {}),
        ...(resumeCompressed ? { resumeCompressed } : {}),
        ...resumeTargetUnfinished,
        ...resumeContext,
        ...resumeEmpty,
        ...resumeBadLines,
      },
    };
  }

  let turns: UnifiedTurn[];
  try {
    turns = await source.adapter.parse(sourceRef);
  } catch (error) {
    // 解析不了来源就没有可转入的内容；按错误返回，别让异常穿透到 openInProvider 的调用方。
    // 「文件已不存在」与「只剩压缩副本」分开说：后者让原生重新展开就能重试，不是重建。
    const detail = await describeParseFailure(sourceRef.filePath, error);
    return {
      ok: false,
      error:
        `来源会话 ${escapeControlChars(sourceId)} 读取失败：${detail.reason}；本次未写入任何内容` +
        (detail.next ? `——${detail.next}` : ''),
    };
  }
  // 来源上下文的差异属于整份日志：复用目标时不能让 diffTurns 把披露一起裁掉。
  const contextDisclosure = findContextDisclosure(turns);
  if (contextDisclosure) diagnostics?.push(contextDisclosure.summary);
  // parse 跳过坏行不会报错，round-trip 也比的是解析结果：不扫一遍就会把「少了几轮」当完整转入
  const badSourceScan = await scanSourceBadLines(sourceRef, source.adapter);
  if (badSourceScan.count > 0) {
    diagnostics?.push(
      `来源会话 ${escapeControlChars(sourceId)} 有 ${badSourceScan.count} 行无法解析（截断或损坏），已跳过；转入内容可能不完整`,
    );
  }
  const badSourceScanFailure = describeBadLinesScanFailure(
    badSourceScan,
    `来源会话 ${escapeControlChars(sourceId)}`,
    '转入内容是否完整无法确认——先确认该文件可读再重试',
  );
  if (badSourceScanFailure) diagnostics?.push(badSourceScanFailure);
  const outgoing = dedupeCallEvents(turns);
  // 来源停在做了一半的工具调用上：转入后目标会话在那一轮同样不完整，预检与写入都要说
  warnUnfinishedTurns(
    turns,
    `来源会话 ${escapeControlChars(sourceId)}（${source.adapter.displayName}）`,
    (msg) => diagnostics?.push(msg),
  );
  const unfinished = sourceUnfinishedField(turns);
  if (outgoing.length === 0) {
    // 0 字节来源在这句话里曾是同一句「没有可转入的内容」：看不出内容已经丢了，也不说这次
    // 到底有没有写入（确实是零写入，但必须说出来），更不给下一步——而 handoff 那边的同一种
    // 状态从 284 轮起已经会说「0 字节，内容已丢失」+ 两条可照抄的路径。
    const empty = await zeroByteSessionReason(sourceRef);
    // 坏行已经扫过（`sourceBadScan`）：0 轮时复用那份结果，既拿到坏行计数也不重复扫描。
    // 扫描干净时再问一次适配器反证（Pi 内容可能都在旁支上 / Codex 只剩压缩记录）。
    const zeroProblem =
      badSourceScan.count === 0 && !badSourceScan.error ? await probeZeroTurnProblem(source.adapter, sourceRef) : null;
    const zeroReason = describeZeroTurnReason(
      badSourceScan,
      zeroProblem ?? '可能是刚建出来的空会话，也可能内容已被清空',
    );
    const lead = empty
      ? `来源会话 ${escapeControlChars(sourceId)}（${source.adapter.displayName}）的${empty}；没有可转入的内容（0 轮）。` +
        `本次未写入任何内容——如果这条会话本该有内容，先从备份恢复该文件（Watch 不会替你重建历史）再重试`
      : `来源会话 ${escapeControlChars(sourceId)}（${source.adapter.displayName}）没有可转入的内容（0 轮）：` +
        `${zeroReason}；本次未写入任何内容——` +
        `如果这条会话本该有历史，先在 ${source.adapter.displayName} 里打开它确认，或从备份恢复该文件（Watch 不会替你重建历史）再重试`;
    return {
      ok: false,
      // 与 lead 同一处判定：脚本不必解析这段中文才知道「失败是因为来源是空的」
      ...emptySessionsField(empty ? 'zero-byte' : 'zero-turns', null),
      ...unparsableLinesField(badSourceScan, null),
      error:
        // 「请先另起一条链」在还没有链、或链尾不是这条 0 轮会话时都是错的下一步：
        // `watch new` 自己会建默认链，只有链尾正卡在这条 0 轮会话时才会撞上同一句拒绝（实测）
        `${lead}。要从零在 ${target.displayName} 侧开新会话，直接 watch new ${providerId} 即可（本目录还没有链时会先建一条）；` +
        `若当前链的链尾正是这条 0 轮会话，先 watch chain new <新名字> 再 watch new ${providerId}；` +
        `若 ${target.displayName} 侧已有会话，可用 watch adopt ${providerId} --session <会话 id> 接进来`,
    };
  }

  // 决策 1：来源在链上 → 回链上另一侧配对会话并并入增量；
  // 但目标 provider 的链上「最新配对」不一定对应该输入（同链会分叉出多条线），
  // 必须先做内容校验：配对确实承接了来源主要内容（缺失<一半）才落回，否则退到内容匹配。
  // 本地库读失败（锁 / I/O / 结构损坏）在这里**故意不 catch**：链配对是规划的一部分，
  // 读不出来就 fail closed（命令级 catch 会经 describeStoreErrorReason 翻成中文 + ok:false），
  // 不能退到内容匹配/新建——那可能在链上已有配对时多出一个重复会话。
  // `tests/cli-partial-schema-crash.test.ts` 固定了这条契约（坏库下 open --to 必须失败）。
  let chainPaired = mapping ? findChainPaired(mapping, sourceProvider, sourceId, providerId, cwd) : null;
  // 链上配对记录里的压缩副本可能已被原生重新展开：继续按 `.zst` 读会失败并退回内容匹配 /
  // 新建，把一条实际可用的配对会话丢掉。按明文沿用；open 不写链记录，记录本身仍是旧路径。
  if (chainPaired) {
    const expandedPairedPath = await expandedCompressedSibling(chainPaired.filePath);
    if (expandedPairedPath) {
      const recordedPairedPath = chainPaired.filePath;
      chainPaired = { ...chainPaired, filePath: expandedPairedPath };
      diagnostics?.push(
        `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 的记录原本指向压缩副本 ${escapeControlChars(recordedPairedPath)}，` +
          `它已不在、同名明文会话已重新展开（${escapeControlChars(expandedPairedPath)}）：本次按明文沿用；open 不写链记录，记录仍指向旧路径`,
      );
    }
  }
  // 与下面每一句「本次不沿用」同一处赋值：落到内容匹配 / 新建时随 plan 一起公开
  let chainPairSkipped: ChainPairSkipped | null = null;
  if (chainPaired) {
    let pairTurns: UnifiedTurn[] | null = null;
    // 写前指纹先于 parse（与 --from 目标侧同一规则）：期间外部追加的内容会进快照，
    // 而按旧内容算出的 delta 会重复追加，守卫却看不出差异
    let pairDigest: FileDigest | null = null;
    // 共享容器的按 id 反查必须在 parse / 复用之前（第 655 轮）：`parse` 读的是链记录里的
    // 库文件路径，而写路径写的是**当前**容器。记录绑在另一个库时（换过 WATCH_OPENCODE_DB），
    // 旧实现能 parse 出内容、按同一条会话复用，消息却写进当前库——session 行不存在，全是
    // 孤儿消息，还报成功并给出打不开的 resume。missing / unknown 都在这里提前拦下。
    const pairSharedProbe = await probeSharedContainerSession(target, chainPaired);
    let sharedPairUnusable = false;
    if (pairSharedProbe?.state === 'missing') {
      sharedPairUnusable = true;
      chainPairSkipped = { sessionId: chainPaired.sessionId, reason: 'gone' };
      const pairStorePresence = await sessionFilePresence(chainPaired.filePath);
      const storeDetail = pairStorePresence.state === 'missing'
        ? `共享存储文件 ${escapeControlChars(chainPaired.filePath)} 已不存在`
        : `共享存储文件 ${escapeControlChars(chainPaired.filePath)} 还在，但这条会话不在了`;
      diagnostics?.push(
        `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 在 ${target.displayName} 的共享存储里已查不到（${storeDetail}，可能已在原生里删除）：` +
          `本次不沿用，改用内容匹配或新建——链绑定仍指向它，本次改用内容匹配或新建不会改动链记录，之后的 switch 会按「已查不到」处理并改指新会话；` +
          `需要换一条会话请用 watch adopt ${target.id} --session <另一个会话 id> 换绑，或用 watch chain new <新名字> 另起一条链`,
      );
    } else if (pairSharedProbe?.state === 'unknown') {
      sharedPairUnusable = true;
      chainPairSkipped = { sessionId: chainPaired.sessionId, reason: 'unconfirmed' };
      diagnostics?.push(
        `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 无法确认是否还在 ${target.displayName} 的共享存储里：${escapeControlChars(pairSharedProbe.reason)}；` +
          `本次不沿用，改用内容匹配或新建——链绑定仍指向它，本次改用内容匹配或新建不会改动链记录，之后的 switch 会按「无法确认」处理；` +
          `先换回原来的库或修好该存储（权限、路径或库状态）再试，或 watch adopt ${target.id} --session <另一个会话 id> 换绑，或用 watch chain new <新名字> 另起一条链`,
      );
    }
    // 0 字节的配对目标 parse 会返回 0 轮，delta 等于全部来源轮次，于是静默落进内容复用/新建：
    // 用户只看到「已转入新会话」，不知道链上原本那一条的历史已经没了、链绑定仍指向它。
    const pairedEmpty = sharedPairUnusable ? null : await zeroByteSessionReason(chainPaired);
    if (pairedEmpty) {
      chainPairSkipped = { sessionId: chainPaired.sessionId, reason: 'zero-byte' };
      diagnostics?.push(
        `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 的${pairedEmpty}；这次不沿用这条空会话（改用内容匹配或新建），` +
          `但链绑定仍指向它——若它本该有内容，先从备份恢复该文件，否则之后的 switch 还会落回这条空会话；也可 watch adopt ${target.id} --session <另一个会话 id> 换绑，或用 watch chain new <新名字> 另起一条链`,
      );
    } else if (!sharedPairUnusable) {
      try {
        pairDigest = (await target.contentFingerprint?.(chainPaired)) ?? null;
        pairTurns = await target.parse(chainPaired);
      } catch (error) {
        // 链上配对会话的文件可能已被删掉、截断或只剩压缩副本（doctor 的 brokenTips 报的正是
        // 这几种）：退回内容匹配 / 新建，并把原因写进 notes，而不是让整个转入抛出去。
        // 原因按 errno 说清楚：权限问题会被「已不存在」引去白换一次绑定；压缩副本又相反，
        // 它还在、只是本版不读，必须说「让原生展开」而不是让人重建历史。
        const copy = compressedCopy(await sessionFilePresence(chainPaired.filePath));
        chainPairSkipped = {
          sessionId: chainPaired.sessionId,
          reason: copy?.kind === 'intact' ? 'compressed' : copy ? 'compressed-empty' : 'unreadable',
        };
        // 与 pairedEmpty 同理：本次改用内容匹配或新建，但 open 不写链记录，链仍指向这条
        // 不可用的会话，下一次 switch 会再次撞上。完好压缩副本除外——重新展开后同一会话可复用。
        const chainStillBound = copy?.kind === 'intact'
          ? ''
          : `；链绑定仍指向${copy ? '这条 0 字节副本' : '它'}——本次改用内容匹配或新建不会改动链记录，之后的 switch 仍会落回这条会话；` +
            `${copy ? '从备份恢复后再试' : '先按上面的原因处理后再试'}，或 watch adopt ${target.id} --session <另一个会话 id> 换绑，或用 watch chain new <新名字> 另起一条链`;
        diagnostics?.push(
          `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 本次不沿用：${
            copy?.note ?? describeSessionReadFailure(chainPaired.filePath, error)
          }（改用内容匹配或新建）${chainStillBound}`,
        );
      }
    }
    if (pairTurns) {
      const delta = dedupeCallEvents(diffTurns(turns, pairTurns));
      if (delta.length < turns.length / 2) {
        const pairBadLines = await warnTargetBadLines(chainPaired, target, diagnostics);
        const pairMissing = warnPairedMissingEvents(turns, pairTurns, chainPaired, target, sourceId, diagnostics);
        // 复用后 resume 的就是这条会话：它自己的断点要披露，与来源那一侧分开说
        warnResumeTargetUnfinished(
          pairTurns,
          `目标会话 ${escapeControlChars(chainPaired.sessionId)}（${target.displayName}）`,
          delta.length,
          (msg) => diagnostics?.push(msg),
        );
        const pairContext = findContextDisclosure(pairTurns);
        if (pairContext) diagnostics?.push(pairContext.summary);
        return {
          ...base,
          plan: {
            kind: 'chain',
            targetRef: chainPaired,
            turns: delta,
            merged: delta.length,
            snapshot: pairDigest,
            ...unparsableLinesField(badSourceScan, pairBadLines),
            ...unfinished,
            ...targetUnfinishedField(pairTurns, delta.length),
            ...contextDisclosuresField(turns, pairTurns),
            ...pairMissing,
            note:
              delta.length === 0
                ? `回到链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)}，无需并入`
                : `已把 ${source.adapter.displayName} 的新增 ${delta.length} 轮并入链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)}`,
          },
        };
      }
      chainPairSkipped = { sessionId: chainPaired.sessionId, reason: pairTurns.length === 0 ? 'zero-turns' : 'diverged' };
      if (pairTurns.length > 0) {
        // 配对会话有内容，却缺少来源一半或更多的轮次：内容校验不通过，落进内容匹配或新建。
        // 以前这一档一个字都不说——来源在上次交接后又写了很多时最常见，结果是 `已转入新会话`，
        // 用户不知道链上那条会话被跳过了、项目里多出一份与它部分重复的会话。
        diagnostics?.push(
          `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 缺少来源 ${turns.length} 轮里的 ${delta.length} 轮（达到一半），` +
            `本次不按同一条线沿用，改用内容匹配或新建——来源在上次交接之后又写了很多，或这条链上分叉出了另一条线时都会这样；` +
            `若没有别的会话可复用，本次会新建一份，${target.displayName} 侧可能因此多出一份与它部分重复的会话。` +
            `链绑定仍指向它，之后的 switch 仍会落回那条会话；要把这些内容并进它，用 watch open ${escapeControlChars(chainPaired.sessionId)} --from ${escapeControlChars(sourceId)}`,
        );
      }
      if (pairTurns.length === 0) {
        // 共享容器的存在性在 parse 之前已反查（missing / unknown 走上面的提前分支）；
        // 走到这里的是「会话在、只是没有对话」或逐会话文件的空文件——文件在、parse 也成功，
        // 却解析不出任何对话（只剩 rollout 头 / 内容被清空）：决策 1 的内容校验必然不通过，
        // 静默退到内容匹配或新建。链绑定仍指向这条空会话，下一次 switch 会再次撞上——
        // 与 0 字节副本同一类，不能当作「正常换用」。
        // parse 跳过坏行不会报错：不扫一遍就会把「文件被截断」讲成「本来就没有对话」。
        const pairBadScan = await scanUnparsableJsonLines(chainPaired.filePath, { allowMissing: false });
        const pairZeroFacts =
          pairBadScan.count > 0
            ? `文件里有 ${pairBadScan.count} 行无法解析（截断或损坏），内容可能是被截断而不只是「本来就没有对话」`
            : describeBadLinesScanFailure(
                  pairBadScan,
                  `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)}`,
                  '内容是否被截断无法确认——先确认该文件可读再重试',
                ) ?? '文件在，但没有可复用的对话';
        diagnostics?.push(
          `链上 ${target.displayName} 会话 ${escapeControlChars(chainPaired.sessionId)} 解析出 0 轮（${pairZeroFacts}）；本次不沿用，改用内容匹配或新建——` +
            `链绑定仍指向它，本次改用内容匹配或新建不会改动链记录，之后的 switch 仍会落回这条会话；` +
            `可先在 ${target.displayName} 里继续它确认是否可用，或 watch adopt ${target.id} --session <另一个会话 id> 换绑，或用 watch chain new <新名字> 另起一条链`,
        );
      }
    }
  }

  // 决策 2：游离会话 → 内容匹配复用「包含来源主要部分」的既有目标会话；
  // 取缺失最少且更新时间最新的候选，完全包含直接开回来，部分缺失补增量，找不到才新建。
  let reuse: SessionRef | undefined;
  let reuseMissing = Infinity;
  let reuseAt = -1;
  let parseFailed = 0;
  // 撞上 listSessionsCap 时枚举到的只是「最近 N 个」：更早的会话根本没参与复用匹配，
  // 复用失败不等于「确实没有可复用的」，而后果是多出一份重复会话
  let scanCappedAt = 0;
  // 与下面各条 diagnostics 一一对应的结构化原因：新建时随 plan 一起公开
  const reuseScanGaps: ReuseScanGap[] = [];
  const unreadableCandidates: string[] = [];
  if (typeof target.listSessions === 'function') {
    try {
      const sessions = await target.listSessions(cwd);
      const cap = target.listSessionsCap;
      if (cap !== undefined && sessions.length >= cap) scanCappedAt = cap;
      for (const s of sessions) {
        let destTurns: UnifiedTurn[];
        try {
          destTurns = await target.parse(s.ref);
        } catch (error) {
          parseFailed += 1;
          // 列目录到解析之间被删掉算正常（这条本来也无法复用）；其余读不出来要记原因：
          // 只报「N 个解析失败」会被读成「候选都不匹配」，实际可能是权限问题
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            unreadableCandidates.push(`${escapeControlChars(s.ref.sessionId)}：${describeSessionReadFailure(s.ref.filePath, error)}`);
          }
          continue;
        }
        const missing = diffTurns(turns, destTurns);
        // 缺失少于来源一半才认为同源；多个候选时取缺失最少、更新最新者
        if (
          missing.length < turns.length / 2 &&
          (missing.length < reuseMissing || (missing.length === reuseMissing && s.updatedAt > reuseAt))
        ) {
          reuse = s.ref;
          reuseMissing = missing.length;
          reuseAt = s.updatedAt;
        }
      }
    } catch (error) {
      // 扫不动只能新建：会多出一份会话，必须说明原因，而不是让用户以为 「本该复用却新建」
      reuseScanGaps.push('list-failed');
      diagnostics?.push(
        `目标 ${target.displayName} 会话列表读取失败，未能复用既有会话（将新建）：${describePathReadFailureReason(error)}`,
      );
    }
    if (parseFailed > 0) {
      reuseScanGaps.push('candidates-unreadable');
      const detail =
        unreadableCandidates.length > 0
          ? `（读不出来的：${unreadableCandidates[0]}${
              unreadableCandidates.length > 1 ? ` 等 ${unreadableCandidates.length} 个` : ''
            }）`
          : '';
      diagnostics?.push(
        `目标 ${target.displayName} 有 ${parseFailed} 个候选会话解析失败，未参与复用匹配${detail}`,
      );
    }
  }
  if (reuse) {
    // 写前指纹先于 parse：两者之间被外部追加时，快照会含新内容而 destinationTurns 是旧的，
    // delta 会重复追加且 assertTargetUnchanged 放行
    const snapshot = (await target.contentFingerprint?.(reuse)) ?? null;
    let destinationTurns: UnifiedTurn[];
    try {
      // 扫描时刚解析成功过；这里再读失败说明文件正被并发改写（半截写入 / 被删），
      // 不能悄悄退成新建（会多出一份重复会话），按错误返回让用户重试
      destinationTurns = await target.parse(reuse);
    } catch (error) {
      // 扫描时刚 parse 成功、这里再读失败：原因同样要分档——原文件被删与被压缩
      // 答案不同，后者让原生重新展开即可重试，不能说成「文件已不存在」引去重建。
      const detail = await describeParseFailure(reuse.filePath, error);
      return {
        ok: false,
        error:
          `目标会话 ${escapeControlChars(reuse.sessionId)} 在写入前读取失败，本次未写入任何内容：${detail.reason}` +
          (detail.next ? `——${detail.next}` : ''),
      };
    }
    const reuseBadLines = await warnTargetBadLines(reuse, target, diagnostics);
    const reuseMissingEvents = warnPairedMissingEvents(turns, destinationTurns, reuse, target, sourceId, diagnostics);
    const delta = dedupeCallEvents(diffTurns(turns, destinationTurns));
    // 复用后 resume 的就是这条会话：目标自己的上下文差异（OpenCode 回退标记等）不属于增量，
    // 零增量时同样要说，否则「内容已全部包含」会成为唯一结论；与来源同文时只留一条。
    const reuseContext = findContextDisclosure(destinationTurns);
    if (reuseContext && !(diagnostics ?? []).includes(reuseContext.summary)) diagnostics?.push(reuseContext.summary);
    // 复用后 resume 的就是这条会话：它自己的断点要披露，与来源那一侧分开说
    warnResumeTargetUnfinished(destinationTurns, `目标会话 ${escapeControlChars(reuse.sessionId)}（${target.displayName}）`, delta.length, (msg) =>
      diagnostics?.push(msg),
    );
    return {
      ...base,
      plan: {
        kind: 'reuse',
        targetRef: reuse,
        turns: delta,
        merged: delta.length,
        snapshot,
        ...(chainPairSkipped ? { chainPairSkipped } : {}),
        ...unparsableLinesField(badSourceScan, reuseBadLines),
        ...unfinished,
        ...targetUnfinishedField(destinationTurns, delta.length),
        ...contextDisclosuresField(turns, destinationTurns),
        ...reuseMissingEvents,
        note:
          delta.length === 0
            ? `已在 ${target.displayName} 找到包含全部内容的既有会话 ${escapeControlChars(reuse.sessionId)}，直接打开，无需新建`
            : `已把 ${source.adapter.displayName} 的新增 ${delta.length} 轮并入既有 ${target.displayName} 会话 ${escapeControlChars(reuse.sessionId)}`,
      },
    };
  }
  // 只在本轮真的会新建时披露：已经复用成功说明上限不影响结论，多喊一句就是假警。
  // 文案要说清「不是没有」，以及后果（多一份会话）——否则「新建」看起来像正常决策。
  if (scanCappedAt > 0) {
    reuseScanGaps.push('capped');
    diagnostics?.push(
      `${target.displayName} 在 ${escapeControlChars(cwd)} 的会话已达列表上限 ${scanCappedAt} 个，本次只在最近 ${scanCappedAt} 个里找可复用的既有会话` +
        `（更早的会话没参与匹配，无法确认其中是否已有能承接这些内容的会话）；本次将新建一份，项目里可能因此多出一份重复会话——` +
        `若记得那条会话，可用 watch open <它的会话 id> 直接打开，或先在原生 CLI 里确认后再决定是否删掉这一份`,
    );
  }
  // 同一处后果还有另一半：这一档的会话文件不属于任何目录，`listSessions` 只能跳过它们，
  // 复用扫描根本看不到。与「撞列表上限」同一类（本次要多建一份重复会话），那一档已披露，
  // 这一档以前一个字都不说。
  const hiddenCandidates = unattributablePickWarning(
    await collectUnattributable([target]),
    '目标会话的复用匹配',
    '目标这一侧可能因此多出一份重复会话，而被跳过的那条文件里可能正有能承接这些内容的会话',
  );
  if (hiddenCandidates) {
    reuseScanGaps.push('unattributable');
    diagnostics?.push(hiddenCandidates);
  }
  return {
    ...base,
    plan: {
      kind: 'new',
      turns: outgoing,
      merged: outgoing.length,
      snapshot: null,
      ...(reuseScanGaps.length ? { reuseScanGaps } : {}),
      ...(chainPairSkipped ? { chainPairSkipped } : {}),
      ...unparsableLinesField(badSourceScan, null),
      ...unfinished,
      ...contextDisclosuresField(turns, null),
      note: `已把 ${source.adapter.displayName} 的 ${outgoing.length} 轮内容转入 ${target.displayName} 新会话`,
    },
  };
}

/** 写入前的目标级保护：preflight（Codex 会查原生 writer 锁）+ 协作写锁 + TOCTOU 指纹比对 */
async function guardedImport(
  adapter: ProviderAdapter,
  ref: SessionRef | undefined,
  snapshot: FileDigest | null,
  turns: UnifiedTurn[],
  cwd: string,
  warnings: string[],
): Promise<SessionRef> {
  await adapter.preflight?.({ ref, cwd });
  // 协作锁：若供应商支持，写入期间独占原生 writer 锁，把竞态窗口收窄为原子取锁
  const lock = ref ? await adapter.acquireWriteLock?.({ ref }) : undefined;
  // 锁路径准备失败等可修故障：降级为只探测，但必须披露（与 switch 同一口径）
  if (lock?.warning) warnings.push(lock.warning);
  const guard = lock?.guard;
  try {
    if (ref) await assertTargetUnchanged(adapter, ref, snapshot, '转入');
    return await adapter.importTurns(turns, cwd, ref, { onWarning: (message) => warnings.push(message) });
  } finally {
    await guard?.release();
  }
}

/**
 * 把来源会话内容直接转入指定 provider 的会话，返回可 resume 命令。
 * 桌面端点非属主 agent 卡时使用：属性即目标时等价 openSession 快路径，不做转化。
 * 不抛异常，失败以 { ok:false, error } 返回。
 */
export async function openInProvider(
  sourceId: string,
  providerId: string,
  store?: Store | null,
): Promise<OpenSessionResult> {
  const diagnostics: string[] = [];
  const mapping = store ?? openMappingDb(diagnostics);
  const planned = await planOpenInProvider(sourceId, providerId, mapping, diagnostics);
  if (!planned.ok) return { ...planned, error: attachDiagnostics(planned.error, diagnostics) };
  // 校验实际选中的恢复目标；来源只读转入合法新目标时不按来源 ID 拒绝。
  const plannedRef = planned.plan.targetRef;
  const commandProblem = plannedRef ? sessionIdCommandProblem(plannedRef.sessionId) : null;
  if (plannedRef && commandProblem) {
    return {
      ok: false,
      error: attachDiagnostics(uncommandableTargetMessage(plannedRef, commandProblem, providerId), diagnostics),
      ...(diagnostics.length ? { warnings: diagnostics } : {}),
    };
  }
  const { adapter: target, sourceRef, sourceProvider, cwd, plan, sourceSnapshot: srcSnapshot, cwdState } = planned;
  // 来源快照的基线在 `planOpenInProvider` 读取来源之前就取好了（见那里的注释）：
  // 这里只负责写完之后再比一次，期间（含规划阶段）被追加的话都能报出来
  let planDrift: SourceDriftFields = {};
  let recreated: TargetRecreatedField = {};

  const cliBlock = await newSessionCliBlock(target, plan);
  if (cliBlock) {
    return {
      ok: false,
      error: cliBlock.error,
      blocked: { code: cliBlock.code, hint: cliBlock.hint },
      ...(diagnostics.length ? { warnings: [...diagnostics] } : {}),
    };
  }

  if (plan.kind === 'resume') {
    const resumeCommand = target.resumeCommand(sourceRef);
    const cd = buildCd(cwd);
    diagnostics.push(...commandControlWarnings(cd, resumeCommand));
    // 归档来源也是只读事实：这条快路径给的 resume 命令在原生里找不到归档会话（归档不列、
    // resume 不恢复），不说的话用户会照着一条必然失败的命令去执行。
    const resumeArchived = isArchivedSessionPath(sourceRef.filePath);
    if (resumeArchived) diagnostics.push(describeArchivedSession(sourceRef));
    return {
      ok: true,
      provider: providerId,
      cwd,
      sessionId: sourceRef.sessionId,
      filePath: sourceRef.filePath,
      ...(resumeArchived ? { archived: true as const } : {}),
      ...(isCompressedSessionPath(sourceRef.filePath) ? { compressed: true as const } : {}),
      cd,
      resumeCommand,
      command: buildCommand(cd, resumeCommand),
      mergedTurns: 0,
      // 这条快路径什么都不写：目标 provider 就是来源。少了这句，文本模式只剩 cd 与 resume
      // 两行，看着与一次真的转入一样；而同一个操作的 --check 一直说「来源即目标，直接恢复原会话」
      // （describePlan），预检与执行对同一件事给出两套说法。mergedTurns:0 分不出
      // 「没有内容可并入」与「根本没走转入」
      notes: [describePlan(target, plan)],
      // 与 --check 同字段：脚本不必解析 notes 才知道这次没有转入
      plan: publicPlan(plan),
      ...(plan.unparsableLines ? { unparsableLines: plan.unparsableLines } : {}),
      ...(plan.targetUnfinished ? { targetUnfinished: plan.targetUnfinished } : {}),
      ...(plan.contextDisclosures ? { contextDisclosures: plan.contextDisclosures } : {}),
      ...(plan.emptySessions ? { emptySessions: plan.emptySessions } : {}),
      // 记录目录不可用时命令仍成功，但返回的 cd 会失败：与 openSession 同一字段
      ...(cwdState ? { cwdState } : {}),
      ...(mapping ? {} : { storeAvailable: false as const }),
      ...(diagnostics.length ? { warnings: [...diagnostics] } : {}),
    };
  }

  const notes: string[] = [];
  const warnings: string[] = [...diagnostics];
  try {
    const source = getAdapter(sourceProvider);
    let sourceUsage: TokenUsage | null = null;
    if (typeof source?.sessionUsage === 'function') {
      sourceUsage =
        (await source.sessionUsage(sourceRef).catch((error: unknown) => {
          warnings.push(
            `来源 ${source.displayName} 用量读取失败：${fileReadReason(error)}`,
          );
          return null;
        })) ?? null;
      if (sourceUsage) {
        notes.push(
          `来源 ${source.displayName} 用量 in=${sourceUsage.inputTokens} out=${sourceUsage.outputTokens}（已在对账中携带）`,
        );
      }
      // 视图投影（Pi 的叶路径）让这份用量只覆盖当前分支；与 `--to` 的来源侧同一句。
      const sourceOutsideView = await probeNativeRecordsOutsideView(source, sourceRef);
      if (sourceOutsideView) {
        warnings.push(
          `来源 ${source.displayName} 会话 ${escapeControlChars(sourceRef.sessionId)}：${sourceOutsideView.summary}`,
        );
      }
      // 坏行被跳过时这个合计数同样偏少：与 `--to` 的来源侧同一句
      if (source) {
        const badUsage = await usageBadLinesReason(
          source,
          sourceRef,
          `来源会话 ${escapeControlChars(sourceRef.sessionId)}（${source.displayName}）`,
        );
        if (badUsage) warnings.push(badUsage);
        const sidecar = await usageSidecarProblem(
          source,
          sourceRef,
          `来源会话 ${escapeControlChars(sourceRef.sessionId)}（${source.displayName}）`,
        );
        if (sidecar) warnings.push(sidecar);
      }
    }
    if (plan.turns.length > 0) {
      // 附件的原始数据不会进目标：与 `switch` / `--from` 共用一句，避免三处各写一套
      const attachmentLoss = describeAttachmentLoss(plan.turns, target);
      if (attachmentLoss) warnings.push(attachmentLoss);
      const bashControlLoss = describeBashControlLoss(plan.turns, target);
      if (bashControlLoss) warnings.push(bashControlLoss);
      const textLoss = describeTextEventLoss(plan.turns, target);
      if (textLoss) warnings.push(textLoss);
    }
    const newRef =
      plan.turns.length > 0 ? await guardedImport(target, plan.targetRef, plan.snapshot, plan.turns, cwd, warnings) : plan.targetRef;
    if (!newRef) {
      return {
        ok: false,
        error: '转入目标会话失败: 未获得可用的目标会话引用',
        ...(warnings.length ? { warnings } : {}),
      };
    }
    // provider 生成的新 ID 只有写入后才知道，它同样要能拼进恢复命令。此时目标会话已经写入，
    // 不能等到 resumeCommand 抛错再由外层报成普通「转入失败」——那会让用户以为没有发生任何写入。
    const newRefProblem = sessionIdCommandProblem(newRef.sessionId);
    if (newRefProblem) {
      return {
        ok: false,
        error: `目标会话已写入 ${escapeControlChars(newRef.sessionId)}，但没有生成恢复命令：${newRefProblem}；这次写入已经发生，本地映射未记录该会话`,
        ...(warnings.length ? { warnings } : {}),
      };
    }
    const failureLoss = describeToolFailureLoss(plan.turns, target);
    if (failureLoss) warnings.push(failureLoss);
    if (plan.turns.length > 0 && source?.timingNote) {
      notes.push(describeInferredTimeWrite(source.timingNote, plan.turns.length));
    }
    const vanished = plan.targetRef ? describeVanishedTarget(plan.targetRef, newRef, target.displayName) : null;
    if (vanished) {
      warnings.push(vanished);
      recreated = targetRecreatedField(plan.targetRef, newRef);
      notes.push(`已把 ${plan.merged} 轮新内容写入 ${target.displayName} 新会话 ${escapeControlChars(newRef.sessionId)}`);
    } else if (plan.note) {
      notes.push(plan.note);
    }
    // 真的转入了内容才谈得上「转过去的是哪一刻的」：resume 快路径在上面已经返回
    if (plan.turns.length > 0) {
      const change = await sourceChangeSince(sourceRef.filePath, srcSnapshot);
      planDrift = sourceDriftFields(change);
      const drift = await describeSourceChangedDuringHandoff(
        sourceRef.filePath,
        srcSnapshot,
        `${escapeControlChars(sourceRef.sessionId)}（${source?.displayName ?? sourceProvider}）`,
        '转入',
        change,
      );
      if (drift) warnings.push(drift);
    }
    // 共享存储文件（OpenCode）：不把整份库当成「这条会话的路径」记进映射——它只能
    // 证明库还在，证明不了这条会话还在，`recent` 还会把库的 mtime 当成会话时间。
    if (mapping && !target.sharedSessionFile) {
      try {
        mapping.rememberSessionLocation(providerId, newRef, Date.now());
      } catch (error) {
        // 与 resolveById 的两处写回一致：不影响这次转入，但本地库从此记不住这条新会话，
        // 下次仍要全盘扫描。不披露就只剩「慢」这一个症状
        warnings.push(
          `转入的 ${providerId} 会话 ${escapeControlChars(newRef.sessionId)} 未记入本地映射（${describeStoreErrorReason(error)}）；不影响本次打开，但下次 open 仍需重新全盘扫描`,
        );
      }
    }
    // 零增量复用既有目标时没有写入，归档目标不会在 guardedImport 被拒；但原生 resume
    // 不恢复归档会话，不能静默给出这条命令（与同家 resume 快路径同一披露）。
    const finalArchived = isArchivedSessionPath(newRef.filePath);
    if (finalArchived) warnings.push(describeArchivedSession(newRef));
    const resumeCommand = target.resumeCommand(newRef);
    const cd = buildCd(cwd);
    warnings.push(...commandControlWarnings(cd, resumeCommand));
    return {
      ok: true,
      provider: providerId,
      cwd,
      sessionId: newRef.sessionId,
      filePath: newRef.filePath,
      ...(finalArchived ? { archived: true as const } : {}),
      ...(isCompressedSessionPath(newRef.filePath) ? { compressed: true as const } : {}),
      cd,
      resumeCommand,
      command: buildCommand(cd, resumeCommand),
      mergedTurns: plan.merged,
      sourceUsage,
      notes,
      // 预检说「会落到哪」，执行也得说「落到了哪」：只有 notes 的话分不出复用既有会话与新建
      plan: publicPlan(plan),
      ...recreated,
      ...(plan.unparsableLines ? { unparsableLines: plan.unparsableLines } : {}),
      ...(plan.sourceUnfinished ? { sourceUnfinished: plan.sourceUnfinished } : {}),
      // 旧目标被移走而改为新建时不给：新会话里只有本次写入的内容（见 targetRecreated）
      ...(plan.targetUnfinished && !recreated.targetRecreated ? { targetUnfinished: plan.targetUnfinished } : {}),
      ...(plan.pairedTurnsMissingEvents && !recreated.targetRecreated
        ? { pairedTurnsMissingEvents: plan.pairedTurnsMissingEvents }
        : {}),
      ...(recreated.targetRecreated
        ? sourceContextDisclosuresOnly(plan.contextDisclosures)
        : plan.contextDisclosures
          ? { contextDisclosures: plan.contextDisclosures }
          : {}),
      // 与上面四句损失警告同一批轮次（计划写入的内容）
      ...contentLossOf(plan.turns, target),
      ...planDrift,
      ...(cwdState ? { cwdState } : {}),
      ...(mapping ? {} : { storeAvailable: false as const }),
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (error) {
    const blocked = blockedFrom(error);
    const raw = error instanceof Error ? error.message : String(error);
    const msg = blocked ? raw : `转入新会话失败: ${describeWriteFailureReason(error) ?? raw}`;
    return {
      ok: false,
      error: msg,
      ...(blocked ? { blocked } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }
}

/** 预检用的中性描述（写入路径的 note 是过去式，不适用于“尚未写入”的预检） */
/** 新建会话必须调原生 CLI 的 provider，CLI 不可用时给出可操作的结构化阻断（只读判定，不写盘） */
export async function newSessionCliBlock(
  target: ProviderAdapter,
  plan: Pick<OpenPlan, 'kind'>,
): Promise<{ code: string; hint: string; error: string } | undefined> {
  if (plan.kind !== 'new' || !target.requiresCliForNewSession) return undefined;
  let available: boolean;
  try {
    available = await target.detect();
  } catch (error) {
    // 检测本身失败 ≠ 没装：以前 `catch(() => false)` 会把它说成 cli_missing，
    // 用户被引去重装一个可能装着、只是 PATH / 权限 / 配置读不出来的 CLI
    const reason = error instanceof Error ? error.message : String(error);
    const block = cliDetectFailedBlock(target.id, target.displayName, reason);
    return { code: block.code, hint: block.hint ?? '', error: block.message };
  }
  if (available) return undefined;
  // 文案与 new / switch 共用一份：同一件事（CLI 没装）四条写路径不许各说各的
  const block = cliMissingBlock(target.id, target.displayName);
  return { code: block.code, hint: block.hint ?? '', error: block.message };
}

function describePlan(target: ProviderAdapter, plan: OpenPlan): string {
  const turnText = plan.turns.length === 0 ? '无需并入' : `写入 ${plan.turns.length} 轮`;
  switch (plan.kind) {
    case 'resume':
      // 归档目标：原生默认不列、resume 也不恢复它（describeArchivedSession），
      // 下面那条 resume 命令打不开这条会话。与压缩副本 / 读不出来同一档：
      // 先把真实原因说清，再给下一步，不能写「直接恢复」。
      if (plan.targetRef && isArchivedSessionPath(plan.targetRef.filePath)) {
        return '来源即目标，但该会话已归档：原生默认不列、resume 也不恢复它，下面这条 resume 命令不会打开它；先在原生里取消归档（恢复）后再试';
      }
      // 只剩压缩副本时不能沿用下面的「执行会失败」：完好的 `.zst` 在原生端继续该会话
      // 会重新展开为 `.jsonl`，这条 resume 命令反而可能是修法；0 字节副本则拿不回内容。
      if (plan.resumeCompressed === 'intact') {
        return '来源即目标；原会话文件已被压缩为 .jsonl.zst（Watch 也可按会话 id 只读解析这份副本）——副本完好时，' +
          '下面这条 resume 命令在原生端会把它重新展开，执行后 Watch 就能读到';
      }
      if (plan.resumeCompressed === 'empty') {
        return '来源即目标；原会话文件只剩 0 字节的同名压缩副本（内容已丢失）——' +
          '下面这条 resume 命令打开的会是空会话，先从备份恢复或重新开一次会话';
      }
      // 目标会话读不出来时不能只说「直接恢复」：下面那条 resume 命令要读的就是这个文件，
      // 执行同样会失败。原因已在 diagnostics 里，这里给结论与下一步。
      return plan.resumeUnreadable
        ? `来源即目标，直接恢复原会话——但这条会话现在读不出来（${plan.resumeUnreadable}）；` +
            `下面这条 resume 命令执行会失败，先按原因处理后重试`
        : '来源即目标，直接恢复原会话';
    case 'chain':
      return `将回到链上 ${target.displayName} 会话 ${escapeControlChars(String(plan.targetRef?.sessionId))}（${turnText}）`;
    case 'reuse':
      return `将并入既有 ${target.displayName} 会话 ${escapeControlChars(String(plan.targetRef?.sessionId))}（${turnText}）`;
    default:
      return `将新建 ${target.displayName} 会话（${turnText}）`;
  }
}

/**
 * 解析目标并运行写入预检。原生会话保持原样；反查可能创建 Watch 本地库或更新会话映射。
 * `writable:false` + `blocked` 表示现在点「转入」会被拒绝。
 */
export async function checkOpenInProvider(
  sourceId: string,
  providerId: string,
  store?: Store | null,
): Promise<OpenSessionResult> {
  const diagnostics: string[] = [];
  const mapping = store ?? openMappingDb(diagnostics);
  const planned = await planOpenInProvider(sourceId, providerId, mapping, diagnostics);
  if (!planned.ok) return { ...planned, error: attachDiagnostics(planned.error, diagnostics) };
  // 校验实际选中的恢复目标；来源只读转入合法新目标时不按来源 ID 拒绝。
  const plannedRef = planned.plan.targetRef;
  const commandProblem = plannedRef ? sessionIdCommandProblem(plannedRef.sessionId) : null;
  if (plannedRef && commandProblem) {
    return {
      ok: false,
      error: attachDiagnostics(uncommandableTargetMessage(plannedRef, commandProblem, providerId), diagnostics),
      ...(diagnostics.length ? { warnings: diagnostics } : {}),
    };
  }
  const { adapter: target, cwd, plan } = planned;
  const base: OpenSessionResult = {
    ok: true,
    provider: target.id,
    cwd,
    sessionId: plan.targetRef?.sessionId,
    filePath: plan.targetRef?.filePath,
    ...(plan.targetRef?.filePath && isCompressedSessionPath(plan.targetRef.filePath) ? { compressed: true as const } : {}),
    notes: [describePlan(target, plan)],
    ...(planned.cwdState ? { cwdState: planned.cwdState } : {}),
    // 预检同样受影响：复用判定少了映射库这一路，执行时也不会写回
    ...(mapping ? {} : { storeAvailable: false as const }),
    ...(diagnostics.length ? { warnings: [...diagnostics] } : {}),
    writable: true,
    plan: publicPlan(plan),
    ...(plan.unparsableLines ? { unparsableLines: plan.unparsableLines } : {}),
    ...(plan.sourceUnfinished ? { sourceUnfinished: plan.sourceUnfinished } : {}),
    ...(plan.targetUnfinished ? { targetUnfinished: plan.targetUnfinished } : {}),
    ...(plan.contextDisclosures ? { contextDisclosures: plan.contextDisclosures } : {}),
    ...(plan.emptySessions ? { emptySessions: plan.emptySessions } : {}),
    ...(plan.pairedTurnsMissingEvents ? { pairedTurnsMissingEvents: plan.pairedTurnsMissingEvents } : {}),
  };
  // 空来源也会新建会话（Kimi 要真跑一次 CLI），所以 CLI 判定不能放在 turns===0 之后
  const cliBlock = await newSessionCliBlock(target, plan);
  if (cliBlock) {
    return {
      ...base,
      writable: false,
      blocked: { code: cliBlock.code, hint: cliBlock.hint },
      error: cliBlock.error,
    };
  }
  if (plan.turns.length === 0) {
    // 零增量不写入，但归档目标在原生里默认不列、resume 也不恢复：预检不能说「可写入」，
    // 否则按钮亮着、执行后拿到一条打不开会话的 resume 命令。有内容要写的归档目标
    // 在下面按 target_archived 拒绝；这里同样给出同一 code，下一步是取消归档。
    if (plannedRef && isArchivedSessionPath(plannedRef.filePath)) {
      return {
        ...base,
        archived: true as const,
        writable: false,
        blocked: {
          code: 'target_archived',
          sessionId: plannedRef.sessionId,
          hint: '先在原生里取消归档（恢复）该会话再重试，或改选其它目标会话。',
        },
        error:
          `目标会话 ${escapeControlChars(plannedRef.sessionId)}（${target.displayName}）已归档（${escapeControlChars(plannedRef.filePath)}）：` +
          `归档会话在原生里默认不列、resume 也不恢复它，这次打开不会成功`,
        warnings: [...(base.warnings ?? []), describeArchivedSession(plannedRef)],
      };
    }
    return base; // 无需写入（直接打开既有会话）
  }
  // 目标落在归档目录（Codex `archived_sessions/`）且有内容要写：执行时适配器与 --from 都会
  // 在读写前拒绝（`target_archived`），预检不能先说可写。零增量不需要写入，所以放在
  // turns === 0 之后；「先取消归档再重试」那条路仍可走。
  if (plannedRef && isArchivedSessionPath(plannedRef.filePath)) {
    return {
      ...base,
      writable: false,
      blocked: {
        code: 'target_archived',
        sessionId: plannedRef.sessionId,
        hint: '先在原生里取消归档（恢复）该会话再重试，或改选其它目标会话；本次未写入任何内容。',
      },
      error:
        `目标会话 ${escapeControlChars(plannedRef.sessionId)}（${target.displayName}）已归档（${escapeControlChars(plannedRef.filePath)}）：` +
        `归档会话在原生里默认不列、resume 也不恢复它，Watch 不能写入`,
    };
  }
  // 目标文件本身是压缩副本（.jsonl.zst）且有内容要写：执行时适配器会在读写前拒绝（第 619 轮），
  // 预检不能先说可写。零增量不需要写入，所以放在 turns === 0 之后；「先展开再重试」那条路仍可走。
  if (plannedRef && isCompressedSessionPath(plannedRef.filePath)) {
    return {
      ...base,
      writable: false,
      blocked: {
        code: 'target_compressed',
        sessionId: plannedRef.sessionId,
        hint: '先在原生里继续该会话让它重新展开为 .jsonl 再重试，或改选其它目标会话；本次未写入任何内容。',
      },
      error:
        `目标会话 ${escapeControlChars(plannedRef.sessionId)}（${target.displayName}）的文件是压缩副本（.jsonl.zst）：` +
        `Watch 只按解压流读取它，不能写入`,
    };
  }
  try {
    await target.preflight?.({ ref: plan.targetRef, cwd });
  } catch (error) {
    const blocked = blockedFrom(error);
    if (blocked) {
      return {
        ...base,
        writable: false,
        blocked,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    throw error;
  }
  // 与执行使用同一份计划和计数；目标预检拒绝写入时，不把它说成内容损失。
  const attachmentLoss = describeAttachmentLoss(plan.turns, target);
  if (attachmentLoss) base.warnings = [...(base.warnings ?? []), attachmentLoss];
  const bashControlLoss = describeBashControlLoss(plan.turns, target);
  if (bashControlLoss) base.warnings = [...(base.warnings ?? []), bashControlLoss];
  const textLoss = describeTextEventLoss(plan.turns, target);
  if (textLoss) base.warnings = [...(base.warnings ?? []), textLoss];
  const failureLoss = describeToolFailureLoss(plan.turns, target);
  if (failureLoss) base.warnings = [...(base.warnings ?? []), failureLoss];
  return { ...base, ...contentLossOf(plan.turns, target) };
}
