// 仅依赖纯函数，可在 Vite 与隔离测试中复用核心显示 / 交付规则。
export { escapeControlChars } from '../../src/core/display.js';
export { assertTerminalTextSafe, terminalTextProblem } from '../../src/core/terminal-command.js';
import { assertCommandSessionId, sessionIdCommandProblem } from '../../src/core/shell-quote.js';

// 会话 id 来自文件名 / 索引等原生字符串，拼进命令前按目标终端引用一次。
// 与 CLI 侧 `src/core/shell-quote.ts` 的 quoteCommandArg() 同规则。
const quote = (value: string, windows: boolean): string => {
  assertCommandSessionId(value);
  return /^[A-Za-z0-9_.:/-]+$/.test(value) ? value : windows ? powershellQuote(value) : shellQuote(value);
};

export const AGENTS = [
  { id: 'claude', label: 'Claude Code', command: (id: string, windows = false) => `claude --resume ${quote(id, windows)}`, yolo: '--dangerously-skip-permissions' },
  { id: 'codex', label: 'OpenAI Codex', command: (id: string, windows = false) => `codex resume ${quote(id, windows)}`, yolo: '--dangerously-bypass-approvals-and-sandbox' },
  { id: 'opencode', label: 'OpenCode', command: (id: string, windows = false) => `opencode -s ${quote(id, windows)}`, yolo: '--auto' },
  { id: 'kimi', label: 'Kimi CLI', command: (id: string, windows = false) => `kimi -r ${quote(id, windows)}`, yolo: '--yolo' },
  { id: 'pi', label: 'Pi', command: (id: string, windows = false) => `pi --session ${quote(id, windows)}`, yolo: undefined },
  { id: 'grok', label: 'Grok CLI', command: (id: string, windows = false) => `grok -r ${quote(id, windows)}`, yolo: '--always-approve' },
];

/**
 * 已注册适配器里刻意不建桌面卡片的 provider（当前为空）。
 * 新增 Provider 时要么补卡片、要么加到这里；`tests/desktop-handoff-ui.test.ts` 会强制二者必居其一。
 * grok 在 2026-09-14 补齐：原生 `updates.jsonl`（ACP 会话日志）写入后，隔离验收通过
 * `grok sessions list` / `grok export` / ACP `session/load` 回放；真实终端里的 TUI 画面未逐帧验证。
 */
export const AGENTS_WITHOUT_CARD: readonly string[] = [];
export type Agent = typeof AGENTS[number];
export function handoffRoute(owner: string | null, target: string) {
  if (!owner) return 'unresolved';
  if (owner === target) return 'resume';
  return owner === 'claude' && target === 'codex' ? 'official-codex' : 'convert';
}

export type PrecheckBlocked = {
  code: string;
  sessionId?: string;
  holders?: { pid: number; command: string }[];
  hint?: string;
};

export type PrecheckResponse = {
  ok?: boolean;
  writable?: boolean;
  notes?: string[];
  /** 降级原因（复用扫描失败、链上配对读不出等）：与 notes 分开渲染，不再按 notes[1..] 猜 */
  warnings?: string[];
  sessionId?: string;
  error?: string;
  /** 目标文件是 `.jsonl.zst` 压缩副本；零增量预检时 `writable:true` 仍成立（本次不写文件） */
  compressed?: boolean;
  /** `open --check` 返回嵌套对象 `{code, sessionId, holders, hint}`；旧形状把字段放在顶层 */
  blocked?: boolean | PrecheckBlocked;
  code?: string;
  holders?: { pid: number; command: string }[];
  hint?: string;
};

/**
 * 可写预检遇到压缩副本目标时的说明。
 *
 * 目标文件是 `.jsonl.zst`、本次零增量（不需要写入）时，CLI 给 `writable: true` +
 * `compressed: true`，桌面此前只渲染「可写入」，容易把「这次不用写」读成「这个文件
 * 可写」。有增量要写时 CLI 给 `writable: false` + `blocked.code: target_compressed`，
 * 由 blocked 卡片说明，这里不重复；失败响应也不提示。
 */
