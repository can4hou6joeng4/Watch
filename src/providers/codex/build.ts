import { statSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse as parseToml, type TomlTable } from 'smol-toml';
import { appendFileAtomic, writeFileAtomic } from '../../core/atomic.js';
import { clipCodePointsToWidth, escapeControlChars } from '../../core/display.js';
import { providerDirectoryFromEnv } from '../../core/provider-directory.js';
import { asJsonObject, parseJsonObject } from '../../core/jsonl.js';
import { expectNormalizedUserText, verifyWrittenTurns } from '../../core/verify.js';
import { ENCRYPTED_THINKING, codexToolInput, extractExecCommand, isCodexExecScript, mergeConsecutiveAssistant, normalizeUserText, toCodexToolName, turnHasContent, usableBashWorkdir } from '../../core/rich.js';
import { codexUserTurnContent } from './media.js';
import { isCompressedRolloutPath } from './compressed.js';
import { describePathReadFailureReason, isArchivedSessionPath, isMissingPathError, iterateFileLines } from '../../core/read-text.js';
import { addUsage, isInternalCodexContext, isLegacyEventMsgRollout, parseCodexSession, parseToolInput, stripCodexRequestWrapper } from './parse.js';
import { codexSessionUsage } from './usage.js';
import {
  lookupCodexStateThread,
  readCodexRolloutMetaSummary,
  type CodexStateThreadLookup,
} from './write-authority.js';
import { codexHomeForSessionFile } from './home.js';
import type { ProcessEvent, SessionRef, TokenUsage, UnifiedTurn } from '../../core/types.js';
import type { ImportTurnsOpts } from '../adapter.js';
import { PreflightBlockedError } from '../adapter.js';

/**
 * Codex 数据目录：官方 `find_codex_home()` 优先读 `CODEX_HOME`（空值等同未设置），否则 `~/.codex`。
 * 原生会 canonicalize 设置值；Watch 先要求绝对路径，避免与原生子进程按不同 cwd 定位。
 */
export function codexHomeDirFrom(home: string): string {
  return providerDirectoryFromEnv('CODEX_HOME', path.join(home, '.codex'));
}

export function codexDir(): string {
  const dir = codexHomeDirFrom(homedir());
  const explicit = Boolean(process.env.CODEX_HOME);
  // 默认根可在首次写入时创建；显式 CODEX_HOME 沿用原生要求，必须已经存在。
  // 两种根及 sessions 的现存路径都不能被文件占住，否则列表会把 ENOTDIR 当空历史。
  assertCodexDirectory(dir, explicit ? 'CODEX_HOME 指向的目录' : 'Codex 默认数据目录', explicit);
  assertCodexDirectory(path.join(dir, 'sessions'), 'Codex 会话目录');
  return dir;
}

/** 只读检查路径类型，不创建目录，也不承诺写权限或未来路径不变。 */
function assertCodexDirectory(dir: string, label: string, required = false): void {
  let info;
  try {
    info = statSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (!required) return;
      throw new Error(
        `${label}不存在：${escapeControlChars(dir)}（官方 Codex 在这种配置下会直接失败）；先创建该目录，或让 Codex 自己建出它，或修正 CODEX_HOME 后重试`,
      );
    }
    if (code === 'ENOTDIR') {
      throw new Error(`${label}有一级不是目录（被文件占住）：${escapeControlChars(dir)}；请先恢复目录或修正路径后重试`);
    }
    throw new Error(`无法读取 ${label} ${escapeControlChars(dir)}：${describePathReadFailureReason(error)}；请先恢复路径的可访问性后重试`);
  }
  if (!info.isDirectory()) {
    throw new Error(`${label}不是目录（被文件占住）：${escapeControlChars(dir)}；请先恢复目录或修正路径后重试`);
  }
}

type CodexIdentity = { originator: string; cliVersion?: string; source: string };

const DEFAULT_IDENTITY: CodexIdentity = { originator: 'Codex Desktop', source: 'vscode' };
const FALLBACK_CLI_VERSION = '0.0.0';
/** 未在 config.toml 显式写 model_provider 时，Codex 自己按 openai 处理 */
const DEFAULT_PROVIDER = 'openai';

/** 从最近 5 个 rollout 的 session_meta 探测 originator/cli_version/source（对齐 detect_codex_identity） */
async function detectCodexIdentity(sessionsDir: string): Promise<CodexIdentity> {
  const files = await newestJsonlPaths(sessionsDir, 5);
  for (const file of files) {
    // 只扫前 20 行，而且是流式的：rollout 可能大到超过 V8 字符串上限（与 claude / pi / kimi
    // 同一族），整份 `readFile` 会抛 `Invalid string length` 而被静默跳过——探测不到身份就
    // 退回默认 originator，写出的会话与原生不一致。读失败只跳过这一份，继续试下一个。
    let seen = 0;
    try {
      for await (const line of iterateFileLines(file)) {
        if (seen >= 20) break;
        seen += 1;
        const record = parseJsonObject(line);
        if (!record || record.type !== 'session_meta') continue;
        const payload = asJsonObject(record.payload);
        if (!payload) continue;
        const originator = typeof payload.originator === 'string' ? payload.originator : undefined;
        const source = typeof payload.source === 'string' ? payload.source : undefined;
        // 跳过 exec 会话的身份：我们要让导入/新建会话走普通 interactive resume，避免被 resume 选择器排除
        if (!originator || generatedOriginLabel(originator) || source === 'exec') {
          continue; // 试下一个文件
        }
        return {
          originator,
          cliVersion: typeof payload.cli_version === 'string' ? payload.cli_version : undefined,
          source: source ?? 'vscode',
        };
      }
    } catch {
      continue;
    }
  }
  return { ...DEFAULT_IDENTITY };
}

/** 按 mtime 倒序取 sessions 下的 rollout .jsonl（最多 max 个）。
 * `errors` 收集遍历失败的位置：反查靠「找不到」下结论，读不出来的目录必须先记下来，
 * 否则权限 / 路径错误会被讲成「这个会话不存在」。`ENOENT` / `ENOTDIR` 不算失败——
 * sessions 根目录在没用过 Codex 的机器上本来就不存在，逐级目录也可能边扫边被删。
 * `compressed` 收集只有 `.jsonl.zst` 副本的 rollout（Codex 的 `local_thread_store_compression`
 * 会把 7 天没写过的会话压成该格式）：它们真实存在但本版读不出内容，不能当「没有这个会话」。 */
