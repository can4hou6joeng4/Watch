import { execFile } from 'node:child_process';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { digestFile, type FileDigest } from '../../core/atomic.js';
import { sameDirectorySync } from '../../core/cwd.js';
import { clipCodePoints, escapeControlChars } from '../../core/display.js';
import { ImportJobs, knownOutcomeStatus, type ImportOutcome, type ImportPlan } from '../../core/import-jobs.js';
import { resolveCli } from '../../core/platform.js';
import { describePathReadFailureReason, isEmptySessionFileReason, isMissingPathError, iterateFileLines } from '../../core/read-text.js';
import { quoteCommandArg } from '../../core/shell-quote.js';
import type { SessionRef } from '../../core/types.js';
import { claudeConfigDirFrom, claudeProjectsDir, encodeClaudeProjectDir } from '../claude/build.js';
import { scanContinuedInRecords } from '../claude/continuation.js';
import { claudeSessionCwdDetail } from '../claude/index.js';
import { asRecord, connectImportRpc, type ImportRpc, type RpcProfile } from './app-server.js';
import { codexHomeDirFrom } from './build.js';
import {
  assertCodexDesktopThreadPlacement,
  inspectCodexDesktopProject,
  sameCodexDesktopProjectTarget,
  type CodexDesktopProject,
} from './desktop-project.js';
import { CodexProjectBinding } from './project-binding.js';
import { acquireImportTarget, assertImportTarget, assertNativeSqliteHome, assertTargetFile, IMPORT_TARGET_LOCK, inspectImportTarget } from './import-target.js';

const SUPPORTED_VERSION = 'codex-cli 0.153.4';
// `externalAgentConfig/detect` 的默认窗口是官方 UI 的「最近 30 天、最多 50 条」，而 prepare 并不限制来源年龄：
// 更老的会话能预览成功，到 confirm 才被窗口过滤掉，只剩一句「必须恰好识别出一个匹配的来源会话」。
// app-server 接受自定义窗口（同类原生导入工具以 100000 条 / 36500 天调用），这里取同样的上界，
// 由 Codex 按本机实际会话数截断；不要重新收紧——那会让老会话在确认阶段重新变成误导性失败。
export const DETECT_MAX_SESSIONS = 100_000;
export const DETECT_MAX_AGE_DAYS = 36_500;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const execFileAsync = promisify(execFile);
// 用户面文案与仓库其余命令一致用中文：桌面端把它们直接显示在卡片下方，英文会显得像另一个人写的
const WARNINGS = [
  '实验性导入：只导入这一个会话，不选择配置、插件与权限。',
  '工具记录可能降级为文本；附件与完整内容一致性未验证。',
  '本命令未验证桌面端打开或模型继续。',
];

// 扩大的 detect 窗口本身是未在原生客户端复验的路径；来源一旦超出官方默认的 30 天，
// 就要在预览里说清这次导入依赖扩窗，而不是让用户以为它走的是界面同款范围。
// 只用文件最后写入时间：它不是会话创建时间，也不判断同一目录里是否已排到 50 条之后。
// 来源的 cwd 不存在或已不是目录时，导入本身仍可能成功（Codex 接受路径字符串），
// 但之后按这个目录恢复/续聊会失败。预览只报 prepared 会让用户以为一切就绪，
// 所以与来源年龄一样放进 warnings；读不出来时单独一档，不能把「没查成」说成可用。
async function sourceCwdWarning(cwd: string): Promise<string | undefined> {
  // cwd 来自 plan.json（用户可写）：警告会原样打到终端，先按码点截断再转义，--json 的 plan 仍是原文
  const shown = escapeControlChars(clipCodePoints(cwd, 160).text);
  try {
    const info = await stat(cwd);
    if (info.isDirectory()) return undefined;
    return `来源会话的工作目录现在不是目录：${shown}；导入本身不要求该目录存在，但之后按这个目录恢复会话会失败，请先确认路径。`;
  } catch (error) {
    if (isMissingPathError(error)) {
      return `来源会话的工作目录现在不存在：${shown}；导入本身不要求该目录存在，但之后按这个目录恢复会话会失败（若目录被移动，先在原路径恢复它再恢复会话）。`;
    }
    return `无法确认来源会话的工作目录是否可用（${describePathReadFailureReason(error)}）：${shown}；之后的恢复会话同样依赖这个路径，请先核对。`;
  }
}

// 来源文件的年龄与「大小是否仍与预览时一致」共用一次只读 stat：前者决定是否超出官方界面
// 默认窗口，后者是内容变化的低成本早信号（confirm 会在提交前做摘要校验；这里只按字节数报，
// 大小相同不代表内容没变，文案不能反过来说成「内容未变」）。
// `live` 表示这份计划还没有被 claim 过：已经执行过（imported / uncertain）的计划上再说
// 「confirm 会重新校验」是假话——confirm 对 imported 直接返回原结果，对 uncertain 直接拒绝，
// 都不会再校验一次。已执行时只说明这次变化不影响已写入的结果。
async function sourceFileWarnings(filePath: string, expectedBytes: number, live: boolean): Promise<string[]> {
  let info;
  try {
    info = await stat(filePath);
  } catch (error) {
    const reason = escapeControlChars(describePathReadFailureReason(error));
    return [live
      ? `无法确认来源会话的最后写入时间（${reason}），不能判断它是否超出官方界面默认的 30 天检测窗口，也无法核对它是否仍与预览时一致；这条导入路径仍会按扩大的窗口提交。`
      : `无法确认来源会话的最后写入时间（${reason}），不能判断它是否超出官方界面默认的 30 天检测窗口，也无法核对它是否仍与预览时一致；这份计划已经执行过，之后的来源写入不影响已写入的结果。`];
  }
  const warnings: string[] = [];
  const days = Math.floor((Date.now() - info.mtimeMs) / 86_400_000);
  if (days >= 30) {
    warnings.push(`来源会话最后一次写入距今 ${days} 天，超出官方界面默认的 30 天检测窗口；本次导入按扩大的窗口（${DETECT_MAX_SESSIONS} 条 / ${DETECT_MAX_AGE_DAYS} 天）提交，该路径未在原生客户端复验。`);
  }
  if (info.size !== expectedBytes) {
    warnings.push(live
      ? `来源会话文件大小与预览时不同：预览时 ${expectedBytes} 字节，当前 ${info.size} 字节；confirm 会在提交前重新校验内容，若内容确实已变化，需要重新 prepare 并审阅新计划。`
      : `来源会话文件大小与预览时不同：预览时 ${expectedBytes} 字节，当前 ${info.size} 字节；这份计划已经执行过，之后的来源写入不会改变已写入的目标会话。`);
  }
  return warnings;
}