export function precheckCompressedNote(data: PrecheckResponse | null | undefined): string | null {
  if (data == null || typeof data !== 'object') return null;
  if (data.ok === false || data.writable === false || data.compressed !== true) return null;
  return '目标会话文件是 .jsonl.zst 压缩副本：这次零增量恢复不需要写入；之后需要写入前，先在原生里继续一次让它重新展开为 .jsonl';
}

/** 统一 `check_open` 的 blocked 形状；`open_in` 失败仍用顶层扁平字段，两条都要能读。 */
export function parsePrecheckBlocked(data: PrecheckResponse): PrecheckBlocked | undefined {
  const raw = data.blocked;
  if (!raw) return undefined;
  const detail = typeof raw === 'object' ? raw : data;
  return {
    code: detail.code ?? 'blocked',
    sessionId: detail.sessionId ?? data.sessionId,
    holders: detail.holders,
    hint: detail.hint,
  };
}

/**
 * 写入被拒卡片的标题。
 *
 * `open_in` 的失败不都是「占用」：CLI 缺失（cli_missing）、检测失败（cli_detect_failed）、
 * OpenCode 2.x 只读（opencode_v2_readonly）、目标文件不存在（target_missing）都走同一条
 * `blocked` 通道。只有写者占用类 code 或探测到 holders 时才能说「目标会话被占用」；
 * 其余用中性标题，否则用户会照着「关闭客户端」去修一个其实没装的 CLI。
 */
export function blockedHeading(info: { code?: unknown; holders?: unknown } | null | undefined): string {
  const code = typeof info?.code === 'string' ? info.code : '';
  const occupied = code === 'codex_target_busy' ||
    code === 'codex_desktop_running' ||
    (Array.isArray(info?.holders) && info.holders.length > 0);
  return occupied ? '目标会话被占用，本次未写入任何内容' : '本次转入被阻止，未写入任何内容';
}
/**
 * `resolve_cwd`（= `watch open <id> --json`）带回的降级原因，供来源面板展示。
 *
 * CLI 侧在摘要 / 用量 / 来源解析读不出来时会写 `warnings`；桌面端此前只取 cwd / provider /
 * usage / summary，把这些警告丢掉后，读失败就只剩「未提供摘要」和「—」，和「原生确实没有」
 * 分不开。空串、非字符串条目直接丢弃，重复项只留一条。
 */
