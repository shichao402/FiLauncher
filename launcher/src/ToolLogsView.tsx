import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  AlertTriangle, CheckCircle2, Copy, ExternalLink, FileText, FolderOpen, Loader2,
  Pin, Play, RefreshCw, Search, Square, Trash2, ArrowDownToLine,
} from 'lucide-react';
import {
  api, formatBytes, formatDuration, LOGS_DEFAULTS, native,
  type LogChunkEvent, type LogContentResponse, type LogListResponse, type LogRunMeta,
  type LogsCleanupStats, type LogsConfig, type LogsStats, type Settings,
} from './lib/api';
import {
  isHttpNode, subscribeKernelEvents,
  type KernelNode, type NodeCapabilities,
} from './lib/nodes';
import { Button } from './components/ui/button';

const MAX_VIEW_LINES = 4000;
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const LINE_META_RE = /^\[(\d{2}:\d{2}:\d{2}(?:\.\d{3})?)\]\[(OUT|ERR)\]\s?(.*)$/;

type ParsedLine = { id: number; stream: 'OUT' | 'ERR' | 'META'; time: string; text: string };

const stateLabel: Record<string, string> = {
  queued: '排队中',
  working: '运行中',
  succeeded: '成功',
  failed: '失败',
  canceled: '已取消',
  interrupted: '已中断',
};

function stripAnsi(s: string): string {
  return s.includes('\x1B') ? s.replace(ANSI_RE, '') : s;
}

function parseRawText(text: string, seqStart: number): { lines: ParsedLine[]; nextSeq: number } {
  const raw = text.split(/\r?\n/);
  if (raw.length && raw[raw.length - 1] === '') raw.pop();
  const lines: ParsedLine[] = [];
  let seq = seqStart;
  for (const row of raw) {
    const clean = stripAnsi(row);
    const m = LINE_META_RE.exec(clean);
    if (m) {
      lines.push({ id: seq++, stream: m[2] === 'ERR' ? 'ERR' : 'OUT', time: m[1], text: m[3] });
    } else {
      lines.push({ id: seq++, stream: 'META', time: '', text: clean });
    }
  }
  return { lines, nextSeq: seq };
}