async function newestJsonlPaths(
  sessionsDir: string,
  max: number,
  errors?: string[],
  compressed?: string[],
): Promise<string[]> {
  const collected: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3) return;
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (!isMissingPathError(error)) {
        errors?.push(`${escapeControlChars(dir)}（${describePathReadFailureReason(error)}）`);
      }
      return;
    }
    // 同一次 readdir 先记下普通副本名：`.zst` 只有在没有同名 `.jsonl` 时才算「只有压缩副本」，
    // 与原生 `should_skip_compressed_sibling` 的优先级一致（普通副本永远优先读取）。
    // 但名字不够：同名项可能是目录 / 悬空符号链接，那时普通副本并不存在，压缩副本不能因此被吞掉。
    const plainNames = new Set(entries.filter((entry) => entry.endsWith('.jsonl')));
    for (const entry of entries) {
      const p = path.join(dir, entry);
      try {
        // `lstat` 而不是 `stat`：全局反查必须与列表侧（`Dirent.isFile()`）同一口径，
        // 只认普通文件；跟随符号链接会让反查「找到一个」列表却列不出的会话，也可能绕进环。
        const info = await lstat(p);
        if (info.isDirectory()) {
          await walk(p, depth + 1);
        } else {
          const parts = path.relative(sessionsDir, p).split(path.sep);
          const datePath = parts.length <= 3 && /^\d{4}$/.test(parts[0]) && parts.slice(1).every((part) => /^\d{2}$/.test(part));
          if (info.isFile() && datePath) {
            errors?.push(`${escapeControlChars(p)}（日期路径不是目录，被普通文件占住）`);
          } else if (info.isFile() && entry.endsWith('.jsonl.zst') && entry.startsWith('rollout-')) {
            // 普通副本也在时原生只读普通副本（`should_skip_compressed_sibling`），这里不重复计数。
            // 同名项必须真的是普通文件；目录 / 符号链接（含悬空链接）都不算普通副本，
            // 压缩副本仍要记下来，否则反查会回「未找到会话」，与列表侧口径相反。
            // 用 `lstat`：`stat` 会跟随符号链接，把链接当成普通副本，与
            // 「只识别普通文件、不跟随符号链接」的约定冲突（列表侧用 Dirent.isFile() 判）。
            const plainName = entry.slice(0, -'.zst'.length);
            let plainIsFile = false;
            if (plainNames.has(plainName)) {
              try {
                plainIsFile = (await lstat(path.join(dir, plainName))).isFile();
              } catch {
                plainIsFile = false;
              }
            }
            if (!plainIsFile) compressed?.push(p);
          } else if (info.isFile() && entry.endsWith('.jsonl')) {
            collected.push(p);
          } else if (info.isSymbolicLink()) {
            // `lstat` 不跟随链接（防环、与列表侧 `Dirent.isFile()` 同口径），但名字匹配的会话
            // 是符号链接时不能静默滑过去：反查会回一个干净的「没有这个会话」。记进 errors，
            // 让 `findCodexSessionById` 改说「无法确认」——用户至少知道去查那条链接。
            if (entry.startsWith('rollout-') && (entry.endsWith('.jsonl') || entry.endsWith('.jsonl.zst'))) {
              errors?.push(`${escapeControlChars(p)}（是符号链接；本版只识别普通文件，不跟随链接）`);
            } else if (datePath) {
              errors?.push(`${escapeControlChars(p)}（日期路径是符号链接；本版不跟随链接）`);
            }
          }
        }
      } catch (error) {
        if (!isMissingPathError(error)) {
          errors?.push(`${escapeControlChars(p)}（${describePathReadFailureReason(error)}）`);
        }
        continue;
      }
    }
  };
  await walk(sessionsDir, 0);
  const withMtime = await Promise.all(
    collected.map(async (file) => {
      try {
        return { file, mtime: (await stat(file)).mtimeMs };
      } catch {
        return { file, mtime: 0 };
      }
    }),
  );
  return withMtime
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, max)
    .map((x) => x.file);
}

/** 转换工具生成的 originator 不作为身份来源（对齐 generated_origin_label） */
function generatedOriginLabel(value: string): boolean {
  const v = value.toLowerCase();
  return ['cc-sessions', 'codex-import', 'external-import', 'external_import', 'external_agent', 'imported'].some(
    (label) => v.includes(label),
  );
}

/** 配置读取和语义错误分开编码；错误文案不得带 TOML 原文或解析器的输入片段。 */
export class CodexConfigError extends Error {
  constructor(readonly code: 'codex_config_unreadable' | 'codex_config_invalid', message: string) {
    super(message);
    this.name = 'CodexConfigError';
  }
}

/**
 * 读 config.toml 顶层 model_provider，按 TOML 语义解析，避免引号、转义与多行文本误判。
 *
 * 只有「文件不存在」（`ENOENT` / `ENOTDIR`）才等于「没配 provider，Codex 自己按 openai 处理」；
 * 其余读失败（`EACCES` / `EISDIR` / I/O）是「不知道配了什么」——第一百二十二轮修正：以前一律
 * `catch { return DEFAULT_PROVIDER }`，写路径于是把 `openai` 写进新 rollout 的 `session_meta`，
 * 而用户看到的是「转入成功」；与 r119 的 Grok 摘要覆盖同族（读不出来不许当成没有）。
 * 读不出来的原因由调用方决定怎么披露（`codexEnv()` 会捕获后回落 auth.json；
 * `importTurnsToCodex()` 的写路径直接 fail closed）。
 */
export async function readModelProvider(codexDirPath: string): Promise<string> {
  const configPath = path.join(codexDirPath, 'config.toml');
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (isMissingPathError(error)) return DEFAULT_PROVIDER;
    throw new CodexConfigError(
      'codex_config_unreadable',
      `无法读取 Codex 配置 ${escapeControlChars(configPath)}：${describePathReadFailureReason(error)}；` +
        '读不出当前配置的 model_provider，写出来的会话会与原生不一致——先修好该文件再重试，本次未写入任何内容',
    );
  }
  try {
    return parseModelProvider(raw);
  } catch (error) {
    if (!(error instanceof CodexConfigError)) throw error;
    throw new CodexConfigError(
      error.code,
      `无法解析 Codex 配置 ${escapeControlChars(configPath)}：${error.message}；先修好该文件再重试，本次未写入任何内容`,
    );
  }
}

/** 从 config.toml 原文取顶层 `model_provider`；已读过原文的调用方复用，不再读取文件。 */
export function parseModelProvider(raw: string): string {
  return parseCodexConfig(raw).provider;
}

/** 解析同一份配置并验证 provider；凭据选择复用结果，禁止记录或输出完整配置对象。 */
export function parseCodexConfig(raw: string): { provider: string; config: TomlTable } {
  let config: TomlTable;
  try {
    config = parseToml(raw);
  } catch {
    // TOML 解析器的错误通常带输入片段，可能含 api_key；只给出不包含配置内容的原因。
    throw new CodexConfigError('codex_config_invalid', 'TOML 语法不合法');
  }
  const provider = config.model_provider;
  if (provider !== undefined && (typeof provider !== 'string' || !provider.trim())) {
    throw new CodexConfigError('codex_config_invalid', '顶层 model_provider 必须是非空字符串');
  }
  return { provider: provider ?? DEFAULT_PROVIDER, config };
}

/** rollout 文件名解析结果（对齐上游 `RolloutFileName::parse`）。
 * 普通文件只有一个 id，threadId 与 rolloutId 相同；`thread/revert` 之后文件名变成
 * `rollout-<ts>-<thread_id>_<rollout_id>.jsonl`，**第一个 UUID 是稳定的 thread id**
 * （原生 resume 与 SQLite `threads.id` 都用它），第二个才是这次 revert 的 rollout id。 */
export interface RolloutFileNameParts {
  threadId: string;
  rolloutId: string;
  /** 文件名里的 `YYYY-MM-DDThh-mm-ss`（UTC），原生按它给同 thread 的多份 rollout 排序 */
  timestamp: string;
}

const ROLLOUT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/;

const rolloutUuidSegment = (segment: string): boolean =>
  segment.length === 36 && (segment.match(/-/g) ?? []).length === 4;

/** 解析 rollout 文件名；`.jsonl` 与 `.jsonl.zst` 同一规则。无法解析（不是 rollout 命名、
 * 时间戳段异常、id 段不是 36 位 UUID 形状）返回 null。 */