export function sourceWarnings(data: { warnings?: unknown } | null | undefined): string[] {
  const raw = data?.warnings;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const text = entry.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/**
 * `resolve_cwd`（= `watch open <id> --json`）的 `compressed` 标记：来源会话文件是
 * `.jsonl.zst` 压缩副本，按解压流只读解析。文件完好、不是失败也不是降级，所以不并进
 * `sourceWarnings()`；但来源面板要说明轮次 / 用量来自副本、Watch 不写入它，否则用户
 * 会把副本当成普通会话，以为下次转入会照常写回。只接受严格 `true`，失败响应不提示。
 */
export function sourceCompressedNote(data: { ok?: unknown; compressed?: unknown } | null | undefined): string | null {
  if (data == null || typeof data !== 'object') return null;
  if (data.ok === false || data.compressed !== true) return null;
  return '这个来源会话文件是 .jsonl.zst 压缩副本：Watch 按解压流只读解析（轮次与用量来自副本），不会写入它；resume 后原生会重新展开为 .jsonl';
}

export type HistoryView = {
  entries: unknown[];
  warnings: string[];
  /** `status` 失败（本地库打不开等）时的原因；成功但没有记录时为 null */
  error: string | null;
};

/**
 * 「接力记录」页的数据（`get_handoff_history` = `watch status --json`）。
 *
 * 以前前端只取 `history` 数组：`ok:false`（本地库打不开、库损坏）和 `warnings`
 * （链尾会话文件已不存在、读不出来）都被丢掉，页面照样显示「暂无接力记录」——
 * 把「没读成」讲成「没有记录」。这里把三种情况分开：记录 / 降级原因 / 失败原因。
 */
export function historyView(
  data: {
    ok?: unknown; error?: unknown; history?: unknown; warnings?: unknown;
    historyAvailable?: unknown; historyFailed?: unknown;
  } | null | undefined,
): HistoryView {
  const entries = Array.isArray(data?.history) ? (data!.history as unknown[]) : [];
  const warnings = sourceWarnings(data);
  let error: string | null = null;
  if (data && data.ok === false) {
    error = typeof data.error === 'string' && data.error.trim()
      ? data.error.trim()
      : '读取接力记录失败（status 没有返回原因）；请用 watch status --json 查看';
  } else if (data && (data.historyAvailable === false || data.historyFailed === true)) {
    // ok:true + history:[] 分不清「链确实没有记录」与「本地库打不开 / switch_events 读失败」。
    // CLI 用 historyAvailable 显式区分两档；不能把后者渲染成「暂无接力记录」。
    error = warnings.length
      ? '读取接力记录失败：本地库不可用或链历史读不出来（原因见上方警告）；这不是「暂无接力记录」，处理后再回到此页'
      : '读取接力记录失败（status 没有提供历史读取失败的原因）；请用 watch status --json 查看';
  }
  return { entries, warnings, error };
}

/**
 * 「接力记录」页的链尾压缩副本说明（`status --json` 的 `chainTip.compressed`）。
 *
 * 第 628 轮起 `status` / `chain list` / `open` / `doctor` 都会标出链记录直指
 * `.jsonl.zst` 压缩副本；桌面接力记录页只取 `history` / `warnings` / `lineage`，
 * 这条只读边界在这里缺失——切回压缩链尾并需要增量时 Watch 不会写入。失败或
 * 历史读不出来（error 档）不提示；只认严格 `true`，明文链尾不冒说明。
 */
export function historyCompressedNote(data: {
  ok?: unknown; chainTip?: unknown; historyAvailable?: unknown; historyFailed?: unknown;
} | null | undefined): string | null {
  if (data == null || typeof data !== 'object') return null;
  if (data.ok === false || data.historyAvailable === false || data.historyFailed === true) return null;
  const tip = data.chainTip;
  if (tip == null || typeof tip !== 'object') return null;
  if ((tip as { compressed?: unknown }).compressed !== true) return null;
  return '链尾记录指向 .jsonl.zst 压缩副本：只读解析与 resume 可用；切回它并需要增量时 Watch 不会写入，先在原生里继续一次让它重新展开';
}

/**
 * 「接力记录」页的链记录已展开说明（`status --json` 的 `chainTip.expanded`）。
 *
 * 记录里仍是 `.jsonl.zst`，但原生已把同一会话重新展开为同名明文：当前文件可读可写，
 * 与 `historyCompressedNote()` 的只读边界相反。历史行仍按记录形态标「压缩副本」，
 * 不说清会被当成链尾仍是压缩副本。失败或历史读不出来不提示；只认严格 `true`。
 */
export function historyExpandedNote(data: {
  ok?: unknown; chainTip?: unknown; historyAvailable?: unknown; historyFailed?: unknown;
} | null | undefined): string | null {
  if (data == null || typeof data !== 'object') return null;
  if (data.ok === false || data.historyAvailable === false || data.historyFailed === true) return null;
  const tip = data.chainTip;
  if (tip == null || typeof tip !== 'object') return null;
  if ((tip as { expanded?: unknown }).expanded !== true) return null;
  return '链记录里仍写着 .jsonl.zst，但原生已把该会话重新展开为同名明文：这次按明文显示，resume 与后续写入都可用；下一次 switch 会把链记录改指到明文';
}

/**
 * 接力记录行的压缩标记（`status --json` 的 `history[].compressed`）。
 *
 * 表示该条切换记录的目标路径本身是 `.jsonl.zst`；原生重新展开不会回写旧记录，
 * 所以它描述记录形态，不代表文件此刻仍是副本。只认严格 `true`，坏形状不标。
 * 第 668 轮起同一条记录也可带 `expanded: true`（副本已被原生重新展开），两者不互斥：
 * `compressed` 说「记录当时写的是什么」，`expanded` 说「现在实际是什么」；行内两者并列显示，
 * 不把其中一个当成另一个的否定。
 */
export function historyEntryCompressed(entry: unknown): boolean {
  return typeof entry === 'object' && entry !== null && (entry as { compressed?: unknown }).compressed === true;
}

/**
 * 接力记录行的「已展开」标记（`status --json` 的 `history[].expanded`）。
 *
 * 记录里写的 `.jsonl.zst` 已不在、同名明文已回来：这条记录对应的会话现在按明文可读可写，
 * 下一次 switch 会把记录改指过去。只认严格 `true`；`expandedPath` 不参与判定（旧 CLI 只给布尔）。
 */
export function historyEntryExpanded(entry: unknown): boolean {
  return typeof entry === 'object' && entry !== null && (entry as { expanded?: unknown }).expanded === true;
}

export type LineageSummary = { nodes: number; edges: number };

/**
 * 「接力记录」页的血缘计数（`watch status --json` 的可选 `lineage`）。
 *
 * CLI 在历史读不出来时不输出该字段，空图只代表这条链确实没有记录；这里只在
 * `nodes` 是数组且非空时给计数，形状不对或没有节点时返回 null——不拿 0 个节点
 * 冒充「有一条空血缘」，也不在缺字段时编一个数。
 */
export function lineageSummary(data: { lineage?: unknown } | null | undefined): LineageSummary | null {
  const lineage = data?.lineage;
  if (typeof lineage !== 'object' || lineage === null) return null;
  const raw = lineage as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) return null;
  return { nodes: raw.nodes.length, edges: Array.isArray(raw.edges) ? raw.edges.length : 0 };
}

