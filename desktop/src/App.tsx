import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { readText, writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ArrowDownLeft, ArrowRight, ArrowUpRight, Check, ChevronDown, ClipboardPaste, Copy, FileText, Folder, History, Info, LoaderCircle, Monitor, Moon, RefreshCw, Search, Settings2, ShieldCheck, Sun, SunMoon, Terminal, Workflow, X } from 'lucide-react';
import { assertSameCodexImportPlan, beginCodexOpen, completeCodexOpen, failCodexOpen, importedCodexThreadId, parseCodexImportResult, viewForCodexImportResult, type CodexImportResult, type CodexImportView } from './codex-import.js';
import { AGENTS, assertTerminalTextSafe, blockedHeading, buildCommandView, escapeControlChars, handoffRoute, historyCompressedNote, historyEntryCompressed, historyEntryExpanded, historyExpandedNote, historyView, lineageSummary, parsePrecheckBlocked, parseThemePreference, precheckCompressedNote, providerDetectFailures, recentItemError, recentItemTitle, recentStateFromError, recentStateFromView, recentStateLoading, recentView, resolveTheme, sourceCompressedNote, sourceWarnings, terminalTextProblem, THEME_OPTIONS, usableTerminals, type LineageSummary, type ProviderDetectFailure, type PrecheckResponse, type RecentState, type ThemePreference } from './handoff-ui.js';
import { version as appVersion } from '../package.json';
import './App.css';

type TerminalId = 'terminal' | 'kaku' | 'iterm2' | 'ghostty';
type LaunchMode = TerminalId | 'copy';
type Page = 'handoff' | 'history' | 'compatibility' | 'settings';
type Recent = { provider: string; sessionId: string; cwd: string; updatedAt: number; preview?: string; previewError?: string; compressed?: boolean; emptyFile?: boolean };
type Provider = { id: string; available: boolean; error?: string };
type Record = { id: string; fromProvider?: string; toProvider: string; toRef?: { sessionId?: string }; createdAt: number };
type Summary = { turnCount: number; userTurnCount: number; assistantTurnCount: number; lastUserPrompt?: string; lastAssistantReply?: string; hasThinking: boolean; hasTools: boolean; hasAttachments: boolean; toolNames: string[]; toolCount: number };
type Source = { cwd: string; provider: string | null; sessionId?: string; compressed?: boolean; usage?: { inputTokens: number; outputTokens: number } | null; summary?: Summary | null; warnings?: string[] };
type Detect = { status: 'idle' | 'loading' } | { status: 'ok'; source: Source } | { status: 'error'; error: string };
type Blocked = { code: string; sessionId?: string; holders?: { pid: number; command: string }[]; hint?: string };
type Precheck = { status: 'idle' | 'checking' | 'ok' | 'blocked' | 'error'; writable?: boolean; note?: string; notes?: string[]; warnings?: string[]; blocked?: Blocked; error?: string; compressedNote?: string };
type Transfer = { provider: string; sessionId: string; cwd?: string; notes: string[]; warnings?: string[]; delivery?: 'copied' | 'launched'; error?: string };
// 失败卡片：blocked 存在表示结构化写入拒绝；没有 blocked 时是转换失败，只展示 error/warnings，不承诺零写入
type TransferFailure = { provider: string; sourceId: string; error: string; warnings: string[]; blocked?: Blocked };
const native = () => '__TAURI_INTERNALS__' in window && Boolean(window.__TAURI_INTERNALS__);
const windows = /windows/i.test(navigator.userAgent);
const labels = Object.fromEntries(AGENTS.map((agent) => [agent.id, agent.label]));
const terminalLabels: { [key in LaunchMode]: string } = { terminal: '系统终端', kaku: 'Kaku', iterm2: 'iTerm2', ghostty: 'Ghostty', copy: '仅复制命令' };
const DEMO_ID = '11111111-1111-4111-8111-111111111111';
const DEMO_TARGET = '22222222-2222-4222-8222-222222222222';
const demoSource: Source = { cwd: '/Users/developer/Projects/Watch', provider: 'claude', sessionId: DEMO_ID, usage: { inputTokens: 14200, outputTokens: 3680 }, summary: { turnCount: 8, userTurnCount: 4, assistantTurnCount: 4, hasThinking: true, hasTools: true, hasAttachments: false, toolNames: ['Bash', 'FileEdit', 'Glob', 'Grep'], toolCount: 4, lastUserPrompt: '保留现有导入保护流程，整理桌面端的接力操作与会话上下文。', lastAssistantReply: '已核对来源目录与项目归属。下一步完善预览与导入结果展示。' } };
function basename(path?: string) { return path?.replace(/[/\\]+$/, '').split(/[/\\]/).at(-1) || path || '未选择项目'; }
function tokens(value?: number) { return value == null ? '—' : value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value); }
function relativeTime(value: number) { const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000)); return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : minutes < 1440 ? `${Math.floor(minutes / 60)} 小时前` : `${Math.floor(minutes / 1440)} 天前`; }
function message(error: unknown) { return error instanceof Error ? error.message : String(error); }
function initialMode(): LaunchMode { try { const value = localStorage.getItem('watch-launch-mode'); return value && Object.prototype.hasOwnProperty.call(terminalLabels, value) ? value as LaunchMode : 'terminal'; } catch { return 'terminal'; } }
function demoPlan(): CodexImportResult { return { ok: true, planId: 'a'.repeat(64), status: 'prepared', canConfirm: true, desktop: 'demo-only', warnings: ['工具调用与结果在目标侧可能降级为文本；不代表结构化工具历史完整保留。'], plan: { source: { provider: 'claude', sessionId: DEMO_ID, cwd: demoSource.cwd, filePath: '/demo/source.jsonl' }, cliVersion: 'codex-cli 0.153.4', codexHome: '/demo/codex', desktopProject: { name: 'Watch', legacyProjectId: 'demo', nativeProjectId: 'demo', rootPaths: [demoSource.cwd] } }, outcome: null }; }