export function parseRolloutFileName(filePath: string): RolloutFileNameParts | null {
  const base = path.basename(filePath);
  const stem = base.endsWith('.jsonl.zst')
    ? base.slice(0, -'.jsonl.zst'.length)
    : base.endsWith('.jsonl')
      ? base.slice(0, -'.jsonl'.length)
      : null;
  if (stem === null || !stem.startsWith('rollout-')) return null;
  const rest = stem.slice('rollout-'.length);
  // 19 位时间戳 + '-' + 至少一个 36 位 UUID
  if (rest.length < 56) return null;
  const timestamp = rest.slice(0, 19);
  if (rest[19] !== '-' || !ROLLOUT_TIMESTAMP.test(timestamp)) return null;
  const segments = rest.slice(20).split('_');
  if (segments.length > 2) return null;
  const [threadId, rolloutId = threadId] = segments;
  if (!rolloutUuidSegment(threadId) || !rolloutUuidSegment(rolloutId)) return null;
  return { threadId, rolloutId, timestamp };
}

/** 原生 `find_thread_path_by_id_from_filenames` 的取舍顺序：先比文件名时间戳，再比 rollout id。 */
function laterRollout(a: RolloutFileNameParts, b: RolloutFileNameParts): boolean {
  if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp;
  return a.rolloutId.toLowerCase() > b.rolloutId.toLowerCase();
}

/** 从候选路径里挑出属于 threadId、原生 resume 会选中的那一份（最新的 rollout）。 */
export function newestRolloutForThread(paths: Iterable<string>, threadId: string): string | null {
  let bestPath: string | null = null;
  let best: RolloutFileNameParts | null = null;
  for (const p of paths) {
    const parts = parseRolloutFileName(p);
    if (!parts || parts.threadId !== threadId) continue;
    if (best === null || laterRollout(parts, best)) {
      best = parts;
      bestPath = p;
    }
  }
  return bestPath;
}

/** 列表侧去重：同一 thread 可能因 revert 留下多份 rollout，只保留原生 resume 会选中的那一份，
 * 否则同一个会话会在 `sessions` / `recent` 里出现多次、各自带着不同的截断历史。 */
export function preferredRolloutByThread(paths: Iterable<string>): Map<string, string> {
  const best = new Map<string, { path: string; parts: RolloutFileNameParts }>();
  for (const p of paths) {
    const parts = parseRolloutFileName(p);
    if (!parts) continue;
    const current = best.get(parts.threadId);
    if (!current || laterRollout(parts, current.parts)) {
      best.set(parts.threadId, { path: p, parts });
    }
  }
  return new Map([...best].map(([threadId, entry]) => [threadId, entry.path]));
}

/** 按 session id（thread id）定位 rollout 文件，找不到返回 null。
 * 命中按原生规则解析文件名，所以 `thread/revert` 之后的双 id 文件名也能找到；
 * 同一 thread 有多份时取最新的一份。
 * `errors` 传出去后，调用方能区分「确实没有这个会话」与「有位置读不出来、无法确认」。
 * `compressed` 传出去后，调用方能区分「确实没有」与「只有 `.jsonl.zst` 压缩副本」：
 * 后者是 Codex 压缩过的真实会话，Watch 本版读不出内容，不能讲成「不存在」。 */
export async function findRolloutBySessionId(
  sessionsDir: string,
  sessionId: string,
  errors?: string[],
  compressed?: string[],
): Promise<string | null> {
  const files = await newestJsonlPaths(sessionsDir, Number.MAX_SAFE_INTEGER, errors, compressed);
  return newestRolloutForThread(files, sessionId);
}

/** 同一 thread 的全部 rollout 文件（明文 + 仅在无同名明文时计入的压缩副本），按原生文件名顺序从旧到新。 */
export async function rolloutFilesForThread(
  sessionsDir: string,
  threadId: string,
  errors?: string[],
  compressed?: string[],
): Promise<string[]> {
  const plain = await newestJsonlPaths(sessionsDir, Number.MAX_SAFE_INTEGER, errors, compressed);
  const paths = [...plain, ...(compressed ?? [])].filter((p) => parseRolloutFileName(p)?.threadId === threadId);
  paths.sort((a, b) => {
    const pa = parseRolloutFileName(a)!;
    const pb = parseRolloutFileName(b)!;
    return laterRollout(pa, pb) ? 1 : laterRollout(pb, pa) ? -1 : 0;
  });
  return paths;
}

type CodexHistoryMode = 'legacy' | 'paginated' | 'unknown';

function normalizeHistoryMode(raw: string | null | undefined): CodexHistoryMode {
  if (raw === 'paginated') return 'paginated';
  if (raw === undefined || raw === null || raw === 'legacy') return 'legacy';
  return 'unknown';
}

function combineHistoryModes(declared: CodexHistoryMode, header: CodexHistoryMode): CodexHistoryMode {
  if (declared === 'paginated' || header === 'paginated') return 'paginated';
  if (declared === 'legacy' && header === 'legacy') return 'legacy';
  return 'unknown';
}

