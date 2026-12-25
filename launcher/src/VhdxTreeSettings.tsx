import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, HardDrive, Layers, Plus, RefreshCw, Search, Shield, Trash2, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { api, native, type Pool } from './lib/api';
import {
  nextGenericBaseKey,
  type SlotRow,
  type SlotsAdminView,
  type VhdxAuditResult,
  type VhdxBaseSummary,
  type VhdxChildSummary,
} from './SlotsAdmin';

const fmtGiB = (value: number | null | undefined) =>
  value === null || value === undefined ? '—' : `${value.toFixed(1)} GiB`;

function branchDirName(raw: string): string {
  return raw.replace(/[\\/:*?"<>|\s]+/g, '_');
}

function globMatch(branch: string, pattern: string): boolean {
  const escaped = pattern
    .trim()
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (!escaped) return false;
  return new RegExp(`^${escaped}$`).test(branch.trim().toLowerCase());
}

export type RouteMatchResult =
  | { tier: 'exact'; base: VhdxBaseSummary; reason: string }
  | { tier: 'pattern'; base: VhdxBaseSummary; pattern: string }
  | { tier: 'none' };

export function simulateRoute(branchInput: string, bases: VhdxBaseSummary[]): RouteMatchResult {
  const branch = branchInput.trim();
  if (!branch) return { tier: 'none' };
  const normalized = branchDirName(branch);
  for (const base of bases) {
    if (base.baseKey === normalized) {
      return { tier: 'exact', base, reason: 'baseKey' };
    }
  }
  for (const base of bases) {
    const b = (base.branch || '').trim();
    if (b && (b === branch || branchDirName(b) === normalized)) {
      return { tier: 'exact', base, reason: 'branch' };
    }
  }
  for (const base of bases) {
    for (const pat of base.matchPatterns || []) {
      if (pat.trim() && globMatch(branch, pat)) {
        return { tier: 'pattern', base, pattern: pat };
      }
    }
  }
  return { tier: 'none' };
}

export function VhdxTreeSettings({
  pools,
  onError,
}: {
  pools: Pool[];
  onError: (e: string) => void;
}) {
  const [selectedPoolId, setSelectedPoolId] = useState<string>(() => pools[0]?.id ?? '');
  const [poolBaseCounts, setPoolBaseCounts] = useState<Record<string, { enabled: boolean; count: number }>>({});
  const [view, setView] = useState<SlotsAdminView | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [routeQuery, setRouteQuery] = useState('');

  // Pool-level [vhdx] policy editor
  const [editingCfg, setEditingCfg] = useState(false);
  const [rootsDraft, setRootsDraft] = useState('');
  const [baseBsDraft, setBaseBsDraft] = useState('4');
  const [childBsDraft, setChildBsDraft] = useState('1');
  const [defaultSizeDraft, setDefaultSizeDraft] = useState('1400');
  const [confirmClearCfg, setConfirmClearCfg] = useState(false);

  // Base-level rule editing & quick add chip
  const [editingBaseKey, setEditingBaseKey] = useState('');
  const [baseLabelDraft, setBaseLabelDraft] = useState('');
  const [baseTagsDraft, setBaseTagsDraft] = useState('');
  const [baseNoteDraft, setBaseNoteDraft] = useState('');
  const [baseBranchDraft, setBaseBranchDraft] = useState('');
  const [basePatternsDraft, setBasePatternsDraft] = useState('');
  const [quickRuleDrafts, setQuickRuleDrafts] = useState<Record<string, string>>({});
  const [confirmDeleteBase, setConfirmDeleteBase] = useState<VhdxBaseSummary | null>(null);
  const [deleteBaseInput, setDeleteBaseInput] = useState('');

  // Child-level actions
  const [audits, setAudits] = useState<Record<string, VhdxAuditResult>>({});
  const [confirmResetSlot, setConfirmResetSlot] = useState('');
  const [resetBlockSize, setResetBlockSize] = useState('');
  const [detachSlot, setDetachSlot] = useState<SlotRow | null>(null);
  const [detachInput, setDetachInput] = useState('');
  const [confirmDestroyChild, setConfirmDestroyChild] = useState<{ base: VhdxBaseSummary; child: VhdxChildSummary } | null>(null);
  const [destroyChildInput, setDestroyChildInput] = useState('');

  // Physical slot -> promote to base / attach to existing base
  const [convertSlot, setConvertSlot] = useState<SlotRow | null>(null);
  const [convertMode, setConvertMode] = useState<'new' | 'existing'>('new');
  const [convertStoreRoot, setConvertStoreRoot] = useState('');
  const [convertBaseKey, setConvertBaseKey] = useState('');
  const [convertLabel, setConvertLabel] = useState('');
  const [convertTags, setConvertTags] = useState('');
  const [convertNote, setConvertNote] = useState('');
  const [convertBranch, setConvertBranch] = useState('');
  const [convertPatterns, setConvertPatterns] = useState('');
  const [convertSizeGB, setConvertSizeGB] = useState('1400');
  const [convertAllowDirty, setConvertAllowDirty] = useState(false);
  const [convertCleanupBackup, setConvertCleanupBackup] = useState(true);
  const [convertExistingBase, setConvertExistingBase] = useState('');

  const userSelectedPoolRef = useRef(false);
  const autoSelectedRef = useRef(false);
  const loadSeqRef = useRef(0);

  const poolIdsKey = pools.map(p => `${p.id}\0${p.root}`).join('\n');
  const poolIds = useMemo(
    () => (poolIdsKey ? poolIdsKey.split('\n').map(line => line.split('\0')[0]) : []),
    [poolIdsKey],
  );

  // Probe pools once (or when pool list membership changes) to auto-select the first pool with VHDX enabled
  useEffect(() => {
    if (!native || !poolIds.length) return;
    let cancelled = false;
    void (async () => {
      const entries = await Promise.all(
        poolIds.map(async id => {
          try {
            const v = await api<SlotsAdminView>('GET', `/api/pools/${encodeURIComponent(id)}/slots-admin`);
            return [id, { enabled: Boolean(v.vhdx?.config), count: v.vhdx?.bases?.length ?? 0 }] as const;
          } catch {
            return [id, { enabled: false, count: 0 }] as const;
          }
        }),
      );
      if (cancelled) return;
      const nextCounts: Record<string, { enabled: boolean; count: number }> = {};
      let firstEnabled = '';
      for (const [id, info] of entries) {
        nextCounts[id] = info;
        if (info.enabled && !firstEnabled) firstEnabled = id;
      }
      setPoolBaseCounts(nextCounts);
      if (!autoSelectedRef.current) {
        autoSelectedRef.current = true;
        if (firstEnabled && !userSelectedPoolRef.current) {
          setSelectedPoolId(prev => (nextCounts[prev]?.enabled ? prev : firstEnabled));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [poolIds, poolIdsKey]);

  useEffect(() => {
    if (!poolIds.length) return;
    if (!poolIds.includes(selectedPoolId)) {
      userSelectedPoolRef.current = false;
      setSelectedPoolId(poolIds[0]);
    }
  }, [poolIds, selectedPoolId]);

  const activePool = pools.find(p => p.id === selectedPoolId) ?? pools[0] ?? null;
  const activePoolId = activePool?.id ?? '';
  const activePoolRoot = activePool?.root ?? '';
  const endpoint = activePoolId ? `/api/pools/${encodeURIComponent(activePoolId)}/slots-admin` : '';

  const load = useCallback(async (silent = false) => {
    const seq = ++loadSeqRef.current;
    if (!native || !endpoint) {
      setView(null);
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const v = await api<SlotsAdminView>('GET', endpoint);
      if (seq !== loadSeqRef.current) return;
      setView(v);
      if (activePoolId) {
        setPoolBaseCounts(prev => ({
          ...prev,
          [activePoolId]: { enabled: Boolean(v.vhdx?.config), count: v.vhdx?.bases?.length ?? 0 },
        }));
      }
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(String(e));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [activePoolId, activePoolRoot, endpoint]);

  useEffect(() => {
    setView(null);
    setAudits({});
    setMessage('');
    setError('');
    setEditingCfg(false);
    setEditingBaseKey('');
    setConvertSlot(null);
    setDetachSlot(null);
    setConfirmDeleteBase(null);
    setConfirmDestroyChild(null);
    setConfirmResetSlot('');
    void load();
  }, [load]);

  const hasActiveTasks = Boolean(view?.vhdx?.activeTasks?.length);
  useEffect(() => {
    if (!native || !hasActiveTasks) return;
    const timer = window.setInterval(() => {
      void load(true);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [hasActiveTasks, load]);

  const act = async (body: Record<string, unknown>) => {
    if (!endpoint) return;
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const r = await api<{ ok: boolean; summary: string; view: SlotsAdminView; audit?: VhdxAuditResult }>(
        'POST',
        endpoint,
        body,
      );
      setView(r.view);
      setMessage(r.summary);
      if (activePoolId) {
        setPoolBaseCounts(prev => ({
          ...prev,
          [activePoolId]: { enabled: Boolean(r.view.vhdx?.config), count: r.view.vhdx?.bases?.length ?? 0 },
        }));
      }
      if (body.action === 'vhdx-audit' && r.audit && typeof body.slot === 'string') {
        const slotKey = body.slot;
        const auditData = r.audit;
        setAudits(prev => ({ ...prev, [slotKey]: auditData }));
      }
      setEditingCfg(false);
      setConfirmClearCfg(false);
      setEditingBaseKey('');
      setConfirmDeleteBase(null);
      setDeleteBaseInput('');
      setConfirmDestroyChild(null);
      setDestroyChildInput('');
      setConfirmResetSlot('');
      setResetBlockSize('');
      setConvertSlot(null);
      setDetachSlot(null);
      setDetachInput('');
      if (body.action === 'vhdx-convert' || body.action === 'vhdx-detach' || body.action === 'vhdx-compact') {
        window.setTimeout(() => void load(true), 800);
      }
    } catch (e) {
      const text = String(e);
      setError(text);
      onError(text);
    } finally {
      setBusy(false);
    }
  };

  const bases = view?.vhdx?.bases ?? [];
  const slots = view?.slots ?? [];
  const physicalSlots = useMemo(() => slots.filter(s => !s.vhdx), [slots]);
  const slotByChildKey = useMemo(() => {
    const map = new Map<string, SlotRow>();
    for (const s of slots) {
      if (s.vhdx) map.set(`${s.vhdx.base}/${s.vhdx.child}`, s);
    }
    return map;
  }, [slots]);

  const routeResult = useMemo(() => simulateRoute(routeQuery, bases), [routeQuery, bases]);

  const totalChildren = bases.reduce((sum, b) => sum + b.childrenCount, 0);

  const openCfgEditor = () => {
    const cfg = view?.vhdx?.config;
    const roots = cfg?.storeRoots?.length ? cfg.storeRoots : cfg?.storeRoot ? [cfg.storeRoot] : [];
    setRootsDraft(roots.join('\n'));
    setBaseBsDraft(String(cfg?.baseBlockSizeMB ?? 4));
    setChildBsDraft(String(cfg?.childBlockSizeMB ?? 1));
    setDefaultSizeDraft(String(cfg?.defaultBaseSizeGB ?? 1400));
    setConfirmClearCfg(false);
    setEditingCfg(true);
    setError('');
  };

  const submitCfg = () => {
    const storeRoots = rootsDraft.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!storeRoots.length) {
      setError('至少需要填写一个 VHDX 母盘目录');
      return;
    }
    const baseBlockSizeMB = Number(baseBsDraft);
    const childBlockSizeMB = Number(childBsDraft);
    const defaultBaseSizeGB = Number(defaultSizeDraft);
    if (!Number.isInteger(baseBlockSizeMB) || baseBlockSizeMB < 1 || !Number.isInteger(childBlockSizeMB) || childBlockSizeMB < 1) {
      setError('块大小须为正整数（1..256 的 2 的幂）');
      return;
    }
    if (!Number.isInteger(defaultBaseSizeGB) || defaultBaseSizeGB < 100) {
      setError('默认母盘上限须为不小于 100 的整数（GiB）');
      return;
    }
    void act({
      action: 'vhdx-config-set',
      storeRoots,
      baseBlockSizeMB,
      childBlockSizeMB,
      defaultBaseSizeGB,
      createDirs: true,
    });
  };

  const openConvert = (slot: SlotRow, mode: 'new' | 'existing') => {
    const cfg = view?.vhdx?.config;
    const roots = cfg?.storeRoots?.length ? cfg.storeRoots : cfg?.storeRoot ? [cfg.storeRoot] : [];
    setConvertSlot(slot);
    setConvertMode(mode);
    setConvertStoreRoot(roots[0] || '');
    setConvertBaseKey(nextGenericBaseKey(bases, view?.vhdx?.nextBaseKey));
    setConvertLabel('');
    setConvertTags('');
    setConvertNote('');
    setConvertBranch(slot.branch || '');
    setConvertPatterns('');
    setConvertSizeGB(String(cfg?.defaultBaseSizeGB ?? 1400));
    setConvertAllowDirty(false);
    setConvertCleanupBackup(true);
    setConvertExistingBase(bases[0]?.baseKey || '');
    setDetachSlot(null);
  };

  const submitConvert = () => {
    if (!convertSlot) return;
    if (convertMode === 'existing') {
      if (!convertExistingBase) {
        setError('请选择要挂载的已有隐藏母盘');
        return;
      }
      void act({
        action: 'vhdx-convert',
        slot: convertSlot.id,
        existingBaseKey: convertExistingBase,
        cleanupBackup: convertCleanupBackup,
      });
      return;
    }
    const baseKey = convertBaseKey.trim();
    if (!baseKey) {
      setError('母盘键名不能为空');
      return;
    }
    const sizeGB = Number(convertSizeGB);
    if (!Number.isInteger(sizeGB) || sizeGB < 100) {
      setError('母盘虚拟上限须为不小于 100 的整数（GiB）');
      return;
    }
    const matchPatterns = convertPatterns.split(/[,;\r\n]+/).map(s => s.trim()).filter(Boolean);
    const tags = convertTags.split(/[,;\r\n]+/).map(s => s.trim()).filter(Boolean);
    void act({
      action: 'vhdx-convert',
      slot: convertSlot.id,
      storeRoot: convertStoreRoot.trim(),
      baseKey,
      label: convertLabel.trim(),
      tags,
      note: convertNote.trim(),
      branch: convertBranch.trim(),
      matchPatterns,
      sizeGB,
      allowDirty: convertAllowDirty,
      cleanupBackup: convertCleanupBackup,
    });
  };

  const addQuickRule = (base: VhdxBaseSummary) => {
    const raw = (quickRuleDrafts[base.baseKey] || '').trim();
    if (!raw) return;
    const additions = raw.split(/[,;\r\n]+/).map(s => s.trim()).filter(Boolean);
    const existing = base.matchPatterns ?? [];
    const seen = new Set(existing.map(p => p.toLowerCase()));
    const merged = [...existing];
    for (const pat of additions) {
      if (!seen.has(pat.toLowerCase())) {
        seen.add(pat.toLowerCase());
        merged.push(pat);
      }
    }
    setQuickRuleDrafts(prev => ({ ...prev, [base.baseKey]: '' }));
    void act({
      action: 'vhdx-base-meta',
      baseKey: base.baseKey,
      storeDir: base.storeDir,
      branch: base.branch || '',
      matchPatterns: merged,
    });
  };

  const removeRuleChip = (base: VhdxBaseSummary, pattern: string) => {
    const next = (base.matchPatterns ?? []).filter(p => p !== pattern);
    void act({
      action: 'vhdx-base-meta',
      baseKey: base.baseKey,
      storeDir: base.storeDir,
      branch: base.branch || '',
      matchPatterns: next,
    });
  };

  if (!pools.length) {
    return (
      <div className="vhdx-workbench">
        <p className="muted">还没有登记任何工程池，请先在「工程池」添加。</p>
      </div>
    );
  }

  return (
    <div className="vhdx-workbench">
      {/* Top bar: pool tabs + route simulator + policy actions */}
      <div className="vhdx-toolbar">
        <div className="vhdx-pool-tabs" role="tablist" aria-label="选择工程池">
          {pools.map(p => {
            const info = poolBaseCounts[p.id];
            const active = activePool?.id === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`vhdx-pool-tab${active ? ' active' : ''}`}
                onClick={() => {
                  userSelectedPoolRef.current = true;
                  setSelectedPoolId(p.id);
                }}
              >
                <Layers size={13} />
                <span>{p.label || p.id}</span>
                {info?.enabled && <span className="badge info">{info.count} 母盘</span>}
              </button>
            );
          })}
        </div>

        <div className="vhdx-toolbar-actions">
          <div className="vhdx-route-sim">
            <Search size={13} className="muted" />
            <input
              aria-label="测试分支路由"
              value={routeQuery}
              placeholder="输入分支名测试派生路由…"
              spellCheck={false}
              onChange={e => setRouteQuery(e.target.value)}
            />
            {routeQuery.trim() && (
              <span
                className={`badge ${
                  routeResult.tier === 'exact' ? 'ok' : routeResult.tier === 'pattern' ? 'info' : 'unchecked'
                }`}
              >
                {routeResult.tier === 'exact'
                  ? `精确直出 → ${routeResult.base.label ? `${routeResult.base.label} (${routeResult.base.baseKey})` : routeResult.base.baseKey}`
                  : routeResult.tier === 'pattern'
                    ? `亲缘派生 → ${routeResult.base.label ? `${routeResult.base.label} (${routeResult.base.baseKey})` : routeResult.base.baseKey} (${routeResult.pattern})`
                    : '未命中 → 物理槽位'}
              </span>
            )}
          </div>
          <Button size="sm" variant="ghost" disabled={busy || !native} onClick={openCfgEditor}>
            {view?.vhdx ? '配置策略' : '启用 VHDX'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || loading || !native} onClick={() => void load()}>
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            刷新
          </Button>
        </div>
      </div>

      {error && <p className="error-box" role="alert">{error}</p>}
      {message && <p className="vhdx-status-ok" role="status">{message}</p>}

      {/* Policy editor */}
      {editingCfg && (
        <div className="settings-card">
          <h2>[vhdx] 母盘目录与默认策略</h2>
          <div className="storage-form-row">
            <label className="storage-form-field path">
              <span>母盘目录列表（每行一个绝对路径，支持多盘）</span>
              <textarea
                aria-label="VHDX 母盘目录列表"
                rows={3}
                value={rootsDraft}
                disabled={busy}
                placeholder={'G:\\workspace\\Pool-VHDX\nE:\\pool\\vhdx'}
                onChange={e => setRootsDraft(e.target.value)}
              />
            </label>
          </div>
          <div className="storage-form-row">
            <label className="storage-form-field gib">
              <span>母盘块 (MB)</span>
              <input aria-label="母盘块大小" type="number" min={1} max={256} value={baseBsDraft} disabled={busy} onChange={e => setBaseBsDraft(e.target.value)} />
            </label>
            <label className="storage-form-field gib">
              <span>子盘块 (MB)</span>
              <input aria-label="子盘块大小" type="number" min={1} max={256} value={childBsDraft} disabled={busy} onChange={e => setChildBsDraft(e.target.value)} />
            </label>
            <label className="storage-form-field gib">
              <span>默认上限 (GiB)</span>
              <input aria-label="默认母盘上限" type="number" min={100} value={defaultSizeDraft} disabled={busy} onChange={e => setDefaultSizeDraft(e.target.value)} />
            </label>
          </div>
          <div className="edit-actions">
            <Button size="sm" disabled={busy} onClick={submitCfg}>保存策略</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditingCfg(false); setConfirmClearCfg(false); }}>取消</Button>
            {view?.vhdx && (
              confirmClearCfg ? (
                <>
                  <Button size="sm" disabled={busy} onClick={() => void act({ action: 'vhdx-config-clear' })}>确认关闭 [vhdx]</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmClearCfg(false)}>保留</Button>
                </>
              ) : (
                <Button size="sm" variant="ghost" className="text-action danger" disabled={busy} onClick={() => setConfirmClearCfg(true)}>关闭 [vhdx]</Button>
              )
            )}
          </div>
        </div>
      )}

      {/* Active background task banner */}
      {view?.vhdx?.activeTasks && view.vhdx.activeTasks.length > 0 && (
        <div className="vhdx-audit-box">
          {view.vhdx.activeTasks.map(t => (
            <div className="slot-row-main" key={t.id}>
              <span className="badge working">{t.toolLabel}</span>
              <span className="muted">{t.branch} · {t.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Visual Tree Topology */}
      {view && (
        <div className="vhdx-tree-canvas">
          {/* Root node */}
          <div className="vhdx-tree-root">
            <div className="vhdx-tree-root-head">
              <Layers size={16} />
              <strong>{activePool?.label || activePool?.id}</strong>
              <span className="badge info">{bases.length} 个母盘</span>
              <span className="badge ok">{totalChildren} 个派生子盘</span>
              <span className="badge unchecked">{physicalSlots.length} 个独立物理槽位</span>
            </div>
            {view.vhdx?.roots && view.vhdx.roots.length > 0 ? (
              <div className="vhdx-roots-row">
                {view.vhdx.roots.map(rt => (
                  <small className="muted vhdx-disk-pill" key={rt.path}>
                    <HardDrive size={12} />
                    <code>{rt.path}</code>
                    <span>可用 {fmtGiB(rt.freeGiB)} / {fmtGiB(rt.totalGiB)}</span>
                  </small>
                ))}
              </div>
            ) : !view.vhdx ? (
              <small className="muted">该工程池尚未启用 VHDX 隐藏母盘，点击右上角「启用 VHDX」配置母盘目录。</small>
            ) : null}
          </div>

          <div className="vhdx-tree-branches">
            {/* Level-1: Hidden bases */}
            {bases.map(b => {
              const isMatchedBase = routeResult.tier !== 'none' && routeResult.base.baseKey === b.baseKey;
              const isExactMatch = isMatchedBase && routeResult.tier === 'exact';
              const matchedPattern = routeResult.tier === 'pattern' && routeResult.base.baseKey === b.baseKey ? routeResult.pattern : '';
              const isEditingMeta = editingBaseKey === b.baseKey;
              const isConfirmDel = confirmDeleteBase?.baseKey === b.baseKey;

              return (
                <div className="vhdx-tree-branch" key={`${b.storeDir}|${b.baseKey}`}>
                  <div className={`vhdx-tree-node vhdx-node-base${isMatchedBase ? ' matched' : ''}`}>
                    <div className="vhdx-node-head">
                      <div className="vhdx-node-title">
                        <Shield size={15} />
                        <strong>{b.label || b.baseKey}</strong>
                        {b.label && <code>{b.baseKey}</code>}
                        {(b.tags ?? []).map(tag => (
                          <span className="badge info" key={tag}>{tag}</span>
                        ))}
                        <span className={`badge ${b.readonly ? 'ok' : 'failed'}`}>{b.readonly ? '只读 +R' : '可写'}</span>
                        {b.pendingDaily && <span className="badge working">维护中</span>}
                        {isExactMatch && <span className="badge ok">精确命中</span>}
                        {matchedPattern && <span className="badge info">亲缘命中</span>}
                        <span className="muted">
                          {b.baseSizeGB ?? '—'} GiB · 增量链 {b.chainDepth} 层 · 位于 <code>{b.storeDir}</code>
                        </span>
                      </div>
                      <div className="slot-row-actions">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => {
                            if (isEditingMeta) {
                              setEditingBaseKey('');
                            } else {
                              setEditingBaseKey(b.baseKey);
                              setBaseLabelDraft(b.label || '');
                              setBaseTagsDraft((b.tags || []).join(', '));
                              setBaseNoteDraft(b.note || '');
                              setBaseBranchDraft(b.branch || '');
                              setBasePatternsDraft((b.matchPatterns || []).join(', '));
                              setConfirmDeleteBase(null);
                            }
                          }}
                        >
                          编辑信息
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy || b.chainDepth === 0 || b.childrenCount > 0 || Boolean(b.pendingDaily)}
                          title={b.childrenCount > 0 ? '存在活跃子盘时不可合并' : b.chainDepth === 0 ? '已是最简母盘' : '合并增量链'}
                          onClick={() => void act({ action: 'vhdx-compact', baseKey: b.baseKey, storeDir: b.storeDir })}
                        >
                          合并增量链
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-action danger"
                          disabled={busy || b.childrenCount > 0 || Boolean(b.pendingDaily)}
                          title={b.childrenCount > 0 ? '仍有子盘依赖，不可删除' : '删除隐藏母盘'}
                          onClick={() => {
                            setConfirmDeleteBase(isConfirmDel ? null : b);
                            setDeleteBaseInput('');
                            setEditingBaseKey('');
                          }}
                        >
                          <Trash2 size={13} />
                          删除母盘
                        </Button>
                      </div>
                    </div>

                    {b.note && !isEditingMeta && (
                      <small className="muted">{b.note}</small>
                    )}

                    {/* Inline full rule & metadata edit form */}
                    {isEditingMeta && (
                      <div className="storage-form-box">
                        <div className="storage-form-row">
                          <label className="storage-form-field path">
                            <span>显示名称</span>
                            <input aria-label={`母盘 ${b.baseKey} 显示名称`} value={baseLabelDraft} disabled={busy} placeholder="如 主干母盘 / Pub 分支母盘" onChange={e => setBaseLabelDraft(e.target.value)} />
                          </label>
                          <label className="storage-form-field path">
                            <span>标签（逗号分隔）</span>
                            <input aria-label={`母盘 ${b.baseKey} 标签`} value={baseTagsDraft} disabled={busy} placeholder="如 主干, pub, ty, S2" onChange={e => setBaseTagsDraft(e.target.value)} />
                          </label>
                        </div>
                        <div className="storage-form-row">
                          <label className="storage-form-field path">
                            <span>备注说明</span>
                            <input aria-label={`母盘 ${b.baseKey} 备注`} value={baseNoteDraft} disabled={busy} placeholder="说明该母盘用途或基准来源" onChange={e => setBaseNoteDraft(e.target.value)} />
                          </label>
                        </div>
                        <div className="storage-form-row">
                          <label className="storage-form-field path">
                            <span>精确关联分支（定时任务只匹配此分支）</span>
                            <input aria-label={`母盘 ${b.baseKey} 关联分支`} value={baseBranchDraft} disabled={busy} onChange={e => setBaseBranchDraft(e.target.value)} />
                          </label>
                          <label className="storage-form-field path">
                            <span>亲缘通配规则（逗号分隔，仅新建子盘时生效）</span>
                            <input aria-label={`母盘 ${b.baseKey} 亲缘规则`} value={basePatternsDraft} disabled={busy} placeholder="App_Daily, Dev_*" onChange={e => setBasePatternsDraft(e.target.value)} />
                          </label>
                        </div>
                        <div className="edit-actions">
                          <Button
                            size="sm"
                            disabled={busy}
                            onClick={() => void act({
                              action: 'vhdx-base-meta',
                              baseKey: b.baseKey,
                              storeDir: b.storeDir,
                              label: baseLabelDraft.trim(),
                              tags: baseTagsDraft.split(/[,;\r\n]+/).map(s => s.trim()).filter(Boolean),
                              note: baseNoteDraft.trim(),
                              branch: baseBranchDraft.trim(),
                              matchPatterns: basePatternsDraft.split(/[,;\r\n]+/).map(s => s.trim()).filter(Boolean),
                            })}
                          >
                            保存规则
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setEditingBaseKey('')}>取消</Button>
                        </div>
                      </div>
                    )}

                    {/* Confirm delete base */}
                    {isConfirmDel && (
                      <div className="purge-confirm-box">
                        <p><strong>二次确认：永久删除隐藏母盘</strong> <code>{b.storeDir}</code>（约 {b.baseSizeGB ?? '—'} GiB），删除后无法恢复。</p>
                        <div className="purge-confirm-row">
                          <input
                            aria-label={`确认删除母盘 ${b.baseKey}`}
                            value={deleteBaseInput}
                            disabled={busy}
                            placeholder={`请输入母盘名称 ${b.baseKey}`}
                            onChange={e => setDeleteBaseInput(e.target.value)}
                          />
                          <Button
                            size="sm"
                            disabled={busy || deleteBaseInput.trim() !== b.baseKey}
                            onClick={() => void act({
                              action: 'vhdx-base-delete',
                              baseKey: b.baseKey,
                              storeDir: b.storeDir,
                              confirmBaseKey: deleteBaseInput.trim(),
                            })}
                          >
                            确认删除母盘
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => { setConfirmDeleteBase(null); setDeleteBaseInput(''); }}>取消</Button>
                        </div>
                      </div>
                    )}

                    {/* Sub-tree: Routing Rules + Derived Children */}
                    <div className="vhdx-tree-children">
                      <div className="vhdx-tree-leaf vhdx-leaf-rules">
                        <div className="vhdx-rule-line">
                          <GitBranch size={13} className="muted" />
                          <span className="vhdx-rule-label">主分支</span>
                          <span className={`vhdx-chip exact${isExactMatch ? ' matched' : ''}`}>
                            {b.branch || '（未设置）'}
                          </span>
                          <small className="muted">凌晨自动更新此分支</small>
                        </div>
                        <div className="vhdx-rule-line">
                          <span className="vhdx-rule-label">亲缘派生</span>
                          {(b.matchPatterns ?? []).map(pat => (
                            <span className={`vhdx-chip${matchedPattern === pat ? ' matched' : ''}`} key={pat}>
                              <code>{pat}</code>
                              <button
                                type="button"
                                aria-label={`移除规则 ${pat}`}
                                disabled={busy}
                                onClick={() => removeRuleChip(b, pat)}
                              >
                                <X size={11} />
                              </button>
                            </span>
                          ))}
                          <span className="vhdx-quick-add">
                            <input
                              aria-label={`为 ${b.baseKey} 添加亲缘规则`}
                              value={quickRuleDrafts[b.baseKey] || ''}
                              disabled={busy}
                              placeholder="+ 添加规则（如 Dev_*）"
                              onChange={e => setQuickRuleDrafts(prev => ({ ...prev, [b.baseKey]: e.target.value }))}
                              onKeyDown={e => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  addQuickRule(b);
                                }
                              }}
                            />
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy || !(quickRuleDrafts[b.baseKey] || '').trim()}
                              onClick={() => addQuickRule(b)}
                            >
                              <Plus size={12} />
                            </Button>
                          </span>
                        </div>
                      </div>

                      {(b.children ?? []).map(ch => {
                        const boundSlot = slotByChildKey.get(`${b.baseKey}/${ch.name}`);
                        const isResetting = boundSlot && confirmResetSlot === boundSlot.id;
                        const isDetaching = boundSlot && detachSlot?.id === boundSlot.id;
                        const isDestroyingExt = confirmDestroyChild?.base.baseKey === b.baseKey && confirmDestroyChild?.child.name === ch.name;
                        const slotAudit = boundSlot ? audits[boundSlot.id] : undefined;

                        return (
                          <div className="vhdx-tree-leaf" key={ch.name}>
                            <div className="slot-row-main">
                              <span className="badge info">{boundSlot ? boundSlot.id : ch.name}</span>
                              <span className={`badge ${boundSlot ? 'ok' : 'blocked'}`}>
                                {boundSlot ? `槽位 · VHDX ${boundSlot.vhdx?.blockSizeMB ?? 1}MB` : '外部子盘'}
                              </span>
                              <span className="muted">
                                {boundSlot?.branch || ch.name} · {ch.sizeGB ?? '—'} GiB · <code>{ch.mount || '未挂载'}</code>
                              </span>
                              <div className="slot-row-actions">
                                {boundSlot ? (
                                  <>
                                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ action: 'vhdx-audit', slot: boundSlot.id })}>
                                      空间审计
                                    </Button>
                                    {isResetting ? (
                                      <>
                                        <select
                                          aria-label={`${boundSlot.id} 重置块大小`}
                                          value={resetBlockSize || String(boundSlot.vhdx?.blockSizeMB ?? 1)}
                                          disabled={busy}
                                          onChange={e => setResetBlockSize(e.target.value)}
                                        >
                                          <option value="1">1 MB</option>
                                          <option value="2">2 MB</option>
                                          <option value="4">4 MB</option>
                                        </select>
                                        <Button
                                          size="sm"
                                          disabled={busy}
                                          onClick={() => void act({
                                            action: 'vhdx-reset',
                                            slot: boundSlot.id,
                                            blockSizeMB: Number(resetBlockSize || boundSlot.vhdx?.blockSizeMB || 1),
                                          })}
                                        >
                                          确认重置
                                        </Button>
                                        <Button size="sm" variant="ghost" onClick={() => { setConfirmResetSlot(''); setResetBlockSize(''); }}>取消</Button>
                                      </>
                                    ) : (
                                      <Button
                                        size="sm"
                                        variant="ghost"
                                        disabled={busy}
                                        onClick={() => {
                                          setConfirmResetSlot(boundSlot.id);
                                          setResetBlockSize(String(boundSlot.vhdx?.blockSizeMB ?? 1));
                                          setDetachSlot(null);
                                        }}
                                      >
                                        重置子盘
                                      </Button>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      disabled={busy}
                                      onClick={() => {
                                        if (isDetaching) {
                                          setDetachSlot(null);
                                          setDetachInput('');
                                        } else {
                                          setDetachSlot(boundSlot);
                                          setDetachInput('');
                                          setConfirmResetSlot('');
                                        }
                                      }}
                                    >
                                      转回物理
                                    </Button>
                                  </>
                                ) : (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="text-action danger"
                                    disabled={busy}
                                    onClick={() => {
                                      setConfirmDestroyChild(isDestroyingExt ? null : { base: b, child: ch });
                                      setDestroyChildInput('');
                                    }}
                                  >
                                    卸载销毁
                                  </Button>
                                )}
                              </div>
                            </div>

                            {slotAudit && (
                              <div className="vhdx-audit-box">
                                <div className="disk-metrics">
                                  <span>总大小 <strong>{slotAudit.batSummary.fileSizeGB} GiB</strong></span>
                                  <span>块大小 <strong>{slotAudit.batSummary.blockSizeMB} MiB</strong></span>
                                  <span>FULL <strong>{slotAudit.batSummary.fullGB} GiB</strong></span>
                                  <span>PARTIAL <strong>{slotAudit.batSummary.partialAllocatedGB} GiB</strong>（实际脏 {slotAudit.batSummary.partialTrueDirtyGB} GiB · {slotAudit.batSummary.writeAmplificationRatio}x）</span>
                                </div>
                                {slotAudit.diagnostics?.map(d => (
                                  <small className={d.severity === 'warn' ? 'param-warn' : 'muted'} key={d.code}>
                                    [{d.code}] {d.message}
                                  </small>
                                ))}
                              </div>
                            )}

                            {isDetaching && boundSlot && (
                              <div className="purge-confirm-box">
                                <p><strong>转回普通物理目录</strong>：拷回 {boundSlot.id} 当前内容并销毁差分 VHDX 子盘。</p>
                                <div className="purge-confirm-row">
                                  <input
                                    aria-label={`确认转回物理目录 ${boundSlot.id}`}
                                    value={detachInput}
                                    disabled={busy}
                                    placeholder={`请输入槽位编号 ${boundSlot.id}`}
                                    onChange={e => setDetachInput(e.target.value)}
                                  />
                                  <Button
                                    size="sm"
                                    disabled={busy || detachInput.trim() !== boundSlot.id}
                                    onClick={() => void act({ action: 'vhdx-detach', slot: boundSlot.id, confirmSlot: detachInput.trim() })}
                                  >
                                    确认转回
                                  </Button>
                                  <Button size="sm" variant="ghost" onClick={() => { setDetachSlot(null); setDetachInput(''); }}>取消</Button>
                                </div>
                              </div>
                            )}

                            {isDestroyingExt && (
                              <div className="purge-confirm-box">
                                <p><strong>卸载并销毁外部子盘</strong> <code>{ch.vhdx}</code>（删除后无法恢复）。</p>
                                <div className="purge-confirm-row">
                                  <input
                                    aria-label={`确认销毁子盘 ${ch.name}`}
                                    value={destroyChildInput}
                                    disabled={busy}
                                    placeholder={`请输入子盘名称 ${ch.name}`}
                                    onChange={e => setDestroyChildInput(e.target.value)}
                                  />
                                  <Button
                                    size="sm"
                                    disabled={busy || destroyChildInput.trim() !== ch.name}
                                    onClick={() => void act({
                                      action: 'vhdx-child-destroy',
                                      baseKey: b.baseKey,
                                      storeDir: b.storeDir,
                                      child: ch.name,
                                      confirmChild: destroyChildInput.trim(),
                                    })}
                                  >
                                    确认销毁
                                  </Button>
                                  <Button size="sm" variant="ghost" onClick={() => { setConfirmDestroyChild(null); setDestroyChildInput(''); }}>取消</Button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {(b.children ?? []).length === 0 && (
                        <div className="vhdx-tree-leaf">
                          <small className="muted">当前还没有派生出任何子盘。</small>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Level-1: Unattached physical slots */}
            <div className="vhdx-tree-branch">
              <div className="vhdx-tree-node vhdx-node-physical">
                <div className="vhdx-node-head">
                  <div className="vhdx-node-title">
                    <HardDrive size={15} />
                    <strong>独立物理槽位（未接入母盘）</strong>
                    <span className="badge unchecked">{physicalSlots.length} 个</span>
                  </div>
                </div>
                <div className="vhdx-tree-children">
                  {physicalSlots.length === 0 && (
                    <div className="vhdx-tree-leaf">
                      <small className="muted">所有活跃槽位均已纳入 VHDX 母盘托管。</small>
                    </div>
                  )}
                  {physicalSlots.map(s => {
                    const isConverting = convertSlot?.id === s.id;
                    return (
                      <div className="vhdx-tree-leaf" key={s.id}>
                        <div className="slot-row-main">
                          <span className="badge info">{s.id}</span>
                          <span className="muted">
                            {s.branch || '（未定分支）'} · <code>{s.path || ''}</code>
                          </span>
                          {view.vhdx?.config && (
                            <div className="slot-row-actions">
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => (isConverting && convertMode === 'new' ? setConvertSlot(null) : openConvert(s, 'new'))}
                              >
                                升级为新母盘
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy || !bases.length}
                                onClick={() => (isConverting && convertMode === 'existing' ? setConvertSlot(null) : openConvert(s, 'existing'))}
                              >
                                挂到已有母盘
                              </Button>
                            </div>
                          )}
                        </div>

                        {isConverting && view.vhdx && (
                          <div className="storage-form-box">
                            <div className="edit-actions">
                              <Button size="sm" variant={convertMode === 'new' ? 'default' : 'ghost'} disabled={busy} onClick={() => setConvertMode('new')}>
                                建新母盘并切换
                              </Button>
                              <Button size="sm" variant={convertMode === 'existing' ? 'default' : 'ghost'} disabled={busy || !bases.length} onClick={() => setConvertMode('existing')}>
                                挂到已有母盘
                              </Button>
                            </div>
                            {convertMode === 'new' ? (
                              <>
                                <div className="storage-form-row">
                                  <label className="storage-form-field path">
                                    <span>目标母盘目录</span>
                                    <select aria-label={`${s.id} 目标母盘目录`} value={convertStoreRoot} disabled={busy} onChange={e => setConvertStoreRoot(e.target.value)}>
                                      {(view.vhdx.roots?.length
                                        ? view.vhdx.roots
                                        : (view.vhdx.config.storeRoots || [view.vhdx.config.storeRoot]).map(p => ({ path: p, exists: true, totalGiB: null, usedGiB: null, freeGiB: null }))
                                      ).map(rt => (
                                        <option value={rt.path} key={rt.path}>{rt.path}（可用 {fmtGiB(rt.freeGiB)}）</option>
                                      ))}
                                    </select>
                                  </label>
                                  <label className="storage-form-field path">
                                    <span>母盘编号（泛化目录名，如 b01）</span>
                                    <input aria-label={`${s.id} 母盘键名`} value={convertBaseKey} disabled={busy} onChange={e => setConvertBaseKey(e.target.value)} />
                                  </label>
                                  <label className="storage-form-field gib">
                                    <span>上限 (GiB)</span>
                                    <input aria-label={`${s.id} 母盘上限`} type="number" min={100} value={convertSizeGB} disabled={busy} onChange={e => setConvertSizeGB(e.target.value)} />
                                  </label>
                                </div>
                                <div className="storage-form-row">
                                  <label className="storage-form-field path">
                                    <span>显示名称</span>
                                    <input aria-label={`${s.id} 母盘显示名称`} value={convertLabel} disabled={busy} placeholder="如 主干母盘 / Pub 分支母盘" onChange={e => setConvertLabel(e.target.value)} />
                                  </label>
                                  <label className="storage-form-field path">
                                    <span>标签（逗号分隔）</span>
                                    <input aria-label={`${s.id} 母盘标签`} value={convertTags} disabled={busy} placeholder="如 主干, pub, ty" onChange={e => setConvertTags(e.target.value)} />
                                  </label>
                                </div>
                                <div className="storage-form-row">
                                  <label className="storage-form-field path">
                                    <span>备注说明</span>
                                    <input aria-label={`${s.id} 母盘备注`} value={convertNote} disabled={busy} placeholder="说明该母盘用途或基准来源" onChange={e => setConvertNote(e.target.value)} />
                                  </label>
                                </div>
                                <div className="storage-form-row">
                                  <label className="storage-form-field path">
                                    <span>精确关联分支</span>
                                    <input aria-label={`${s.id} 关联分支`} value={convertBranch} disabled={busy} onChange={e => setConvertBranch(e.target.value)} />
                                  </label>
                                  <label className="storage-form-field path">
                                    <span>亲缘通配规则（逗号分隔）</span>
                                    <input aria-label={`${s.id} 亲缘规则`} value={convertPatterns} disabled={busy} placeholder="App_Daily, Dev_*" onChange={e => setConvertPatterns(e.target.value)} />
                                  </label>
                                </div>
                                <label className="check-row">
                                  <input type="checkbox" checked={convertAllowDirty} disabled={busy} onChange={e => setConvertAllowDirty(e.target.checked)} />
                                  允许存在未提交改动时封装（通常不建议）
                                </label>
                              </>
                            ) : (
                              <div className="storage-form-row">
                                <label className="storage-form-field path">
                                  <span>选择已有隐藏母盘</span>
                                  <select aria-label={`${s.id} 已有隐藏母盘`} value={convertExistingBase} disabled={busy} onChange={e => setConvertExistingBase(e.target.value)}>
                                    {bases.map(b => (
                                      <option value={b.baseKey} key={b.baseKey}>{b.label ? `${b.label} (${b.baseKey})` : b.baseKey}{b.branch ? ` · ${b.branch}` : ''}</option>
                                    ))}
                                  </select>
                                </label>
                              </div>
                            )}
                            <label className="check-row">
                              <input type="checkbox" checked={convertCleanupBackup} disabled={busy} onChange={e => setConvertCleanupBackup(e.target.checked)} />
                              切换完成后自动后台清理旧物理备份（释放磁盘空间）
                            </label>
                            <div className="edit-actions">
                              <Button size="sm" disabled={busy} onClick={submitConvert}>开始后台转换</Button>
                              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConvertSlot(null)}>取消</Button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
