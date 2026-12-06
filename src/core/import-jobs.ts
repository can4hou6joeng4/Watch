import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic, type FileDigest } from './atomic.js';
import { escapeControlChars } from './display.js';
import type { SessionRef } from './types.js';
import type { ImportTarget } from '../providers/codex/import-target.js';
import type { CodexDesktopProject } from '../providers/codex/desktop-project.js';

export type ImportPlan = {
  schema: 1;
  route: 'claude-code-to-codex-official';
  source: SessionRef;
  digest: FileDigest;
  cliVersion: string;
  codexHome: string;
  home: string;
  target?: ImportTarget;
  desktopProject?: CodexDesktopProject;
};

export type ImportOutcome = {
  status: 'imported' | 'uncertain';
  importId?: string;
  target?: SessionRef;
  code?: string;
  sourceUnchanged?: boolean;
  nativeRead?: 'metadata-only';
  desktopProject?: {
    legacyProjectId: string;
      nativeProjectId: string;
      membershipVerified: true;
      visibilityPreflightVerified: true;
    };
};

export type ProjectBindingPlan = {
  schema: 1;
  route: 'codex-project-association';
  importPlanId: string;
  thread: SessionRef;
  projectId: string;
  projectName: string;
  historyDigest: string;
  target: ImportTarget;
  home: string;
  codexHome: string;
  cliVersion: string;
};

export type ProjectBindingOutcome = {
  status: 'associated' | 'uncertain';
  threadId: string;
  projectId: string;
  code?: string;
  membershipVerified?: boolean;
  historyUnchanged?: boolean;
};

export type ImportJobPlan = { schema: number; route: string };

export type ImportJournalStatus = 'imported' | 'associated' | 'uncertain' | 'prepared';

/**
 * `outcome.json` 是用户可写文件，`status` 不保证是合法值：只采纳调用点预期的
 * 那个成功状态，其余非空值（拼写错误 / 未知状态）一律归为 `uncertain`，
 * 绝不虚报成功。返回 undefined 表示没有 outcome 状态，由调用方按 started.json 分档。
 */
export function knownOutcomeStatus<S extends 'imported' | 'associated'>(
  status: unknown,
  accepted: S,
): S | 'uncertain' | undefined {
  if (status === undefined || status === null) return undefined;
  return status === accepted ? accepted : 'uncertain';
}

export function importPlanId(plan: ImportJobPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

/**
 * 读取执行日志文件时的非 ENOENT 失败。裸 `ENOTDIR: not a directory, open '…'` /
 * `EACCES: permission denied` 只会出现在 `watch doctor` 的「读取失败」行里，
 * 既不说是哪一种情况，也不给下一步。这里按常见的 errno 翻成「哪里坏了 + 怎么办」。
 */
export function describeReadError(error: unknown, file: string): string {
  // 日志根目录取自 HOME / `WATCH_DB`，两处都可能是用户手输或粘贴的路径；这几句只进终端
  // （文本模式的错误行与 doctor 的「读取失败」行），不转义就等于把控制字符原样交出去
  const shown = escapeControlChars(file);
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOTDIR') {
    // 「按下面的 id 手动核对」在 list / doctor 上都是假话：列目录失败时根本没有 id 可核对。
    // 下一步必须与触发场景无关：先挪开占位的文件，再核对日志根是怎么算出来的。
    return `日志路径上的某一级不是目录（被同名文件占住了？）：${shown}；删掉占用它的文件后重试，或核对 WATCH_DB / HOME 是否指向了预期位置`;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return `没有权限读取执行日志（权限或归属变了？）：${shown}；确认该目录对当前用户可读（或改用有权限的 WATCH_DB / HOME）后重试`;
  }
  if (code === 'EISDIR') {
    // 日志文件被同名目录占住时，删除目录会顺手删掉里面的内容；先让人确认它是什么再动手
    return `该路径是目录而不是日志文件：${shown}；先确认这个目录里没有需要保留的内容，再挪走它并重新 prepare`;
  }
  // 兜底把原始 message 拼进终端文案：Node 的 fs 错误消息里通常带着路径原文，路径已单独
  // 转义，message 同样要过一遍，否则 ESC / BEL 仍会从这里漏进终端
  return `${escapeControlChars(error instanceof Error ? error.message : String(error))}：${shown}`;
}

