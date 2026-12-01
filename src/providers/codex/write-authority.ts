import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { clipCodePoints, escapeControlChars } from '../../core/display.js';
import { asJsonObject, parseJsonObject } from '../../core/jsonl.js';
import { describePathReadFailureReason, isMissingPathError } from '../../core/read-text.js';
import { withReadOnlySqlite } from '../../core/sqlite-file.js';
import { iterateRolloutLines } from './compressed.js';

/**
 * Codex 写入目标的「原生权威」只读探测（第 673 轮）。
 *
 * 上游 `thread/revert` 保留稳定 thread id、另写一份新的 rollout 文件，并用 CAS 把
 * `state_*.sqlite` 的 `threads.rollout_path` 改到新文件（旧文件成为不可变祖先）。
 * 原生 resume 对 paginated 线程只认这一行；向旧分片追加的记录不会进入 resume / 分页投影。
 *
 * 这里只读状态库与 rollout 首行，不写任何文件、不启动原生客户端。读不出来不等于
 * 「没有记录」：调用方按 `kind` 分档，只有「明确有另一份当前 rollout」才判 superseded。
 */

const STATE_DB_NAME = /^state_(\d+)\.sqlite$/;

export type CodexStateThreadRow = {
  rolloutPath: string | null;
  historyMode: string | null;
  archived: boolean;
};

export type CodexStateThreadLookup =
  | { kind: 'row'; dbPath: string; row: CodexStateThreadRow }
  | { kind: 'no-row'; dbPath: string }
  | { kind: 'no-db' }
  | { kind: 'unsupported'; dbPath: string; reason: string }
  | { kind: 'error'; dbPath?: string; reason: string };

export type CodexRolloutMetaSummary =
  | { ok: true; sessionId: string | null; historyMode: 'legacy' | 'paginated' | 'unknown' }
  | { ok: false; reason: string };

function describeSqliteFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return escapeControlChars(clipCodePoints(raw, 200).text);
}

/**
 * `CODEX_HOME` 下编号最大的 `state_<n>.sqlite`。
 *
 * 原生会随时间升级库文件名；固定写死 `state_5.sqlite` 会在 Codex 升版后悄悄读不到。
 * 只认普通文件（`lstat`），不跟随符号链接；目录不存在是正常的「还没跑过 Codex」。
 */
export async function newestCodexStateDb(
  codexHome: string,
): Promise<{ path: string; index: number } | null> {
  let entries: string[];
  try {
    entries = await readdir(codexHome);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  let best: { path: string; index: number } | null = null;
  for (const entry of entries) {
    const match = STATE_DB_NAME.exec(entry);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isSafeInteger(index) || index < 0) continue;
    if (best && index <= best.index) continue;
    const filePath = path.join(codexHome, entry);
    try {
      if (!(await lstat(filePath)).isFile()) continue;
    } catch {
      continue;
    }
    best = { path: filePath, index };
  }
  return best;
}

function tableColumns(db: import('node:sqlite').DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
  return new Set(rows.map((row) => (typeof row.name === 'string' ? row.name : '')));
}

/**
 * 查 `threads` 里这条线程的原生索引行。
 *
 * 表格/列做 feature-detect：schema 不认识时返回 `unsupported`，不能按「没有这一行」放行。
 * 只读连接由 `withReadOnlySqlite` 负责，不会在别人的目录里留下 `-shm` / `-wal`。
 */