/**
 * `list_terminals` 的返回值过滤：只留桌面端认识的终端 id。
 * `copy` 是前端加的选项（仅复制命令），不是可拉起的终端；一个都不剩时退回系统终端，
 * 否则下拉框会是空的、连「系统终端」都选不到。
 */
export function usableTerminals(list: unknown, known: readonly string[]): string[] {
  if (!Array.isArray(list)) return ['terminal'];
  const ids = list.filter((entry): entry is string => typeof entry === 'string' && entry !== 'copy' && known.includes(entry));
  return ids.length ? ids : ['terminal'];
}

export type ProviderDetectFailure = { id: string; label: string; error: string };

/**
 * `list_available_providers`（= `watch providers --json`）里 detect() 抛错的那几家。
 *
 * 契约是「一家检测崩掉不影响整体」：该项 `available:false` 并带 `error`。桌面端此前只读
 * `available`，把「读不出来 / 探测失败」和「没装 CLI」渲染成同一句「CLI 未检测到」——
 * 用户会去重装一个其实装着、只是配置读不出来的客户端。
 */
export function providerDetectFailures(providers: unknown): ProviderDetectFailure[] {
  if (!Array.isArray(providers)) return [];
  const out: ProviderDetectFailure[] = [];
  for (const entry of providers) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as { id?: unknown; available?: unknown; error?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const error = typeof record.error === 'string' ? record.error.trim() : '';
    if (!id || record.available !== false || !error) continue;
    const label = AGENTS.find((agent) => agent.id === id)?.label ?? id;
    out.push({ id, label, error });
  }
  return out;
}

export type RecentView = {
  items: unknown[];
  /** 被 `--limit` 截断的条数（0 表示这一份就是全部） */
  omitted: number;
  warnings: string[];
  error: string | null;
};

