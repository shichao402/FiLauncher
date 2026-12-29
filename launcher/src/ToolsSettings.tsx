import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight, Check, ChevronDown, ChevronRight, Code2, Copy,
  FolderGit2, Loader2, Plus, RefreshCw, Search, Settings2, Trash2, X,
} from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox } from './components/ui/combobox';
import { ToolConcurrencyPicker } from './ConcurrencySettings';
import { ParamDefsEditor } from './ParamDefsEditor';
import { ChainStepsEditor } from './ChainStepsEditor';
import { ChainFlowView } from './ChainFlowView';
import {
  aggregateChainMeta, api, autoTrack, concurrencyKeys, conflictProcessList,
  effectiveProjectTarget, effectiveRunMode, groupAppsByCategory, isChain,
  isInternal, isProvider, LOCK_POLICY_OPTIONS, mutexKeys, projectTargetLabel,
  TOOL_CATEGORIES, TOOL_DEP_OPTIONS, toolCategory, toolCategoryLabel, toolKind,
  toolKindLabel, trackExcludeArgList, TRACK_MODE_OPTIONS,
  type LockPolicy, type ParamHistory, type Profile, type ProjectTarget,
  type RunMode, type ScannedTool, type Settings, type ToolKind, type ToolSource,
  type ToolSourceSyncResult, type ToolSourceSyncSummary, type ToolSourceView,
  type TrackMode,
} from './lib/api';

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function toProfileFromScanned(t: ScannedTool): Profile {
  const kind = toolKind(t);
  const chain = kind === 'chain';
  const provider = kind === 'provider';
  const rm: RunMode = chain ? 'captured' : (t.runMode ?? 'captured');
  return {
    id: t.id,
    label: t.label || t.id,
    description: t.description || undefined,
    kind,
    internal: t.internal || undefined,
    readonly: t.readonly || undefined,
    exposeToAgent: t.exposeToAgent,
    agentDesc: t.agentDesc,
    category: t.category || 'general',
    projectTarget: t.projectTarget,
    deps: t.deps?.length ? t.deps : undefined,
    steps: chain ? (t.steps ?? []) : undefined,
    onError: t.onError,
    command: chain ? '' : t.command,
    params: chain ? '' : (t.params ?? ''),
    vars: t.vars,
    paramDefs: t.paramDefs,
    helper: provider || undefined,
    once: t.once,
    mutex: mutexKeys(t.mutex).length ? mutexKeys(t.mutex) : undefined,
    concurrency: concurrencyKeys(t.concurrency).length ? concurrencyKeys(t.concurrency) : undefined,
    conflictProcesses: conflictProcessList(t.conflictProcesses).length ? conflictProcessList(t.conflictProcesses) : undefined,
    lockPolicy: t.lockPolicy,
    timeoutSec: t.timeoutSec,
    track: chain ? '' : (t.track ?? ''),
    trackWindow: chain ? undefined : (t.trackWindow || undefined),
    trackMode: chain || provider ? undefined : (t.trackMode && t.trackMode !== 'auto' ? t.trackMode : undefined),
    trackExcludeArgs: chain ? undefined : (t.trackExcludeArgs?.length ? trackExcludeArgList(t.trackExcludeArgs) : undefined),
    runMode: rm,
    console: rm === 'terminal',
    cwd: t.cwd ?? '{projectRoot}',
    sourceDigest: t.sourceDigest || undefined,
  };
}

export function collectCascadeIds(rootIds: string[], catalog: Map<string, ScannedTool>): string[] {
  const order: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (!id || visited.has(id)) return;
    visited.add(id);
    const tool = catalog.get(id);
    if (!tool) return;
    for (const def of tool.paramDefs ?? []) {
      if (def.provider) visit(def.provider);
    }
    const visitOnError = (onErr?: ScannedTool['onError']) => {
      if (!onErr) return;
      for (const rule of Object.values(onErr)) {
        if (rule && typeof rule === 'object' && rule.action === 'recover' && rule.toolId) {
          visit(rule.toolId);
        }
      }
    };
    visitOnError(tool.onError);
    if (toolKind(tool) === 'chain') {
      for (const step of tool.steps ?? []) {
        const sid = typeof step === 'string' ? step : step.id;
        if (sid) visit(sid);
        if (typeof step !== 'string') visitOnError(step.onError);
      }
    }
    order.push(id);
  };
  for (const id of rootIds) visit(id);
  return order;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function uniqueSorted(list?: string | string[]): string[] {
  return [...new Set(Array.isArray(list) ? list : (list ? [list] : [])).values()]
    .map(s => String(s).trim())
    .filter(Boolean)
    .sort();
}

function canonicalProfileForCompare(p: Profile): Record<string, unknown> {
  const kind = toolKind(p);
  const chain = kind === 'chain';
  const provider = kind === 'provider';
  const rm = chain ? 'captured' : effectiveRunMode(p);
  const normVars = uniqueSorted(p.vars);
  const normDeps = uniqueSorted(p.deps).map(d => d.toLowerCase()).sort();
  const normMutex = uniqueSorted(mutexKeys(p.mutex));
  const normConc = uniqueSorted(concurrencyKeys(p.concurrency));
  const normConflict = uniqueSorted(conflictProcessList(p.conflictProcesses));
  const normExclude = chain ? [] : uniqueSorted(trackExcludeArgList(p.trackExcludeArgs));
  const normSteps = chain
    ? (p.steps ?? []).map(s => (typeof s === 'string' ? { id: s } : s))
    : undefined;
  return {
    id: p.id,
    label: (p.label ?? '').trim() || p.id,
    description: (p.description ?? '').trim() || undefined,
    kind,
    internal: p.internal ? true : undefined,
    readonly: p.readonly ? true : undefined,
    exposeToAgent: p.exposeToAgent ? true : undefined,
    agentDesc: (p.agentDesc ?? '').trim() || undefined,
    category: toolCategory(p),
    projectTarget: p.projectTarget || undefined,
    deps: normDeps.length ? normDeps : undefined,
    steps: normSteps,
    onError: p.onError && Object.keys(p.onError).length ? p.onError : undefined,
    command: chain ? '' : (p.command ?? '').trim(),
    params: chain ? '' : (p.params ?? '').trim(),
    vars: normVars.length ? normVars : undefined,
    paramDefs: p.paramDefs?.length ? p.paramDefs : undefined,
    once: p.once ? true : undefined,
    mutex: normMutex.length ? normMutex : undefined,
    concurrency: normConc.length ? normConc : undefined,
    conflictProcesses: normConflict.length ? normConflict : undefined,
    lockPolicy: p.lockPolicy && p.lockPolicy !== 'stop' ? p.lockPolicy : undefined,
    timeoutSec: p.timeoutSec ?? undefined,
    track: chain ? '' : (p.track ?? '').trim(),
    trackWindow: chain ? undefined : ((p.trackWindow ?? '').trim() || undefined),
    trackMode: chain || provider ? undefined : (p.trackMode && p.trackMode !== 'auto' ? p.trackMode : undefined),
    trackExcludeArgs: normExclude.length ? normExclude : undefined,
    runMode: rm,
    cwd: (p.cwd ?? '').trim() || '{projectRoot}',
  };
}