type Dependencies = {
  jobs: ImportJobs;
  home: string;
  codexHome: string;
  version(): Promise<string>;
  findSource(id: string, cwd: string): Promise<SessionRef | null>;
  connect(cwd: string, codexHome: string, profile?: RpcProfile): Promise<ImportRpc>;
  inspectDesktopProject?(codexHome: string, cwd: string): Promise<CodexDesktopProject>;
  assertDesktopThreadPlacement?(codexHome: string, threadId: string, project: CodexDesktopProject): Promise<void>;
};

// `status` 是只读查询：桌面项目在预览之后被移除、重新添加或换了 app-server 映射时，
// 旧计划仍显示 `project-first-preflight`，用户要到 confirm 才看到拒绝。这里复用 prepare
// 的只读检查给出同名披露。只比三项身份——name / rootPaths 的重排不影响导入目标，
// 用逐字段比较会把桌面端的无害刷新报成「已变化」。核对失败不能让 status 整体失败。
async function desktopProjectStatusWarning(
  expected: CodexDesktopProject | undefined,
  cwd: string,
  deps: Dependencies,
  live: boolean,
): Promise<string | undefined> {
  if (!expected) return undefined;
  let current: CodexDesktopProject;
  try {
    current = await (deps.inspectDesktopProject ?? inspectCodexDesktopProject)(deps.codexHome, cwd);
  } catch (error) {
    const reason = escapeControlChars(error instanceof Error ? error.message : String(error));
    return live
      ? `无法重新核对预览绑定的 Codex Desktop 项目：${reason}；status 不会因此失败，但 confirm 会在取锁前再次核对，核对不通过就无法继续——请先修好这个项目状态，或重新 prepare。`
      : `无法重新核对预览绑定的 Codex Desktop 项目：${reason}；status 不会因此失败；这份计划已经执行过，这次核对失败不影响已写入的结果。`;
  }
  if (sameCodexDesktopProjectTarget(current, expected)) return undefined;
  // 项目名与两个 id 来自原生 app-server 的 project/read（Codex 侧写入），同样有界展示；
  // 这里的警告会被 prepare / status / confirm 三处原样打给用户
  const describe = (project: CodexDesktopProject) =>
    escapeControlChars(
      `${clipCodePoints(project.name, 80).text}（legacy ${clipCodePoints(project.legacyProjectId, 80).text}，` +
        `app-server ${clipCodePoints(project.nativeProjectId, 80).text}）`,
    );
  return live
    ? `预览绑定的 Codex Desktop 项目现在与计划不一致：预览时 ${describe(expected)}，当前 ${describe(current)}；confirm 会在取锁前重新核对并拒绝这次计划（未写入任何内容），请重新在桌面端打开该项目，或重新 prepare。`
    : `预览绑定的 Codex Desktop 项目现在与计划不一致：预览时 ${describe(expected)}，当前 ${describe(current)}；这份计划已经执行过，这次核对只说明当时的项目绑定已变，不会改变已写入的结果。`;
}

async function fingerprint(ref: SessionRef): Promise<FileDigest> {
  if (ref.provider !== 'claude' || !UUID.test(ref.sessionId) || !path.isAbsolute(ref.filePath) || !path.isAbsolute(ref.cwd)) {
    throw new Error('来源必须是本地 Claude Code 会话');
  }
  let info;
  try {
    info = await lstat(ref.filePath);
  } catch (error) {
    // 这个函数在 prepare 与 confirm 里都要跑：前者还没写盘，后者可能在导入已提交之后（L248 那次复核）。
    // 所以这里只说「这一次没查成」，**不**承诺「本次未写入任何内容」——那句话在后者是假话。
    throw new Error(
      isMissingPathError(error)
        ? `来源会话文件已不存在：${escapeControlChars(ref.filePath)}（预览拿到路径之后被删除或移动了）；请确认这条会话还在，再重新 prepare`
        : `无法读取来源会话文件 ${escapeControlChars(ref.filePath)}：${describePathReadFailureReason(error)}；先修好它的权限或恢复路径，再重新 prepare`,
    );
  }
  if (!info.isFile()) throw new Error(`来源会话必须是普通文件，不能是符号链接：${escapeControlChars(ref.filePath)}`);
  const digest = await digestFile(ref.filePath);
  if (!digest) throw new Error('无法计算来源会话的指纹');
  return digest;
}

async function assertSource(plan: ImportPlan): Promise<void> {
  const current = await fingerprint(plan.source);
  if (current.sha256 !== plan.digest.sha256 || current.sizeBytes !== plan.digest.sizeBytes) {
    // 只说得出的事实：大小变了就说前后字节数；大小没变但摘要变了，明说「大小未变、内容已变」，
    // 免得用户以为「文件没动过」。这句在导入了已提交之后仍会跑到，不能承诺「未写入任何内容」。
    const change = current.sizeBytes === plan.digest.sizeBytes
      ? `文件大小未变（${current.sizeBytes} 字节），但内容已变`
      : `大小从 ${plan.digest.sizeBytes} 字节变为 ${current.sizeBytes} 字节`;
    throw new Error(`来源会话在预览之后已变化（${change}）；请重新 prepare 并审阅新计划`);
  }
}

