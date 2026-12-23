import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, Check, Copy, FolderKanban, FolderOpen, Layers, Loader2,
  Pin, Plus, Search, ShieldCheck, Trash2, X,
} from 'lucide-react';
import { Button } from './components/ui/button';
import {
  branchDirName, DEFAULT_SORT, effectiveLinkName, filterProjects,
  isChain, isGit, isInternal, isPinnedSlot, isProvider, isSelfManaged,
  LINK_NAME_ERROR, normalizeRoot, projectLabel, rootKey, sortProjects,
  validLinkName, type Project, type Settings,
} from './lib/api';

export interface ProjectsSettingsProps {
  projects: Project[];
  settings: Settings;
  initialProjectId?: string | null;
  onInitialProjectConsumed?: () => void;
  onSaveProject: (project: Project, body: Record<string, unknown>) => Promise<unknown>;
  onRemoveProject: (project: Project) => Promise<unknown>;
  onAddProject: () => void;
  onOpenSet?: (setId: string) => void;
  onCopy?: (text: string) => void;
}

type CardFilter = 'all' | 'pool' | 'direct' | 'pinnedSlot' | 'claimable';

type CardDraft = {
  name: string;
  linkName: string;
  tagsText: string;
  buttons: string[];
  note: string;
  pinned: boolean;
  claimable: boolean;
  pinnedSlot: boolean;
};

const stateName: Record<string, string> = {
  ready: '工作副本就绪',
  unmounted: '未挂槽',
  blocked: '需处理',
  unchecked: '待刷新',
};

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

function parseTags(text: string): string[] {
  return text.split(/[,，]/).map(s => s.trim()).filter(Boolean);
}

function initialLinkName(p: Project): string {
  return p.linkName ?? (p.customName && validLinkName(p.name) ? p.name : '');
}

function toDraft(p: Project): CardDraft {
  return {
    name: p.name ?? '',
    linkName: initialLinkName(p),
    tagsText: (p.tags ?? []).join(', '),
    buttons: [...(p.buttons ?? [])],
    note: p.note ?? '',
    pinned: Boolean(p.pinned),
    claimable: Boolean(p.claimable),
    pinnedSlot: isPinnedSlot(p),
  };
}

function canonicalCardState(p: Project, d: CardDraft, removedMetaKeys: string[]): string {
  const pooled = !isSelfManaged(p);
  return JSON.stringify({
    name: d.name,
    linkName: pooled ? d.linkName.trim() : '',
    tags: parseTags(d.tagsText),
    buttons: d.buttons,
    note: d.note,
    pinned: d.pinned,
    claimable: d.claimable,
    pinnedSlot: pooled ? d.pinnedSlot : false,
    removedMeta: [...removedMetaKeys].sort(),
  });
}

function resolvePoolLabel(p: Project, settings: Settings): string {
  const key = rootKey(p.poolRoot ?? '');
  const matched = settings.pools.find(pool => rootKey(pool.root) === key);
  if (matched?.label) return matched.label;
  if (p.poolRoot) return normalizeRoot(p.poolRoot);
  return '工程池';
}