/**
 * 写执行日志时的失败。与 `describeReadError()` 分开：写路径的下一步是「修权限 / 换目录」，
 * 不是「按 id 手动核对」；而且「未写入任何内容」这句在 claim 之后不能再说（那时写入可能
 * 已经发生）。两处都只用 fs `code` 判定，非 fs 错误原样带原文。
 */
export function describeWriteError(error: unknown, file: string, next: string): string {
  const shown = escapeControlChars(file);
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') {
    return `没有权限写执行日志（权限或归属变了？）：${shown}；${next}`;
  }
  if (code === 'EROFS') {
    return `执行日志所在目录是只读文件系统：${shown}；${next}`;
  }
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return `磁盘空间不足，写不进执行日志：${shown}；${next}`;
  }
  if (code === 'ENOTDIR') {
    return `执行日志路径上的某一级不是目录（被同名文件占住了？）：${shown}；${next}`;
  }
  if (code === 'EEXIST' && file.endsWith('started.json')) {
    return `这次导入已被另一次执行 claim（执行日志里已有 started.json）：${shown}；${next}`;
  }
  const reason = escapeControlChars(error instanceof Error ? error.message : String(error));
  return `写执行日志失败（${reason}）：${shown}；${next}`;
}

/** 执行日志根目录里「不是计划目录」的条目形状，用于 doctor 的说明 */
function journalEntryKindLabel(kind: 'directory' | 'file' | 'symlink' | 'other'): string {
  switch (kind) {
    case 'directory':
      return '目录';
    case 'file':
      return '普通文件';
    case 'symlink':
      return '符号链接';
    default:
      return '非普通条目';
  }
}

/** An exclusive, persistent claim survives crashes. Never erase it to retry a write. */
/**
 * 计划文件在用户可写的执行日志目录里：字段被删掉或改错类型时，`status` / `confirm` 会在
 * `plan.source.sessionId`、`path.join(plan.target.path, …)` 这类取值处抛英文 TypeError，
 * 经 `{ ok:false, error }` 原样到桌面卡片。两个 route 各有一个形状检查，由 `plan()` /
 * `projectPlan()` 与 `priorImports()` 共用；只检查读取侧真正会取值 / stat 的字段，
 * 不校验值域（UUID、绝对路径等仍由各调用点的中文判定负责）。
 */
function refShapeProblem(ref: unknown, label: string): string | null {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return `${label} 不是对象`;
  const r = ref as Record<string, unknown>;
  for (const key of ['provider', 'sessionId', 'filePath', 'cwd'] as const) {
    if (typeof r[key] !== 'string' || !r[key]) return `${label}.${key} 不是非空字符串`;
  }
  return null;
}

export function officialPlanShapeProblem(plan: unknown): string | null {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return '不是 JSON 对象';
  const p = plan as Record<string, unknown>;
  const source = refShapeProblem(p.source, 'source');
  if (source) return source;
  const digest = p.digest;
  if (!digest || typeof digest !== 'object' || Array.isArray(digest)) return 'digest 不是对象';
  const d = digest as Record<string, unknown>;
  if (typeof d.sha256 !== 'string' || !d.sha256) return 'digest.sha256 不是非空字符串';
  if (typeof d.sizeBytes !== 'number' || !Number.isFinite(d.sizeBytes)) return 'digest.sizeBytes 不是数字';
  for (const key of ['cliVersion', 'home', 'codexHome'] as const) {
    if (typeof p[key] !== 'string' || !p[key]) return `${key} 不是非空字符串`;
  }
  if (p.target !== undefined) {
    const target = p.target;
    if (!target || typeof target !== 'object' || Array.isArray(target)) return 'target 不是对象';
    const t = target as Record<string, unknown>;
    if (typeof t.path !== 'string' || !t.path) return 'target.path 不是非空字符串';
    if (t.policy !== undefined && typeof t.policy !== 'string') return 'target.policy 不是字符串';
  }
  if (p.desktopProject !== undefined) {
    const project = p.desktopProject;
    if (!project || typeof project !== 'object' || Array.isArray(project)) return 'desktopProject 不是对象';
    const dp = project as Record<string, unknown>;
    // status 的重复项目检查会把这几项拼进警告并参与比较，缺一个就会在 clipCodePoints() 处抛 TypeError
    for (const key of ['policy', 'legacyProjectId', 'nativeProjectId', 'name'] as const) {
      if (typeof dp[key] !== 'string') return `desktopProject.${key} 不是字符串`;
    }
  }
  return null;
}

