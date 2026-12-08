import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveCli } from '../../core/platform.js';
import { escapeControlChars, hasControlChars } from '../../core/display.js';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { describeWriteFailureReason, writeFileAtomic } from '../../core/atomic.js';
import { assertDataDirectory, providerDirectoryFromEnv } from '../../core/provider-directory.js';
import { asJsonObject, parseJsonObject } from '../../core/jsonl.js';
import { describePathReadFailureReason, probeSessionReadable, readRegularFileText, readTextOrEmpty } from '../../core/read-text.js';
import {
  verifyWrittenTurns,
  expectAttachmentPlaceholders,
  expectNormalizedUserText,
} from '../../core/verify.js';
import { assistantOnlyIncrementReason, assistantTurnTextForWrite, mergeConsecutiveAssistant, userTurnTextForWrite } from '../../core/rich.js';
import { parseGrokSession, parseToolArguments } from './parse.js';

const execFileAsync = promisify(execFile);
import type { ImportTurnsOpts } from '../adapter.js';
import { SessionLookupFailureError } from '../adapter.js';
import type { ProcessEvent, SessionRef, UnifiedTurn } from '../../core/types.js';

/**
 * Grok 的 home 目录：`GROK_HOME` 覆盖 `~/.grok`（内置文档原文：Set `GROK_HOME` to override
 * the base directory; when it is unset, Grok uses `~/.grok`）。
 * 只看环境变量不够——会话目录、`summary.grok_home` 都得跟着它走，否则设了 `GROK_HOME` 的用户
 * 会看到「一份会话都没有」，Watch 还会把新会话写进原生根本不读的 `~/.grok`。
 */
export function grokHomeDir(): string {
  const dir = providerDirectoryFromEnv('GROK_HOME', path.join(homedir(), '.grok'));
  // 默认根被普通文件占住时，sessions 的 readdir 会得到 ENOTDIR；不能当成「没有会话」。
  assertDataDirectory(dir, 'Grok 数据目录');
  return dir;
}

export function grokSessionsRoot(): string {
  const dir = path.join(grokHomeDir(), 'sessions');
  assertDataDirectory(dir, 'Grok 会话目录');
  return dir;
}

/** `/Users/foo/bar` → `%2FUsers%2Ffoo%2Fbar`（与 Grok 会话目录一致） */
export function encodeGrokProjectDir(cwd: string): string {
  return encodeURIComponent(cwd);
}

/**
 * Grok 分组目录名的字节上限。内置文档（grok 1.0.77 `docs/user-guide/17-sessions.md`）：
 * 分组名是工作目录的 URL 编码；编码名超过 255 字节时改用「slug + hash」，并在分组里写 `.cwd` 记录原路径。
 * slug / hash 的算法没有公开，Watch 不猜：只认已有分组里的 `.cwd`。
 */
const GROK_GROUP_NAME_MAX_BYTES = 255;
const GROK_CWD_FILE = '.cwd';

