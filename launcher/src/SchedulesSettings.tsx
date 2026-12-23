import { useEffect, useMemo, useState } from 'react';
import { Clock, Loader2, Play, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox, type ComboboxOption } from './components/ui/combobox';
import { ChainFlowView } from './ChainFlowView';
import {
  aggregateChainMeta,
  groupAppsByCategory,
  isChain,
  isProvider,
  native,
  type ParamDef,
  type ParamHistory,
  type ParamOption,
  type Schedule,
  type SchedulesView,
  type Settings,
} from './lib/api';
import { fetchDynamicParamOptions, fetchParamHistory, mergeParamOptions, type MergedParamOption } from './lib/params';

const stateName: Record<string, string> = {
  queued: '排队中', working: '执行中', succeeded: '已完成',
  failed: '失败', canceled: '已取消', interrupted: '已中断',
};

/** 定时任务纯触发器视图（主从双栏）：左侧任务列表，右侧编辑当前选中的触发器。 */
export function SchedulesSettings({
  draft, saved, setDraft, view, onRun, onViewTask,
}: {
  draft: Settings;
  saved: Settings;
  setDraft: (s: Settings) => void;
  view: SchedulesView | null;
  onRun: (id: string) => Promise<unknown>;
  onViewTask: (id: string) => void;
}) {
  const list = draft.schedules ?? [];
  const [selectedId, setSelectedId] = useState(() => list[0]?.id ?? '');
  const [confirmId, setConfirmId] = useState('');
  const [paramHistory, setParamHistory] = useState<ParamHistory>({ values: {}, lastRun: {} });
  const [dynamicMap, setDynamicMap] = useState<Record<string, ParamOption[]>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [errorMap, setErrorMap] = useState<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    void fetchParamHistory().then(h => { if (active) setParamHistory(h); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!list.length) {
      if (selectedId) setSelectedId('');
      return;
    }
    if (!list.some(s => s.id === selectedId)) {
      setSelectedId(list[0].id);
    }
  }, [list, selectedId]);

  const savedIds = new Set((saved.schedules ?? []).map(s => s.id));
  const setList = (next: Schedule[]) => setDraft({ ...draft, schedules: next });
  const appById = useMemo(() => new Map(draft.apps.map(a => [a.id, a])), [draft.apps]);

  const setOptions = useMemo<ComboboxOption[]>(() => (
    draft.sets.map(s => ({ value: s.id, label: `项目集：${s.label || s.id}`, hideCode: true }))
  ), [draft.sets]);

  const toolOptions = useMemo<ComboboxOption[]>(() => (
    groupAppsByCategory(draft.apps.filter(a => !isProvider(a))).flatMap(group => (
      group.items.map(a => ({
        value: a.id,
        label: isChain(a) ? `${a.label} [工具链]` : a.label,
        group: group.label,
      }))
    ))
  ), [draft.apps]);

  const addSchedule = () => {
    const id = `sched-${Date.now().toString(36)}`;
    const firstRunnable = draft.apps.find(a => !isProvider(a))?.id ?? '';
    setList([...list, { id, label: '新定时任务', enabled: true, time: '03:00', setId: '', toolId: firstRunnable }]);
    setSelectedId(id);
  };

  const refreshDynamic = async (cacheKey: string, def: ParamDef) => {
    if (!def.provider) return;
    setLoadingMap(prev => ({ ...prev, [cacheKey]: true }));
    setErrorMap(prev => { const next = { ...prev }; delete next[cacheKey]; return next; });
    try {
      const opts = await fetchDynamicParamOptions(def.provider, undefined, def.providerParams, true);
      setDynamicMap(prev => ({ ...prev, [cacheKey]: opts }));
    } catch (err) {
      setErrorMap(prev => ({ ...prev, [cacheKey]: String(err).replace(/^Error:\s*/, '') }));
    } finally {
      setLoadingMap(prev => ({ ...prev, [cacheKey]: false }));
    }
  };

  const sched = list.find(s => s.id === selectedId);
  const patch = (partial: Partial<Schedule>) => {
    if (!sched) return;
    setList(list.map(item => (item.id === sched.id ? { ...item, ...partial } : item)));
  };

  return (
    <div className="master-detail">
      <aside className="master-pane" aria-label="定时任务列表">
        <div className="master-list">
          {!list.length && (
            <div className="master-empty">
              <p className="muted">还没有定时任务</p>
            </div>
          )}
          {list.map(item => {
            const st = view?.schedules.find(v => v.id === item.id);
            const itemRunning = Boolean(st?.runningTaskId);
            const toolLabel = item.toolId ? (appById.get(item.toolId)?.label ?? item.toolId) : '未选工具';
            return (
              <button
                key={item.id}
                type="button"
                className={`master-item stacked${item.id === sched?.id ? ' selected' : ''}`}
                onClick={() => { setSelectedId(item.id); setConfirmId(''); }}
              >
                <span className="master-item-top">
                  <Clock size={14} />
                  <span className="master-item-label">{item.label || '未命名定时任务'}</span>
                  <span className={`badge ${itemRunning ? 'working' : item.enabled ? 'ready' : 'unchecked'}`}>
                    {itemRunning ? '运行中' : item.enabled ? item.time : '已暂停'}
                  </span>
                </span>
                <small className="master-item-meta">
                  {toolLabel}{st?.last?.state ? ` · 上次${stateName[st.last.state] ?? st.last.state}` : ''}
                </small>
              </button>
            );
          })}
        </div>
        <div className="master-footer">
          <Button size="sm" onClick={addSchedule}><Plus size={13} />添加定时任务</Button>
        </div>
      </aside>

      <div className="detail-pane">
        {!sched ? (
          <div className="empty">
            <Clock size={32} />
            <h2>还没有定时任务</h2>
            <p>定时任务是纯触发器：按设定时间对指定项目集（或独立模式）触发某个原子工具或工具链。点击左下角「添加定时任务」开始配置。</p>
          </div>
        ) : (() => {
          const targetTool = sched.toolId ? appById.get(sched.toolId) : undefined;
          const chainMeta = targetTool && isChain(targetTool) ? aggregateChainMeta(targetTool, draft.apps) : null;
          const paramDefs = targetTool?.paramDefs ?? [];
          const paramValues = sched.paramValues ?? {};
          const status = view?.schedules.find(v => v.id === sched.id);
          const taskId = status?.runningTaskId ?? status?.last?.taskId ?? null;
          const persisted = savedIds.has(sched.id);
          const hasSet = Boolean(sched.setId);
          const running = Boolean(status?.runningTaskId);

          const setParamValue = (name: string, val: string) => {
            const next = { ...paramValues };
            if (val) next[name] = val;
            else delete next[name];
            patch({ paramValues: Object.keys(next).length ? next : undefined });
          };

          return (
            <>
              <div className="detail-header">
                <div className="detail-header-title">
                  <h2>{sched.label || '未命名定时任务'}</h2>
                  <span className={`badge ${sched.enabled ? 'ready' : 'info'}`}>
                    {sched.enabled ? `每日 ${sched.time}` : '已暂停'}
                  </span>
                </div>
                <div className="detail-header-actions">
                  {confirmId === sched.id ? (
                    <>
                      <Button size="sm" onClick={async () => { setConfirmId(''); await onRun(sched.id); }}>确认执行</Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmId('')}>取消</Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      disabled={!native || !persisted || running || !sched.toolId}
                      title={!persisted ? '请先点击右上角「保存设置」后再立即执行' : undefined}
                      onClick={() => setConfirmId(sched.id)}
                    >
                      <Play size={13} />立即执行
                    </Button>
                  )}
                  {taskId && (
                    <Button size="sm" variant="ghost" onClick={() => onViewTask(taskId)}>查看任务日志</Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => setList(list.filter(item => item.id !== sched.id))}>
                    <Trash2 size={13} />移除此定时任务
                  </Button>
                </div>
              </div>

              <div className="detail-scroll">
                <div className="profile-form-compact" aria-label={`定时任务 ${sched.label || sched.id}`}>
                  <div className="form-grid-2">
                    <label className="field">
                      <span>任务名称</span>
                      <input value={sched.label} onChange={e => patch({ label: e.target.value })} placeholder="例如：夜间同步与预热" />
                    </label>
                    <label className="field">
                      <span>触发时间（本机时间）</span>
                      <input type="time" value={sched.time} onChange={e => patch({ time: e.target.value })} />
                    </label>
                  </div>

                  <label className="field">
                    <span>启用自动执行</span>
                    <span className="check-row">
                      <input type="checkbox" checked={sched.enabled} onChange={e => patch({ enabled: e.target.checked })} />
                      每天在设定时间自动触发（未启用时仍可手动立即执行）
                    </span>
                  </label>

                  <div className="field">
                    <span>执行目标（可选）</span>
                    <Combobox
                      ariaLabel={`${sched.label || sched.id} 执行目标`}
                      value={sched.setId ?? ''}
                      options={setOptions}
                      allowCustom={false}
                      clearable
                      placeholder="无（独立执行，不依赖项目集；输入关键字可筛选项目集）"
                      onChange={next => patch({ setId: next })}
                    />
                    <small>
                      {hasSet
                        ? '绑定项目集时，对集合内命中的就绪工程逐一执行（池化工程自动加槽位保护并注入 {pool.*} 与 {slot.*}，本地/Git 工程直接在目录执行）。'
                        : '不绑定项目集时，直接按独立模式执行一次所选工具或工具链。'}
                    </small>
                  </div>

                  <div className="field">
                    <span>执行工具 / 工具链</span>
                    <Combobox
                      ariaLabel={`${sched.label || sched.id} 执行工具`}
                      value={sched.toolId ?? ''}
                      options={toolOptions}
                      allowCustom={false}
                      clearable={false}
                      placeholder="搜索并选择要触发的原子工具或工具链…"
                      onChange={nextId => patch({ toolId: nextId, paramValues: undefined })}
                    />
                    {!sched.toolId && <small className="param-warn">尚未选择要触发的工具或工具链。</small>}
                    {sched.toolId && !targetTool && <small className="param-warn">引用的工具「{sched.toolId}」不存在，请重新选择。</small>}
                    {targetTool && isChain(targetTool) && chainMeta && (
                      <div className="schedule-chain-preview">
                        {chainMeta.cycleError && (
                          <small className="param-warn">存在循环引用：{chainMeta.cycleError}</small>
                        )}
                        <ChainFlowView
                          steps={targetTool.steps ?? []}
                          allApps={draft.apps}
                          chainId={targetTool.id}
                          outerValues={paramValues}
                          compact
                          ariaLabel={`${targetTool.label || targetTool.id} 执行流程`}
                        />
                      </div>
                    )}
                  </div>

                  {paramDefs.length > 0 && (
                    <div className="field" aria-label="触发参数">
                      <span>触发参数（定时执行时自动传入）</span>
                      <small>留空时沿用参数默认值；必填参数建议在此明确填写，以免定时触发时因缺少参数报错。</small>
                      {paramDefs.map(def => {
                        const cacheKey = `${sched.id}:${targetTool!.id}:${def.name}`;
                        const histItems = paramHistory.values?.[targetTool!.id]?.[def.name] ?? [];
                        const merged: MergedParamOption[] = mergeParamOptions(def, dynamicMap[cacheKey] ?? [], histItems);
                        const loading = Boolean(loadingMap[cacheKey]);
                        const dynErr = errorMap[cacheKey];
                        const title = def.label || def.name;
                        return (
                          <div key={def.name}>
                            <div className="edit-actions step-var-row">
                              <span className="badge info" title={title}>{title} ({def.name}){def.required ? ' *' : ''}</span>
                              <Combobox
                                className="step-var-combo"
                                ariaLabel={`${sched.label || sched.id} 参数 ${title}`}
                                value={paramValues[def.name] ?? ''}
                                options={merged}
                                allowCustom
                                clearable
                                loading={loading}
                                placeholder={def.default ? `默认：${def.default}` : (def.required ? '必填参数值' : '可选，留空跳过')}
                                onChange={next => setParamValue(def.name, next)}
                              />
                              {def.provider && (
                                <button
                                  type="button"
                                  className="text-action param-refresh"
                                  disabled={loading}
                                  title="从参数提供器获取动态候选项"
                                  onClick={() => void refreshDynamic(cacheKey, def)}
                                >
                                  {loading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                                  候选
                                </button>
                              )}
                            </div>
                            {dynErr && <small className="param-warn">{title} 动态候选获取失败：{dynErr}</small>}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="settings-card compact-card">
                    <p>
                      {running
                        ? ((status?.runningCount ?? 0) > 1
                          ? `任务正在执行：${status?.workingCount ?? 0} 个运行中 · ${status?.queuedCount ?? 0} 个排队中`
                          : '任务正在执行')
                        : status?.pending
                          ? '等待补跑'
                          : status?.nextAt
                            ? `下次计划：${new Date(status.nextAt).toLocaleString()}`
                            : !sched.enabled
                              ? '自动执行已关闭'
                              : persisted
                                ? '暂无计划记录'
                                : '新任务尚未保存，保存设置后按计划生效'}
                    </p>
                    {status?.last?.finishedAt && (
                      <p>
                        上次：{new Date(status.last.finishedAt).toLocaleString()} · {stateName[status.last.state ?? ''] ?? status.last.state} · {status.last.summary}
                      </p>
                    )}
                  </div>

                  <div className="info-box">
                    Launcher 在托盘运行时会自动触发。错过计划后只补跑最近一次；命中多个工程时按工程流水线并行推进，遵循所选工具的「并发配额」与互斥组限流，任一步失败即停止当前工程后续步骤。
                  </div>
                </div>
              </div>
            </>
          );
        })()}
      </div>
    </div>
  );
}