/**
 * `prepare()` 反查失败时的补充诊断：这个 id 的会话到底在不在别处。
 *
 * 导入按 `encodeClaudeProjectDir(cwd)` 与会话记录里的 cwd 做**字符串**精确比较，于是
 * `--cwd` 只是同一个目录的另一种写法（软链接、`/var` 与 `/private/var` 这类前缀、大小写）时
 * 也一条都找不到，而旧文案只有一句「来源会话不属于指定的项目目录…或确认 --cwd 与当初开这个
 * 会话的工作目录一致后重试」——用户会去核对 `watch sessions --cwd` 与那个字符串一致（它确实
 * 一致），或怀疑自己抄错了会话 id。仓库其余命令（`chain list` / `status` / `adopt` / `switch`）
 * 遇到同一件事都会说「同一个目录的另一种写法」并给出记录里的原字符串，这条写路径此前是唯一
 * 静默的一处。
 *
 * 只做诊断、不改判定：别名这一档仍然失败，因为下方 `findSource` 拿到的 `cwd` 要写进计划并按
 * 原字符串匹配，替用户改写成 realpath 会让计划与原生存储对不上（与 `chain` 一族同一条约定）。
 */
type ElsewhereSession =
  | { kind: 'same-directory'; cwd: string; filePath: string }
  | { kind: 'misplaced'; cwd: string; filePath: string; expectedPath: string }
  | { kind: 'other-directory'; cwd: string; filePath: string }
  | { kind: 'unreadable'; filePath: string; reason: string }
  | { kind: 'none' };

/**
 * 在 `~/.claude/projects` 下逐个项目目录找这个 id 的会话文件。
 *
 * `home` 由调用方从 `deps.home` 传进来，**不要**在这里调 `claudeProjectsDir()`：注入假 deps 的
 * 单测会因此扫到真实 HOME，违反「自动测试不得读取真实 Agent 历史」。
 * 任何读不出来的地方都返回 `{ kind: 'none' }`——诊断读不到时只能沿用原句，不能反过来断言
 * 「别处一定没有」。
 */
async function locateClaudeSessionElsewhere(
  home: string,
  sessionId: string,
  cwd: string,
): Promise<ElsewhereSession> {
  const projectsRoot = path.join(claudeConfigDirFrom(home), 'projects');
  let projects: string[];
  try {
    projects = (await readdir(projectsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return { kind: 'none' };
  }
  const hits: { filePath: string; cwd: string | null; error?: string }[] = [];
  for (const project of projects) {
    const filePath = path.join(projectsRoot, project, `${sessionId}.jsonl`);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) continue;
    } catch {
      continue; // 这个项目目录里没有这个 id（或读不出来）：不是本函数要下的结论
    }
    const detail = await claudeSessionCwdDetail(filePath);
    hits.push({ filePath, cwd: detail.cwd, error: detail.error });
  }
  // 「记录里的 cwd 就是这次给的字符串」但文件躺在别的项目目录：CLI 只按编码路径找，所以同样找不到
  const exact = hits.find((hit) => hit.cwd === cwd);
  if (exact) {
    return {
      kind: 'misplaced',
      cwd,
      filePath: exact.filePath,
      expectedPath: path.join(projectsRoot, encodeClaudeProjectDir(cwd), `${sessionId}.jsonl`),
    };
  }
  const same = hits.find((hit) => hit.cwd !== null && sameDirectorySync(hit.cwd, cwd));
  if (same) return { kind: 'same-directory', cwd: same.cwd!, filePath: same.filePath };
  const other = hits.find((hit) => hit.cwd !== null);
  if (other) return { kind: 'other-directory', cwd: other.cwd!, filePath: other.filePath };
  const broken = hits[0];
  if (!broken) return { kind: 'none' };
  return {
    kind: 'unreadable',
    filePath: broken.filePath,
    reason: broken.error ?? '读不出它的工作目录（原因未知）',
  };
}

/**
 * 反查失败时的用户面文案。
 *
 * `none` 逐字保留原句（`tests/cli-import-codex-path-errors.test.ts` 的「来源被删」一档依赖它）；
 * 其余各档换成「到底在哪、下一步是什么」——别名这一档必须**替换**而不是追加，否则同一句里先说
 * 「不属于这个项目」再说「就在同一个目录」，自相矛盾。
 */
function notInProjectMessage(sourceId: string, cwd: string, found: ElsewhereSession): string {
  const what =
    `来源会话不属于指定的项目目录：在 ${escapeControlChars(cwd)} 下没有找到 id 为 ${escapeControlChars(sourceId)} 的 Claude Code 会话` +
    '（导入按目录定位，只在这个项目的会话目录里找）';
  switch (found.kind) {
    case 'same-directory':
      return (
        `来源会话就在同一个目录的另一种写法下（不是「不属于这个项目」）：这个 id 的会话记录的工作目录是 ` +
        `${escapeControlChars(found.cwd)}（${escapeControlChars(found.filePath)}），而 --cwd 给的是 ${escapeControlChars(cwd)}；导入按路径字符串精确匹配` +
        '（符号链接、/var 与 /private/var 这类前缀、大小写都会一条都找不到）——' +
        `把 --cwd 换成 ${quoteCommandArg(escapeControlChars(found.cwd))} 重跑同一条命令（其余参数照旧）——本次未写入任何内容`
      );
    case 'misplaced':
      return (
        `${what}；这个 id 的会话文件确实记录着工作目录 ${escapeControlChars(cwd)}，只是它不在按这个路径编码出来的项目目录里：` +
        `${escapeControlChars(found.filePath)}（那里应该是 ${escapeControlChars(found.expectedPath)}）——把它移回该位置再重试——本次未写入任何内容`
      );
    case 'other-directory':
      return (
        `${what}；这个 id 的会话记录的工作目录是 ${escapeControlChars(found.cwd)}，不是这次的 ${escapeControlChars(cwd)}（${escapeControlChars(found.filePath)}）——` +
        `要导入它请把 --cwd 换成 ${quoteCommandArg(escapeControlChars(found.cwd))} 重跑，或确认是不是抄错了会话 id——本次未写入任何内容`
      );
    case 'unreadable':
      return (
        `${what}；但按这个 id 在 ${escapeControlChars(found.filePath)} 找到了会话文件，只是读不出它记录的工作目录：` +
        `${found.reason}——无法判断它是否属于 ${escapeControlChars(cwd)}，先确认这个文件可读再重试——本次未写入任何内容`
      );
    case 'none':
      return (
        `${what}；可用 watch sessions --cwd ${quoteCommandArg(escapeControlChars(cwd))} 核对会话 id，` +
        '或确认 --cwd 与当初开这个会话的工作目录一致后重试——本次未写入任何内容'
      );
  }
}

