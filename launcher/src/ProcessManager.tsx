import { useEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { AlertTriangle, ChevronDown, ChevronRight, FileLock2, Loader2, RefreshCw, RotateCw, Skull, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { api, projectLabel, type LockConflict, type Project, type RelatedProcess } from './lib/api';

function createdText(ms: number): string {
  if (!ms) return '未知';
  return new Date(ms).toLocaleString();
}

function cleanDisplayPath(raw: string): string {
  const s = (raw || '').trim();
  if (/^\\\\\?\\UNC\\/i.test(s)) return `\\\\${s.slice(8)}`;
  if (/^\/\/\?\/UNC\//i.test(s)) return `//${s.slice(8)}`;
  if (s.startsWith('\\\\?\\')) return s.slice(4);
  if (s.startsWith('//?/')) return s.slice(4);
  return s;
}

function sourceBadges(r: RelatedProcess): Array<{ cls: string; text: string }> {
  const appText = r.appLabel || r.appId;
  if (r.source === 'file-handle') {
    return appText
      ? [{ cls: 'info', text: appText }, { cls: 'blocked', text: '持有文件句柄' }]
      : [{ cls: 'blocked', text: '持有文件句柄' }];
  }
  if (r.source === 'tracked') {
    return [{ cls: 'info', text: appText || '实时占用' }];
  }
  if (r.source === 'directory') {
    return appText
      ? [{ cls: 'info', text: appText }, { cls: 'blocked', text: '目录占锁' }]
      : [{ cls: 'blocked', text: '目录占锁' }];
  }
  if (r.source === 'external') {
    return [{ cls: 'warn', text: appText || '外部占用' }];
  }
  return [{ cls: 'info', text: appText || r.reason }];
}

function mergeConflictProcesses(base: RelatedProcess[], conflict?: LockConflict | null): RelatedProcess[] {
  if (!conflict?.lockedProcesses?.length) return base;
  const out = base.map(r => ({ ...r }));
  for (const cp of conflict.lockedProcesses) {
    if (!cp.pid) continue;
    const hit = out.find(r => r.pid === cp.pid);
    if (hit) {
      if (cp.source === 'file-handle' && hit.source !== 'file-handle') {
        hit.source = 'file-handle';
        hit.reason = hit.reason ? `持有被锁文件句柄（${hit.reason}）` : (cp.reason || '持有被锁文件句柄');
      }
      if (!hit.appId && cp.appId) hit.appId = cp.appId;
      if (!hit.appLabel && cp.appLabel) hit.appLabel = cp.appLabel;
      if (!hit.rootPid && cp.rootPid) hit.rootPid = cp.rootPid;
      if (hit.isChild === undefined && cp.isChild !== undefined) hit.isChild = cp.isChild;
    } else {
      out.unshift({
        pid: cp.pid,
        ppid: cp.ppid,
        rootPid: cp.rootPid,
        name: cp.name || `PID ${cp.pid}`,
        exe: cp.exe ?? null,
        cmd: cp.cmd ?? null,
        created: cp.created ?? 0,
        appId: cp.appId ?? '',
        appLabel: cp.appLabel,
        reason: cp.reason || (cp.source === 'file-handle' ? '持有被锁文件句柄' : '冲突进程'),
        source: cp.source ?? 'directory',
        isChild: cp.isChild,
        childCount: cp.childCount,
        protected: cp.protected,
      });
    }
  }
  return out;
}

type ProcessGroup = {
  key: string;
  root: RelatedProcess | null;
  label: string;
  children: RelatedProcess[];
  allRows: RelatedProcess[];
  selectablePids: number[];
};

function buildGroups(rows: RelatedProcess[]): ProcessGroup[] {
  const byPid = new Map<number, RelatedProcess>();
  for (const r of rows) byPid.set(r.pid, r);

  const childrenByRoot = new Map<number, RelatedProcess[]>();
  const topLevel: RelatedProcess[] = [];

  for (const r of rows) {
    if (r.rootPid && r.rootPid !== r.pid && byPid.has(r.rootPid)) {
      const list = childrenByRoot.get(r.rootPid) ?? [];
      list.push(r);
      childrenByRoot.set(r.rootPid, list);
    } else {
      topLevel.push(r);
    }
  }

  // 把没有父进程的同名孤儿非 tracked 进程（如父进程已退出的多个 UnityShaderCompiler.exe）折成虚拟组
  const orphanBuckets = new Map<string, RelatedProcess[]>();
  for (const r of topLevel) {
    const kids = childrenByRoot.get(r.pid);
    if ((kids && kids.length > 0) || r.source === 'tracked') continue;
    const key = (r.name || '').trim().toLowerCase();
    if (!key) continue;
    const bucket = orphanBuckets.get(key) ?? [];
    bucket.push(r);
    orphanBuckets.set(key, bucket);
  }

  const emittedOrphans = new Set<string>();
  const groups: ProcessGroup[] = [];

  for (const r of topLevel) {
    const kids = childrenByRoot.get(r.pid) ?? [];
    if (kids.length > 0 || r.source === 'tracked') {
      const allRows = [r, ...kids];
      groups.push({
        key: `root:${r.pid}`,
        root: r,
        label: r.appLabel || r.name || `PID ${r.pid}`,
        children: kids,
        allRows,
        selectablePids: allRows.filter(x => !x.protected).map(x => x.pid),
      });
      continue;
    }
    const nameKey = (r.name || '').trim().toLowerCase();
    const bucket = nameKey ? orphanBuckets.get(nameKey) : undefined;
    if (bucket && bucket.length >= 3) {
      if (emittedOrphans.has(nameKey)) continue;
      emittedOrphans.add(nameKey);
      groups.push({
        key: `orphan:${nameKey}`,
        root: null,
        label: r.name || nameKey,
        children: bucket,
        allRows: bucket,
        selectablePids: bucket.filter(x => !x.protected).map(x => x.pid),
      });
      continue;
    }
    groups.push({
      key: `root:${r.pid}`,
      root: r,
      label: r.appLabel || r.name || `PID ${r.pid}`,
      children: [],
      allRows: [r],
      selectablePids: r.protected ? [] : [r.pid],
    });
  }

  return groups;
}

function IndeterminateCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  onChange: () => void;
  ariaLabel?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
    />
  );
}

const CMD_CLAMP_THRESHOLD = 110;

function CmdLine({ text, expanded, onToggle }: { text: string; expanded: boolean; onToggle: () => void }) {
  if (!text) return null;
  const isLong = text.length > CMD_CLAMP_THRESHOLD;
  return (
    <div className="process-cmd-wrap">
      <span className={`process-cmd${expanded ? ' expanded' : ''}`} title={text}>{text}</span>
      {isLong && (
        <button
          type="button"
          className="process-cmd-toggle"
          onClick={e => { e.preventDefault(); e.stopPropagation(); onToggle(); }}
        >
          {expanded ? '收起命令' : '展开命令'}
        </button>
      )}
    </div>
  );
}

/** 通用「关联进程 / 锁冲突处理」面板：
 *  - 统一数据源：后端复用 `occupancy::observe_card` + `RmGetList` 精确句柄反查 + 父子进程树归组；
 *  - 常规模式：列出关联进程树与目录外部进程，勾选后二次确认强杀；
 *  - 锁冲突模式（传入 conflict）：置顶展示清理前缀后的被锁文件清单，预勾选占锁进程组，
 *    支持通过 POST /api/tasks/{id}/resolve-lock 原子执行「结束占锁进程并自动解锁续跑」。 */
export function ProcessManager({
  project, conflict, taskId, canRetry, failedStepIndex, onClose, onChanged, onRetried,
}: {
  project: Project;
  conflict?: LockConflict | null;
  taskId?: string;
  canRetry?: boolean;
  failedStepIndex?: number | null;
  onClose: () => void;
  onChanged?: () => void;
  onRetried?: (retriedTaskId?: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const [rows, setRows] = useState<RelatedProcess[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const [killing, setKilling] = useState(false);
  const [error, setError] = useState('');
  const [confirmMode, setConfirmMode] = useState<'' | 'kill' | 'kill-retry'>('');
  const [retryFromStart, setRetryFromStart] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [expandedCmds, setExpandedCmds] = useState<Set<number>>(() => new Set());
  const canResumeStep = typeof failedStepIndex === 'number' && failedStepIndex > 0;

  const groups = useMemo(() => buildGroups(rows), [rows]);
  const allSelectablePids = useMemo(() => rows.filter(r => !r.protected).map(r => r.pid), [rows]);
  const conflictMatchedPids = useMemo(() => {
    if (!conflict) return new Set<number>();
    const cpSet = new Set((conflict.lockedProcesses ?? []).map(p => p.pid));
    const matched = new Set<number>();
    for (const r of rows) {
      if (r.protected) continue;
      if (r.source === 'file-handle' || cpSet.has(r.pid)) {
        matched.add(r.pid);
      }
    }
    return matched;
  }, [rows, conflict]);

  const computePreselection = (merged: RelatedProcess[]): number[] => {
    if (!conflict) return [];
    const conflictPids = new Set((conflict.lockedProcesses ?? []).map(p => p.pid));
    const directHits = new Set<number>();
    for (const r of merged) {
      if (r.protected) continue;
      if (r.source === 'file-handle' || conflictPids.has(r.pid)) {
        directHits.add(r.pid);
      }
    }
    if (directHits.size > 0) {
      const grouped = buildGroups(merged);
      const out = new Set<number>(directHits);
      for (const g of grouped) {
        if (g.root && directHits.has(g.root.pid)) {
          for (const pid of g.selectablePids) out.add(pid);
        }
      }
      return Array.from(out);
    }
    return merged
      .filter(r => !r.protected && (r.source === 'tracked' || r.source === 'directory' || r.source === 'file-handle'))
      .map(r => r.pid);
  };

  const load = async (preselectConflict = false) => {
    setLoading(true);
    setError('');
    try {
      const result = await api<{ processes: RelatedProcess[] }>('GET', `/api/projects/${project.id}/processes`);
      const merged = mergeConflictProcesses(result.processes ?? [], conflict);
      setRows(merged);
      if (preselectConflict && conflict) {
        setSelected(computePreselection(merged));
      } else {
        setSelected(prev => prev.filter(pid => merged.some(r => r.pid === pid && !r.protected)));
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(true); }, [project.id, taskId, conflict?.summary]);

  const close = () => { setOpen(false); onClose(); };

  const executeKill = async (retry: boolean, fromStart = false) => {
    setKilling(true);
    setError('');
    try {
      if (retry && taskId) {
        const result = await api<{ ok: boolean; killed: number[]; retriedTaskId?: string }>(
          'POST',
          `/api/tasks/${encodeURIComponent(taskId)}/resolve-lock`,
          { pids: selected, retry: true, ...(fromStart ? { fromStart: true } : {}) },
        );
        setConfirmMode('');
        setSelected([]);
        onChanged?.();
        close();
        onRetried?.(result.retriedTaskId);
        return;
      }
      const result = await api<{ ok: boolean; killed: number[] }>('POST', `/api/projects/${project.id}/processes`, { pids: selected });
      setConfirmMode('');
      setSelected([]);
      await load(false);
      onChanged?.();
      if (!result.killed?.length) setError('没有进程被结束，可能已经自行退出');
    } catch (e) {
      setError(String(e));
      setConfirmMode('');
    } finally {
      setKilling(false);
    }
  };

  const togglePid = (pid: number) => setSelected(prev => (prev.includes(pid) ? prev.filter(x => x !== pid) : [...prev, pid]));
  const toggleGroupSelection = (pids: number[]) => {
    if (!pids.length) return;
    setSelected(prev => {
      const prevSet = new Set(prev);
      const allIn = pids.every(pid => prevSet.has(pid));
      if (allIn) {
        const drop = new Set(pids);
        return prev.filter(pid => !drop.has(pid));
      }
      const next = new Set(prev);
      for (const pid of pids) next.add(pid);
      return Array.from(next);
    });
  };
  const toggleGroupExpanded = (key: string) => {
    setExpandedGroups(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const toggleCmdExpanded = (pid: number) => {
    setExpandedCmds(prev => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid);
      else next.add(pid);
      return next;
    });
  };

  const selectAll = () => setSelected(allSelectablePids);
  const clearAll = () => setSelected([]);
  const selectConflictOnly = () => setSelected(computePreselection(rows));

  const showRetryAction = Boolean(conflict && taskId && canRetry);
  const showConflictOnlyBtn = Boolean(
    conflict && conflictMatchedPids.size > 0 && conflictMatchedPids.size < allSelectablePids.length,
  );
  const hasCollapsedGroups = groups.some(g => g.children.length >= 2);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  return (
    <Dialog.Root open={open} onOpenChange={v => { if (!v) close(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="generation-backdrop" />
        <Dialog.Popup className="generation-dialog process-dialog">
          <div className="panel-title">
            <Dialog.Title>{conflict ? `处理锁冲突 · ${projectLabel(project)}` : `关联进程 · ${projectLabel(project)}`}</Dialog.Title>
            <Dialog.Close render={<Button size="icon" variant="ghost" aria-label="关闭" />}><X size={16} /></Dialog.Close>
          </div>
          <Dialog.Description>
            {conflict
              ? (conflict.phase === 'preflight'
                ? `前置检查拦截了「${conflict.toolLabel || conflict.toolId}」。已复用声明式实时占用观测并预选占锁进程，确认保存工作后可一键结束并重试。`
                : `「${conflict.toolLabel || conflict.toolId}」在执行中遇到文件锁冲突。已复用实时占用观测与句柄反查定位进程树，结束后重试将自动解锁续传。`)
              : '与卡片按钮占用亮灯同源：列出声明式观测到的工具进程树与目录外部进程。勾选组将同时选中根进程与其全部子进程；强杀不可恢复，请先确认保存好工作。'}
          </Dialog.Description>

          {conflict && (
            <div className="lock-conflict-box" role="status">
              <div className="lock-conflict-head">
                <FileLock2 size={14} />
                <strong>{conflict.phase === 'preflight' ? '事前拦截（Preflight）' : '运行时文件锁（Reactive）'}</strong>
                {conflict.needsRecovery && <span className="badge info">重试自动解锁</span>}
                {canResumeStep && <span className="badge info">从第 {failedStepIndex + 1} 步续跑</span>}
              </div>
              {conflict.lockedFiles.length > 0 && (
                <div className="lock-conflict-files">
                  <small>被锁文件：</small>
                  {conflict.lockedFiles.map(f => {
                    const cleaned = cleanDisplayPath(f);
                    return <code key={f} title={cleaned}>{cleaned}</code>;
                  })}
                </div>
              )}
            </div>
          )}

          {error && <div role="alert" className="error-box">{error}</div>}
          {confirmMode && (
            <div className="inline-menu release-confirm">
              <strong>
                <AlertTriangle size={13} />
                {confirmMode === 'kill-retry'
                  ? ` 确认强杀 ${selected.length} 个进程并${canResumeStep && !retryFromStart ? `从第 ${failedStepIndex + 1} 步续跑` : '重试'}「${conflict?.toolLabel || '工具'}」？`
                  : ` 确认强杀 ${selected.length} 个进程？`}
              </strong>
              <small>
                {(() => {
                  const chosen = rows.filter(r => selectedSet.has(r.pid));
                  const preview = chosen.slice(0, 10).map(r => `${r.name} #${r.pid}`).join('、');
                  const extra = chosen.length > 10 ? ` 等 ${chosen.length} 个进程` : '';
                  return `${preview}${extra}。`;
                })()}
                taskkill /F 不可恢复，进程内未保存的内容会丢失。
                {confirmMode === 'kill-retry'
                  ? (canResumeStep && !retryFromStart
                    ? ` 进程退出并释放句柄后将自动解锁并跳过前 ${failedStepIndex} 步原地续跑。`
                    : ' 进程退出并释放句柄后将自动带解锁标记重试。')
                  : ''}
              </small>
              <div>
                <Button size="sm" disabled={killing} onClick={() => void executeKill(confirmMode === 'kill-retry', retryFromStart)}>
                  {killing && <Loader2 size={13} className="spin" />}
                  {confirmMode === 'kill-retry' ? (canResumeStep && !retryFromStart ? `确认结束并续跑第 ${failedStepIndex + 1} 步` : '确认结束并重试') : '确认强杀'}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmMode('')}>取消</Button>
              </div>
            </div>
          )}

          {!loading && rows.length > 0 && (
            <div className="process-toolbar">
              <div className="process-toolbar-left">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={killing || allSelectablePids.length === 0 || allSelectablePids.every(pid => selectedSet.has(pid))}
                  onClick={selectAll}
                >
                  全选
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={killing || selected.length === 0}
                  onClick={clearAll}
                >
                  取消全选
                </Button>
                {showConflictOnlyBtn && (
                  <Button size="sm" variant="ghost" disabled={killing} onClick={selectConflictOnly}>
                    仅选占锁
                  </Button>
                )}
              </div>
              <div className="process-toolbar-right">
                <span className="process-count">已选 {selected.length} / {rows.length}</span>
                {hasCollapsedGroups && <span className="process-group-stat">{groups.length} 组</span>}
                <Button size="sm" variant="ghost" disabled={loading || killing} onClick={() => void load(false)}>
                  <RefreshCw size={13} />刷新
                </Button>
              </div>
            </div>
          )}

          <div className="process-list">
            {loading
              ? <div className="process-empty"><Loader2 size={14} className="spin" />正在读取进程…</div>
              : !rows.length
                ? (
                  <div className="process-empty">
                    <span>当前没有关联进程，占用跟踪刷新后按钮状态会自行恢复。{showRetryAction ? ' 若刚才为瞬时锁冲突，可直接点击下方「解锁并重试」。' : ''}</span>
                    <Button size="sm" variant="ghost" disabled={killing} onClick={() => void load(false)}>
                      <RefreshCw size={13} />刷新
                    </Button>
                  </div>
                )
                : groups.map(group => {
                  const selCount = group.selectablePids.filter(pid => selectedSet.has(pid)).length;
                  const allSel = group.selectablePids.length > 0 && selCount === group.selectablePids.length;
                  const partialSel = selCount > 0 && !allSel;
                  const collapsible = group.children.length >= 2;
                  const expanded = !collapsible || expandedGroups.has(group.key);
                  const root = group.root;
                  const firstChild = group.children[0];

                  if (!root) {
                    // 虚拟孤儿组（父进程已退出的同名子进程）
                    const hasHandle = group.children.some(c => c.source === 'file-handle');
                    const sampleCmd = firstChild?.cmd || firstChild?.exe || '';
                    return (
                      <div key={group.key} className={`process-group${selCount > 0 ? ' has-selected' : ''}`}>
                        <label className={`process-row process-group-head${allSel ? ' selected' : ''}`}>
                          <IndeterminateCheckbox
                            checked={allSel}
                            indeterminate={partialSel}
                            disabled={group.selectablePids.length === 0}
                            ariaLabel={`选择 ${group.label} 组`}
                            onChange={() => toggleGroupSelection(group.selectablePids)}
                          />
                          <div className="process-main">
                            <div className="process-header-line">
                              <strong className="process-title">{group.label}</strong>
                              <span className={`badge ${hasHandle ? 'blocked' : 'warn'}`}>{hasHandle ? '持有文件句柄' : '目录外部进程'}</span>
                              <span className="badge info">{group.children.length} 个孤儿进程</span>
                              <button
                                type="button"
                                className="process-expand-btn"
                                onClick={e => { e.preventDefault(); e.stopPropagation(); toggleGroupExpanded(group.key); }}
                              >
                                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                {expanded ? '收起子进程' : `展开 ${group.children.length} 个进程`}
                              </button>
                            </div>
                            <div className="process-sub-line">
                              <small>已选 {selCount} / {group.children.length} · 同名目录外部进程归组</small>
                            </div>
                            {!expanded && sampleCmd && (
                              <div className="process-cmd-wrap">
                                <span className="process-cmd" title={sampleCmd}>{sampleCmd}</span>
                              </div>
                            )}
                          </div>
                        </label>
                        {expanded && (
                          <div className="process-children">
                            {group.children.map(child => (
                              <label key={child.pid} className={`process-row process-child-row${selectedSet.has(child.pid) ? ' selected' : ''}`}>
                                <input
                                  type="checkbox"
                                  checked={selectedSet.has(child.pid)}
                                  disabled={child.protected}
                                  onChange={() => togglePid(child.pid)}
                                />
                                <div className="process-main">
                                  <div className="process-header-line">
                                    <strong className="process-title">{child.name}</strong>
                                    <code>#{child.pid}</code>
                                    {sourceBadges(child).map(b => <span key={b.text} className={`badge ${b.cls}`}>{b.text}</span>)}
                                    <small className="process-time">{child.reason} · {createdText(child.created)}</small>
                                  </div>
                                  <CmdLine
                                    text={child.cmd || child.exe || ''}
                                    expanded={expandedCmds.has(child.pid)}
                                    onToggle={() => toggleCmdExpanded(child.pid)}
                                  />
                                </div>
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  }

                  const badges = sourceBadges(root);
                  const isSingle = group.children.length === 0;
                  return (
                    <div key={group.key} className={`process-group${selCount > 0 ? ' has-selected' : ''}`}>
                      <label className={`process-row${allSel ? ' selected' : ''}`}>
                        <IndeterminateCheckbox
                          checked={allSel}
                          indeterminate={partialSel}
                          disabled={group.selectablePids.length === 0}
                          onChange={() => (isSingle ? togglePid(root.pid) : toggleGroupSelection(group.selectablePids))}
                        />
                        <div className="process-main">
                          <div className="process-header-line">
                            <strong className="process-title">{root.name}</strong>
                            <code>#{root.pid}</code>
                            {badges.map(b => <span key={b.text} className={`badge ${b.cls}`}>{b.text}</span>)}
                            {group.children.length > 0 && (
                              <span className="badge info">含 {group.children.length} 个子进程</span>
                            )}
                            {root.protected && <span className="badge blocked">受保护</span>}
                            <small className="process-time">{root.reason} · {createdText(root.created)}</small>
                            {collapsible && (
                              <button
                                type="button"
                                className="process-expand-btn"
                                onClick={e => { e.preventDefault(); e.stopPropagation(); toggleGroupExpanded(group.key); }}
                              >
                                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                {expanded ? '收起子进程' : `展开 ${group.children.length} 个子进程`}
                              </button>
                            )}
                          </div>
                          <CmdLine
                            text={root.cmd || root.exe || ''}
                            expanded={expandedCmds.has(root.pid)}
                            onToggle={() => toggleCmdExpanded(root.pid)}
                          />
                        </div>
                      </label>
                      {group.children.length > 0 && expanded && (
                        <div className="process-children">
                          {group.children.map(child => (
                            <label key={child.pid} className={`process-row process-child-row${selectedSet.has(child.pid) ? ' selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={selectedSet.has(child.pid)}
                                disabled={child.protected}
                                onChange={() => togglePid(child.pid)}
                              />
                              <div className="process-main">
                                <div className="process-header-line">
                                  <strong className="process-title">{child.name}</strong>
                                  <code>#{child.pid}</code>
                                  {sourceBadges(child).map(b => <span key={b.text} className={`badge ${b.cls}`}>{b.text}</span>)}
                                  {child.protected && <span className="badge blocked">受保护</span>}
                                  <small className="process-time">{child.reason} · {createdText(child.created)}</small>
                                </div>
                                <CmdLine
                                  text={child.cmd || child.exe || ''}
                                  expanded={expandedCmds.has(child.pid)}
                                  onToggle={() => toggleCmdExpanded(child.pid)}
                                />
                              </div>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
          </div>

          <div className="process-actions">
            {rows.length === 0 && <span className="process-count">已选 {selected.length} / {rows.length}</span>}
            {showRetryAction && (
              <Button
                size="sm"
                variant="default"
                disabled={loading || killing || Boolean(confirmMode)}
                onClick={() => {
                  setRetryFromStart(false);
                  if (selected.length > 0) setConfirmMode('kill-retry');
                  else void executeKill(true, false);
                }}
              >
                <RotateCw size={13} />
                {selected.length > 0
                  ? (canResumeStep ? `结束并续跑第 ${failedStepIndex + 1} 步` : '结束并重试')
                  : (canResumeStep ? `解锁并续跑第 ${failedStepIndex + 1} 步` : '解锁并重试')}
              </Button>
            )}
            {showRetryAction && canResumeStep && (
              <Button
                size="sm"
                variant="ghost"
                disabled={loading || killing || Boolean(confirmMode)}
                onClick={() => {
                  setRetryFromStart(true);
                  if (selected.length > 0) setConfirmMode('kill-retry');
                  else void executeKill(true, true);
                }}
              >
                从头重跑
              </Button>
            )}
            <Button size="sm" disabled={!selected.length || loading || killing || Boolean(confirmMode)} onClick={() => setConfirmMode('kill')}>
              <Skull size={13} />强杀
            </Button>
            <Button size="sm" variant="outline" onClick={close}>关闭当前窗口</Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
