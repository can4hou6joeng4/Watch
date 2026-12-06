import path from 'node:path';
import { parseArgs } from 'node:util';
import { closestCommand, closestFlag, optionArgs } from './core/cli-commands.js';
import { trimUserKey } from './core/cli-input.js';
import { clipCodePoints, escapeControlChars } from './core/display.js';
import { quoteCommandArg } from './core/shell-quote.js';
import { createOfficialCodexImport, officialImportJournalRoot } from './providers/codex/official-import.js';

const IMPORT_BOOLEAN_FLAGS = new Set(['json', 'experimental', 'desktop-project']);
const IMPORT_VALUE_FLAGS = new Set(['cwd', 'project']);
const IMPORT_USAGE_HINT = '--json --experimental --cwd <绝对路径> --project <UUID> --desktop-project（详见 docs/import-codex.md）';
/** 七条子命令：拼错时要照着这张表报「可用」，与 `cmdChain` 的写法一致 */
const IMPORT_ACTIONS = [
  'prepare',
  'confirm',
  'status',
  'list',
  'project-prepare',
  'project-confirm',
  'project-status',
] as const;
/** 每条子命令缺位置参数时的说法：落到整页用法要用户自己找是哪一条写错 */
const IMPORT_POSITIONAL_HINT: Record<string, string> = {
  prepare: 'prepare 需要一个 Claude 会话 UUID；例：watch import-codex prepare <session-id> --cwd /绝对路径 --experimental',
  confirm: 'confirm 需要一个导入计划 id（watch import-codex prepare 的输出）；例：watch import-codex confirm <plan-id> --experimental',
  status: 'status 需要一个导入计划 id（watch import-codex prepare 的输出）；例：watch import-codex status <plan-id>',
  list: 'list 不带位置参数，列出执行日志里的全部导入计划（只读）；例：watch import-codex list',
  'project-prepare': 'project-prepare 需要一个导入计划 id 与 --project <UUID>；例：watch import-codex project-prepare <plan-id> --project <uuid> --experimental',
  'project-confirm': 'project-confirm 需要一个项目关联计划 id；例：watch import-codex project-confirm <plan-id> --experimental',
  'project-status': 'project-status 需要一个项目关联计划 id；例：watch import-codex project-status <plan-id>',
};

/**
 * `watch import-codex --help` / `-h` / `help` 的用法文本。
 *
 * 这条路径在主 CLI 的参数解析之前就分派了，主 CLI 的 `--help` 到不了这里：以前三种写法分别得到
 * 「未知参数: --help」「未知参数: -h」「未知的 import-codex 子命令: help」——用户来问怎么用，
 * 得到的是「你写错了」。逐条说明直接取自缺位置参数时的那张表，两处不会各说各的。
 */
export function importUsageText(): string {
  return [
    '用法（官方单会话导入，详见 docs/import-codex.md）:',
    ...IMPORT_ACTIONS.map((action) => `  ${IMPORT_POSITIONAL_HINT[action]}`),
    '  写操作（prepare / confirm / project-prepare / project-confirm）必须带 --experimental；--cwd 只有 prepare 接受且必须是绝对路径',
    '  任一子命令加 --json 输出单行 JSON；prepare 可加 --desktop-project；list 只读、不需要 --experimental',
  ].join('\n');
}

/**
 * 文本模式下执行日志里的 id 与路径都是**用户可写字段**（plan.json / outcome.json / 原生项目状态），
 * 一条被改过的日志就能把终端刷满：先按码点截断、再转义控制字符；`--json` 保留原文。
 * 与 `import-codex list` 文本行的 80 / 60 同一口径，路径另给 160（合法深路径不至于被误切）。
 */
const SHOW_ID_LIMIT = 80;
const SHOW_PATH_LIMIT = 160;

function showJournalField(value: string, limit: number): string {
  return escapeControlChars(clipCodePoints(value, limit).text);
}

