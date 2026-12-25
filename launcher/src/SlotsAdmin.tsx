import { useCallback, useEffect, useState } from 'react';
import { Button } from './components/ui/button';
import { api, native } from './lib/api';

export type VhdxSlotMeta = {
  base: string;
  child: string;
  vhdxPath: string;
  blockSizeMB: number;
};

export type VhdxConfigView = {
  storeRoot: string;
  storeRoots?: string[];
  baseBlockSizeMB: number;
  childBlockSizeMB: number;
  defaultBaseSizeGB?: number;
};

export type VhdxRootStat = {
  path: string;
  exists: boolean;
  totalGiB: number | null;
  usedGiB: number | null;
  freeGiB: number | null;
};

export type VhdxChildSummary = {
  name: string;
  vhdx: string;
  mount: string | null;
  createMethod?: string;
  sizeGB: number | null;
  createdAt?: string;
  note?: string;
};

export type VhdxActiveTask = {
  id: string;
  action: string;
  toolLabel: string;
  branch: string;
  state: string;
  message: string;
  logId?: string | null;
};

export type VhdxBaseSummary = {
  baseKey: string;
  label?: string;
  tags?: string[];
  note?: string;
  branch?: string;
  matchPatterns?: string[];
  storeRoot?: string;
  storeDir: string;
  basePath: string;
  baseSizeGB: number | null;
  readonly: boolean;
  head: string | null;
  chainDepth: number;
  dailyChain: string[];
  childrenCount: number;
  children?: VhdxChildSummary[];
  pendingDaily: Record<string, unknown> | null;
  blockSizeMB: number | null;
};

export function nextGenericBaseKey(bases: VhdxBaseSummary[], serverNext?: string | null): string {
  const hint = (serverNext || '').trim();
  if (hint) return hint;
  const used = new Set<number>();
  for (const b of bases) {
    const m = /^b(\d{2,})$/i.exec(b.baseKey.trim());
    if (m) used.add(Number(m[1]));
  }
  let idx = 1;
  while (used.has(idx)) idx += 1;
  return `b${String(idx).padStart(2, '0')}`;
}

export type VhdxAuditResult = {
  vhdx: string;
  batSummary: {
    fileSizeGB: number;
    blockSizeMB: number;
    fullGB: number;
    partialAllocatedGB: number;
    partialTrueDirtyGB: number;
    writeAmplificationRatio: number;
    partialSignatures?: Record<string, { blocks: number; allocatedGB: number }>;
  };
  attribution?: {
    ok: boolean;
    scanSec?: number;
    subtrees?: Array<{ subtree: string; allocatedGB: number; liveFiles: number }>;
  };
  diagnostics?: Array<{ severity: string; code: string; message: string }>;
};

export type SlotRow = {
  id: string;
  branch?: string;
  state?: string;
  phase?: string;
  path?: string;
  copy?: string | null;
  holds?: Array<{ id: string }>;
  variables?: Record<string, string>;
  vhdx?: VhdxSlotMeta | null;
};

export type RetiredRow = {
  id: string;
  path: string;
  branch: string;
  removedAt: string;
  status: 'kept' | 'purging' | 'failed';
  exists: boolean;
  lastError?: string | null;
};

export type Disk = {
  root: string;
  minFreeGiB: number;
  totalGiB?: number | null;
  usedGiB?: number | null;
  freeGiB: number | null;
  availableGiB?: number | null;
  usedPercent?: number | null;
  activeSlots?: number;
  retiredSlots?: number;
  error?: string;
};

export type SlotsAdminView = {
  slots: SlotRow[];
  retired?: RetiredRow[];
  disks: Disk[];
  maxSlots?: number | null;
  storage?: { roots?: Array<{ path: string; minFreeGiB: number }>; minFreeGiB?: number };
  vhdx?: {
    config: VhdxConfigView;
    roots?: VhdxRootStat[];
    bases: VhdxBaseSummary[];
    nextBaseKey?: string | null;
    activeTasks?: VhdxActiveTask[];
  };
};

const fmtGiB = (value: number | null | undefined) => (value === null || value === undefined ? '—' : `${value.toFixed(1)} GiB`);

const fmtTime = (iso: string) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleString('zh-CN', { hour12: false });
};

const varsText = (v?: Record<string, string>) => (v ? Object.entries(v).map(([k, val]) => `${k}=${val}`).join('\n') : '');
const parseVars = (text: string): Record<string, string> | string => {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
    const at = line.indexOf('=');
    const key = (at < 0 ? line : line.slice(0, at)).trim();
    if (!/^[a-z][a-z0-9_]*$/.test(key)) return `变量名不合法：${key}`;
    out[key] = (at < 0 ? '' : line.slice(at + 1)).trim();
  }
  return out;
};

const parseNonNegInt = (raw: string): number | string => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return '安全下限（GiB）须为不小于 0 的整数';
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) return '安全下限（GiB）须为不小于 0 的整数';
  return n;
};