/**
 * 近期会话条目自身的读取失败原因（`recent --json` 的 `previewError`）。
 *
 * 列表级 `warnings` 会点名条目，但最多列 3 条（其余「等」），映射命中又可能排在原生扫描
 * 之外；侧栏卡片此前只认 `emptyFile`，权限 / I/O 失败的条目与健康会话同形。0 字节条目
 * 已有「空文件 / 内容已丢失」刻度，不再重复标成「预览读不出来」。
 */
export function recentItemError(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as { previewError?: unknown; emptyFile?: unknown };
  if (record.emptyFile === true) return null;
  return typeof record.previewError === 'string' && record.previewError.trim() ? record.previewError.trim() : null;
}

/**
 * 近期会话卡片的悬停标题。
 *
 * 卡片小字只说「预览读不出来」，而列表级警告最多点名 3 条；把具体原因（权限 / I/O / 路径）
 * 挂进 `title`，其余条目也能直接看到为什么读不出来。0 字节条目已有「空文件」刻度，
 * 不再追加读取失败原因。
 */
export function recentItemTitle(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return '';
  const record = entry as { preview?: unknown; cwd?: unknown };
  const base = typeof record.preview === 'string' && record.preview.trim()
    ? record.preview
    : typeof record.cwd === 'string' ? record.cwd : '';
  const error = recentItemError(entry);
  if (!error) return base;
  return base ? `${base} · 预览读不出来：${error}` : `预览读不出来：${error}`;
}

/**
 * 侧边栏「近期会话」的数据（`list_recent_sessions` = `watch recent --json`）。
 *
 * CLI 侧会为「单家会话列表读不出来」「映射表读失败」「撞到列表上限 50 条」各写一条
 * `warnings`，并把跳过的来源记进 `unavailable`；桌面端以前只取 `sessions` / `truncated`，
 * 于是「有几家没读到」和「更早的会话没进列表」都显示成一份看起来完整的列表。
 * 这里把 `unavailable` 的名单放最前面（原因由 CLI 写在 `warnings` 里，紧跟其后），
 * 让「列表不完整」这件事本身可见。
 */
export function recentView(
  data: {
    ok?: unknown; error?: unknown; sessions?: unknown; warnings?: unknown; unavailable?: unknown;
    truncated?: unknown; total?: unknown;
  } | null | undefined,
): RecentView {
  const items = Array.isArray(data?.sessions) ? (data!.sessions as unknown[]) : [];
  const warnings = sourceWarnings(data);
  const skipped = Array.isArray(data?.unavailable)
    ? (data!.unavailable as unknown[]).filter((name): name is string => typeof name === 'string' && Boolean(name.trim()))
    : [];
  const parts: string[] = [];
  if (skipped.length) parts.push(`这几家本次没有读出会话：${skipped.join(' / ')}；下面的近期列表因此不完整`);
  parts.push(...warnings);
  // recent 的 JSON 以 compressed 标出副本，但时间语义提示只在 CLI 文本模式输出。
  // 桌面从映射表拿到这些条目时也要说明，避免把压缩时间误当成最后一次对话时间。
  if (data?.ok !== false && items.some((item) => item !== null && typeof item === 'object' && (item as { compressed?: unknown }).compressed === true)) {
    parts.push('列表含压缩副本：所标时间为文件压缩时间，不代表最后一次对话。');
  }

  let error: string | null = null;
  if (data && data.ok === false) {
    error = typeof data.error === 'string' && data.error.trim()
      ? data.error.trim()
      : '读取近期会话失败（recent 没有返回原因）；请用 watch recent --json 查看';
  } else if (data && data.ok === true && !Array.isArray(data.sessions)) {
    // ok:true 却没有 sessions：内容不合契约，别渲染成「暂无近期会话」
    error = '读取近期会话失败（recent 没有返回会话列表）；请用 watch recent --json 查看';
  }

  const total = typeof data?.total === 'number' ? data.total : 0;
  const omitted = data?.truncated === true && total > items.length ? total - items.length : 0;
  return { items, omitted, warnings: parts, error };
}