/**
 * `outcome.json` 同样是用户可写文件：`target` 不是对象、`sessionId` 不是字符串时，
 * 以前 `'target' in result.outcome` 会抛 `Cannot use 'in' operator…`（outcome 是字符串 / 数字），
 * 或 `clipCodePoints(number)` 抛 TypeError。这里收窄成「有没有可展示的目标会话 id」，
 * `--json` 的 outcome 保留原文。
 */
function outcomeTargetSessionId(outcome: unknown): { shown: string } | { unusable: true } | null {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return null;
  if (!('target' in outcome)) return null;
  const target = (outcome as { target?: unknown }).target;
  if (!target) return null;
  if (typeof target !== 'object' || Array.isArray(target)) return { unusable: true };
  const id = (target as { sessionId?: unknown }).sessionId;
  return typeof id === 'string' && id ? { shown: id } : { unusable: true };
}

/**
 * 项目关联计划的文本模式摘要（三行）。`projectName` / `projectId` 来自原生 app-server 的
 * `project/read` 响应，是 Codex 侧写入的名字——与本仓库所有插值进终端的字符串同属不可信输入，
 * 必须过 `escapeControlChars()`（ESC 能改颜色 / 窗口标题 / 清屏，而 stdout 没有第二个显示层），
 * 长度也必须与 `status` / `prepare` 文本同一个上限（`showJournalField()`）。
 * 抽成函数是为了让这段逐字可测：文本模式整体只有真连上 codex app-server 才走得到。
 */
export function formatProjectPlanText(plan: {
  thread: { sessionId: string; cwd: string };
  projectName: string;
  projectId: string;
}): string {
  return (
    `线程: ${showJournalField(plan.thread.sessionId, SHOW_ID_LIMIT)}\n` +
    `项目: ${showJournalField(plan.projectName, SHOW_ID_LIMIT)} (${showJournalField(plan.projectId, SHOW_ID_LIMIT)})\n` +
    `目录: ${showJournalField(plan.thread.cwd, SHOW_PATH_LIMIT)}`
  );
}

/**
 * 先按白名单自查一遍参数，再把结果交给 `parseArgs`。
 *
 * 直接让 `parseArgs` 报错会把 Node 的英文原文塞给用户（`Unknown option '--desktop'` /
 * `Option '--cwd' argument is ambiguous.\nDid you forget …`），与这条路径 2026-11-07 起
 * 统一中文的文案不一致，也看不出正确写法。措辞与 `cli-main.ts` 的「未知参数: …」
 * 「--cwd 缺少取值（后面跟着 …）」保持一致。
 */
function validateImportArgs(args: string[]): void {
  // 同一个取值选项给两次时 `parseArgs` 只保留后一个，前一个静默消失。这条路径全是**写操作**
  // （prepare 起就绑定目标目录 / 项目），「两个 --cwd 该用哪个」必须由用户决定，见 `cli-main.ts`
  // 的 `parseArgs` 里同一处判定与生态依据（clap / flaget）。布尔开关重复是幂等的，不在此列。
  const seenValues = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') return; // 之后都是位置参数，交给 parseArgs
    if (!arg.startsWith('-') || arg === '-') continue;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    const name = flag.replace(/^-+/, '');
    if (IMPORT_VALUE_FLAGS.has(name)) {
      const value = inline ?? args[i + 1];
      // `--cwd=` / `--project=` 或独立空 token 都算「缺少取值」：空串既不是绝对路径，也不是 UUID。
      if (value === undefined || value === '') {
        const suffix = inline === undefined ? '' : `（写成 ${escapeControlChars(flag)} <取值>）`;
        throw new Error(`${escapeControlChars(flag)} 缺少取值${suffix}；可用: ${IMPORT_USAGE_HINT}`);
      }
      if (inline === undefined) {
        // 下一个 token 仍是 flag：说明取值漏了，别把它吞成值
        if (value.startsWith('-')) {
          throw new Error(`${escapeControlChars(flag)} 缺少取值（后面跟着 ${escapeControlChars(value)}）；可用: ${IMPORT_USAGE_HINT}`);
        }
        i += 1;
      }
      // 同时说出两个值：只说「不能给两次」的话，用户还得回头翻命令才知道自己写了哪两处
      const first = seenValues.get(name);
      if (first !== undefined) {
        throw new Error(
          `${escapeControlChars(flag)} 给了两次（第一次: ${escapeControlChars(first)}，第二次: ${escapeControlChars(value!)}）；同一个参数只给一次——` +
            `只认后一个、前一个会被静默丢掉，去掉多余的那个后重试；可用: ${IMPORT_USAGE_HINT}`,
        );
      }
      seenValues.set(name, value!);
      continue;
    }
    if (IMPORT_BOOLEAN_FLAGS.has(name) && flag.startsWith('--')) {
      if (inline === undefined) continue;
      throw new Error(`${escapeControlChars(flag)} 不接受取值，写成 ${escapeControlChars(flag)} 即可；可用: ${IMPORT_USAGE_HINT}`);
    }
    // 与主 CLI 同一条规则：只在唯一的近邻（或唯一前缀，如 `--desktop`）上给建议，否则只列可用项
    const near = closestFlag(arg, [...IMPORT_BOOLEAN_FLAGS, ...IMPORT_VALUE_FLAGS]);
    throw new Error(`未知参数: ${escapeControlChars(arg)}${near ? `；最接近的是 ${near}` : ''}；可用: ${IMPORT_USAGE_HINT}`);
  }
}