export default function App() {
  const [sessionId, setSessionId] = useState(() => new URLSearchParams(location.search).get('session') ?? '');
  const [demo, setDemo] = useState(() => !native() && new URLSearchParams(location.search).get('demo') === '1');
  const [page, setPage] = useState<Page>('handoff');
  const [detect, setDetect] = useState<Detect>({ status: 'idle' });
  // 「近期会话」一份状态一起更新：失败时 items/omitted 必须同步清空，不能只改 error 留下上一轮列表
  const [recent, setRecent] = useState<RecentState<Recent>>({ items: [], omitted: 0, warnings: [], error: '', loading: false });
  const [providers, setProviders] = useState<Provider[]>([]);
  const [history, setHistory] = useState<Record[]>([]);
  const [historyLineage, setHistoryLineage] = useState<LineageSummary | null>(null);
  const [historyError, setHistoryError] = useState('');
  // status 查询在飞时 history 与 historyError 都是空的：没有这个标志，页面会在结果返回前
  // 显示「暂无接力记录」，与「确实没有记录」不可区分（近期会话已有同类 loading 态）。
  const [historyLoading, setHistoryLoading] = useState(false);
  // 链尾文件不存在 / 读不出来时 status 会带 warnings：以前只取 history，「暂无接力记录」照样显示
  const [historyWarnings, setHistoryWarnings] = useState<string[]>([]);
  // 链尾是 .jsonl.zst 压缩副本：status 的 chainTip.compressed，只读边界不能只在 CLI 文本里说
  const [historyTip, setHistoryTip] = useState('');
  // CLI 桥拉不起来（Node 版本不够 / 核心缺失）时 providers 会是空的：不能让它悄悄显示成「环境未检测」
  const [providersError, setProvidersError] = useState('');
  // 单家 detect() 抛错时 CLI 会给 available:false + error：混进「CLI 未检测到」会被当成没装
  const [providerFailures, setProviderFailures] = useState<ProviderDetectFailure[]>([]);
  const [available, setAvailable] = useState<TerminalId[]>(['terminal']);
  // 列不出本机终端时（桥报错 / 返回不合契约）以前 catch 成空函数：下拉框悄悄只剩系统终端，保存过的 kaku/iterm2 也不恢复
  const [terminalsError, setTerminalsError] = useState('');
  const [mode, setMode] = useState<LaunchMode>(initialMode);
  const [target, setTarget] = useState('codex');
  const [yolo, setYolo] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(() => { try { return parseThemePreference(localStorage.getItem('watch-theme')); } catch { return 'system'; } });
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => { document.documentElement.dataset.theme = resolveTheme(theme, media.matches); };
    apply(); media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
  function chooseTheme(value: ThemePreference) { setTheme(value); try { localStorage.setItem('watch-theme', value); } catch { /* 无持久化时仅本次生效 */ } }
  const [expanded, setExpanded] = useState(false);
  // 点击前预检：目标卡片上提前显示「会落到哪个会话 / 是否可写」，避免点下去才被拒
  const [precheck, setPrecheck] = useState<Precheck>({ status: 'idle' });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'ok' | 'error'; text: string } | null>(null);
  const [codexImport, setCodexImport] = useState<CodexImportView>({ status: 'idle' });
  const [transfers, setTransfers] = useState<{ [provider: string]: Transfer }>({});
  // 转换 / 写入失败：只对「同一来源 + 同一目标」展示，来源/目标一变自然失效。
  // 卡片保留 CLI 带回的 warnings（降级原因、未写入声明），不随 toast 消失。
  const [failureNotice, setFailureNotice] = useState<TransferFailure | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const precheckRequest = useRef(0);
  const historyRequest = useRef(0);
  const recentRequest = useRef(0);
  const toastTimer = useRef<number | undefined>(undefined);
  const id = sessionId.trim();
  const source = detect.status === 'ok' ? detect.source : null;
  const owner = source?.provider ?? null;
  const agent = AGENTS.find((entry) => entry.id === target)!;
  const route = handoffRoute(owner, target);
  const ready = source !== null && route !== 'unresolved';
  const result = 'result' in codexImport ? codexImport.result : undefined;
  const activeTransfer = transfers[target] ?? null;
  const failureHere = failureNotice && failureNotice.provider === target && failureNotice.sourceId === id ? failureNotice : null;
  function setTransfer(value: Transfer) { setTransfers((saved) => ({ ...saved, [value.provider]: value })); }
  const commandView = activeTransfer ? buildCommandView(agent, activeTransfer.sessionId, activeTransfer.cwd, yolo, windows) : route === 'resume' ? buildCommandView(agent, id, source?.cwd, yolo, windows) : { command: '', problem: null };
  const command = commandView.command;
  const commandProblem = commandView.problem ?? terminalTextProblem(command);
  const sourceTextProblem = source ? terminalTextProblem(source.sessionId ?? id, source.cwd) : null;
  const sourceCompressed = source ? sourceCompressedNote(source) : null;
  const importedView = result && importedCodexThreadId(result) ? buildCommandView(agent, importedCodexThreadId(result)!, result.plan.source.cwd, false, windows) : { command: '', problem: null };
  const importedCommand = importedView.command;
  const importedCommandProblem = importedView.problem ?? terminalTextProblem(importedCommand);
  function toast(text: string, type: 'ok' | 'error' = 'ok') { window.clearTimeout(toastTimer.current); setNotice({ type, text }); toastTimer.current = window.setTimeout(() => setNotice(null), 6000); }
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  async function loadRecents() {
    if (!native()) return;
    // 刷新按钮、导入成功后刷新与首次加载可能并发：后发出的请求才算数，过期响应不能覆盖新结果
    const version = ++recentRequest.current;
    // 扫描中先清空旧结果：刷新按钮与首次加载共用这份状态，不能再把上一轮列表显示成当前状态
    setRecent(recentStateLoading<Recent>());
    try {
      const data = await invoke<{ ok?: unknown; error?: unknown; sessions?: unknown; warnings?: unknown; unavailable?: unknown; truncated?: unknown; total?: unknown }>('list_recent_sessions', { cwd: demo ? undefined : source?.cwd });
      if (version !== recentRequest.current) return;
      // ok:false / 内容不合契约都走这里：失败时清空旧列表与截断计数，不能把上一轮结果当本次刷新
      setRecent(recentStateFromView<Recent>(recentView(data)));
    } catch (error) {
      if (version !== recentRequest.current) return;
      // 桥报错（找不到 node / 子进程崩溃）同样清空并持久显示原因，不只在 toast 里说一次
      setRecent(recentStateFromError(message(error)));
    }
  }
  // 近期会话跟随来源会话的工作目录：选中、清除或切换来源后重新加载。
  // 子进程 cwd 固定为仓库根，不传 --cwd 时列的是仓库根的会话而不是用户项目的。
  // 演示模式的示例 cwd 不传（那会让真实扫描一个不存在的目录）。
  useEffect(() => { void loadRecents(); }, [demo, source?.cwd]);
  useEffect(() => {
    if (!native()) return;
    let cancelled = false;
    // 列不出终端时下拉框只剩系统终端：mode 也必须跟着退回可用值，否则界面显示 terminal、
    // 实际仍拿保存过的 kaku/iterm2 去启动（必然失败）。copy 不受影响。
    const fallbackTerminals = () => {
      setAvailable(['terminal']);
      setMode((saved) => (saved === 'copy' ? saved : 'terminal'));
    };
    void invoke<{ providers?: Provider[] }>('list_available_providers').then((data) => { if (cancelled) return; if (Array.isArray(data.providers)) { setProviders(data.providers); setProviderFailures(providerDetectFailures(data.providers)); setProvidersError(''); } else { setProviderFailures([]); setProvidersError('providers 没有返回列表'); } }).catch((error) => { if (!cancelled) { setProviderFailures([]); setProvidersError(message(error)); } });
    void invoke<string[]>('list_terminals').then((list) => {
      if (cancelled) return;
      if (!Array.isArray(list)) {
        fallbackTerminals();
        setTerminalsError('列不出本机终端（list_terminals 没有返回列表）');
        return;
      }
      const usable = usableTerminals(list, Object.keys(terminalLabels)) as TerminalId[];
      setAvailable(usable);
      setTerminalsError('');
      setMode((saved) => {
        if (saved === 'copy') return saved;
        let persisted = false;
        try { persisted = localStorage.getItem('watch-launch-mode') !== null; } catch { /* Use discovery defaults. */ }
        return persisted && usable.includes(saved) ? saved : (['kaku', 'iterm2', 'ghostty'] as TerminalId[]).find((entry) => usable.includes(entry)) ?? 'terminal';
      });
    }).catch((error) => { if (!cancelled) { fallbackTerminals(); setTerminalsError(message(error)); } });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    const version = ++request.current;
    setCodexImport({ status: 'idle' }); setTransfers({}); setFailureNotice(null); setNotice(null); setExpanded(false);
    if (demo && id === DEMO_ID) { setDetect({ status: 'ok', source: demoSource }); return; }
    if (!id) { setDetect({ status: 'idle' }); return; }
    if (!native()) { setDetect({ status: 'error', error: '浏览器预览无法读取本地会话。演示使用合成记录，不写入 Agent 存储。' }); return; }
    setDetect({ status: 'loading' });
    const timer = window.setTimeout(async () => {
      try { const data = await invoke<Source & { ok?: boolean; error?: string }>('resolve_cwd', { sessionId: id }); if (version !== request.current) return; if (!data.ok || !data.cwd) throw new Error(data.error || '未找到该会话，请检查来源 ID'); setDetect({ status: 'ok', source: data }); }
      catch (error) { if (version === request.current) setDetect({ status: 'error', error: message(error) }); }
    }, 350);
    return () => { window.clearTimeout(timer); request.current += 1; };
  }, [id, demo]);
  useEffect(() => { if (owner === 'claude') setTarget('codex'); else if (owner === 'codex') setTarget('claude'); }, [owner]);
  useEffect(() => {
    const version = ++precheckRequest.current;
    if (!id || !source || demo || !native() || route === 'unresolved' || route === 'official-codex') {
      setPrecheck({ status: 'idle' });
      return;
    }
    // resume 也要走 check_open：来源即目标不等于一定可恢复（已归档 / 压缩副本 / 0 字节），
    // CLI 的 notes[0] 已给出「来源即目标，直接恢复原会话」或具体原因（第 691 轮审计）。
    setPrecheck({ status: 'checking' });
    const timer = window.setTimeout(() => {
      void invoke<PrecheckResponse>('check_open', { sourceId: id, providerId: target })
        .then((data) => {
          if (version !== precheckRequest.current) return;
          if (!data.ok) { setPrecheck({ status: 'error', error: data.error || '预检失败' }); return; }
          const blocked = parsePrecheckBlocked(data);
          setPrecheck({ status: data.writable === false ? 'blocked' : 'ok', writable: data.writable !== false, note: data.notes?.[0], notes: data.notes ?? [], warnings: data.warnings ?? [], blocked, error: data.error, compressedNote: precheckCompressedNote(data) ?? undefined });
        })
        .catch((error) => { if (version === precheckRequest.current) setPrecheck({ status: 'error', error: message(error) }); });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [id, target, route, demo, source]);
  useEffect(() => {
    const version = ++historyRequest.current; setHistory([]); setHistoryLineage(null); setHistoryError(''); setHistoryWarnings([]); setHistoryTip('');
    if (!source || demo || !native()) { setHistoryLoading(false); return; }
    setHistoryLoading(true);
    void invoke<{ ok?: unknown; error?: unknown; history?: unknown; warnings?: unknown; lineage?: unknown; chainTip?: unknown }>('get_handoff_history', { cwd: source.cwd })
      .then((data) => {
        if (version !== historyRequest.current) return;
        // ok:false / warnings 都要带出来：本地库打不开时以前显示成「暂无接力记录」
        const view = historyView(data);
        setHistory(view.entries as Record[]);
        setHistoryLineage(lineageSummary(data));
        setHistoryWarnings(view.warnings);
        setHistoryTip(historyExpandedNote(data) ?? historyCompressedNote(data) ?? '');
        setHistoryLoading(false);
        if (view.error) setHistoryError(view.error);
      })
      .catch((error) => { if (version === historyRequest.current) { setHistoryLoading(false); setHistoryError(message(error)); } });
  }, [source?.cwd, demo]);
  function chooseMode(value: LaunchMode) { setMode(value); try { localStorage.setItem('watch-launch-mode', value); } catch { toast('此环境无法保存偏好设置', 'error'); } }
  async function copy(text: string) { assertTerminalTextSafe(text); if (native()) { try { await writeText(text); return; } catch { /* Clipboard fallback. */ } } await navigator.clipboard.writeText(text); }
  async function copyFeedback(text: string) { try { await copy(text); toast('已复制'); } catch (error) { toast(`复制失败：${message(error)}`, 'error'); } }
  async function paste() {
    try {
      let text: string;
      if (native()) { try { text = await readText(); } catch { text = await navigator.clipboard.readText(); } }
      else text = await navigator.clipboard.readText();
      const value = text.trim(); if (!value) throw new Error('剪贴板为空');
      setDemo(false); setSessionId(value); setPage('handoff');
    } catch (error) { toast(`无法粘贴：${message(error)}`, 'error'); }
  }
  function startDemo() { if (busy) return; setDemo(true); setSessionId(DEMO_ID); setPage('handoff'); }
  async function prepare() {
    if (!ready || busy || route !== 'official-codex' || !source) return;
    const version = ++request.current; setBusy('prepare'); setCodexImport({ status: 'preparing', sourceId: id, cwd: source.cwd });
    try { const next = parseCodexImportResult(demo ? demoPlan() : await invoke('prepare_codex_import', { sourceId: id, cwd: source.cwd })); if (version !== request.current) return; if (next.plan.source.sessionId !== id || next.plan.source.cwd !== source.cwd) throw new Error('预览与当前来源不一致'); setCodexImport(viewForCodexImportResult(next)); }
    catch (error) { if (version === request.current) setCodexImport({ status: 'error', message: message(error) }); }
    finally { if (version === request.current) setBusy(null); }
  }
  async function updateImport(current: CodexImportResult, confirm = false) {
    if (busy || confirm && codexImport.status !== 'prepared') return;
    const version = ++request.current; setBusy(confirm ? 'confirm' : 'check'); setCodexImport({ status: confirm ? 'confirming' : 'checking', result: current });
    try {
      const demoResult = { ...current, status: 'imported', canConfirm: false, outcome: { target: { provider: 'codex', sessionId: DEMO_TARGET, cwd: demoSource.cwd, filePath: '/demo/target.jsonl' } } };
      const next = parseCodexImportResult(demo ? demoResult : await invoke(confirm ? 'confirm_codex_import' : 'codex_import_status', { planId: current.planId }));
      if (version !== request.current) return; assertSameCodexImportPlan(current, next); setCodexImport(viewForCodexImportResult(next)); if (confirm) void loadRecents();
    } catch (error) { if (version === request.current) setCodexImport({ status: 'error', message: message(error), result: current }); }
    finally { if (version === request.current) setBusy(null); }
  }
  async function openCodex(current: CodexImportResult) {
    const threadId = importedCodexThreadId(current); if (!threadId || busy) return;
    const version = ++request.current; setBusy('open'); setCodexImport(beginCodexOpen(current));
    try { if (!demo) await invoke('open_codex_thread', { threadId }); if (version === request.current) { setCodexImport(completeCodexOpen(current)); if (demo) toast('演示：未打开外部客户端'); } }
    catch (error) { if (version === request.current) setCodexImport(failCodexOpen(current, error)); }
    finally { if (version === request.current) setBusy(null); }
  }
  async function deliver(current: Transfer) {
    const view = buildCommandView(AGENTS.find((entry) => entry.id === current.provider)!, current.sessionId, current.cwd, yolo, windows);
    if (view.problem) throw new Error(view.problem);
    const cmd = view.command;
    assertTerminalTextSafe(cmd, current.cwd ?? '');
    if (demo) { setTransfer({ ...current, delivery: 'copied', error: undefined }); toast('演示：未写入会话或启动终端'); return; }
    if (mode !== 'copy' && native()) {
      try { await invoke('launch_terminal', { cwd: current.cwd ?? '', command: cmd, terminal: mode }); setTransfer({ ...current, delivery: 'launched', error: undefined }); toast('已请求启动终端；继续状态需在目标客户端确认'); return; }
      catch (error) { try { await copy(cmd); setTransfer({ ...current, delivery: 'copied', error: message(error) }); toast(`启动失败，命令已复制：${message(error)}`, 'error'); } catch (copyError) { setTransfer({ ...current, error: `${message(error)}；复制失败：${message(copyError)}` }); } return; }
    }
    await copy(cmd); setTransfer({ ...current, delivery: 'copied', error: undefined }); toast('恢复命令已复制');
  }
  async function handoff() {
    if (!ready || busy || route === 'official-codex') return;
    setBusy('handoff'); setFailureNotice(null); let completed = activeTransfer;
    try {
      if (!completed) {
        if (route === 'resume') completed = { provider: target, sessionId: id, cwd: source?.cwd, notes: [], warnings: [] };
        else { const data = demo ? { ok: true, sessionId: DEMO_TARGET, cwd: demoSource.cwd, notes: ['演示转换：不代表该方向通过原生验收。'] } : await invoke<{ ok?: boolean; sessionId?: string; cwd?: string; notes?: string[]; warnings?: string[]; error?: string; blocked?: boolean; code?: string; holders?: { pid: number; command: string }[]; hint?: string }>('open_in', { sourceId: id, providerId: target }); if (!data.ok || !data.sessionId) { const failure = new Error(data.error || '转换失败') as Error & { info?: Blocked; warnings?: string[] }; if (data.blocked) failure.info = { code: data.code ?? 'blocked', sessionId: data.sessionId, holders: data.holders, hint: data.hint }; failure.warnings = sourceWarnings(data); throw failure; } completed = { provider: target, sessionId: data.sessionId, cwd: data.cwd, notes: data.notes ?? [], warnings: data.warnings ?? [] }; }
        setTransfer(completed);
      }
      await deliver(completed); void loadRecents();
    } catch (error) {
      const info = (error as { info?: Blocked }).info;
      const warnings = sourceWarnings(error as { warnings?: unknown });
      // open_in 被拒时 CLI 会带回 warnings（降级原因、未写入声明）。以前只弹一次 toast，
      // 提示消失后什么都不剩；落成持久卡片。deliver() 的失败已有 activeTransfer.error 承接，不重复建卡。
      if (info || warnings.length || !completed) setFailureNotice({ provider: target, sourceId: id, error: message(error), warnings, blocked: info });
      if (completed) setTransfer({ ...completed, error: message(error) });
      toast(message(error), 'error');
    }
    finally { setBusy(null); }
  }
  const titles = { handoff: '会话接力', history: '接力记录', compatibility: '支持路径', settings: '设置' };
  const modeSelect = (label: string) => <select aria-label={label} value={mode} disabled={busy !== null} onChange={(event) => chooseMode(event.target.value as LaunchMode)}>{available.map((entry) => <option key={entry} value={entry}>{terminalLabels[entry]}</option>)}<option value="copy">仅复制命令</option></select>;
  return <div className="watch-app">
    <aside className="app-sidebar">
      <a className="brand" href="#" onClick={(event) => { event.preventDefault(); setPage('handoff'); }}><span className="brand-mark"><img className="mark-light" src="/watch-mark-light.svg" alt="" width="26" height="13" /><img className="mark-dark" src="/watch-mark.svg" alt="" width="26" height="13" /></span><span>Watch<small>值更 / Session Relay</small></span></a>
      <span className="nav-caption">工作空间</span>
      <nav aria-label="主导航">{([{ key: 'handoff', label: '会话接力', icon: Workflow }, { key: 'history', label: '接力记录', icon: History }, { key: 'compatibility', label: '支持路径', icon: ShieldCheck }, { key: 'settings', label: '设置', icon: Settings2 }] as const).map((item) => <button key={item.key} className={`nav-item ${page === item.key ? 'active' : ''}`} onClick={() => setPage(item.key)} title={item.label} aria-label={item.label} aria-current={page === item.key ? 'page' : undefined}><item.icon size={17} /><span>{item.label}</span>{item.key === 'handoff' && <ArrowUpRight size={14} className="nav-trailing" />}</button>)}</nav>
      <div className="sidebar-recents"><div className="sidebar-heading"><span className="nav-caption">近期会话</span><button className="icon-button" title="刷新近期会话" aria-label="刷新近期会话" onClick={loadRecents}><RefreshCw size={14} /></button></div>{recent.items.length ? recent.items.slice(0, 8).map((entry) => <button key={`${entry.provider}-${entry.sessionId}`} className={`recent-item ${entry.sessionId === id ? 'selected' : ''}`} disabled={busy !== null} onClick={() => { setDemo(false); setSessionId(entry.sessionId); setPage('handoff'); }} title={recentItemTitle(entry)}><img src={`/${entry.provider}.svg`} alt="" /><span>{basename(entry.cwd)}<small>{labels[entry.provider] || entry.provider} · {entry.emptyFile === true ? '空文件' : entry.compressed === true ? '压缩副本' : relativeTime(entry.updatedAt)}</small>{entry.emptyFile === true && <small>内容已丢失（0 字节）</small>}{entry.compressed === true && <small>压缩于{relativeTime(entry.updatedAt)}</small>}{recentItemError(entry) !== null && <small>预览读不出来</small>}</span></button>) : <p className="sidebar-empty">{recent.loading ? '正在扫描本地会话…' : recent.error || (native() ? '暂无近期会话' : '浏览器预览 · 本地记录不可访问')}</p>}{recent.omitted > 0 && <p className="sidebar-empty">另有 {recent.omitted} 条更早的会话未列出</p>}{recent.warnings.map((warning, index) => <p className="sidebar-warning" key={`rw${index}`}>{warning}</p>)}</div>
      <div className="sidebar-bottom"><span className="local-status"><span className="status-dot" />{demo ? '合成演示' : native() ? '本地运行' : '浏览器预览'}</span><span className="theme-switch" role="radiogroup" aria-label="外观">{THEME_OPTIONS.map((option) => <button key={option.value} type="button" role="radio" aria-checked={theme === option.value} aria-label={option.label} title={option.label} className={theme === option.value ? 'active' : ''} onClick={() => chooseTheme(option.value)}>{option.value === 'system' ? <SunMoon size={13} /> : option.value === 'light' ? <Sun size={13} /> : <Moon size={13} />}</button>)}</span><span className="version">v{appVersion}</span></div>
    </aside>
    <div className="app-content">
      <header className="topbar"><span className="breadcrumb">工作空间 <span>/</span> <strong>{titles[page]}</strong></span><div className="topbar-actions">{source && <button className="text-button" title={source.cwd} onClick={() => copyFeedback(source.cwd)}><Folder size={14} />{basename(source.cwd)}</button>}<span className="privacy-label"><ShieldCheck size={14} />本地会话</span></div></header>
      <main className="page-content"><div className="page-heading"><div><span className="eyebrow">SESSION CONTINUITY</span><h1>{titles[page]}</h1></div><span className="environment-label">{demo ? 'DEMO / 无真实写入' : native() ? 'LOCAL / 本机环境' : 'PREVIEW / 浏览器'}</span></div>
      {page === 'handoff' && <>
        <div className="workflow-strip" aria-label="接力状态">{['来源会话', '上下文', '目标 Agent', '交付结果'].map((label, index) => <div key={label} className={`workflow-item ${index < 2 && source ? 'complete' : index === 0 || index === 2 && source ? 'current' : ''}`}><span className="step-index">{index < 2 && source ? <Check size={13} /> : `0${index + 1}`}</span>{label}{index < 3 && <ArrowRight size={14} className="step-arrow" />}</div>)}</div>
        <div className="handoff-layout"><section className="source-section" aria-labelledby="source-title"><div className="section-heading"><h2 id="source-title">来源会话</h2><span>{source ? labels[owner || ''] || owner : '尚未选择'}</span></div>
          <div className="session-search"><Search size={18} /><input ref={input} aria-label="来源会话 ID" placeholder="输入或粘贴会话 ID" value={sessionId} disabled={busy !== null} spellCheck={false} onChange={(event) => { setDemo(false); setSessionId(event.target.value); }} />{id ? <button className="icon-button" title="清空会话" aria-label="清空会话" disabled={busy !== null} onClick={() => { setSessionId(''); setDemo(false); input.current?.focus(); }}><X size={17} /></button> : <button className="text-button" disabled={busy !== null} onClick={paste}><ClipboardPaste size={15} />粘贴</button>}</div>
          {detect.status === 'idle' && <div className="source-empty"><span className="empty-symbol"><FileText size={24} /></span><div><h3>尚无来源会话</h3><p>{native() ? '近期会话为空时，可使用来源工具的会话 ID。' : '本地会话仅在 Watch 桌面端读取。'}</p></div><button className="secondary-button" onClick={startDemo}>载入演示<ArrowRight size={15} /></button></div>}
          {detect.status === 'loading' && <div className="state-message" role="status"><LoaderCircle className="spin" size={18} />正在查找来源会话与工作目录…</div>}
          {detect.status === 'error' && <div className="state-message error" role="alert"><Info size={18} /><span>{detect.error}</span><button className="text-button" onClick={startDemo}>载入演示</button></div>}
          {source && <div className="source-details"><div className="source-identity"><span className="provider-label"><img src={`/${owner || 'claude'}.svg`} alt="" />{labels[owner || ''] || owner || '未知来源'}</span><code>{escapeControlChars(source.sessionId || id)}</code><button className="icon-button" title="复制来源 ID" aria-label="复制来源 ID" onClick={() => copyFeedback(source.sessionId || id)}><Copy size={14} /></button></div><button className="cwd-row" title="复制完整工作目录" onClick={() => copyFeedback(source.cwd)}><Folder size={16} /><code>{escapeControlChars(source.cwd)}</code><Copy size={13} /></button>
            <div className="session-metrics"><div><span>消息</span><strong>{source.summary?.turnCount ?? '—'}<small>条</small></strong></div><div><span><ArrowDownLeft size={13} />输入 Tokens</span><strong>{tokens(source.usage?.inputTokens)}</strong></div><div><span><ArrowUpRight size={13} />输出 Tokens</span><strong>{tokens(source.usage?.outputTokens)}</strong></div><div><span>来源内容</span><div className="content-flags">{source.summary?.hasThinking && <span>思考记录</span>}{source.summary?.hasTools && <span>工具调用</span>}{source.summary?.hasAttachments && <span>附件</span>}{!source.summary && <span>未提供摘要</span>}</div></div></div>
            {sourceTextProblem && <p className="warning-message" role="alert">{sourceTextProblem}；已停止复制这些值。</p>}
            {sourceWarnings(source).map((warning, index) => <p className="warning-message" key={`sw${index}`}><Info size={15} />{warning}</p>)}
            {sourceCompressed && <p className="muted source-compressed-note">{sourceCompressed}</p>}
            {source.summary && <div className="context-section"><div className="section-heading"><h3>上下文摘录</h3><button className="text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开'}<ChevronDown size={14} className={expanded ? 'rotate' : ''} /></button></div>{source.summary.lastUserPrompt && <div className="excerpt-row"><span className="role-label">用户</span><p className={expanded ? '' : 'clamped'}>{source.summary.lastUserPrompt}</p></div>}{source.summary.lastAssistantReply && <div className="excerpt-row"><span className="role-label assistant">助手</span><p className={expanded ? '' : 'clamped'}>{source.summary.lastAssistantReply}</p></div>}{!!source.summary.toolNames.length && <div className="tool-list"><span>工具</span>{source.summary.toolNames.map((tool) => <code key={tool}>{tool}</code>)}{source.summary.toolCount > source.summary.toolNames.length && <span>等 {source.summary.toolCount} 种</span>}</div>}</div>}
          </div>}
        </section>
        <section className="target-section" aria-labelledby="target-title"><div className="section-heading"><h2 id="target-title">接力目标</h2><span>06 AGENTS</span></div><div className="agent-selector" role="radiogroup" aria-label="接力目标 Agent">{AGENTS.map((entry, index) => { const installed = providers.find((provider) => provider.id === entry.id); return <button role="radio" aria-checked={target === entry.id} tabIndex={target === entry.id ? 0 : -1} key={entry.id} title={providerFailures.find((failure) => failure.id === entry.id)?.error} className={`agent-option ${target === entry.id ? 'selected' : ''}`} disabled={busy !== null} onClick={() => setTarget(entry.id)} onKeyDown={(event) => {
          const direction = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
          if (!direction && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? AGENTS.length - 1 : (index + direction + AGENTS.length) % AGENTS.length;
          setTarget(AGENTS[next].id);
          (event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next])?.focus();
        }}><img src={`/${entry.id}.svg`} alt="" /><span>{entry.label}<small>{owner === entry.id ? '来源 Agent' : installed ? installed.available ? 'CLI 已检测到' : providerFailures.some((failure) => failure.id === entry.id) ? '检测失败' : 'CLI 未检测到' : '环境未检测'}</small></span>{target === entry.id && <Check size={15} />}</button>; })}</div>
              {providersError && <p className="precheck blocked" role="status"><Info size={13} />无法检测本机 Agent：{providersError}（仍可选择目标）</p>}
              {providerFailures.map((failure) => (<p className="warning-message" key={`pf-${failure.id}`}><Info size={15} />{`${failure.label} 检测失败：${failure.error}；这不等于没装 CLI，先修好它再重新检测`}</p>))}
          {precheck.status !== 'idle' && <p className={`precheck${precheck.status === 'blocked' ? ' blocked' : ''}`} role="status">{precheck.status === 'checking' ? <><LoaderCircle className="spin" size={13} />正在预检目标会话…</> : precheck.status === 'error' ? <><Info size={13} />预检不可用：{precheck.error}（不影响转入）</> : precheck.status === 'blocked' ? <><Info size={13} />暂不可写入：{precheck.note}{precheck.blocked?.hint ? ` · ${precheck.blocked.hint}` : precheck.error ? ` · ${precheck.error}` : ''}{!!precheck.blocked?.holders?.length && ` · 占用者 ${precheck.blocked.holders.map((holder) => `PID ${holder.pid} ${holder.command}`).join('、')}`}</> : <><Check size={13} />可写入：{precheck.note}</>}</p>}
          {!!precheck.warnings?.length && <p className="muted precheck-notes">{precheck.warnings.join('；')}</p>}
          {precheck.compressedNote && <p className="muted precheck-notes">{precheck.compressedNote}</p>}
        <div className="handoff-tool"><div className="handoff-tool-heading"><span className="route-label"><span className="status-dot" />{route === 'official-codex' ? '官方桌面导入' : route === 'resume' ? '原会话恢复' : '本地格式转换'}</span><span className="client-label">{route === 'official-codex' ? <Monitor size={14} /> : <Terminal size={14} />}{route === 'official-codex' ? 'Codex Desktop' : terminalLabels[mode]}</span></div>
          {route === 'official-codex' ? <div className="official-import"><p className="route-description">先匹配已存在的桌面项目，再确认导入。工具记录可能转为文本；打开客户端不代表模型继续已验证。</p>
            {codexImport.status === 'idle' && <button className="primary-button" disabled={!ready || busy !== null} onClick={prepare}>预览导入计划<ArrowRight size={16} /></button>}
            {codexImport.status === 'preparing' && <div className="state-message" role="status"><LoaderCircle className="spin" size={17} />正在核验项目与来源…</div>}
            {result && <><dl className="plan-details"><div><dt>桌面项目</dt><dd>{result.plan.desktopProject?.name}</dd></div><div><dt>工作目录</dt><dd><code>{result.plan.source.cwd}</code></dd></div><div><dt>计划 ID</dt><dd><code>{result.planId}</code></dd></div><div><dt>CLI 版本</dt><dd>{result.plan.cliVersion}</dd></div>{result.outcome?.target && <div><dt>目标会话</dt><dd><code>{result.outcome.target.sessionId}</code></dd></div>}</dl>{result.warnings.map((warning, index) => <p className="warning-message" key={index}><Info size={15} />{warning}</p>)}</>}
            {codexImport.status === 'prepared' && <div className="button-row"><button className="primary-button" disabled={busy !== null} onClick={() => updateImport(codexImport.result, true)}>{demo ? '模拟确认导入' : '确认导入'}<ArrowRight size={16} /></button><button className="secondary-button" onClick={() => setCodexImport({ status: 'idle' })}>取消预览</button></div>}
            {(codexImport.status === 'confirming' || codexImport.status === 'checking') && <div className="state-message" role="status"><LoaderCircle className="spin" size={17} />{codexImport.status === 'confirming' ? '正在导入并验证目标…' : '正在查询现有计划…'}</div>}
            {codexImport.status === 'uncertain' && <><div className="warning-message" role="alert"><Info size={16} />提交结果不确定。保留计划与锁，只查询状态，不重复导入。</div><button className="secondary-button" disabled={busy !== null} onClick={() => updateImport(codexImport.result)}><RefreshCw size={15} />查询状态</button></>}
            {codexImport.status === 'error' && <><div className="state-message error" role="alert"><Info size={16} />{codexImport.message}</div><button className="secondary-button" disabled={busy !== null} onClick={() => codexImport.result ? updateImport(codexImport.result) : prepare()}><RefreshCw size={15} />{codexImport.result ? '查询现有计划' : '重新预览'}</button></>}
            {codexImport.status === 'imported' && <><div className="success-message" role="status"><Check size={17} />{demo ? '演示导入完成 · 无真实写入' : '会话已导入'}{codexImport.opened && <span>· 已请求打开目标</span>}</div>{codexImport.openError && <p className="warning-message" role="alert">打开失败：{codexImport.openError}。目标已保留，不重复导入。</p>}<div className="button-row"><button className="primary-button" disabled={busy !== null} onClick={() => openCodex(codexImport.result)}>{codexImport.opening ? <LoaderCircle className="spin" size={16} /> : <Monitor size={16} />}{codexImport.openError ? '重试打开' : '打开目标会话'}</button><button className="secondary-button" disabled={Boolean(importedCommandProblem)} onClick={() => copyFeedback(importedCommand)}><Copy size={15} />复制恢复命令</button></div>{importedCommandProblem && <p className="warning-message" role="alert">{importedCommandProblem}；已停止复制恢复命令。</p>}</>}
          </div> : <div className="standard-handoff"><p className="route-description">{route === 'resume' ? '使用原会话 ID 和来源工作目录恢复。' : '转入目标后生成恢复命令。不同格式可能降级或丢失部分记录；具体说明以转换结果为准。'}</p>{!ready && <p className="muted">等待来源识别完成</p>}{command && <div className="command-output"><span>$</span><code>{escapeControlChars(command)}</code><button className="icon-button" title="复制恢复命令" aria-label="复制恢复命令" disabled={Boolean(commandProblem)} onClick={() => copyFeedback(command)}><Copy size={16} /></button></div>}{commandProblem && <p className="warning-message" role="alert">{commandProblem}；已停止起航和复制，命令仅以转义形式显示供核对。</p>}{failureHere && <div className="transfer-result blocked-message" role="alert"><span className="blocked-heading"><Info size={16} />{failureHere.blocked ? blockedHeading(failureHere.blocked) : '本次转入失败'}</span>{failureHere.blocked?.sessionId && <div className="blocked-target"><span>目标会话</span><code>{failureHere.blocked.sessionId}</code></div>}{!!failureHere.blocked?.holders?.length && <p className="warning-message">占用者：{failureHere.blocked.holders.map((holder) => `PID ${holder.pid} ${holder.command}`).join('、')}</p>}<p className="warning-message">{failureHere.error}</p>{failureHere.warnings.map((warning, index) => <p className="warning-message" key={`fw${index}`}>{warning}</p>)}{failureHere.blocked?.hint && <p className="muted">{failureHere.blocked.hint}</p>}</div>}{activeTransfer && <div className="transfer-result"><span className="success-message"><Check size={16} />{route === 'resume' ? '恢复命令已生成' : '目标会话已生成'}</span><code>{activeTransfer.sessionId}</code>{activeTransfer.notes.map((note, index) => <p className="muted" key={`n${index}`}>{note}</p>)}{activeTransfer.warnings?.map((warning, index) => <p className="warning-message" key={`w${index}`}>{warning}</p>)}{activeTransfer.error && <p className="warning-message" role="alert">{activeTransfer.error}。重试仅交付恢复命令，不重复转换。</p>}</div>}<div className="delivery-options"><label><Terminal size={15} />{modeSelect('交付方式')}</label><label className="toggle-label"><input type="checkbox" checked={yolo} disabled={busy !== null || !agent.yolo} onChange={(event) => setYolo(event.target.checked)} /><span>YOLO</span></label></div>{yolo && agent.yolo && <p className="warning-message"><Info size={15} />免确认参数会放宽目标 Agent 的权限或沙箱保护。</p>}<button className="primary-button" disabled={!ready || busy !== null || Boolean(commandProblem)} onClick={() => void handoff()}>{busy ? <LoaderCircle className="spin" size={16} /> : <ArrowRight size={16} />}{activeTransfer ? mode === 'copy' ? '再次复制命令' : '仅重新打开' : failureHere ? '重试转入' : route === 'resume' ? mode === 'copy' ? '复制恢复命令' : '在终端中继续' : mode === 'copy' ? '转入并复制命令' : '转入并启动终端'}</button></div>}
          </div>
        </section></div><div className="page-footnote"><ShieldCheck size={14} /><span>Watch 不搬迁凭据、权限或模型内部状态。</span><button className="text-button" onClick={() => setPage('compatibility')}>查看路径限制<ArrowUpRight size={13} /></button></div>
      </>}
      {page === 'history' && <section><div className="section-heading"><h2>{basename(source?.cwd)}</h2><span>链式接力记录</span></div>{historyError && <p className="state-message error">{historyError}</p>}{historyWarnings.map((warning, index) => <p className="warning-message" key={`hw${index}`}><Info size={15} />{warning}</p>)}{!historyError && historyLineage && <p className="muted">会话血缘：{historyLineage.nodes} 个已确认会话{historyLineage.edges ? `，${historyLineage.edges} 条切换边` : ''}（来自本链切换记录）</p>}{!historyError && historyTip && <p className="muted">{historyTip}</p>}{historyError ? <div className="large-empty"><History size={30} /><h2>接力记录读取失败</h2><p>上面的原因来自 watch status；处理后再回到此页，不是「没有记录」。</p></div> : historyLoading ? <div className="large-empty"><LoaderCircle className="spin" size={30} /><h2>正在读取接力记录</h2><p>watch status 正在扫描此工作目录的链式记录；结果返回前还不能断言「没有记录」。</p></div> : !history.length ? <div className="large-empty"><History size={30} /><h2>暂无接力记录</h2><p>{source ? '此列表来自工作目录的链式接力历史，不是所有导入操作的执行日志。' : '选择来源会话后查看对应工作目录的记录。'}</p><button className="secondary-button" onClick={() => setPage('handoff')}>返回会话接力<ArrowRight size={15} /></button></div> : history.map((entry, index) => <div className="record-row" key={entry.id || index}><History size={17} /><span>{labels[entry.fromProvider || ''] || entry.fromProvider || '来源'}</span><ArrowRight size={14} /><strong>{labels[entry.toProvider] || entry.toProvider}</strong>{historyEntryCompressed(entry) && <small className="muted" title="该条切换记录的目标路径是 .jsonl.zst；原生重新展开不会回写记录">压缩副本</small>}{historyEntryExpanded(entry) && <small className="muted" title="记录里写的 .jsonl.zst 已不在、同名明文已回来；这条会话现在按明文可读可写，下一次 switch 会改指到明文">记录已展开</small>}<time>{relativeTime(entry.createdAt)}</time>{entry.toRef?.sessionId && <button className="text-button" disabled={busy !== null} onClick={() => { setSessionId(entry.toRef!.sessionId!); setDemo(false); setPage('handoff'); }}>查看目标<ArrowUpRight size={14} /></button>}</div>)}</section>}
      {page === 'compatibility' && <section><div className="section-heading"><h2>支持路径</h2><span>仓库证据 / 2026-09-10</span></div><div className="compat-row"><Monitor size={19} /><div><h3>Claude Code → Codex Desktop</h3><p>官方导入、项目先建、预览 / 确认 / 独立打开。macOS arm64 合成样本限定通过；工具记录可能转为文本，模型继续不在通过范围内。</p></div><span className="badge green">限定验收</span></div><div className="compat-row"><Terminal size={19} /><div><h3>Claude / Codex / OpenCode / Kimi / Pi / Grok</h3><p>保留已有 CLI 适配器与恢复入口，不代表所有方向、版本及平台均通过原生验收。OpenCode 使用基础 CLI 路径。</p></div><span className="badge amber">逐方向验收</span></div><div className="compat-row"><ShieldCheck size={19} /><div><h3>官方增强与其他客户端</h3><p>OpenCode 官方 Web/TUI 增强、Claude Desktop Code 与 Antigravity 不作为新的默认接力入口。</p></div><span className="badge">未接入</span></div><p className="warning-message"><Info size={16} />安装检测只说明 CLI 命令可找到，不代表版本或会话兼容性通过。</p></section>}
      {page === 'settings' && <section><div className="setting-row"><div><h2>默认交付方式</h2><p>保存到本地；终端启动失败时尝试复制恢复命令。</p></div>{modeSelect('默认交付方式')}</div><div className="setting-row"><div><h2>本机终端</h2><p>启动转交时会用到的终端列表由桌面壳检测；检测失败时只能选系统终端或仅复制命令。</p>{terminalsError ? <p className="warning-message" role="status"><Info size={15} />无法列出本机终端：{terminalsError}；当前只能用系统终端或仅复制命令——这不是「没装终端」</p> : <p className="muted">已检测到：{available.map((entry) => terminalLabels[entry]).join('、')}</p>}</div></div><div className="setting-row"><div><h2>YOLO 免确认参数</h2><p>仅本次运行生效，可能放宽目标 Agent 权限；官方桌面导入不会传入此参数。</p></div><label className="toggle-label"><input aria-label="YOLO 免确认参数" type="checkbox" checked={yolo} disabled={busy !== null} onChange={(event) => setYolo(event.target.checked)} /><span>{yolo ? '已开启' : '已关闭'}</span></label></div><div className="setting-row"><div><h2>合成演示</h2><p>仅展示交互状态，不转换真实会话、不启动外部客户端。</p></div><button className="secondary-button" disabled={busy !== null} onClick={startDemo}>载入演示<ArrowRight size={15} /></button></div></section>}
      </main><footer className="app-footer"><span>Watch · 值更</span><span>Relieve the watch. The voyage never stalls.</span></footer>
    </div>
    {notice && <div className={`toast ${notice.type}`} role={notice.type === 'error' ? 'alert' : 'status'}>{notice.type === 'ok' ? <Check size={17} /> : <Info size={17} />}<span>{notice.text}</span><button className="icon-button" title="关闭通知" aria-label="关闭通知" onClick={() => setNotice(null)}><X size={15} /></button></div>}
  </div>;
}