function DiskCard({
  disk,
  totalDisks,
  busy,
  editing,
  confirmingRemove,
  editPath,
  editMinFree,
  editCreateDir,
  onStartEdit,
  onCancelEdit,
  onChangePath,
  onChangeMinFree,
  onChangeCreateDir,
  onSaveEdit,
  onStartRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  disk: Disk;
  totalDisks: number;
  busy: boolean;
  editing: boolean;
  confirmingRemove: boolean;
  editPath: string;
  editMinFree: string;
  editCreateDir: boolean;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onChangePath: (v: string) => void;
  onChangeMinFree: (v: string) => void;
  onChangeCreateDir: (v: boolean) => void;
  onSaveEdit: () => void;
  onStartRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}) {
  const accessible = disk.freeGiB !== null && disk.freeGiB !== undefined;
  const total = disk.totalGiB ?? null;
  const used = disk.usedGiB ?? null;
  const free = disk.freeGiB;
  const avail = disk.availableGiB ?? (accessible && free !== null ? Math.max(0, free - disk.minFreeGiB) : null);
  const lowSpace = accessible && free !== null && free < disk.minFreeGiB;
  const usedPct = total && total > 0 && used !== null ? Math.min(100, Math.max(0, (used / total) * 100)) : 0;
  const availPct = total && total > 0 && avail !== null ? Math.min(100 - usedPct, Math.max(0, (avail / total) * 100)) : 0;
  const reservePct = total && total > 0 && free !== null ? Math.min(100 - usedPct - availPct, Math.max(0, (Math.min(free, disk.minFreeGiB) / total) * 100)) : 0;
  const hasSlots = (disk.activeSlots ?? 0) > 0 || (disk.retiredSlots ?? 0) > 0;
  const canRemove = !hasSlots && totalDisks > 1;
  const removeReason = hasSlots
    ? '该目录下仍有槽位，请先处理槽位后再移除'
    : totalDisks <= 1
      ? '工程池至少需要保留一个存储目录'
      : '';

  return (
    <div className={`disk-card${lowSpace ? ' warn' : ''}`}>
      <div className="disk-card-head">
        <code>{disk.root}</code>
        <div className="disk-card-badges">
          {typeof disk.activeSlots === 'number' && <span className="badge info">本池 {disk.activeSlots} 槽</span>}
          {typeof disk.retiredSlots === 'number' && disk.retiredSlots > 0 && (
            <span className="badge blocked">已剔除 {disk.retiredSlots} 槽</span>
          )}
          {lowSpace && <span className="badge failed">低于安全下限</span>}
          <div className="disk-card-actions">
            <Button size="sm" variant="ghost" disabled={busy || !native} onClick={editing ? onCancelEdit : onStartEdit}>
              {editing ? '收起' : '编辑'}
            </Button>
            {confirmingRemove ? (
              <>
                <Button size="sm" disabled={busy} onClick={onConfirmRemove}>确认移除</Button>
                <Button size="sm" variant="ghost" onClick={onCancelRemove}>取消</Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="text-action danger"
                disabled={busy || !native || !canRemove}
                title={removeReason || '仅从 pool.toml 移除配置，不删物理目录'}
                onClick={onStartRemove}
              >
                移除
              </Button>
            )}
          </div>
        </div>
      </div>

      {accessible && total && total > 0 ? (
        <>
          <div className="disk-bar" aria-label={`${disk.root} 磁盘容量`}>
            <span className="disk-seg used" style={{ width: `${usedPct}%` }} title={`已分配/已用 ${fmtGiB(used)}`} />
            <span className="disk-seg avail" style={{ width: `${availPct}%` }} title={`可再分配 ${fmtGiB(avail)}`} />
            <span className={`disk-seg ${lowSpace ? 'low' : 'reserve'}`} style={{ width: `${reservePct}%` }} title={`安全下限保留 ${disk.minFreeGiB} GiB`} />
          </div>
          <div className="disk-metrics">
            <span>总大小 <strong>{fmtGiB(total)}</strong></span>
            <span>已分配/已用 <strong>{fmtGiB(used)}</strong>{disk.usedPercent != null ? ` (${disk.usedPercent}%)` : ''}</span>
            <span>剩余 <strong>{fmtGiB(free)}</strong></span>
            <span>下限 {disk.minFreeGiB} GiB · 可再分配 <strong>{fmtGiB(avail)}</strong></span>
          </div>
        </>
      ) : (
        <div className="disk-metrics">
          <span className="muted">
            剩余 {accessible ? fmtGiB(free) : '不可访问'} · 下限 {disk.minFreeGiB} GiB{disk.error ? ` · ${disk.error}` : ''}
          </span>
        </div>
      )}

      {confirmingRemove && (
        <small className="muted">
          将从 pool.toml 的 [storage].roots 移除 <code>{disk.root}</code>，磁盘上的物理文件夹保留不动。
        </small>
      )}

      {editing && (
        <div className="storage-form-box">
          <div className="storage-form-grid">
            <label className="storage-form-field path">
              <span>存储目录路径</span>
              <input
                aria-label={`编辑存储目录路径 ${disk.root}`}
                value={editPath}
                disabled={busy || hasSlots}
                placeholder="例如：G:\workspace\Pool-Slots"
                spellCheck={false}
                onChange={e => onChangePath(e.target.value)}
              />
            </label>
            <label className="storage-form-field gib">
              <span>安全下限（GiB）</span>
              <input
                aria-label={`编辑安全下限 ${disk.root}`}
                type="number"
                min={0}
                step={1}
                value={editMinFree}
                disabled={busy}
                onChange={e => onChangeMinFree(e.target.value)}
              />
            </label>
          </div>
          {hasSlots ? (
            <small className="muted">该目录下仍有槽位，路径已锁定（不会自动搬迁物理文件），此时仅可调整安全下限；如需更换目录请先处理槽位或直接新增目录。</small>
          ) : (
            <label className="check-row">
              <input type="checkbox" checked={editCreateDir} disabled={busy} onChange={e => onChangeCreateDir(e.target.checked)} />
              新路径不存在时自动创建目录
            </label>
          )}
          <div className="edit-actions">
            <Button size="sm" disabled={busy || !editPath.trim()} onClick={onSaveEdit}>保存修改</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={onCancelEdit}>取消</Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function SlotsAdmin({ id, onError, onOpenVhdx }: { id: string; onError: (e: string) => void; onOpenVhdx?: () => void }) {
  const endpoint = `/api/pools/${encodeURIComponent(id)}/slots-admin`;
  const [view, setView] = useState<SlotsAdminView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  // 槽位交互状态
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirmEvict, setConfirmEvict] = useState('');
  const [confirmForget, setConfirmForget] = useState('');
  const [confirmResetVhdx, setConfirmResetVhdx] = useState('');
  const [resetBlockSize, setResetBlockSize] = useState<string>('');
  const [vhdxAudits, setVhdxAudits] = useState<Record<string, VhdxAuditResult>>({});
  const [purgeTarget, setPurgeTarget] = useState<RetiredRow | null>(null);
  const [purgeInput, setPurgeInput] = useState('');

  // VHDX 配置与母盘/子盘管理状态
  const [editingVhdxCfg, setEditingVhdxCfg] = useState(false);
  const [vhdxRootsDraft, setVhdxRootsDraft] = useState('');
  const [vhdxBaseBsDraft, setVhdxBaseBsDraft] = useState('4');
  const [vhdxChildBsDraft, setVhdxChildBsDraft] = useState('1');
  const [vhdxDefaultSizeDraft, setVhdxDefaultSizeDraft] = useState('1400');
  const [confirmClearVhdxCfg, setConfirmClearVhdxCfg] = useState(false);

  const [editingBaseKey, setEditingBaseKey] = useState('');
  const [baseLabelDraft, setBaseLabelDraft] = useState('');
  const [baseTagsDraft, setBaseTagsDraft] = useState('');
  const [baseNoteDraft, setBaseNoteDraft] = useState('');
  const [baseBranchDraft, setBaseBranchDraft] = useState('');
  const [basePatternsDraft, setBasePatternsDraft] = useState('');
  const [expandedBaseKey, setExpandedBaseKey] = useState('');
  const [confirmDeleteBase, setConfirmDeleteBase] = useState<VhdxBaseSummary | null>(null);
  const [deleteBaseInput, setDeleteBaseInput] = useState('');
  const [confirmDestroyChild, setConfirmDestroyChild] = useState<{ base: VhdxBaseSummary; child: string } | null>(null);
  const [destroyChildInput, setDestroyChildInput] = useState('');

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

  const [detachSlot, setDetachSlot] = useState<SlotRow | null>(null);
  const [detachInput, setDetachInput] = useState('');

  // 存储目录增删改状态
  const [addingDisk, setAddingDisk] = useState(false);
  const [newDiskPath, setNewDiskPath] = useState('');
  const [newDiskMinFree, setNewDiskMinFree] = useState('');
  const [newDiskCreateDir, setNewDiskCreateDir] = useState(true);
  const [editingDisk, setEditingDisk] = useState<string | null>(null);
  const [editDiskPath, setEditDiskPath] = useState('');
  const [editDiskMinFree, setEditDiskMinFree] = useState('');
  const [editDiskCreateDir, setEditDiskCreateDir] = useState(true);
  const [confirmRemoveDisk, setConfirmRemoveDisk] = useState('');

  const load = useCallback(() => {
    if (!native) {
      setView({ slots: [], retired: [], disks: [], maxSlots: null });
      return;
    }
    void api<SlotsAdminView>('GET', endpoint).then(setView).catch(e => setError(String(e)));
  }, [endpoint]);

  useEffect(load, [load]);

  const hasPurging = Boolean(view?.retired?.some(r => r.status === 'purging'));
  const hasActiveVhdxTasks = Boolean(view?.vhdx?.activeTasks?.length);
  useEffect(() => {
    if (!native || (!hasPurging && !hasActiveVhdxTasks)) return;
    const timer = window.setInterval(load, 4000);
    return () => window.clearInterval(timer);
  }, [hasPurging, hasActiveVhdxTasks, load]);

  const act = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const r = await api<{ ok: boolean; summary: string; view: SlotsAdminView; taskId?: string; audit?: VhdxAuditResult }>('POST', endpoint, body);
      setView(r.view);
      setMessage(r.summary);
      if (body.action === 'vhdx-audit' && r.audit && typeof body.slot === 'string') {
        const slotKey = body.slot;
        const auditData = r.audit;
        setVhdxAudits(prev => ({ ...prev, [slotKey]: auditData }));
      }
      setEditing(null);
      setConfirmEvict('');
      setConfirmForget('');
      setConfirmResetVhdx('');
      setResetBlockSize('');
      setPurgeTarget(null);
      setPurgeInput('');
      setEditingVhdxCfg(false);
      setConfirmClearVhdxCfg(false);
      setEditingBaseKey('');
      setConfirmDeleteBase(null);
      setDeleteBaseInput('');
      setConfirmDestroyChild(null);
      setDestroyChildInput('');
      setConvertSlot(null);
      setDetachSlot(null);
      setDetachInput('');
      setAddingDisk(false);
      setNewDiskPath('');
      setEditingDisk(null);
      setConfirmRemoveDisk('');
      if (body.action === 'purge' || body.action === 'vhdx-convert' || body.action === 'vhdx-detach' || body.action === 'vhdx-compact') {
        window.setTimeout(load, 800);
      }
    } catch (e) {
      const text = String(e);
      setError(text);
      onError(text);
    } finally {
      setBusy(false);
    }
  };

  const saveVars = (slot: string) => {
    const vars = parseVars(draft);
    if (typeof vars === 'string') {
      setError(vars);
      return;
    }
    void act({ action: 'edit', slot, vars });
  };

  const submitAddDisk = () => {
    const trimmed = newDiskPath.trim();
    if (!trimmed) {
      setError('存储目录路径不能为空');
      return;
    }
    const minFree = parseNonNegInt(newDiskMinFree);
    if (typeof minFree === 'string') {
      setError(minFree);
      return;
    }
    void act({ action: 'storage-add', path: trimmed, minFreeGiB: minFree, createDir: newDiskCreateDir });
  };

  const submitEditDisk = (oldPath: string) => {
    const trimmed = editDiskPath.trim();
    if (!trimmed) {
      setError('存储目录路径不能为空');
      return;
    }
    const minFree = parseNonNegInt(editDiskMinFree);
    if (typeof minFree === 'string') {
      setError(minFree);
      return;
    }
    void act({
      action: 'storage-update',
      oldPath,
      path: trimmed,
      minFreeGiB: minFree,
      createDir: editDiskCreateDir,
    });
  };

  const openVhdxConfigEditor = () => {
    const cfg = view?.vhdx?.config;
    const roots = cfg?.storeRoots?.length ? cfg.storeRoots : (cfg?.storeRoot ? [cfg.storeRoot] : []);
    setVhdxRootsDraft(roots.join('\n'));
    setVhdxBaseBsDraft(String(cfg?.baseBlockSizeMB ?? 4));
    setVhdxChildBsDraft(String(cfg?.childBlockSizeMB ?? 1));
    setVhdxDefaultSizeDraft(String(cfg?.defaultBaseSizeGB ?? 1400));
    setConfirmClearVhdxCfg(false);
    setEditingVhdxCfg(true);
    setError('');
  };

  const submitVhdxConfig = () => {
    const storeRoots = vhdxRootsDraft.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (!storeRoots.length) {
      setError('至少需要填写一个 VHDX 母盘目录');
      return;
    }
    const baseBs = Number(vhdxBaseBsDraft);
    const childBs = Number(vhdxChildBsDraft);
    const defaultSize = Number(vhdxDefaultSizeDraft);
    if (!Number.isInteger(baseBs) || baseBs < 1 || !Number.isInteger(childBs) || childBs < 1) {
      setError('块大小须为正整数（1..256 的 2 的幂）');
      return;
    }
    if (!Number.isInteger(defaultSize) || defaultSize < 100) {
      setError('默认母盘上限须为不小于 100 的整数（GiB）');
      return;
    }
    void act({
      action: 'vhdx-config-set',
      storeRoots,
      baseBlockSizeMB: baseBs,
      childBlockSizeMB: childBs,
      defaultBaseSizeGB: defaultSize,
      createDirs: true,
    });
  };

  const openConvertForm = (slot: SlotRow) => {
    const cfg = view?.vhdx?.config;
    const roots = cfg?.storeRoots?.length ? cfg.storeRoots : (cfg?.storeRoot ? [cfg.storeRoot] : []);
    const cleanBranch = (slot.branch || '').replace(/[\\/:*?"<>|\s]+/g, '_');
    setConvertSlot(slot);
    setConvertMode('new');
    setConvertStoreRoot(roots[0] || '');
    setConvertBaseKey(nextGenericBaseKey(view?.vhdx?.bases ?? [], view?.vhdx?.nextBaseKey));
    setConvertLabel('');
    setConvertTags('');
    setConvertNote('');
    setConvertBranch(slot.branch || '');
    setConvertPatterns('');
    setConvertSizeGB(String(cfg?.defaultBaseSizeGB ?? 1400));
    setConvertAllowDirty(false);
    setConvertCleanupBackup(true);
    setConvertExistingBase(view?.vhdx?.bases[0]?.baseKey || '');
    setDetachSlot(null);
    setConfirmEvict('');
    setEditing(null);
  };

  const submitConvert = () => {
    if (!convertSlot) return;
    if (convertMode === 'existing') {
      if (!convertExistingBase) {
        setError('请选择要切换的已有隐藏母盘');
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

  const parseBoundChildren = () => {
    const set = new Set<string>();
    for (const s of view?.slots ?? []) {
      if (s.vhdx) set.add(`${s.vhdx.base}/${s.vhdx.child}`);
    }
    return set;
  };
  const boundChildKeys = parseBoundChildren();

  const retired = view?.retired ?? [];
  const defaultMinFree = String(view?.storage?.minFreeGiB ?? view?.disks[0]?.minFreeGiB ?? 150);

  return (
    <details className="inline-menu">
      <summary>存储目录、槽位与 VHDX 母盘（磁盘容量 · 槽位增删 · 变量）</summary>
      <div className="slots-admin-head">
        <p className="muted">
          真源是 pool.toml 的 [storage].roots 与池引擎 state.json。「剔除出池」只改 state.json 并移除分支入口，原目录保留不动且池不再管理；需要释放磁盘空间时再二次确认后台彻底删除。
        </p>
        <Button size="sm" variant="ghost" disabled={busy} onClick={load}>刷新状态</Button>
      </div>
      {error && <p className="error-box" role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {view && (
        <>
          <div className="field">
            <span>存储目录与磁盘容量（一磁盘一个目录 · 增删改直写 pool.toml）</span>
            {view.disks.length ? (
              <div className="disk-list">
                {view.disks.map(d => (
                  <DiskCard
                    key={d.root}
                    disk={d}
                    totalDisks={view.disks.length}
                    busy={busy}
                    editing={editingDisk === d.root}
                    confirmingRemove={confirmRemoveDisk === d.root}
                    editPath={editDiskPath}
                    editMinFree={editDiskMinFree}
                    editCreateDir={editDiskCreateDir}
                    onStartEdit={() => {
                      setEditingDisk(d.root);
                      setEditDiskPath(d.root);
                      setEditDiskMinFree(String(d.minFreeGiB));
                      setEditDiskCreateDir(true);
                      setConfirmRemoveDisk('');
                      setAddingDisk(false);
                      setError('');
                    }}
                    onCancelEdit={() => setEditingDisk(null)}
                    onChangePath={setEditDiskPath}
                    onChangeMinFree={setEditDiskMinFree}
                    onChangeCreateDir={setEditDiskCreateDir}
                    onSaveEdit={() => submitEditDisk(d.root)}
                    onStartRemove={() => {
                      setConfirmRemoveDisk(d.root);
                      setEditingDisk(null);
                      setAddingDisk(false);
                      setError('');
                    }}
                    onCancelRemove={() => setConfirmRemoveDisk('')}
                    onConfirmRemove={() => void act({ action: 'storage-remove', path: d.root })}
                  />
                ))}
              </div>
            ) : (
              <p className="muted">尚未配置存储目录（pool.toml 的 [storage].roots）。</p>
            )}

            {addingDisk ? (
              <div className="storage-form-box">
                <div className="storage-form-grid">
                  <label className="storage-form-field path">
                    <span>新存储目录路径（绝对路径，不能是盘根或在池目录内）</span>
                    <input
                      aria-label="新存储目录路径"
                      value={newDiskPath}
                      disabled={busy}
                      placeholder="例如：H:\workspace\Pool-Slots"
                      spellCheck={false}
                      onChange={e => setNewDiskPath(e.target.value)}
                    />
                  </label>
                  <label className="storage-form-field gib">
                    <span>安全下限（GiB）</span>
                    <input
                      aria-label="新存储目录安全下限"
                      type="number"
                      min={0}
                      step={1}
                      value={newDiskMinFree}
                      disabled={busy}
                      onChange={e => setNewDiskMinFree(e.target.value)}
                    />
                  </label>
                </div>
                <label className="check-row">
                  <input type="checkbox" checked={newDiskCreateDir} disabled={busy} onChange={e => setNewDiskCreateDir(e.target.checked)} />
                  目录不存在时自动创建（所在磁盘必须已挂载）
                </label>
                <div className="edit-actions">
                  <Button size="sm" disabled={busy || !newDiskPath.trim()} onClick={submitAddDisk}>确认添加</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAddingDisk(false)}>取消</Button>
                </div>
              </div>
            ) : (
              <div className="edit-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || !native}
                  onClick={() => {
                    setAddingDisk(true);
                    setNewDiskPath('');
                    setNewDiskMinFree(defaultMinFree);
                    setNewDiskCreateDir(true);
                    setEditingDisk(null);
                    setConfirmRemoveDisk('');
                    setError('');
                  }}
                >
                  + 添加存储目录
                </Button>
              </div>
            )}
          </div>

          <div className="field">
            <div className="field-head-inline">
              <span>隐藏母盘镜像（VHDX Base · 扁平两层 · 只读托管）</span>
              <div className="slot-row-actions">
                {onOpenVhdx && (
                  <Button size="sm" variant="ghost" onClick={onOpenVhdx}>
                    打开母盘树状视图 →
                  </Button>
                )}
                {!editingVhdxCfg && (
                  <Button size="sm" variant="ghost" disabled={busy || !native} onClick={openVhdxConfigEditor}>
                    {view.vhdx ? '配置母盘策略' : '启用 VHDX 隐藏母盘'}
                  </Button>
                )}
              </div>
            </div>

            {editingVhdxCfg && (
              <div className="storage-form-box">
                <div className="storage-form-row">
                  <label className="storage-form-field path">
                    <span>母盘目录列表（每行一个绝对路径，支持多盘）</span>
                    <textarea
                      aria-label="VHDX 母盘目录列表"
                      rows={3}
                      value={vhdxRootsDraft}
                      disabled={busy}
                      placeholder={'G:\\workspace\\Pool-VHDX\nE:\\pool\\vhdx'}
                      onChange={e => setVhdxRootsDraft(e.target.value)}
                    />
                  </label>
                </div>
                <div className="storage-form-row">
                  <label className="storage-form-field gib">
                    <span>母盘块 (MB)</span>
                    <input aria-label="母盘块大小" type="number" min={1} max={256} value={vhdxBaseBsDraft} disabled={busy} onChange={e => setVhdxBaseBsDraft(e.target.value)} />
                  </label>
                  <label className="storage-form-field gib">
                    <span>子盘块 (MB)</span>
                    <input aria-label="子盘块大小" type="number" min={1} max={256} value={vhdxChildBsDraft} disabled={busy} onChange={e => setVhdxChildBsDraft(e.target.value)} />
                  </label>
                  <label className="storage-form-field gib">
                    <span>默认上限 (GiB)</span>
                    <input aria-label="默认母盘上限" type="number" min={100} value={vhdxDefaultSizeDraft} disabled={busy} onChange={e => setVhdxDefaultSizeDraft(e.target.value)} />
                  </label>
                </div>
                <div className="edit-actions">
                  <Button size="sm" disabled={busy} onClick={submitVhdxConfig}>保存策略</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setEditingVhdxCfg(false); setConfirmClearVhdxCfg(false); }}>取消</Button>
                  {view.vhdx && (
                    confirmClearVhdxCfg ? (
                      <>
                        <Button size="sm" disabled={busy} onClick={() => void act({ action: 'vhdx-config-clear' })}>确认关闭 [vhdx]</Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirmClearVhdxCfg(false)}>保留</Button>
                      </>
                    ) : (
                      <Button size="sm" variant="ghost" className="text-action danger" disabled={busy} onClick={() => setConfirmClearVhdxCfg(true)}>关闭 [vhdx]</Button>
                    )
                  )}
                </div>
              </div>
            )}

            {view.vhdx && (
              <>
                {view.vhdx.activeTasks && view.vhdx.activeTasks.length > 0 && (
                  <div className="vhdx-audit-box">
                    {view.vhdx.activeTasks.map(t => (
                      <div className="slot-row-main" key={t.id}>
                        <span className="badge working">{t.toolLabel}</span>
                        <span className="muted">{t.branch} · {t.message}</span>
                      </div>
                    ))}
                  </div>
                )}
                {view.vhdx.roots && view.vhdx.roots.length > 0 && (
                  <div className="vhdx-roots-row">
                    {view.vhdx.roots.map(rt => (
                      <small className="muted" key={rt.path}>
                        <code>{rt.path}</code>（可用 {fmtGiB(rt.freeGiB)} / 总 {fmtGiB(rt.totalGiB)}）
                      </small>
                    ))}
                  </div>
                )}
                {view.vhdx.bases.length ? (
                  <div className="vhdx-base-list">
                    {view.vhdx.bases.map(b => {
                      const isEditingMeta = editingBaseKey === b.baseKey;
                      const isExpanded = expandedBaseKey === b.baseKey;
                      const isConfirmingDel = confirmDeleteBase?.baseKey === b.baseKey;
                      return (
                        <div className="vhdx-base-card" key={`${b.storeDir}|${b.baseKey}`}>
                          <div className="slot-row-main">
                            <strong>{b.label || b.baseKey}</strong>
                            {b.label && <code>{b.baseKey}</code>}
                            {(b.tags ?? []).map(tag => (
                              <span className="badge info" key={tag}>{tag}</span>
                            ))}
                            <span className={`badge ${b.readonly ? 'ok' : 'failed'}`}>{b.readonly ? '只读 +R' : '可写'}</span>
                            {b.branch && <span className="badge unchecked">分支 {b.branch}</span>}
                            {b.pendingDaily && <span className="badge working">维护中</span>}
                            <span className="muted">
                              母盘 {b.baseSizeGB ?? '—'} GiB · 增量链 {b.chainDepth} 层 · 活跃子盘 {b.childrenCount} 个
                            </span>
                            <div className="slot-row-actions">
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => setExpandedBaseKey(isExpanded ? '' : b.baseKey)}
                              >
                                {isExpanded ? '收起子盘' : `子盘明细 (${b.childrenCount})`}
                              </Button>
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
                                编辑规则
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy || b.chainDepth === 0 || b.childrenCount > 0 || Boolean(b.pendingDaily)}
                                title={b.childrenCount > 0 ? '存在活跃子盘时不可合并增量链' : b.chainDepth === 0 ? '当前已是最简母盘' : '后台合并增量链回 base.vhdx'}
                                onClick={() => void act({ action: 'vhdx-compact', baseKey: b.baseKey, storeDir: b.storeDir })}
                              >
                                合并增量链
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-action danger"
                                disabled={busy || b.childrenCount > 0 || Boolean(b.pendingDaily)}
                                title={b.childrenCount > 0 ? '仍有子盘依赖，请先清理或转回物理目录' : '删除隐藏母盘'}
                                onClick={() => {
                                  setConfirmDeleteBase(isConfirmingDel ? null : b);
                                  setDeleteBaseInput('');
                                  setEditingBaseKey('');
                                }}
                              >
                                删除母盘
                              </Button>
                            </div>
                          </div>
                          {(b.note || (b.matchPatterns?.length || 0) > 0) && (
                            <small className="muted">
                              {b.note ? <>{b.note} · </> : null}
                              {(b.matchPatterns?.length || 0) > 0 && <>亲缘路由：<code>{b.matchPatterns!.join(', ')}</code> · </>}
                              位于 <code>{b.storeDir}</code>
                            </small>
                          )}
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
                          {isExpanded && (
                            <div className="vhdx-audit-box">
                              {(b.children ?? []).length === 0 && <small className="muted">当前无活跃子盘。</small>}
                              {(b.children ?? []).map(ch => {
                                const isBound = boundChildKeys.has(`${b.baseKey}/${ch.name}`);
                                const isConfirmingChild = confirmDestroyChild?.base.baseKey === b.baseKey && confirmDestroyChild?.child === ch.name;
                                return (
                                  <div key={ch.name}>
                                    <div className="slot-row-main">
                                      <span className="badge info">{ch.name}</span>
                                      <span className={`badge ${isBound ? 'ok' : 'blocked'}`}>{isBound ? '池槽位' : '外部子盘'}</span>
                                      <span className="muted">{ch.sizeGB ?? '—'} GiB · {ch.mount || '未挂载'}</span>
                                      {!isBound && (
                                        <div className="slot-row-actions">
                                          <Button
                                            size="sm"
                                            variant="ghost"
                                            className="text-action danger"
                                            disabled={busy}
                                            onClick={() => {
                                              setConfirmDestroyChild(isConfirmingChild ? null : { base: b, child: ch.name });
                                              setDestroyChildInput('');
                                            }}
                                          >
                                            卸载销毁
                                          </Button>
                                        </div>
                                      )}
                                    </div>
                                    {isConfirmingChild && (
                                      <div className="purge-confirm-row">
                                        <input
                                          aria-label={`确认销毁子盘 ${ch.name}`}
                                          value={destroyChildInput}
                                          disabled={busy}
                                          placeholder={`请输入子盘名称 ${ch.name} 以确认销毁`}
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
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          {isConfirmingDel && (
                            <div className="purge-confirm-box">
                              <p><strong>二次确认：永久删除隐藏母盘</strong> <code>{b.storeDir}</code>（约 {b.baseSizeGB ?? '—'} GiB），删除后无法恢复。</p>
                              <div className="purge-confirm-row">
                                <input
                                  aria-label={`确认删除母盘 ${b.baseKey}`}
                                  value={deleteBaseInput}
                                  disabled={busy}
                                  placeholder={`请输入母盘名称 ${b.baseKey} 以确认删除`}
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
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="muted">暂未发现母盘目录（{(view.vhdx.config.storeRoots || [view.vhdx.config.storeRoot]).join('、')}）。</p>
                )}
              </>
            )}
          </div>

          <div className="field">
            <span>活跃槽位（{view.slots.length}{view.maxSlots ? ` / 上限 ${view.maxSlots}` : ' · 不限数量，按存储空间准入'}）</span>
            {view.slots.map(s => (
              <div className="slot-row-item" key={s.id}>
                <div className="slot-row-main">
                  <span className="badge info">{s.id}</span>
                  {s.vhdx && <span className="badge ok">VHDX {s.vhdx.blockSizeMB}MB</span>}
                  <span className="muted">{s.branch || (s.copy ? '任务副本' : '空闲')} · {s.state ?? s.phase ?? ''} · {s.path ?? ''}</span>
                  <div className="slot-row-actions">
                    {!s.vhdx && view.vhdx?.config && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          if (convertSlot?.id === s.id) setConvertSlot(null);
                          else openConvertForm(s);
                        }}
                      >
                        转为 VHDX
                      </Button>
                    )}
                    {s.vhdx && (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void act({ action: 'vhdx-audit', slot: s.id })}
                        >
                          空间审计
                        </Button>
                        {confirmResetVhdx === s.id ? (
                          <>
                            <select
                              aria-label={`${s.id} 重置块大小`}
                              value={resetBlockSize || String(s.vhdx.blockSizeMB)}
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
                                slot: s.id,
                                blockSizeMB: Number(resetBlockSize || s.vhdx!.blockSizeMB),
                              })}
                            >
                              确认重置子盘
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => { setConfirmResetVhdx(''); setResetBlockSize(''); }}>取消</Button>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => {
                              setConfirmResetVhdx(s.id);
                              setResetBlockSize(String(s.vhdx!.blockSizeMB));
                              setConfirmEvict('');
                              setDetachSlot(null);
                              setEditing(null);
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
                            if (detachSlot?.id === s.id) {
                              setDetachSlot(null);
                              setDetachInput('');
                            } else {
                              setDetachSlot(s);
                              setDetachInput('');
                              setConfirmResetVhdx('');
                              setConfirmEvict('');
                              setEditing(null);
                            }
                          }}
                        >
                          转回物理目录
                        </Button>
                      </>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setEditing(editing === s.id ? null : s.id);
                        setDraft(varsText(s.variables));
                        setConfirmEvict('');
                        setConfirmResetVhdx('');
                      }}
                    >
                      编辑变量
                    </Button>
                    {confirmEvict === s.id ? (
                      <>
                        <Button size="sm" disabled={busy} onClick={() => void act({ action: 'remove', slot: s.id })}>确认剔除出池</Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirmEvict('')}>取消</Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setConfirmEvict(s.id);
                          setEditing(null);
                        }}
                      >
                        剔除出池
                      </Button>
                    )}
                  </div>
                </div>
                {confirmEvict === s.id && (
                  <small className="muted">仅修改 state.json 将 {s.id} 标记删除并移出池，原物理目录保留不动，之后可在下方选择恢复、移出清单或彻底删除。</small>
                )}
                {confirmResetVhdx === s.id && (
                  <small className="muted">将销毁当前差分 VHDX 子盘 {s.id} 并基于最新母盘头重建（未提交改动会丢失）。</small>
                )}
                {convertSlot?.id === s.id && view.vhdx && (
                  <div className="storage-form-box">
                    <div className="edit-actions">
                      <Button size="sm" variant={convertMode === 'new' ? 'default' : 'ghost'} disabled={busy} onClick={() => setConvertMode('new')}>
                        建新母盘并切换
                      </Button>
                      <Button size="sm" variant={convertMode === 'existing' ? 'default' : 'ghost'} disabled={busy || !view.vhdx.bases.length} onClick={() => setConvertMode('existing')}>
                        切为已有母盘子盘
                      </Button>
                    </div>
                    {convertMode === 'new' ? (
                      <>
                        <div className="storage-form-row">
                          <label className="storage-form-field path">
                            <span>目标母盘目录</span>
                            <select aria-label={`${s.id} 目标母盘目录`} value={convertStoreRoot} disabled={busy} onChange={e => setConvertStoreRoot(e.target.value)}>
                              {(view.vhdx.roots?.length ? view.vhdx.roots : (view.vhdx.config.storeRoots || [view.vhdx.config.storeRoot]).map(p => ({ path: p, exists: true, totalGiB: null, usedGiB: null, freeGiB: null }))).map(rt => (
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
                          允许工作副本存在未提交改动时封装（通常不建议）
                        </label>
                      </>
                    ) : (
                      <div className="storage-form-row">
                        <label className="storage-form-field path">
                          <span>选择已有隐藏母盘</span>
                          <select aria-label={`${s.id} 已有隐藏母盘`} value={convertExistingBase} disabled={busy} onChange={e => setConvertExistingBase(e.target.value)}>
                            {view.vhdx.bases.map(b => (
                              <option value={b.baseKey} key={b.baseKey}>{b.label ? `${b.label} (${b.baseKey})` : b.baseKey}{b.branch ? ` · ${b.branch}` : ''}</option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                    <label className="check-row">
                      <input type="checkbox" checked={convertCleanupBackup} disabled={busy} onChange={e => setConvertCleanupBackup(e.target.checked)} />
                      切换完成后自动在后台清理旧物理备份目录（释放磁盘空间）
                    </label>
                    <div className="edit-actions">
                      <Button size="sm" disabled={busy} onClick={submitConvert}>开始后台转换</Button>
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConvertSlot(null)}>取消</Button>
                    </div>
                  </div>
                )}
                {detachSlot?.id === s.id && (
                  <div className="purge-confirm-box">
                    <p><strong>转回普通物理目录</strong>：将把 {s.id} 当前内容（含本地改动）拷回物理盘并销毁差分 VHDX 子盘。</p>
                    <div className="purge-confirm-row">
                      <input
                        aria-label={`确认转回物理目录 ${s.id}`}
                        value={detachInput}
                        disabled={busy}
                        placeholder={`请输入槽位编号 ${s.id} 以确认转回`}
                        onChange={e => setDetachInput(e.target.value)}
                      />
                      <Button
                        size="sm"
                        disabled={busy || detachInput.trim() !== s.id}
                        onClick={() => void act({ action: 'vhdx-detach', slot: s.id, confirmSlot: detachInput.trim() })}
                      >
                        确认转回
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => { setDetachSlot(null); setDetachInput(''); }}>取消</Button>
                    </div>
                  </div>
                )}
                {vhdxAudits[s.id] && (
                  <div className="vhdx-audit-box">
                    <div className="disk-metrics">
                      <span>总大小 <strong>{vhdxAudits[s.id].batSummary.fileSizeGB} GiB</strong></span>
                      <span>块大小 <strong>{vhdxAudits[s.id].batSummary.blockSizeMB} MiB</strong></span>
                      <span>FULL <strong>{vhdxAudits[s.id].batSummary.fullGB} GiB</strong></span>
                      <span>PARTIAL <strong>{vhdxAudits[s.id].batSummary.partialAllocatedGB} GiB</strong>（实际脏 {vhdxAudits[s.id].batSummary.partialTrueDirtyGB} GiB · {vhdxAudits[s.id].batSummary.writeAmplificationRatio}x）</span>
                    </div>
                    {vhdxAudits[s.id].attribution?.subtrees?.slice(0, 5).map(st => (
                      <small className="muted" key={st.subtree}>
                        {st.subtree}: {st.allocatedGB} GiB ({st.liveFiles} files)
                      </small>
                    ))}
                    {vhdxAudits[s.id].diagnostics?.map(d => (
                      <small className={d.severity === 'warn' ? 'param-warn' : 'muted'} key={d.code}>
                        [{d.code}] {d.message}
                      </small>
                    ))}
                  </div>
                )}
                {editing === s.id && (
                  <div className="slot-vars-box">
                    <textarea
                      aria-label={`${s.id} 槽级变量`}
                      rows={3}
                      value={draft}
                      disabled={busy}
                      placeholder="bind_svn_branch=branches/xxx"
                      onChange={e => setDraft(e.target.value)}
                    />
                    <div className="edit-actions">
                      <Button size="sm" disabled={busy} onClick={() => saveVars(s.id)}>保存变量</Button>
                      <small className="muted">每行 key=value；留空清空。变量可在工具命令/参数里用 {'{slot.'}key{'}'} 引用。</small>
                    </div>
                  </div>
                )}
              </div>
            ))}
            {!view.slots.length && <p className="muted">还没有活跃槽位。</p>}
            <div className="edit-actions">
              <Button size="sm" disabled={busy || !native} onClick={() => void act({ action: 'add' })}>添加槽位</Button>
            </div>
          </div>

          {retired.length > 0 && (
            <div className="field">
              <span>已剔除槽位（{retired.length} · 物理目录保留不动，本工具不再使用也不再管理）</span>
              <div className="retired-list">
                {retired.map(r => {
                  const statusBadge = r.status === 'purging'
                    ? { cls: 'working', text: '后台清理中…' }
                    : r.status === 'failed'
                      ? { cls: 'failed', text: '清理未完成' }
                      : !r.exists
                        ? { cls: 'unchecked', text: '目录已不存在' }
                        : { cls: 'blocked', text: '已剔除·保留中' };
                  const confirmingPurge = purgeTarget?.id === r.id;
                  return (
                    <div className="retired-card" key={r.id}>
                      <div className="slot-row-main">
                        <span className="badge unchecked">{r.id}</span>
                        <span className={`badge ${statusBadge.cls}`}>{statusBadge.text}</span>
                        <span className="muted">
                          {r.branch || '无分支'} · <code>{r.path}</code> · 剔除于 {fmtTime(r.removedAt)}
                        </span>
                        <div className="slot-row-actions">
                          {r.exists && (
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ action: 'open-dir', slot: r.id })}>
                              打开目录
                            </Button>
                          )}
                          {r.status === 'kept' && r.exists && (
                            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act({ action: 'restore', slot: r.id })}>
                              恢复回池
                            </Button>
                          )}
                          {r.status !== 'purging' && (
                            confirmForget === r.id ? (
                              <>
                                <Button size="sm" disabled={busy} onClick={() => void act({ action: 'forget', slot: r.id })}>确认移出清单</Button>
                                <Button size="sm" variant="ghost" onClick={() => setConfirmForget('')}>取消</Button>
                              </>
                            ) : (
                              <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setConfirmForget(r.id); setPurgeTarget(null); }}>
                                移出清单
                              </Button>
                            )
                          )}
                          {r.status !== 'purging' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-action danger"
                              disabled={busy}
                              onClick={() => {
                                setPurgeTarget(confirmingPurge ? null : r);
                                setPurgeInput('');
                                setConfirmForget('');
                              }}
                            >
                              {r.status === 'failed' ? '继续清理' : '彻底删除'}
                            </Button>
                          )}
                        </div>
                      </div>
                      {r.lastError && <small className="param-warn">{r.lastError}</small>}
                      {confirmForget === r.id && (
                        <small className="muted">移出清单后，本工具不再记录该目录，物理文件将永久保留交由你自行处理。</small>
                      )}
                      {confirmingPurge && (
                        <div className="purge-confirm-box">
                          <p>
                            <strong>二次确认：永久删除物理目录</strong> <code>{r.path}</code>（原分支：{r.branch || '无'}），删除后无法恢复。
                          </p>
                          <small className="muted">
                            海量小文件将走低优先级多线程后台清理（严格跳过软链与目录联接，不阻塞其他工程），可在「工具日志」查看已释放空间与进度，支持随时取消或断点续删。
                          </small>
                          <div className="purge-confirm-row">
                            <input
                              aria-label={`确认彻底删除 ${r.id}`}
                              value={purgeInput}
                              disabled={busy}
                              placeholder={`请输入槽位编号 ${r.id} 以确认永久删除`}
                              onChange={e => setPurgeInput(e.target.value)}
                            />
                            <Button
                              size="sm"
                              disabled={busy || purgeInput.trim() !== r.id}
                              onClick={() => void act({ action: 'purge', slot: r.id, confirmSlot: purgeInput.trim() })}
                            >
                              确认永久删除
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => { setPurgeTarget(null); setPurgeInput(''); }}>
                              取消
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </details>
  );
}