export async function runImportCodex(args: string[]): Promise<void> {
  // 开关只在 `--` 之前找：之后的 token 是位置参数，下面的参数校验与 parseArgs 也都这样处理
  const options = optionArgs(args);
  const json = options.includes('--json');
  // 与主 CLI 的 `--help` 同一份契约：要用法是成功路径，用法走 stdout、exit 0，
  // `--json` 回 `{ ok:true, help }`（仍是单行 JSON）
  if (options.includes('--help') || options.includes('-h') || args[0] === 'help') {
    if (json) console.log(JSON.stringify({ ok: true, help: importUsageText() }));
    else console.log(importUsageText());
    return;
  }
  try {
    validateImportArgs(args);
    let parsed;
    try {
      parsed = parseArgs({
        args, allowPositionals: true, strict: true,
        options: { json: { type: 'boolean' }, experimental: { type: 'boolean' }, cwd: { type: 'string' }, project: { type: 'string' }, 'desktop-project': { type: 'boolean' } },
      });
    } catch (error) {
      // 兜底：白名单没覆盖到的解析错误（如 Node 版本差异）同样不能把英文原文抛给用户
      const code = (error as NodeJS.ErrnoException).code;
      if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS')) {
        throw new Error(`参数不合法（${code}）；可用: ${IMPORT_USAGE_HINT}`);
      }
      throw error;
    }
    const { values, positionals } = parsed;
    const [action, rawId] = positionals;
    // 位置参数与 `--project` 都是**从我们自己的输出里复制的标识符**（`计划: <planId>`、
    // `watch sessions` 里的会话 id、Codex 项目列表里的项目 UUID），与主 CLI 的 `trimUserKey()`
    // 同一约定：写入侧从不产生首尾空白（计划 id 是 sha256 十六进制、会话 id 是各家生成的 UUID），
    // 去掉空白不可能指向另一个对象；而这条路径自己解析参数，主 CLI 的归一化到不了这里。
    // 2026-11-09 实测（隔离 HOME，假 codex 过版本门禁）：`status " <planId> "` 回
    // 「导入计划 id 需要 64 位小写十六进制（sha256），收到:  b1318ff5… 」，`prepare " <uuid> "`
    // 回「来源会话 id 需要 Claude 会话 UUID…收到:  1111… 」——报错里那串 id 一个字符都没抄错，
    // 多出来的空白在终端上几乎看不见，用户只会反复核对一串正确的值。
    const id = rawId === undefined ? undefined : trimUserKey(rawId);
    const project = values.project === undefined ? undefined : trimUserKey(values.project);
    // 子命令拼错与「少给位置参数」以前落到同一条整页用法：用户得逐字比对六条子命令才知道
    // `prepr` 是 `prepare` 打错，还是确实少给了一个参数。两种分开说，与 `cmdChain` 对齐。
    if (action && !(IMPORT_ACTIONS as readonly string[]).includes(action)) {
      const near = closestCommand(action, IMPORT_ACTIONS);
      throw new Error(
        `未知的 import-codex 子命令: ${escapeControlChars(action)}${near ? `；最接近的是 ${near}` : ''}；可用: ${IMPORT_ACTIONS.join(' / ')}（详见 docs/import-codex.md）`,
      );
    }
    if (!action) {
      throw new Error(
        `缺少 import-codex 子命令；可用: ${IMPORT_ACTIONS.join(' / ')}（详见 docs/import-codex.md）`,
      );
    }
    // `list` 是唯一不带位置参数的子命令，必须排在「缺 id」「多给位置参数」两条通用判定之前：
    // 落到那两条会得到「list 需要一个位置参数」，而这条命令恰恰是用来找计划 id 的。
    // 它只读执行日志（与 `watch doctor` 同一份 `listSummary()`）：不连 Codex、不读原生会话、不写文件。
    if (action === 'list') {
      if (positionals.length > 1) {
        throw new Error(
          `list 不接受位置参数，多给了: ${escapeControlChars(positionals.slice(1).join(' '))}；列出全部计划用 watch import-codex list，只查一份计划请用 watch import-codex status <plan-id>`,
        );
      }
      if (values.cwd !== undefined) throw new Error('list 不接受 --cwd（它只读执行日志，不绑定目录）；去掉 --cwd 重跑：watch import-codex list');
      if (values['desktop-project']) throw new Error('list 不接受 --desktop-project（它只读执行日志）；去掉它重跑：watch import-codex list');
      if (project !== undefined) throw new Error('list 不接受 --project（它只读执行日志）；去掉 --project 重跑：watch import-codex list');
      const listing = await createOfficialCodexImport().list();
      if (json) console.log(JSON.stringify({ ok: true, ...listing }));
      else {
        console.log(
          `导入计划: ${listing.plans.length} 个（执行日志目录: ${escapeControlChars(officialImportJournalRoot())}）`,
        );
        for (const plan of listing.plans) {
          // 已导入的计划带上目标会话 id：不必再跑一次 status 才敢 watch open。
          // route / targetSessionId 来自 plan.json 与 outcome.json（用户可写），文本行必须有界；
          // JSON 仍保留原文，别在结构里截断
          const route = escapeControlChars(clipCodePoints(plan.route, 80).text);
          const target = plan.targetSessionId
            ? `  目标会话 ${escapeControlChars(clipCodePoints(plan.targetSessionId, 80).text)}`
            : '';
          console.log(`  ${escapeControlChars(plan.id)}  ${route}  ${plan.status}${target}`);
        }
        // 计划数为 0 不等于「没 prepare 过」：坏日志与非常规条目会让可读计划数为 0，
        // 这时先说「没有可读的计划」，别让用户以为执行日志目录是空的
        if (!listing.plans.length) {
          console.log(
            listing.skipped.length || listing.ignored.length
              ? '  （没有可读的导入计划；读不出来或不是计划目录的条目见警告）'
              : '  （还没有 prepare 过任何计划）',
          );
        }
        const uncertain = listing.plans.filter((plan) => plan.status === 'uncertain');
        // 结果未知的计划不能靠重跑修正：列表只给一行状态的话，用户很难看出该先处理哪几条
        if (uncertain.length) {
          console.log(
            `其中 ${uncertain.length} 个计划结果未知：不要重复执行，也不要删除执行日志或目标锁；用 watch import-codex status <plan-id> 查看具体结果。`,
          );
        }
      }
      // 读不出来的日志与非常规条目都不计入上面的数字：只报「能读的那几条」，用户会以为其余的
      // 根本不存在。与 doctor 同一分档，下一步各不相同（坏日志可删除后重新 prepare，非常规条目先确认来源）
      if (listing.skipped.length) {
        const shown = listing.skipped
          .slice(0, 10)
          .map((s) => {
            // reason 通常以完整 planId 开头；先把它缩成 8 位前缀，截断预算留给真正的原因
            const reason = s.reason.split(s.id).join(s.id.slice(0, 8));
            return `${escapeControlChars(s.id)}（${escapeControlChars(clipCodePoints(reason, 60).text)}）`;
          })
          .join('；');
        console.error(
          `警告: 有 ${listing.skipped.length} 份日志读不出来、未计入上面的列表：${shown}${listing.skipped.length > 10 ? ' 等' : ''}；完整原因见 --json 的 skipped；它们不影响其他计划，可核对后删除该日志目录重新 prepare`,
        );
      }
      if (listing.ignored.length) {
        const shown = listing.ignored
          .slice(0, 10)
          .map((e) => `${escapeControlChars(clipCodePoints(e.name, 40).text)}（${escapeControlChars(clipCodePoints(e.reason, 60).text)}）`)
          .join('；');
        console.error(
          `警告: 执行日志目录里有 ${listing.ignored.length} 个条目不是计划目录，未计入统计：${shown}${listing.ignored.length > 10 ? ' 等' : ''}；完整清单与原因见 --json 的 ignored；先确认来源再清理`,
        );
      }
      return;
    }
    if (!id) {
      throw new Error(IMPORT_POSITIONAL_HINT[action] ?? `import-codex ${action} 需要一个位置参数`);
    }
    if (positionals.length > 2) {
      throw new Error(
        `import-codex ${action} 只需要一个位置参数，多给了 ${positionals.length - 2} 个: ${escapeControlChars(positionals.slice(2).join(' '))}；可用: ${IMPORT_USAGE_HINT}`,
      );
    }
    // 写操作同时缺多个参数时只报一个，会让人改两轮才走到终点：一次说全，
    // 但「只缺一个」时仍各说各的，不把已经给对的参数一起指认
    if (action === 'prepare' || action === 'project-prepare') {
      const missing: string[] = [];
      if (!values.experimental) missing.push('--experimental（写操作必须显式确认）');
      if (action === 'project-prepare') {
        if (project === undefined) missing.push('--project <UUID>');
      } else if (values.cwd === undefined) {
        missing.push('--cwd <绝对路径>');
      } else if (!path.isAbsolute(values.cwd)) {
        missing.push(`--cwd 需要绝对路径，收到: ${escapeControlChars(values.cwd)}`);
      }
      if (missing.length) {
        const example = action === 'prepare'
          ? `watch import-codex prepare ${quoteCommandArg(escapeControlChars(id))} --cwd /绝对路径 --experimental`
          : `watch import-codex project-prepare ${quoteCommandArg(escapeControlChars(id))} --project <uuid> --experimental`;
        throw new Error(`${action} 缺少必需的参数：${missing.join('、')}；例：${example}`);
      }
    } else if (!values.experimental && action !== 'status' && action !== 'project-status') {
      // 只剩 confirm / project-confirm 走到这里：只缺 --experimental 一项，谈不上「改两轮」，
      // 但仍要给一句可以直接照着敲的写法——「请先阅读 docs/import-codex.md」等于没说下一步
      throw new Error(
        `${action} 需要 --experimental（写操作必须显式确认）；例：watch import-codex ${action} ${quoteCommandArg(escapeControlChars(id))} --experimental`,
      );
    }
    // 参数用错子命令时说「参数用错」，不能说计划状态：`status` 是只读的，连计划都还没找到，
    // 旧文案「已确认的计划已经绑定工作目录，不要再覆盖」把用户的注意力引去查导入日志 / 目标锁。
    // 每条都指名「哪个子命令不接受哪个参数」并给出可照抄的下一步。
    if (action !== 'prepare' && values.cwd !== undefined) {
      throw new Error(
        `import-codex ${action} 不接受 --cwd（只有 prepare 用它绑定工作目录，其他子命令的计划在 prepare 时就已确定目录）；去掉 --cwd 重跑：watch import-codex ${action} ${quoteCommandArg(escapeControlChars(id))}`,
      );
    }
    if (action !== 'prepare' && values['desktop-project']) {
      throw new Error(
        `import-codex ${action} 不接受 --desktop-project（只有 prepare 接受）；去掉它重跑：watch import-codex ${action} ${escapeControlChars(id)}`,
      );
    }
    if (action !== 'project-prepare' && project !== undefined) {
      throw new Error(
        `import-codex ${action} 不接受 --project（只有 project-prepare 接受）；要按项目导入请改用 watch import-codex project-prepare ${escapeControlChars(id)} --project <UUID> --experimental，否则去掉 --project 重跑`,
      );
    }
    // `--cwd` 的写法归一只发生在主 CLI 的 `parseArgs` 里；这条路径自己解析参数，以前把原串直接传给
    // `prepare()`，而导入按 `encodeClaudeProjectDir(cwd)` 与会话记录里的 cwd 做**字符串**精确比较：
    // 尾斜杠（`/proj/`）与 `.` 段（`/proj/.`）都被讲成「来源会话不属于指定的项目目录」，可那是同一个
    // 目录。`path.resolve` 幂等、不动符号链接与大小写，与主 CLI 同一条约定。
    // 软链 / `/var` 与 `/private/var` / 大小写这一档 `resolve` 抹不平，由 `prepare()` 给出别名说明。
    const cwd = action === 'prepare' ? path.resolve(values.cwd!) : undefined;
    const service = createOfficialCodexImport();
    const result = action === 'prepare'
      ? await service.prepare(id, cwd!, { desktopProject: values['desktop-project'] })
      : action === 'confirm' ? await service.confirm(id)
        : action === 'project-prepare' ? await service.projects.prepare(id, project!)
          : action === 'project-confirm' ? await service.projects.confirm(id)
            : action === 'project-status' ? await service.projects.status(id) : await service.status(id);
    const ok = result.status !== 'uncertain';
    if (json) console.log(JSON.stringify({ ok, ...result }));
    else {
      console.log(`计划: ${result.planId}\n状态: ${showJournalField(result.status, SHOW_ID_LIMIT)}`);
      if ('thread' in result.plan) console.log(formatProjectPlanText(result.plan));
      else {
        console.log(
          `来源: ${showJournalField(result.plan.source.sessionId, SHOW_ID_LIMIT)}\n` +
            `项目目录: ${showJournalField(result.plan.source.cwd, SHOW_PATH_LIMIT)}`,
        );
      }
      if ('evidenceScope' in result && result.status === 'associated') console.log('这里只记录关联结果；status 不查询实时项目成员关系。');
      console.log(`Codex 数据目录: ${showJournalField(result.plan.target?.path ?? result.plan.codexHome, SHOW_PATH_LIMIT)}`);
      if ('warnings' in result) for (const warning of result.warnings) console.error(`警告: ${escapeControlChars(warning)}`);
      if (result.canConfirm) console.log(`审阅计划后，显式执行：watch import-codex ${action!.startsWith('project-') ? 'project-confirm' : 'confirm'} ${result.planId} --experimental`);
      const outcomeTarget = outcomeTargetSessionId(result.outcome);
      if (outcomeTarget && 'shown' in outcomeTarget) console.log(`目标: ${showJournalField(outcomeTarget.shown, SHOW_ID_LIMIT)}`);
      // 有 target 却读不出会话 id：不能静默当成「没有目标」，原文在 --json 的 outcome 里
      else if (outcomeTarget) console.log('目标: 无法识别（outcome.json 里的 target.sessionId 不是非空字符串；完整原文见 --json 的 outcome）');
      if (!ok) console.log(`导入可能已部分完成：不要重复执行，也不要删除执行日志或目标锁：${result.targetLockPath ? showJournalField(result.targetLockPath, SHOW_PATH_LIMIT) : 'unknown'}`);
    }
    if (!ok) process.exitCode = 2;
  } catch (error) {
    const message = error instanceof Error ? error.message : '导入命令失败';
    if (json) console.log(JSON.stringify({ ok: false, error: message }));
    // 文本模式：错误消息里可能插值用户输入 / 外部路径，与其他输出行同一条规则；JSON 保持原文
    else console.error(escapeControlChars(message));
    process.exitCode = 1;
  }
}
