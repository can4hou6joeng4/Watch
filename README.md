<div align="center">
  <img src="assets/app-icon@2x.png" width="112" height="112" alt="Watch 应用图标" />
  <h1>Watch · 值更</h1>
  <p><b>Relieving the watch. The voyage never stalls.</b></p>
  <a href="https://github.com/can4hou6joeng4/Watch/stargazers"><img src="https://img.shields.io/github/stars/can4hou6joeng4/Watch?style=flat-square" alt="Stars"></a>
  <a href="https://github.com/can4hou6joeng4/Watch/actions/workflows/ci.yml"><img src="https://github.com/can4hou6joeng4/Watch/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/can4hou6joeng4/Watch/releases"><img src="https://img.shields.io/github/v/tag/can4hou6joeng4/Watch?label=version&style=flat-square" alt="Version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.13-3c873a?style=flat-square" alt="Node">
  <br>
  <a href="README.en.md">English</a> · 官网 <a href="https://relay.bobochang.cn/">relay.bobochang.cn</a> · 相关项目 <a href="https://github.com/can4hou6joeng4/Homeport">Homeport</a>
</div>

## 为什么

当当前 Agent 限额用完、上下文满了，或排查停滞想换一家时，已有的结论、失败的尝试和工具轨迹都留在原工具里。重述背景成本高，还容易漏掉关键约束。

Watch 只做一件事：**把已保存的会话记录连同工作目录交到目标工具，让同一项工作继续。**