/** 分组名按 URL 编码解出的工作目录；解不出或不是绝对路径（slug 分组）返回 null。 */
function decodeGrokGroupName(name: string): string | null {
  try {
    const decoded = decodeURIComponent(name);
    return path.isAbsolute(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** `.cwd` 只用来记一行路径；上限之外的既不是它写出来的，也不该整份读进内存 */
const GROK_CWD_FILE_MAX_BYTES = 4096;

/**
 * 读分组里的 `.cwd`。没有这个文件返回 null（URL 编码分组的常态）；
 * 读不出、内容不是可用的绝对路径、或不是普通文件时抛出只含原因的错误，由调用方决定披露方式。
 * `.cwd` 是磁盘上的不可信输入：相对路径会被当成工作目录交给 resume 命令；
 * 符号链接可能指向 FIFO（`readFile` 会永久阻塞）或 `/dev/zero`（一直读到内存上限），
 * 所以先 `lstat` 要求是普通文件并限制大小，再读。
 */
async function readGrokGroupCwdFile(groupDir: string): Promise<string | null> {
  const filePath = path.join(groupDir, GROK_CWD_FILE);
  let info;
  try {
    info = await lstat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new Error(`读不出 ${escapeControlChars(filePath)}：${describePathReadFailureReason(error)}`);
  }
  if (!info.isFile()) {
    throw new Error(
      info.isSymbolicLink()
        ? `${escapeControlChars(filePath)} 是符号链接，不是普通文件`
        : `${escapeControlChars(filePath)} 不是普通文件`,
    );
  }
  if (info.size > GROK_CWD_FILE_MAX_BYTES) {
    throw new Error(`${escapeControlChars(filePath)} 有 ${info.size} 字节，超过 ${GROK_CWD_FILE_MAX_BYTES} 字节上限`);
  }
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`读不出 ${escapeControlChars(filePath)}：${describePathReadFailureReason(error)}`);
  }
  // 前后空白不是 Windows / POSIX 上合法的目录名首尾字符（用户目录里带尾随空格的路径同样不可用），
  // CRLF 与多写一个换行都按同一份路径处理。
  const value = raw.trim();
  if (!path.isAbsolute(value)) throw new Error('内容不是绝对路径');
  if (hasControlChars(value)) throw new Error('内容含控制字符');
  return value;
}

type GrokGroupProblem = { path: string; reason: string };

/**
 * 找出属于某个工作目录的全部分组目录名。判定不依赖「Watch 的编码与原生逐字节相同」：
 * 分组名解码后等于该目录、或分组里的 `.cwd` 记录的是该目录，都算。
 * 顺序即写入偏好：`.cwd` 声明的分组 → 其它编码写法的分组 → `encodeURIComponent` 的分组。
 * `problems` 是「可能是这个目录的 slug 分组、但 `.cwd` 读不出或不可用」，调用方必须披露：
 * 原生用的是哪一种转义写法没有公开，所以不能把「无法归属」当成「不属于这个目录」。
 */
async function findGrokGroupDirs(root: string, cwd: string): Promise<{ dirs: string[]; problems: GrokGroupProblem[] }> {
  let names: string[];
  try {
    // 只认目录：根下的杂项文件不是分组；`findGrokSessionById` 同样按 `isDirectory()` 过滤。
    // 软链分组两者都跳过，口径一致。
    names = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 根目录不存在 = 从没用过 grok（空列表是事实）；读不出来必须抛出
    if (code === 'ENOENT' || code === 'ENOTDIR') return { dirs: [], problems: [] };
    throw new Error(`无法读取 Grok 会话目录 ${escapeControlChars(root)}：${describePathReadFailureReason(error)}`);
  }
  const exact = encodeGrokProjectDir(cwd);
  const declared: string[] = [];
  const otherEncodings: string[] = [];
  const problems: GrokGroupProblem[] = [];
  let hasExact = false;
  for (const name of names) {
    if (name === exact) {
      hasExact = true;
      continue;
    }
    const decoded = decodeGrokGroupName(name);
    if (decoded !== null) {
      if (decoded === cwd) otherEncodings.push(name);
      continue;
    }
    try {
      const value = await readGrokGroupCwdFile(path.join(root, name));
      if (value === cwd) declared.push(name);
      // 原生给 slug 分组总会写 `.cwd`；缺失说明这个分组已经无法归属，
      // 不能因为「读不到归属」就把它算成「属于别的目录」。
      else if (value === null) {
        problems.push({ path: path.join(root, name, GROK_CWD_FILE), reason: '分组里没有 .cwd，无法确认它属于哪个目录' });
      }
    } catch (error) {
      problems.push({ path: path.join(root, name, GROK_CWD_FILE), reason: (error as Error).message });
    }
  }
  return { dirs: [...declared.sort(), ...otherEncodings.sort(), ...(hasExact ? [exact] : [])], problems };
}

function formatGrokGroupProblem(problem: GrokGroupProblem): string {
  return `${escapeControlChars(problem.path)}（${problem.reason}）`;
}

/**
 * 无法归属到任何工作目录的分组（slug 分组缺 `.cwd`、或 `.cwd` 读不出 / 不可用）。
 *
 * 这些分组里的会话不会出现在任何目录的 `listSessions` 里——不是「这些目录没聊过」，而是
 * 「不知道它们属于哪个目录」。走适配器的 `unattributable()`，由 `sessions` / `recent` /
 * `status` / `doctor` / `search` 统一披露；`listSessions` 自己只在空列表时另说一次。
 */
export async function grokUnattributableGroups(
  sessionsRoot?: string,
): Promise<{ count: number; samples: string[]; summary?: string }> {
  const root = sessionsRoot ?? grokSessionsRoot();
  let names: string[];
  try {
    names = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return { count: 0, samples: [] }; // 从没用过 grok / 整片读不出：由 listSessions 的失败通道说
  }
  const samples: string[] = [];
  for (const name of names.sort()) {
    if (decodeGrokGroupName(name) !== null) continue;
    const groupPath = escapeControlChars(path.join(root, name));
    let reason: string;
    try {
      const declared = await readGrokGroupCwdFile(path.join(root, name));
      if (declared !== null) continue; // `.cwd` 可用：属于某个具体目录，由那个目录的列表负责
      reason = '分组里没有 .cwd';
    } catch (error) {
      reason = (error as Error).message;
    }
    samples.push(`${groupPath}（${reason}）`);
  }
  if (samples.length === 0) return { count: 0, samples: [] };
  return {
    count: samples.length,
    samples,
    summary: '分组里记录原路径的 .cwd 文件',
  };
}

type ChatLine =
  | { type: 'system'; content: string }
  | { type: 'user'; content: Array<{ type: 'text'; text: string }>; synthetic_reason?: string }
  | {
      type: 'assistant';
      content: string;
      tool_calls?: Array<{ id: string; name: string; arguments: string }>;
      model_id?: string;
      model_fingerprint?: string;
      reasoning_effort?: string;
    }
  | { type: 'tool_result'; tool_call_id: string; content: string }
  | { type: 'reasoning'; id: string; summary: Array<{ type: 'summary_text'; text: string }>; encrypted_content?: string; status?: string }
  | { type: string };

function defaultModelId(): string {
  return 'grok-4.5-build-free';
}

type GrokIdentity = {
  modelId: string;
  agentName: string;
  reasoningEffort: string;
  sandboxProfile: string;
  /** 原生 assistant 行里的 model_fingerprint；探测不到就不写（不伪造） */
  modelFingerprint?: string;
};

/** 本机没有会话且无法询问 `grok models` 时的最后回退；已知会过期，会被原生提示“Switched to …” */
const DEFAULT_IDENTITY: GrokIdentity = {
  modelId: defaultModelId(),
  agentName: 'grok-build',
  reasoningEffort: 'high',
  sandboxProfile: 'off',
};

/** ACP 事件 id 形态：uuid + '-' + 1 位（与原生 updates.jsonl 一致） */
function acpEventId(): string {
  return `${randomUUID()}-0`;
}

/**
 * 一行 ACP 会话更新。`updates.jsonl` 是原生 `/resume` 与 session restore 的权威会话日志
 * （见 grok 内置文档 docs/user-guide/17-sessions.md），只写 chat_history.jsonl 会让原生
 * 打开/恢复时看不到任何对话。timestamp 为 epoch 秒，_meta.agentTimestampMs 为毫秒。
 */
function acpLine(sessionId: string, update: Record<string, unknown>, atMs: number): string {
  const ms = Number.isFinite(atMs) ? atMs : Date.now();
  return JSON.stringify({
    timestamp: Math.floor(ms / 1000),
    method: 'session/update',
    params: { sessionId, update, _meta: { eventId: acpEventId(), agentTimestampMs: ms } },
  });
}

function systemLine(): ChatLine {
  return {
    type: 'system',
    content:
      'You are Grok, an interactive CLI assistant. Help the user with software engineering tasks.',
  };
}

function isoNow(): string {
  return new Date().toISOString();
}

function hashCwd(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 12);
}

function slugFromCwd(cwd: string): string {
  const base = path.basename(cwd).replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 20) || 'workspace';
  return `${base}-${hashCwd(cwd).slice(0, 8)}`;
}

async function readRawChatLines(filePath: string): Promise<{ pieces: string[]; chatMsgCount: number }> {
  const raw = await readTextOrEmpty(filePath, ' chat_history.jsonl ');
  const pieces: string[] = [];
  let chatMsgCount = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    // 原文保留非空行：坏行（null / [] / 半截 JSON）不丢、不重写，只在末尾追加新行。
    pieces.push(line);
    const rec = parseJsonObject(line);
    if (rec && (rec.type === 'user' || rec.type === 'assistant')) chatMsgCount += 1;
  }
  return { pieces, chatMsgCount };
}

type SummaryRead = { summary: Record<string, unknown> | null; problem?: string };

/**
 * 读 `summary.json` 并保留「为什么读不出来」；读不出来与「没有摘要」是两件事。
 *
 * `write` 为 true 时（`importTurnsToGrok` 的末尾）读失败必须抛出：那里会拿返回值 `?? {…}`
 * 重建摘要再 `writeFileAtomic` 覆盖原文件——`EACCES` 等被 `.catch(() => '')` 吞成空串后，
 * 原生摘要里的 `generated_title` / `next_trace_turn` / 创建时间等字段会被 Watch 重建的版本
 * 静默替换，而 chat / updates 两条日志早已写好，用户只会看到「转入成功、摘要变了」。
 * 读路径（列表 / 反查）把原因放进 `problem` 由调用方披露；身份探测只要摘要本身。
 *
 * 读取走 `readRegularFileText()`：FIFO 上 `readFile` 会永久阻塞，不能直接打开。
 */