/**
 * `prepare` 的前置拦截：来源会话被转入后台（`continued-in`）时，官方迁移器会整条跳过它。
 * 检查在文件与 cwd 都已确认之后、任何写盘之前，所以可以承诺「本次未写入任何内容」。
 * 读不出续接文件状态时用中性措辞，不把「读不出来」写成「没有」。
 */
async function continuedImportBlock(ref: SessionRef): Promise<string | null> {
  let counts;
  try {
    counts = await scanContinuedInRecords(iterateFileLines(ref.filePath));
  } catch (error) {
    // findSource 刚确认过可读；这里再读失败就按真实原因说，不假装没这回事
    return `无法读取来源会话 ${escapeControlChars(ref.filePath)}：${describePathReadFailureReason(error)}；先修好它再重新预览——本次未写入任何内容`;
  }
  if (counts.count === 0 && counts.malformed === 0) return null;
  const id = counts.sessionId ? escapeControlChars(counts.sessionId) : '';
  if (!id) {
    return (
      `来源会话 ${escapeControlChars(ref.sessionId)} 的日志里有 ${counts.malformed} 条转入后台记录（continued-in），但都没有可用的续接会话 id；` +
      '官方 Codex 迁移器会跳过这条会话，Watch 无法替你确认后续内容在哪——先在原生 Claude Code 里核对这条会话的续接情况——本次未写入任何内容'
    );
  }
  const target = await continuedTargetState(ref.filePath, counts.sessionId!);
  const next =
    target === 'present'
      ? `官方 Codex 迁移器只导续接会话：请改用 watch import-codex prepare ${quoteCommandArg(id)} --cwd ${quoteCommandArg(escapeControlChars(ref.cwd))} --experimental 导入最新状态（续接会话包含转出前的完整历史）`
      : target === 'missing'
        ? `续接会话文件现在不存在（可能被移走或删除）；官方 Codex 迁移器会跳过这条会话，Watch 无法确认后续内容在哪——先在原生 Claude Code 里确认那条会话`
        : `无法确认续接会话文件是否存在；官方 Codex 迁移器会跳过这条会话，先修好它的路径或确认那条会话再重试`;
  return (
    `来源会话 ${escapeControlChars(ref.sessionId)} 被转入后台过（continued-in，续接会话 ${id}）；` +
    `${next}——本次未写入任何内容`
  );
}

async function continuedTargetState(filePath: string, sessionId: string): Promise<'present' | 'missing' | 'unknown'> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return 'unknown';
  try {
    const info = await stat(path.join(path.dirname(filePath), `${sessionId}.jsonl`));
    return info.isFile() ? 'present' : 'unknown';
  } catch (error) {
    return isMissingPathError(error) ? 'missing' : 'unknown';
  }
}

function selectedSession(detected: unknown, plan: ImportPlan): Record<string, unknown> {
  const items = asRecord(detected).items;
  if (!Array.isArray(items)) throw new Error('Codex 没有返回可迁移项');
  const matches: Record<string, unknown>[] = [];
  for (const value of items) {
    const item = asRecord(value);
    if (item.itemType !== 'SESSIONS') continue;
    const sessions = asRecord(item.details).sessions;
    if (!Array.isArray(sessions)) throw new Error('Codex 返回的会话迁移列表格式不对');
    for (const value of sessions) {
      const session = asRecord(value);
      if (session.path !== plan.source.filePath || session.cwd !== plan.source.cwd) continue;
      if (item.cwd !== null && item.cwd !== undefined && item.cwd !== '' && item.cwd !== plan.source.cwd) {
        throw new Error('迁移范围与已确认的项目不一致');
      }
      // Reconstruct an allowlisted payload. Never forward other detected setup.
      matches.push({
        itemType: 'SESSIONS', description: 'Import one confirmed Claude Code session', cwd: item.cwd ?? null,
        details: { sessions: [{ path: session.path, cwd: session.cwd }] },
      });
    }
  }
  if (matches.length !== 1) throw new Error('Codex 必须恰好识别出一个匹配的来源会话');
  return matches[0]!;
}

function importedTarget(completion: unknown, importId: string, plan: ImportPlan): string {
  const result = asRecord(completion);
  if (result.importId !== importId || !Array.isArray(result.itemTypeResults) || result.itemTypeResults.length !== 1) {
    throw new Error('导入完成回执的结构不符合预期');
  }
  const group = asRecord(result.itemTypeResults[0]);
  if (group.itemType !== 'SESSIONS' || !Array.isArray(group.failures) || group.failures.length !== 0 ||
    !Array.isArray(group.successes) || group.successes.length !== 1) throw new Error('导入回执显示部分成功或结果异常');
  const entry = asRecord(group.successes[0]);
  if (entry.itemType !== 'SESSIONS' || (entry.source != null && entry.source !== plan.source.filePath) ||
    (entry.cwd != null && entry.cwd !== plan.source.cwd) ||
    typeof entry.target !== 'string' || !UUID.test(entry.target)) throw new Error('导入结果与已确认的会话不一致');
  return entry.target;
}

export class OfficialCodexImport {
  readonly projects: CodexProjectBinding;
  constructor(private deps: Dependencies) { this.projects = new CodexProjectBinding(deps); }