export function ProjectsSettings({
  projects,
  settings,
  initialProjectId,
  onInitialProjectConsumed,
  onSaveProject,
  onRemoveProject,
  onAddProject,
  onOpenSet,
  onCopy,
}: ProjectsSettingsProps) {
  const [selectedId, setSelectedId] = useState<string>(() => {
    if (initialProjectId && projects.some(p => p.id === initialProjectId)) return initialProjectId;
    return projects[0]?.id ?? '';
  });
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CardFilter>('all');
  const [toolQuery, setToolQuery] = useState('');

  const initialCard = projects.find(p => p.id === selectedId);
  const [draft, setDraft] = useState<CardDraft>(() =>
    initialCard ? toDraft(initialCard) : {
      name: '', linkName: '', tagsText: '', buttons: [], note: '',
      pinned: false, claimable: false, pinnedSlot: false,
    },
  );
  const [removedMetaKeys, setRemovedMetaKeys] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [editError, setEditError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingSwitchId, setPendingSwitchId] = useState<string | null>(null);

  const baselineRef = useRef<{ id: string; canonical: string }>({
    id: initialCard?.id ?? '',
    canonical: initialCard ? canonicalCardState(initialCard, toDraft(initialCard), []) : '',
  });
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
  }, []);

  // 响应从工程页点击编辑或新建卡片后的跳转目标
  useEffect(() => {
    if (!initialProjectId) return;
    if (projects.some(p => p.id === initialProjectId)) {
      setSelectedId(initialProjectId);
      setQuery('');
      setFilter('all');
      onInitialProjectConsumed?.();
    }
  }, [initialProjectId, projects, onInitialProjectConsumed]);

  // 选中项不存在时自动回落到第一项
  useEffect(() => {
    if (!projects.length) {
      if (selectedId) setSelectedId('');
      return;
    }
    if (!projects.some(p => p.id === selectedId)) {
      setSelectedId(projects[0].id);
    }
  }, [projects, selectedId]);

  const selected = useMemo(
    () => projects.find(p => p.id === selectedId),
    [projects, selectedId],
  );

  const draftCanonical = useMemo(
    () => (selected ? canonicalCardState(selected, draft, removedMetaKeys) : ''),
    [selected, draft, removedMetaKeys],
  );

  const isDirty = Boolean(
    selected && baselineRef.current.id === selected.id && draftCanonical !== baselineRef.current.canonical,
  );

  // 轮询保护：仅在切卡或当前无未保存修改时才用服务端最新快照刷新草稿
  useEffect(() => {
    if (!selected) {
      baselineRef.current = { id: '', canonical: '' };
      return;
    }
    const serverDraft = toDraft(selected);
    const serverCanonical = canonicalCardState(selected, serverDraft, []);
    if (baselineRef.current.id !== selected.id) {
      baselineRef.current = { id: selected.id, canonical: serverCanonical };
      setDraft(serverDraft);
      setRemovedMetaKeys([]);
      setEditError('');
      setConfirmDelete(false);
      setPendingSwitchId(null);
      setSavedFlash(false);
      setToolQuery('');
      return;
    }
    if (serverCanonical !== baselineRef.current.canonical && !isDirty) {
      baselineRef.current = { id: selected.id, canonical: serverCanonical };
      setDraft(serverDraft);
      setRemovedMetaKeys([]);
    }
  }, [selected, isDirty]);

  const counts = useMemo(() => {
    let pool = 0;
    let direct = 0;
    let pinnedSlot = 0;
    let claimable = 0;
    for (const p of projects) {
      if (isSelfManaged(p)) direct += 1;
      else pool += 1;
      if (isPinnedSlot(p)) pinnedSlot += 1;
      if (p.claimable) claimable += 1;
    }
    return { all: projects.length, pool, direct, pinnedSlot, claimable };
  }, [projects]);

  // 如果当前激活的筛选分类因卡片更新归零，自动切回全部
  useEffect(() => {
    if (filter === 'pinnedSlot' && counts.pinnedSlot === 0) setFilter('all');
    if (filter === 'claimable' && counts.claimable === 0) setFilter('all');
  }, [filter, counts.pinnedSlot, counts.claimable]);

  const filteredProjects = useMemo(() => {
    const byQuery = filterProjects(projects, query, '', settings.sets);
    const byFilter = byQuery.filter(p => {
      if (filter === 'pool') return !isSelfManaged(p);
      if (filter === 'direct') return isSelfManaged(p);
      if (filter === 'pinnedSlot') return isPinnedSlot(p);
      if (filter === 'claimable') return Boolean(p.claimable);
      return true;
    });
    return sortProjects(byFilter, DEFAULT_SORT, { pools: settings.pools });
  }, [projects, query, filter, settings.sets, settings.pools]);

  const local = selected ? isSelfManaged(selected) : false;
  const pooled = selected ? !local : false;
  const trimmedDraftLink = draft.linkName.trim();
  const draftLinkInvalid = pooled && trimmedDraftLink !== '' && !validLinkName(trimmedDraftLink);
  const draftCopyMissingLink = pooled && Boolean(selected?.copyId) && trimmedDraftLink === '';
  const draftPreviewLink = selected ? (trimmedDraftLink || branchDirName(selected.branch)) : '';
  const duplicateLinkCard = useMemo(() => {
    if (!selected || !pooled || draftLinkInvalid || !draftPreviewLink) return undefined;
    const poolKey = rootKey(selected.poolRoot ?? '');
    const targetKey = branchDirName(draftPreviewLink).toLowerCase();
    return projects.find(other =>
      other.id !== selected.id
      && !isSelfManaged(other)
      && rootKey(other.poolRoot ?? '') === poolKey
      && branchDirName(effectiveLinkName(other)).toLowerCase() === targetKey,
    );
  }, [selected, pooled, draftLinkInvalid, draftPreviewLink, projects]);

  const noteTooLong = Array.from(draft.note).length > 2000;
  const hasValidationError = draftLinkInvalid || draftCopyMissingLink || Boolean(duplicateLinkCard) || noteTooLong;

  const discardDraft = useCallback(() => {
    if (!selected) return;
    const serverDraft = toDraft(selected);
    baselineRef.current = { id: selected.id, canonical: canonicalCardState(selected, serverDraft, []) };
    setDraft(serverDraft);
    setRemovedMetaKeys([]);
    setEditError('');
    setSavedFlash(false);
  }, [selected]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!selected || saving || !isDirty || hasValidationError) return false;
    setSaving(true);
    setEditError('');
    try {
      const normalizedTags = parseTags(draft.tagsText);
      const normalizedLink = pooled ? trimmedDraftLink : '';
      const metaPatch = removedMetaKeys.length
        ? Object.fromEntries(removedMetaKeys.map(k => [k, null]))
        : undefined;
      const payload: Record<string, unknown> = {
        name: draft.name,
        tags: normalizedTags,
        buttons: draft.buttons,
        pinned: draft.pinned,
        claimable: Boolean(draft.claimable),
        note: draft.note,
        ...(pooled ? { pinnedSlot: Boolean(draft.pinnedSlot), linkName: normalizedLink } : {}),
        ...(metaPatch ? { meta: metaPatch } : {}),
      };
      await onSaveProject(selected, payload);
      const normalizedDraft: CardDraft = {
        ...draft,
        tagsText: normalizedTags.join(', '),
        linkName: normalizedLink,
      };
      setDraft(normalizedDraft);
      setRemovedMetaKeys([]);
      baselineRef.current = {
        id: selected.id,
        canonical: canonicalCardState(selected, normalizedDraft, []),
      };
      setSavedFlash(true);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => setSavedFlash(false), 2500);
      return true;
    } catch (e) {
      setEditError(String(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [selected, saving, isDirty, hasValidationError, draft, pooled, trimmedDraftLink, removedMetaKeys, onSaveProject]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && selected && isDirty && !saving && !hasValidationError) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleSave, selected, isDirty, saving, hasValidationError]);

  const requestSwitch = (targetId: string) => {
    if (targetId === selectedId) return;
    if (!isDirty) {
      setSelectedId(targetId);
      return;
    }
    setPendingSwitchId(targetId);
  };

  const pendingTarget = pendingSwitchId ? projects.find(p => p.id === pendingSwitchId) : undefined;

  const confirmRemove = async () => {
    if (!selected || removing) return;
    setRemoving(true);
    setEditError('');
    try {
      await onRemoveProject(selected);
      setConfirmDelete(false);
    } catch (e) {
      setEditError(String(e));
    } finally {
      setRemoving(false);
    }
  };

  const eligibleApps = useMemo(() => {
    const base = settings.apps.filter(a => !isProvider(a) && (!isInternal(a) || draft.buttons.includes(a.id)));
    const q = toolQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(a => `${a.label} ${a.id}`.toLowerCase().includes(q) || draft.buttons.includes(a.id));
  }, [settings.apps, draft.buttons, toolQuery]);

  const hiddenIds = useMemo(
    () => new Set(settings.apps.filter(a => isProvider(a) || isInternal(a)).map(a => a.id)),
    [settings.apps],
  );

  const effectivePreviewButtons = useMemo(() => {
    if (!selected) return [];
    return (selected.effectiveButtons ?? selected.buttons).filter(id => !hiddenIds.has(id));
  }, [selected, hiddenIds]);

  const metaEntries = selected ? Object.entries(selected.meta ?? {}) : [];
  const visibleMetaEntries = metaEntries.filter(([k]) => !removedMetaKeys.includes(k));
  const title = selected ? projectLabel(selected) : '';
  const git = selected ? isGit(selected) : false;
  const info = selected?.inspection;
  const fallbackPoolLink = selected && pooled && selected.poolRoot
    ? `${normalizeRoot(selected.poolRoot)}/work/${branchDirName(effectiveLinkName(selected))}`
    : '';
  const path = info?.path ?? (local ? selected?.root ?? '' : fallbackPoolLink);
  const physicalPath = info?.physicalPath ?? '';
  const stateCode = info?.state ?? 'unchecked';

  return (
    <div className="master-detail">
      <aside className="master-pane" aria-label="工程卡片列表">
        <div className="master-header">
          <div className="master-search">
            <Search size={14} />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="搜索名称、分支、标签或路径…"
              aria-label="搜索工程卡片"
            />
            {query && (
              <button type="button" className="icon-clear" aria-label="清空搜索" onClick={() => setQuery('')}>
                <X size={13} />
              </button>
            )}
          </div>
          <div className="filter-pills" role="group" aria-label="卡片筛选">
            <button type="button" className={`filter-pill${filter === 'all' ? ' active' : ''}`} onClick={() => setFilter('all')}>
              全部 {counts.all}
            </button>
            <button type="button" className={`filter-pill${filter === 'pool' ? ' active' : ''}`} onClick={() => setFilter('pool')}>
              池化 {counts.pool}
            </button>
            <button type="button" className={`filter-pill${filter === 'direct' ? ' active' : ''}`} onClick={() => setFilter('direct')}>
              直连 {counts.direct}
            </button>
            {counts.pinnedSlot > 0 && (
              <button type="button" className={`filter-pill${filter === 'pinnedSlot' ? ' active' : ''}`} onClick={() => setFilter('pinnedSlot')}>
                独占 {counts.pinnedSlot}
              </button>
            )}
            {counts.claimable > 0 && (
              <button type="button" className={`filter-pill${filter === 'claimable' ? ' active' : ''}`} onClick={() => setFilter('claimable')}>
                席位 {counts.claimable}
              </button>
            )}
          </div>
        </div>

        <div className="master-list">
          {!filteredProjects.length && (
            <div className="master-empty">
              <p className="muted">{projects.length ? '没有匹配的工程卡片' : '还没有工程卡片'}</p>
            </div>
          )}
          {filteredProjects.map(p => {
            const pLocal = isSelfManaged(p);
            const pPinnedSlot = !pLocal && isPinnedSlot(p);
            const pDirty = p.id === selectedId && isDirty;
            const metaText = pLocal
              ? `${isGit(p) ? '直连 · Git' : '直连'} · ${p.branch || p.root || ''}${p.claimable ? ' · 席位' : ''}`
              : `${resolvePoolLabel(p, settings)} · ${p.branch}${p.claimable ? ' · 席位' : ''}`;
            return (
              <button
                key={p.id}
                type="button"
                className={`master-item stacked${p.id === selectedId ? ' selected' : ''}`}
                aria-current={p.id === selectedId ? 'true' : undefined}
                onClick={() => requestSwitch(p.id)}
              >
                <span className="master-item-top">
                  {pLocal ? <FolderOpen size={14} /> : <Layers size={14} />}
                  <span className="master-item-label">{projectLabel(p)}</span>
                  {pDirty && <span className="card-dirty-dot" title="有未保存更改" aria-label="有未保存更改" />}
                  {p.pinned && <Pin size={11} className="pin-mark" aria-label="已置顶" />}
                  {pPinnedSlot && <span className="badge origin pinned-slot card-mini-badge">独占</span>}
                </span>
                <small className="master-item-meta">{metaText}</small>
              </button>
            );
          })}
        </div>

        <div className="master-footer">
          <Button size="sm" onClick={onAddProject}><Plus size={13} />添加工程卡</Button>
        </div>
      </aside>

      <div className="detail-pane">
        {!selected ? (
          <div className="empty">
            <FolderOpen size={32} />
            <h2>选择左侧工程卡片进行编辑</h2>
            <p>统一管理池化分支卡片与直连目录卡片的名称、入口目录、默认按钮、标签、备注与槽位策略。</p>
            <Button size="sm" onClick={onAddProject}><Plus size={13} />添加工程卡</Button>
          </div>
        ) : (
          <>
            <div className="detail-header">
              <div className="detail-header-title">
                <h2>{title}</h2>
                <span className={`badge origin ${git ? 'git' : local ? 'local' : 'pool'}`}>
                  {git ? '直连 · Git' : local ? '直连' : '池化'}
                </span>
                {pooled && isPinnedSlot(selected) && (
                  <span className="badge origin pinned-slot">独占槽位</span>
                )}
                <span className={`badge ${stateCode}`}>
                  {stateName[stateCode] ?? stateCode}
                </span>
                <button
                  type="button"
                  className="id-copy-chip"
                  title="点击复制卡片 ID"
                  onClick={() => onCopy?.(selected.id)}
                >
                  <code>{selected.id}</code>
                  <Copy size={11} />
                </button>
              </div>

              <div className="detail-header-actions">
                {isDirty && (
                  <>
                    <span className="dirty-pill" role="status"><i />有未保存更改</span>
                    <Button size="sm" variant="ghost" disabled={saving} onClick={discardDraft}>放弃更改</Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant={isDirty || savedFlash ? 'default' : 'outline'}
                  disabled={saving || !isDirty || hasValidationError}
                  onClick={() => void handleSave()}
                >
                  {saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                  {savedFlash && !isDirty ? '已保存' : '保存修改'}
                </Button>
                {confirmDelete ? (
                  <span className="delete-confirm-inline">
                    <Button size="sm" disabled={saving || removing} onClick={() => void confirmRemove()}>
                      {removing ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                      确认移除
                    </Button>
                    <Button size="sm" variant="ghost" disabled={removing} onClick={() => setConfirmDelete(false)}>
                      取消
                    </Button>
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={saving || removing}
                    aria-label={`移除 ${title}`}
                    onClick={() => setConfirmDelete(true)}
                  >
                    <Trash2 size={13} />移除卡片
                  </Button>
                )}
              </div>
            </div>

            <div className="detail-scroll">
              <div className="profile-form-compact">
                {editError && <div role="alert" className="error-box">{editError}</div>}

                {pendingTarget && (
                  <div className="card-switch-guard" role="alert">
                    <div className="card-switch-guard-text">
                      <AlertTriangle size={14} />
                      <span>
                        「{title}」有未保存更改，切换到「{projectLabel(pendingTarget)}」前如何处理？
                      </span>
                    </div>
                    <div className="card-switch-guard-actions">
                      <Button
                        size="sm"
                        variant="default"
                        disabled={saving || hasValidationError}
                        onClick={async () => {
                          const target = pendingTarget.id;
                          const ok = await handleSave();
                          if (ok) {
                            setPendingSwitchId(null);
                            setSelectedId(target);
                          }
                        }}
                      >
                        保存并切换
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={saving}
                        onClick={() => {
                          const target = pendingTarget.id;
                          discardDraft();
                          setPendingSwitchId(null);
                          setSelectedId(target);
                        }}
                      >
                        放弃修改并切换
                      </Button>
                      <Button size="sm" variant="ghost" disabled={saving} onClick={() => setPendingSwitchId(null)}>
                        继续编辑
                      </Button>
                    </div>
                  </div>
                )}

                {confirmDelete && (
                  <div className="inline-menu release-confirm">
                    <strong>移除这张卡片？</strong>
                    <small>
                      {pooled && isPinnedSlot(selected)
                        ? '从 Launcher 列表移除卡片，并自动解除独占保护锁与清理专属入口软链；槽位工作副本目录原地留在工程池中供后续复用（请先关闭占用此目录的 IDE 或工具）。'
                        : '只从 Launcher 列表移除，不会删除目录、槽位或 SVN 内容；以后可以重新添加。'}
                    </small>
                  </div>
                )}

                <section className="card-identity-box" aria-label="工程身份与路径">
                  <div className="identity-lock">
                    <ShieldCheck size={14} />
                    <span>{local ? `直连目录 ${selected.root}` : `工程池分支 ${selected.branch}`}</span>
                    {pooled && (
                      <span className="muted">
                        · {resolvePoolLabel(selected, settings)}
                        {info?.slotId ? ` · 槽位 ${info.slotId}` : ''}
                      </span>
                    )}
                  </div>
                  <small className="muted">
                    {local
                      ? '直连目录是工程身份，由你自己管理；更换目录请移除卡片后重新添加。'
                      : '显示名称与入口目录名解耦：显示名称可随意写中文备注，入口目录名仅支持 ASCII（保存时自动对齐软链；若正有 IDE 或工具占用，请先关闭应用）。'}
                  </small>
                  {(path || (pooled && physicalPath)) && (
                    <div className="card-path-lines">
                      {path && (
                        <div className="path-line">
                          <span title={path}>{path}</span>
                          {pooled && physicalPath && <span className="path-kind">入口</span>}
                          {onCopy && (
                            <button
                              type="button"
                              title={local ? '复制目录路径' : pooled && physicalPath ? '复制稳定路径（链接入口）' : '复制稳定路径'}
                              aria-label={local ? '复制目录路径' : pooled && physicalPath ? '复制稳定路径（链接入口）' : '复制稳定路径'}
                              onClick={() => onCopy(path)}
                            >
                              <Copy size={13} />
                            </button>
                          )}
                        </div>
                      )}
                      {pooled && physicalPath && (
                        <div className="path-line">
                          <span title={physicalPath}>{physicalPath}</span>
                          <span className="path-kind">物理</span>
                          {onCopy && (
                            <button
                              type="button"
                              title="复制物理路径（槽位目录）"
                              aria-label="复制物理路径（槽位目录）"
                              onClick={() => onCopy(physicalPath)}
                            >
                              <Copy size={13} />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {selected.issue && (
                    <div className="row-note warn" role="status">
                      <AlertTriangle size={12} />
                      <span>{selected.issue}</span>
                    </div>
                  )}
                  {pooled && info?.linkDrift && info.expectedLinkName && (
                    <div className="row-note warn" role="status">
                      <AlertTriangle size={12} />
                      <span>入口软链尚未同步（期望 work/{info.expectedLinkName}），关闭占用后保存即可对齐。</span>
                    </div>
                  )}
                </section>

                <div className="form-grid-2">
                  <Field label="显示名称" hint={pooled ? '仅用于界面展示，可填写中文或需求说明' : '留空将显示目录名'}>
                    <input value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} />
                  </Field>
                  <Field label="自定义标签" hint="用英文逗号分隔">
                    <input
                      value={draft.tagsText}
                      placeholder="例如：常用, 联调"
                      onChange={e => setDraft({ ...draft, tagsText: e.target.value })}
                    />
                  </Field>
                </div>

                {pooled && (
                  <div className="field">
                    <Field
                      label="入口目录名（ASCII）"
                      hint={`留空默认跟随分支（${branchDirName(selected.branch)}），例如 trunk-verify`}
                    >
                      <input
                        value={draft.linkName}
                        placeholder={`留空默认 ${branchDirName(selected.branch)}`}
                        onChange={e => setDraft({ ...draft, linkName: e.target.value })}
                      />
                    </Field>
                    {selected.poolRoot && (
                      <small className="muted">
                        对应稳定入口：{normalizeRoot(selected.poolRoot)}/work/{draftPreviewLink}
                      </small>
                    )}
                    {draftLinkInvalid && (
                      <small className="row-note warn" role="status">
                        <AlertTriangle size={12} />
                        <span>{LINK_NAME_ERROR}</span>
                      </small>
                    )}
                    {draftCopyMissingLink && (
                      <small className="row-note warn" role="status">
                        <AlertTriangle size={12} />
                        <span>独立槽位副本须填写英文入口目录名</span>
                      </small>
                    )}
                    {duplicateLinkCard && (
                      <small className="row-note warn" role="status">
                        <AlertTriangle size={12} />
                        <span>
                          该工程池已存在入口「{draftPreviewLink}」（{projectLabel(duplicateLinkCard)}），请更换入口目录名。
                        </span>
                      </small>
                    )}
                  </div>
                )}

                <Field
                  label="卡片备注"
                  hint="可记录当前需求、协议版本或注意事项，始终跟随卡片，切分支不丢失"
                >
                  <textarea
                    rows={3}
                    value={draft.note}
                    placeholder="例如：当前在调试协议兼容，注意先执行同步步骤"
                    onChange={e => setDraft({ ...draft, note: e.target.value })}
                  />
                  {noteTooLong && (
                    <small className="row-note warn" role="status">
                      <AlertTriangle size={12} />
                      <span>备注超过 2000 字限制（当前 {Array.from(draft.note).length} 字）。</span>
                    </small>
                  )}
                </Field>

                <div className="field">
                  <span>卡片策略</span>
                  <div className="card-policy-grid">
                    <label className={`add-toggle-card${draft.pinned ? ' checked' : ''}`}>
                      <input
                        type="checkbox"
                        checked={draft.pinned}
                        onChange={e => setDraft({ ...draft, pinned: e.target.checked })}
                      />
                      <span className="add-toggle-text">
                        <span className="add-toggle-title"><strong>置顶此工程</strong></span>
                        <small>在工程列表与卡片列表始终排在最前</small>
                      </span>
                    </label>
                    <label
                      className={`add-toggle-card${draft.claimable ? ' checked' : ''}`}
                      title="开启后这张卡片进入可认领席位池，支持在界面和 launcher-ctl seat 中占位/改占位/释占位"
                    >
                      <input
                        type="checkbox"
                        checked={draft.claimable}
                        onChange={e => setDraft({ ...draft, claimable: e.target.checked })}
                      />
                      <span className="add-toggle-text">
                        <span className="add-toggle-title"><strong>可认领席位</strong></span>
                        <small>允许在工程页或 CLI 中登记占位说明</small>
                      </span>
                    </label>
                    {pooled && (
                      <label
                        className={`add-toggle-card${draft.pinnedSlot ? ' checked' : ''}`}
                        title="开启后将在工程池挂持久保护锁：不自动收工、不被抢槽、定时任务默认跳过；随时可取消切回弹性共享"
                      >
                        <input
                          type="checkbox"
                          checked={draft.pinnedSlot}
                          onChange={e => setDraft({ ...draft, pinnedSlot: e.target.checked })}
                        />
                        <span className="add-toggle-text">
                          <span className="add-toggle-title"><strong>固定独占槽位（不自动收工 · 跳过定时任务）</strong></span>
                          <small>持久锁保护，可随时切回弹性共享</small>
                        </span>
                      </label>
                    )}
                  </div>
                </div>

                {(selected.setIds?.length ?? 0) > 0 && (
                  <section className="card-identity-box" aria-label="所属项目集">
                    <div className="field-head-inline">
                      <span>所属项目集（实际按钮由项目集挂接决定）</span>
                    </div>
                    <div className="card-set-chips">
                      {(selected.setIds ?? []).map(setId => {
                        const setObj = settings.sets.find(s => s.id === setId);
                        const label = setObj?.label ?? setId;
                        return onOpenSet ? (
                          <button
                            key={setId}
                            type="button"
                            className="card-set-chip"
                            onClick={() => onOpenSet(setId)}
                          >
                            <FolderKanban size={12} />
                            <span>{label}</span>
                          </button>
                        ) : (
                          <span key={setId} className="card-set-chip static">
                            <FolderKanban size={12} />
                            <span>{label}</span>
                          </span>
                        );
                      })}
                    </div>
                    <div className="tool-card-meta">
                      <span className="muted" style={{ fontSize: 11.5 }}>当前生效按钮：</span>
                      {effectivePreviewButtons.length ? effectivePreviewButtons.map(id => {
                        const prof = settings.apps.find(a => a.id === id);
                        return (
                          <span key={id} className="summary-pill">
                            {prof?.label ?? id}{prof && isChain(prof) ? '（链）' : ''}
                          </span>
                        );
                      }) : <span className="muted" style={{ fontSize: 11.5 }}>无</span>}
                    </div>
                    <small className="muted">
                      此工程属于项目集，卡片实际显示的按钮由项目集挂接决定；下方勾选仅在它未归入任何项目集时作为默认按钮。
                    </small>
                  </section>
                )}

                <div className="field">
                  <div className="field-head-inline">
                    <span>显示的按钮（已选 {draft.buttons.length}）</span>
                    {settings.apps.length > 6 && (
                      <input
                        className="inline-filter-input"
                        value={toolQuery}
                        onChange={e => setToolQuery(e.target.value)}
                        placeholder="筛选工具…"
                        aria-label="筛选工具"
                      />
                    )}
                  </div>
                  <div className="checkbox-grid checkbox-panel">
                    {eligibleApps.map(a => (
                      <label key={a.id}>
                        <input
                          type="checkbox"
                          checked={draft.buttons.includes(a.id)}
                          onChange={e => setDraft({
                            ...draft,
                            buttons: e.target.checked
                              ? [...draft.buttons, a.id]
                              : draft.buttons.filter(x => x !== a.id),
                          })}
                        />
                        {a.label}{isChain(a) ? '（链）' : isInternal(a) ? '（内部）' : ''}
                      </label>
                    ))}
                    {!eligibleApps.length && <span className="muted">没有匹配的工具</span>}
                  </div>
                </div>

                {metaEntries.length > 0 && (
                  <div className="field">
                    <div className="field-head-inline">
                      <span>工具状态徽章</span>
                      {removedMetaKeys.length > 0 && (
                        <button
                          type="button"
                          className="text-action"
                          onClick={() => setRemovedMetaKeys([])}
                        >
                          撤销清除
                        </button>
                      )}
                    </div>
                    {visibleMetaEntries.length > 0 ? (
                      <div className="repo-badges">
                        {visibleMetaEntries.map(([k, m]) => (
                          <span key={k} className={`meta-pill tone-${m.tone || 'info'}`}>
                            <b>{m.label || k}</b>
                            <span>{m.value}</span>
                            <button
                              type="button"
                              aria-label={`清除状态 ${m.label || k}`}
                              onClick={() => setRemovedMetaKeys(prev => [...prev, k])}
                            >
                              <X size={11} />
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <small className="muted">所有状态徽章将在保存后移除。</small>
                    )}
                    <small className="muted">
                      {removedMetaKeys.length > 0
                        ? `保存后将移除 ${removedMetaKeys.length} 个状态徽章。`
                        : '由工具按 key 自动写入，点击 × 可在保存时移除。'}
                    </small>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