export function projectPlanShapeProblem(plan: unknown): string | null {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return '不是 JSON 对象';
  const p = plan as Record<string, unknown>;
  const thread = refShapeProblem(p.thread, 'thread');
  if (thread) return thread;
  for (const key of ['importPlanId', 'projectId', 'projectName', 'historyDigest', 'home', 'codexHome', 'cliVersion'] as const) {
    if (typeof p[key] !== 'string' || !p[key]) return `${key} 不是非空字符串`;
  }
  const target = p.target;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return 'target 不是对象';
  const t = target as Record<string, unknown>;
  if (typeof t.path !== 'string' || !t.path) return 'target.path 不是非空字符串';
  return null;
}

/** 形状问题的统一下一步：日志仍可用于核对结果，但这份计划不能再按原样读取。 */
function planShapeMessage(label: string, id: string, problem: string): string {
  return (
    `${label} ${escapeControlChars(id)} 的 plan.json ${problem}（被改动，或来自更早的格式）；` +
    '这份日志不能按计划读取——可删除该日志目录后重新 prepare（计划 id 由计划内容决定：内容不变时仍是同一个 id，内容变了才是新 id）；' +
    '若只是想核对那次执行结果，同目录的 started.json / outcome.json 仍在，不要删除'
  );
}

export class ImportJobs {
  constructor(private root: string) {}

  private dir(id: string): string {
    // 直接跑 CLI 时 id 是人眼从 prepare 输出里复制的：格式不对与「计划不存在」要分开说，
    // 否则用户会去翻日志找一份根本不存在的计划
    if (!/^[a-f0-9]{64}$/.test(id)) {
      throw new Error(
        `导入计划 id 需要 64 位小写十六进制（sha256）；完整 id 可用 watch import-codex list 查看（警告与 doctor 只显示前 8 位），收到: ${escapeControlChars(id)}`,
      );
    }
    return path.join(this.root, id);
  }

