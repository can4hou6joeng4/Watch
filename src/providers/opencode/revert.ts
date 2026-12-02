import { DatabaseSync } from 'node:sqlite';
import { escapeControlChars } from '../../core/display.js';
import { parseJsonObject } from '../../core/jsonl.js';
import { PreflightBlockedError } from '../adapter.js';
import { opencodeDbPath, opencodeDbSqliteError, probeOpencodeDbFile } from './paths.js';

export type OpencodeRevert =
  | { kind: 'active'; messageID: string; partID?: string; pending?: OpencodeRevertPending }
  | { kind: 'unreadable'; reason?: 'shape' | 'boundary-missing' };

/** 2.x 的 staged 回退：`seq >= 边界 seq` 的行下次 commit 时会被硬删（含边界本身）。 */
export type OpencodeRevertPending = { total: number; user: number; assistant: number };

/**
 * 1.x 的 session.revert 是 JSON 文本。上游 v1.18.29 的 revert.ts 先登记回退点，
 * cleanup 才删除回退点及其之后的消息（有 partID 时保留该条消息、从该片段起删）；
 * 这段窗口内不能把库里的历史当成当前有效上下文。
 * 旧最小布局可能没有 session 表或 revert 列；查询失败仍抛错，不当作「没有回退」。
 *
 * 2.x（r677）是两阶段：stage 只写 `session_v2.revert`，commit 才按 `seq >= boundary.seq`
 * 硬删 `session_message` 行并清空标记；staged 窗口可以一直保留到下一次 prompt / compact /
 * 显式 commit（上游 v2.4.3 revert.ts / projector.ts / session.ts）。因此 2.x 的 staged 标记
 * 期间，库里的「全部行」包含 OpenCode 已隐藏、下次提问会删掉的旧消息。
 * `PRAGMA table_info` 缺 revert 列 = 早期 beta 布局没有这一档，不是查询失败。
 * partID 是 1.x 遗留兼容状态，2.x commit 完全不读它——这里同样忽略。
 */
export function readOpencodeRevert(
  db: DatabaseSync,
  sessionId: string,
  layout: 'v1' | 'v2' = 'v1',
): OpencodeRevert | null {
  if (layout === 'v2') return readOpencodeV2Revert(db, sessionId);
  const columns = db.prepare('PRAGMA table_info(session)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'revert')) return null;
  const row = db.prepare('SELECT revert FROM session WHERE id = ?').get(sessionId);
  const raw = row?.revert;
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === 'null')) return null;
  const value = typeof raw === 'string' ? parseJsonObject(raw) : null;
  if (!value || typeof value.messageID !== 'string' || !value.messageID.trim() ||
      (value.partID !== undefined && (typeof value.partID !== 'string' || !value.partID.trim()))) {
    return { kind: 'unreadable' };
  }
  return { kind: 'active', messageID: value.messageID, ...(typeof value.partID === 'string' ? { partID: value.partID } : {}) };
}

function readOpencodeV2Revert(db: DatabaseSync, sessionId: string): OpencodeRevert | null {
  const columns = db.prepare('PRAGMA table_info(session_v2)').all() as { name: string }[];
  // 2.0.0-beta 的早期库没有 revert 列 = 没有回退标记；不能当「查询失败」，也不能当「有回退」
  if (!columns.some((column) => column.name === 'revert')) return null;
  const row = db.prepare('SELECT revert FROM session_v2 WHERE id = ?').get(sessionId);
  const raw = row?.revert;
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === 'null')) return null;
  const value = typeof raw === 'string' ? parseJsonObject(raw) : null;
  if (!value || typeof value.messageID !== 'string' || !value.messageID.trim()) {
    return { kind: 'unreadable', reason: 'shape' };
  }
  // 边界行是计数与「当前上下文」的分界；找不到它（并发 commit 已删、迁移残留）时
  // 只能说「无法确认回退边界」，不能静默当成没有回退——上游 projector 在这种情况下直接 die。
  const boundary = db
    .prepare('SELECT seq FROM session_message WHERE id = ? AND session_id = ?')
    .get(value.messageID, sessionId) as { seq?: unknown } | undefined;
  if (!boundary || typeof boundary.seq !== 'number') {
    return { kind: 'unreadable', reason: 'boundary-missing' };
  }
  const counts = db
    .prepare('SELECT type, COUNT(*) AS n FROM session_message WHERE session_id = ? AND seq >= ? GROUP BY type')
    .all(sessionId, boundary.seq) as { type: string; n: number }[];
  const pending: OpencodeRevertPending = { total: 0, user: 0, assistant: 0 };
  for (const rowCount of counts) {
    pending.total += rowCount.n;
    if (rowCount.type === 'user') pending.user += rowCount.n;
    else if (rowCount.type === 'assistant') pending.assistant += rowCount.n;
  }
  return { kind: 'active', messageID: value.messageID, pending };
}

