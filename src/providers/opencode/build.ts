import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { ImportTurnsOpts } from '../adapter.js';
import { SessionLookupFailureError } from '../adapter.js';
import type { ProcessEvent, SessionRef, TokenUsage, UnifiedTurn } from '../../core/types.js';
import { escapeControlChars } from '../../core/display.js';
import { stripToolFailurePrefix, toolInputAsRecord } from '../../core/rich.js';
import { sameToolInput } from '../../core/verify.js';
import {
  assertUsableOpencodeDb,
  detectOpencodeLayout,
  ensureOpencodeDbDir,
  opencodeDbPath,
  opencodeDbSqliteError,
  isOpencodeSqliteError,
  probeOpencodeDbFile,
} from './paths.js';

import { assertOpencodeTargetNotReverted } from './revert.js';
import { opencodeToolCallsFromRows } from './parse.js';

export { opencodeDbPath, opencodeSessionsRoot } from './paths.js';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * opencode 原生 ID：`prefix_` + 12 位时间 hex + 14 位 Base62 随机。
 * 必须按原生格式生成：part/message 排序以 id 作同时间 tiebreaker，且 opencode 的
 * Identifier.timestamp() 按 hex 解析前 12 位——base36 等自造格式会让它抛 BigInt 异常。
 */
function sortableId(prefix: string, timeMs: number, seq: number, descending = false): string {
  const current = BigInt(Math.floor(timeMs)) * 0x1000n + BigInt(seq % 0x1000);
  const packed = descending ? ~current : current;
  const hex = (packed & 0xffffffffffffn).toString(16).padStart(12, '0');
  let random = '';
  const bytes = randomBytes(14);
  for (const b of bytes) random += BASE62[b % 62];
  return `${prefix}_${hex}${random}`;
}

function nowMs(): number {
  return Date.now();
}

function isoTimestamp(ms: number): string {
  return new Date(ms).toISOString();
}

function tsMs(timestamp: string): number {
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? Date.now() : ms;
}

export async function findLatestOpencodeSession(
  cwd: string,
): Promise<{ ref: SessionRef; updatedAt: number } | null> {
  const all = await listOpencodeSessions(cwd);
  return all[0] ?? null;
}

export async function listOpencodeSessions(
  cwd: string,
): Promise<{ ref: SessionRef; updatedAt: number; preview?: string }[]> {
  const dbPath = opencodeDbPath();
  // 库不存在 = 这台机器没用过 opencode，空列表是事实；
  // 库在却打不开是「读不出来」，必须抛出交给调用方披露，不能返回空列表冒充「这个目录没聊过」
  if ((await probeOpencodeDbFile(dbPath)) === 'missing') return [];
  const v2 = detectOpencodeLayout(dbPath) === 'v2';
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw opencodeDbSqliteError(dbPath, '打开', error);
  }
  try {
    const rows = db
      .prepare(
        v2
          ? 'SELECT id, directory, title, time_updated FROM session_v2 WHERE directory = ? ORDER BY time_updated DESC'
          : 'SELECT id, directory, title, time_updated FROM session WHERE directory = ? ORDER BY time_updated DESC',
      )
      .all(cwd) as { id: string; directory: string; title: string; time_updated: number }[];
    return rows.map((r) => ({
      ref: { provider: 'opencode', sessionId: r.id, filePath: dbPath, cwd: r.directory },
      updatedAt: r.time_updated,
      preview: r.title,
    }));
  } catch (error) {
    throw opencodeDbSqliteError(dbPath, '查询', error);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 按原生 session id 全局反查 OpenCode 会话：SQLite 读 session.directory 作 cwd；db 路径走 WATCH_OPENCODE_DB */
export async function findOpencodeSessionById(
  sessionId: string,
): Promise<{ ref: SessionRef; updatedAt: number } | null> {
  const dbPath = opencodeDbPath();
  // 库文件不存在 = 从没用过 opencode，是干净的「没有这个会话」；
  // 文件在却打不开（权限 / 锁 / 被占）或查不了，是「读不出来」，不能返回 null 冒充不存在
  if ((await probeOpencodeDbFile(dbPath)) === 'missing') return null;
  // 2.x 从 2026-11-11 起只读支持：查 session_v2，不再报「没验证过布局」
  const v2 = detectOpencodeLayout(dbPath) === 'v2';
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    // 库在却打不开：不是「这家没有这个会话」，而是压根没查成（权限 / 锁 / 被占 / 文件坏了）
    throw new SessionLookupFailureError('incomplete', opencodeDbSqliteError(dbPath, '打开', error).message);
  }
  try {
    const row = db
      .prepare(
        v2
          ? 'SELECT directory, time_updated FROM session_v2 WHERE id = ?'
          : 'SELECT directory, time_updated FROM session WHERE id = ?',
      )
      .get(sessionId) as { directory: string; time_updated: number } | undefined;
    if (!row) return null;
    return {
      ref: { provider: 'opencode', sessionId, filePath: dbPath, cwd: row.directory },
      updatedAt: row.time_updated,
    };
  } catch (error) {
    throw new SessionLookupFailureError('incomplete', opencodeDbSqliteError(dbPath, '查询', error).message);
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/** 库里最近一次建会话用的 schema 版本；空库保底（硬编码假版本号会被后续版本迁移逻辑误判） */
function latestSessionVersion(db: DatabaseSync): string {
  try {
    const row = db.prepare('SELECT version FROM session ORDER BY time_created DESC LIMIT 1').get() as { version?: string } | undefined;
    if (row?.version) return row.version;
  } catch { /* ignore */ }
  return '1.1.0';
}

function hashCwd(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 12);
}

function slugFromCwd(cwd: string): string {
  const base = path.basename(cwd).replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 20) || 'workspace';
  return `${base}-${hashCwd(cwd).slice(0, 8)}`;
}