  /** 文件不存在返回 null（执行日志里「还没写」是正常状态），其它读取失败照常抛出 */
  private async readText(file: string): Promise<string | null> {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(describeReadError(error, file));
    }
  }

  /** 写了一半或被外部改动时，裸 SyntaxError 既不说是哪个文件也不说下一步 */
  private parseJson<T>(raw: string, file: string, what: string, hint: string): T {
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new Error(`${what}无法解析（可能上次只写了一半，或被外部改动）：${escapeControlChars(file)}；${hint}`);
    }
  }

  /** 打开失败原样抛给调用方：它知道这个文件是什么（plan.json / started.json），由它补中文原因与下一步 */
  private async exclusive(file: string, value: unknown): Promise<void> {
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async persistPlan(plan: ImportJobPlan): Promise<string> {
    const id = importPlanId(plan);
    const dir = this.dir(id);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.exclusive(path.join(dir, 'plan.json'), plan);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return id;
      throw new Error(
        describeWriteError(
          error,
          dir,
          // prepare 阶段只写日志，还没碰任何原生数据：「未写入任何内容」成立
          '本次未写入任何内容；确认该目录可写（权限、只读挂载、磁盘空间）后重试，或用 WATCH_DB 指向一个可写的路径',
        ),
      );
    }
    return id;
  }

  async prepare(plan: ImportPlan): Promise<string> {
    const id = await this.persistPlan(plan);
    // Incomplete/tampered plans fail closed, including a concurrent partial write.
    await this.plan(id);
    return id;
  }

  async prepareProject(plan: ProjectBindingPlan): Promise<string> {
    const id = await this.persistPlan(plan);
    await this.projectPlan(id);
    return id;
  }

  async prepareRoute<T extends ImportJobPlan>(plan: T): Promise<string> {
    const id = await this.persistPlan(plan);
    await this.routePlan<T>(id, plan.route, plan.schema);
    return id;
  }

  async routePlan<T extends ImportJobPlan>(id: string, route: string, schema = 1): Promise<T> {
    const file = path.join(this.dir(id), 'plan.json');
    const raw = await this.readText(file);
    if (raw === null) throw new Error(`找不到 ${route} 计划 ${escapeControlChars(id)}：${escapeControlChars(file)} 不存在`);
    const plan = this.parseJson<T>(raw, file, `导入计划 ${escapeControlChars(id)} 的 plan.json `, '可删除该日志目录后重新 prepare（计划 id 由计划内容决定：内容不变时仍是同一个 id，内容变了才是新 id）');
    if (importPlanId(plan) !== id || plan.schema !== schema || plan.route !== route) {
      throw new Error('导入计划与确认的路径不匹配');
    }
    return plan;
  }

  /**
   * 读一份 plan.json 并做**公共**校验（sha256 对得上、是个对象）。
   *
   * route 不同不算「文件被改动」：官方导入与项目关联共用同一个日志根，拿错子命令
   * （`status <项目关联计划 id>` / `project-status <导入计划 id>`）是很常见的手误，
   * 而 plan.json 完好、下一步是换另一个子命令——不能与「文件被篡改」共用一句
   * 「删除该日志目录后重新 prepare」，那会让人删掉一份完全正常的日志。
   */
  private async readPlanFile<T extends ImportJobPlan & { route?: unknown }>(
    id: string,
    label: string,
    hint: string,
    idSource = '',
  ): Promise<T> {
    const file = path.join(this.dir(id), 'plan.json');
    const raw = await this.readText(file);
    if (raw === null) throw new Error(`找不到${label} ${escapeControlChars(id)}：${escapeControlChars(file)} 不存在${idSource}`);
    const plan = this.parseJson<T>(raw, file, `${label} ${escapeControlChars(id)} 的 plan.json `, hint);
    if (importPlanId(plan) !== id) {
      throw new Error(`${label}与确认的 id 不匹配（plan.json 被改动，或与其他计划混在了一起）：${escapeControlChars(id)}；${hint}`);
    }
    return plan;
  }

  async saveRouteOutcome<T>(id: string, outcome: T): Promise<void> {
    await writeFileAtomic(path.join(this.dir(id), 'outcome.json'), JSON.stringify(outcome) + '\n');
  }

  async routeOutcome<T>(id: string): Promise<T | null> {
    const file = path.join(this.dir(id), 'outcome.json');
    const raw = await this.readText(file);
    // 还没有结果时返回 null 是正常状态；文件存在但读不出来才是异常
    return raw === null ? null : this.parseJson<T>(raw, file, `导入执行结果 ${escapeControlChars(id)} 的 outcome.json `, '结果以同目录的 started.json 与目标锁为准，不要重复导入，也不要删除日志');
  }

  async projectPlan(id: string): Promise<ProjectBindingPlan> {
    const label = '项目关联计划';
    const plan = await this.readPlanFile<ProjectBindingPlan>(
      id,
      label,
      '可删除该日志目录后重新 prepare（计划 id 由计划内容决定：内容不变时仍是同一个 id，内容变了才是新 id）',
      '（计划 id 来自 watch import-codex project-prepare 的输出）',
    );
    if (plan.schema !== 1 || plan.route !== 'codex-project-association') {
      // route 不对说明拿错了计划（多半是子命令用错），文件本身完好：下一步是换成另一个子命令，
      // 不是删日志。`status` 吃这份计划、`project-status` 吃官方导入计划也是同一档。
      const found = typeof plan.route === 'string' ? plan.route : '（没有 route 字段）';
      throw new Error(
        `${label} ${escapeControlChars(id)} 的 route 是 ${escapeControlChars(String(found))}，不是 codex-project-association：这份日志不是项目关联计划（可能拿错了计划 id 或子命令）；` +
          '若它是官方导入计划，请改用 watch import-codex status ' + id,
      );
    }
    // 同一族：project-status 直接 path.join(plan.target.path, …)，形状不对时以前只抛英文 TypeError
    const problem = projectPlanShapeProblem(plan);
    if (problem) throw new Error(planShapeMessage(label, id, problem));
    return plan;
  }

  async saveProject(id: string, outcome: ProjectBindingOutcome): Promise<void> {
    await writeFileAtomic(path.join(this.dir(id), 'outcome.json'), JSON.stringify(outcome) + '\n');
  }

  async projectOutcome(id: string): Promise<ProjectBindingOutcome | null> {
    const file = path.join(this.dir(id), 'outcome.json');
    const raw = await this.readText(file);
    return raw === null ? null : this.parseJson<ProjectBindingOutcome>(raw, file, `项目关联结果 ${escapeControlChars(id)} 的 outcome.json `, '结果以同目录的 started.json 与目标锁为准，不要重复导入，也不要删除日志');
  }

  async plan(id: string): Promise<ImportPlan> {
    // 裸 ENOENT 只说「没有这个文件」，用户看不出下一句该干嘛；计划 id 来自 prepare 的输出
    const label = '导入计划';
    const plan = await this.readPlanFile<ImportPlan>(
      id,
      label,
      '可删除该日志目录后重新 prepare（计划 id 由计划内容决定：内容不变时仍是同一个 id，内容变了才是新 id）',
      '（计划 id 来自 watch import-codex prepare 的输出）',
    );
    if (plan.schema !== 1 || plan.route !== 'claude-code-to-codex-official') {
      // 与 projectPlan() 同一档：route 不同是「拿错了计划」，文件完好，下一步是换子命令而不是删日志
      const found = typeof plan.route === 'string' ? plan.route : '（没有 route 字段）';
      throw new Error(
        `${label} ${escapeControlChars(id)} 的 route 是 ${escapeControlChars(String(found))}，不是 claude-code-to-codex-official：这份日志不是官方导入计划（可能拿错了计划 id 或子命令）；` +
          '若它是项目关联计划，请改用 watch import-codex project-status ' + id,
      );
    }
    // plan.json 可被手工改动：形状不对时在这里给中文原因，别让 TypeError 冒到 { ok:false, error }
    const problem = officialPlanShapeProblem(plan);
    if (problem) throw new Error(planShapeMessage(label, id, problem));
    return plan;
  }

  async attempted(id: string): Promise<boolean> {
    const file = path.join(this.dir(id), 'started.json');
    try {
      await lstat(file);
      return true;
    } catch (error) {
      // 只有 ENOENT 是「还没 claim 过」；ENOTDIR（id 那层被同名文件占住）等读不出来要翻成中文，
      // 否则 status / doctor 只会拿到一句裸 errno，看不出该删哪个文件
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new Error(describeReadError(error, file));
    }
  }

  /**
   * 列执行日志根目录下的条目。只有 ENOENT（还没导入过）是空的；
   * ENOTDIR / EACCES 等读不出来要翻成中文再抛——doctor / status 会把这句话直接显示给用户，
   * 以前抛的是裸 `ENOTDIR: not a directory, scandir '…'`，看不出是哪个路径被什么占住了。
   *
   * 带 `kind` 是为了让 `listSummary()` 能如实披露「不是计划目录」的条目：
   * 计划目录名固定是 64 位小写十六进制，其余条目以前被静默跳过，doctor 的总数于是比目录里实际有的少。
   */
  private async listJournalEntries(): Promise<{ name: string; kind: 'directory' | 'file' | 'symlink' | 'other' }[]> {
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(describeReadError(error, this.root));
    }
    return entries.map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : entry.isFile() ? 'file' : 'other',
    }));
  }

  async claim(id: string): Promise<void> {
    const file = path.join(this.dir(id), 'started.json');
    try {
      await this.exclusive(file, { startedAt: new Date().toISOString() });
    } catch (error) {
      // claim 本身就是写操作的一部分：只有这里失败才保证原生侧还没动过，但也**不能说**
      // 「未写入任何内容」——用户看到这句会以为整个导入没开始，转头可能就重跑一次。
      // 下一步是核对日志与目标锁，不是删掉它们重来。
      throw new Error(
        describeWriteError(
          error,
          file,
          '本次导入没有启动；先确认这条执行日志与目标锁（同目录的 started.json / 原生侧锁文件）的状态，不要在未核对前重复执行或删除日志',
        ),
      );
    }
  }

  async save(id: string, outcome: ImportOutcome): Promise<void> {
    await writeFileAtomic(path.join(this.dir(id), 'outcome.json'), JSON.stringify(outcome) + '\n');
  }

  /**
   * 只读汇总全部执行日志的状态。坏目录 / 坏文件逐条跳过（不因一条坏日志整体失败），
   * 但要记进 `skipped`：只报「总数少了」的话，用户不知道少的那些是读不出来还是本来就不存在。
   *
   * `targetSessionId` 只在结果里带**非空字符串**时才出现：已导入的计划据此可以直接
   * `watch open <id>`，不必再跑一次 status；缺失或形状不对时宁可不给，也不把原值当真。
   */
  async listSummary(): Promise<{
    items: { id: string; route: string; status: ImportJournalStatus; targetSessionId?: string }[];
    skipped: { id: string; reason: string }[];
    ignored: { name: string; reason: string }[];
  }> {
    const entries = await this.listJournalEntries();
    const items: { id: string; route: string; status: ImportJournalStatus; targetSessionId?: string }[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const ignored: { name: string; reason: string }[] = [];
    for (const entry of entries) {
      if (!/^[a-f0-9]{64}$/.test(entry.name)) {
        // 不静默跳过：doctor 的「共 N 条」必须能与目录里实际有的条目对上，否则少掉的条目
        // 到底是不存在、读不出来还是根本不是计划目录，用户无从判断
        ignored.push({ name: entry.name, reason: `名称不是 64 位小写十六进制（${journalEntryKindLabel(entry.kind)}，不是 Watch 的执行日志目录）` });
        continue;
      }
      const id = entry.name;
      try {
        // 这里不按 route 分支校验（导入与项目关联共用一份汇总），只确认 id 对得上，
        // 但读取仍走 readText / parseJson：坏日志被跳过时要说清是哪份、下一步做什么
        const file = path.join(this.dir(id), 'plan.json');
        const raw = await this.readText(file);
        if (raw === null) {
          skipped.push({ id, reason: `plan.json 不存在：${escapeControlChars(file)}（日志目录不完整，可删除后重新 prepare）` });
          continue;
        }
        const plan = this.parseJson<ImportJobPlan>(raw, file, '导入日志的 plan.json ', '可删除该日志目录后重新 prepare（计划 id 由计划内容决定：内容不变时仍是同一个 id，内容变了才是新 id）');
        if (importPlanId(plan) !== id) {
          skipped.push({ id, reason: 'plan.json 与目录名不匹配（被改动，或与其他计划混在了一起）' });
          continue;
        }
        if (typeof plan.route !== 'string') {
          skipped.push({ id, reason: 'plan.json 里没有 route 字段（被改动，或来自更早的格式）' });
          continue;
        }
        // outcome() 只做 JSON.parse，没按 route 校验；未知状态一律当 uncertain，不虚报成功
        const outcome = await this.outcome(id);
        const outcomeStatus = outcome?.status as string | undefined;
        const status: ImportJournalStatus =
          outcomeStatus === 'imported' || outcomeStatus === 'associated'
            ? outcomeStatus
            : outcomeStatus || (await this.attempted(id))
              ? 'uncertain'
              : 'prepared';
        const target = outcome?.target?.sessionId;
        items.push(
          typeof target === 'string' && target
            ? { id, route: plan.route, status, targetSessionId: target }
            : { id, route: plan.route, status },
        );
      } catch (error) {
        // 写了一半或旧格式：跳过，但要说清是这一条读不出来
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return { items, skipped, ignored };
  }

  /**
   * 同一来源会话此前「已导入」的执行日志。重复导入会在 Codex 里多出一份会话，
   * 所以在预览时就提示；坏日志逐条跳过，不影响新的预览与确认 —— 但必须记进 `skipped`：
   * 静默跳过等于「重复导入检查看起来通过了」，用户会以为没导过，再导一次多出一份。
   * `excludeId` 用来排除当前计划自己（已导入的计划重复看状态不算重复导入）。
   */
  async priorImports(
    source: SessionRef,
    digest: FileDigest,
    excludeId?: string,
  ): Promise<{
    hits: { id: string; outcome: ImportOutcome; sameContent: boolean }[];
    skipped: { id: string; reason: string }[];
  }> {
    const ids = (await this.listJournalEntries()).map((entry) => entry.name);
    const hits: { id: string; outcome: ImportOutcome; sameContent: boolean }[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const id of ids) {
      if (id === excludeId || !/^[a-f0-9]{64}$/.test(id)) continue;
      let plan: ImportPlan;
      let outcome: ImportOutcome | null;
      try {
        // 只验公共部分（id 对得上、能解析）：这里**不能**用 `plan()`，它会按 route 拒绝
        // 项目关联日志——那些是同一根目录下的正常日志，不是坏日志，报进 `skipped` 会让每次
        // 预览/状态都说「有 N 份读不出来，无法确认是否重复导入」，还可能把人引去删日志。
        plan = await this.readPlanFile<ImportPlan>(id, '导入计划', '可删除该日志目录后重新 prepare（计划 id 由计划内容决定：内容不变时仍是同一个 id，内容变了才是新 id）');
      } catch (error) {
        // 读不出这一条就说这一条；后面的日志照常检查，不因一条坏日志放弃整次重复导入检查
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      // 只有官方导入 route 才有「导入过同一来源会话」这回事
      if (plan.route !== 'claude-code-to-codex-official' || plan.schema !== 1) continue;
      // 下面要读 plan.source / plan.digest：形状不对时以前直接抛英文 TypeError，
      // 被 status 的 catch 讲成「读取导入执行日志失败」（还是英文）；这里按「这一份读不出来」记进 skipped
      const problem = officialPlanShapeProblem(plan);
      if (problem) {
        skipped.push({ id, reason: `plan.json ${problem}（被改动，或来自更早的格式）；无法用它确认是否重复导入` });
        continue;
      }
      try {
        outcome = await this.outcome(id);
      } catch (error) {
        skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      if (!outcome || outcome.status !== 'imported') continue;
      if (plan.source.sessionId !== source.sessionId || plan.source.filePath !== source.filePath) continue;
      hits.push({ id, outcome, sameContent: plan.digest.sha256 === digest.sha256 && plan.digest.sizeBytes === digest.sizeBytes });
    }
    return { hits, skipped };
  }

  async outcome(id: string): Promise<ImportOutcome | null> {
    const file = path.join(this.dir(id), 'outcome.json');
    // 没有 outcome.json 是「还没跑完」的正常状态，不能当成日志损坏
    const raw = await this.readText(file);
    return raw === null ? null : this.parseJson<ImportOutcome>(raw, file, `导入执行结果 ${escapeControlChars(id)} 的 outcome.json `, '结果以同目录的 started.json 与目标锁为准，不要重复导入，也不要删除日志');
  }
}