async function readSummaryDetail(
  filePath: string,
  opts: { write?: boolean } = {},
): Promise<SummaryRead> {
  let raw: string;
  try {
    raw = await readRegularFileText(filePath);
  } catch (error) {
    // 写路径只认 ENOENT（旧会话目录没有 summary.json，可以重建）；`ENOTDIR` 说明路径本身坏了，
    // 不能当成「还没有摘要」——同 codex 官方导入对 `config.toml` 的既有教训。
    if (opts.write && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(
        `读取既有 Grok 会话摘要失败：${describePathReadFailureReason(error)}（${escapeControlChars(filePath)}）；未写入，避免用重建的摘要覆盖原生字段`,
      );
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { summary: null };
    return {
      summary: null,
      problem: `Grok 会话摘要读不出来：${describePathReadFailureReason(error)}（${escapeControlChars(filePath)}）`,
    };
  }
  // 非对象 summary（`"bad"` / `42` / `[]`）以前被当成对象返回，随后 `summary.updated_at = now`
  // 在严格模式下抛 TypeError；按「读不出可用摘要」处理，由调用方重建。
  // 写路径不能重建：半截 JSON / 0 字节 / 非对象都是内容已损坏，重建会覆盖原生字段
  // （`generated_title` 等），与上面「读失败抛错」同一档取舍——只有 ENOENT 才是可重建的「没有摘要」。
  const parsed = parseJsonObject(raw);
  if (parsed === null) {
    const problem = `Grok 会话摘要解析不出对象（可能被截断或写坏）：${escapeControlChars(filePath)}`;
    if (opts.write) {
      throw new Error(
        `${problem}；未写入，避免用重建的摘要覆盖原生字段——可从备份恢复该文件；确认它确实可丢弃时删除它再重试（chat_history / updates 不受影响）`,
      );
    }
    return { summary: null, problem };
  }
  return { summary: parsed };
}

async function readSummary(
  filePath: string,
  opts: { write?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  return (await readSummaryDetail(filePath, opts)).summary;
}

/** 本机最近的 grok 会话 summary.json（按 mtime 降序）；用于探测原生身份 */
async function newestSummaryPaths(sessionsRoot: string, max: number): Promise<string[]> {
  let cwdDirs: import('node:fs').Dirent[];
  try {
    cwdDirs = await readdir(sessionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: { file: string; mtime: number }[] = [];
  for (const cwdDir of cwdDirs) {
    if (!cwdDir.isDirectory()) continue;
    let sessionDirs: string[];
    try {
      sessionDirs = await readdir(path.join(sessionsRoot, cwdDir.name));
    } catch {
      continue;
    }
    for (const sessionId of sessionDirs) {
      const file = path.join(sessionsRoot, cwdDir.name, sessionId, 'summary.json');
      const mtime = (await stat(file).catch(() => undefined))?.mtimeMs;
      if (mtime !== undefined) found.push({ file, mtime });
    }
  }
  return found
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, max)
    .map((x) => x.file);
}

/**
 * 从本机最近的 grok 会话探测身份（model / agent / effort / sandbox）。
 * 原生 `/resume` 会读这些字段；硬编码一个本机不存在的 model id 会让会话与当前配置不一致。
 * 探测不到就退回默认值，不阻断写入。
 */
async function detectGrokIdentity(sessionsRoot: string): Promise<GrokIdentity> {
  for (const file of await newestSummaryPaths(sessionsRoot, 5)) {
    const summary = await readSummary(file);
    if (!summary) continue;
    const modelId = typeof summary.current_model_id === 'string' ? summary.current_model_id.trim() : '';
    if (!modelId) continue;
    const pick = (key: keyof GrokIdentity, fallback: string): string => {
      const value = summary[key === 'modelId' ? 'current_model_id' : key === 'agentName' ? 'agent_name' : key === 'reasoningEffort' ? 'reasoning_effort' : 'sandbox_profile'];
      return typeof value === 'string' && value.trim() ? value.trim() : fallback;
    };
    return {
      modelId,
      agentName: pick('agentName', DEFAULT_IDENTITY.agentName),
      reasoningEffort: pick('reasoningEffort', DEFAULT_IDENTITY.reasoningEffort),
      sandboxProfile: pick('sandboxProfile', DEFAULT_IDENTITY.sandboxProfile),
      modelFingerprint: await readModelFingerprint(path.join(path.dirname(file), 'chat_history.jsonl'), modelId),
    };
  }
  return { ...DEFAULT_IDENTITY, modelId: await queryDefaultModelId() };
}

/** 从本机会话的 assistant 行里找同一 model 的 model_fingerprint（只读尾部，文件可能很大） */
async function readModelFingerprint(chatPath: string, modelId: string): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readTail(chatPath, 256 * 1024);
  } catch {
    return undefined;
  }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const record = parseJsonObject(line) as
      | { type?: unknown; model_id?: unknown; model_fingerprint?: unknown }
      | null;
    if (!record) continue; // 尾部截断行 / 非对象值
    if (record.type !== 'assistant' || record.model_id !== modelId) continue;
    if (typeof record.model_fingerprint === 'string' && record.model_fingerprint) return record.model_fingerprint;
  }
  return undefined;
}

