import { escapeControlChars } from '../../core/display.js';
import { asJsonObject } from '../../core/jsonl.js';

/**
 * Pi 会话树的只读分析，判据逐条取自上游 `session-manager.ts`
 * （earendil-works/pi @ c61040c，包 1.7.0，会话格式 version 3）：
 *
 * - `_buildIndex()`：顺序扫文件，对每条非 `session` 记录执行 `leafId = entry.id`，
 *   所以**加载后的叶恒等于文件最后一条非 session 记录**——叶指针不持久化，
 *   `/tree` 不带摘要时只改内存，重启后回到文件尾。
 * - `buildSessionPath()`：从叶沿 `parentId` 回溯到 `parentId === null`；
 *   查不到父记录时停步（header 不在 byId 里，旧版 Watch 把首条挂在 header id 下也走这里）。
 *
 * 只有「声明了 v2+ 且树结构完整」的文件才投影：v1 / 无 header 的文件上游会在加载时
 * 迁移成顺序链（`migrateV1ToV2`），Watch 的线性读取与迁移后的视图一致，不披露。
 * v2+ 但没有任何带 id 的记录（非原生写入器）同样没有可投影的树信息，按旧格式处理。
 * 有 id 但字段不全的文件无法确认当前分支：线性读取并让调用方披露。
 */
export type PiTreeRecordMeta = {
  id: string | null;
  /** null = 根；undefined = 字段缺失（结构不完整） */
  parentId: string | null | undefined;
  type: string;
};

export type PiOffPathCounts = {
  messages: number;
  summaries: number;
  context: number;
  other: number;
};

export type PiTreeScan = {
  sawHeader: boolean;
  /** 首条 session 记录的 version；缺省按 1（上游 `header?.version ?? 1`） */
  headerVersion: number | null;
  /** 首条 session 记录的 id：旧版 Watch 把首条 message 挂在 header id 下，回溯到它停步是正常的 */
  headerId: string | null;
  records: PiTreeRecordMeta[];
};

export type PiTreePlan =
  | { kind: 'linear'; legacy: true }
  | { kind: 'linear'; legacy: false; reason: string }
  | {
      kind: 'tree';
      leafId: string | null;
      /** 当前叶路径上各记录在 `PiTreeScan.records` 里的下标（重复 id 时只有真正在路径上的那条命中） */
      pathIndices: Set<number>;
      offPath: PiOffPathCounts;
      /** 回溯中断的原因（缺父 / 成环 / 父指向后面的记录）；null = 正常走到根 */
      truncated: string | null;
    };

export function createPiTreeScan(): PiTreeScan {
  return { sawHeader: false, headerVersion: null, headerId: null, records: [] };
}

/** pass 1 的每条对象记录都交给它；只留判树字段，不保留正文（大文件不额外占内存）。 */
export function addPiTreeRecord(scan: PiTreeScan, record: Record<string, unknown>): void {
  const type = typeof record.type === 'string' ? record.type : '';
  if (type === 'session') {
    if (!scan.sawHeader) {
      scan.sawHeader = true;
      const version = record.version;
      // 上游 `header?.version ?? 1` 之后用 `>=` / `<` 比较，数字字符串（如 "3"）在那里按数值参与；
      // 这里同样接受有限数字字符串，避免把序列化差异误判成 v1 而线性读取旁支内容。
      if (typeof version === 'number' && Number.isFinite(version)) scan.headerVersion = version;
      else if (typeof version === 'string' && version.trim() !== '' && Number.isFinite(Number(version))) {
        scan.headerVersion = Number(version);
      } else scan.headerVersion = 1;
      scan.headerId = typeof record.id === 'string' ? record.id : null;
    }
    return;
  }
  scan.records.push({
    id: typeof record.id === 'string' ? record.id : null,
    parentId:
      record.parentId === null ? null : typeof record.parentId === 'string' ? record.parentId : undefined,
    type,
  });
}

export function offPathTotal(counts: PiOffPathCounts): number {
  return counts.messages + counts.summaries + counts.context + counts.other;
}

/**
 * 回溯中断时共用的限定语（第 679 轮）。
 *
 * 叶 = 文件最后一条非 session 记录，沿 `parentId` 回溯在缺父 / 成环 / 反向引用处停步后，
 * 停步点之外的记录**既可能是旁支，也可能是被截断或改写的祖先**——文件里没有权威指针能区分。
 * 三个出口（`parse()` 的交接披露、`nativeRecordsOutsideView()` 的 summary、`onStats` 的
 * `outsideViewTruncated`）共用这一句，任何一处都不能把这些记录讲成「当前分支之外的干净旁支」，
 * 也不能承诺 `/tree` 一定能到达它们。
 */