async function canonicalPathKey(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function withoutZstSuffix(filePath: string): string {
  return filePath.endsWith('.jsonl.zst') ? filePath.slice(0, -'.zst'.length) : filePath;
}

/**
 * 两份路径是否指向同一份 rollout：明文与同名 `.jsonl.zst` 是同一份的两种形态
 *（原生 `existing_rollout_path()` 也这样看，读取侧 read-authority.ts 的 `sameRolloutPath` 同口径）。
 * 状态库行指向压缩副本、同名明文已展开时，直接比较原路径会把它误判成另一份 rollout。
 */
async function sameRolloutPathKey(a: string, b: string): Promise<boolean> {
  return (await canonicalPathKey(withoutZstSuffix(a))) === (await canonicalPathKey(withoutZstSuffix(b)));
}

/**
 * Codex 追加 / 重写目标前的资格守卫（第 673 轮）。
 *
 * 链记录里的 filePath 只说明「上次写的是哪份文件」，不说明原生 resume 现在会打开哪份。
 * `thread/revert` 之后同一条 thread 有多份不可变 rollout：原生按 `state_*.sqlite` 的
 * `threads.rollout_path` 选择（paginated 线程即使该行失效也不会回退扫描），向旧分片追加
 * 的记录对 resume 与分页投影都不可见。这里在写前做同一口径的只读判定：
 * - 状态库指向另一份 rollout → `codex_target_superseded`（fail closed，提示 adopt 改指）；
 * - 目标当前是 paginated 历史 → `codex_paginated_append_unsupported`（Watch 尚不写 ordinal）；
 * - 状态库读不出来且同 thread 有多份 → `codex_target_unverifiable`；
 * - 只有唯一一份、或状态库明确指向它且是 legacy → 放行。
 *
 * 判定只用「正面证据」阻断：没有状态库时按原生文件名回退（时间戳 → rollout id），
 * 不拿 mtime 猜。归档 / 压缩目标由更早的检查给各自的 code，这里不抢答。
 */
export async function assertCodexAppendTarget(ref: SessionRef): Promise<void> {
  if (!ref.filePath) return;
  if (isArchivedSessionPath(ref.filePath) || isCompressedRolloutPath(ref.filePath)) return;
  const parts = parseRolloutFileName(ref.filePath);
  if (!parts) {
    throw new PreflightBlockedError({
      code: 'codex_target_unidentified',
      sessionId: ref.sessionId,
      message:
        `目标 Codex 会话文件名无法解析成 rollout 形状（${escapeControlChars(ref.filePath)}）：无法确认它属于哪条稳定线程、原生 resume 会不会打开它；` +
        '本次未写入任何内容——用 watch adopt codex --session <thread-id> 重新绑定原生会话，或核对目标路径后重试',
      hint: '未写入任何内容；用 watch adopt codex --session <thread-id> 重新绑定原生会话，或核对目标路径后重试。',
    });
  }
  const threadId = parts.threadId;
  let boundInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    boundInfo = await lstat(ref.filePath);
  } catch (error) {
    // 目标文件不存在：importTurnsToCodex 沿用既有行为新建会话，不在这里阻断
    if (isMissingPathError(error)) return;
    throw new PreflightBlockedError({
      code: 'codex_target_unverifiable',
      sessionId: ref.sessionId,
      message:
        `无法读取目标 Codex 会话文件（${escapeControlChars(ref.filePath)}）：${describePathReadFailureReason(error)}；` +
        '本次未写入任何内容——先恢复该路径的可访问性再重试',
      hint: '未写入任何内容；先恢复该文件的可访问性再重试。',
    });
  }
  if (!boundInfo.isFile()) {
    throw new PreflightBlockedError({
      code: 'codex_target_unverifiable',
      sessionId: ref.sessionId,
      message:
        `目标 Codex 会话路径现在不是普通文件（${escapeControlChars(ref.filePath)}，被同名目录或设备文件占住了？）；` +
        '本次未写入任何内容——先恢复该路径再重试',
      hint: '未写入任何内容；先恢复该路径为普通文件再重试。',
    });
  }

  // 原生状态库与同 thread 的兄弟 rollout 都跟会话文件自己的数据目录走：
  // 链映射可能来自设置过另一个 CODEX_HOME 的那次命令（第 307 轮的锁路径同源）。
  const home = codexHomeForSessionFile(ref.filePath) ?? codexDir();

  const superseded = (currentPath: string, authority: string, currentMode: CodexHistoryMode): never => {
    const paginatedNote =
      currentMode === 'paginated'
        ? '；注意：原生当前 rollout 是 paginated 历史，重新绑定后 Watch 仍不能直接追加，需要改用 watch new codex 或 watch import-codex'
        : '';
    throw new PreflightBlockedError({
      code: 'codex_target_superseded',
      sessionId: ref.sessionId,
      message:
        `目标 Codex 会话文件已被同一线程的更新 rollout 取代（链绑定：${escapeControlChars(ref.filePath)}；` +
        `原生当前：${escapeControlChars(currentPath)}；依据：${authority}）：继续写入旧分片对原生 resume 不可见，也不会出现在原生分页历史里；` +
        `本次未写入任何内容——先用 watch adopt codex --session ${escapeControlChars(threadId)} 重新绑定最新 rollout 再试${paginatedNote}`,
      hint: `未写入任何内容；先用 watch adopt codex --session ${escapeControlChars(threadId)} 重新绑定最新 rollout 再重试${paginatedNote}。`,
    });
  };

  const paginated = (): never => {
    throw new PreflightBlockedError({
      code: 'codex_paginated_append_unsupported',
      sessionId: ref.sessionId,
      message:
        '目标 Codex 会话使用 paginated 分页历史（history_mode=paginated）：Watch 追加的记录不带顶层 ordinal/history_base，' +
        '原生分页投影会跳过它们，resume 与历史页可能只看到部分内容；本次未写入任何内容——' +
        '请改用 watch new codex 新建一个 Watch 可写的目标会话，或用 watch import-codex 让 Codex 自己创建线程后再交接',
      hint: '未写入任何内容；改用 watch new codex 新建目标会话，或用 watch import-codex 让 Codex 自己创建线程。',
    });
  };

  const unverifiable = (reason: string, next: string): never => {
    throw new PreflightBlockedError({
      code: 'codex_target_unverifiable',
      sessionId: ref.sessionId,
      message: `无法确认目标 Codex 会话当前由哪一份 rollout 承载：${reason}；本次未写入任何内容——${next}`,
      hint: `未写入任何内容；${next}。`,
    });
  };

  const requireWritableMode = async (declared: CodexHistoryMode): Promise<void> => {
    const meta = await readCodexRolloutMetaSummary(ref.filePath);
    if (!meta.ok) {
      return unverifiable(
        `目标文件首行 session_meta 读不出来（${meta.reason}）`,
        '先确认该文件内容可读再重试',
      );
    }
    const effective = combineHistoryModes(declared, meta.historyMode);
    if (effective === 'paginated') paginated();
    if (effective === 'unknown') {
      unverifiable(
        '无法识别目标会话的 history_mode（既不是 legacy 也不是 paginated，可能是更新版本的格式）',
        '先确认 Codex 版本与目标文件格式，或改用 watch new codex 新建目标会话',
      );
    }
  };

  const lookup: CodexStateThreadLookup = await lookupCodexStateThread(home, threadId);

  if (lookup.kind === 'row') {
    if (lookup.row.archived) {
      throw new PreflightBlockedError({
        code: 'target_archived',
        sessionId: ref.sessionId,
        message:
          `原生线程索引显示目标 Codex 会话已归档（${escapeControlChars(ref.filePath)}）：归档会话原生默认不列、resume 也不恢复；` +
          '本次未写入任何内容——先在 Codex 里取消归档（恢复）这条会话，再重试，或改选其它目标会话',
        hint: '未写入任何内容；先在 Codex 里取消归档（恢复）这条会话再重试，或改选其它目标会话。',
      });
    }
    const declared = normalizeHistoryMode(lookup.row.historyMode);
    const rawPath = lookup.row.rolloutPath;
    if (!rawPath) {
      if (declared === 'paginated') {
        throw new PreflightBlockedError({
          code: 'codex_target_unresolvable',
          sessionId: ref.sessionId,
          message:
            '原生线程索引把目标线程标记为 paginated，但这一行没有 rollout_path：原生 resume 也无法定位当前分片；' +
            '本次未写入任何内容——先在 Codex 里修复 / 恢复这条线程（或重新打开它让索引重建），再重试',
          hint: '未写入任何内容；先在 Codex 里修复 / 恢复这条线程，再重试。',
        });
      }
    } else {
      const rowPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(home, rawPath);
      const meta = await readCodexRolloutMetaSummary(rowPath);
      if (meta.ok && (meta.sessionId === null || meta.sessionId === threadId)) {
        const currentMode = combineHistoryModes(declared, meta.historyMode);
        if (!(await sameRolloutPathKey(rowPath, ref.filePath))) {
          superseded(rowPath, `状态库 ${escapeControlChars(lookup.dbPath)} 的 threads.rollout_path`, currentMode);
        }
        if (currentMode === 'paginated') paginated();
        if (currentMode === 'unknown') {
          unverifiable(
            '状态库与目标文件都声明了无法识别的 history_mode',
            '先确认 Codex 版本与目标文件格式，或改用 watch new codex 新建目标会话',
          );
        }
        return;
      }
      if (declared === 'paginated') {
        const detail = meta.ok
          ? `状态库指向的 rollout ${escapeControlChars(rowPath)} 的 session_meta.id 与线程 id 不一致`
          : `状态库指向的 rollout ${escapeControlChars(rowPath)} 读不出来（${meta.reason}）`;
        throw new PreflightBlockedError({
          code: 'codex_target_unresolvable',
          sessionId: ref.sessionId,
          message:
            `无法解析目标 Codex 会话在原生索引中的当前 rollout：${detail}；` +
            '原生 resume 对 paginated 线程同样会失败，也不会回退到旧分片；本次未写入任何内容——' +
            '先在 Codex 里修复 / 恢复这条线程（或用 watch adopt codex --session <thread-id> 改选），再重试',
          hint: '未写入任何内容；先在 Codex 里修复 / 恢复这条线程，再重试。',
        });
      }
      // legacy / unknown：按原生规则回退到文件名顺序
    }
  }

  const scanErrors: string[] = [];
  const compressed: string[] = [];
  const scanned = await rolloutFilesForThread(path.join(home, 'sessions'), threadId, scanErrors, compressed);

  // 目录扫描不完整时，scanned 可能只是「能读到的那几份」，不能拿它当同 thread 的完整候选集：
  // 被普通文件占住的日期路径或读不出来的目录里可能有更新的 rollout，继续按文件名顺序放行
  // 会写进原生 resume 看不到的旧分片。收集点已经转义过路径，这里只做码点与条数裁剪。
  if (scanErrors.length) {
    const shown = scanErrors.slice(0, 3).map((error) => clipCodePointsToWidth(error, 160)).join('；');
    unverifiable(
      `无法完整扫描同一线程的 rollout 候选（${scanErrors.length} 处读不出来：${shown}${scanErrors.length > 3 ? `；另有 ${scanErrors.length - 3} 处` : ''}）`,
      '先修复 Codex 会话目录的可读性、恢复被普通文件占住的日期路径，再重试',
    );
  }

  if (lookup.kind === 'unsupported' || lookup.kind === 'error') {
    const dbLabel =
      lookup.kind === 'unsupported'
        ? `原生状态库 ${escapeControlChars(lookup.dbPath)} 不支持读取（${lookup.reason}）`
        : lookup.dbPath
          ? `原生状态库 ${escapeControlChars(lookup.dbPath)} 读不出来（${lookup.reason}）`
          : `原生状态库读不出来（${lookup.reason}）`;
    if (scanned.length > 1) {
      unverifiable(
        `${dbLabel}；同一线程有 ${scanned.length} 份 rollout`,
        '先修复原生状态库 state_*.sqlite 的可读性（权限或损坏），或让该线程只保留一份 rollout 后重试',
      );
    }
    if (scanned.length === 1 && !(await sameRolloutPathKey(scanned[0]!, ref.filePath))) {
      const onlyMeta = await readCodexRolloutMetaSummary(scanned[0]!);
      superseded(scanned[0]!, '文件名顺序（状态库不可读时的原生回退）', onlyMeta.ok ? onlyMeta.historyMode : 'unknown');
    }
    await requireWritableMode('legacy');
    return;
  }

  // 状态库不存在 / 没有这条线程：原生按文件名顺序（时间戳 → rollout id）回退。
  const candidates = scanned.length > 0 ? scanned : [ref.filePath];
  const newest = candidates[candidates.length - 1]!;
  if (!(await sameRolloutPathKey(newest, ref.filePath))) {
    const newestMeta = await readCodexRolloutMetaSummary(newest);
    superseded(
      newest,
      lookup.kind === 'no-db' ? '文件名顺序（原生状态库不存在）' : '文件名顺序（原生状态库没有这条线程）',
      newestMeta.ok ? newestMeta.historyMode : 'unknown',
    );
  }
  await requireWritableMode('legacy');
}