export type RecentState<T = unknown> = {
  items: T[];
  /** 被 `--limit` 截断的条数（0 表示这一份就是全部） */
  omitted: number;
  warnings: string[];
  /** 非空表示本次刷新失败；此时 items 已清空，不能继续显示上一轮结果 */
  error: string;
  /** 本次扫描还在进行：此时 items 为空不等于「真的没有近期会话」 */
  loading: boolean;
};

/**
 * 把 `recentView()` 折成侧栏状态。
 *
 * 失败时（ok:false / 内容不合契约）必须清空 items 与 omitted：只在错误分支设 error 会让
 * 侧栏继续显示上一轮的列表，看起来像一次成功的刷新。并发刷新由 App 的 request sequence
 * 丢弃过期响应，这里只保证单次结果内部一致。
 */
export function recentStateFromView<T>(view: RecentView): RecentState<T> {
  const base = view.error
    ? { items: [] as T[], omitted: 0, warnings: view.warnings, error: view.error }
    : { items: view.items as T[], omitted: view.omitted, warnings: view.warnings, error: '' };
  return { ...base, loading: false };
}

/** 桥本身报错（找不到 node / tsx 起不来 / 子进程崩溃）时的状态：同样清空旧列表。 */
export function recentStateFromError<T = never>(error: string): RecentState<T> {
  return { items: [], omitted: 0, warnings: [], error, loading: false };
}

/** 开始一次扫描：旧列表不再属于本次结果，先清空；空态要等扫描结束才能下结论。 */
export function recentStateLoading<T = never>(): RecentState<T> {
  return { items: [], omitted: 0, warnings: [], error: '', loading: true };
}

export function shellQuote(value: string) { return `'${value.replace(/'/g, `'\\''`)}'`; }
// PowerShell 也识别 U+2018–U+201B 弯单引号；与 CLI 的 psQuote() 同规则。
export function powershellQuote(value: string) { return `'${value.replace(/['\u2018-\u201b]/g, (quote) => quote + quote)}'`; }
/**
 * 渲染路径不能因为非法 ID 抛错把整页打挂；先返回可读原因，按钮与交付都据此停住。
 * 与 CLI 的 `assertCommandSessionId()` 同源，避免桌面生成的命令与适配器不一致。
 */
export function buildCommandView(agent: Agent, id: string, cwd: string | undefined, yolo: boolean, windows = false) {
  const problem = sessionIdCommandProblem(id);
  if (problem) return { command: '', problem };
  return { command: buildCommand(agent, id, cwd, yolo, windows), problem: null };
}

export function buildCommand(agent: Agent, id: string, cwd: string | undefined, yolo: boolean, windows = false) {
  // 卡片命令接收原始 id；这里先引用再传入会把引号本身变成参数内容。
  let command = agent.command(id, windows);
  if (yolo && agent.yolo) command += ` ${agent.yolo}`;
  if (!cwd) return command;
  // Windows PowerShell 的 Set-Location 默认是 non-terminating error：cwd 不存在时后面的
  // resume 命令照样执行，落在当前目录（conhost 回退分支甚至没有 cwd 参数）。
  // -ErrorAction Stop 把错误升级为 terminating；再用 $? 显式终止，避免语句列表继续往下跑。
  return windows
    ? `Set-Location -LiteralPath ${powershellQuote(cwd)} -ErrorAction Stop; if (-not $?) { exit 1 }; ${command}`
    : `cd ${shellQuote(cwd)} && ${command}`;
}

/** 主题偏好：亮色 / 暗色 / 跟随系统。持久化键 watch-theme；没保存过即跟随系统。 */
export type ThemePreference = 'light' | 'dark' | 'system';
export const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: '跟随系统' }, { value: 'light', label: '亮色' }, { value: 'dark', label: '暗色' },
];
export function parseThemePreference(value: string | null | undefined): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}
/** 偏好 + 系统是否为暗色 → 实际生效主题 */
export function resolveTheme(preference: ThemePreference, systemDark: boolean): 'light' | 'dark' {
  return preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
}
