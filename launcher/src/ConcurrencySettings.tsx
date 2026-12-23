import { useMemo, useState } from 'react';
import { Gauge, Plus, Trash2, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox, type ComboboxOption } from './components/ui/combobox';
import {
  CONCURRENCY_LIMITS,
  concurrencyKeys,
  validConcurrencyKey,
  type ConcurrencyView,
  type Profile,
  type Settings,
} from './lib/api';

function clampLimit(raw: string | number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return CONCURRENCY_LIMITS.default;
  return Math.max(CONCURRENCY_LIMITS.min, Math.min(CONCURRENCY_LIMITS.max, n));
}

/** 集中管理全机并发配额表（settings.concurrency）：单一数据源 + 实时占用观测。 */
export function ConcurrencySettings({
  draft,
  setDraft,
  view,
}: {
  draft: Settings;
  setDraft: (s: Settings) => void;
  view: ConcurrencyView | null;
}) {
  const [newKey, setNewKey] = useState('');
  const [newLimit, setNewLimit] = useState('3');
  const [formErr, setFormErr] = useState('');

  const map = draft.concurrency ?? {};
  const setMap = (next: Record<string, number>) => setDraft({ ...draft, concurrency: next });

  // 汇总每个 key 被哪些工具引用，方便看出共享关系。
  const refsByKey = useMemo(() => {
    const refs = new Map<string, Profile[]>();
    for (const app of draft.apps) {
      for (const k of concurrencyKeys(app.concurrency)) {
        if (!refs.has(k)) refs.set(k, []);
        refs.get(k)!.push(app);
      }
    }
    return refs;
  }, [draft.apps]);

  // 合并「已配置」和「工具引用但尚未配置上限」的全部 key。
  const allKeys = useMemo(() => {
    const set = new Set<string>([...Object.keys(map), ...refsByKey.keys()]);
    return [...set].sort();
  }, [map, refsByKey]);

  const liveByKey = useMemo(() => {
    const out = new Map<string, { active: number; waiting: number }>();
    for (const item of view?.keys ?? []) {
      out.set(item.key, { active: item.active, waiting: item.waiting });
    }
    return out;
  }, [view]);

  const addKey = () => {
    const key = newKey.trim();
    if (!key) return;
    if (!validConcurrencyKey(key)) {
      setFormErr('key 仅允许字母、数字、-、_、.，长度 1–64');
      return;
    }
    setFormErr('');
    setMap({ ...map, [key]: clampLimit(newLimit) });
    setNewKey('');
    setNewLimit('3');
  };

  return (
    <>
      <p className="muted">
        跨工程并发配额按本机资源类型（如编译、SVN 同步、预热）统一限流。
        同一 key 的并发任务达到上限时自动进入队列按先到先得等待，前一个结束后立即唤醒下一个；手动点击工具、快速启动与定时任务共用同一张配额表。
      </p>
      <div className="info-box">
        与「互斥组（mutex）」分工不同：互斥组用于防止<strong>同一工程</strong>并发写操作踩踏（冲突直接拦截）；
        并发配额用于允许<strong>不同工程</strong>并行跑同类重任务但限制全机总数（超额排队等待，排队期间随时可取消）。
        修改上限并保存后，排队中的任务会立刻按新上限重新调度。
      </div>

      {view && (
        <div className="concurrency-summary" aria-label="实时并发概览">
          <span className="tool-meta-pill">
            <Gauge size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
            全机执行中：{view.workingTotal} / {view.maxWorking}
          </span>
          {view.waitingTotal > 0 && (
            <span className="badge queued">排队等待：{view.waitingTotal}</span>
          )}
        </div>
      )}

      <div className="settings-card">
        <h2>并发配额表</h2>
        {!allKeys.length && (
          <p className="muted">尚未配置任何并发配额 key。可下方直接添加（如 <code>svn-io</code>、<code>build</code>、<code>warmup</code>），再在「工具」里引用。</p>
        )}
        <div className="concurrency-table">
          {allKeys.map(key => {
            const configured = Object.prototype.hasOwnProperty.call(map, key);
            const limit = configured ? map[key] : CONCURRENCY_LIMITS.default;
            const live = liveByKey.get(key);
            const refs = refsByKey.get(key) ?? [];
            return (
              <div className="concurrency-row" key={key} aria-label={`并发配额 ${key}`}>
                <div className="concurrency-row-main">
                  <code className="concurrency-key-code">{key}</code>
                  {!configured && <span className="badge info">未设上限 · 默认 1</span>}
                  {live && (live.active > 0 || live.waiting > 0) && (
                    <span className={`badge ${live.waiting > 0 ? 'queued' : 'working'}`}>
                      {live.active}/{limit}{live.waiting > 0 ? ` · ${live.waiting} 排队` : ''}
                    </span>
                  )}
                </div>
                <div className="concurrency-row-controls">
                  <label className="concurrency-limit-label">
                    <span>最大并发</span>
                    <input
                      aria-label={`${key} 最大并发数`}
                      type="number"
                      inputMode="numeric"
                      min={CONCURRENCY_LIMITS.min}
                      max={CONCURRENCY_LIMITS.max}
                      step={1}
                      value={limit}
                      onChange={e => setMap({ ...map, [key]: clampLimit(e.target.value) })}
                    />
                  </label>
                  {configured ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`删除配额 ${key}`}
                      onClick={() => {
                        const next = { ...map };
                        delete next[key];
                        setMap(next);
                      }}
                    >
                      <Trash2 size={13} />
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setMap({ ...map, [key]: CONCURRENCY_LIMITS.default })}
                    >
                      固化到表
                    </Button>
                  )}
                </div>
                <div className="concurrency-row-refs">
                  {refs.length > 0 ? (
                    <small className="muted">引用工具：{refs.map(a => a.label).join('、')}</small>
                  ) : (
                    <small className="muted">暂无工具引用</small>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="concurrency-add-row">
          <input
            aria-label="新增并发 key"
            className="mono"
            value={newKey}
            placeholder="输入 key，如 svn-io / build / warmup"
            spellCheck={false}
            onChange={e => { setNewKey(e.target.value); if (formErr) setFormErr(''); }}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addKey(); } }}
          />
          <input
            aria-label="新增并发上限"
            type="number"
            inputMode="numeric"
            min={CONCURRENCY_LIMITS.min}
            max={CONCURRENCY_LIMITS.max}
            step={1}
            value={newLimit}
            onChange={e => setNewLimit(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addKey(); } }}
            style={{ width: 88 }}
          />
          <Button size="sm" onClick={addKey}><Plus size={13} />添加</Button>
        </div>
        {formErr && <small className="error-text" role="alert">{formErr}</small>}
      </div>
    </>
  );
}