/**
 * 验证文件名能被 codex 的 parse_timestamp_uuid_from_filename 解析（对齐 validate_rollout_filename）。
 * 单 id 与 `thread/revert` 的双 id 形状都合法；少一段 / 多一段 / id 段不是 UUID 形状仍拒绝。 */
export function validateRolloutFilename(filePath: string): void {
  const base = path.basename(filePath);
  const stem = base.endsWith('.jsonl.zst')
    ? base.slice(0, -'.jsonl.zst'.length)
    : base.endsWith('.jsonl')
      ? base.slice(0, -'.jsonl'.length)
      : base;
  const rest = stem.startsWith('rollout-') ? stem.slice('rollout-'.length) : null;
  if (rest === null || rest.length < 56) {
    throw new Error(`rollout 文件名缺少前缀或过短: ${escapeControlChars(stem)}`);
  }
  if (rest[19] !== '-' || !ROLLOUT_TIMESTAMP.test(rest.slice(0, 19))) {
    throw new Error(`rollout 文件名时间戳段格式异常: ${escapeControlChars(stem)}`);
  }
  if (parseRolloutFileName(filePath) === null) {
    throw new Error(`rollout 文件名 UUID 段不合法: ${escapeControlChars(stem)}`);
  }
}

const tsSeconds = (timestamp: string): number | null => {
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
};