export async function lookupCodexStateThread(
  codexHome: string,
  threadId: string,
): Promise<CodexStateThreadLookup> {
  let db: { path: string } | null;
  try {
    db = await newestCodexStateDb(codexHome);
  } catch (error) {
    return {
      kind: 'error',
      reason: `无法列出 ${escapeControlChars(codexHome)} 下的状态库：${describePathReadFailureReason(error)}`,
    };
  }
  if (!db) return { kind: 'no-db' };
  const dbPath = db.path;
  const result = withReadOnlySqlite(dbPath, (database) => {
    const columns = tableColumns(database, 'threads');
    if (columns.size === 0) {
      return { kind: 'unsupported' as const, dbPath: dbPath, reason: '库中没有 threads 表' };
    }
    if (!columns.has('id') || !columns.has('rollout_path')) {
      return {
        kind: 'unsupported' as const,
        dbPath: dbPath,
        reason: 'threads 表缺少 id / rollout_path 列（不是本版能识别的 Codex 线程索引）',
      };
    }
    const hasMode = columns.has('history_mode');
    const hasArchived = columns.has('archived');
    const select = ['id', 'rollout_path', ...(hasMode ? ['history_mode'] : []), ...(hasArchived ? ['archived'] : [])];
    const raw = database.prepare(`SELECT ${select.join(', ')} FROM threads WHERE id = ?`).get(threadId) as
      | Record<string, unknown>
      | undefined;
    if (!raw) return { kind: 'no-row' as const, dbPath: dbPath };
    const rolloutRaw = raw.rollout_path;
    if (rolloutRaw !== null && rolloutRaw !== undefined && typeof rolloutRaw !== 'string') {
      return {
        kind: 'unsupported' as const,
        dbPath: dbPath,
        reason: 'threads.rollout_path 的值不是文本（不是本版能识别的线程索引）',
      };
    }
    const modeRaw = raw.history_mode;
    if (modeRaw !== null && modeRaw !== undefined && typeof modeRaw !== 'string') {
      return {
        kind: 'unsupported' as const,
        dbPath: dbPath,
        reason: 'threads.history_mode 的值不是文本（不是本版能识别的线程索引）',
      };
    }
    const archivedRaw = raw.archived;
    const archived =
      archivedRaw === 1 ||
      archivedRaw === 1n ||
      archivedRaw === true ||
      (typeof archivedRaw === 'number' && archivedRaw !== 0);
    return {
      kind: 'row' as const,
      dbPath: dbPath,
      row: {
        rolloutPath: typeof rolloutRaw === 'string' && rolloutRaw ? rolloutRaw : null,
        historyMode: typeof modeRaw === 'string' && modeRaw ? modeRaw : null,
        archived,
      },
    };
  });
  if ('error' in result) {
    return { kind: 'error', dbPath, reason: describeSqliteFailure(result.error) };
  }
  return result.value;
}

/**
 * 只读 rollout 首行的 `session_meta`：返回稳定 thread id 与 history_mode。
 *
 * 供权威校验用：状态库指向的文件必须自称属于同一条线程。`.jsonl.zst` 走解压流；
 * 解压失败按「读不出来」返回，不静默当成 legacy。
 */
export async function readCodexRolloutMetaSummary(filePath: string): Promise<CodexRolloutMetaSummary> {
  let first = '';
  try {
    for await (const line of iterateRolloutLines(filePath)) {
      if (line.trim()) {
        first = line;
        break;
      }
    }
  } catch (error) {
    return { ok: false, reason: describePathReadFailureReason(error) };
  }
  if (!first) return { ok: false, reason: '文件是空的（没有 session_meta 首行）' };
  const record = parseJsonObject(first);
  if (!record) return { ok: false, reason: '首行不是合法的 JSON 对象' };
  if (record.type !== 'session_meta') return { ok: false, reason: '首行不是 session_meta 记录' };
  const payload = asJsonObject(record.payload);
  if (!payload) return { ok: false, reason: 'session_meta 缺少可解析的 payload' };
  const sessionId = typeof payload.id === 'string' && payload.id ? payload.id : null;
  const rawMode = payload.history_mode;
  const historyMode =
    rawMode === 'paginated'
      ? 'paginated'
      : rawMode === undefined || rawMode === null || rawMode === 'legacy'
        ? 'legacy'
        : 'unknown';
  return { ok: true, sessionId, historyMode };
}