export function piTruncatedNote(reason: string): string {
  return (
    `回溯时中断（${reason}）：更早的记录无法确认属于当前分支，` +
    'Pi 重新打开时可能无法还原完整上下文，/tree 未必能到达这些记录；需要以原生 Pi 为准核对'
  );
}

export function planPiTree(scan: PiTreeScan): PiTreePlan {
  const version = scan.headerVersion ?? 1;
  if (!scan.sawHeader || version < 2) return { kind: 'linear', legacy: true };
  // 原生 v2+ 的每条 append 都写 id；一条都没有说明不是原生树，没有可投影的信息。
  if (scan.records.every((r) => r.id === null)) return { kind: 'linear', legacy: true };
  const incomplete = scan.records.filter((r) => r.id === null || r.parentId === undefined);
  if (incomplete.length > 0) {
    return {
      kind: 'linear',
      legacy: false,
      reason: `日志声明了树结构（版本 ${version}），但有 ${incomplete.length} 条记录缺少 id 或 parentId`,
    };
  }

  const records = scan.records as Array<{ id: string; parentId: string | null; type: string }>;
  // 后写覆盖先写，与上游 `byId.set(entry.id, entry)` 一致。
  const byId = new Map<string, number>();
  records.forEach((record, index) => byId.set(record.id, index));
  const leafId = records.length > 0 ? records[records.length - 1]!.id : null;

  // 用下标而不是 id 记路径：文件里出现重复 id 时，只有上游 byId 命中的那一条在路径上，
  // 前面同 id 的旁支记录不能被当成当前分支内容（原生 generateId 有查重，这属损坏形状）。
  const pathIndices = new Set<number>();
  let truncated: string | null = null;
  if (leafId !== null) {
    let index: number | undefined = byId.get(leafId);
    let guard = 0;
    while (index !== undefined) {
      const entry = records[index]!;
      if (pathIndices.has(index)) {
        truncated = '父链成环';
        break;
      }
      pathIndices.add(index);
      // 上游 `buildSessionPath` 用 `current.parentId ? … : undefined` 判断：空字符串与 null
      // 一样被当成根，这里照做，避免把畸形文件误报成「父记录缺失」。
      if (entry.parentId === null || entry.parentId === '') break;
      const parentIndex = byId.get(entry.parentId);
      // 查不到父：旧版 Watch 把首条挂在 header id 下，header 不在索引里，停步是正常的；
      // 其余缺失说明文件被截断 / 改写过，上游同样停步，但必须把「回溯中断」说出来。
      if (parentIndex === undefined) {
        if (entry.parentId !== scan.headerId) {
          truncated = `父记录 ${escapeControlChars(entry.parentId)} 不在文件里`;
        }
        break;
      }
      // 追加型文件里父记录必然在子记录之前；反向引用说明文件被改写或成环，
      // 上游会继续走（可能死循环），这里停步并披露。
      if (parentIndex >= index) {
        truncated =
          entry.parentId === entry.id
            ? '父记录指向了记录自己'
            : `父记录 ${escapeControlChars(entry.parentId)} 指向了后面的记录`;
        break;
      }
      index = parentIndex;
      guard += 1;
      if (guard > records.length) {
        truncated = '父链成环';
        break;
      }
    }
  }

  const offPath: PiOffPathCounts = { messages: 0, summaries: 0, context: 0, other: 0 };
  records.forEach((record, index) => {
    if (pathIndices.has(index)) return;
    if (record.type === 'message') offPath.messages += 1;
    else if (record.type === 'compaction' || record.type === 'branch_summary') offPath.summaries += 1;
    else if (record.type === 'context_edit' || record.type === 'custom_message') offPath.context += 1;
    else offPath.other += 1;
  });
  return { kind: 'tree', leafId, pathIndices, offPath, truncated };
}

/**
 * 供 parse 的 pass 1 直接消费一行文本；坏行 / 非对象记录直接跳过（由既有的坏行通道披露）。
 * 只认 `asJsonObject` 的成功结果：null / 数组 / 标量不算树记录，避免把坏行当成缺 id 的节点。
 */
export function addPiTreeLine(scan: PiTreeScan, line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const record = asJsonObject(parsed);
  if (!record) return;
  addPiTreeRecord(scan, record);
}