/** 只披露，不裁剪正文、不复制 snapshot / diff；由既有上下文披露通道进入 prompt 和 warnings。 */
export function describeOpencodeRevert(state: OpencodeRevert, layout: 'v1' | 'v2' = 'v1'): string {
  if (layout === 'v2') return describeOpencodeV2Revert(state);
  const reason = state.kind === 'active'
    ? `OpenCode 会话有 1 处尚未清理的回退标记（消息 ${escapeControlChars(state.messageID)}${state.partID ? `，消息片段 ${escapeControlChars(state.partID)}` : ''}）`
    : 'OpenCode 会话有 1 处回退状态无法解析，不能确认回退边界';
  return `${reason}；Watch 未按回退状态裁剪日志，本交接可能包含已回退的旧消息或消息片段，` +
    '不等同于 OpenCode 当前有效上下文；请在原生 OpenCode 中核对后再继续';
}

function describeOpencodeV2Revert(state: OpencodeRevert): string {
  const tail = 'Watch 未按回退状态裁剪日志，本交接可能包含已回退的旧消息，' +
    '不等同于 OpenCode 当前有效上下文（下一次提问会在原生端硬删这些行）；请在原生 OpenCode 中核对后再继续';
  if (state.kind === 'unreadable') {
    const reason = state.reason === 'boundary-missing'
      ? '有 1 处回退标记指向的消息已不在库里（可能是并发提交或迁移残留），无法确认回退边界'
      : '有 1 处回退状态无法解析，不能确认回退边界';
    return `OpenCode 2.x 会话${reason}；${tail}`;
  }
  const count = state.pending;
  const detail = count
    ? `；边界及之后还有 ${count.total} 条消息（用户 ${count.user} 条、助手 ${count.assistant} 条）在 OpenCode 里已被隐藏、下一次提问会硬删`
    : '';
  return `OpenCode 2.x 会话有 1 处尚未提交（staged）的回退标记（边界消息 ${escapeControlChars(state.messageID)}${detail}）；${tail}`;
}

/** 预检与事务内共用：追加会被原生 cleanup 删除，replace 又不能擅自消除回退状态。 */
export function assertOpencodeTargetNotReverted(db: DatabaseSync, sessionId: string): void {
  const state = readOpencodeRevert(db, sessionId);
  if (!state) return;
  throw new PreflightBlockedError({
    code: state.kind === 'active' ? 'opencode_target_reverted' : 'opencode_revert_unreadable',
    message: `OpenCode 目标会话 ${escapeControlChars(sessionId)}${state.kind === 'active' ? '有尚未清理的回退标记，原生清理可能删除追加内容' : '的回退状态无法解析，不能确认写入是否安全'}；本次未写入任何内容`,
    hint: '本次未写入任何内容；请在原生 OpenCode 中核对并处理回退状态，或选择另一条目标会话。不要直接删除数据库或手工清除回退字段。',
    sessionId,
  });
}

/** 写路径以配置的数据库为准，预检只读；事务内还要再次检查，防止预检之后状态改变。 */
export async function checkOpencodeTargetRevert(sessionId: string): Promise<void> {
  const dbPath = opencodeDbPath();
  if (await probeOpencodeDbFile(dbPath) === 'missing') return;
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw opencodeDbSqliteError(dbPath, '打开', error);
  }
  try {
    assertOpencodeTargetNotReverted(db, sessionId);
  } catch (error) {
    if (error instanceof PreflightBlockedError) throw error;
    throw opencodeDbSqliteError(dbPath, '查询', error);
  } finally {
    db.close();
  }
}