export function compareScannedTool(scanned: ScannedTool, existing?: Profile): 'new' | 'synced' | 'changed' {
  if (!existing) return 'new';
  const a = stableStringify(canonicalProfileForCompare(toProfileFromScanned(scanned)));
  const b = stableStringify(canonicalProfileForCompare(existing));
  return a === b ? 'synced' : 'changed';
}

export type SourceSyncStatus = 'new' | 'synced' | 'changed' | 'customized';

export function resolveSourceSyncStatus(scanned: ScannedTool, existing?: Profile): SourceSyncStatus {
  if (!existing) return 'new';
  if (compareScannedTool(scanned, existing) === 'synced') return 'synced';
  if (
    existing.sourceDigest
    && (scanned.sourceDigest === existing.sourceDigest || scanned.syncStatus === 'customized')
  ) {
    return 'customized';
  }
  return 'changed';
}

function CollapsibleSection({
  title,
  summary,
  open,
  onToggle,
  badgeTone,
  children,
}: {
  title: string;
  summary: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  badgeTone?: 'warn';
  children: React.ReactNode;
}) {
  return (
    <section className={`form-section${open ? ' open' : ''}${badgeTone === 'warn' ? ' warn' : ''}`} aria-label={title}>
      <button type="button" className="form-section-head" aria-expanded={open} onClick={onToggle}>
        <span className="form-section-title">
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <strong>{title}</strong>
        </span>
        <span className="form-section-summary">{summary}</span>
      </button>
      {open && <div className="form-section-body">{children}</div>}
    </section>
  );
}

type ToolKindFilter = 'all' | 'chain' | 'tool' | 'provider' | 'internal';
type SourceOriginFilter = 'all' | 'builtin' | 'remote';
type SourceStatusFilter = 'all' | 'new' | 'changed' | 'customized' | 'synced';
type SectionKey = 'params' | 'track' | 'scheduling' | 'visibility';