/** UnifiedTurn[] → Codex rollout v1 wire 行（Simple，对齐 build_codex_lines / CodexRolloutBuilder） */
export function buildCodexLines(
  turns: UnifiedTurn[],
  sessionId: string,
  cwd: string,
  provider: string,
  identity: CodexIdentity,
  now: Date,
  opts?: {
    includeMeta?: boolean;
    requireUser?: boolean;
    /** 追加写的既有会话已经累计过的用量：`total_token_usage` 要接着涨，不能从头算 */
    initialUsage?: TokenUsage;
  },
): string[] {
  const importTs = now.toISOString(); // RFC3339 millis，所有 record 统一用导入时刻
  const lines: string[] = [];
  let responseItemBytes = 0;
  let lastModelVisibleTokens = 0;
  let turn: { turnId: string; startedAt: number | null } | null = null;
  let turnUsage: TokenUsage | undefined;
  let turnIncomplete = false;
  let userCount = 0;
  const requireUser = opts?.requireUser ?? true;
  const includeMeta = opts?.includeMeta ?? true;

  const push = (type: string, payload: Record<string, unknown>): void => {
    lines.push(JSON.stringify({ timestamp: importTs, type, payload }));
  };

  if (includeMeta) {
    push('session_meta', {
      session_id: sessionId,
      id: sessionId,
      timestamp: importTs,
      cwd,
      originator: identity.originator,
      source: identity.source,
      model_provider: provider,
      cli_version: identity.cliVersion ?? FALLBACK_CLI_VERSION,
    });
  }

  // 原生 rollout 的 `total_token_usage` 是**整条会话的累计**，`last_token_usage` 才是这一轮
  // （本机 524 个 rollout、493 个含 3 条以上 token_count 的文件全部单调不减，如 191 条事件的
  // 文件 `total_tokens` 从 59445 涨到 28394619），而 `codexSessionUsage()` 正是「取最后一条的
  // `total_token_usage`」。以前这里把同一份「本轮」用量同时写进两个字段，于是 Watch 自己转出的
  // N 轮会话在 `watch usage` 里只剩最后一轮（2026-11-09 实测两轮 100+10 / 200+20 的会话报 200/20）。
  const sessionTotal = {
    inputTokens: opts?.initialUsage?.inputTokens ?? 0,
    outputTokens: opts?.initialUsage?.outputTokens ?? 0,
    totalTokens: (opts?.initialUsage?.inputTokens ?? 0) + (opts?.initialUsage?.outputTokens ?? 0),
  };

  const closeTurn = (completedAt: number | null): void => {
    if (!turn) return;
    // 没有真实用量时 `total_tokens` 退成「目前可见内容 / 4」的估算值，它本身就是累计的，
    // 不能再往 sessionTotal 上叠；只保留一份下界，避免累计值倒退（原生从不倒退）。
    const lastTotalTokens = turnUsage ? turnUsage.inputTokens + turnUsage.outputTokens : lastModelVisibleTokens;
    if (turnUsage) {
      sessionTotal.inputTokens += turnUsage.inputTokens;
      sessionTotal.outputTokens += turnUsage.outputTokens;
      sessionTotal.totalTokens += lastTotalTokens;
    } else {
      sessionTotal.totalTokens = Math.max(sessionTotal.totalTokens, lastTotalTokens);
    }
    const last = {
      input_tokens: turnUsage?.inputTokens ?? 0,
      cached_input_tokens: 0,
      output_tokens: turnUsage?.outputTokens ?? 0,
      reasoning_output_tokens: 0,
      total_tokens: lastTotalTokens,
    };
    const cumulative = {
      input_tokens: sessionTotal.inputTokens,
      cached_input_tokens: 0,
      output_tokens: sessionTotal.outputTokens,
      reasoning_output_tokens: 0,
      total_tokens: sessionTotal.totalTokens,
    };
    push('event_msg', {
      type: 'token_count',
      info: { total_token_usage: cumulative, last_token_usage: last, model_context_window: null },
      rate_limits: null,
    });
    if (!turnIncomplete) {
      push('event_msg', {
        type: 'task_complete',
        turn_id: turn.turnId,
        last_agent_message: null,
        started_at: turn.startedAt,
        completed_at: completedAt,
      });
    }
    turn = null;
  };

  for (const t of turns) {
    if (!turnHasContent(t)) continue;
    if (t.role === 'user') {
      closeTurn(null);
      turnUsage = undefined;
      turnIncomplete = false;
      userCount += 1;
      const startedAt = tsSeconds(t.timestamp);
      const turnId = randomUUID();
      push('event_msg', { type: 'task_started', turn_id: turnId, started_at: startedAt, model_context_window: null });
      push('turn_context', { turn_id: turnId, cwd });
      push('event_msg', { type: 'user_message', message: t.text });
      responseItemBytes += Buffer.byteLength(t.text);
      // 附件按原生 ContentItem 写回用户轮（见 codex/media.ts）：input_image 只接受 URL，
      // inline 数据重新拼成 data URI；文件 / 音频类型没有通用块，落成正文说明。
      // 以前这里完全不看 turn.events，图片转入 Codex 后原始数据消失，两边都没有披露。
      const userContent = codexUserTurnContent(t);
      push('response_item', {
        type: 'message',
        id: `msg_${randomUUID()}`,
        role: 'user',
        content: [
          ...userContent.texts.map((text) => ({ type: 'input_text', text })),
          ...userContent.items,
        ],
        internal_chat_message_metadata_passthrough: { turn_id: turnId },
      });
      turn = { turnId, startedAt };
    } else {
      // 同一用户轮内的多条助手记录各自可能带用量（一次用户提问可以有多次模型调用）：
      // 累加，与解析侧对同一轮多条 token_count 的 addUsage 同口径。后一条没有用量时
      // 不得把前面已经累计到的真实用量清掉。
      if (t.usage) turnUsage = addUsage(turnUsage, t.usage);
      turnIncomplete = t.incomplete === true;
      if (!turn) {
        if (requireUser) continue; // assistant 前无进行中 turn，跳过
        const startedAt = tsSeconds(t.timestamp);
        const turnId = randomUUID();
        push('event_msg', { type: 'task_started', turn_id: turnId, started_at: startedAt, model_context_window: null });
        push('turn_context', { turn_id: turnId, cwd });
        turn = { turnId, startedAt };
      }
      let lastCallId: string | undefined;
      const finalText = t.text.trim();
      // 助手侧附件没有原生块可写（`input_image` 只在 user content 里成立），只能落占位文本。
      // 纯图片助手轮如果只写 commentary，parse 会把占位当成 turn.text，而 round-trip 期望
      // 仍是空正文——导入直接失败。让最后一个附件占位成为终稿，正文口径才两边一致。
      const assistantAttachments = (t.events ?? []).filter((ev) => ev.kind === 'text' && ev.attachment);
      const placeholderFinal = !finalText && assistantAttachments.length > 0 ? assistantAttachments.at(-1)! : null;
      for (const ev of t.events ?? []) {
        if (ev.kind === 'text' && (ev.detail ?? ev.summary).trim() === finalText) continue;
        if (placeholderFinal && ev === placeholderFinal) continue;
        emitCodexEvent(ev, push, lastCallId, (id) => {
          lastCallId = id;
        }, cwd, turn.turnId);
        responseItemBytes += Buffer.byteLength(ev.detail ?? ev.summary);
      }
      if (placeholderFinal) {
        const text = (placeholderFinal.detail ?? placeholderFinal.summary).trim();
        responseItemBytes += Buffer.byteLength(text);
        lastModelVisibleTokens = Math.floor(responseItemBytes / 4);
        push('event_msg', { type: 'agent_message', message: text, phase: 'final_answer' });
        push('response_item', {
          type: 'message',
          id: `msg_${randomUUID()}`,
          role: 'assistant',
          phase: 'final_answer',
          content: [{ type: 'output_text', text }],
          internal_chat_message_metadata_passthrough: { turn_id: turn.turnId },
        });
      } else if (finalText) {
        responseItemBytes += Buffer.byteLength(t.text);
        lastModelVisibleTokens = Math.floor(responseItemBytes / 4);
        const phase = turnIncomplete ? 'partial_answer' : 'final_answer';
        push('event_msg', { type: 'agent_message', message: t.text, phase });
        push('response_item', {
          type: 'message',
          id: `msg_${randomUUID()}`,
          role: 'assistant',
          phase,
          content: [{ type: 'output_text', text: t.text }],
          internal_chat_message_metadata_passthrough: { turn_id: turn.turnId },
        });
      } else {
        lastModelVisibleTokens = Math.floor(responseItemBytes / 4);
      }
    }
  }
  if (userCount === 0 && requireUser) {
    throw new Error('没有可迁移的用户消息（无法构建可续聊的 Codex 会话）');
  }
  if (!includeMeta && lines.length === 0) return [];
  const lastTs = [...turns].reverse().find((t) => turnHasContent(t) && tsSeconds(t.timestamp) !== null);
  closeTurn(lastTs ? tsSeconds(lastTs.timestamp) : null);
  return lines;
}

/** 来源工具入参里可以带进 `exec_command.workdir` 的绝对路径工作目录（其余形状由披露负责）。 */
function sourceExecWorkdir(ev: ProcessEvent): string | undefined {
  const input = ev.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  return usableBashWorkdir((input as Record<string, unknown>).workdir);
}

function wrapExecInput(name: string, input: string, cwd: string, workdir = cwd): string {
  if (name !== 'exec' || isCodexExecScript(input)) return input;
  return `const r = await tools.exec_command({cmd:${JSON.stringify(input)},workdir:${JSON.stringify(workdir)},yield_time_ms:10000,max_output_tokens:4000}); text(r.output);\n`;
}

/**
 * 写后校验的期望（`verifyWrittenTurns` 的 `expectToolCall`）：与写入共用
 * `codexToolInput()` / `wrapExecInput()`，再按 parser 的规则给出回读形状——
 * `parseToolInput()` 解得出对象就取对象，否则 exec 取解码后的命令、其余取写入文本。
 * 与 parser 同一套派生，才不会把「JSON 文本回读成对象」误报成入参不一致。
 */
