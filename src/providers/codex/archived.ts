import path from 'node:path';
import {
  ARCHIVED_SESSIONS_DIR_NAME,
  isArchivedSessionPath,
} from '../../core/read-text.js';

/**
 * Codex 归档线程的存储形态（第 669 轮）。
 *
 * 上游依据（openai/codex @ 2026-12-01）：
 * - `codex-rs/rollout/src/lib.rs` 的 `ARCHIVED_SESSIONS_SUBDIR = "archived_sessions"`；
 * - `codex-rs/thread-store/src/local/archive_thread.rs` 用 `std::fs::rename()` 把
 *   `sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]` **扁平地**挪进 `<CODEX_HOME>/archived_sessions/`；
 *   `unarchive_thread.rs` 再按文件名时间戳 rename 回日期目录；
 * - `codex-rs/thread-store/src/local/helpers.rs` 的 `rollout_path_is_archived()` 按
 *   「任一路径段等于 `archived_sessions`」判定；
 * - `codex-rs/rollout/src/list.rs` 的 `find_archived_thread_path_by_id_str()` 才去归档目录解析，
 *   `resolve_current()` 默认排除归档。
 *
 * 因此 Watch 的列表 / 自动挑会话仍只扫 `sessions/`（与原生默认一致），只有**按 id 反查**
 * 额外看归档目录，并把「已归档」作为只读事实披露。
 */
export const ARCHIVED_SESSIONS_SUBDIR = ARCHIVED_SESSIONS_DIR_NAME;

/** `<CODEX_HOME>/archived_sessions`：与 `sessions` 平级。`sessionsRoot` 是 `<CODEX_HOME>/sessions`。 */
export function archivedSessionsDir(sessionsRoot: string): string {
  return path.join(path.dirname(sessionsRoot), ARCHIVED_SESSIONS_SUBDIR);
}

/** 与核心层同一份判据；保留本模块导出供 codex 内部使用。 */
export const isArchivedRolloutPath = isArchivedSessionPath;