function formatTimeoutShort(sec: number): string {
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

export function ToolsSettings({
  draft,
  setDraft,
  paramHistory,
  onRemoveApp,
  onToolSourceSynced,
  onError,
  onNotice,
}: {
  draft: Settings;
  setDraft: (s: Settings) => void;
  paramHistory: ParamHistory;
  onRemoveApp: (id: string) => Promise<unknown>;
  onToolSourceSynced?: (sync?: ToolSourceSyncSummary) => Promise<Settings | undefined>;
  onError: (e: string) => void;
  onNotice: (t: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<'configured' | 'sources'>('configured');
  const [selectedId, setSelectedId] = useState(() => draft.apps[0]?.id ?? '');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // 已配置工具筛选
  const [configQuery, setConfigQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<ToolKindFilter>('all');

  // 折叠区展开态跨工具保留，方便批量查看同一区块
  const [openSections, setOpenSections] = useState<Record<SectionKey, boolean>>({
    params: false,
    track: false,
    scheduling: false,
    visibility: false,
  });
  const toggleSection = (key: SectionKey) =>
    setOpenSections(prev => ({ ...prev, [key]: !prev[key] }));

  // 工具源状态（挂载即加载，以便页签角标立即可见）
  const [sourceView, setSourceView] = useState<ToolSourceView | null>(null);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceSyncing, setSourceSyncing] = useState(false);
  const [sourceConfigOpen, setSourceConfigOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [sourceQuery, setSourceQuery] = useState('');
  const [sourceOrigin, setSourceOrigin] = useState<SourceOriginFilter>('all');
  const [sourceStatus, setSourceStatus] = useState<SourceStatusFilter>('all');
  const [sourceKind, setSourceKind] = useState<'all' | ToolKind>('all');
  const [expandedSourceKeys, setExpandedSourceKeys] = useState<Set<string>>(() => new Set());

  const loadSource = useCallback(() => {
    setSourceLoading(true);
    api<ToolSourceView>('GET', '/api/tool-source')
      .then(setSourceView)
      .catch(e => onError(String(e)))
      .finally(() => setSourceLoading(false));
  }, [onError]);

  useEffect(() => { loadSource(); }, [loadSource]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [selectedId]);

  // 选中项不存在时自动回落到第一项
  useEffect(() => {
    if (!draft.apps.length) {
      if (selectedId) setSelectedId('');
      return;
    }
    if (!draft.apps.some(a => a.id === selectedId)) {
      setSelectedId(draft.apps[0].id);
    }
  }, [draft.apps, selectedId]);

  const builtinTools = sourceView?.builtinTools ?? [];
  const remoteTools = sourceView?.tools ?? [];

  const sourceCatalog = useMemo(() => {
    const map = new Map<string, ScannedTool>();
    for (const t of builtinTools) map.set(t.id, t);
    for (const t of remoteTools) map.set(t.id, t);
    return map;
  }, [builtinTools, remoteTools]);

  const sourceCatalogProfiles = useMemo(
    () => [...sourceCatalog.values()].map(toProfileFromScanned),
    [sourceCatalog],
  );

  const existingById = useMemo(
    () => new Map(draft.apps.map(a => [a.id, a])),
    [draft.apps],
  );

  const allSourceEntries = useMemo(() => {
    const items: Array<{ key: string; origin: 'builtin' | 'remote'; tool: ScannedTool; status: SourceSyncStatus }> = [];
    for (const t of builtinTools) {
      items.push({ key: `builtin:${t.id}`, origin: 'builtin', tool: t, status: resolveSourceSyncStatus(t, existingById.get(t.id)) });
    }
    for (const t of remoteTools) {
      items.push({ key: `remote:${t.id}`, origin: 'remote', tool: t, status: resolveSourceSyncStatus(t, existingById.get(t.id)) });
    }
    return items;
  }, [builtinTools, remoteTools, existingById]);

  const changedCount = useMemo(
    () => allSourceEntries.filter(e => e.status === 'changed').length,
    [allSourceEntries],
  );
  const customizedCount = useMemo(
    () => allSourceEntries.filter(e => e.status === 'customized').length,
    [allSourceEntries],
  );

  // 已配置工具过滤
  const filteredApps = useMemo(() => {
    const tokens = configQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return draft.apps.filter(a => {
      if (kindFilter === 'chain' && !isChain(a)) return false;
      if (kindFilter === 'tool' && (isChain(a) || isProvider(a))) return false;
      if (kindFilter === 'provider' && !isProvider(a)) return false;
      if (kindFilter === 'internal' && !isInternal(a)) return false;
      if (!tokens.length) return true;
      const hay = `${a.id} ${a.label} ${a.description ?? ''} ${a.category ?? ''} ${toolCategoryLabel(a.category)}`.toLowerCase();
      return tokens.every(tok => hay.includes(tok));
    });
  }, [draft.apps, configQuery, kindFilter]);

  // 工具源过滤
  const filteredSourceEntries = useMemo(() => {
    const tokens = sourceQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return allSourceEntries.filter(entry => {
      if (sourceOrigin !== 'all' && entry.origin !== sourceOrigin) return false;
      if (sourceStatus !== 'all' && entry.status !== sourceStatus) return false;
      if (sourceKind !== 'all' && toolKind(entry.tool) !== sourceKind) return false;
      if (!tokens.length) return true;
      const t = entry.tool;
      const hay = `${t.id} ${t.label ?? ''} ${t.description ?? ''} ${t.category ?? ''} ${toolCategoryLabel(t.category)}`.toLowerCase();
      return tokens.every(tok => hay.includes(tok));
    });
  }, [allSourceEntries, sourceQuery, sourceOrigin, sourceStatus, sourceKind]);

  const profile = draft.apps.find(a => a.id === selectedId);
  const updateProfile = (patch: Partial<Profile>) => {
    if (!profile) return;
    setDraft({ ...draft, apps: draft.apps.map(a => (a.id === profile.id ? { ...a, ...patch } : a)) });
  };

  const addTool = () => {
    const id = `custom-${Date.now()}`;
    setConfigQuery('');
    if (kindFilter !== 'all' && kindFilter !== 'tool') setKindFilter('all');
    setDraft({
      ...draft,
      apps: [...draft.apps, { id, label: '新工具', kind: 'tool', category: 'general', command: '', params: '', track: '', console: false, cwd: '{projectRoot}' }],
    });
    setSelectedId(id);
  };

  const addChain = () => {
    const id = `chain-${Date.now().toString(36)}`;
    setConfigQuery('');
    if (kindFilter !== 'all' && kindFilter !== 'chain') setKindFilter('all');
    setDraft({
      ...draft,
      apps: [...draft.apps, { id, label: '新工具链', kind: 'chain', category: 'general', steps: [], command: '', params: '', track: '', runMode: 'captured', console: false, cwd: '{projectRoot}' }],
    });
    setSelectedId(id);
  };

  const copyId = (id: string) => {
    void navigator.clipboard?.writeText(id)
      .then(() => onNotice(`已复制工具 ID：${id}`))
      .catch(e => onError(String(e)));
  };

  const source = draft.toolSource ?? { url: '', keyPath: '', username: '' };
  const patchSource = (p: Partial<ToolSource>) => setDraft({ ...draft, toolSource: { ...source, ...p } });

  const syncSource = async (force = false) => {
    setSourceSyncing(true);
    try {
      const res = await api<ToolSourceSyncResult>('POST', '/api/tool-source/sync', force ? { force: true } : {});
      if (res?.settingsChanged) {
        await onToolSourceSynced?.(res.sync);
      }
      loadSource();
      const sync = res?.sync;
      if (sync && (sync.updated.length || sync.added.length || sync.adopted.length || sync.skipped.length)) {
        const parts: string[] = [];
        if (sync.updated.length) parts.push(`自动更新 ${sync.updated.length} 个`);
        if (sync.added.length) parts.push(`补齐依赖 ${sync.added.length} 个`);
        if (sync.adopted.length) parts.push(`建基线 ${sync.adopted.length} 个`);
        if (sync.skipped.length) {
          const custom = sync.skipped.filter(s => s.reason === 'customized').length;
          const untracked = sync.skipped.length - custom;
          const detail: string[] = [];
          if (custom) detail.push('本地已修改');
          if (untracked) detail.push('未追踪基准');
          parts.push(`跳过 ${sync.skipped.length} 个（${detail.join('、')}）`);
        }
        onNotice(`已同步工具源：${parts.join('，')}`);
      } else {
        onNotice('已同步并扫描工具源');
      }
    } catch (e) {
      onError(String(e));
    } finally {
      setSourceSyncing(false);
    }
  };

  const saveCredential = async () => {
    try {
      await api('POST', '/api/tool-source/credential', { password });
      setPassword('');
      loadSource();
      onNotice('已保存工具源凭据');
    } catch (e) {
      onError(String(e));
    }
  };

  const importTools = (rootIds: string[], overwrite: boolean) => {
    const ids = collectCascadeIds(rootIds, sourceCatalog);
    if (!ids.length) return;
    const next = [...draft.apps];
    let addedCount = 0;
    let updatedCount = 0;
    for (const id of ids) {
      const scanned = sourceCatalog.get(id);
      if (!scanned) continue;
      const idx = next.findIndex(a => a.id === id);
      const converted = toProfileFromScanned(scanned);
      if (idx < 0) {
        next.push(converted);
        addedCount += 1;
      } else if (overwrite) {
        next[idx] = converted;
        updatedCount += 1;
      }
    }
    setDraft({ ...draft, apps: next });
    const parts = [
      addedCount > 0 ? `新增 ${addedCount} 个` : '',
      updatedCount > 0 ? `更新 ${updatedCount} 个` : '',
    ].filter(Boolean);
    if (parts.length) {
      onNotice(`已写入草稿（${parts.join('，')}，含依赖），请点击右上角「保存设置」生效`);
    }
  };

  const toggleSourceExpand = (key: string) => {
    setExpandedSourceKeys(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const jumpToEdit = (id: string) => {
    setActiveTab('configured');
    setConfigQuery('');
    setKindFilter('all');
    setSelectedId(id);
  };

  return (
    <div className="tools-workbench">
      <div className="tools-subtabs" role="tablist" aria-label="工具管理视图">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'configured'}
          className={`tools-subtab${activeTab === 'configured' ? ' active' : ''}`}
          onClick={() => setActiveTab('configured')}
        >
          <span>已配置工具</span>
          <span className="subtab-count">{draft.apps.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'sources'}
          className={`tools-subtab${activeTab === 'sources' ? ' active' : ''}`}
          onClick={() => setActiveTab('sources')}
        >
          <span>工具源与导入</span>
          {sourceView && (
            <span className="subtab-count">
              内置 {builtinTools.length} · 外部 {remoteTools.length}
            </span>
          )}
          {changedCount > 0 && (
            <span className="subtab-badge warn">{changedCount} 可更新</span>
          )}
        </button>
      </div>

      {activeTab === 'configured' ? (
        <div className="master-detail">
          <aside className="master-pane" aria-label="已配置工具列表">
            <div className="master-header">
              <div className="master-search">
                <Search size={14} />
                <input
                  value={configQuery}
                  onChange={e => setConfigQuery(e.target.value)}
                  placeholder="搜索名称、ID 或分类…"
                  aria-label="搜索已配置工具"
                />
                {configQuery && (
                  <button type="button" className="icon-clear" aria-label="清空搜索" onClick={() => setConfigQuery('')}>
                    <X size={13} />
                  </button>
                )}
              </div>
              <div className="filter-pills" role="group" aria-label="工具类型筛选">
                {([
                  ['all', '全部'],
                  ['chain', '工具链'],
                  ['tool', '原子工具'],
                  ['provider', '提供器'],
                  ['internal', '内部'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className={`filter-pill${kindFilter === key ? ' active' : ''}`}
                    onClick={() => setKindFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="master-list">
              {!filteredApps.length && (
                <div className="master-empty">
                  <p className="muted">{draft.apps.length ? '没有匹配的工具' : '尚未配置任何工具'}</p>
                  {(configQuery || kindFilter !== 'all') && (
                    <Button size="sm" variant="ghost" onClick={() => { setConfigQuery(''); setKindFilter('all'); }}>
                      清空筛选
                    </Button>
                  )}
                </div>
              )}
              {groupAppsByCategory(filteredApps).map(group => {
                const isProviderGroup = group.key === '__helper__';
                const renderItem = (a: Profile) => (
                  <button
                    key={a.id}
                    type="button"
                    className={`master-item${a.id === profile?.id ? ' selected' : ''}${!isProviderGroup && isInternal(a) ? ' is-internal' : ''}`}
                    onClick={() => setSelectedId(a.id)}
                  >
                    <Code2 size={14} />
                    <span className="master-item-label">{a.label}</span>
                    {isProvider(a) && <small className="helper-pill">提供器</small>}
                    {!isProvider(a) && isChain(a) && <small className="helper-pill">{isInternal(a) ? '内部链' : '链'}</small>}
                    {!isProvider(a) && !isChain(a) && isInternal(a) && <small className="helper-pill">内部</small>}
                    {!isProvider(a) && !isInternal(a) && a.exposeToAgent && <small className="helper-pill">Agent</small>}
                  </button>
                );
                if (isProviderGroup) {
                  return (
                    <div key={group.key} className="app-category-group">
                      <div className="app-category-heading"><span>{group.label}</span><small>{group.items.length}</small></div>
                      {group.items.map(renderItem)}
                    </div>
                  );
                }
                const publicChains = group.items.filter(a => isChain(a) && !isInternal(a));
                const publicTools = group.items.filter(a => !isChain(a) && !isInternal(a));
                const internalItems = group.items.filter(a => isInternal(a));
                const needSubHeadings = (publicChains.length > 0 ? 1 : 0) + (publicTools.length > 0 ? 1 : 0) + (internalItems.length > 0 ? 1 : 0) > 1;
                return (
                  <div key={group.key} className="app-category-group">
                    <div className="app-category-heading"><span>{group.label}</span><small>{group.items.length}</small></div>
                    {publicChains.length > 0 && <>{needSubHeadings && <div className="app-sub-heading">工具链</div>}{publicChains.map(renderItem)}</>}
                    {publicTools.length > 0 && <>{needSubHeadings && <div className="app-sub-heading">原子工具</div>}{publicTools.map(renderItem)}</>}
                    {internalItems.length > 0 && <>{needSubHeadings && <div className="app-sub-heading">内部编排</div>}{internalItems.map(renderItem)}</>}
                  </div>
                );
              })}
            </div>

            <div className="master-footer">
              <Button size="sm" onClick={addTool}><Plus size={13} />添加工具</Button>
              <Button size="sm" onClick={addChain}><Plus size={13} />添加工具链</Button>
            </div>
          </aside>

          <div className="detail-pane">
            {!profile ? (
              <div className="empty">
                <Code2 size={32} />
                <h2>选择左侧工具查看或编辑</h2>
                <p>也可以在「工具源与导入」页签一键导入内置或外部工具。</p>
              </div>
            ) : (() => {
              const kind = toolKind(profile);
              const chain = kind === 'chain';
              const provider = kind === 'provider';
              const runMode = effectiveRunMode(profile);
              const trackMode: TrackMode = profile.trackMode ?? 'auto';
              const showOccupancySection = !chain && !provider && runMode !== 'captured';
              const chainMeta = chain ? aggregateChainMeta(profile, draft.apps) : null;
              const autoTarget = effectiveProjectTarget({ ...profile, projectTarget: undefined }, draft.apps);
              const setKind = (nextKind: ToolKind) => {
                if (nextKind === 'chain') {
                  updateProfile({ kind: 'chain', helper: undefined, runMode: 'captured', console: false, steps: profile.steps ?? [] });
                } else if (nextKind === 'provider') {
                  updateProfile({ kind: 'provider', helper: true, steps: undefined });
                } else {
                  updateProfile({ kind: 'tool', helper: undefined, steps: undefined });
                }
              };

              // 折叠区摘要胶囊
              const paramDefs = profile.paramDefs ?? [];
              const varsList = profile.vars ?? [];
              const paramsSummary = (paramDefs.length === 0 && (chain || varsList.length === 0))
                ? <span className="summary-pill muted">未配置</span>
                : <>
                    {paramDefs.length > 0 && <span className="summary-pill">{paramDefs.length} 个参数</span>}
                    {paramDefs.slice(0, 3).map(d => (
                      <code key={d.name} className="summary-pill">{`{${d.name || '?'}}`}</code>
                    ))}
                    {paramDefs.length > 3 && <span className="summary-pill muted">+{paramDefs.length - 3}</span>}
                    {!chain && varsList.length > 0 && <span className="summary-pill">{varsList.length} 个变量</span>}
                  </>;

              const trackModeLabel = TRACK_MODE_OPTIONS.find(o => o.value === trackMode)?.label ?? trackMode;
              const excludeArgs = trackExcludeArgList(profile.trackExcludeArgs);
              const trackSummary = <>
                <span className="summary-pill">{trackModeLabel}</span>
                {trackMode !== 'none' && profile.track.trim() && <code className="summary-pill">{profile.track.trim()}</code>}
                {trackMode === 'process-path' && excludeArgs.length > 0 && <span className="summary-pill">排除 {excludeArgs.join(', ')}</span>}
                {(trackMode === 'auto' || trackMode === 'window') && profile.trackWindow && <code className="summary-pill">窗口 {profile.trackWindow}</code>}
              </>;

              const mutexList = mutexKeys(profile.mutex);
              const concList = concurrencyKeys(profile.concurrency);
              const conflictList = conflictProcessList(profile.conflictProcesses);
              const depList = profile.deps ?? [];
              const schedulingPills: React.ReactNode[] = [];
              if (chain && chainMeta) {
                if (chainMeta.cycleError) schedulingPills.push(<span key="cycle" className="summary-pill warn">循环引用</span>);
                schedulingPills.push(<span key="steps" className="summary-pill">共 {chainMeta.atomicSteps.length} 个原子步骤</span>);
                if (profile.lockPolicy && profile.lockPolicy !== 'stop') schedulingPills.push(<span key="lp" className="summary-pill">锁: {profile.lockPolicy}</span>);
                if (profile.timeoutSec) schedulingPills.push(<span key="to" className="summary-pill">超时 {formatTimeoutShort(profile.timeoutSec)}</span>);
                if (chainMeta.concurrency.length) schedulingPills.push(<span key="cc" className="summary-pill">并发: {chainMeta.concurrency.join(', ')}</span>);
                if (chainMeta.deps.length) schedulingPills.push(<span key="dp" className="summary-pill">依赖: {chainMeta.deps.join(', ')}</span>);
              } else {
                if (profile.once) schedulingPills.push(<span key="once" className="summary-pill">一次性</span>);
                if (mutexList.length) schedulingPills.push(<span key="mx" className="summary-pill">互斥: {mutexList.join(', ')}</span>);
                if (concList.length) schedulingPills.push(<span key="cc" className="summary-pill">并发: {concList.join(', ')}</span>);
                if (profile.timeoutSec) schedulingPills.push(<span key="to" className="summary-pill">超时 {formatTimeoutShort(profile.timeoutSec)}</span>);
                if (profile.lockPolicy && profile.lockPolicy !== 'stop') schedulingPills.push(<span key="lp" className="summary-pill">锁: {profile.lockPolicy}</span>);
                if (conflictList.length) schedulingPills.push(<span key="cf" className="summary-pill">冲突进程: {conflictList.length}</span>);
                if (depList.length) schedulingPills.push(<span key="dp" className="summary-pill">依赖: {depList.join(', ')}</span>);
              }
              const schedulingSummary = schedulingPills.length ? schedulingPills : <span className="summary-pill muted">默认配置</span>;

              const internalFlag = isInternal(profile);
              const visibilitySummary = internalFlag
                ? <span className="summary-pill">仅内部编排</span>
                : <>
                    <span className="summary-pill">卡片与快速启动可见</span>
                    <span className={`summary-pill${profile.exposeToAgent ? ' ok' : ' muted'}`}>
                      {profile.exposeToAgent ? '已开放 Agent' : '未开放 Agent'}
                    </span>
                  </>;

              const sourceScanned = sourceCatalog.get(profile.id);
              const sourceStatusForProfile = sourceScanned ? resolveSourceSyncStatus(sourceScanned, profile) : null;

              return (
                <>
                  <div className="detail-header">
                    <div className="detail-header-title">
                      <h2>{profile.label}</h2>
                      <button type="button" className="id-copy-chip" title="复制工具 ID" onClick={() => copyId(profile.id)}>
                        <code>{profile.id}</code>
                        <Copy size={11} />
                      </button>
                      <span className={`badge ${chain ? 'ready' : 'info'}`}>{toolKindLabel(kind)}</span>
                      {!provider && (
                        <span className={`badge ${toolCategory(profile) === 'general' ? 'info' : 'working'}`}>
                          {toolCategoryLabel(profile.category)}
                        </span>
                      )}
                      {sourceStatusForProfile === 'synced' && (
                        <span className="badge ready" title="与工具源保持一致，同步时自动跟随更新">跟随工具源</span>
                      )}
                      {sourceStatusForProfile === 'customized' && (
                        <span className="badge warn" title="自动同步会保留本地修改">本地已改</span>
                      )}
                      {sourceStatusForProfile === 'changed' && (
                        <span className="badge blocked" title="工具源中有新版本可用">源有更新</span>
                      )}
                    </div>
                    <div className="detail-header-actions">
                      {sourceStatusForProfile === 'customized' && (
                        <Button size="sm" variant="outline" onClick={() => importTools([profile.id], true)}>
                          恢复源默认
                        </Button>
                      )}
                      {sourceStatusForProfile === 'changed' && (
                        <Button size="sm" variant="outline" onClick={() => importTools([profile.id], true)}>
                          更新定义
                        </Button>
                      )}
                      {!confirmDelete ? (
                        <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}>
                          <Trash2 size={13} />删除{chain ? '工具链' : '工具'}
                        </Button>
                      ) : (
                        <div className="delete-confirm-inline">
                          <span className="muted">移除「{profile.label}」及所有引用？</span>
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={async () => {
                              const ok = await onRemoveApp(profile.id);
                              setConfirmDelete(false);
                              if (ok !== undefined) {
                                setSelectedId(draft.apps.find(a => a.id !== profile.id)?.id ?? '');
                              }
                            }}
                          >
                            确认删除
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>取消</Button>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="detail-scroll">
                    <div className="profile-form-compact">
                      <div className="form-grid-2">
                        <Field label="工具名称">
                          <input value={profile.label} onChange={e => updateProfile({ label: e.target.value })} />
                        </Field>
                        <Field label="工具类型" hint="原子工具执行命令；工具链串联多步；参数提供器输出 JSON 候选。">
                          <select aria-label="工具类型" value={kind} onChange={e => setKind(e.target.value as ToolKind)}>
                            <option value="tool">原子工具（单一命令 / 脚本）</option>
                            <option value="chain">工具链（多步骤串联，支持嵌套子链）</option>
                            <option value="provider">参数提供器（动态参数候选）</option>
                          </select>
                        </Field>
                      </div>

                      {!provider && (
                        <div className="form-grid-2">
                          <Field label="工具分类" hint="通用工具适用于任意工程；也可输入自定义分类。">
                            <Combobox
                              ariaLabel="工具分类"
                              value={profile.category ?? ''}
                              options={[
                                ...TOOL_CATEGORIES.map(c => ({ value: c.id, label: c.label, desc: '适用于任意工程或独立运行', source: 'static' as const })),
                                ...[...new Set(draft.apps.map(a => (a.category ?? '').trim()).filter(c => c && !TOOL_CATEGORIES.some(b => b.id === c)))].map(c => ({ value: c, label: c, source: 'custom' as const })),
                              ]}
                              allowCustom
                              clearable
                              displayMode="label"
                              placeholder="选择或输入分类标识（默认 general）"
                              onChange={v => updateProfile({ category: v.trim() || undefined })}
                            />
                          </Field>
                          <Field label="工程绑定" hint={`自动识别结果：${projectTargetLabel(autoTarget)}`}>
                            <select aria-label="工程绑定模式" value={profile.projectTarget ?? ''} onChange={e => updateProfile({ projectTarget: (e.target.value || undefined) as ProjectTarget | undefined })}>
                              <option value="">自动识别（当前：{projectTargetLabel(autoTarget)}）</option>
                              <option value="none">无需工程（随时独立运行）</option>
                              <option value="optional">可选工程（可不选，也可指定工程或目录）</option>
                              <option value="required">需要工程（独立运行时必须指定工程或目录）</option>
                            </select>
                          </Field>
                        </div>
                      )}

                      {!provider && (
                        <Field label="用途说明（可选）" hint="用一句话说明适用场景；执行步骤由流程树自动渲染。">
                          <input value={profile.description ?? ''} placeholder="例如：日常开发更新与编译，增量构建桥接与编辑器核心" onChange={e => updateProfile({ description: e.target.value || undefined })} />
                        </Field>
                      )}

                      {chain ? (
                        <>
                          <div className="settings-card chain-overview-card" aria-label="执行流程总览">
                            <h2>执行流程总览</h2>
                            {chainMeta?.cycleError && <div className="error-box" role="alert">循环引用错误：{chainMeta.cycleError}</div>}
                            <ChainFlowView
                              steps={profile.steps ?? []}
                              allApps={draft.apps}
                              chainId={profile.id}
                              onNavigateChain={id => setSelectedId(id)}
                              ariaLabel={`${profile.label} 执行流程总览`}
                            />
                          </div>
                          <ChainStepsEditor
                            chainId={profile.id}
                            steps={profile.steps ?? []}
                            allApps={draft.apps}
                            outerParamNames={(profile.paramDefs ?? []).map(d => d.name).filter(Boolean)}
                            paramHistory={paramHistory}
                            onNavigateChain={id => setSelectedId(id)}
                            onChange={steps => updateProfile({ steps })}
                          />
                        </>
                      ) : (
                        <>
                          <Field label="启动命令" hint="第一个词是入口（EXE/BAT/CMD/PS1/PY 或 PATH 命令）；支持 {projectRoot} 等变量。">
                            <input className="mono" value={profile.command} onChange={e => updateProfile({ command: e.target.value })} placeholder='"C:/Apps/Rider/bin/rider64.exe" {projectRoot}/MyProject.sln' spellCheck={false} />
                          </Field>
                          <Field label="参数" hint="追加到启动命令后的参数，同样支持变量。">
                            <input className="mono" value={profile.params ?? ''} onChange={e => updateProfile({ params: e.target.value })} placeholder="--type tiny --branch {branch}" spellCheck={false} />
                          </Field>
                          <div className="form-grid-2">
                            <Field label="工作目录">
                              <input value={profile.cwd} onChange={e => updateProfile({ cwd: e.target.value })} />
                            </Field>
                            <Field label="运行模式" hint="受管日志流静默捕获输出且不参与占用观测；界面程序交给占用跟踪。">
                              <select aria-label="工具运行模式" value={runMode} onChange={e => { const mode = e.target.value as RunMode; updateProfile({ runMode: mode, console: mode === 'terminal' }); }}>
                                <option value="captured">受管日志流（无黑窗，实时捕获并集中保存日志）</option>
                                <option value="detach">界面程序（启动即放手，交给占用跟踪，不采输出）</option>
                                <option value="terminal">独立终端窗口（弹出系统黑窗，不捕获日志）</option>
                              </select>
                            </Field>
                          </div>
                        </>
                      )}

                      {!provider && (
                        <CollapsibleSection
                          title="交互参数与变量"
                          summary={paramsSummary}
                          open={openSections.params}
                          onToggle={() => toggleSection('params')}
                        >
                          <ParamDefsEditor profile={profile} allApps={draft.apps} onChange={paramDefs => updateProfile({ paramDefs: paramDefs.length ? paramDefs : undefined })} />
                          {!chain && (
                            <Field label="需要的变量（每行一个变量名，逗号或换行分隔）" hint="这些变量名会出现在工具链步骤里供逐项绑定来源变量或字面量；命令与参数里用 {变量名} 引用。">
                              <textarea
                                rows={2}
                                className="mono"
                                value={(profile.vars ?? []).join('\n')}
                                placeholder={'xxx1\nxxx2\nxxx3'}
                                spellCheck={false}
                                onChange={e => updateProfile({ vars: e.target.value.split(/[,，\r\n]+/).map(s => s.trim()).filter(Boolean) })}
                              />
                            </Field>
                          )}
                        </CollapsibleSection>
                      )}

                      {showOccupancySection && (
                        <CollapsibleSection
                          title="占用识别"
                          summary={trackSummary}
                          open={openSections.track}
                          onToggle={() => toggleSection('track')}
                        >
                          <Field label="占用识别模式" hint="自动识别：按启动命令与配置推导。受管命令行工具、工具链、参数提供器始终不参与占用观测。">
                            <select aria-label="占用识别模式" value={trackMode} onChange={e => { const v = e.target.value as TrackMode; updateProfile({ trackMode: v === 'auto' ? undefined : v }); }}>
                              {TRACK_MODE_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label} — {o.desc}</option>)}
                            </select>
                          </Field>
                          {trackMode !== 'none' && (
                            <Field label="占用识别进程" hint="进程名如 Unity.exe、rider64.exe，可用逗号、分号写多个；留空按自动规则。">
                              <input value={profile.track} onChange={e => updateProfile({ track: e.target.value })} placeholder={`自动：${autoTrack(profile.command)}`} spellCheck={false} />
                            </Field>
                          )}
                          {trackMode === 'process-path' && (
                            <Field label="排除参数（逗号分隔）" hint="进程命令行含任一参数时不算占用，例如 -batchmode。">
                              <input className="mono" value={excludeArgs.join(', ')} onChange={e => { const list = trackExcludeArgList(e.target.value); updateProfile({ trackExcludeArgs: list.length ? list : undefined }); }} placeholder="-batchmode" spellCheck={false} />
                            </Field>
                          )}
                          {(trackMode === 'auto' || trackMode === 'window') && (
                            <Field label="占用识别窗口标题" hint="可选窗口标题模板；填 {path} 可按当前工程目录精确匹配可见窗口标题。">
                              <div className="row" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                <input style={{ flex: '1 1 220px' }} className="mono" value={profile.trackWindow ?? ''} onChange={e => { const v = e.target.value; updateProfile({ trackWindow: v ? v : undefined }); }} placeholder="留空仅按进程跟踪；单实例多窗口 IDE 推荐填 {path}" spellCheck={false} />
                                <Button type="button" size="sm" variant="ghost" onClick={() => updateProfile({ trackWindow: '{path}' })}>按工程路径</Button>
                                <Button type="button" size="sm" variant="ghost" onClick={() => updateProfile({ trackWindow: '{dirName}' })}>按目录名</Button>
                                {profile.trackWindow && <Button type="button" size="sm" variant="ghost" onClick={() => updateProfile({ trackWindow: undefined })}>清空</Button>}
                              </div>
                            </Field>
                          )}
                        </CollapsibleSection>
                      )}

                      <CollapsibleSection
                        title={chain ? '链默认策略与自动聚合' : '并发、锁与运行依赖'}
                        summary={schedulingSummary}
                        open={openSections.scheduling}
                        onToggle={() => toggleSection('scheduling')}
                        badgeTone={chain && chainMeta?.cycleError ? 'warn' : undefined}
                      >
                        {chain ? (
                          <>
                            <div className="form-grid-2">
                              <Field label="链默认文件锁处理策略" hint="当子步骤未单独指定锁策略时生效。">
                                <select aria-label="文件锁处理策略" value={profile.lockPolicy ?? 'stop'} onChange={e => { const v = e.target.value as LockPolicy; updateProfile({ lockPolicy: v === 'stop' ? undefined : v }); }}>
                                  {LOCK_POLICY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label} — {o.desc}</option>)}
                                </select>
                              </Field>
                              <Field label="链默认单步超时（秒）" hint="留空默认 1800 秒（30 分钟）；可填 30～21600 秒。">
                                <input type="number" min={30} max={21600} step={60} aria-label="链默认单步超时（秒）" value={profile.timeoutSec ?? ''} placeholder="1800（默认 30 分钟）" onChange={e => { const raw = e.target.value.trim(); const n = Number(raw); updateProfile({ timeoutSec: raw === '' || !Number.isFinite(n) ? undefined : Math.round(n) }); }} />
                              </Field>
                            </div>
                            {chainMeta && (
                              <div className="settings-card compact-card" aria-label="工具链自动聚合属性">
                                <h2>自动聚合属性（只读）</h2>
                                {chainMeta.cycleError && <div className="error-box" role="alert">循环引用错误：{chainMeta.cycleError}</div>}
                                <p className="muted">顶层 {(profile.steps ?? []).length} 步，递归展开共 {chainMeta.atomicSteps.length} 个原子步骤。</p>
                                <div className="tool-card-meta">
                                  <span className="tool-meta-pill">工程绑定：{projectTargetLabel(effectiveProjectTarget(profile, draft.apps))}</span>
                                  <span className="tool-meta-pill">运行模式：受管日志流（强制）</span>
                                  <span className="tool-meta-pill">运行依赖：{chainMeta.deps.length ? chainMeta.deps.join(', ') : '无'}</span>
                                  <span className="tool-meta-pill">互斥组：{chainMeta.mutex.length ? chainMeta.mutex.join(', ') : '无'}</span>
                                  <span className="tool-meta-pill">并发配额：{chainMeta.concurrency.length ? chainMeta.concurrency.join(', ') : '无'}</span>
                                  <span className="tool-meta-pill">冲突进程：{chainMeta.conflictProcesses.length ? chainMeta.conflictProcesses.join(', ') : '无'}</span>
                                </div>
                              </div>
                            )}
                          </>
                        ) : (
                          <>
                            <Field label="一次性执行" hint="本卡上该工具启动的进程仍在被占用跟踪时，按钮不会直接再次执行；确需再点会弹二次确认。">
                              <span className="check-row"><input type="checkbox" checked={profile.once ?? false} onChange={e => updateProfile({ once: e.target.checked })} />执行期间只允许点一次</span>
                            </Field>
                            <div className="form-grid-2">
                              <Field label="互斥组" hint="多个组名用逗号或空格分隔；同组同工程不能并行。">
                                <input className="mono" value={mutexList.join(', ')} placeholder="build-editor, unity-editor" onChange={e => { const keys = mutexKeys(e.target.value); updateProfile({ mutex: keys.length ? keys : undefined }); }} spellCheck={false} />
                              </Field>
                              {!provider && (
                                <Field label="执行超时（秒）" hint="留空默认 1800 秒（30 分钟）；可填 30～21600 秒。">
                                  <input type="number" min={30} max={21600} step={60} aria-label="执行超时（秒）" value={profile.timeoutSec ?? ''} placeholder="1800（默认 30 分钟）" onChange={e => { const raw = e.target.value.trim(); const n = Number(raw); updateProfile({ timeoutSec: raw === '' || !Number.isFinite(n) ? undefined : Math.round(n) }); }} />
                                </Field>
                              )}
                            </div>
                            {!provider && (
                              <div className="form-grid-2">
                                <Field label="冲突进程（前置锁守卫）" hint="逗号分隔进程名；通用 SVN/Git 工具建议留空走乐观执行。">
                                  <input className="mono" value={conflictList.join(', ')} placeholder="留空表示乐观执行（遇锁自动反查句柄）" onChange={e => { const list = conflictProcessList(e.target.value); updateProfile({ conflictProcesses: list.length ? list : undefined }); }} spellCheck={false} />
                                </Field>
                                <Field label="文件锁处理策略" hint="遇前置拦截或运行时文件锁时的默认策略。">
                                  <select aria-label="文件锁处理策略" value={profile.lockPolicy ?? 'stop'} onChange={e => { const v = e.target.value as LockPolicy; updateProfile({ lockPolicy: v === 'stop' ? undefined : v }); }}>
                                    {LOCK_POLICY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label} — {o.desc}</option>)}
                                  </select>
                                </Field>
                              </div>
                            )}
                            {!provider && <ToolConcurrencyPicker profile={profile} draft={draft} setDraft={setDraft} updateProfile={updateProfile} />}
                            <div className="field">
                              <span>运行依赖</span>
                              <div className="checkbox-grid">
                                {TOOL_DEP_OPTIONS.map(dep => {
                                  const checked = depList.includes(dep.id);
                                  return (
                                    <label key={dep.id}>
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() => {
                                          const next = checked ? depList.filter(x => x !== dep.id) : [...depList, dep.id];
                                          updateProfile({ deps: next.length ? next : undefined });
                                        }}
                                      />
                                      {dep.label} ({dep.id})
                                    </label>
                                  );
                                })}
                              </div>
                              <small>启动前由后端核对的运行环境；缺失时会拦截并提示一键安装。</small>
                            </div>
                          </>
                        )}
                      </CollapsibleSection>

                      {!provider && (
                        <CollapsibleSection
                          title="入口可见性与 Agent 开放"
                          summary={visibilitySummary}
                          open={openSections.visibility}
                          onToggle={() => toggleSection('visibility')}
                        >
                          <Field label="入口可见性" hint="勾选后仅在工具链步骤编辑器与定时任务中可选，不在工程卡片按钮与快速启动中直接暴露。">
                            <span className="check-row">
                              <input type="checkbox" checked={internalFlag} onChange={e => updateProfile({ internal: e.target.checked || undefined, ...(e.target.checked ? { exposeToAgent: false } : {}) })} />
                              仅内部编排使用（隐藏于卡片与快速启动）
                            </span>
                          </Field>
                          {!internalFlag && (
                            <>
                              <Field label="外部 / Agent 开放" hint="勾选后允许通过本机 HTTP / launcher-ctl 暴露给外部 Agent 查询与调用。">
                                <span className="check-row">
                                  <input type="checkbox" checked={Boolean(profile.exposeToAgent)} onChange={e => updateProfile({ exposeToAgent: e.target.checked })} />
                                  允许外部 / Agent 调用
                                </span>
                              </Field>
                              {profile.exposeToAgent && (
                                <Field label="外部说明（可选）" hint="给 Agent 简要目录展示的一句话用途说明，留空默认使用工具名称。">
                                  <input value={profile.agentDesc ?? ''} placeholder={profile.label} onChange={e => updateProfile({ agentDesc: e.target.value || undefined })} />
                                </Field>
                              )}
                            </>
                          )}
                          <div className="info-box">外部调用仅指定工具 ID 与参数，不接受任意程序或命令。原子工具与工具链对外等价。</div>
                        </CollapsibleSection>
                      )}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      ) : (
        <div className="source-workbench">
          <div className="source-bar">
            <div className="source-bar-info">
              <FolderGit2 size={16} />
              <span className="source-bar-url" title={sourceView?.root ? `缓存目录：${sourceView.root}` : undefined}>
                {source.url ? <code>{source.url}</code> : <span className="muted">未配置外部 Git 工具源</span>}
              </span>
              {sourceView && (
                <span className={`badge ${sourceView.synced ? 'ready' : 'unchecked'}`}>
                  {sourceView.synced ? '已同步' : '尚未同步'}
                </span>
              )}
              {sourceView && (
                <span className="muted source-bar-count">内置 {builtinTools.length} · 外部 {remoteTools.length}</span>
              )}
            </div>
            <div className="source-bar-actions">
              {(changedCount > 0 || customizedCount > 0) && (
                <Button size="sm" variant="outline" disabled={sourceSyncing} onClick={() => void syncSource(true)}>
                  强制覆盖同步
                </Button>
              )}
              <Button size="sm" disabled={sourceSyncing} onClick={() => void syncSource(false)}>
                {sourceSyncing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                {sourceSyncing ? '同步中…' : '同步并扫描'}
              </Button>
              <Button size="sm" variant={sourceConfigOpen ? 'default' : 'outline'} onClick={() => setSourceConfigOpen(o => !o)}>
                <Settings2 size={13} />
                {sourceConfigOpen ? '收起源配置' : '配置源'}
              </Button>
            </div>
          </div>

          {sourceConfigOpen && (
            <div className="source-config-panel" aria-label="外部 Git 工具源配置">
              <div className="form-grid-2">
                <Field label="仓库 URL" hint="远程 git 仓库地址；客户端拉取到本地缓存并扫描一级子目录。">
                  <input value={source.url} onChange={e => patchSource({ url: e.target.value })} placeholder="git@host:team/my-tools.git" />
                </Field>
                <Field label="SSH 私钥路径" hint="留空自动使用 ~/.ssh 第一个私钥；优先于用户名密码。">
                  <input value={source.keyPath} onChange={e => patchSource({ keyPath: e.target.value })} placeholder="自动查找系统私钥" />
                </Field>
                <Field label="用户名" hint="没有可用系统私钥时才使用用户名密码。">
                  <input value={source.username} onChange={e => patchSource({ username: e.target.value })} />
                </Field>
                <Field label="密码（本地加密存储）" hint="密文落盘；留空提交即清除已存密码。">
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder={sourceView?.source.hasPassword ? '已设置，留空不改' : '未设置'} />
                </Field>
              </div>
              <div className="source-config-foot">
                <small className="muted">认证链：系统 SSH 私钥 → 本地加密保存的用户名密码 → 无凭据放弃拉取。一级子目录仅含 tool.json 的会被识别为工具。</small>
                <div className="edit-actions">
                  <Button size="sm" onClick={() => void saveCredential()}>保存凭据</Button>
                  <Button size="sm" disabled={sourceSyncing} onClick={() => void syncSource()}>
                    {sourceSyncing ? '同步中…' : '同步并扫描'}
                  </Button>
                </div>
              </div>
            </div>
          )}

          <div className="source-toolbar">
            <div className="master-search source-search">
              <Search size={14} />
              <input
                value={sourceQuery}
                onChange={e => setSourceQuery(e.target.value)}
                placeholder="搜索工具名称、ID、分类或说明…"
                aria-label="搜索工具源"
              />
              {sourceQuery && (
                <button type="button" className="icon-clear" aria-label="清空工具源搜索" onClick={() => setSourceQuery('')}>
                  <X size={13} />
                </button>
              )}
            </div>
            <div className="filter-pills" role="group" aria-label="工具来源筛选">
              {([
                ['all', `全部 ${allSourceEntries.length}`],
                ['builtin', `内置 ${builtinTools.length}`],
                ['remote', `外部源 ${remoteTools.length}`],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`filter-pill${sourceOrigin === key ? ' active' : ''}`}
                  onClick={() => setSourceOrigin(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <select aria-label="同步状态筛选" value={sourceStatus} onChange={e => setSourceStatus(e.target.value as SourceStatusFilter)}>
              <option value="all">全部状态</option>
              <option value="new">未导入</option>
              <option value="changed">可更新</option>
              <option value="customized">本地已改</option>
              <option value="synced">已同步</option>
            </select>
            <select aria-label="源工具类型筛选" value={sourceKind} onChange={e => setSourceKind(e.target.value as 'all' | ToolKind)}>
              <option value="all">全部类型</option>
              <option value="chain">工具链</option>
              <option value="tool">原子工具</option>
              <option value="provider">参数提供器</option>
            </select>
            <Button
              size="sm"
              variant="default"
              disabled={!filteredSourceEntries.length}
              onClick={() => importTools(filteredSourceEntries.map(e => e.tool.id), true)}
            >
              一键导入/更新 ({filteredSourceEntries.length})
            </Button>
          </div>

          <div className="source-list" role="list" aria-label="工具源目录">
            {sourceLoading && !sourceView && (
              <div className="master-empty"><Loader2 size={16} className="spin" /><p className="muted">正在读取工具源…</p></div>
            )}
            {sourceView && !filteredSourceEntries.length && (
              <div className="master-empty">
                <p className="muted">{allSourceEntries.length ? '没有匹配的工具源条目' : '还没有扫描到任何工具，请先配置并同步工具源。'}</p>
                {(sourceQuery || sourceOrigin !== 'all' || sourceStatus !== 'all' || sourceKind !== 'all') && (
                  <Button size="sm" variant="ghost" onClick={() => { setSourceQuery(''); setSourceOrigin('all'); setSourceStatus('all'); setSourceKind('all'); }}>
                    清空筛选
                  </Button>
                )}
              </div>
            )}
            {filteredSourceEntries.map(({ key, origin, tool: t, status }) => {
              const kind = toolKind(t);
              const chain = kind === 'chain';
              const provider = kind === 'provider';
              const stepList = t.steps ?? [];
              const expanded = expandedSourceKeys.has(key);
              const chainMeta = chain ? aggregateChainMeta(toProfileFromScanned(t), sourceCatalogProfiles) : null;
              const hasNesting = chain && stepList.some(s => {
                const sid = typeof s === 'string' ? s : s.id;
                const sub = sourceCatalog.get(sid);
                return sub ? toolKind(sub) === 'chain' : false;
              });
              const chainBadge = hasNesting && chainMeta
                ? `工具链 · ${stepList.length} 步（共 ${chainMeta.atomicSteps.length} 步）`
                : `工具链 · ${stepList.length} 步`;
              const statusLabel = status === 'new' ? '未导入' : status === 'customized' ? '本地已改' : status === 'changed' ? '可更新' : '已同步';
              const statusClass = status === 'new' ? 'unchecked' : status === 'customized' ? 'warn' : status === 'changed' ? 'blocked' : 'ready';
              const statusTitle = status === 'customized' ? '自动同步会保留本地修改' : undefined;
              const actionLabel = status === 'new' ? '加入（含依赖）' : status === 'customized' ? '恢复源默认' : status === 'changed' ? '更新定义' : '重新导入';
              return (
                <div className={`source-row${expanded ? ' expanded' : ''}`} role="listitem" key={key}>
                  <div className="source-row-main">
                    <button
                      type="button"
                      className="source-row-toggle"
                      aria-expanded={expanded}
                      aria-label={`${expanded ? '收起' : '展开'} ${t.label || t.id} 详情`}
                      onClick={() => toggleSourceExpand(key)}
                    >
                      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </button>
                    <div className="source-row-info" onClick={() => toggleSourceExpand(key)}>
                      <div className="source-row-title">
                        <strong>{t.label || t.id}</strong>
                        <code className="source-row-id">{t.id}</code>
                        <span className={`badge ${origin === 'builtin' ? 'ready' : 'info'}`}>
                          {origin === 'builtin' ? '内置' : '外部'}
                        </span>
                        <span className={`badge ${chain ? 'ready' : provider ? 'info' : toolCategory(t) === 'general' ? 'info' : 'working'}`}>
                          {chain ? chainBadge : provider ? '参数提供器' : toolCategoryLabel(t.category)}
                        </span>
                        {t.readonly && <span className="badge info">只读</span>}
                        {!provider && t.internal && <span className="badge info">仅内部</span>}
                      </div>
                      <p className="source-row-desc" title={t.description || t.id}>{t.description || t.id}</p>
                    </div>
                    <div className="source-row-actions">
                      <span className={`badge ${statusClass}`} title={statusTitle}>
                        {status === 'synced' && <Check size={11} />}
                        {statusLabel}
                      </span>
                      <Button
                        size="sm"
                        variant={status === 'synced' ? 'ghost' : 'outline'}
                        onClick={() => importTools([t.id], status !== 'new')}
                      >
                        {actionLabel}
                      </Button>
                      {status !== 'new' && (
                        <Button size="sm" variant="ghost" onClick={() => jumpToEdit(t.id)}>
                          去编辑<ArrowUpRight size={12} />
                        </Button>
                      )}
                    </div>
                  </div>
                  {expanded && (
                    <div className="source-row-detail">
                      {chain ? (
                        <ChainFlowView
                          steps={stepList}
                          allApps={sourceCatalogProfiles}
                          chainId={t.id}
                          compact
                          ariaLabel={`${t.label || t.id} 流程预览`}
                        />
                      ) : (
                        <code className="source-row-cmd">
                          {t.command}{t.params ? ` ${t.params}` : ''}
                        </code>
                      )}
                      <small className="muted source-row-path">路径：{t.path}</small>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