  /**
   * 只读列出执行日志里的全部计划。`status` 需要一个 planId，而终端重开后用户往往已经不知道
   * 该抄哪一个；这里与 `watch doctor` 共用同一份 `listSummary()`，不连 Codex、不读原生会话、
   * 不写任何文件。坏日志与非常规条目原样带出（`skipped` / `ignored`），由调用方披露——
   * 只回一份「能读的列表」会把读不出来的那几条讲成不存在。
   *
   * 顺序按**关注度**排：`uncertain` 最前（结果未知，不能重试、不能删日志），其次 `prepared`，
   * 已结束的排后面。`readdir` 的顺序不保证稳定，同档内再按 planId 排，脚本与人工对照都要可复现；
   * `skipped` / `ignored` 同样按名称排序。
   */
  async list() {
    const { items, skipped, ignored } = await this.deps.jobs.listSummary();
    const rank: Record<string, number> = { uncertain: 0, prepared: 1, imported: 2, associated: 3 };
    const compareNames = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    // planId 唯一，同档内按它排即可得到全序（Node 的 sort 稳定，未知状态档也不会乱序）
    const plans = items
      .slice()
      .sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || compareNames(a.id, b.id));
    skipped.sort((a, b) => compareNames(a.id, b.id));
    ignored.sort((a, b) => compareNames(a.name, b.name));
    return { plans, skipped, ignored };
  }

  async prepare(sourceId: string, cwd: string, options: { desktopProject?: boolean } = {}) {
    // 两件事分开说：--cwd 是否绝对路径这条在 runImportCodex 里已先拦过，到这里多半是来源 id 写错，
    // 合成一句「需要 Claude 会话 UUID 与绝对路径 --cwd」会把人引去核对一个本来没问题的路径。
    if (!UUID.test(sourceId)) throw new Error(`来源会话 id 需要 Claude 会话 UUID（8-4-4-4-12 位十六进制），收到: ${escapeControlChars(sourceId)}；可用 watch sessions --cwd <目录> 核对`);
    if (!path.isAbsolute(cwd)) throw new Error(`--cwd 需要绝对路径，收到: ${escapeControlChars(cwd)}`);
    // `--cwd` 存在、但不是目录（最常见是误填了一个文件）时，findSource 只按字符串比较，随后报
    // 「来源会话不属于指定的项目目录」——用户会去核对一个根本不可能是项目目录的路径。只拦得出
    // 确定结论的两种：stat 成功且不是目录，以及 stat 报 ENOTDIR（路径上某一级是文件，这个路径
    // 不可能是目录）。ENOENT（项目目录可能早已删除，原生记录仍指向它）与 EACCES 等读不出来的
    // 情况保持原判定，不在这里把不确定讲成输入错误。
    const cwdStat = await stat(cwd).catch((error: NodeJS.ErrnoException) => error);
    if (cwdStat instanceof Error) {
      if (cwdStat.code === 'ENOTDIR') {
        throw new Error(`--cwd 指向的路径上有某一级不是目录：${escapeControlChars(cwd)}；Claude Code 记录的 cwd 必须是目录，请给出项目目录后重新预览——本次未写入任何内容`);
      }
    } else if (!cwdStat.isDirectory()) {
      throw new Error(`--cwd 指向的是一个文件，不是目录：${escapeControlChars(cwd)}；Claude Code 记录的 cwd 必须是目录，请给出项目目录后重新预览——本次未写入任何内容`);
    }
    // 版本门禁有两种失败，以前合成一句「只支持 codex-cli 0.153.4」：
    // ① 版本读不出来（codex 没装 / 装坏了）——那句话会把人引去装一个特定版本，而真正要做的是先让 codex --version 能用；
    // ② 版本不匹配——不点名本机是什么版本，用户没法判断是升级还是降级。
    // 这两条都在 findSource / jobs.prepare 之前，所以「未写入任何内容」是真话。
    let version: string;
    try {
      version = await this.deps.version();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${escapeControlChars(reason)}；这条导入路径要先核对 Codex 版本，先确认 PATH 上的 codex 能正常执行 codex --version（没装就先安装）再重新预览——本次未写入任何内容`);
    }
    if (version !== SUPPORTED_VERSION) {
      throw new Error(
        `实验性导入路径只支持 ${SUPPORTED_VERSION}，本机检测到 ${escapeControlChars(version) || '（空输出）'}；` +
          `这条路径只在 ${SUPPORTED_VERSION} 上验证过，请换用该版本的 codex 再重新预览——本次未写入任何内容`,
      );
    }
    const source = await this.deps.findSource(sourceId, cwd);
    // `findSource` 已经把「读不出来」单独抛出，所以到这里 source 为 null 是「这个项目目录里没有」；
    // 但「没有」还有两种形状：会话真的在别的目录，以及 `--cwd` 只是同一个目录的另一种写法
    // （软链 / 大小写 / `/var` 前缀）——后者下「不属于这个项目」是假话，交给 `locateClaudeSessionElsewhere()`
    // 分档说清「它在哪、下一步抄什么」。
    if (!source || source.sessionId !== sourceId || source.cwd !== cwd) {
      throw new Error(
        notInProjectMessage(sourceId, cwd, await locateClaudeSessionElsewhere(this.deps.home, sourceId, cwd)),
      );
    }
    // 官方迁移器遇到 `continued-in`（会话被转入后台）会**整条跳过**旧文件，只导续接会话
    // （codex-rs/external-agent-migration 的 records_cla.rs 与 backgrounded_session_imports_only_its_continuation）。
    // 到这里才检查是因为文件与 cwd 都已经确认可读；不提前拦的话，detect 不返回这条会话，用户只会看到
    // 「Codex 必须恰好识别出一个匹配的来源会话」——那不是在说真正的原因，也没有可走的下一步。
    const continued = await continuedImportBlock(source);
    if (continued) throw new Error(continued);
    const plan: ImportPlan = {
      schema: 1, route: 'claude-code-to-codex-official', source, digest: await fingerprint(source),
      cliVersion: version, codexHome: this.deps.codexHome, home: this.deps.home,
      target: await inspectImportTarget(this.deps.codexHome),
      ...(options.desktopProject ? {
        desktopProject: await (this.deps.inspectDesktopProject ?? inspectCodexDesktopProject)(this.deps.codexHome, cwd),
      } : {}),
    };
    const planId = await this.deps.jobs.prepare(plan);
    return this.status(planId);
  }

  async status(planId: string) {
    const plan = await this.deps.jobs.plan(planId);
    const outcome = await this.deps.jobs.outcome(planId);
    const attempted = await this.deps.jobs.attempted(planId);
    // 先看这份来源是否已导入过：重复导入会在 Codex 里多出一份会话，预览阶段就要说清
    const prior = await this.deps.jobs
      .priorImports(plan.source, plan.digest, planId)
      .catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
    const live = !attempted;
    const sourceWarnings = await sourceFileWarnings(plan.source.filePath, plan.digest.sizeBytes, live);
    const cwdWarning = await sourceCwdWarning(plan.source.cwd);
    const desktopWarning = await desktopProjectStatusWarning(plan.desktopProject, plan.source.cwd, this.deps, live);
    const warnings = [
      ...WARNINGS,
      ...sourceWarnings,
      ...(cwdWarning ? [cwdWarning] : []),
      ...(desktopWarning ? [desktopWarning] : []),
      ...('error' in prior
        ? [`读取导入执行日志失败，已跳过重复导入检查：${escapeControlChars(prior.error)}`]
        : [
            // 目标会话 id 来自 outcome.json（用户可写）：警告会原样打到终端，先截断再拼；
            // 完整值仍在 --json 的 prior / outcome 字段里
            ...prior.hits.map((p) => {
              // 形状也要收窄：target.sessionId 不是字符串时 clipCodePoints() 会抛 TypeError
              const target = p.outcome.target?.sessionId;
              const shown = typeof target === 'string' && target
                ? escapeControlChars(clipCodePoints(target, 80).text)
                : 'unknown';
              return p.sameContent
                ? `这个会话此前已导入到 Codex 线程 ${shown}（计划 ${p.id.slice(0, 8)}）；再次导入会在 Codex 里多出一份会话。`
                : `这个会话此前以不同内容导入过（计划 ${p.id.slice(0, 8)}，线程 ${shown}），来源此后已经变化。`;
            }),
            // 读不出来的那几份没法判断是不是同一个来源：不能说成「确认没导过」。
            // 与 list / doctor 同一口径：警告只点名前 10 条、截断原因，完整原因留在 list --json
            ...(prior.skipped.length
              ? [
                  `有 ${prior.skipped.length} 份导入执行日志读不出来，无法确认是否重复导入：${prior.skipped
                    .slice(0, 10)
                    .map((s) => {
                      // reason 以完整 planId 开头时会吃掉截断预算，先缩成 8 位再截
                      const reason = s.reason.split(s.id).join(s.id.slice(0, 8));
                      return `${s.id.slice(0, 8)}（${escapeControlChars(clipCodePoints(reason, 60).text)}）`;
                    })
                    .join('；')}${prior.skipped.length > 10 ? ' 等' : ''}；完整清单与原因见 watch import-codex list --json 的 skipped`,
                ]
              : []),
          ]),
    ];
    return {
      planId, plan, status: knownOutcomeStatus(outcome?.status, 'imported') ?? (attempted ? 'uncertain' : 'prepared'),
      outcome, warnings, canConfirm: !attempted && plan.target?.policy === 'official-api-target-v1',
      desktop: outcome?.desktopProject?.visibilityPreflightVerified
        ? 'project-membership-and-visibility-preflight-verified'
        : plan.desktopProject ? 'project-first-preflight' : 'unverified',
      guiAcceptance: 'pending-manual-review', modelContinuation: 'not-run',
      targetLockPath: plan.target ? path.join(plan.target.path, IMPORT_TARGET_LOCK) : undefined,
    };
  }

  async confirm(planId: string) {
    const previous = await this.status(planId);
    if (previous.status === 'imported') return previous;
    if (!previous.plan.target) throw new Error('这份计划早于目标级保护；请重新预览后再导入');
    if (!previous.canConfirm) {
      // canConfirm=false 有两种原因：已 claim（started.json 在）或计划早于目标级保护（无 target.policy）。
      // status 为 prepared 说明没有 started.json，后者才是真实原因；统一说「已经尝试过」会把人引去找不存在的执行记录。
      throw new Error(
        previous.status === 'prepared'
          ? '这份计划早于目标级保护；请重新预览后再导入'
          : '这次导入已经尝试过；请用 status 查看结果，不要重复写入',
      );
    }
    const { plan } = previous;
    const target = plan.target!;
    // 三项前置条件以前合成一句「Codex 版本或数据目录在预览之后已变化」：用户分不清是自己换了
    // 用户目录、改了 CODEX_HOME，还是 codex 升了级，三者的下一步完全不同。三者都在 claim / 取锁
    // 之前，所以可以说「本次未写入任何内容」。
    if (plan.home !== this.deps.home) {
      throw new Error(`运行用户的 HOME 与预览时不同：预览时 ${escapeControlChars(plan.home)}，当前 ${escapeControlChars(this.deps.home)}；计划绑定的是预览时的用户目录，请回到那个用户环境重新预览——本次未写入任何内容`);
    }
    if (plan.codexHome !== this.deps.codexHome) {
      throw new Error(`CODEX_HOME 与预览时不同：预览时 ${escapeControlChars(plan.codexHome)}，当前 ${escapeControlChars(this.deps.codexHome)}；计划绑定的是预览时的 Codex 数据目录，请改回该目录或重新预览——本次未写入任何内容`);
    }
    let currentVersion: string;
    try {
      currentVersion = await this.deps.version();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`无法重新核对 Codex 版本（${escapeControlChars(reason)}）；先确认 PATH 上的 codex 能正常执行 codex --version 再重试——本次未写入任何内容`);
    }
    if (plan.cliVersion !== currentVersion) {
      throw new Error(`Codex 版本在预览之后已变化：预览时 ${escapeControlChars(plan.cliVersion)}，当前 ${escapeControlChars(currentVersion)}；这条路径只在 ${SUPPORTED_VERSION} 上验证过，请换回该版本或重新预览——本次未写入任何内容`);
    }
    await assertSource(plan);
    await assertImportTarget(this.deps.codexHome, target);
    if (plan.desktopProject) await this.assertDesktopProject(plan.desktopProject, plan.source.cwd);
    const lock = await acquireImportTarget(target, planId);
    let rpc: ImportRpc | undefined;
    let claimed = false;
    let finished = false;
    let outcome: ImportOutcome = { status: 'uncertain', code: 'import_outcome_unknown' };
    try {
      rpc = await this.deps.connect(plan.source.cwd, target.path, plan.desktopProject ? 'desktop-import' : 'import');
      const config = asRecord(asRecord(await rpc.request('config/read', { includeLayers: false })).config);
      // 这一步在 claim 之前，所以可以说「未提交导入」；读不出来时只会说「无法确认」，不会谎称一致 / 不一致
      await assertNativeSqliteHome(config, target, '；未提交导入');
      if (plan.desktopProject) await this.assertNativeProject(rpc, plan.desktopProject, plan.source.cwd);
      const migrationItem = selectedSession(await rpc.request('externalAgentConfig/detect', {
        includeHome: true, cwds: [plan.source.cwd], maxSessions: DETECT_MAX_SESSIONS, maxSessionAgeDays: DETECT_MAX_AGE_DAYS,
      }), plan);
      await assertImportTarget(this.deps.codexHome, target);
      await assertSource(plan);
      if (plan.desktopProject) await this.assertDesktopProject(plan.desktopProject, plan.source.cwd);
      await this.deps.jobs.claim(planId);
      claimed = true;
      const response = asRecord(await rpc.request('externalAgentConfig/import', {
        migrationItems: [migrationItem], source: 'watch-session-import',
      }));
      if (typeof response.importId !== 'string' || !UUID.test(response.importId)) throw new Error('Codex 没有返回原生导入 ID');
      outcome.importId = response.importId;
      await this.deps.jobs.save(planId, outcome);
      const sessionId = importedTarget(await rpc.completion(response.importId), response.importId, plan);
      // Save the authoritative target even if the following read or source check fails.
      outcome.target = { provider: 'codex', sessionId, cwd: plan.source.cwd, filePath: '' };
      await this.deps.jobs.save(planId, outcome);
      let thread = asRecord(asRecord(await rpc.request('thread/read', { threadId: sessionId, includeTurns: true })).thread);
      if (thread.id !== sessionId || thread.cwd !== plan.source.cwd || typeof thread.path !== 'string' ||
        !path.isAbsolute(thread.path) || !Array.isArray(thread.turns) || thread.turns.length === 0) {
        throw new Error('原生线程元数据与本次导入不一致');
      }
      const targetPath = thread.path;
      await assertTargetFile(target, targetPath);
      if (plan.desktopProject) {
        const turnsBefore = JSON.stringify(thread.turns);
        if (thread.projectId != null && thread.projectId !== plan.desktopProject.nativeProjectId) {
          throw new Error('导入的会话意外属于另一个项目');
        }
        if (thread.projectId !== plan.desktopProject.nativeProjectId) {
          await rpc.request('thread/metadata/update', {
            threadId: sessionId,
            projectId: plan.desktopProject.nativeProjectId,
          });
        }
        thread = asRecord(asRecord(await rpc.request('thread/read', { threadId: sessionId, includeTurns: true })).thread);
        if (thread.id !== sessionId || thread.cwd !== plan.source.cwd || thread.path !== targetPath ||
          thread.projectId !== plan.desktopProject.nativeProjectId || JSON.stringify(thread.turns) !== turnsBefore ||
          !await this.listedInProject(rpc, plan.desktopProject.nativeProjectId, sessionId, plan.source.cwd)) {
          throw new Error('导入会话的项目归属验证失败');
        }
        await this.assertDesktopProject(plan.desktopProject, plan.source.cwd);
        await (this.deps.assertDesktopThreadPlacement ?? assertCodexDesktopThreadPlacement)(
          this.deps.codexHome,
          sessionId,
          plan.desktopProject,
        );
        outcome.desktopProject = {
          legacyProjectId: plan.desktopProject.legacyProjectId,
          nativeProjectId: plan.desktopProject.nativeProjectId,
          membershipVerified: true,
          visibilityPreflightVerified: true,
        };
      }
      outcome.target.filePath = targetPath;
      await assertSource(plan);
      await assertImportTarget(this.deps.codexHome, target);
      outcome = { ...outcome, status: 'imported', code: undefined, sourceUnchanged: true, nativeRead: 'metadata-only' };
      await this.deps.jobs.save(planId, outcome);
      finished = true;
    } catch (error) {
      if (!claimed) throw error;
      // Any error after submission may hide partial success; retain the claim permanently.
      outcome = { ...outcome, status: 'uncertain', code: 'import_outcome_requires_review' };
      try {
        await this.deps.jobs.save(planId, outcome);
      } catch {
        // started.json 已留下崩溃安全的 uncertain 依据；这里再抛会把 uncertain 契约（无 error 键、exit 2）
        // 变成 exit 1 的原始错误，用户看到 errno 而不是「结果需要人工复核」。
      }
    } finally {
      // A submitted but uncertain operation keeps the target locked, even across new plan IDs.
      await rpc?.close();
      if (!claimed || finished) {
        try {
          await lock.release();
        } catch (error) {
          // 已经完成的导入不能因为释放锁失败被报成失败：outcome 已持久化为 imported。
          // 锁若残留（被外部替换 / 目录改名），下一次导入会明确提示「进行中或结果未知」。
          if (!finished) throw error;
        }
      }
    }
    return this.status(planId);
  }

  private async assertDesktopProject(expected: CodexDesktopProject, cwd: string): Promise<void> {
    const current = await (this.deps.inspectDesktopProject ?? inspectCodexDesktopProject)(this.deps.codexHome, cwd);
    if (!sameCodexDesktopProjectTarget(current, expected)) {
      throw new Error('Codex Desktop 项目在预览之后已变化；请重新 prepare 并审阅新计划');
    }
  }

  private async assertNativeProject(rpc: ImportRpc, project: CodexDesktopProject, cwd: string): Promise<void> {
    const value = asRecord(asRecord(await rpc.request('project/read', { projectId: project.nativeProjectId })).project);
    if (value.id !== project.nativeProjectId || !Array.isArray(value.roots) ||
      !value.roots.some((root) => asRecord(root).path === cwd)) {
      throw new Error('Codex app-server 的项目已与桌面项目不一致');
    }
  }

  private async listedInProject(rpc: ImportRpc, projectId: string, threadId: string, cwd: string): Promise<boolean> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const result = asRecord(await rpc.request('thread/list', {
        projectId, limit: 100, useStateDbOnly: true, ...(cursor ? { cursor } : {}),
      }));
      if (!Array.isArray(result.data)) throw new Error('项目线程列表格式不对');
      const rows = result.data.map(asRecord);
      if (rows.some((row) => row.projectId !== projectId)) throw new Error('原生 app-server 不支持按项目过滤线程');
      if (rows.some((row) => row.id === threadId && row.cwd === cwd)) return true;
      if (result.nextCursor == null) return false;
      if (typeof result.nextCursor !== 'string' || seen.has(result.nextCursor)) throw new Error('项目线程分页游标异常');
      cursor = result.nextCursor;
      seen.add(cursor);
    }
    throw new Error('项目线程列表超过验证页数上限');
  }
}

/** 执行日志根目录；官方导入与只读诊断（`watch doctor`）共用同一套推导，改规则只改这里 */
export function officialImportJournalRoot(home = homedir()): string {
  const db = process.env.WATCH_DB;
  if (db === ':memory:') throw new Error('官方导入需要可持久化的 WATCH_DB 路径（不能用 :memory:）');
  return db ? path.resolve(`${db}.imports`) : path.join(home, '.watch', 'imports');
}

export function createOfficialCodexImport(): OfficialCodexImport {
  const home = homedir();
  const codexHome = codexHomeDirFrom(home);
  const root = officialImportJournalRoot(home);
  const executable = resolveCli('codex');
  const env = { ...process.env, CODEX_HOME: codexHome };
  return new OfficialCodexImport({
    jobs: new ImportJobs(root), home, codexHome,
    version: async () => {
      try {
        return (await execFileAsync(executable, ['--version'], { env, timeout: 10_000 })).stdout.trim();
      } catch {
        throw new Error('无法确定本机安装的 Codex CLI 版本');
      }
    },
    findSource: async (id, cwd) => {
      // Scope lookup to one project instead of scanning every Claude transcript.
      const filePath = path.join(claudeProjectsDir(), encodeClaudeProjectDir(cwd), `${id}.jsonl`);
      let info;
      try {
        // 用 `stat` 而不是 `lstat`：这里只看「按这个 id 找得到的是一个能读的会话文件吗」，
        // 符号链接指向的真实文件照样算（下面 `realpath` 会统一到规范路径）。`fingerprint()` 刻意用
        // `lstat` 拒绝符号链接是另一件事——那里要保证重算的摘要是同一个文件，不是同一个链接。
        info = await stat(filePath);
      } catch (error) {
        // 这个目录里没有这个会话是正常的一档（ENOENT / ENOTDIR）：与 `findById` 同一条约定——
        // 只有「找不到」才返回 null。其余是「没查成」，不能返回 null 冒充「这家没有这个会话」，
        // 那会被 prepare() 讲成「不属于指定的项目目录」
        if (isMissingPathError(error)) return null;
        throw new Error(
          `无法确认来源会话 ${id} 是否存在：${describePathReadFailureReason(error)}；本次未写入任何内容`,
        );
      }
      // 路径被同名目录 / 设备文件占住时同样不能返回 null：这个 id 是对的，只是文件被换掉了
      if (!info.isFile()) {
        throw new Error(
          `来源会话 ${id} 的路径现在不是普通文件：${escapeControlChars(filePath)}（被同名目录或设备文件占住了）；` +
            '先恢复该路径再重试——本次未写入任何内容',
        );
      }
      const canonical = await realpath(filePath);
      const detail = await claudeSessionCwdDetail(canonical);
      if (detail.cwd === cwd) return { provider: 'claude', sessionId: id, filePath: canonical, cwd };
      // 内容读得出来、只是不属于这个目录：这才是真正的「不属于指定的项目目录」
      if (detail.cwd !== null) return null;
      // 读不出来（0 字节 / 权限 / 缺 cwd 字段）：claude 侧已经算好了中文原因，原样抛出。
      // 以前这里用 claudeSessionCwd() 丢掉 error，三种完全不同的处境一起塌缩成上面那句假结论。
      // 下一步按档分开：0 字节是内容已经没了（只能从备份恢复），格式 / 权限问题才是「先修好再重试」。
      // `error` 在类型上是可选的（cwd 为 null 时它实际一定存在），兜底一句，免得把 `undefined` 拼进文案。
      const reason = detail.error ?? '读不出它的工作目录（原因未知）';
      // 第一百一十五轮：窗口只覆盖头部一小段时，「先确认这个文件的内容可以读取」是错的方向——
      // 文件读得好好的，只是 cwd 可能落在未检查的部分。只有 scan === 'complete'（整份都查过、
      // 确实没有字段）才给「修文件内容」这类指引；其余如实说明只查了窗口并给可执行的下一步。
      const next = isEmptySessionFileReason(reason)
        ? '如果这条会话本该有内容，先从备份恢复该文件（Watch 不会替你重建历史）再重试——本次未写入任何内容'
        : detail.scan === 'window'
          ? '这通常说明首条记录就超过了读取窗口（正常会话的 cwd 在前几行）；先确认该文件确实是 Claude Code 的会话记录，或改用 watch sessions --cwd 核对——本次未写入任何内容'
          : '先确认这个文件的内容可以读取再重试——本次未写入任何内容';
      throw new Error(`无法读取来源会话 ${id} 的内容：${reason}；${next}`);
    },
    connect: (cwd, canonicalHome, profile) => connectImportRpc(executable, cwd, { ...env, CODEX_HOME: canonicalHome }, profile),
  });
}