/**
 * 全新空库自举：opencode 首次运行前的 opencode.db 可能还不存在（或已建但无表）。
 * 只在缺表时建最小兼容 schema（对齐 opencode v1 结构，也是本模块写入/反解的依赖）；
 * 库里已有表（真 opencode 建过）则一律不动，避免与官方迁移打架。
 */
function ensureMinimalSchema(db: DatabaseSync): void {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name),
  );
  if (tables.has('session') && tables.has('message') && tables.has('part')) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS project (id TEXT PRIMARY KEY, worktree TEXT);
    CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      slug TEXT NOT NULL,
      directory TEXT NOT NULL,
      title TEXT NOT NULL,
      version TEXT NOT NULL,
      share_url TEXT,
      summary_additions INTEGER,
      summary_deletions INTEGER,
      summary_files INTEGER,
      summary_diffs TEXT,
      revert TEXT,
      permission TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_compacting INTEGER,
      time_archived INTEGER,
      workspace_id TEXT,
      path TEXT,
      agent TEXT,
      model TEXT,
      cost REAL DEFAULT 0 NOT NULL,
      tokens_input INTEGER DEFAULT 0 NOT NULL,
      tokens_output INTEGER DEFAULT 0 NOT NULL,
      tokens_reasoning INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_write INTEGER DEFAULT 0 NOT NULL,
      metadata TEXT
    );
    CREATE TABLE IF NOT EXISTS message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
}

/**
 * 在已建表的连接上插入一条空会话行。调用方负责事务：导入路径必须让它随 ROLLBACK 撤销，
 * 否则失败的导入会在共享 opencode.db 里留下可见的空会话行（第 680 轮）。
 */