/** 工具编辑页内的并发配额 key 选择器：下拉选集中表已有 key，或输入新 key 就地设上限并同步写入集中表。 */
export function ToolConcurrencyPicker({
  profile,
  draft,
  setDraft,
  updateProfile,
}: {
  profile: Profile;
  draft: Settings;
  setDraft: (s: Settings) => void;
  updateProfile: (patch: Partial<Profile>) => void;
}) {
  const [pendingKey, setPendingKey] = useState('');
  const [quickLimit, setQuickLimit] = useState('3');
  const [err, setErr] = useState('');

  const map = draft.concurrency ?? {};
  const selected = concurrencyKeys(profile.concurrency);

  const options = useMemo<ComboboxOption[]>(() => {
    const all = new Set<string>([...Object.keys(map)]);
    for (const app of draft.apps) {
      for (const k of concurrencyKeys(app.concurrency)) all.add(k);
    }
    return [...all]
      .filter(k => !selected.includes(k))
      .sort()
      .map(k => ({
        value: k,
        label: k,
        desc: Object.prototype.hasOwnProperty.call(map, k) ? `上限 ${map[k]}` : '未设上限（默认 1）',
        source: 'static' as const,
      }));
  }, [map, draft.apps, selected]);

  const bindKey = (rawKey: string, limitOverride?: number) => {
    const k = rawKey.trim();
    if (!k) return;
    if (!validConcurrencyKey(k)) {
      setErr('并发 key 仅允许字母、数字、-、_、.');
      return;
    }
    setErr('');
    const nextKeys = selected.includes(k) ? selected : [...selected, k];
    const nextConc = limitOverride !== undefined
      ? { ...map, [k]: clampLimit(limitOverride) }
      : map;
    setDraft({
      ...draft,
      concurrency: nextConc,
      apps: draft.apps.map(a => (a.id === profile.id ? { ...a, concurrency: nextKeys } : a)),
    });
    setPendingKey('');
  };

  const removeKey = (k: string) => {
    const next = selected.filter(x => x !== k);
    updateProfile({ concurrency: next.length ? next : undefined });
  };

  const isBrandNew = pendingKey.trim().length > 0 && !Object.prototype.hasOwnProperty.call(map, pendingKey.trim());

  return (
    <div className="field">
      <span>并发配额 Key（跨工程限流与排队）</span>
      {selected.length > 0 && (
        <div className="concurrency-chips">
          {selected.map(k => {
            const configured = Object.prototype.hasOwnProperty.call(map, k);
            const limit = configured ? map[k] : CONCURRENCY_LIMITS.default;
            return (
              <span key={k} className="concurrency-chip">
                <code>{k}</code>
                <small>{configured ? `上限 ${limit}` : '默认 1'}</small>
                {!configured && (
                  <input
                    aria-label={`就地设置 ${k} 上限`}
                    type="number"
                    min={CONCURRENCY_LIMITS.min}
                    max={CONCURRENCY_LIMITS.max}
                    defaultValue={limit}
                    className="concurrency-chip-input"
                    onBlur={e => {
                      setDraft({ ...draft, concurrency: { ...map, [k]: clampLimit(e.target.value) } });
                    }}
                  />
                )}
                <button type="button" aria-label={`移除并发 key ${k}`} onClick={() => removeKey(k)}>
                  <X size={12} />
                </button>
              </span>
            );
          })}
        </div>
      )}
      <div className="concurrency-picker-row">
        <Combobox
          ariaLabel="选择或新建并发配额 key"
          value={pendingKey}
          options={options}
          allowCustom
          clearable
          placeholder="选择已有并发 key，或直接输入新 key…"
          onChange={val => {
            const trimmed = val.trim();
            setErr('');
            if (!trimmed) { setPendingKey(''); return; }
            // 下拉命中集中表已有 key 时直接绑定；若是全新 key，留到下方快捷输入上限一键写入集中表。
            if (Object.prototype.hasOwnProperty.call(map, trimmed)) {
              bindKey(trimmed);
            } else {
              setPendingKey(trimmed);
            }
          }}
        />
        {isBrandNew && (
          <div className="concurrency-quick-create">
            <label>
              <span>上限</span>
              <input
                aria-label="新并发 key 上限"
                type="number"
                inputMode="numeric"
                min={CONCURRENCY_LIMITS.min}
                max={CONCURRENCY_LIMITS.max}
                step={1}
                value={quickLimit}
                onChange={e => setQuickLimit(e.target.value)}
                style={{ width: 72 }}
              />
            </label>
            <Button size="sm" onClick={() => bindKey(pendingKey, clampLimit(quickLimit))}>
              <Plus size={13} />绑定并写入配额表
            </Button>
          </div>
        )}
      </div>
      {err && <small className="error-text" role="alert">{err}</small>}
      <small>
        共用同一 key 的任务跨工程共享并发上限（在「设置 → 并发配额」集中维护）；满额后自动排队等待并在前一个结束后自动启动。留空表示不限流。
      </small>
    </div>
  );
}