操作说明在官网 [实操指南](https://relay.bobochang.cn/#guides)：[Claude Code 限额后转入 Codex](https://relay.bobochang.cn/guides/claude-code-limit-to-codex/)、[上下文满与账户限额](https://relay.bobochang.cn/guides/context-limit-vs-usage-limit-handoff/)、[OpenCode 与 SQLite 隔离](https://relay.bobochang.cn/guides/opencode-handover-sqlite-isolation/)、[Opus 5.5 与 5 小时限额](https://relay.bobochang.cn/guides/opus-5-5-five-hour-limit/)、[0 轮空会话的识别与恢复](https://relay.bobochang.cn/guides/empty-session-resume-check/)、[没有适配器时用 watch prompt 交接](https://relay.bobochang.cn/guides/prompt-handoff-without-adapter/)、[Codex 会话只剩 .jsonl.zst 时怎么恢复](https://relay.bobochang.cn/guides/codex-compressed-rollout-recovery/)。

它不提供模型、不绕过配额、不代替原生 Agent 聊天，也不默认搬迁权限、凭据或插件；接力的是已有记录，不是模型未记录的内部状态。当前实现以 CLI 会话与终端恢复为主，产品方向包含经过验证的桌面端入口，但**官方支持互通不等于 Watch 已经集成**。

## 演示

下图为隔离环境中用合成会话生成的真实运行结果，**不是原生验收证据**。

<table>
<tr>
  <td align="center" colspan="3">
    <img src="assets/cli-claude-to-opencode.webp" alt="CLI：Claude Code → OpenCode 会话接力" width="640">
    <br><b>CLI 接力</b> · Claude Code → OpenCode
    <br><sub>status → sessions → switch opencode → status，按真实时序回放</sub>
  </td>
</tr>
<tr>
  <td align="center" width="33%" valign="top">
    <img src="assets/desktop-01-source.webp" alt="桌面端：来源会话与上下文">
    <br><b>来源会话</b> · 反查 cwd 与上下文
    <br><sub>会话 ID、工作目录、用量与工具痕迹</sub>
  </td>
  <td align="center" width="33%" valign="top">
    <img src="assets/desktop-02-preview.webp" alt="桌面端：官方导入预览">
    <br><b>导入预览</b> · 确认前只读
    <br><sub>桌面项目、工作目录、CLI 版本与计划 ID</sub>
  </td>
  <td align="center" width="33%" valign="top">
    <img src="assets/desktop-03-imported.webp" alt="桌面端：导入完成与独立打开">
    <br><b>导入完成</b> · 再独立打开
    <br><sub>目标线程保留，打开失败只重试打开</sub>
  </td>
</tr>
<tr>
  <td align="center" width="33%" valign="top">
    <img src="assets/desktop-04-history.webp" alt="桌面端：接力记录（空态）">
    <br><b>接力记录</b> · 空态与口径说明
    <br><sub>这是工作目录的链式接力历史，不是导入执行日志</sub>
  </td>
  <td align="center" width="33%" valign="top">
    <img src="assets/desktop-05-compat.webp" alt="桌面端：支持路径">
    <br><b>支持路径</b> · 逐方向证据边界
    <br><sub>限定验收 / 逐方向验收 / 未接入</sub>
  </td>
  <td align="center" width="33%" valign="top">
    <img src="assets/desktop-06-dark.webp" alt="桌面端：暗色外观">
    <br><b>暗色外观</b> · 亮色 / 暗色 / 跟随系统
    <br><sub>偏好保存在本地</sub>
  </td>
</tr>
</table>

桌面侧栏「近期会话」中的压缩会话会标为「压缩副本」，并显示「压缩于…」；来源面板遇到压缩副本会说明轮次与用量来自解压流、Watch 不会写入它，可写预检遇到压缩副本目标时会说明这次零增量不需要写入，接力记录页也会标明链尾是压缩副本。链记录里写的 `.jsonl.zst` 已被原生重新展开成同名明文时，接力记录页改为说明当前按明文显示、下一次 switch 会把记录改指到明文。这个时间是副本的文件修改时间，不是最后一次对话时间。

## 安装

CLI 和桌面端运行时都需要 **Node ≥ 22.13**，以及实际使用的 Agent CLI。两份 `package.json` 也用 `engines.node` 声明这个下限，npm 安装时会提前提示版本不匹配；CLI 入口另有自己的版本守卫。Codex 压缩会话（`.jsonl.zst`）的按 id 只读解析另需 Node ≥ 22.15 的内置 zstd 解压；低于该版本时，这些副本仍只走「在 Codex 里重新展开」一条路，输出会写明版本原因。

按系统和处理器选择桌面安装包，下载见 [GitHub Releases](https://github.com/can4hou6joeng4/Watch/releases)。

| 平台 | 安装包 |
| --- | --- |
| macOS Apple 芯片 | `*_aarch64.dmg` |
| macOS Intel | `*_x64.dmg` |
| Windows x64 | `*_x64-setup.exe` |
| Debian / Ubuntu amd64 | `*_amd64.deb` |

**从源码运行**。本地运行或打包桌面端时，需要 Rust 和当前平台的 Tauri 构建依赖。

```bash
npm install                                  # 仓库根
npm --prefix desktop install                 # 桌面端依赖另装

npm run watch -- status --json               # 直接使用 CLI
npm run desktop:dev                          # 本地运行桌面端（Vite 在 1420）
npm --prefix desktop run build               # 桌面前端构建
cd desktop && npx tauri build                # 打包当前平台
```

预览官网时，先运行 `npm run site:build`，再运行 `npm run site:preview`。预览服务仅监听 `127.0.0.1`，默认端口为 4173，支持直接打开 `/en/` 和指南地址。

更多约定（代码风格、测试隔离、提交规范）见 [贡献指南](CONTRIBUTING.md)。

## 使用

1. 从原生 Agent 取得会话 ID，粘贴到 Watch。
2. 核对识别出的来源 Agent 和项目目录；**识别失败时不要直接按其他工具恢复**。
3. 选择来源 Agent 继续原会话，或选择另一家执行接力。选择目标本身不会写入；目标可能是新会话，也可能复用匹配的既有会话并补充增量。
4. 使用所选终端继续，或选择「仅复制命令」自行运行。终端打开失败时有复制回退。

常用命令（均支持 `--json`；成功与失败都向 stdout 输出单行 JSON，诊断走 stderr）：

```bash
npm run watch -- status --json                  # 当前目录的会话、链尾与切换历史
npm run watch -- sessions --json                # 该目录下各 Agent 的原生会话
npm run watch -- sessions --include-compressed  # 另列出只有 .jsonl.zst 的 Codex 会话（Node ≥ 22.15）
npm run watch -- recent --include-compressed    # 「近期」列表同样包含这些压缩会话
npm run watch -- search "关键词" --include-compressed  # 搜索索引连同 .jsonl.zst 压缩副本一起建立（Node ≥ 22.15）
npm run watch -- switch codex                   # 把链尾内容交接给 Codex，输出恢复命令
npm run watch -- adopt claude                   # 把已有 Claude 会话接入链
npm run watch -- new pi                         # 在链上新建另一侧会话（空链时直接起会话）
npm run watch -- open <session-id> --json       # 反查 cwd 并输出可粘贴的打开命令
npm run watch -- open <session-id> --to codex   # 把该会话内容转入 Codex
npm run watch -- prompt <session-id> > seed.md  # 目标工具没有适配器时，导出「摘要交接」文档
npm run watch -- prompt > seed.md               # 省略 id：取本目录按修改时间最新的可读会话
```

<details>
<summary>全部 CLI 子命令</summary>
<br>

```text
status   [--cwd <path>] [--chain <id|name>]                 会话、链尾与切换历史
sessions [--cwd <path>] [--chain <id|name>] [--include-compressed]   各 Agent 在该目录的原生会话；可另列 Codex 压缩副本
switch   <provider> [--cwd <path>] [--chain <id|name>]      链尾内容交接给目标 provider
adopt    <provider> [--session <id>] [--cwd <path>] [--chain <id|name>]   把已有原生会话接入链
new      <provider> [--cwd <path>] [--chain <id|name>]      在链上新建另一侧会话
chain    list|new|rename|archive|use [--cwd <path>]         链的增删改与切换
search   <query> [--cwd <path>] [--reset-index] [--include-compressed]   本地全文检索（FTS5）；--reset-index 只清索引并压缩库文件（链与切换记录不动）；--include-compressed 连同 Codex 压缩副本一起建索引
usage    [--cwd <path>] [--chain <id|name>]                 链上各会话的 token 用量
recent   [--cwd <path>] [--limit <n>] [--include-compressed]   近期会话反查记录（默认 8 条，最多 50）；可另列 Codex 压缩副本
providers                                                   各 Agent 的本机安装检测
capabilities                                                各 Agent 的读写能力矩阵（代码事实，不探测本机 CLI）
doctor   [--cwd <path>] [--strict]                          环境诊断（Agent 检测 / Claude 保留期 / 本地库 / 本地库体积与索引规模 / 导入日志）；不改动原生会话，本地库不存在时会创建 Watch 本地库；发现硬失败时退出码 1，--strict 让警告也算失败
open     <session-id> [--from <id>] [--provider <name>] [--to <provider>] [--check]
prompt   [<session-id>] [--provider <name>] [--profile minimal|standard|verbose|full] [--last <n>] [--since-compact]   摘要交接：把会话渲染成可粘贴的 Markdown（降级方案，不写任何文件）
inspect  <session-id> [--provider <name>] [--json]         只读查看会话元数据与轮次、事件、附件、坏行及披露计数
import-codex  prepare|confirm|status|list|project-prepare|project-confirm|project-status   官方单会话导入（实验性，详见 docs/import-codex.md）
```

`watch --help`（`help` / `-h` 同义）把完整用法打到 stdout 并以 0 退出，可以直接接管道；`--json` 时回单行 `{ ok: true, help }`。参数写错时用法仍走 stderr、退出码 1。`import-codex --help` 同一约定。

</details>

<details>
<summary>CLI 输出参考</summary>
<br>

**`open --to` 预检与计划**

运行 `watch open <session-id> --to <provider> --check --json` 可预览目标与待写入的轮数。规划失败时返回 `ok: false`。规划完成但当前不允许写入时，结果包含 `ok: true`、`writable: false` 和 `blocked`，命令以 1 退出。预检可能创建 Watch 本地数据库或更新会话位置记录，原生会话保持原样。

预检和实际执行的结果共用 `plan`。

**写入被拒（`blocked`）**

`new`、`switch`、`adopt` 与 `open` 的写路径在实际写入被拒时统一给出 `ok: false`、`blocked: true`、`code`、`hint`，退出码为 1；能指认会话时还带 `sessionId`。`new` 的链尾已是目标 provider 但会话文件被删、只剩压缩副本或读不出来时也走这份结构：`code` 分别为 `target_missing` / `target_unreadable`，`hint` 按副本形态与修复方向分档；健康链尾的「直接 resume 即可」或 0 轮提示仍是普通 `error`，不带 `blocked`。文本模式在错误前加 `[blocked:<code>]`，另起一行给 `hint`。如果链尾文件缺失，可从备份还原、用 `watch adopt <provider> --session <另一个会话 id>` 换绑，或另建一条链。链尾文件是 0 字节时仍走 `target_unreadable`，但错误正文与 `hint` 改为说明内容已丢失、需从备份恢复（Watch 不会替你重建历史），不再让人去查一个并不存在的权限问题。目标是 Codex 压缩副本时，`open <id> --from` 会在写入前拒绝、说明「本次未写入任何内容」并以 `blocked.code: target_compressed` 结构化返回，`switch` 的零增量整份重写也会跳过并披露：明文不能追加到 `.jsonl.zst` 的 zstd 帧之后，需先让原生重新展开或改选目标。`open <id> --to <provider> --check` 对这类目标在确有增量要写时返回 `writable: false` 与 `blocked.code: target_compressed`，与执行同一结论；零增量不需要写入，仍可通过。真正执行 `open --to` 或 `switch` 时被同一道守卫拒绝，也返回 `blocked.code: target_compressed`，脚本不必解析中文错误。反过来，链记录里的 Codex 会话被原生压缩、原 `.jsonl` 不在时，`switch` 会经适配器按 id 找到同名 `.jsonl.zst`，按解压流只读读取并在 `warnings` 说明来源来自压缩副本、链记录改指副本；这条路径只读来源，不解禁对压缩副本的写入。`adopt --session <id>` 对只剩完好压缩副本的 Codex 会话也按同一路径反查：确认 cwd 属于当前目录后写入链记录，并在 `warnings` 说明链记录指向压缩副本、可按解压流只读读取但切回需要增量时不会写入；0 字节副本仍按「找到了但读不出来」拒绝，不报「在当前目录找不到会话」。Codex 归档的会话（原生把它们挪进扁平的 `archived_sessions/`）在活跃目录未命中时也可按 id 解析：`open` / `prompt` / `inspect` / `adopt` 会读取并说明「已归档、Watch 按只读来源解析、不会写入这个文件」，链上以它为来源的 `switch` 照常交接并在 `warnings` 里说明不会改动归档文件；但归档会话不能作为写入目标，适配器、`open --from` 与 `open --to --check` 都在 I/O 前以 `blocked.code: target_archived` 拒绝并说明本次未写入任何内容，需先在 Codex 里取消归档（恢复）再重试。列表与自动挑选仍只看 `sessions/`，与原生默认一致。Codex 的 `thread/revert`（回退）会保留会话 id、把 rollout 文件改名为 `rollout-<时间>-<会话 id>_<rollout id>.jsonl`：Watch 按原生规则把第一个 UUID 当会话 id，这类会话现在能正常出现在 `sessions` / `recent` 里、按 id `open` / `switch`；同一会话经多次回退留下的多份 rollout 只列原生会恢复的最新一份。链记录里保存的旧路径不会自动跟着改名：`watch adopt codex --session <同一个会话 id>` 会把它改指到按 id 解析出的新路径并在结果里说明改了什么。在改指之前，`status` / `new` / `switch` 也不再把它讲成「文件已不存在」：按 id 反查发现同一会话在新路径时，会说明文件被原生改名或移动、给出新旧路径，并提示用 `watch adopt <provider> --session <同一个 id>` 改指链记录；`switch` 到别家时会按新路径只读来源并让本次切换记录改指新路径。反查本身失败（权限、扫描故障）时只披露「无法确认是否只是改名」，不冒充会话已删除。同一会话被原生归档（`archived_sessions/`）时也按这条路径处理：`switch` 到同一家会核对归档文件本身，但不把 resume 标成可用（归档会话不会被原生 resume 恢复）；`switch` 到别家把它当只读来源读取并继续交接。

Codex 的 `history_mode: "paginated"` 分页历史（一次回退 / 分叉写出只带自己增量的新 rollout，靠 `history_base` 指向更早的分片）现在按分片链只读拼接：`sessions` 预览、`watch prompt` 与 `open` / `switch` 的交接都从最早的分片开始，而不是只剩链尾那一段；祖先分片按原生记录的 ordinal / 字节截止点截取前缀，`.jsonl.zst` 分片走解压流。任何分片缺失、读不出来、比记录的截止点短或引用成环时，都会在预览、交接和错误里说明历史不完整，不会把「读不出来」讲成「没有」。写入侧仍只追加到链尾文件、不生成 `history_base` / `ordinal`，这条混合形状未经原生客户端验收。为避免「写进去但原生看不到」，追加前会只读核对原生权威：链记录指向的 rollout 已被同一线程的更新 rollout 取代（原生 `threads.rollout_path`，或没有状态库时按原生文件名顺序）时以 `blocked.code: codex_target_superseded` 拒绝并提示 `watch adopt codex --session <同一个会话 id>` 改指；目标是分页历史时以 `codex_paginated_append_unsupported` 拒绝并提示改用 `watch new codex` 或 `watch import-codex`；状态库读不出来且同一线程有多份 rollout、或索引指向的文件缺失时也会拒绝，不猜测。以上都说明本次未写入任何内容，`open --to --check` 与执行给出同一个 `code`；`open` / `switch` 的零增量切换不写文件，不受影响。

- `plan.kind` 表示目标选择方式。`resume` 恢复同一家工具的原会话，`chain` 使用链上配对会话，`reuse` 使用按内容匹配的既有会话，`new` 新建。`plan.turnCount` 是计划写入的轮数。
- `plan.reuseScanIncomplete` 在计划新建且复用扫描不完整时列出原因。`capped` 表示达到列表上限，`candidates-unreadable` 表示有候选会话读不出来，`list-failed` 表示会话列表读取失败，`unattributable` 表示有会话文件因无法归属目录而被跳过。此时新建可能产生重复会话。
- `plan.chainPairSkipped` 在跳过链上配对会话时给出该会话的 ID 和原因。`zero-byte` 表示文件 0 字节，`zero-turns` 表示解析出 0 轮，`unreadable` 表示读取失败，`compressed` / `compressed-empty` 表示只剩压缩副本，`diverged` 表示缺少来源一半或更多轮次，`gone` 表示共享容器里已查不到这条会话（共享存储文件还在或已不在），`unconfirmed` 表示无法确认这条会话是否还在共享容器里（反查失败，或链记录绑定的库不是当前使用的库）。链记录仍指向原配对会话；除 `gone` 与 `unconfirmed` 外，之后的 `switch` 仍可能选中它，而这两种会被 `switch` 判为不能沿用并改指新会话。

`inspect` 对 JSONL 会话统计坏行，Codex 的 `.jsonl.zst` 压缩副本按解压流统计，两者同口径；解压按 zstd 帧逐个进行，拼接帧与 skippable 帧都能完整读出，帧被截断或完整帧之后跟着无法识别的字节时报「无法解压…可能只写了一半」，不会静默只交出前半段。`--json` 中，`badLinesStatus` 为 `complete` 时，`badLines` 是完整扫描的计数。`incomplete` 表示扫描未完成，计数是已确认的下界，原因见 `warnings`。SQLite 等不适用的来源返回 `not-applicable`，`badLines` 为 `null`。文本与 `warnings` 的「解析出 0 轮」结论同样先看坏行：有坏行时说明更可能是文件被截断，扫描未完成时保留失败原因，不再说成「可能只有系统事件 / 元数据」。用量数字同一判据：来源的用量数据源里有无法解析的行时，`--json` 带 `usageBadLines`，文本在数字后括注这只是下界；扫描失败时带 `usageBadLinesScanError`，表示合计可能偏少且无法确认程度。

`inspect --json` 的 `session.storageScope` 为 `session-file`（单会话文件）或 `shared-database`（OpenCode 共享数据库）。`sizeBytes` 和 `modifiedAt` 描述 `filePath` 指向的文件；`session.compressed` 为 `true` 时指向的是 `.jsonl.zst` 压缩副本，大小与修改时间是副本本身，不是展开后的会话，文本模式会单独说明。OpenCode 单条会话的更新时间另见 `session.recordedUpdatedAt`，值缺失或不可用时为 `null`。会话记录的工作目录不可用时，`session.recordedCwdState` 带与 `cwdState` 相同的取值（`missing` / `not-directory` / `denied` / `unknown`，最后一种附 `reason`）；健康目录或会话没有记录目录时不出现。`inspect`、`providers` 与 `capabilities` 都不读 `--cwd`（前者按会话 id 全局反查，后两者与目录无关）；显式给了会在 `warnings` 里说明它没有参与，文本模式打到 stderr。Grok 的记录没有逐轮时间戳，`structure.firstTimestamp` / `lastTimestamp` 是推定值，此时 `--json` 另带 `timeRangeNote` 说明来源，文本输出在时间范围后括注。`structure.timestampedTurns` 是计入时间范围的轮数；部分轮次缺时间戳时，`--json` 另有 `timestampNote` 写明覆盖比例，文本输出同样括注。`structure.events.danglingToolCalls` 统计按 callId 找不到对应结果的工具调用；可能在等待用户审批、仍在运行或已中断，不等于数据丢失，输出只给计数，不给 callId 或工具入参。`structure.events.orphanToolResults` 统计按 callId 找不到对应调用的工具结果（常见于上下文压缩后的残留）；部分来源会把这类结果转成上下文披露而不是孤立结果事件，此时看 `disclosureEvents` 与相关 `warnings`。
`open` / `switch` 的未闭合调用警告会给出 callId 预览，其中的 ESC / 换行等控制字符先转义再显示；`inspect` 文本模式的警告也按同一规则显示，`--json` 保留原值。失败输出、阻断提示与用量 / 坏行说明同样先转义再打印；悬空尾轮的用户文本预览也按此处理。链名、链 id 与会话 id 在 `chain` / `status` 的文本输出里同样转义，`--json` 仍保留原值。

读取 `status --json` 的血缘图时，用 `nodes[].key` 匹配 `edges[].from` 和 `edges[].to`。展示会话身份时用节点里的原始 `provider` 和 `sessionId`。

`doctor --json` 的 `claudeRetention` 报告 Claude Code 用户设置中的保留期，`claudeProjectRetention` 报告项目设置里读到的值：当前目录下的 `.claude/settings.local.json` 与 `.claude/settings.json`，以及在普通 Git 仓库子目录运行时仓库根目录的 `.claude/settings.local.json`（`scope` 为 `repository-local`）。设置路径异常、文件不可读或超过 1 MiB 时，返回 `unknown` 并给出原因。`cleanupPeriodDays` 允许写在任意设置文件里，项目设置可以覆盖用户设置；工作树 / 子模块（`.git` 是文件）、仓库根就是家目录或目录所有权不符时跳过仓库根这一份（工作树的估算因此可能偏保守），`--settings` 与管理设置不在范围内，实际清理期限取决于 Claude Code 加载的全部设置。`doctor` 判断链尾风险时按已探测文件的优先级取会被读取的那一份，而不是取所有文件里的最短值：仓库根的 local 覆盖启动目录的 local，项目 local 覆盖 shared，项目设置再覆盖用户设置；被覆盖的短值不报警，高层设置读不出来时也不拿低层值猜测。若这份保留期显式低于官方默认，而链尾的 Claude Code 会话文件比该天数更旧，`doctor` 会把这条链标成清理风险（按文件最后修改时间估算，不宣称一定会被删除）。`store.created` 为 `true` 表示这次诊断新建了本地库（库文件原本不存在），文本模式的「本地库文件」行同样注明；库已存在时该字段不出现。链尾文件是 0 字节时，`status --json` 的 `tips[].emptyFile`、`chain list --json` 的 `chains[].tip.emptyFile` 与 `doctor --json` 的 `store.brokenTips[].emptyFile` 为 `true`（此时 `unreadable` 仍为 `true`）：这类文件的内容已丢失，警告与文本行给出备份恢复指引，不再说「先修好这个文件（权限或内容）」；`sessions --json` 的 `providers[].sessions[]` 与 `recent --json` 的 `sessions[]` 里，0 字节的预览行同样带 `emptyFile: true`（`previewError` 保留），脚本不必解析中文。权限 / I/O 失败不出现该字段。`watch sessions --include-compressed` / `watch recent --include-compressed` 列出的 Codex 压缩副本行带 `compressed: true`，`updatedAt` 是 `.zst` 副本的修改时间（压缩发生的时刻），不是最后一次对话时间；这类行会从副本开头读到首条用户消息生成 `preview`（命中即停，不整份解压），要完整内容请按 id 用 `watch open` / `watch prompt`。另有一条整份列表级的警告说明扫描范围与上述时间语义。`watch search` 默认不把压缩副本建进搜索索引，零命中时会说明「没有进搜索索引」；`watch search --include-compressed` 会连同压缩副本一起建索引（已建索引在之后的默认搜索里仍可命中），坏行统计同样流式解压计数。命中压缩副本时，`hits[]` 条目带 `compressed: true`，文本模式在该行标 `[压缩副本]`，并在 stderr 提示片段来自解压流、完整内容按 id 用 `watch open` / `watch prompt` 读取；若记录里的压缩副本已被原生重新展开为同名明文（副本不在、明文在），`hits[]` 条目改带 `expanded: true`（`filePath` 是当前明文路径），文本模式标 `[压缩副本已展开]`，stderr 说明片段按明文生成。换过 `WATCH_OPENCODE_DB` / OpenCode 数据目录后，旧库建进索引的命中仍会保留：这类命中在 `hits[]` 里带 `otherContainer: true`，文本模式标 `[另一个 OpenCode 库]`，并在 warnings 说明「当前使用的库里按 id 反查不到、换回原来的库才能 open / prompt」——不要把它当成 id 抄错或会话已删除。直接拿旧库的会话 id 运行 `watch open`（含 `--to` 的来源侧）时，反查失败会查本地搜索索引：索引里记着这条会话时，错误会点名记录的那个库与当前使用的库（并提示 `WATCH_OPENCODE_DB`），同库记录则说明当前库里已查不到；换过 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` / `GROK_HOME` / `KIMI_CODE_HOME` / Pi 目录变量后，错误同样点名索引里记录的文件、目录与对应环境变量，并提示换回建索引时的目录（记录的文件已不在时不补这句）。这些提示都注明索引可能已过期、重跑 `watch search` 可刷新。`watch prompt <id>` / `watch inspect <id>` 反查失败时同样会补这句（保持只读：只在本地库已存在时以只读方式查看索引，不创建本地库、不留 `-wal` / `-shm`）；不带会话 id、按目录自动挑选失败时也会补列表侧索引线索（同样只读）；`watch adopt <provider> --session <id>` 同样补这句，并照旧声明本次未写入任何内容。`watch sessions` / `watch recent` / `watch status` 在当前目录整张列表为零时也会查同一份搜索索引：索引里记着这个目录的会话且文件仍在时（记录是压缩副本、原生已重新展开为同名明文时，按明文判断），warnings 会给出条数、provider 与示例文件，并点名对应目录变量、提示换回建索引时的目录（文件已不在、索引为空或库没打开时不补；索引可能已过期，重跑 `watch search` 可刷新）。`watch sessions` 在整份列表不空时也会逐家检查：某一家一条也没列出、索引却记着它的会话时，同样补这句（`--chain` 过滤下某家为空是正常语义，不补）。`watch recent` 在整份列表不空时同样逐家检查，整表为零时只补全局一句；`status` 仍只在整表为零时补。`doctor --json` 另以 `unreadableSessions[]` 逐条列出列得出来、但预览读不出来的非链尾会话（`provider` / `sessionId` / `filePath` / `reason`），0 字节同样另带 `emptyFile: true`；链尾已在 `store.brokenTips[]` 里说明，不重复列入。`status --json` 的 `chainTip` 对象与 `tips[]` 里的同一条会话同口径，也带 `unreadable`，0 字节时另带 `emptyFile`；只读 `chainTip` 渲染链尾的脚本不必再去 `tips[]` 里找同一份事实。`status --json` 的每条切换记录在 `toRef.filePath` 本身是 `.jsonl.zst` 时带 `compressed: true`（记录路径形态）；文本模式逐行标 `[压缩副本]`，链尾之外还有这类记录时另给一条 stderr 提示。其中已被原生重新展开为同名明文的记录另带 `expanded: true` 与当前明文路径 `expandedPath`，文本行并列标 `[记录已展开]`；这类记录的汇总提示改为「当前按明文可读可写，下一次 switch 会改指到明文」，不再让用户去原生里再展开一次。链尾记录里写的 `.jsonl.zst` 已被原生重新展开为同名明文（副本不在、明文在）时，读取侧按明文核对：`status --json` 的 `chainTip.expanded`、`chain list --json` 的 `chains[].tip.expanded` 为 `true`（与 `compressed` 互斥），`doctor --json` 在 `store.expandedTips[]` 给出 `recordFilePath`（记录里的压缩路径）与 `filePath`（当前明文），`usage --json` 在 `notes` 里说明按明文统计；`switch` 与 `open --to` 在 `warnings` 里披露按明文读取，下一次 `switch` 写链记录时改指到明文，`new` 同家链尾的错误也改按重新展开说明，不再说「文件已不存在」。

`usage` 的合计只是「读得出来的部分之和」：读取失败、没有 usage 字段、适配器不提供用量，都会在合计行括注；某个会话的用量数据源有无法解析的行时，合计后另起一行说明这轮是下界，按会话那一行也会就地标出「这个数是下界」——`--json` 对应 `totalExcluded` / `totalMissingUsage` / `totalEmptySessions` / `unsupported` / `byProvider[].usageBadLines`；合法空会话只进 `totalEmptySessions`，不混进「无 usage 数据」。内容文件有坏行时同样会披露，`byProvider[].contentBadLines` 给出坏行数；旁路文件里已经读到的用量仍会保留在合计里，不会因为内容文件的坏行而消失。内容根本解析不出来时，这条会话按读取失败计入合计（说「内容读取失败」而不是「无 usage 数据」），并在 `--json` 里带 `byProvider[].contentUnreadable: true`——脚本靠字段就能与 `contentProblem` 分开，后者说的是「用量读到了，但内容文件已空 / 缺失 / 不可用，内容已丢失」。0 字节主文件的行另带 `byProvider[].emptyFile: true`（与 `status` / `chain list` / `sessions` / `recent` / `doctor` 同口径）；权限 / I/O 失败不出现该字段。只有解析确实为 0 轮时，警告才会说它不能当作空会话；已有轮次时只说明内容可能不完整。

`search` 同理：某条会话的文件里有无法解析的行时，这些行的内容不会进索引，搜索会在 `warnings` 里说明（文件没变、复用索引时也照样说），而不是只回一句「无结果」；坏行扫描未完成时说明「是否缺内容无法确认」，本轮不写索引缓存，下次搜索会重试。Pi 的会话是分支树，`search` 只索引当前分支：文件里当前分支之外的记录（`/tree` 切走后留下来的旧分支）不进索引，搜索会在 `warnings` 里说明条数、其中消息数与下一步（`/tree` 切回）；文件没变、复用索引时也照样说，零命中时不会下「本目录没有匹配」的结论。`/tree` 下一步只在会话结构完整、能确认存在旁支时给出；父链断裂、成环或父指向后面的记录时，视图之外的记录里既有真正的旧分支、也有无法确认归属的记录，搜索改用「无法确认是否属于当前分支」的保留语，不承诺 `/tree` 一定能走到——这里的「当前分支」指 Pi 重新打开时从文件最后一条非 session 记录回溯得到的路径，不等于 Pi 运行中的内存叶。`--json` 另有 `coverage`：`sessions` 是本次枚举到的会话总数（0 表示这个目录下没有会话），`capped` 与 `incomplete` 列出撞上列表上限、未完整进入索引的 provider，`outsideView` 列出存在视图外记录的 provider，只在非空时出现——脚本据此区分「没有匹配」与「没搜全」。视图外记录的规模另在顶层 `outsideView` 给出：每个 provider 的 `sessions` / `records` / `messages` 与给用户的 `hint`；存在回溯中断会话的 provider 条目另带 `truncatedSessions` / `truncatedNote`，全部会话都中断时省略 `hint`。

`status` / `sessions` / `recent` / `usage` / `search` / `doctor` / `chain list` 的 `--json` 在 `--cwd` 不可用时还带 `cwdState: { state }`（`missing` / `not-directory` / `denied` / `unknown`，最后一种附 `reason`），健康目录不输出该字段。`new --json` 写入成功时也带该字段：会话与链记录**已经写入**，但 `resume` 会在进入该目录时失败——它表示「目录不可用」，不是「操作被阻止」；`chain new` 同理（链记录已写入），`chain rename` / `chain archive` / `chain use` 成功时也带同一字段：链按 `--cwd` 原字符串分组，目录没了照样改得动，但这条链绑在一个不可用的路径上。`switch` / `adopt` 成功时同样带：会话内容已经写进目标 provider 的原生文件、链记录也按该字符串写入，但 `resume` 会在进入目录时失败。`open` / `open --to` / `open --check` 成功时也带：返回的 `cd` 与 `resume` 都已给出，但 `cd` 会在会话记录的工作目录上失败。文本模式的写入口径警告不变。字段与文本模式那条「--cwd 目录不存在…」的警告来自同一次探测：空列表、零命中或 `total: 0` 加 `ok: true` 都不能读成「这个目录没有会话或匹配」，先看 `cwdState` 再下结论。

`sessions` / `recent` / `status` / `search` 的 `--json` 对「归属那一行读不出来、任何目录列表都不会出现」的会话带 `unattributable: [{ provider, count, kinds?, locations? }]`；`doctor --json` 在 `storage[].unattributable` 给条数，并用 `unattributableKinds` 给同一份分类。`kinds` 为 `damaged`（首行坏掉、可能只是被截断）、`compressed`（非空压缩副本；默认列表与搜索不扫描，Node ≥ 22.15 时可用 `watch sessions --include-compressed` 或 `watch recent --include-compressed` 按首行归因列出，能用 `watch open <id>` 只读解析，或用 `watch search --include-compressed` 一并建进搜索索引；列出时条目的 `updatedAt` 是 `.zst` 副本时间而非最后一次对话时间）、`compressed-empty`（0 字节压缩副本）或 `empty`（0 字节未压缩文件）；后两档与 `empty` 都表示内容已丢，下一步是备份恢复或重开会话。脚本按 `kinds` 选下一步，不必解析中文警告。

`sessions --json` 与 `usage --json` 在本地库打不开时另带 `storeAvailable: false`：前者此时只列出原生扫描结果（`--chain` 过滤不生效），后者的 `chain: null` / `byProvider: []` 只表示读不出来。`sessions --json` 在给了 `--chain` 却没用上时（本目录没有这条链、链查询失败或库没打开）另带 `chainFilterApplied: false`——此时 `providers` 是全部会话，不是过滤结果；不带 `--chain` 或过滤已生效时该字段不出现。`status --json` 同样带 `storeAvailable: false`，用来把 `historyAvailable: false` 分成「库没打开」与「库打开但切换历史读失败」两档。`recent --json` 同样带 `storeAvailable: false`，并继续在 `unavailable` 里列出「本地库」；库正常打开时这些命令都不出现 `storeAvailable`。写操作 `new` / `switch` / `adopt` 在库打不开时仍会完成原生会话的写入并返回 `ok: true`，此时同样带 `storeAvailable: false`，表示这次绑定没有写进链记录（后续 `status` / `switch` 不认它）；库打开了但链记录写入抛错时带 `chainRecordFailed: true`。两个字段都只在异常时出现，原因仍在 `warnings` 里。`open`、`open --to` 与 `open --check` 在本地库打不开时照常成功，`--json` 同样带 `storeAvailable: false`：这次反查是全盘扫描，命中也没有写回会话位置映射。`status` / `usage` / `recent` 的 `--json` 始终回显本次使用的 `cwd`（`--cwd` 省略时即进程工作目录），与 sessions / search / doctor 一致。

**交接结果**

- `sourceDrift: { from, to, growth }` 记录交接期间来源文件有变化时的改前、改后字节数与变化方向。写入交接中来源被追加时，再执行同一条命令可补齐增量。来源被改写或截短时，先确认文件完整性。`sourceDriftUnknown` 给出无法确认的原因。要核对当前内容，以原生会话里的最新记录为准。`switch`、`open --from`、`open --to` 和 `prompt` 共用这些字段。
- `targetRecreated: { previousSessionId }` 表示写入前原目标被移走或删除，结果中的会话 ID 指向只包含本次写入内容的新会话。`switch`、`open --from` 和 `open --to` 共用该字段。
- `crossDirectory: { sourceCwd, targetCwd }` 表示 `open --from` 从记录目录不同的来源实际并入了内容，路径保留原值。用这两个路径核对目录改名或会话 ID 选错的情况。
- `lookupMisses: [{ provider, kind, reason, emptyFile? }]` 出现在 `open <id>`、`open --from`、`open --to`、`--check`，以及 `prompt <id>`、`inspect <id>` 的反查失败结果里：`kind` 为 `found-unreadable`（按 id 命中文件却读不出来）或 `incomplete`（该家存储没查全）。`emptyFile: true` 仅用于 0 字节的 `found-unreadable`，表示内容已丢失、下一步是从备份恢复；权限 / I/O 失败不出现该字段。文本第一句与这些条目同源；各家都干净地没有这个 id 时不输出。
- `unparsableLines: { source?, target? }` 用于 `switch`、`open --from` 和 `open --to`（含 `--check`），每侧为 `{ count, error? }`。来源坏行可能造成交接内容缺失，目标坏行可能让已有内容被重复追加。有 `error` 时，`count` 是已确认的下界。只报告有坏行或扫描失败的一侧。`open --to` 因来源为空而拒绝时，已发现的坏行或扫描错误也会出现在失败结果中；`switch` 因来源为空而拒绝时同样如此。直接 `open <id>` 或用 `--to` 恢复同家会话，在解析出 0 轮时也会通过 `target` 报告这次扫描发现的坏行或错误；扫描未完成时保留失败原因，不再断言 resume 打开的是空会话。`adopt` 接入 0 轮会话与 `switch` 同家恢复解析出 0 轮时同样给出该字段。`switch` 的文本结论会报告已确认的坏行数或扫描未完成的状态，并提示先核对会话文件；来源解析出 0 轮的零增量结论同样按这个分档，只有扫描干净时才说「来源会话没有可交接的内容」。`open --from` 的来源解析出 0 轮而零并入时，警告同样先看坏行：有坏行说明更可能是文件被截断，扫描未完成保留失败原因，只有干净扫描才说来源可能是刚建出来的空会话或已被清空。`new`、`adopt`、`open`、`status`、`chain list` 与 `doctor` 的 0 轮说明同样只在扫描干净时才说「打开的是空会话」；发现坏行或扫描失败时只保留文件事实与恢复建议。这些入口与 `new` 撞上同家 0 轮链尾时，坏行扫描未完成都会保留已确认行数与失败原因，不再把 0 轮说成「刚建出来的空会话」，也不断言 resume 打开的就是空会话。`status --json` 在链尾解析出 0 轮且发现坏行或扫描失败时另给出 `chainTipBadLines: { count, error? }`（与同一条警告同源；干净空会话不出现，有 `error` 时 `count` 仍是下界）。`chain list --json` 在同样的 0 轮链尾给出 `chains[].tip.badLines: { count, error? }`，干净链尾不出现；文本模式的链尾行在扫描完成且确认有坏行时标注「文件有坏行」，扫不完时标注「坏行扫描未完成」。`doctor --json` 在 `store.emptyTips[]` 里同样给出 `badLines`（0 轮链尾），干净链尾不出现；有坏行时它的文本行写实际行数与「更可能是文件被截断或损坏」，扫描失败时写「坏行扫描未完成」，两种情况都不说「没聊过属正常」。
- `contentLoss` 统计目标格式无法保留的内容。`attachments: { images, files }` 对应只保留占位文本的附件，`textEvents` 对应独立过程文本，`toolFailures` 对应工具结果的原生失败标记，`bashControls: { workdirs, timeouts, backgrounds }` 对应 Bash 调用的执行条件。计数与 `warnings` 同源。`--check` 给出预计结果，只列出非零的类别。
- `sourceUnfinished` 记录来源未完成的部分。`danglingToolCalls` 是没有结果的工具调用数。`unansweredTail` 表示最后一条用户消息还没有回复，取值为来源日志标记的 `cancelled` 或 `error`，无法确认时为 `unknown`。
- `targetUnfinished` 使用同样的键，描述恢复命令指向的既有会话，适用于单独 `open <id>`、`open --from`、`open --to` 的同家恢复、链上配对和复用，以及 `switch`。没有结果的调用始终计入，悬空用户消息只在本次没有并入内容时计入。
- `contextDisclosures: { source?, target? }` 分别统计来源与目标去重后的上下文声明，比如压缩记录、转入后台、未识别的记录类型或失败请求。Codex 旧版回退标记（`thread_rolled_back`）也在其中：交接正文可能包含已被 Codex 回退的轮次，不等同于它当前的有效上下文。Codex 顶层 `inter_agent_communication` 与 `realtime_item` 会按明文、密文、实时子类型和空正文计数；这些顶层记录本身仍未并入交接，同内容若另有 `response_item` 副本则按既有逻辑处理。`warnings` 包含对应的文字说明。只列出有声明的一侧。
- `emptySessions: { source?, target? }` 表示 `open` 读取时的空会话。`zero-byte` 表示会话文件 0 字节，`zero-turns` 表示解析出 0 轮。即使 `mergedTurns` 同为 0，也可通过该字段识别空来源。`open --to` 因来源为空而拒绝时，失败结果也包含该字段。`adopt` 接入空会话时以 `target` 给出同一组值。`switch` 零增量且来源解析出 0 轮时以 `source` 给出同一组值；其中 0 字节来源的文本结论会说明文件是空的、内容已丢失并给出备份恢复指引，「可读 0 轮」仍说没有可交接的内容。若链上既有目标本身为空，同一结果也以 `target` 标出 0 字节或解析出 0 轮的目标；目标健康时不报这一侧。扫描到坏行或扫描未完成时，文本只报告解析出 0 轮，不会断言该文件是空会话。`switch` 因来源为空而拒绝时，失败结果同样带 `emptySessions` 与 `unparsableLines`；`new <另一家>` 经同一条交接路径拒绝空来源时也带这两个字段。同家 `switch` 返回恢复命令，或向既有目标写入内容时，也用 `emptySessions.target` 标出 0 字节原文件或解析出 0 轮的目标。写入时记录的是写入前的状态。
- `sourceReadFailure: { state, provider, sessionId, filePath, compressedKind? }` 用于 `switch` 或 `new <另一家>` 读取来源失败，或未扫描到会话且确认链尾原文件缺失的情形。`state` 为 `denied`（无权读取）、`missing`（文件缺失）、`compressed`（只剩同名压缩副本）或 `unreadable`（其他读取失败）。`compressedKind` 仅随 `compressed` 返回。`intact` 表示副本非零字节；Node ≥ 22.15 时 Watch 可按 id 流式解压只读解析，原生客户端能否展开仍是另一项未验证事实。`empty` 表示副本为 0 字节，需要从备份恢复历史。链记录的原文件被原生压缩、而适配器能按 id 解析同名 `intact` 副本时，`switch` 会改按解压流只读读取并在 `warnings` 披露、把链记录改指副本，不会落到 `compressed`；只有副本读不出来或运行时缺少 zstd 才报这一档。
- `resumeCompressed` 表示 `switch` 返回的同家恢复命令指向的原文件已缺失，只找到同名压缩副本。`intact` 表示副本非零字节；Node ≥ 22.15 时 Watch 可按 id 流式解压只读解析，原生客户端能否展开仍是另一项未验证事实。`empty` 表示副本为 0 字节，需要从备份恢复历史。两种情况都会同时给出 `resumeUnreadable: true`。`open <id> --json` 在 `filePath` 指向 `.jsonl.zst` 压缩副本时另带 `compressed: true`。
- `resumeUnreadable: true` 也出现在 `switch` 零增量、恢复命令指向既有目标、而目标文件缺失或读不出来时。`warnings` 会点名原因并给出换绑建议；文件为 0 字节或解析出 0 轮时仍按 `emptySessions.target` 报告，不重复算作读不出来。
- `pairedTurnsMissingEvents` 统计既有目标中已有同文本回复却缺少可保留来源过程事件的轮数。适用于 `open --from` 及 `open --to` 的链上配对和内容复用。这些轮次按已包含处理。计数为 0 或使用新建目标时省略。

来源逐轮时间是推定值时（当前仅 Grok），`switch`、`open --from` 与 `open --to` 真的写入内容后会在结果说明里写明这一点、来源如何推定以及按原值写入了几轮；零增量但为修复格式整份重写目标时，也按来源轮数披露。`--check` 与同家 resume 没有写入，不带这条说明。

</details>

<details>
<summary><code>prompt</code> 摘要交接参考</summary>
<br>

目标工具还没有适配器（或那家的格式刚漂移、写回有风险）时用 `prompt`：它只读，把会话渲染成一份 Markdown，正文开头就写明「这是摘要交接、不是目标助手的原生会话」。

**选择来源会话**

省略会话 id 时，它在 `--cwd`（默认当前目录）里按修改时间挑最新的一条可读会话，`--provider` 可把范围收窄到一家；文档头部会标明「自动挑选」，`--json` 也会带 `autoPicked: true`——挑不到时不会输出半份文档，读不出来与确实没有会话分开说明。显式给出会话 id 时 `--cwd` 不参与（会话按 id 全局反查，正文来自会话自身记录），给了也会在 `warnings` 里说明这一点。

**裁剪范围**

- `--profile` 控制保留多少内容。
- `--last <n>` 则只保留最近 n 个用户轮（显式窗口，此时不再强制保留首轮，文档里会写明；`--json` 的 `stats.includedUserTurns` 给出实际保留的真实用户轮数，不含压缩摘要锚点，`stats.taskDescription` 取 `kept` / `omitted` / `summarized` / `absent`，与正文「首条任务描述…」同源；`absent` 表示来源本来没有用户轮，不是被裁掉）。
- `--since-compact` 从最近一次可识别的压缩摘要开始渲染（Claude Code、Pi、Kimi、OpenCode 的记录格式都认；Codex 的 compacted 记录与 OpenCode 2.x 的 provider 原生压缩只披露、不并入摘要）——摘要已概括更早的内容，不再重复带上摘要之前的原文（摘要本身标明由哪家生成、不是用户原话；来源没有可用摘要时不按它裁剪，并在正文写明未生效——另有 `--last` / 档位裁剪时也会如实说明还省略了多少轮；`--json` 的 `stats.sinceCompactResult` 取 `off` / `applied` / `unavailable` 区分「没请求 / 找到 / 没找到」，`stats.compactSource` 取 `claude-code` / `opencode` / `pi` / `kimi`，只在 applied 时出现）。

任何被裁剪的部分都会进 `--json` 的 `findings` 并在 stderr 说明。

**时间、用量和读取状态**

头部的时间范围会注明两端各取什么（起点是首条记录，终点可能是文件修改时间；grok 的记录行内没有逐轮时间戳，逐轮时间由 `summary.json` 的创建时间按顺序推定，缺这份摘要时以会话文件的修改时间为锚点，头部括注会写明这一点——那个时间不是逐轮的真实时间；首条记录没有时间戳时，起点取后面第一条有时间戳的记录并照实写出，部分轮次缺时间戳时括注覆盖比例，如「2/3 轮有时间戳」）。`--json` 的 `timeRangeNote`（推定时间的来源）与 `timestampNote`（覆盖比例）和头部括注同源，缺时间戳的轮数另记 `findings` 的 `prompt_turns_without_timestamp`；用量读不出来或用量数据源已被清空时，那一行写的是原因并说明「这不代表来源会话没有用量」，不会一律落回「没有用量记录」；数据源里有无法解析的行时，数字照印但会括注它只是下界；源文件本身有坏行时，正文会另起一行说明「可能缺少这些记录」，坏行扫描未完成时写明行数无法确认与失败原因；来源解析出 0 轮时，正文会说清是 0 字节（需要从备份恢复）、文件里有坏行（更可能是截断），还是文件可读但没有可交接的记录；其中 0 字节这一档在 `--json` 里另给 `sourceEmptyFile: true`，其余两种原因不出现该字段，脚本不必解析正文中文来分档。来源是 Codex 的 `.jsonl.zst` 压缩副本时，正文另起一行「存储形态：压缩副本」，说明正文按解压流只读生成、文件大小与修改时间是副本本身，`--json` 另给 `sourceCompressed: true`。

**工作目录与分支**

文档头还会给出工作目录当前状态、工作树类型与当前分支；仓库子目录会向上找到最近的仓库根并把位置写出。工作目录不可用时，`--json` 另有 `sourceCwd: { state }`（`missing` / `not-directory` / `denied` / `unknown`，后者附 `reason`），健康目录不输出该字段。`--json` 另有结构化 `sourceBranch`（普通仓库根为 `{ branch, repoRoot }`，detached 为 `{ detached: true, repoRoot }`），链接工作树为 `sourceWorktree: { mainWorktree, branch }`（会话目录在工作树子目录时也向上认出工作树，另带 `worktreeRoot: <工作树根>`，正文同样写明；detached 时带 `detached: true`，`HEAD` 读不出或损坏时带 `branchUnknown: <原因>` 并记入 `prompt_source_branch_unreadable` finding）；工作树探测失败时给 `sourceWorktreeUnknown: <原因>` 与 `prompt_source_worktree_unreadable` finding，缺省的 `sourceWorktree` 不能读成「不是链接工作树」。普通仓库与链接工作树的 `HEAD` 不是分支引用或提交号时都只说无法确认当前分支，不标成 detached。

**生成期间的来源变化**

读取前后来源文件的大小或修改时间有变化时，`--json` 返回 `sourceDrift: { from, to, growth }`；量不出来（stat 失败）时另给 `sourceDriftUnknown: <原因>`——没有 `sourceDrift` 可能是没变化，也可能是没能确认，脚本不能把它当成「没变化」。它描述字节数和增长方向，仅凭这个字段无法确认正文包含了哪些记录。

`prompt` 生成期间检测到来源变化时，会在文档正文中写明内容以开始读取时的记录为准。重新运行会生成一份新文档。

**未完成的操作**

`prompt` 交接文档还会在元信息与「继续工作」里披露未闭合的工具调用（整条会话计数，不受档位 / `--last` 裁剪）：可能在等待用户审批、仍在运行或已中断，不是明确失败，不能当成已完成，也不应不核对就重做；`--json` 的 `stats.danglingToolCalls` 与 `findings` 里 `prompt_dangling_tool_calls` 同源。只给计数，不带 callId、入参或结果正文。反方向的缺口同样按整条会话披露：有结果、找不到调用的工具结果可能来自上下文压缩或记录截断，不代表失败，但不能据此重建原有操作顺序；`--json` 对应 `stats.orphanToolResults` 与 `prompt_orphan_tool_results`，也只给计数。

`prompt` 还会披露「最后一条用户消息没有助手回复」的半轮（Ctrl-C、用量耗尽、进程中断或文件截断都可能）；明确标成失败 / 中止的来源会照实写，`--json` 同步给出 `stats.unansweredTail` 与 `prompt_unanswered_tail` finding；原因另见 `stats.unansweredTailReason`（`cancelled` / `error` 为来源明确标记，`unknown` 为无法确认，只在半轮时出现）。判据只在尾部用户轮有实际正文时生效，占位空轮不算。这条消息通常正是要在目标侧继续的任务，不应要求用户重复确认是否接手；只有来源可能已开始执行时才先核对再动手。

明确标记失败的工具调用另有 `failedAttempts`（工具、路径或命令、次数；不复制工具输出），正文也保留「失败与中断」一节；没有失败标记时不输出。

**改动清单与磁盘核对**

正文还会列出会话里写过 / 编辑过的文件与运行过的命令（「改动概览」，不受档位裁剪影响），并对照生成那一刻的磁盘：确定已不在的标注「本次生成时磁盘上已不在」，相对路径没找到或读不出来标注「无法确认」，被补丁删除 / 移走的标注「本次会话里被补丁删除或移走」，会话目录之外的路径只计数、不核对；会话目录不可用或没有记录时，正文直接写明「本次没有核对」，不与「都还在」长得一样。`--json` 的 `manifest.files[].disk` 取值为 `missing` / `unverified` / `removed`（缺省既可能是「都还在」也可能是「没核对」），`manifestDisk: { checked, missing, unverified, outside, removed }` 给出计数，只有会话目录可用、且清单里有文件时才出现。正文还提醒：工作树里已有的未提交改动不一定来自这条会话，接手者不要替用户提交、回退或覆盖它们；只记录到命令、失败调用或读不出路径的写入时也给出同一条归属提醒，并建议先看 `git status` 与 `git diff`。只有失败调用、没有成功文件 / 命令时，概览不再说「没有记录到文件改动或命令」，失败仍列在「失败与中断」。

清单把 cwd 内的绝对路径写成相对路径，但工具参数里的首尾空格按原样保留——它们可能是真实的文件名或目录名，不能把 `notes.txt ` 与 `notes.txt` 当成同一个文件。

**凭据遮盖**

这份文档是要复制给另一个助手的，所以会话里**格式固定**的密钥 / 令牌（常见厂商的 API 密钥，GitHub / GitLab / Slack / npm / Hugging Face 令牌，AWS 访问密钥 ID，JWT，PEM / PGP 私钥块），以及四种位置固定的值（`postgres://user:口令@host` 这类连接串里的口令、`X-Api-Key` / `X-Auth-Token` 这类密钥头的值、`Cookie` / `Set-Cookie` 头与 `curl --cookie` 里的 `name=value` 值（保留后续命令参数；请求头或带引号的参数里前一项是变量引用时，也会继续检查后面的 Cookie）、`Authorization` 头的 Bearer / Token / Basic 值）在进入文档前会换成 `[已隐去：种类]`，头部写明种类与个数，`--json` 另给 `credentialsMasked: { total, kinds }`（只有种类与个数）；来源文件不改，原文仍在那里。只认固定格式与固定位置：单独出现的口令、内部地址与没有固定前缀的密钥不会被识别，没有这一行不代表文档里没有敏感内容，转交前仍需自行检查。这一处理只在 `prompt` 生效，`open --to` 等写入原生会话的路径按原记录转入。

遮蔽覆盖 Markdown 中实际展示的正文、过程记录、改动清单和元信息（包括路径、分支、诊断与空来源说明），计数按整份文档汇总。`--json` 的 `markdown` 使用同一份文档；用于本机定位的 `cwd`、`sourceBranch` 等结构化字段仍保留原值，完整 JSON（包括诊断字段）不属于上述遮蔽范围，转交时请取 `markdown`。

</details>

桌面端提供**会话接力 / 接力记录 / 支持路径 / 设置**四个视图，支持亮色、暗色与跟随系统三种外观。浏览器预览不读取本地 Agent 记录；「载入演示」使用合成样本，不写入会话、不启动客户端、不调用模型。

YOLO 默认关闭。开启会在支持的 CLI 命令中加入免确认参数，从而放宽目标 Agent 的权限或沙箱；不应把它当成桌面端的权限设置。

**Claude Code → Codex Desktop（官方单会话导入）**

只有明确确认后才提交，导入成功后再单独打开目标线程。要进入桌面项目，必须先在 Codex Desktop 添加并保留该目录，再在准备阶段使用 `--desktop-project`。

```bash
npm run watch -- import-codex list --json
npm run watch -- import-codex prepare <claude-id> --cwd /absolute/project --desktop-project --experimental --json
npm run watch -- import-codex confirm <plan-id> --experimental --json
npm run watch -- import-codex status <plan-id> --json
```

`list` 只读列出执行日志里的计划与状态（不连 Codex、不写文件）；忘了计划 id 时先用它。

旧 `project-prepare` / `project-confirm` / `project-status` 仍可查看或更新 app-server 的后端 `projectId`，但不能解除 Desktop 已持久化的 `projectless` 排除，因此不是项目列表修复方案。不要通过反复移除项目或重复导入来刷新——这会改变项目 ID，并可能让对象继续处于排除状态。

## 能力与限制

| 入口 | 当前状态 |
|---|---|
| Claude Code、Codex、Kimi、OpenCode、Pi、Grok CLI | 有查找、转换和恢复实现，桌面六张目标卡与适配器恢复命令逐字一致；OpenCode 支持 SQLite 存储会话恢复与路径隔离、原生 ID 修复，具体版本与方向仍需验收 |
| Grok CLI 桌面入口 | 已接入第六张目标卡（`grok -r <id>`，YOLO `--always-approve`）；写入原生 ACP `updates.jsonl` 后，隔离验收通过 `sessions list` / `export` / ACP `session/load`；限定 PTY 样本确认 TUI 画面与单轮模型继续，不推广到其它版本、平台或远程会话 |
| Codex 桌面端 | Claude Code 来源已接入项目先建的预览、确认、状态和独立打开流程；合成样本已通过真实 Watch Tauri 点击与两次同目标打开验收。当前本机 CodexPilot 的既有续写尝试仍记录为 503 |
| Claude Desktop Code | 官方 `/desktop` 流程已完成实现调查；它依赖当前 CLI 会话保存与 flush，尚未由 Watch 接入或原生验收 |
| OpenCode Web、TUI、IDE | Darwin arm64 / 1.18.29 的官方 JSON import/export、只读 server API、Web、独立 local TUI 与 attached TUI 历史可见已通过隔离原生验收；单次无工具继续请求因 provider 429 未生成回复，因此官方多客户端增强仍未接入。该结果不阻塞现有 OpenCode CLI 卡片；IDE 扩展复用集成终端 |
| Antigravity | 2.0 → CLI 的官方交互式 picker 已调研但未原生验收；没有跨 Agent 导入协议或 Watch 适配器 |

**历史格式、附件和工具事件可能降级**，结果提示仍需完善。新建文件、整文件替换与 Claude / Codex 的增量追加都走同目录原子写和 rename 前反解校验，写入前还比对目标指纹；Codex 目标另有写入预检：所有平台都会先确认 Codex 数据目录与配置可读，macOS 上还会检查原生 per-thread writer 锁并在写入期间协作持有同一把锁（这两层锁只在 macOS 生效，Windows / Linux 只剩指纹比对、原子写与写后反解校验）。OpenCode 以 SQLite 事务对账，其它 provider 按各自存储形态防护，覆盖面并不完全等价；**不承诺零损坏**。Watch 不自动创建 Worktree，不迁移代码，也不保证不同模型行为一致。

官方路径使用目标目录 / 配置绑定和 Watch 导入锁，**不因无关桌面应用运行而要求退出**；直接写文件路径使用目标指纹、原子写与（Codex，仅 macOS）协作写锁，两者的防护面不同。原生证据只覆盖 macOS arm64 / Codex CLI 0.153.4 的合成样本及空闲服务并存，P2 真实 Tauri 点击另绑定 ChatGPT Desktop 26.903.61454 —— 两者都不保证所有并发场景、其他版本或模型继续。

打开成功与会话可继续是两个状态：转入成功但客户端打开失败时，只重试打开，不重复转换。

## 设计

- **TypeScript 承载业务逻辑**，Rust 只做 CLI 桥接与必须由 GUI 进程完成的系统操作。
- **每家 Agent 一个适配器**（`src/providers/<id>/`），统一时间线在适配器边界完成解析与写回。
- **写回安全三道防线**：写前比对目标指纹（TOCTOU）、同目录原子写、rename 前用自家 `parse` 反解对账。
- **两条官方路径各自隔离**：Codex 官方导入与 OpenCode 官方增强使用执行日志与目标锁，不经上述转换器。
- **降级必须披露**：任何「失败但继续」的分支都要记录在 warnings 或 findings 中，不静默丢弃内容。

细节与防护缺口见 [架构与安全边界](docs/ARCHITECTURE.md)。

## 缘起

编程 Agent 各自维护自己的会话记录。换工具本该是常态，但每换一次都要重新交代背景，前面的结论、失败的尝试和已确认的约束都留在旧工具里——而这些恰恰是最难重述的部分。

所以 Watch 不做聚合、不做代理、也不做另一层聊天界面，只把「已有记录 + 工作目录」这一段交接做扎实：先查得到，再核对得清，写回时守得住，交付后能继续。

## 环境与隐私

会话转译主要处理本地记录，但**不等于全过程离线**：Kimi 新建会话会调用其 CLI，部分 Codex 执行路径可能读取认证配置并调用模型，目标 Agent 继续时按其自身服务规则通信。

调用原生 Agent 的路径需要其正常认证。请先用专用测试会话验证，不要把真实凭据、聊天记录或 Agent 数据库提交到仓库。

**搜索会在本机建索引**：`watch search` 把当前目录下各 Agent 会话的轮次正文与工具调用 / 返回记录写进 `~/.watch/watch.db` 的全文索引（`messages_fts`），下次搜索不必重新解析文件。索引只留在本机：Unix 上库目录为 0700、库文件为 0600，Watch 不会上传；`WATCH_DB` 可以换位置，删掉库文件（连同 `-wal` / `-shm`）就清除了这些正文，代价是链与切换记录一并丢失。没跑过 `search` 的会话不会进库。

## 会话文件在哪

| Agent | 本机位置 | 恢复 |
|---|---|---|
| Claude Code | `~/.claude/projects/<编码目录>/<会话 id>.jsonl` | `claude --resume <id>` |
| Codex | `~/.codex/sessions/年/月/日/rollout-*.jsonl` | `codex resume <id>` |
| OpenCode | `~/.local/share/opencode/opencode.db` | `opencode -s <id>` |
| Kimi CLI | `~/.kimi-code/sessions/` 与 `session_index.jsonl` | `kimi -r <id>` |
| Pi | `~/.pi/agent/sessions/` | `pi --session <id>` |
| Grok CLI | `~/.grok/sessions/` | `grok -r <id>` |

路径以各 CLI 当前版本为准。Watch 按会话 ID 反查这些位置，并核对工作目录。限额和上下文的区别见 [上下文满与账户限额](https://relay.bobochang.cn/guides/context-limit-vs-usage-limit-handoff/)；OpenCode 的库路径与事务见 [OpenCode 与 SQLite 隔离](https://relay.bobochang.cn/guides/opencode-handover-sqlite-isolation/)。

## 文档

- **版本变更与历史记录**：见 [Releases](https://github.com/can4hou6joeng4/Watch/releases)。

- [产品需求与实施计划](docs/PLAN.md)：当前范围与分阶段完成条件。
- [客户端兼容性证据](docs/COMPATIBILITY.md)：官方依据、实现状态和本机预检。
- [架构与安全边界](docs/ARCHITECTURE.md)：当前实现及缺口。
- [同类工具对照](docs/alternatives.md)：按交接产物与使用场景比较。
- [Codex 官方导入说明](docs/import-codex.md)：实验入口的完整流程与限制。
- [贡献指南](CONTRIBUTING.md)：环境要求、代码风格、测试隔离与提交规范。

## 支持

- 如果 Watch 对你有用，欢迎点一个 Star，或[分享给同样在多个 Agent 之间来回切换的人](https://twitter.com/intent/tweet?url=https://github.com/can4hou6joeng4/Watch&text=Watch%20-%20%E8%B7%A8%20CLI%20%E7%BC%96%E7%A8%8B%20Agent%20%E4%BC%9A%E8%AF%9D%E6%8E%A5%E5%8A%9B%E5%B7%A5%E5%85%B7)。
- 遇到问题或想扩展某条路径，欢迎开 issue 或 PR；提出前请先读 [贡献指南](CONTRIBUTING.md)。

## 许可

本仓库的代码与文档以 [MIT](LICENSE) 发布。

- 站点图标取自 [Lucide](https://lucide.dev)（ISC）。`site/agents/` 与 `desktop/public/` 下的 Agent 图标为各品牌自有资产，仅用于识别。
- 桌面安装包会把 `tsx` 与 `esbuild`（均为 MIT）一并带入 `watch-core`，运行时仍需用户自备 Node ≥ 22.13。
- 各 Agent CLI 受其自身许可与服务条款约束；Watch 不重新分发它们的模型或凭据。

---

## 相关项目

- 🧭 [Homeport](https://github.com/can4hou6joeng4/Homeport) —— 个人主页
- 🐋 [Sonar](https://github.com/can4hou6joeng4/Sonar) —— 封面取色驱动的 iOS 音乐播放器
- 🚩 [Semaphore](https://github.com/can4hou6joeng4/Semaphore) —— 浏览器本地 ASCII 艺术转换
- 🛟 [Buoy](https://github.com/can4hou6joeng4/Buoy) —— AnyRouter 多账号签到工具
- 🗼 [Beacon](https://github.com/can4hou6joeng4/Beacon) —— PDF 证件有效期审计
