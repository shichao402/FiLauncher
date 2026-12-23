import { useEffect, useMemo, useState } from 'react';
import { FolderKanban, Plus, Search, Trash2, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { isChain, isInternal, isProvider, type ProjectSet, type SetRule, type Settings, type SubRepoSpec } from './lib/api';

const SET_FIELDS = [
  ['svnUrl', 'SVN 路径'],
  ['vcs', '根仓库类型 (svn/git/plain)'],
  ['branch', '分支'],
  ['name', '名称'],
  ['tags', '标签'],
  ['path', '工作目录'],
  ['root', '本地目录'],
  ['poolRoot', '池根'],
  ['origin', '来源 (direct/pool)'],
  ['gitHost', 'Git 平台'],
  ['gitOwner', 'Git 作者'],
  ['gitRepo', 'Git 仓库'],
  ['gitUrl', 'Git Remote'],
] as const;

const SET_OPS = [
  ['contains', '包含'],
  ['equals', '等于（精确匹配）'],
  ['startsWith', '开头是'],
  ['endsWith', '结尾是'],
  ['notContains', '不包含'],
] as const;

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function SetsSettings({
  draft,
  setDraft,
  initialSetId,
  onInitialSetConsumed,
}: {
  draft: Settings;
  setDraft: (s: Settings) => void;
  initialSetId?: string | null;
  onInitialSetConsumed?: () => void;
}) {
  const [activeId, setActiveId] = useState(() =>
    initialSetId && draft.sets.some(s => s.id === initialSetId)
      ? initialSetId
      : (draft.sets[0]?.id ?? ''),
  );
  const [setQuery, setSetQuery] = useState('');
  const [toolQuery, setToolQuery] = useState('');

  useEffect(() => {
    if (!initialSetId) return;
    if (draft.sets.some(s => s.id === initialSetId)) {
      setActiveId(initialSetId);
      setSetQuery('');
      onInitialSetConsumed?.();
    }
  }, [initialSetId, draft.sets, onInitialSetConsumed]);

  useEffect(() => {
    if (!draft.sets.length) {
      if (activeId) setActiveId('');
      return;
    }
    if (!draft.sets.some(s => s.id === activeId)) {
      setActiveId(draft.sets[0].id);
    }
  }, [draft.sets, activeId]);

  const set = draft.sets.find(s => s.id === activeId);
  const update = (patch: Partial<ProjectSet>) =>
    setDraft({ ...draft, sets: draft.sets.map(s => (s.id === activeId ? { ...s, ...patch } : s)) });
  const toggle = (key: 'pools' | 'buttons', id: string) =>
    update({
      [key]: (set?.[key] ?? []).includes(id)
        ? (set?.[key] ?? []).filter(x => x !== id)
        : [...(set?.[key] ?? []), id],
    } as Partial<ProjectSet>);
  const patchRule = (i: number, patch: Partial<SetRule>) =>
    update({ rules: (set?.rules ?? []).map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const patchSubRepo = (i: number, patch: Partial<SubRepoSpec>) =>
    update({ subRepos: (set?.subRepos ?? []).map((sr, j) => (j === i ? { ...sr, ...patch } : sr)) });

  const filteredSets = useMemo(() => {
    const q = setQuery.trim().toLowerCase();
    if (!q) return draft.sets;
    return draft.sets.filter(s => `${s.label} ${s.id}`.toLowerCase().includes(q));
  }, [draft.sets, setQuery]);

  const eligibleApps = useMemo(() => {
    const base = draft.apps.filter(a => !isProvider(a) && (!isInternal(a) || (set?.buttons ?? []).includes(a.id)));
    const q = toolQuery.trim().toLowerCase();
    if (!q) return base;
    return base.filter(a => `${a.label} ${a.id}`.toLowerCase().includes(q) || (set?.buttons ?? []).includes(a.id));
  }, [draft.apps, set?.buttons, toolQuery]);

  const addSet = () => {
    const id = `set-${Date.now().toString(36)}`;
    setSetQuery('');
    setDraft({
      ...draft,
      sets: [...draft.sets, { id, label: '新项目集', pools: [], rules: [], buttons: [], subRepos: [] }],
    });
    setActiveId(id);
  };

  return (
    <div className="master-detail">
      <aside className="master-pane" aria-label="项目集列表">
        {draft.sets.length > 5 && (
          <div className="master-header">
            <div className="master-search">
              <Search size={14} />
              <input value={setQuery} onChange={e => setSetQuery(e.target.value)} placeholder="搜索项目集…" aria-label="搜索项目集" />
              {setQuery && (
                <button type="button" className="icon-clear" aria-label="清空搜索" onClick={() => setSetQuery('')}>
                  <X size={13} />
                </button>
              )}
            </div>
          </div>
        )}
        <div className="master-list">
          {!filteredSets.length && (
            <div className="master-empty">
              <p className="muted">{draft.sets.length ? '没有匹配的项目集' : '还没有项目集'}</p>
            </div>
          )}
          {filteredSets.map(s => (
            <button
              key={s.id}
              type="button"
              className={`master-item stacked${s.id === activeId ? ' selected' : ''}`}
              onClick={() => setActiveId(s.id)}
            >
              <span className="master-item-top">
                <FolderKanban size={14} />
                <span className="master-item-label">{s.label}</span>
              </span>
              <small className="master-item-meta">
                {s.pools.length} 个工程池 · {(s.rules ?? []).length} 条规则 · {s.buttons.length} 个工具
              </small>
            </button>
          ))}
        </div>
        <div className="master-footer">
          <Button size="sm" onClick={addSet}><Plus size={13} />添加项目集</Button>
        </div>
      </aside>

      <div className="detail-pane">
        {!set ? (
          <div className="empty">
            <FolderKanban size={32} />
            <h2>选择左侧项目集进行编辑</h2>
            <p>项目集把工程和工程池组织成集合，统一挂接可用工具与子仓库探针，也可作为定时任务的执行目标。</p>
          </div>
        ) : (
          <>
            <div className="detail-header">
              <div className="detail-header-title">
                <h2>{set.label}</h2>
                <span className="badge info">{set.pools.length} 池 · {set.buttons.length} 工具</span>
              </div>
              <div className="detail-header-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDraft({
                      ...draft,
                      sets: draft.sets.filter(x => x.id !== set.id),
                      schedules: (draft.schedules ?? []).map(sc => (sc.setId === set.id ? { ...sc, setId: '' } : sc)),
                    });
                    setActiveId('');
                  }}
                >
                  <Trash2 size={13} />移除此项目集
                </Button>
              </div>
            </div>

            <div className="detail-scroll">
              <div className="profile-form-compact">
                <p className="muted">
                  成员来自两处并自动去重：勾选的整个工程池、以及文本匹配规则命中的工程。一个工程属于多个项目集时，按钮与子仓库探针取并集；未加入任何项目集的工程使用卡片上默认显示的按钮。
                </p>

                <Field label="名称">
                  <input value={set.label} onChange={e => update({ label: e.target.value })} />
                </Field>

                <div className="field">
                  <div className="field-head-inline">
                    <span>挂接工具（完整重设，所见即所得 · 已选 {set.buttons.length}）</span>
                    {draft.apps.length > 8 && (
                      <input
                        className="inline-filter-input"
                        value={toolQuery}
                        onChange={e => setToolQuery(e.target.value)}
                        placeholder="筛选工具…"
                        aria-label="筛选挂接工具"
                      />
                    )}
                  </div>
                  <div className="checkbox-grid checkbox-panel">
                    {eligibleApps.map(a => (
                      <label key={a.id}>
                        <input type="checkbox" checked={set.buttons.includes(a.id)} onChange={() => toggle('buttons', a.id)} />
                        {a.label}{isChain(a) ? '（链）' : isInternal(a) ? '（内部）' : ''}
                      </label>
                    ))}
                  </div>
                </div>

                <div className="field">
                  <span>包含工程池</span>
                  <div className="checkbox-grid">
                    {draft.pools.map(pool => (
                      <label key={pool.id}>
                        <input type="checkbox" checked={set.pools.includes(pool.id)} onChange={() => toggle('pools', pool.id)} />
                        {pool.label || pool.id}
                      </label>
                    ))}
                  </div>
                  {!draft.pools.length && <small className="muted">还没有工程池。</small>}
                </div>

                <div className="field">
                  <span>文本匹配规则（同一集合内须全部满足）</span>
                  {(set.rules ?? []).map((r, i) => (
                    <div key={i} className="edit-actions rule-row">
                      <select aria-label={`规则 ${i + 1} 字段`} value={r.field} onChange={e => patchRule(i, { field: e.target.value })}>
                        {SET_FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                      <select aria-label={`规则 ${i + 1} 匹配方式`} value={r.op} onChange={e => patchRule(i, { op: e.target.value })}>
                        {SET_OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                      <input
                        aria-label={`规则 ${i + 1} 比较值`}
                        value={r.value}
                        placeholder={r.op === 'equals' ? '精确匹配的文本' : r.op === 'notContains' ? '排除的文本' : '匹配的文本'}
                        onChange={e => patchRule(i, { value: e.target.value })}
                      />
                      <Button size="sm" variant="ghost" onClick={() => update({ rules: set.rules.filter((_, j) => j !== i) })}>
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  ))}
                  <Button size="sm" onClick={() => update({ rules: [...(set.rules ?? []), { field: 'svnUrl', op: 'contains', value: '' }] })}>
                    <Plus size={13} />添加规则
                  </Button>
                </div>

                <div className="field">
                  <span>子仓库探针（通用多仓/混仓展示，实时显示在成员卡片上）</span>
                  {(set.subRepos ?? []).map((sr, i) => (
                    <div key={i} className="edit-actions rule-row">
                      <input aria-label={`子仓 ${i + 1} 名称`} value={sr.label} placeholder="显示名（如 SubRepo）" onChange={e => patchSubRepo(i, { label: e.target.value })} />
                      <input aria-label={`子仓 ${i + 1} 相对路径`} value={sr.path} placeholder="相对工程根目录路径（如 libs/proto）" onChange={e => patchSubRepo(i, { path: e.target.value })} />
                      <select aria-label={`子仓 ${i + 1} 类型`} value={sr.vcs || 'auto'} onChange={e => patchSubRepo(i, { vcs: e.target.value })}>
                        <option value="auto">自动探测</option>
                        <option value="git">Git</option>
                        <option value="svn">SVN</option>
                      </select>
                      <Button size="sm" variant="ghost" onClick={() => update({ subRepos: (set.subRepos ?? []).filter((_, j) => j !== i) })}>
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  ))}
                  <Button size="sm" onClick={() => update({ subRepos: [...(set.subRepos ?? []), { label: '', path: '', vcs: 'auto' }] })}>
                    <Plus size={13} />添加子仓库探针
                  </Button>
                  <small className="muted">例如根目录是 SVN、子目录 libs/proto 是 Git 时，配置一条相对路径 libs/proto 的 Git 探针，后端零子进程读取 .git/HEAD 并在卡片上实时显示其分支。</small>
                </div>

                <div className="info-box">
                  规则比较不区分大小写（路径字段自动统一正反斜杠），支持包含、等于（精确匹配）、开头、结尾与不包含；svnUrl 在“刷新”工程后写入，未刷新的工程不会按 svn 路径命中。
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