export function ToolLogsView({
  initialRunId,
  onSelectConsumed,
  onOpenSettings,
  onNotice,
  onError,
  onRerunStarted,
  activeNode,
  capabilities,
  authRequired = false,
}: {
  initialRunId?: string | null;
  onSelectConsumed?: () => void;
  onOpenSettings: () => void;
  onNotice: (text: string) => void;
  onError: (text: string) => void;
  onRerunStarted?: (runId: string) => void;
  activeNode?: KernelNode | null;
  capabilities?: NodeCapabilities;
  authRequired?: boolean;
}) {
  const canOpenDir = capabilities ? capabilities.openDirectory : true;
  const httpMode = isHttpNode(activeNode);
  const openDirDisabledTitle = '当前无头/远程节点不支持在桌面打开文件或目录';
  const [items, setItems] = useState<LogRunMeta[]>([]);
  const [stats, setStats] = useState<LogsStats | null>(null);
  const [selectedId, setSelectedId] = useState<string>(initialRunId ?? '');
  const [stateFilter, setStateFilter] = useState<'' | 'working' | 'failed' | 'pinned'>('');
  const [toolFilter, setToolFilter] = useState('');
  const [query, setQuery] = useState('');
  const [loadingList, setLoadingList] = useState(false);

  const [lines, setLines] = useState<ParsedLine[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const [loadingContent, setLoadingContent] = useState(false);
  const [liveDropped, setLiveDropped] = useState(0);
  const [trimmedCount, setTrimmedCount] = useState(0);
  const [liveBytes, setLiveBytes] = useState<number | null>(null);
  const [liveTotalLines, setLiveTotalLines] = useState<number | null>(null);
  const [liveTruncated, setLiveTruncated] = useState(false);

  const [errOnly, setErrOnly] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [autoFollow, setAutoFollow] = useState(true);
  const [busyAction, setBusyAction] = useState(false);

  const seqRef = useRef(1);
  const viewportRef = useRef<HTMLDivElement>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  useEffect(() => {
    if (initialRunId) {
      setSelectedId(initialRunId);
      onSelectConsumed?.();
    }
  }, [initialRunId, onSelectConsumed]);

  const loadList = useCallback(async (silent = false) => {
    if (!silent) setLoadingList(true);
    try {
      const qs = new URLSearchParams();
      if (stateFilter === 'working' || stateFilter === 'failed') qs.set('state', stateFilter);
      if (stateFilter === 'pinned') qs.set('pinned', 'true');
      if (toolFilter) qs.set('toolId', toolFilter);
      if (query.trim()) qs.set('q', query.trim());
      qs.set('limit', '200');
      const res = await api<LogListResponse>('GET', `/api/logs?${qs.toString()}`);
      setItems(res.items);
      setStats(res.stats);
      setSelectedId(prev => {
        if (prev && res.items.some(i => i.id === prev)) return prev;
        return res.items[0]?.id ?? prev;
      });
    } catch (e) {
      if (!silent) onError(String(e));
    } finally {
      if (!silent) setLoadingList(false);
    }
  }, [stateFilter, toolFilter, query, onError]);

  useEffect(() => {
    void loadList();
    const timer = window.setInterval(() => void loadList(true), 2500);
    return () => clearInterval(timer);
  }, [loadList]);

  const selected = useMemo(() => items.find(i => i.id === selectedId) ?? null, [items, selectedId]);

  const loadTailContent = useCallback(async (id: string) => {
    if (!id) {
      setLines([]);
      setHasMoreBefore(false);
      setOffset(0);
      return;
    }
    setLoadingContent(true);
    try {
      const res = await api<LogContentResponse>('GET', `/api/logs/${encodeURIComponent(id)}/content?tailBytes=262144`);
      if (selectedIdRef.current !== id) return;
      seqRef.current = 1;
      const parsed = parseRawText(res.text, seqRef.current);
      seqRef.current = parsed.nextSeq;
      let next = parsed.lines;
      let trimmed = 0;
      if (next.length > MAX_VIEW_LINES) {
        trimmed = next.length - MAX_VIEW_LINES;
        next = next.slice(-MAX_VIEW_LINES);
      }
      setLines(next);
      setOffset(res.offset);
      setHasMoreBefore(res.hasMoreBefore);
      setTrimmedCount(trimmed);
      setLiveDropped(0);
      setLiveBytes(res.totalBytes);
      setLiveTotalLines(null);
      setLiveTruncated(false);
    } catch (e) {
      if (selectedIdRef.current === id) onError(String(e));
    } finally {
      if (selectedIdRef.current === id) setLoadingContent(false);
    }
  }, [onError]);

  useEffect(() => {
    setAutoFollow(true);
    void loadTailContent(selectedId);
  }, [selectedId, loadTailContent]);

  // 订阅实时日志增量推送（Tauri IPC 或远程 HTTP SSE）与任务结束事件。
  useEffect(() => {
    const handleChunk = (ev: LogChunkEvent) => {
      if (!ev || ev.runId !== selectedIdRef.current) return;
      setLiveBytes(ev.bytes);
      setLiveTotalLines(ev.totalLines);
      if (ev.truncated) setLiveTruncated(true);
      if (ev.dropped > 0) setLiveDropped(prev => prev + ev.dropped);
      if (!ev.lines?.length) return;
      setLines(prev => {
        const added: ParsedLine[] = ev.lines.map(l => ({
          id: seqRef.current++,
          stream: l.s === 'ERR' ? 'ERR' : 'OUT',
          time: l.t,
          text: stripAnsi(l.m),
        }));
        const merged = prev.length + added.length > MAX_VIEW_LINES
          ? prev.slice(prev.length + added.length - MAX_VIEW_LINES).concat(added)
          : prev.concat(added);
        if (prev.length + added.length > MAX_VIEW_LINES) {
          setTrimmedCount(c => c + (prev.length + added.length - MAX_VIEW_LINES));
        }
        return merged;
      });
    };

    const handleTaskFinished = (payload: { id?: string; logId?: string } | null | undefined) => {
      void loadList(true);
      const finishedId = payload?.logId || payload?.id;
      if (finishedId && finishedId === selectedIdRef.current) {
        void loadTailContent(finishedId);
      }
    };

    if (httpMode) {
      if (!activeNode || authRequired) return;
      return subscribeKernelEvents(activeNode, ev => {
        if (ev.event === 'tool-log-chunk') {
          handleChunk(ev.data as LogChunkEvent);
        } else if (ev.event === 'task-finished') {
          handleTaskFinished(ev.data as { id?: string; logId?: string });
        }
      });
    }

    if (!native) return;
    let disposed = false;
    const unsubs: (() => void)[] = [];
    void listen<LogChunkEvent>('tool-log-chunk', e => {
      handleChunk(e.payload);
    }).then(fn => { if (disposed) fn(); else unsubs.push(fn); });

    void listen<{ id?: string; logId?: string }>('task-finished', e => {
      handleTaskFinished(e.payload);
    }).then(fn => { if (disposed) fn(); else unsubs.push(fn); });

    return () => {
      disposed = true;
      for (const fn of unsubs) fn();
    };
  }, [activeNode, authRequired, httpMode, loadList, loadTailContent]);

  useEffect(() => {
    if (!autoFollow || !viewportRef.current) return;
    viewportRef.current.scrollTop = viewportRef.current.scrollHeight;
  }, [lines, autoFollow]);

  const handleScroll = () => {
    const el = viewportRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (nearBottom !== autoFollow) setAutoFollow(nearBottom);
  };

  const loadEarlier = async () => {
    if (!selected || offset <= 0 || loadingContent) return;
    setLoadingContent(true);
    try {
      const chunk = 262144;
      const nextStart = Math.max(0, offset - chunk);
      const limit = offset - nextStart;
      const res = await api<LogContentResponse>('GET', `/api/logs/${encodeURIComponent(selected.id)}/content?offset=${nextStart}&limit=${limit}`);
      const parsed = parseRawText(res.text, seqRef.current);
      seqRef.current = parsed.nextSeq;
      setAutoFollow(false);
      setLines(prev => [...parsed.lines, ...prev].slice(0, MAX_VIEW_LINES + 2000));
      setOffset(res.offset);
      setHasMoreBefore(res.hasMoreBefore);
    } catch (e) {
      onError(String(e));
    } finally {
      setLoadingContent(false);
    }
  };

  const visibleLines = useMemo(() => {
    const kw = searchTerm.trim().toLowerCase();
    return lines.filter(l => {
      if (errOnly && l.stream !== 'ERR') return false;
      if (kw && !l.text.toLowerCase().includes(kw)) return false;
      return true;
    });
  }, [lines, errOnly, searchTerm]);

  const toolOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      if (!map.has(item.toolId)) map.set(item.toolId, item.toolLabel || item.toolId);
    }
    return [...map.entries()];
  }, [items]);

  const stopRun = async () => {
    if (!selected) return;
    setBusyAction(true);
    try {
      await api('POST', `/api/tasks/${encodeURIComponent(selected.taskId)}/cancel`, {});
      onNotice('已发送停止请求，正在等待工具退出…');
      await loadList(true);
    } catch (e) {
      onError(String(e));
    } finally {
      setBusyAction(false);
    }
  };

  const rerun = async () => {
    if (!selected?.rerun) return;
    setBusyAction(true);
    try {
      const receipt = await api<{ taskId?: string; logId?: string }>('POST', selected.rerun.route, selected.rerun.body);
      const nextId = receipt.logId || receipt.taskId;
      onNotice(`已按原参数重新启动「${selected.toolLabel}」`);
      await loadList(true);
      if (nextId) {
        setSelectedId(nextId);
        onRerunStarted?.(nextId);
      }
    } catch (e) {
      onError(String(e));
    } finally {
      setBusyAction(false);
    }
  };

  const togglePin = async () => {
    if (!selected) return;
    try {
      const updated = await api<LogRunMeta>('POST', `/api/logs/${encodeURIComponent(selected.id)}/pin`, { pinned: !selected.pinned });
      setItems(prev => prev.map(i => (i.id === updated.id ? updated : i)));
      onNotice(updated.pinned ? '已标星固定，不会参与自动清理' : '已取消星标固定');
    } catch (e) {
      onError(String(e));
    }
  };

  const openFile = async (mode: 'file' | 'dir', artifactPath?: string) => {
    if (!selected) return;
    try {
      await api('POST', `/api/logs/${encodeURIComponent(selected.id)}/open`, { mode, ...(artifactPath ? { artifactPath } : {}) });
    } catch (e) {
      onError(String(e));
    }
  };

  const deleteLog = async () => {
    if (!selected) return;
    try {
      await api('DELETE', `/api/logs/${encodeURIComponent(selected.id)}`, {});
      onNotice('已删除该条日志记录');
      const remaining = items.filter(i => i.id !== selected.id);
      setItems(remaining);
      setSelectedId(remaining[0]?.id ?? '');
    } catch (e) {
      onError(String(e));
    }
  };

  const copyVisible = async () => {
    try {
      const text = visibleLines.map(l => (l.time ? `[${l.time}][${l.stream}] ${l.text}` : l.text)).join('\n');
      await navigator.clipboard.writeText(text);
      onNotice(`已复制 ${visibleLines.length} 行日志`);
    } catch (e) {
      onError(String(e));
    }
  };

  const isRunning = selected?.state === 'working' || selected?.state === 'queued';
  const shownBytes = liveBytes ?? selected?.bytes ?? 0;
  const shownLines = liveTotalLines ?? selected?.lines ?? 0;
  const shownTruncated = liveTruncated || Boolean(selected?.truncated);

  return (
    <div className="logs-workbench">
      <div className="logs-topbar">
        <div className="logs-filters" role="group" aria-label="日志状态筛选">
          {([['', '全部'], ['working', '运行中'], ['failed', '仅失败'], ['pinned', '已标星']] as const).map(([val, label]) => (
            <button key={val || 'all'} type="button" className={stateFilter === val ? 'selected' : ''} onClick={() => setStateFilter(val)}>
              {label}
            </button>
          ))}
        </div>
        <select aria-label="按工具筛选日志" value={toolFilter} onChange={e => setToolFilter(e.target.value)}>
          <option value="">全部工具</option>
          {toolOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <div className="search logs-search">
          <Search size={16} />
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索工具、目标工程或摘要…" aria-label="搜索运行日志" />
        </div>
        <div className="logs-topbar-actions">
          {stats && <span className="muted logs-quota">{stats.totalCount} 条 · {formatBytes(stats.totalBytes)}</span>}
          <Button size="sm" variant="ghost" title="刷新列表" onClick={() => void loadList()} disabled={loadingList}>
            <RefreshCw size={14} className={loadingList ? 'spin' : undefined} />
          </Button>
          <Button size="sm" variant="ghost" disabled={!canOpenDir} title={canOpenDir ? '打开日志目录' : openDirDisabledTitle} onClick={() => void api('POST', '/api/logs/open-dir', {}).catch(e => onError(String(e)))}>
            <FolderOpen size={14} />日志目录
          </Button>
          <Button size="sm" variant="ghost" onClick={onOpenSettings}>清理策略</Button>
        </div>
      </div>

      <div className="logs-split">
        <aside className="logs-list" aria-label="工具运行列表">
          {!items.length && (
            <div className="empty logs-empty-list">
              <FileText size={26} />
              <p>尚无命令工具运行日志</p>
              <small>执行命令行工具（如 SVN / Git / 构建 / 工作副本准备）后，输出会自动捕获并集中保存在这里。</small>
            </div>
          )}
          {items.map(item => {
            const running = item.state === 'working' || item.state === 'queued';
            return (
              <button
                key={item.id}
                type="button"
                className={`log-run-item${item.id === selectedId ? ' selected' : ''}`}
                onClick={() => setSelectedId(item.id)}
              >
                <div className="log-run-head">
                  <strong title={item.toolLabel}>{item.toolLabel || item.toolId}</strong>
                  <span className={`badge ${item.state}`}>
                    {running && <Loader2 size={10} className="spin" />}
                    {stateLabel[item.state] ?? item.state}
                  </span>
                </div>
                <div className="log-run-meta">
                  <span title={item.targetPath || item.target}>{item.target || '独立运行'}</span>
                  <span>
                    {item.pinned && <Pin size={11} className="inline-pin" aria-label="已标星" />}
                    {running ? '运行中…' : formatDuration(item.durationMs)}
                  </span>
                </div>
                <div className="log-run-foot">
                  <small>{new Date(item.startedAt).toLocaleString()}</small>
                  <small>
                    {item.exitCode != null ? `exit ${item.exitCode} · ` : ''}
                    {formatBytes(item.bytes)}
                  </small>
                </div>
              </button>
            );
          })}
        </aside>

        <section className="logs-viewer" aria-label="日志内容区">
          {!selected ? (
            <div className="empty">
              <FileText size={32} />
              <h2>选择左侧运行记录查看日志</h2>
              <p>命令行工具默认静默运行并实时流式落盘，不再弹出零散黑窗。</p>
            </div>
          ) : (
            <>
              <div className="log-viewer-head">
                <div className="log-viewer-title">
                  <div className="log-viewer-title-row">
                    <h2>{selected.toolLabel || selected.toolId}</h2>
                    <span className={`badge ${selected.state}`}>{stateLabel[selected.state] ?? selected.state}</span>
                    {selected.exitCode != null && <span className="muted">退出码 {selected.exitCode}</span>}
                    <span className="muted">耗时 {formatDuration(selected.durationMs)}</span>
                    <span className="muted">{shownLines.toLocaleString()} 行 · {formatBytes(shownBytes)}</span>
                  </div>
                  <div className="log-viewer-sub">
                    <span>目标：{selected.target || '独立运行'}{selected.targetPath ? ` (${selected.targetPath})` : ''}</span>
                  </div>
                  {selected.command && <code className="log-viewer-cmd" title={selected.command}>{selected.command}</code>}
                  {!!selected.artifacts?.length && (
                    <div className="log-artifacts">
                      {selected.artifacts.map(art => (
                        <Button key={art.path} size="sm" variant="ghost" disabled={!canOpenDir} title={canOpenDir ? `打开 ${art.label}` : openDirDisabledTitle} onClick={() => void openFile('file', art.path)}>
                          <ExternalLink size={12} />打开{art.label}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
                <div className="log-viewer-actions">
                  {isRunning ? (
                    <Button size="sm" variant="destructive" disabled={busyAction} onClick={() => void stopRun()}>
                      <Square size={12} />停止
                    </Button>
                  ) : (
                    selected.rerun && (
                      <Button size="sm" variant="default" disabled={busyAction} onClick={() => void rerun()}>
                        <Play size={12} />原参数重跑
                      </Button>
                    )
                  )}
                  <Button size="sm" variant={selected.pinned ? 'default' : 'ghost'} onClick={() => void togglePin()} title={selected.pinned ? '取消星标固定' : '标星固定（免受自动清理）'}>
                    <Pin size={13} />{selected.pinned ? '已标星' : '标星'}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void copyVisible()} title="复制当前显示的日志">
                    <Copy size={13} />复制
                  </Button>
                  <Button size="sm" variant="ghost" disabled={!canOpenDir} onClick={() => void openFile('file')} title={canOpenDir ? '用系统默认编辑器打开原始日志文件' : openDirDisabledTitle}>
                    <ExternalLink size={13} />原文件
                  </Button>
                  <Button size="sm" variant="ghost" disabled={!canOpenDir} onClick={() => void openFile('dir')} title={canOpenDir ? '在资源管理器中定位日志文件' : openDirDisabledTitle}>
                    <FolderOpen size={13} />目录
                  </Button>
                  {!isRunning && !selected.pinned && (
                    <Button size="sm" variant="ghost" onClick={() => void deleteLog()} title="删除此日志">
                      <Trash2 size={13} />
                    </Button>
                  )}
                </div>
              </div>

              <div className="log-viewer-toolbar">
                <label className="check-row">
                  <input type="checkbox" checked={errOnly} onChange={e => setErrOnly(e.target.checked)} />
                  仅看错误 (ERR)
                </label>
                <div className="search log-inner-search">
                  <Search size={14} />
                  <input value={searchTerm} onChange={e => setSearchTerm(e.target.value)} placeholder="在当前日志中筛选关键词…" aria-label="日志页内搜索" />
                </div>
                <small className="muted">显示 {visibleLines.length} / {lines.length} 行</small>
                <div className="log-toolbar-right">
                  {hasMoreBefore && (
                    <Button size="sm" variant="ghost" disabled={loadingContent} onClick={() => void loadEarlier()}>
                      加载更早日志
                    </Button>
                  )}
                  {!autoFollow && (
                    <Button size="sm" variant="ghost" onClick={() => { setAutoFollow(true); if (viewportRef.current) viewportRef.current.scrollTop = viewportRef.current.scrollHeight; }}>
                      <ArrowDownToLine size={13} />回到底部
                    </Button>
                  )}
                </div>
              </div>

              {(shownTruncated || liveDropped > 0 || trimmedCount > 0 || selected.droppedDiskLines > 0) && (
                <div className="log-viewer-banner" role="status">
                  <AlertTriangle size={14} />
                  <span>
                    {shownTruncated && '已达单文件容量上限，超出部分未继续落盘以保障工具运行效率。'}
                    {selected.droppedDiskLines > 0 && ` 极高吞吐期间跳过了 ${selected.droppedDiskLines.toLocaleString()} 行落盘以防阻塞工具。`}
                    {liveDropped > 0 && ` 实时输出极快，界面已自动合并略过 ${liveDropped.toLocaleString()} 行刷屏（完整内容已顺序写入原文件）。`}
                    {trimmedCount > 0 && ` 界面保留最新 ${MAX_VIEW_LINES} 行以保持流畅，可点「加载更早日志」或「原文件」查看全部。`}
                  </span>
                </div>
              )}

              <div ref={viewportRef} className="log-stream" onScroll={handleScroll}>
                {loadingContent && !lines.length && <p className="muted"><Loader2 size={14} className="spin" /> 正在读取日志…</p>}
                {!loadingContent && !visibleLines.length && <p className="muted">暂无匹配的日志行。</p>}
                {visibleLines.map(line => (
                  <div key={line.id} className={`log-line ${line.stream.toLowerCase()}`}>
                    {line.time && <span className="log-ts">{line.time}</span>}
                    {line.stream !== 'META' && <span className={`log-tag ${line.stream.toLowerCase()}`}>{line.stream}</span>}
                    <span className="log-text">{line.text}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

export function LogsSettings({
  draft,
  setDraft,
  onNotice,
  onError,
  capabilities,
}: {
  draft: Settings;
  setDraft: (s: Settings) => void;
  onNotice: (text: string) => void;
  onError: (text: string) => void;
  capabilities?: NodeCapabilities;
}) {
  const canOpenDir = capabilities ? capabilities.openDirectory : true;
  const cfg: LogsConfig = { ...LOGS_DEFAULTS, ...(draft.logs ?? {}) };
  const [stats, setStats] = useState<LogsStats | null>(null);
  const [cleaning, setCleaning] = useState(false);

  const loadStats = useCallback(async () => {
    try {
      const res = await api<LogListResponse>('GET', '/api/logs?limit=1');
      setStats(res.stats);
    } catch (e) {
      onError(String(e));
    }
  }, [onError]);

  useEffect(() => { void loadStats(); }, [loadStats]);

  const patch = (p: Partial<LogsConfig>) => setDraft({ ...draft, logs: { ...cfg, ...p } });

  const runCleanup = async () => {
    setCleaning(true);
    try {
      const res = await api<LogsCleanupStats>('POST', '/api/logs/cleanup', {});
      onNotice(res.removedCount > 0 ? `已清理 ${res.removedCount} 份旧日志，释放 ${formatBytes(res.freedBytes)}` : '没有需要清理的过期或超限日志');
      await loadStats();
    } catch (e) {
      onError(String(e));
    } finally {
      setCleaning(false);
    }
  };

  return (
    <>
      <div className="settings-card">
        <h2>当前日志存储</h2>
        <p>{stats ? <>目录：<code>{stats.dir}</code><br />共 {stats.totalCount} 份日志（含 {stats.pinnedCount} 份标星固定），已占用 {formatBytes(stats.totalBytes)}</> : '正在读取统计…'}</p>
        <div className="edit-actions">
          <Button size="sm" disabled={!canOpenDir} title={canOpenDir ? '打开日志目录' : '当前无头/远程节点不支持在桌面打开目录'} onClick={() => void api('POST', '/api/logs/open-dir', {}).catch(e => onError(String(e)))}>
            <FolderOpen size={14} />打开日志目录
          </Button>
          <Button size="sm" variant="default" disabled={cleaning} onClick={() => void runCleanup()}>
            {cleaning ? <Loader2 size={14} className="spin" /> : <CheckCircle2 size={14} />}立即清理过期日志
          </Button>
        </div>
      </div>

      <div className="field">
        <span>自定义日志目录</span>
        <input value={cfg.dir} onChange={e => patch({ dir: e.target.value })} placeholder="留空使用默认软件数据目录下的 logs 文件夹" spellCheck={false} />
        <small>需填写绝对路径（例如 D:/Logs/FiLauncher）；修改并保存设置后，新产生的日志会按 YYYY-MM-DD 子目录集中写入该路径。</small>
      </div>
      <div className="field">
        <span>自动保留天数（1–365 天）</span>
        <input type="number" min={1} max={365} value={cfg.retentionDays} onChange={e => patch({ retentionDays: Math.max(1, Math.min(365, Number(e.target.value) || LOGS_DEFAULTS.retentionDays)) })} />
        <small>默认 14 天。超过保留天数的日志会被后台定期自动清理；正在运行和已标星固定的日志永久豁免。</small>
      </div>
      <div className="field">
        <span>总容量上限（MB，20–51200）</span>
        <input type="number" min={20} max={51200} value={cfg.maxTotalMb} onChange={e => patch({ maxTotalMb: Math.max(20, Math.min(51200, Number(e.target.value) || LOGS_DEFAULTS.maxTotalMb)) })} />
        <small>默认 500 MB。超过上限时按时间从最旧记录开始回收至 80% 水位，避免频繁清理。</small>
      </div>
      <div className="field">
        <span>单次运行单文件上限（MB，1–2048）</span>
        <input type="number" min={1} max={2048} value={cfg.maxFileMb} onChange={e => patch({ maxFileMb: Math.max(1, Math.min(2048, Number(e.target.value) || LOGS_DEFAULTS.maxFileMb)) })} />
        <small>默认 50 MB。遇到百万行输出（如全量 SVN 更新或死循环脚本）达到上限后自动停止继续写盘并高速排空管道，绝不反压拖慢工具本身。</small>
      </div>

      <div className="info-box">
        性能保护机制：命令行工具（受管日志流模式）采用子进程直连管道 + 256KB 大缓冲批量写盘 + 前端 100ms 节流滑窗渲染，避免逐行写盘或刷屏拖慢 SVN/构建速度。启动时与每 6 小时自动执行一次轻量清理。
      </div>
    </>
  );
}