/** 读文件尾部（最多 maxBytes），用于大 chat_history 的元数据探测 */
async function readTail(filePath: string, maxBytes: number): Promise<string> {
  // 先判类型：FIFO 的 open 会一直等写端，连 handle.stat() 都走不到。
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('不是普通文件（可能是命名管道 FIFO，打开会一直等待写端）');
  const handle = await open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/** 同一 HOME 下缓存 `grok models` 的默认 model（避免每次首次导入都起进程） */
const defaultModelIdCache = new Map<string, string>();

/**
 * 本机没有会话时的 model id 探测：非交互 `grok models`（不调模型）会打印 `Default model: <id>`。
 * 失败/无 CLI 时回退到常量；按 HOME 缓存（测试/多环境隔离）。
 */
async function queryDefaultModelId(): Promise<string> {
  const key = process.env.HOME ?? process.env.USERPROFILE ?? '';
  const cached = defaultModelIdCache.get(key);
  if (cached !== undefined) return cached;
  let resolved = DEFAULT_IDENTITY.modelId;
  try {
    const { stdout } = await execFileAsync(resolveCli('grok'), ['models'], { timeout: 15_000 });
    resolved = /Default model:\s*([^\s]+)/.exec(stdout)?.[1] ?? resolved;
  } catch {
    // 无 CLI / 命令失败：保持常量回退
  }
  defaultModelIdCache.set(key, resolved);
  return resolved;
}

export async function findLatestGrokSession(
  cwd: string,
  sessionsRoot?: string,
): Promise<{ ref: SessionRef; updatedAt: number; preview?: string } | null> {
  const all = await listGrokSessions(cwd, sessionsRoot);
  return all[0] ?? null;
}

export async function listGrokSessions(
  cwd: string,
  sessionsRoot?: string,
): Promise<{ ref: SessionRef; updatedAt: number; preview?: string; previewError?: string }[]> {
  const root = sessionsRoot ?? grokSessionsRoot();
  const { dirs, problems } = await findGrokGroupDirs(root, cwd);
  if (dirs.length === 0 && problems.length > 0) {
    // 原生的转义字符集没有公开：这些分组的 `.cwd` 读不出时，无法确认它们是不是属于这个目录，
    // 空列表会被读成「这个目录没聊过」。
    throw new Error(
      `无法确认 Grok 是否有这个目录的会话：${problems.length} 个分组的 .cwd 读不出或内容不可用，无法判断它们是否属于该目录：${formatGrokGroupProblem(problems[0]!)}`,
    );
  }
  // 有已认领的分组时不因为 `.cwd` 读不出的分组抛错——那会把能列出的会话也挡掉；这些分组
  // 属于哪个目录尚不确定，由适配器 unattributable() 在 sessions / recent / status / doctor 里披露。
  // 同一个 session id 可能同时出现在旧 Watch 分组与原生分组里（复制、恢复、手工搬动），
  // 按 id 去重并保留较新的那一份，否则 `sessions` 会印两遍、`doctor` 计数重复。
  const byId = new Map<string, { ref: SessionRef; updatedAt: number; preview?: string; previewError?: string }>();
  for (const group of dirs) {
    for (const item of await listGrokGroupSessions(path.join(root, group), cwd)) {
      const existing = byId.get(item.ref.sessionId);
      if (!existing || item.updatedAt > existing.updatedAt) byId.set(item.ref.sessionId, item);
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 列出一个分组目录里的会话（未排序）；分组目录不存在返回空。 */
async function listGrokGroupSessions(
  dir: string,
  cwd: string,
): Promise<{ ref: SessionRef; updatedAt: number; preview?: string; previewError?: string }[]> {
  let entries: string[] = [];
  try {
    entries = (await readdir(dir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 这个 cwd 没聊过 = 目录不存在（空列表是事实）；读不出来则必须抛出，
    // 否则「权限 / 路径出错」会被讲成「这个目录没聊过」
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw new Error(
      `无法读取 Grok 会话目录 ${escapeControlChars(dir)}：${describePathReadFailureReason(error)}`,
    );
  }

  const items: { ref: SessionRef; updatedAt: number; preview?: string; previewError?: string }[] = [];
  for (const id of entries) {
    const summaryPath = path.join(dir, id, 'summary.json');
    const chatPath = path.join(dir, id, 'chat_history.jsonl');
    const summaryRead = await readSummaryDetail(summaryPath);
    const summary = summaryRead.summary;
    const updatedAtRaw =
      summary?.updated_at ?? summary?.last_active_at ?? summary?.created_at;
    let updatedAt = 0;
    if (typeof updatedAtRaw === 'string') {
      updatedAt = Date.parse(updatedAtRaw) || 0;
    } else if (typeof updatedAtRaw === 'number') {
      updatedAt = updatedAtRaw;
    }
    // 「列出来了，但会话内容读不出来 / 已经没了」要单独披露：grok 的预览取的是 summary.json 的标题、
    // updatedAt 多半也来自 summary，**会话文件本身在这些分支里根本不会被读**，于是 0 字节、权限坏掉的
    // 会话一路「正常」——`open` 会说「会话文件是空的…内容已丢失」或读不出来，sessions / recent / doctor
    // 却把它算成健康的一条、`warnings` 一个字都没有。`stat` 成功不代表读得出来（`chmod 000` 照常返回），
    // 所以只 `stat` 不够：判据与 `open` / `switch` / recent 映射命中共用 `probeSessionReadable()`
    // （open + fstat，不读内容），0 字节也由它统一判成「内容已丢失」。
    // 摘要读不出来（权限 / FIFO / 半截 JSON）时照样列出会话，但必须带原因：
    // 否则标题与时间的消失看起来与「原生没有摘要」一模一样。
    let previewError: string | undefined = summaryRead.problem;
    if (!updatedAt) {
      // 旧版 Grok 会话目录没有 summary.json，用 chat_history.jsonl mtime 兜底，否则排序全 0 不稳定。
      // 但「读不出来」不能再写成 mtime=0：那会把一条会话变成「1970 年修改过」的事实——`sessions`
      // 印 `mtime=1970-01-01`、`recent` 把它排到最后（多半直接挤出前 N 条）、`findLatestGrokSession`
      // 也不会把它当最新来源，全程 `warnings: []`。只有文件真的不在（残留的会话目录）才算「没有会话」，
      // 其余按 errno 抛中文原因，交给 sessions / recent / doctor 记进 unavailable + warnings——
      // 与同文件 readdir 分支、kimi / codex 列表的口径一致。
      try {
        const st = await stat(chatPath);
        if (!st.isFile()) {
          throw Object.assign(new Error('不是普通文件'), { code: 'NOT_REGULAR_FILE' });
        }
        updatedAt = st.mtimeMs;
        const chatProblem = (await probeSessionReadable(chatPath)) ?? undefined;
        previewError = [previewError, chatProblem].filter(Boolean).join('；') || undefined;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // 残留的会话目录（没有 chat_history.jsonl）不是会话，跳过即可
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        if (code === 'NOT_REGULAR_FILE') {
          throw new Error(
            `会话 ${id} 的路径现在不是普通文件（被同名目录或设备文件占住了）：${escapeControlChars(chatPath)}；无法把它当作会话读取，请先恢复该路径再重试`,
          );
        }
        throw new Error(`无法读取 Grok 会话文件状态 ${escapeControlChars(chatPath)}：${describePathReadFailureReason(error)}`);
      }
    } else {
      // summary 已经给了时间，这段探测只为披露：它不参与「是否列出」与 updatedAt 的判定。
      // `stat` 只能分「不是普通文件」与 errno，权限坏掉（EACCES / chmod 000）仍要靠 open 探测。
      try {
        const st = await stat(chatPath);
        previewError = st.isFile()
          ? ((await probeSessionReadable(chatPath)) ?? undefined)
          : `会话文件路径现在不是普通文件（被同名目录或设备文件占住了）：${escapeControlChars(chatPath)}；请先恢复该路径`;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // summary 说这条会话在、会话文件却没了：`open` / resume 读的正是这份，不能当成正常的一条
        previewError =
          code === 'ENOENT' || code === 'ENOTDIR'
            ? `会话文件已不存在：${escapeControlChars(chatPath)}`
            : `无法读取 Grok 会话文件状态 ${escapeControlChars(chatPath)}：${describePathReadFailureReason(error)}`;
      }
    }
    const preview =
      typeof summary?.generated_title === 'string'
        ? summary.generated_title
        : typeof summary?.session_summary === 'string'
          ? summary.session_summary
          : undefined;
    items.push({
      ref: { provider: 'grok', sessionId: id, filePath: chatPath, cwd },
      updatedAt,
      preview,
      ...(previewError ? { previewError } : {}),
    });
  }
  return items;
}

/**
 * 按原生 session id 全局反查 Grok 会话：遍历各 cwd 的编码目录，命中 <id>/ 即解码出 cwd
 * （目录名 URL 编码可逆）；summary.json 里若声明了 cwd 则以其为准。sessionsRoot 可注入供单测。
 */
export async function findGrokSessionById(
  sessionId: string,
  sessionsRoot?: string,
): Promise<{ ref: SessionRef; updatedAt: number; preview?: string; warnings?: string[] } | null> {
  // 根目录解析失败（GROK_HOME 相对路径 / 数据根被文件占住）不是「这家没有这个会话」：
  // 必须按 SessionLookupFailureError 上报，否则 open 的第一句仍是「未找到会话」
  let root: string;
  try {
    root = sessionsRoot ?? grokSessionsRoot();
  } catch (error) {
    throw new SessionLookupFailureError(
      'incomplete',
      `无法确认 Grok 会话目录：${describePathReadFailureReason(error)}`,
    );
  }
  let dirs: import('node:fs').Dirent[];
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // 根目录不存在 = 从没用过 grok，是干净的「没有这个会话」；
    // 其余（权限 / 路径被占）是「读不出来」，不能返回 null 冒充不存在
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new SessionLookupFailureError(
      'incomplete',
      `无法列出 Grok 会话目录 ${escapeControlChars(root)}：${describePathReadFailureReason(error)}`,
    );
  }
  const unreadable: string[] = [];
  const notRegularFile: string[] = [];
  const unresolved: string[] = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const sessionDir = path.join(root, d.name, sessionId);
    const chatPath = path.join(sessionDir, 'chat_history.jsonl');
    try {
      const st = await stat(chatPath);
      // 路径在但不是普通文件（被同名目录 / 设备文件占住）：会话确实存在，只是读不出来。
      // 静默 continue 会让最终返回 null 变成「这家没有这个会话」
      if (!st.isFile()) {
        notRegularFile.push(escapeControlChars(chatPath));
        continue;
      }
      const summaryRead = await readSummaryDetail(path.join(sessionDir, 'summary.json'));
      const summary = summaryRead.summary;
      const summaryCwd = asJsonObject(summary?.info)?.cwd;
      // summary 的 cwd 同样是磁盘上的不可信输入：相对路径 / 控制字符会让 resume 命令 cd 到
      // 别的地方或把转义序列打进终端。不可用时按「没记录」处理，回退到分组名与 .cwd。
      const summaryUsable =
        typeof summaryCwd === 'string' && path.isAbsolute(summaryCwd) && !hasControlChars(summaryCwd);
      let cwd = summaryUsable ? (summaryCwd as string) : decodeGrokGroupName(d.name);
      if (cwd === null) {
        // slug 分组（或分组名不是合法 URL 编码）：工作目录只能来自分组里的 .cwd。
        // 把分组名当路径会让 resume 命令 cd 到一个不存在的相对目录。
        let why = '分组里也没有 .cwd';
        try {
          cwd = await readGrokGroupCwdFile(path.join(root, d.name));
        } catch (error) {
          why = `分组里的 .cwd 不可用（${escapeControlChars((error as Error).message)}）`;
        }
        if (cwd === null) {
          // 同名会话可能也在后面的分组里（复制 / 恢复 / 手工搬动）：这里只记下，扫完再决定。
          // 立即抛出会让一条本可打开的会话被前面一个坏分组挡住。
          unresolved.push(`找到了会话 ${escapeControlChars(sessionId)}（${escapeControlChars(chatPath)}），但无法确定它的工作目录：summary.json 读不出或没有可用的 cwd，分组目录名不是 URL 编码的绝对路径，${why}`);
          continue;
        }
      }
      const preview =
        typeof summary?.generated_title === 'string'
          ? summary.generated_title
          : typeof summary?.session_summary === 'string'
            ? summary.session_summary
            : undefined;
      return {
        ref: { provider: 'grok', sessionId, filePath: chatPath, cwd },
        updatedAt: st.mtimeMs,
        preview,
        // 摘要读不出来不影响这条会话能否打开，但标题 / 身份信息会缺：不能静默。
        ...(summaryRead.problem ? { warnings: [summaryRead.problem] } : {}),
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 这个目录里没有该会话是常态；读不出来（EACCES 等）要记下来，不能当成「没有」
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        unreadable.push(`${escapeControlChars(chatPath)}（${describePathReadFailureReason(error)}）`);
      }
      continue;
    }
  }
  if (notRegularFile.length) {
    throw new SessionLookupFailureError(
      'found-unreadable',
      `会话 ${escapeControlChars(sessionId)} 的路径现在不是普通文件（被同名目录或设备文件占住了）：${notRegularFile[0]}；无法把它当作会话读取，请先恢复该路径再重试`,
    );
  }
  if (unresolved.length) {
    throw new SessionLookupFailureError('found-unreadable', unresolved[0]!);
  }
  if (unreadable.length) {
    throw new SessionLookupFailureError(
      'incomplete',
      `在 ${escapeControlChars(root)} 下没找到会话 ${escapeControlChars(sessionId)}，但有 ${unreadable.length} 个位置读不出来，无法确认它是否存在：${unreadable[0]}`,
    );
  }
  return null;
}

/** 在 Grok sessions 目录下建一个可 resume 的空会话 */
export async function createEmptyGrokSession(
  cwd: string,
  sessionsRoot?: string,
  identityOverride?: GrokIdentity,
): Promise<SessionRef> {
  if (!path.isAbsolute(cwd)) {
    throw new Error(`cwd 必须是绝对路径: ${escapeControlChars(cwd)}`);
  }
  const sessionId = randomUUID();
  const root = sessionsRoot ?? grokSessionsRoot();
  // 优先写进已属于这个目录的分组（.cwd 声明的 slug 分组、或原生用另一种转义写法建的分组），
  // 这样原生按目录列会话时能看到；都没有才用 encodeURIComponent 新建。
  const { dirs: groups, problems } = await findGrokGroupDirs(root, cwd);
  let group = groups[0];
  if (group === undefined) {
    const encoded = encodeGrokProjectDir(cwd);
    const bytes = Buffer.byteLength(encoded, 'utf8');
    if (bytes > GROK_GROUP_NAME_MAX_BYTES) {
      const detail = problems.length
        ? `（另有 ${problems.length} 个分组的 .cwd 读不出或内容不可用：${formatGrokGroupProblem(problems[0]!)}）`
        : '';
      throw new Error(
        `这个目录的 URL 编码名有 ${bytes} 字节，超过 ${GROK_GROUP_NAME_MAX_BYTES} 字节：Grok 对这种目录改用「slug + hash」命名分组，并在分组里用 .cwd 记录原路径。Watch 不猜这个名字，也没在 ${escapeControlChars(root)} 下找到 .cwd 指向该目录的分组${detail}。请先在该目录用 grok 启动一次会话，让原生建好分组后再重试；未写入任何内容`,
      );
    }
    group = encoded;
  }
  // 身份只探测一次并传进来：否则刚建的空会话会成为“最新会话”而掩盖真正的本机身份
  const identity = identityOverride ?? (await detectGrokIdentity(root));
  const dir = path.join(root, group, sessionId);
  await mkdir(dir, { recursive: true });
  const now = isoNow();
  // 与真实的 sessions 根一致：注入了 sessionsRoot 时取它的上一级，否则原生读到的 grok_home 会指向别处
  const grokHome = path.dirname(root);
  const chatPath = path.join(dir, 'chat_history.jsonl');
  const summaryPath = path.join(dir, 'summary.json');
  await writeFile(chatPath, JSON.stringify(systemLine()) + '\n', 'utf8');
  // 空 updates.jsonl：原生靠它识别可恢复会话（缺失时 sessions/export 会当成找不到）
  await writeFile(path.join(dir, 'updates.jsonl'), '', 'utf8');
  const summary = {
    info: { id: sessionId, cwd },
    session_summary: `Imported - ${now}`,
    created_at: now,
    updated_at: now,
    num_messages: 1,
    num_chat_messages: 0,
    current_model_id: identity.modelId,
    next_trace_turn: 1,
    chat_format_version: 1,
    request_id: randomUUID(),
    grok_home: grokHome,
    last_active_at: now,
    generated_title: `Imported - ${now}`,
    agent_name: identity.agentName,
    sandbox_profile: identity.sandboxProfile,
    reasoning_effort: identity.reasoningEffort,
  };
  await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  return { provider: 'grok', sessionId, filePath: chatPath, cwd };
}

function toolInputString(input: unknown): string {
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input ?? {});
  } catch {
    return String(input ?? '{}');
  }
}

/**
 * 写后校验的期望（`verifyWrittenTurns` 的 `expectToolCall`）：写入把入参转成 `arguments`
 * 字符串（`toolInputString`），回读走 `parseToolArguments`——JSON 形状的字符串会变成对象，
 * 期望必须与两端同源派生，不能只拿来源 `input` 直接比较。
 */
export function expectGrokToolCall(ev: ProcessEvent): { name: unknown; input: unknown } {
  return { name: ev.name || 'tool', input: parseToolArguments(toolInputString(ev.input)) };
}

function toolOutputString(output: unknown): string {
  if (typeof output === 'string') return output;
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

function buildAssistantLine(
  text: string,
  toolCalls: ProcessEvent[],
  modelId: string,
  identity?: GrokIdentity,
): ChatLine {
  const line: ChatLine = {
    type: 'assistant',
    content: text,
    model_id: modelId,
    reasoning_effort: identity?.reasoningEffort ?? 'high',
  };
  // 只有从本机原生会话探测到同一 model 的 fingerprint 时才写（不伪造）
  if (identity?.modelFingerprint) line.model_fingerprint = identity.modelFingerprint;
  if (toolCalls.length > 0) {
    (line as { tool_calls?: Array<{ id: string; name: string; arguments: string }> }).tool_calls =
      toolCalls.map((ev) => ({
        id: ev.callId || `call_${randomUUID()}`,
        name: ev.name || 'tool',
        arguments: toolInputString(ev.input),
      }));
  }
  return line;
}

function buildToolResultLine(ev: ProcessEvent): ChatLine {
  return {
    type: 'tool_result',
    tool_call_id: ev.callId || 'unknown',
    content: toolOutputString(ev.detail ?? ev.summary ?? ''),
  };
}

function buildReasoningLine(ev: ProcessEvent): ChatLine {
  return {
    type: 'reasoning',
    id: `rs_${randomUUID()}`,
    summary: [{ type: 'summary_text', text: ev.detail ?? ev.summary ?? '思考中…' }],
    status: 'completed',
  };
}

/** updates.jsonl 的非空行（原样保留，用于追加） */
async function readRawLines(filePath: string): Promise<string[]> {
  const raw = await readTextOrEmpty(filePath, ' updates.jsonl ');
  return raw.split('\n').filter((line) => line.trim() !== '');
}

function countUserChunks(lines: string[]): number {
  let count = 0;
  for (const line of lines) {
    if (line.includes('"sessionUpdate":"user_message_chunk"')) count += 1;
  }
  return count;
}

/**
 * UnifiedTurn[] → ACP 会话更新流行（updates.jsonl）。
 * 与 chat_history.jsonl 写同一份内容：chat 是发给 model 的原始消息，updates 才是原生恢复用的日志。
 * 每个 user 轮以 user_message_chunk 起、turn_completed 收尾，assistant 侧写思考/工具/文本。
 */
export function buildGrokUpdateLines(
  turns: UnifiedTurn[],
  sessionId: string,
  modelId: string,
  startPromptIndex: number,
  fallbackMs: number,
): string[] {
  const lines: string[] = [];
  let promptIndex = startPromptIndex;
  let drift = 0;
  const at = (timestamp: string): number => {
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) ? ms : fallbackMs + (drift += 1000);
  };

  for (const turn of turns) {
    if (!turn.text.trim() && (turn.events?.length ?? 0) === 0) continue;
    const ms = at(turn.timestamp);
    if (turn.role === 'user') {
      lines.push(
        acpLine(
          sessionId,
          {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: userTurnTextForWrite(turn) },
            _meta: { modelId, promptIndex },
          },
          ms,
        ),
      );
      promptIndex += 1;
      continue;
    }

    const events = turn.events ?? [];
    for (const ev of events) {
      if (ev.kind !== 'thinking') continue;
      const text = (ev.detail ?? ev.summary ?? '').trim();
      if (!text) continue;
      lines.push(
        acpLine(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }, ms),
      );
    }

    const resultByCallId = new Map<string, ProcessEvent>();
    for (const ev of events) {
      if (ev.kind === 'tool_result' && ev.callId) resultByCallId.set(ev.callId, ev);
    }
    for (const ev of events) {
      if (ev.kind !== 'tool_call') continue;
      const callId = ev.callId || `call_${randomUUID()}`;
      const name = ev.name || 'tool';
      const rawInput =
        typeof ev.input === 'string' ? ev.input : (ev.input ?? { input: toolInputString(ev.input) });
      const toolMeta = { version: 1, name, kind: 'other', namespace: 'grok_build', label: name, read_only: false };
      lines.push(
        acpLine(
          sessionId,
          { sessionUpdate: 'tool_call', toolCallId: callId, title: name, rawInput, _meta: { 'x.ai/tool': toolMeta } },
          ms,
        ),
      );
      const result = resultByCallId.get(callId);
      resultByCallId.delete(callId);
      lines.push(
        acpLine(
          sessionId,
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: callId,
            kind: 'other',
            title: name,
            locations: [],
            rawInput,
            // 原生 ACP 的 status 是结构化枚举（本机 24 个 updates.jsonl 采样：completed 3391 /
            // failed 70，2026-11-21）。有配对结果时才写：failed 照抄来源的明确失败标记，
            // 其余是 completed；没有结果（来源没记录 / 仍在运行）保持缺省，不冒充完成。
            ...(result ? { status: result.failed === true ? 'failed' : 'completed' } : {}),
            ...(result ? { rawOutput: toolOutputString(result.detail ?? result.summary ?? '') } : {}),
            _meta: { 'x.ai/tool': toolMeta },
          },
          ms,
        ),
      );
    }

    // 只搬正文：纯附件助手轮用占位文本兜底，chat 与 updates 两份日志保持一致
    const bodyText = assistantTurnTextForWrite(turn);
    if (bodyText.trim()) {
      lines.push(
        acpLine(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: bodyText } }, ms),
      );
    }

    const inputTokens = turn.usage?.inputTokens ?? 0;
    const outputTokens = turn.usage?.outputTokens ?? 0;
    lines.push(
      acpLine(
        sessionId,
        {
          sessionUpdate: 'turn_completed',
          prompt_id: randomUUID(),
          stop_reason: 'end_turn',
          usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
        },
        ms,
      ),
    );
  }
  return lines;
}

