import { useCallback, useEffect, useState } from 'react';
import { Button } from './components/ui/button';
import { api, native } from './lib/api';

export type SlotRow = {
  id: string;
  branch?: string;
  state?: string;
  phase?: string;
  path?: string;
  copy?: string | null;
  holds?: Array<{ id: string }>;
  variables?: Record<string, string>;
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

export function SlotsAdmin({ id, onError }: { id: string; onError: (e: string) => void }) {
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
  const [purgeTarget, setPurgeTarget] = useState<RetiredRow | null>(null);
  const [purgeInput, setPurgeInput] = useState('');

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
  useEffect(() => {
    if (!native || !hasPurging) return;
    const timer = window.setInterval(load, 4000);
    return () => window.clearInterval(timer);
  }, [hasPurging, load]);

  const act = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      const r = await api<{ ok: boolean; summary: string; view: SlotsAdminView; taskId?: string }>('POST', endpoint, body);
      setView(r.view);
      setMessage(r.summary);
      setEditing(null);
      setConfirmEvict('');
      setConfirmForget('');
      setPurgeTarget(null);
      setPurgeInput('');
      setAddingDisk(false);
      setNewDiskPath('');
      setEditingDisk(null);
      setConfirmRemoveDisk('');
      if (body.action === 'purge') {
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

  const retired = view?.retired ?? [];
  const defaultMinFree = String(view?.storage?.minFreeGiB ?? view?.disks[0]?.minFreeGiB ?? 150);

  return (
    <details className="inline-menu">
      <summary>存储目录与槽位（磁盘容量 · 目录管理 · 槽位增删 · 变量）</summary>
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
            <span>活跃槽位（{view.slots.length}{view.maxSlots ? ` / 上限 ${view.maxSlots}` : ' · 不限数量，按存储空间准入'}）</span>
            {view.slots.map(s => (
              <div className="slot-row-item" key={s.id}>
                <div className="slot-row-main">
                  <span className="badge info">{s.id}</span>
                  <span className="muted">{s.branch || (s.copy ? '任务副本' : '空闲')} · {s.state ?? s.phase ?? ''} · {s.path ?? ''}</span>
                  <div className="slot-row-actions">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setEditing(editing === s.id ? null : s.id);
                        setDraft(varsText(s.variables));
                        setConfirmEvict('');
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