function insertOpencodeSessionRow(db: DatabaseSync, cwd: string, dbPath: string): SessionRef {
  const t = nowMs();
  const sessionId = sortableId('ses', t, 1, true);
  let projectId = 'global';
  try {
    const hit = db.prepare('SELECT id FROM project WHERE worktree = ?').get(cwd) as { id: string } | undefined;
    if (hit?.id) projectId = hit.id;
  } catch { /* keep global */ }
  // 列交集写入：opencode 升级可能给 session 表加列，硬编码全列 INSERT 会直接炸；
  // 只写我们关心的列（其余落表默认，与 TUI 原生建行的 NULL 形态一致）。
  const desired: Record<string, unknown> = {
    id: sessionId,
    project_id: projectId,
    slug: slugFromCwd(cwd),
    directory: cwd,
    title: `Imported - ${isoTimestamp(t)}`,
    version: latestSessionVersion(db),
    time_created: t,
    time_updated: t,
    agent: 'build',
    model: JSON.stringify({ id: 'gpt-5.6-luna', providerID: 'opencode-go', variant: 'high' }),
  };
  const existing = new Set(
    (db.prepare('PRAGMA table_info(session)').all() as { name: string }[]).map((c) => c.name),
  );
  const cols = Object.keys(desired).filter((c) => existing.has(c));
  db.prepare(
    `INSERT INTO session (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
  ).run(...cols.map((c) => desired[c] as string));
  return { provider: 'opencode', sessionId, filePath: dbPath, cwd };
}

export async function createEmptyOpencodeSession(cwd: string): Promise<SessionRef> {
  if (!path.isAbsolute(cwd)) throw new Error(`cwd 必须是绝对路径: ${escapeControlChars(cwd)}`);
  const dbPath = opencodeDbPath();
  // 库不存在就让它新建；路径被同名目录占住要在这里说清，否则 SQLite 只回一句英文
  // `unable to open database file`，看不出要修的是那个路径
  if ((await probeOpencodeDbFile(dbPath)) === 'missing') {
    // 从没跑过 opencode 的机器上 ~/.local/share/opencode/ 整个不存在，SQLite 不会替我们建目录，
    // 只会报 `unable to open database file`——而那句文案会把人引去「关闭占用它的 opencode 进程」
    ensureOpencodeDbDir(dbPath);
  }
  // 路径上已有别人的文件 / 库时不能接管：`ensureMinimalSchema` 会就地建表把原内容覆盖
  assertUsableOpencodeDb(dbPath);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (error) {
    throw opencodeDbSqliteError(dbPath, '打开', error);
  }
  try {
    // 新连接默认没有 busy handler：运行中的 OpenCode 或第二个 Watch 持写锁时，第一次写就
    // SQLITE_BUSY。与 importTurnsToOpencode 一样先设超时排队，而不是把英文原文抛给用户。
    db.exec('PRAGMA busy_timeout = 5000');
    ensureMinimalSchema(db);
    return insertOpencodeSessionRow(db, cwd, dbPath);
  } catch (error) {
    // 建表 / 插行失败时 SQLite 只给英文原文（如 `database is locked`）：统一中文化并给出下一步
    throw opencodeDbSqliteError(dbPath, '查询', error);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

type OpencodeModelInfo = { providerID?: string; modelID?: string; variant?: string };

function defaultModel(provider?: string): OpencodeModelInfo {
  switch (provider) {
    case 'claude': return { providerID: 'anthropic', modelID: 'claude-sonnet-4-20250514', variant: 'high' };
    case 'codex': return { providerID: 'openai', modelID: 'o4-mini', variant: 'high' };
    case 'kimi': return { providerID: 'moonshot', modelID: 'k2.7-coding', variant: 'high' };
    case 'pi': return { providerID: 'pi', modelID: 'pi', variant: 'high' };
    case 'opencode': return { providerID: 'openrouter', modelID: 'stealth/ox-alpha', variant: 'high' };
    default: return { providerID: 'opencode-go', modelID: 'gpt-5.6-luna', variant: 'high' };
  }
}

function buildUserMessageData(opts: { time: number; parentId?: string; model?: OpencodeModelInfo }): string {
  const model = opts.model ?? defaultModel();
  const data: Record<string, unknown> = {
    role: 'user',
    time: { created: opts.time },
    agent: 'build',
    model: { providerID: model.providerID ?? 'opencode-go', modelID: model.modelID ?? 'gpt-5.6-luna', variant: model.variant ?? 'high' },
    summary: { diffs: [] },
  };
  if (opts.parentId) data.parentID = opts.parentId;
  return JSON.stringify(data);
}

function buildAssistantMessageData(opts: { time: number; completedTime: number; parentId?: string; cwd: string; model?: OpencodeModelInfo; hasToolEvents: boolean; usage?: TokenUsage }): string {
  const model = opts.model ?? defaultModel();
  const input = opts.usage?.inputTokens ?? 0;
  const output = opts.usage?.outputTokens ?? 0;
  const data: Record<string, unknown> = {
    role: 'assistant',
    mode: 'build',
    agent: 'build',
    variant: 'high',
    // root 必须由 cwd 推导：Windows 的 `C:\Users\x` 根是 `C:\`，写死 '/' 会让 path 元数据自相矛盾
    // （official-export.ts 的同一字段就是 path.parse(cwd).root）。
    path: { cwd: opts.cwd, root: path.parse(opts.cwd).root },
    cost: 0,
    tokens: { total: input + output, input, output, reasoning: 0, cache: { write: 0, read: 0 } },
    modelID: model.modelID ?? 'gpt-5.6-luna',
    providerID: model.providerID ?? 'opencode-go',
    time: { created: opts.time, completed: opts.completedTime },
    finish: opts.hasToolEvents ? 'tool-calls' : 'stop',
  };
  if (opts.parentId) (data as Record<string, unknown>).parentID = opts.parentId;
  return JSON.stringify(data);
}

/** attachment → opencode file part data（claude image / 外部 url 都能落）；非附件返回 null */
function buildFilePartData(ev: ProcessEvent): string | null {
  const a = ev.attachment;
  if (!a) return null;
  const mime = a.mediaType ?? 'application/octet-stream';
  const url = a.data ? `data:${mime};base64,${a.data}` : a.url ? a.url : null;
  if (!url) return null;
  const filename = a.filename ?? (a.kind === 'file' ? 'attachment' : 'image');
  const part: Record<string, unknown> = { type: 'file', mime, url };
  if (filename) part.filename = filename;
  return JSON.stringify(part);
}

function buildTextPartData(text: string, time: number): string {
  return JSON.stringify({ type: 'text', text, time: { start: time, end: time + 1 } });
}

function buildReasoningPartData(text: string, time: number): string {
  return JSON.stringify({ type: 'reasoning', text, time: { start: time, end: time + 1 } });
}

function buildStepStartPartData(): string {
  return JSON.stringify({ type: 'step-start' });
}

function buildStepFinishPartData(reason: string): string {
  return JSON.stringify({ type: 'step-finish', reason, tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0 });
}

/**
 * OpenCode 的 `tool` 是必填非空字符串：缺失与空字符串都落回 `tool`。
 * 第 263 轮起 parser 与写后校验用同一归一，来源里空字符串的工具名不会让
 * `opencodeToolCallsFromRows()` 与期望值对不上（否则整个导入会被事务校验回滚）。
 */
function opencodeToolName(name: string | undefined): string {
  return typeof name === 'string' && name ? name : 'tool';
}

function buildToolPartData(ev: ProcessEvent, fallbackCallId: string, time: number): string {
  // metadata 是 v1.18+ ToolStateCompleted 必填键（Record，可空对象），缺了整个 GET messages 会被 schema 校验拒掉
  // 上游 v1 的 `state.input` 是 `Record<string, any>`：非对象入参包成 `{ value: 原值 }`（与官方导出
  // `official-export.ts` 的 `inputRecord` 同形）并写 `metadata.watch_wrapped_input`，解析侧认标记才还原。
  const wrappedInput = toolInputAsRecord(ev.input, 'value');
  const toolName = ev.kind === 'tool_call' ? opencodeToolName(ev.name) : 'tool';
  const state: Record<string, unknown> = {
    status: ev.kind === 'tool_call' ? 'error' : 'completed',
    title: toolName,
    input: wrappedInput.record,
    metadata:
      ev.kind === 'tool_call'
        ? { watch_unfinished_tool: true, ...(wrappedInput.wrapped ? { watch_wrapped_input: true } : {}) }
        : wrappedInput.wrapped
          ? { watch_wrapped_input: true }
          : {},
    time: { start: time, end: time + 1 },
  };
  // 调用先按明确失败保存，匹配到真实结果后才改成 completed；缺结果时也符合原生状态 schema。
  if (ev.kind === 'tool_call') state.error = '[未完成工具调用] 来源会话未记录工具结果，交接时按失败状态保存';
  if (ev.kind === 'tool_result') {
    state.output = ev.detail ?? ev.summary ?? '';
    // 来源标注为失败的结果写回 `status: 'error'`（原生用这个状态表达工具失败）。
    // 以前一律写 completed：失败的编辑转进 opencode 后变成成功，再读回来失败事实已经没了。
    if (ev.failed === true) {
      state.status = 'error';
      state.error = stripToolFailurePrefix(ev.detail ?? ev.summary ?? '') || '工具执行失败';
    }
  }
  return JSON.stringify({ type: 'tool', callID: ev.callId || fallbackCallId, tool: toolName, state });
}

/** 事务内新写入的 part id 快照（append 时用来只校验本次增量）。 */
function snapshotOpencodePartIds(db: DatabaseSync, sessionId: string): Set<string> {
  const rows = db.prepare('SELECT id FROM part WHERE session_id = ?').all(sessionId) as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

/** 写出侧对工具调用的受控变换：回读后应有的工具名与入参（与 buildToolPartData / parser 同源）。 */
function expectedOpencodeToolCalls(turns: UnifiedTurn[]): { callId?: string; name: string; input: unknown }[] {
  const expected: { callId?: string; name: string; input: unknown }[] = [];
  for (const turn of turns) {
    if (turn.role !== 'assistant') continue;
    const events = turn.events ?? [];
    if (!events.some((ev) => ev.kind === 'tool_call')) continue;
    const pending = new Set<string>();
    for (const ev of events) {
      if (ev.kind === 'tool_call') {
        if (ev.callId) pending.add(ev.callId);
        const wrapped = toolInputAsRecord(ev.input, 'value');
        expected.push({ callId: ev.callId, name: opencodeToolName(ev.name), input: wrapped.wrapped ? ev.input : wrapped.record });
      } else if (ev.kind === 'tool_result') {
        if (ev.callId && pending.has(ev.callId)) {
          pending.delete(ev.callId);
          continue;
        }
        // 未配对的 tool_result 单独成 part；写出侧此时 name 固定为 'tool'，入参同样按对象包装规则写。
        const wrapped = toolInputAsRecord(ev.input, 'value');
        expected.push({ callId: ev.callId, name: 'tool', input: wrapped.wrapped ? ev.input : wrapped.record });
      }
    }
  }
  return expected;
}

/**
 * 事务内读后校验（v0.1.162）：本次新写入的 tool part 必须能按真实解析规则还原成预期的
 * 工具名与入参。SQLite 不走文件型 round-trip，这一层补上同样的逐值对账；失败时调用方
 * ROLLBACK，库回到写入前状态。
 */
export function assertOpencodeToolPayloads(
  db: DatabaseSync,
  sessionId: string,
  before: Set<string>,
  turns: UnifiedTurn[],
): void {
  const rows = db
    .prepare('SELECT id, message_id, time_created, data FROM part WHERE session_id = ? ORDER BY time_created, id')
    .all(sessionId) as { id: string; message_id: string; time_created: number; data: string }[];
  const fresh = rows.filter((row) => !before.has(row.id));
  const got = opencodeToolCallsFromRows(fresh, sessionId);
  const want = expectedOpencodeToolCalls(turns);
  if (got.length !== want.length) {
    throw new Error(
      `OpenCode 写后校验失败：新写入的工具调用应为 ${want.length} 个，回读只有 ${got.length} 个；已回滚本次写入，库内容保持写入前状态`,
    );
  }
  for (let i = 0; i < want.length; i++) {
    const w = want[i]!;
    const g = got[i]!;
    const label = w.callId ? `callId: ${w.callId}` : `第 ${i + 1} 个调用`;
    if (g.name !== w.name) {
      throw new Error(
        `OpenCode 写后校验失败：${label} 的工具名不一致，期望 ${w.name} 实得 ${g.name}；已回滚本次写入，库内容保持写入前状态`,
      );
    }
    if (!sameToolInput(g.input, w.input)) {
      throw new Error(
        `OpenCode 写后校验失败：工具 ${w.name} 的入参不一致（${label}）；已回滚本次写入，库内容保持写入前状态`,
      );
    }
  }
}

export async function importTurnsToOpencode(
  turns: UnifiedTurn[],
  cwd: string,
  into?: SessionRef,
  opts?: ImportTurnsOpts,
): Promise<SessionRef> {
  if (!path.isAbsolute(cwd)) throw new Error(`cwd 必须是绝对路径: ${escapeControlChars(cwd)}`);
  const dbPath = opencodeDbPath();
  // 写入前先确认库路径可用：被同名目录 / 设备文件占住时这里就要说清，不把 SQLite 原文抛给用户
  if ((await probeOpencodeDbFile(dbPath)) === 'missing') ensureOpencodeDbDir(dbPath);
  // 已有别人的文件 / 库时同样不能接管（`into` 路径也一样：指向别人的库就会往里写四张表）
  assertUsableOpencodeDb(dbPath);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (error) {
    throw opencodeDbSqliteError(dbPath, '打开', error);
  }
  try {
    // 新连接默认没有 busy handler：另一个写者（运行中的 OpenCode 或第二个 Watch）持锁时，
    // 第一次写就 SQLITE_BUSY。busy_timeout 让它在下面的事务里排队。
    db.exec('PRAGMA busy_timeout = 5000');
    // 已有目标时先只读预检；新建会话还没有任何回退点，不需要（也不该）在事务外先落一行。
    if (into) assertOpencodeTargetNotReverted(db, into.sessionId);
    // BEGIN IMMEDIATE：事务里先做 ensureMinimalSchema、revert 守卫与计数快照（多条 SELECT），
    // 最后才写。WAL 下延迟事务的读快照一旦被别的进程提交过，升级写事务会立刻
    // SQLITE_BUSY_SNAPSHOT，busy_timeout 对它无效。现在开始事务就拿写锁。
    db.exec('BEGIN IMMEDIATE');
    try {
      // 新建会话行与建表 DDL 都在事务内（第 680 轮）：以前 createEmptyOpencodeSession 用独立
      // 连接自动提交，事务内任一步失败后 ROLLBACK 只撤销 message/part，空会话行（以及首次建表）
      // 留在共享库里，错误文案却声称「库回到写入前状态」。
      ensureMinimalSchema(db);
      const ref = into ?? insertOpencodeSessionRow(db, cwd, dbPath);
      // 必须在事务内重查；预检通过后，原生客户端仍可能登记新的回退点。
      assertOpencodeTargetNotReverted(db, ref.sessionId);
      // replace 语义 = 清空重建：DELETE 先于写入执行，baseline 归零后对账「重建后总数 == turns 总数」；
      // append 语义 = baseline + 期望增量 == after。两种模式共用同一断言。
      const baseline = opts?.replace
        ? { user: 0, assistant: 0, reasoning: 0, tool: 0, text: 0 }
        : snapshotOpencodeCounts(db, ref.sessionId);
      const partsBefore = snapshotOpencodePartIds(db, ref.sessionId);
      await writeOpencodeTurns(db, ref, turns, cwd, into, opts);
      assertOpencodeWrite(baseline, snapshotOpencodeCounts(db, ref.sessionId), turns);
      assertOpencodeToolPayloads(db, ref.sessionId, partsBefore, turns);
      db.exec('COMMIT');
      return ref;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  } catch (error) {
    // 事务内（BEGIN / 写 message/part / COMMIT）的 SQLite 错误同样是英文原文且不带路径，
    // 与打开 / 查询两档统一中文化；本函数自己的中文校验错误没有 ERR_SQLITE code，原样抛出
    if (isOpencodeSqliteError(error)) throw opencodeDbSqliteError(dbPath, '写入', error);
    throw error;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

type OpencodeCounts = { user: number; assistant: number; reasoning: number; tool: number; text: number };

/** 当前 session 的 message/part 计数快照（事务内对账用） */
function snapshotOpencodeCounts(db: DatabaseSync, sessionId: string): OpencodeCounts {
  const counts: OpencodeCounts = { user: 0, assistant: 0, reasoning: 0, tool: 0, text: 0 };
  const messages = db.prepare('SELECT data FROM message WHERE session_id = ?').all(sessionId) as { data: string }[];
  for (const row of messages) {
    try {
      const d = JSON.parse(row.data) as { role?: string };
      if (d.role === 'user') counts.user += 1;
      else if (d.role === 'assistant') counts.assistant += 1;
    } catch { /* ignore */ }
  }
  const parts = db.prepare('SELECT data FROM part WHERE session_id = ?').all(sessionId) as { data: string }[];
  for (const row of parts) {
    try {
      const d = JSON.parse(row.data) as { type?: string };
      if (d.type === 'reasoning') counts.reasoning += 1;
      else if (d.type === 'tool') counts.tool += 1;
      else if (d.type === 'text') counts.text += 1;
    } catch { /* ignore */ }
  }
  return counts;
}

/** 事务内对账：写出行数必须等于 baseline + 输入 turns 的期望增量，不一致抛错（调用方 ROLLBACK） */
function assertOpencodeWrite(before: OpencodeCounts, after: OpencodeCounts, turns: UnifiedTurn[]): void {
  const assistant = turns.filter((t) => t.role === 'assistant');
  const hasText = (t: UnifiedTurn) => t.text.trim().length > 0;
  const delta: OpencodeCounts = {
    user: turns.filter((t) => t.role === 'user').length,
    assistant: assistant.reduce((n, t) => {
      const hasTool = (t.events ?? []).some((e) => e.kind === 'tool_call');
      return n + (hasTool && hasText(t) ? 2 : 1);
    }, 0),
    reasoning: turns.reduce((n, t) => n + (t.events ?? []).filter((e) => e.kind === 'thinking').length, 0),
    // 与 writeOpencodeTurns / expectedOpencodeToolCalls 同源：没有 tool_call 的轮次
    // 不写任何 tool part（else 分支只处理 thinking / 附件 / 正文），孤立 tool_result
    // 不能在对账里被算成会新增一行，否则会以「期望增量 1 实得 0」回滚整次导入
    tool: turns.reduce((n, t) => {
      if (!(t.events ?? []).some((e) => e.kind === 'tool_call')) return n;
      let count = 0;
      const pending = new Set<string>();
      for (const ev of t.events ?? []) {
        if (ev.kind === 'tool_call') {
          count += 1;
          if (ev.callId) pending.add(ev.callId);
        } else if (ev.kind === 'tool_result') {
          if (ev.callId && pending.has(ev.callId)) pending.delete(ev.callId);
          else count += 1;
        }
      }
      return n + count;
    }, 0),
    text: deltaTextParts(turns),
  };
  for (const k of Object.keys(delta) as (keyof OpencodeCounts)[]) {
    const actual = after[k] - before[k];
    if (actual !== delta[k]) {
      throw new Error(`[opencode] 事务内对账失败: ${k} 期望增量 ${delta[k]} 实得 ${actual}`);
    }
  }
}

/** text part 增量：每个 user 一条；assistant 有文本则一条（tool 路径与纯文本路径各计一次） */
function deltaTextParts(turns: UnifiedTurn[]): number {
  let n = 0;
  for (const t of turns) {
    if (t.role === 'user') n += 1;
    else if (hasAssistantText(t)) n += 1;
  }
  return n;
}

function hasAssistantText(t: UnifiedTurn): boolean {
  return t.role === 'assistant' && t.text.trim().length > 0;
}

/** 原 importTurnsToOpencode 的语句序列（在调用方的 BEGIN/COMMIT 内执行） */
async function writeOpencodeTurns(
  db: DatabaseSync,
  ref: SessionRef,
  turns: UnifiedTurn[],
  cwd: string,
  into: SessionRef | undefined,
  opts?: ImportTurnsOpts,
): Promise<void> {
  {
    if (opts?.replace) {
      db.prepare('DELETE FROM part WHERE session_id = ?').run(ref.sessionId);
      db.prepare('DELETE FROM message WHERE session_id = ?').run(ref.sessionId);
    }
    let lastUserMessageId = '';
    const existingUserIds: string[] = [];
    let lastMessageTime = 0;
    if (into && !opts?.replace) {
      const rows = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id').all(ref.sessionId) as { id: string; time_created: number; data: string }[];
      for (const r of rows) {
        // 追加写入必须排在既有消息之后：来源增量即使来自更早创建的会话，也不能按旧时间戳插回目标历史前面
        if (typeof r.time_created === 'number' && Number.isFinite(r.time_created) && r.time_created > lastMessageTime) {
          lastMessageTime = r.time_created;
        }
        try { if ((JSON.parse(r.data) as { role?: string }).role === 'user') existingUserIds.push(r.id); } catch { /* ignore */ }
      }
    }
    let idSeq = 1;
    const nextId = (prefix: string, time: number) => sortableId(prefix, time, idSeq++);

    for (const turn of turns) {
      let messageTime = tsMs(turn.timestamp);
      if (messageTime <= lastMessageTime) messageTime = lastMessageTime + 1;
      lastMessageTime = messageTime;

      if (turn.role === 'user') {
        const msgId = nextId('msg', messageTime);
        lastUserMessageId = msgId;
        const msgData = buildUserMessageData({ time: messageTime, model: defaultModel(turn.provider) });
        db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(msgId, ref.sessionId, messageTime, messageTime, msgData);
        const partId = nextId('prt', messageTime + 1);
        db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(partId, msgId, ref.sessionId, messageTime + 1, messageTime + 1, buildTextPartData(turn.text, messageTime + 1));
        // user 附带的附件（file part 事件）也一起落盘
        const attachmentParts = (turn.events ?? []).map((ev) => (ev.kind === 'text' ? buildFilePartData(ev) : null)).filter((s): s is string => s !== null);
        for (const [i, partData] of attachmentParts.entries()) {
          const pId = nextId('prt', messageTime + 2 + i);
          db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(pId, msgId, ref.sessionId, messageTime + 2 + i, messageTime + 2 + i, partData);
        }
        // 事务内读后校验按 part 的 time_created 全局排序回读：下一轮必须排在
        // 本轮所有 part 之后，否则时间交错会让合法写入被判成顺序不一致并整次回滚。
        lastMessageTime = Math.max(lastMessageTime, messageTime + 1 + attachmentParts.length);
        continue;
      }

      // 增量只含助手轮（来源只多出一条回复）时没有新的 user 轮可挂：
      // 回退到目标既有最后一条 user 消息，否则 parentID 为空、official-export 会拒掉它。
      // 原来的 `existingUserIds[userIndex - 1]` 永远取不到值——只要写过 user 轮，
      // lastUserMessageId 就非空并先命中；批次以 assistant 开头时 userIndex 为 0，下标 -1 是 undefined。
      const parentId = lastUserMessageId || existingUserIds[existingUserIds.length - 1];
      if (!parentId) {
        // 两处都为空：来源以 assistant 轮开头，目标会话里也没有任何 user 消息。
        // 不写缺 parentID 的孤儿 assistant（OpenCode 原生与 official-export 都会拒绝它），
        // 事务随调用方 ROLLBACK，库内容保持写入前状态。
        throw new Error(
          'OpenCode 的 assistant 消息必须挂在一条 user 消息下（parentID），但目标会话里没有 user 消息可挂；本次未写入任何内容。请换一个有历史的目标会话，或先向目标写入用户提问',
        );
      }
      const model = defaultModel(turn.provider);
      const hasToolEvents = turn.events?.some((e) => e.kind === 'tool_call') ?? false;
      const hasText = turn.text.trim().length > 0;
      // 附件（图片/文件）事件写为 file part，数据随 attachment 还原
      const attachmentParts = (turn.events ?? [])
        .map((ev) => (ev.kind === 'text' ? buildFilePartData(ev) : null))
        .filter((s): s is string => s !== null);

      const insertAssistantMessage = (id: string, time: number, completedTime: number, toolFinish: boolean, usage?: TokenUsage) => {
        const msgData = buildAssistantMessageData({ time, completedTime, parentId, cwd, model, hasToolEvents: toolFinish, usage });
        db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)').run(id, ref.sessionId, time, time, msgData);
      };

      if (hasToolEvents) {
        const toolMsgId = nextId('msg', messageTime);
        const toolCompletedTime = messageTime + (turn.events?.length ?? 0) * 100 + 500;
        // 同一轮的 usage 只写一份：带最终文本时落在文本 message 上，否则落在工具 message 上。
        // 两条都写同一份会让 OpenCode 自己的会话合计与 Watch 的读取侧都翻倍。
        insertAssistantMessage(toolMsgId, messageTime, toolCompletedTime, true, hasText ? undefined : turn.usage);
        let partTime = messageTime;
        const addPart = (data: string) => {
          partTime += 1;
          const partId = nextId('prt', partTime);
          db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(partId, toolMsgId, ref.sessionId, partTime, partTime, data);
        };
        addPart(buildStepStartPartData());
        for (const partData of attachmentParts) addPart(partData);
        const pendingTools = new Map<string, { partId: string; callId: string }>();
        for (const ev of turn.events ?? []) {
          if (ev.kind === 'thinking') {
            addPart(buildReasoningPartData(ev.detail ?? ev.summary ?? '', partTime + 1));
          } else if (ev.kind === 'tool_call') {
            partTime += 1;
            const partId = nextId('prt', partTime);
            const callId = ev.callId || nextId('call', partTime);
            db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(partId, toolMsgId, ref.sessionId, partTime, partTime, buildToolPartData(ev, callId, partTime));
            pendingTools.set(callId, { partId, callId });
          } else if (ev.kind === 'tool_result') {
            const callId = ev.callId || nextId('call', partTime);
            const pending = pendingTools.get(callId);
            if (pending) {
              const old = db.prepare('SELECT data FROM part WHERE id = ?').get(pending.partId) as { data: string } | undefined;
              if (old) {
                const parsed = JSON.parse(old.data);
                parsed.state ??= {};
                const output = ev.detail ?? ev.summary ?? '';
                delete parsed.state.metadata?.watch_unfinished_tool;
                if (ev.failed === true) {
                  // 失败的写入必须保留失败事实：以前这里无条件写 completed，连
                  // `buildToolPartData` 里补上的错误分支都被绕过——配对成功的调用占绝大多数，
                  // 于是「失败的编辑」转入 OpenCode 后几乎总是变成成功。
                  parsed.state.status = 'error';
                  // 读取侧会给原因加一层 `[工具执行失败] ` 前缀；写回前剥掉，
                  // 否则每次往返都再叠一层（本次回归的第二个用例守的就是这条）。
                  parsed.state.error = stripToolFailurePrefix(output) || '工具执行失败';
                  parsed.state.output = output;
                } else {
                  parsed.state.status = 'completed';
                  parsed.state.output = output;
                  delete parsed.state.error;
                }
                db.prepare('UPDATE part SET data = ? WHERE id = ?').run(JSON.stringify(parsed), pending.partId);
              }
              pendingTools.delete(callId);
            } else {
              addPart(buildToolPartData(ev, callId, partTime + 1));
            }
          }
        }
        addPart(buildStepFinishPartData('tool-calls'));
        if (hasText) {
          const textMsgTime = partTime + 1;
          const textMsgId = nextId('msg', textMsgTime);
          lastMessageTime = textMsgTime;
          const textCompletedTime = textMsgTime + 500;
          insertAssistantMessage(textMsgId, textMsgTime, textCompletedTime, false, turn.usage);
          let textPartTime = textMsgTime;
          const addTextPart = (data: string) => {
            textPartTime += 1;
            const partId = nextId('prt', textPartTime);
            db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(partId, textMsgId, ref.sessionId, textPartTime, textPartTime, data);
          };
          addTextPart(buildStepStartPartData());
          addTextPart(buildTextPartData(turn.text, textPartTime + 1));
          addTextPart(buildStepFinishPartData('stop'));
          lastMessageTime = Math.max(lastMessageTime, textPartTime);
        }
        lastMessageTime = Math.max(lastMessageTime, partTime);
      } else {
        const msgId = nextId('msg', messageTime);
        const completedTime = messageTime + (turn.events?.length ?? 0) * 100 + 500;
        insertAssistantMessage(msgId, messageTime, completedTime, false, turn.usage);
        let partTime = messageTime;
        const addPart = (data: string) => {
          partTime += 1;
          const partId = nextId('prt', partTime);
          db.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)').run(partId, msgId, ref.sessionId, partTime, partTime, data);
        };
        addPart(buildStepStartPartData());
        for (const ev of turn.events ?? []) {
          if (ev.kind === 'thinking') addPart(buildReasoningPartData(ev.detail ?? ev.summary ?? '', partTime + 1));
        }
        for (const partData of attachmentParts) addPart(partData);
        if (hasText) addPart(buildTextPartData(turn.text, partTime + 1));
        addPart(buildStepFinishPartData('stop'));
        lastMessageTime = Math.max(lastMessageTime, partTime);
      }
    }
    db.prepare('UPDATE session SET time_updated = ? WHERE id = ?').run(nowMs(), ref.sessionId);
  }
}