export function expectCodexToolCall(ev: ProcessEvent, cwd: string): { name: unknown; input: unknown } {
  const name = toCodexToolName(ev.name ?? 'tool');
  const workdir = sourceExecWorkdir(ev) ?? cwd;
  const written = wrapExecInput(name, codexToolInput(ev, name), cwd, workdir);
  const detail = name === 'exec' ? extractExecCommand(written) : written;
  return { name, input: parseToolInput(written) ?? detail };
}

function pushCommentary(
  push: (type: string, payload: Record<string, unknown>) => void,
  text: string,
  turnId: string,
  generatedMirror = false,
): void {
  push('event_msg', { type: 'agent_message', message: text, phase: 'commentary' });
  push('response_item', {
    type: 'message',
    id: `msg_${randomUUID()}`,
    role: 'assistant',
    phase: 'commentary',
    content: [{ type: 'output_text', text }],
    internal_chat_message_metadata_passthrough: {
      turn_id: turnId,
      ...(generatedMirror ? { watch_generated_commentary: true } : {}),
    },
  });
}

function emitCodexEvent(
  ev: ProcessEvent,
  push: (type: string, payload: Record<string, unknown>) => void,
  lastCallId: string | undefined,
  setLastCallId: (id: string) => void,
  cwd: string,
  turnId: string,
): void {
  const meta = { turn_id: turnId };
  if (ev.kind === 'thinking') {
    const text = (ev.detail ?? ev.summary).trim();
    if (!text) return;
    push('response_item', {
      type: 'reasoning',
      id: `rs_${randomUUID().replace(/-/g, '')}`,
      summary: [{ type: 'summary_text', text }],
      internal_chat_message_metadata_passthrough: meta,
    });
    if (text !== ENCRYPTED_THINKING) pushCommentary(push, `思考: ${text}`, turnId, true);
    return;
  }
  if (ev.kind === 'tool_call') {
    const callId = ev.callId || `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    setLastCallId(callId);
    const name = toCodexToolName(ev.name ?? 'tool');
    // 写出的 input 与下面的回显必须同源：parser 用回读到的入参重建回显来识别并跳过它。
    const text = codexToolInput(ev, name);
    const input = wrapExecInput(name, text, cwd, sourceExecWorkdir(ev) ?? cwd);
    push('response_item', {
      type: 'custom_tool_call',
      id: `ctc_${randomUUID().replace(/-/g, '')}`,
      status: 'completed',
      call_id: callId,
      name,
      input,
      internal_chat_message_metadata_passthrough: meta,
    });
    // 回显必须与 parser 的 detail 同源：exec 记录的 detail 是 `extractExecCommand(写入的
    // input)`（回读时把脚本解码成命令）。直接用 `text` 当回显，在 text 本身已是 exec 脚本时
    // 会与解码结果对不上，`isGeneratedCommentaryMirror()` 认不出它，回读就多出一条过程文本。
    const shown = name === 'exec' ? extractExecCommand(input) : `${name}: ${text}`;
    pushCommentary(push, clipCodePointsToWidth(shown, 200), turnId, true);
    return;
  }
  if (ev.kind === 'tool_result') {
    const callId = ev.callId || lastCallId || `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    push('response_item', {
      type: 'custom_tool_call_output',
      id: `ctco_${randomUUID()}`,
      call_id: callId,
      output: ev.detail ?? ev.summary,
      internal_chat_message_metadata_passthrough: meta,
    });
    return;
  }
  if (ev.kind === 'text') {
    // 带附件的 text 事件：Codex 的 assistant 侧没有图片 / 音频块可写，
    // 只能把占位文本落成 commentary——原始数据由 describeAttachmentLoss() 披露。
    const text = (ev.detail ?? ev.summary).trim();
    if (!text) return;
    pushCommentary(push, text, turnId);
  }
}

/**
 * 写出侧的受控降级（round-trip 校验的期望模型）：用户轮与 `codexUserTurnContent()` 共用，
 * 助手轮的纯附件轮补上终稿占位。写出侧写入的 `input_text` 会按 `\n\n` 拼回正文，媒体块反解成
 * 带 attachment 的事件（不进正文）。期望文本因此与真读回来的完全一致，若两边写法分叉
 * （例如只改一侧的占位），round-trip 会当场失败而不是静默通过。
 */
function expectCodexRoundTrip(turns: UnifiedTurn[]): UnifiedTurn[] {
  let droppedUser = false;
  const projected = turns.map((turn): UnifiedTurn | null => {
    // 写入循环 `if (!turnHasContent(t)) continue;` 根本不写这一轮：期望侧不能给它补占位，
    // 否则回读里没有它、两侧轮数永远对不上（第 710 轮）。用户轮被跳过时，
    // 后续助手轮在回读里会并入更早的一轮，下面的 slice 仍按 !sawUser 分支处理。
    if (!turnHasContent(turn)) {
      if (turn.role === 'user') droppedUser = true;
      return null;
    }
    if (turn.role !== 'user') {
      // 纯附件助手轮：build 把最后一个附件占位写成 final_answer，parse 会把它当正文
      if (!turn.text.trim()) {
        const last = (turn.events ?? []).filter((e) => e.kind === 'text' && e.attachment).at(-1);
        const text = last ? (last.detail ?? last.summary).trim() : '';
        if (text) return { ...turn, text };
      }
      return turn;
    }
    const { texts } = codexUserTurnContent(turn);
    if (texts.length === 0) return turn;
    // parse 对用户正文依次做内部上下文丢弃与 normalizeUserText(stripCodexRequestWrapper(...))；
    // 期望只搬原文会让合法写入被判「首条 user 消息未出现在写出的会话中」。
    const kept = texts
      .filter((text) => !isInternalCodexContext(text))
      .map((text) => normalizeUserText(stripCodexRequestWrapper(text)))
      .filter((text): text is string => Boolean(text));
    if (kept.length === 0) {
      // 正文全被回读归一掉：带附件事件的轮 parse 仍会保留，不能丢
      if ((turn.events ?? []).some((e) => e.attachment)) return turn;
      droppedUser = true;
      return null;
    }
    return { ...turn, text: kept.join('\n\n') };
  }).filter((turn): turn is UnifiedTurn => turn !== null);
  // 整轮被丢弃的用户轮之后，parse 在首条被接受 user 之前连助手轮一起丢（!sawUser 分支）
  if (!droppedUser) return projected;
  const firstUser = projected.findIndex((t) => t.role === 'user');
  return firstUser < 0 ? [] : projected.slice(firstUser);
}

/**
 * 写后校验的完整期望投影。用户轮被丢弃后两侧助手轮会变相邻，回读时 `ensureAssistant`
 * 把它们并成一楼、`acceptAssistant` 以最后一段正文覆盖（codex/parse.ts）；期望侧必须按
 * 同一规则重建，否则合法交接被自己的 round-trip 校验拒绝（第 710 轮）。
 */
function expectCodexWritten(turns: UnifiedTurn[]): UnifiedTurn[] {
  return mergeConsecutiveAssistant(
    expectNormalizedUserText(expectCodexRoundTrip(turns)),
    (prev, next) => (next.trim() ? next : prev),
  );
}

/** 统一时间线 → 原生会话：无 into 则新建；有 into 且文件在则追加；replace 则整文件重写 */
export async function importTurnsToCodex(
  turns: UnifiedTurn[],
  cwd: string,
  into?: SessionRef,
  opts?: ImportTurnsOpts,
  buildOpts?: { includeMeta?: boolean; requireUser?: boolean },
): Promise<SessionRef> {
  if (!path.isAbsolute(cwd)) {
    throw new Error(`cwd 必须是绝对路径: ${escapeControlChars(cwd)}`);
  }
  // 回读时 ensureAssistant 会把相邻 assistant 记录并成一轮；写入前先收敛，否则期望比
  // 回读多一轮，合法导入被自己的 round-trip 校验拒绝（与 grok / opencode 导出同一处理）。
  turns = mergeConsecutiveAssistant(turns);
  // 目标在归档目录里（`<CODEX_HOME>/archived_sessions/`）时同样必须在任何读写之前拒绝：
  // 归档线程原生默认不列、`codex resume` 也不恢复它，往那里写字面意义上“成功”（文件可写、
  // round-trip 也过），但用户在原生里根本看不到、也续不上这条会话——等于假装交接完成。
  if (into?.filePath && isArchivedSessionPath(into.filePath)) {
    throw new PreflightBlockedError({
      code: 'target_archived',
      sessionId: into.sessionId,
      message:
        `目标 Codex 会话已归档（${escapeControlChars(into.filePath)}）：归档会话原生默认不列、resume 也不恢复，Watch 只按只读来源解析它；本次未写入任何内容——先在 Codex 里对这个会话执行“取消归档 / 恢复”，让它回到 sessions 日期目录后再重试，或改选其它目标会话`,
      hint: '未写入任何内容；先在 Codex 里取消归档（恢复）这条会话，再重试，或改选其它目标会话。',
    });
  }
  // 目标本身是 Codex 压缩副本时必须在任何读写之前拒绝（第 619 轮）。
  // 追加会把明文写在 zstd 帧之后：解压流读到帧尾就停，那些行既不进会话，写后校验也
  // 发现不了——临时副本名不再以 `.zst` 结尾，parse 按明文解析，恰好看到追加的行而通过。
  // replace 同样不能做：会把整个压缩副本替换成同名普通文本，原生再也解不开。
  if (into?.filePath && isCompressedRolloutPath(into.filePath)) {
    throw new PreflightBlockedError({
      code: 'target_compressed',
      sessionId: into.sessionId,
      message:
        `目标 Codex 会话文件是压缩副本（.jsonl.zst），不能追加或重写：Watch 只按解压流读取它，明文写入会被解压流忽略，整份重写还会把副本替换成普通文本；本次未写入任何内容——先在 Codex 里继续该会话让它重新展开为 .jsonl 再重试，或改选其它目标会话`,
      hint: '未写入任何内容；先在 Codex 里继续该会话让它重新展开为 .jsonl 再重试，或改选其它目标会话。',
    });
  }
  const now = new Date();
  const provider = await readModelProvider(codexDir());
  const identity = await detectCodexIdentity(path.join(codexDir(), 'sessions'));

  if (into?.filePath && opts?.replace) {
    if (turns.length === 0) return into;
    await assertCodexAppendTarget(into);
    await mkdir(path.dirname(into.filePath), { recursive: true });
    const lines = buildCodexLines(turns, into.sessionId, cwd, provider, identity, now);
    await writeFileAtomic(into.filePath, lines.join('\n') + '\n', {
      backup: true,
      verify: async (tmp) =>
        verifyWrittenTurns({
          parse: (p) => parseCodexSession({ ...into, filePath: p }),
          filePath: tmp,
          turns,
          provider: 'codex',
          expect: expectCodexWritten,
          expectToolCall: (ev) => expectCodexToolCall(ev, cwd),
        }),
    });
    return into;
  }

  if (into?.filePath) {
    // 追加前只需要两项事实：目标还在不在、是不是旧版 event_msg-only 时间线。这里流式扫一遍，
    // 不把既有 rollout 留在内存里（第一百二十轮）：整份 `readFile` 在超过 V8 字符串上限
    // （约 512 MB，与 r84 同族）时抛没有 `code` 的 `Invalid string length`，于是完好大会话
    // 被讲成「读取既有 Codex 会话文件失败」而拒绝追加——而真正的写入（`appendFileAtomic`）
    // 与 round-trip 校验本来就是流式的，整份读没有任何用处。
    let existingExists = true;
    let legacy = false;
    try {
      legacy = await isLegacyEventMsgRollout(iterateFileLines(into.filePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        existingExists = false;
      } else {
        throw new Error(
          `读取既有 Codex 会话文件失败：${describePathReadFailureReason(error)}（${escapeControlChars(into.filePath)}）；未写入，避免破坏既有历史`,
        );
      }
    }
    if (existingExists) {
      if (turns.length === 0) return into;
      if (legacy) {
        throw new Error(
          `目标 Codex 会话是旧版 event_msg-only 格式，不支持直接追加现代 response_item 记录（${escapeControlChars(into.filePath)}）；追加会翻转解析时间线、让既有对话从 Watch 视图消失；本次未写入任何内容，请改用新建目标会话或以覆盖模式重建后再转入`,
        );
      }
      // 写前资格：链记录指向旧 rollout / paginated 历史时，写入对原生 resume 不可见。
      // 放在读取既有文件之后、任何写入之前；replace 分支同样经过这一道（防绕过层）。
      await assertCodexAppendTarget(into);
      // 追加到既有 rollout：它可能已经累计过一大笔用量，`total_token_usage` 必须接着涨。
      // 从 0 起算会让 `codexSessionUsage()`（取最后一条 `total_token_usage`）只剩这次追加的部分，
      // 既有历史全部凭空消失。读不出来就抛错（写路径 fail closed），不猜一个数。
      const priorUsage = await codexSessionUsage(into);
      const lines = buildCodexLines(turns, into.sessionId, cwd, provider, identity, now, {
        includeMeta: false,
        requireUser: false,
        initialUsage: priorUsage ?? undefined,
      });
      if (lines.length === 0) return into;
      await appendFileAtomic(into.filePath, lines.join('\n') + '\n', {
        backup: true,
        verify: async (tmp) =>
          verifyWrittenTurns({
            parse: (p) => parseCodexSession({ ...into, filePath: p }),
            filePath: tmp,
            turns,
            provider: 'codex',
            expect: expectCodexWritten,
            expectToolCall: (ev) => expectCodexToolCall(ev, cwd),
            // 目标末轮是助手轮时，追加的助手记录会被 parse 并进那一轮（ensureAssistant）；
            // 期望只含本次增量，按合并轮超集核对（与 claude 追加分支同一判定）。
            mergedLeadingAssistant: true,
          }),
      });
      return into;
    }
  }

  const sessionId = randomUUID();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const stamp =
    `${yyyy}-${mm}-${dd}T${String(now.getUTCHours()).padStart(2, '0')}` +
    `-${String(now.getUTCMinutes()).padStart(2, '0')}-${String(now.getUTCSeconds()).padStart(2, '0')}`;
  const dir = path.join(codexDir(), 'sessions', yyyy, mm, dd);
  const filePath = path.join(dir, `rollout-${stamp}-${sessionId}.jsonl`);
  validateRolloutFilename(filePath);
  const lines = buildCodexLines(turns, sessionId, cwd, provider, identity, now, buildOpts);
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(filePath, lines.join('\n') + '\n', {
    verify: async (tmp) =>
      verifyWrittenTurns({
        parse: (p) => parseCodexSession({ provider: 'codex', sessionId, filePath: p, cwd }),
        filePath: tmp,
        turns,
        provider: 'codex',
        expect: expectCodexWritten,
        expectToolCall: (ev) => expectCodexToolCall(ev, cwd),
      }),
  });
  return { provider: 'codex', sessionId, filePath, cwd };
}