/** 把 UnifiedTurn[] 写成 Grok chat_history.jsonl */
/**
 * 写后校验期望：共用用户正文投影之外，再丢掉「build 不写任何行、parse 也不会回读」的助手轮
 * （空正文且没有 Grok 能承载的过程事件）。附件占位已经进正文，不在此列。
 */
function expectGrokRoundTrip(turns: UnifiedTurn[]): UnifiedTurn[] {
  return mergeConsecutiveAssistant(
    expectNormalizedUserText(expectAttachmentPlaceholders(turns), { dropLeadingUntilUser: true }),
  ).filter(
    (t) =>
      t.role !== 'assistant' ||
      t.text.trim() !== '' ||
      (t.events ?? []).some((e) => e.kind === 'thinking' || e.kind === 'tool_call' || e.kind === 'tool_result'),
  );
}

export async function importTurnsToGrok(
  turns: UnifiedTurn[],
  cwd: string,
  into?: SessionRef,
  opts?: ImportTurnsOpts,
  sessionsRoot?: string,
): Promise<SessionRef> {
  if (!path.isAbsolute(cwd)) {
    throw new Error(`cwd 必须是绝对路径: ${escapeControlChars(cwd)}`);
  }
  if (into && !opts?.replace) {
    const reason = assistantOnlyIncrementReason(turns);
    if (reason) throw new Error(reason);
  }
  if (!turns.some((t) => t.role === 'user' && userTurnTextForWrite(t).trim())) {
    throw new Error('没有可迁移的用户消息');
  }
  // grok 格式无「连续 assistant 轮」概念（parse 的 ensureAssistant 会并回上一轮），
  // 导入前先合并，保证写回内容能被自家 parse 对称还原
  turns = mergeConsecutiveAssistant(turns);

  // 先探测身份，再建会话：避免新建的空会话抢占“最新会话”位置
  const identity = await detectGrokIdentity(sessionsRoot ?? grokSessionsRoot());
  const ref = into ?? (await createEmptyGrokSession(cwd, sessionsRoot, identity));
  const chatPath = ref.filePath;
  const updatesPath = path.join(path.dirname(chatPath), 'updates.jsonl');
  const summaryPath = path.join(path.dirname(chatPath), 'summary.json');
  const modelId = identity.modelId;

  let pieces: string[] = [];
  let chatMsgCount = 0;
  if (into && !opts?.replace) {
    const existing = await readRawChatLines(chatPath);
    pieces = existing.pieces;
    chatMsgCount = existing.chatMsgCount;
  }
  // 既有摘要必须在**任何写入之前**读：读不出来就整次拒绝，别等 chat / updates 都写好之后
  // 才发现摘要不能用（那时只能回一句「未写入摘要」，两条日志已经变了）。新建会话的摘要
  // 刚由 `createEmptyGrokSession()` 写好，同样走这里，字段与旧行为一致。
  const existingSummary = await readSummary(summaryPath, { write: true });
  if (pieces.length === 0) {
    pieces = [JSON.stringify(systemLine())];
  }
  const pushLine = (line: ChatLine): void => {
    pieces.push(JSON.stringify(line));
  };

  for (const turn of turns) {
    // 全空 turn（无文本无事件）写回后会被 parse 与后继合并成非空轮，与 verify 的输入侧
    // 过滤不对称，round-trip 会误报——与 verifyWrittenTurns 的 wanted 过滤保持一致
    if (!turn.text.trim() && (turn.events?.length ?? 0) === 0) continue;
    if (turn.role === 'user') {
      pushLine({ type: 'user', content: [{ type: 'text', text: userTurnTextForWrite(turn) }] });
      chatMsgCount += 1;
      continue;
    }

    const thinkingEvents: ProcessEvent[] = [];
    const toolCalls: ProcessEvent[] = [];
    const toolResults: ProcessEvent[] = [];
    for (const ev of turn.events ?? []) {
      if (ev.kind === 'thinking') thinkingEvents.push(ev);
      else if (ev.kind === 'tool_call') toolCalls.push(ev);
      else if (ev.kind === 'tool_result') toolResults.push(ev);
    }

    for (const ev of thinkingEvents) {
      pushLine(buildReasoningLine(ev));
    }

    // 与 ACP 日志同一投影：助手轮的附件占位必须进正文，否则这一轮写成空内容
    const bodyText = assistantTurnTextForWrite(turn);
    if (toolCalls.length > 0) {
      // Grok TUI 期望 tool_calls 所在的 assistant 行 content 为空，
      // 最终文本单独作为下一条 assistant 行跟在 tool_result 后面。
      pushLine(buildAssistantLine('', toolCalls, modelId, identity));
      chatMsgCount += 1;

      // tool_result 按 callId 紧随对应 tool_call 之后
      const resultByCallId = new Map<string, ProcessEvent>();
      for (const ev of toolResults) {
        if (ev.callId) resultByCallId.set(ev.callId, ev);
      }
      for (const ev of toolCalls) {
        const result = ev.callId ? resultByCallId.get(ev.callId) : undefined;
        if (result) {
          pushLine(buildToolResultLine(result));
          resultByCallId.delete(ev.callId!);
        }
      }
      // 未配对的 tool_result 也补上，避免丢信息
      for (const ev of resultByCallId.values()) {
        pushLine(buildToolResultLine(ev));
      }

      if (bodyText.trim()) {
        pushLine(buildAssistantLine(bodyText, [], modelId, identity));
        chatMsgCount += 1;
      }
    } else if (bodyText.trim()) {
      // 空正文又没有 Grok 能写出的过程事件时，这行会被 parse 当成空助手行跳过；
      // 写出去只会让 round-trip 判「turn 数不一致」，不写。
      pushLine(buildAssistantLine(bodyText, [], modelId, identity));
      chatMsgCount += 1;
    }
  }

  // 读既有 ACP 行必须早于任何写入：updates.jsonl 读不出来时整次拒绝，
  // 不能留下「chat_history 已改、updates 没变」的半写状态（原生 /resume 读的是 updates）
  const existingUpdates = opts?.replace ? [] : await readRawLines(updatesPath);
  // 新会话模式没有 .bak：chat 回滚要用它写入前的原文（createEmptyGrokSession 刚写的系统行）
  const preWriteChat = into ? null : await readFile(chatPath, 'utf8');

  // 一次导入横跨 chat_history / updates / summary 三份文件，每个 writeFileAtomic 各自提交：
  // 第二个失败时第一个已经落盘，而 describeWriteFailureReason() 对 errno 固定附加
  // 「本次未写入任何内容」；原生 /resume 读的 updates 仍是旧内容，重试又会因 chat 已有增量被跳过。
  // 所以记下已提交的写入，失败时逆序回滚：into 模式对原本存在的文件用上一代 .bak
  // rename 原子换回（不占磁盘，磁盘满时也能成功），原本不存在的文件直接删除；
  // 新会话模式恢复 chat 原文、删除新建的 updates。
  const committed: { filePath: string; restore: () => Promise<void> }[] = [];
  const writeInTransaction = async (
    filePath: string,
    content: string,
    extra?: { verify?: (tmpPath: string) => Promise<void> },
  ): Promise<void> => {
    const withBackup = Boolean(into?.filePath);
    // 写入前是否存在决定回滚方式：目标原本不存在时 writeFileAtomic 不会留下 .bak，
    // 回滚必须是删除新文件；rename 一个不存在的备份会失败，留下 chat 已回滚、
    // updates 仍是新内容的半写状态（第 708 轮审计：updates.jsonl 原本缺失时）。
    let existedBefore = false;
    if (withBackup) {
      try {
        await lstat(filePath);
        existedBefore = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    await writeFileAtomic(filePath, content, { backup: withBackup, ...extra });
    committed.push({
      filePath,
      restore: withBackup
        ? existedBefore
          ? () => rename(`${filePath}.bak`, filePath)
          : () => rm(filePath, { force: true })
        : filePath === chatPath
          ? () => writeFileAtomic(chatPath, preWriteChat ?? '')
          : () => rm(filePath, { force: true }),
    });
  };
  const rollbackCommitted = async (error: unknown): Promise<never> => {
    const failures: string[] = [];
    for (const item of [...committed].reverse()) {
      try {
        await item.restore();
      } catch (restoreError) {
        const reason = describeWriteFailureReason(restoreError)
          ?? escapeControlChars(restoreError instanceof Error ? restoreError.message : String(restoreError));
        failures.push(`${escapeControlChars(item.filePath)}（${reason}）`);
      }
    }
    if (failures.length === 0) throw error;
    // 回滚失败时不能保持 errno code：调用方会再拼一句「本次未写入任何内容」，那句话已是假的
    const reason = describeWriteFailureReason(error)
      ?? escapeControlChars(error instanceof Error ? error.message : String(error));
    throw new Error(
      `写入 Grok 会话失败：${reason}；并且有文件回滚失败：${failures.join('、')}。这些文件可能处于半写状态，先核对内容再重试`,
    );
  };

  try {
    await writeInTransaction(chatPath, pieces.join('\n') + '\n', {
      verify: async (tmp) =>
        verifyWrittenTurns({
          parse: (p) => parseGrokSession({ ...ref, filePath: p }),
          filePath: tmp,
          turns,
          provider: 'grok',
          expect: expectGrokRoundTrip,
          expectToolCall: expectGrokToolCall,
        }),
    });

    // ACP 日志：原生 /resume 与 session restore 读这里；追加时保留既有行（与 chat_history 对称）
    const updateLines = buildGrokUpdateLines(turns, ref.sessionId, modelId, countUserChunks(existingUpdates), Date.now());
    const nextUpdates = [...existingUpdates, ...updateLines];
    if (updateLines.length > 0 || opts?.replace) {
      await writeInTransaction(updatesPath, nextUpdates.join('\n') + (nextUpdates.length ? '\n' : ''));
    }

    const summary = existingSummary ?? {
      info: { id: ref.sessionId, cwd },
      session_summary: `Imported - ${isoNow()}`,
      created_at: isoNow(),
    };
    const now = isoNow();
    summary.updated_at = now;
    summary.last_active_at = now;
    summary.num_messages = pieces.length;
    summary.num_chat_messages = chatMsgCount;
    summary.current_model_id = modelId;
    summary.grok_home = path.dirname(sessionsRoot ?? grokSessionsRoot());
    // 身份字段只在缺失时补：已有原生会话的 agent_name / effort 属于它自己的创建者，不覆盖
    if (typeof summary.agent_name !== 'string' || !summary.agent_name) summary.agent_name = identity.agentName;
    if (typeof summary.reasoning_effort !== 'string' || !summary.reasoning_effort) {
      summary.reasoning_effort = identity.reasoningEffort;
    }
    if (typeof summary.sandbox_profile !== 'string' || !summary.sandbox_profile) {
      summary.sandbox_profile = identity.sandboxProfile;
    }
    if (!summary.info || typeof summary.info !== 'object' || Array.isArray(summary.info)) {
      summary.info = { id: ref.sessionId, cwd };
    } else {
      (summary.info as Record<string, unknown>).id = ref.sessionId;
      (summary.info as Record<string, unknown>).cwd = cwd;
    }
    // summary 由 chat 派生、可再生：chat 写成功后再写，半写窗口内 chat 始终完整。
    // 它同样在事务里：失败时把已提交的 chat / updates 回滚，不留半写状态。
    await writeFileAtomic(summaryPath, JSON.stringify(summary, null, 2));
  } catch (error) {
    await rollbackCommitted(error);
  }

  return ref;
}
