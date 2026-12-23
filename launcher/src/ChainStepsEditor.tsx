import { useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox, type ComboboxOption } from './components/ui/combobox';
import { ChainFlowView } from './ChainFlowView';
import { StepVars, type StepVarsValue } from './StepVars';
import {
  chainStepId,
  expandChainAtomicSteps,
  groupAppsByCategory,
  isChain,
  isProvider,
  LOCK_POLICY_OPTIONS,
  summarizeStepBindings,
  summarizeStepRecoveries,
  wouldCreateChainCycle,
  type ChainStep,
  type LockPolicy,
  type ParamHistory,
  type Profile,
} from './lib/api';

const stepObj = (s: ChainStep): Exclude<ChainStep, string> => (typeof s === 'string' ? { id: s } : s);

function countConfiguredBindings(obj: Exclude<ChainStep, string>): number {
  return Object.keys(obj.use ?? {}).length
    + Object.keys(obj.literal ?? {}).length
    + (obj.ignore?.length ?? 0);
}

/** 工具链步骤编排器：默认紧凑卡片（外显关键绑定与自愈摘要），按需展开变量绑定与子链预览。 */
export function ChainStepsEditor({
  chainId,
  steps,
  allApps,
  outerParamNames,
  paramHistory,
  onNavigateChain,
  onChange,
}: {
  chainId: string;
  steps: ChainStep[];
  allApps: Profile[];
  outerParamNames: string[];
  paramHistory: ParamHistory;
  onNavigateChain?: (id: string) => void;
  onChange: (next: ChainStep[]) => void;
}) {
  const appById = useMemo(() => new Map(allApps.map(a => [a.id, a])), [allApps]);
  const [expandedVars, setExpandedVars] = useState<Set<number>>(() => new Set());
  const [expandedSubChains, setExpandedSubChains] = useState<Set<number>>(() => new Set());

  const toggleIndex = (
    setter: React.Dispatch<React.SetStateAction<Set<number>>>,
    idx: number,
  ) => {
    setter(prev => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  // 切换或重排步骤后清空展开下标，避免下标错位导致错误展开别的步骤。
  const reorderAndChange = (next: ChainStep[]) => {
    setExpandedVars(new Set());
    setExpandedSubChains(new Set());
    onChange(next);
  };

  // 排除参数提供器、自身以及会形成循环引用的子链。
  const candidateOptions = useMemo<ComboboxOption[]>(() => {
    const eligible = allApps.filter(a => (
      !isProvider(a)
      && a.id !== chainId
      && !wouldCreateChainCycle(chainId, a.id, allApps)
    ));
    return groupAppsByCategory(eligible).flatMap(group => (
      group.items.map(a => ({
        value: a.id,
        label: isChain(a) ? `${a.label} [工具链 · ${(a.steps ?? []).length} 步]` : a.label,
        group: group.label,
      }))
    ));
  }, [allApps, chainId]);

  return (
    <div className="field" aria-label="工具链步骤">
      <span>执行步骤（按顺序执行，可引用原子工具或嵌套其他工具链）</span>
      <small>
        运行时会自动递归展开嵌套子链，按顺序逐一执行并复用并发配额与文件锁保护；任一步骤失败默认立即终止（fail-fast）。
      </small>
      {!steps.length && <small className="muted">尚未添加步骤，请从下方搜索并添加至少一个原子工具或子链。</small>}
      {steps.map((raw, pos) => {
        const id = chainStepId(raw);
        const obj = stepObj(raw);
        const params = obj.params ?? '';
        const app = appById.get(id);
        const label = app?.label ?? id;
        const missing = !app;
        const cyclic = app ? wouldCreateChainCycle(chainId, id, allApps) : false;
        const subChain = app ? isChain(app) : false;
        const subAtomicCount = subChain && app ? expandChainAtomicSteps(app.id, allApps).length : 0;
        const vars = app?.vars ?? [];
        const paramDefs = app?.paramDefs ?? [];
        const hasVars = vars.length > 0 || paramDefs.length > 0;
        const configuredCount = countConfiguredBindings(obj);
        const bindings = summarizeStepBindings(obj, app);
        const recoveries = summarizeStepRecoveries(obj.onError, appById);
        const varsOpen = expandedVars.has(pos);
        const subOpen = expandedSubChains.has(pos);

        const setParams = (text: string) =>
          onChange(steps.map((s, i) => (i === pos ? { ...stepObj(s), ...(text ? { params: text } : { params: undefined }) } : s)));
        const setStepLockPolicy = (lp: string) =>
          onChange(steps.map((s, i) => (i === pos ? { ...stepObj(s), ...(lp ? { lockPolicy: lp as LockPolicy } : { lockPolicy: undefined }) } : s)));
        const setBindings = (next: StepVarsValue) =>
          onChange(steps.map((s, i) => (i === pos ? {
            ...stepObj(s),
            ...(next.use ? { use: next.use } : { use: undefined }),
            ...(next.ignore ? { ignore: next.ignore } : { ignore: undefined }),
            ...(next.literal ? { literal: next.literal } : { literal: undefined }),
          } : s)));

        return (
          <div className="param-def-card step-card-compact" key={`${id}-${pos}`}>
            <div className="step-card-head">
              <div className="step-card-title">
                <span className="badge info">#{pos + 1} {label}</span>
                {subChain && <span className="badge ready">子链 · {subAtomicCount} 步</span>}
                {missing && <span className="badge warn">工具不存在</span>}
                {cyclic && <span className="badge warn">存在循环引用</span>}
                {bindings.length > 0 && (
                  <span className="chain-pills">
                    {bindings.map((b, i) => (
                      <span key={`${b.key}-${i}`} className={`chain-pill ${b.kind}`} title={`${b.key}: ${b.value}`}>
                        {b.display}
                      </span>
                    ))}
                  </span>
                )}
                {recoveries.length > 0 && (
                  <span className="chain-pills">
                    {recoveries.map((r, i) => (
                      <span key={`${r.code}-${i}`} className="chain-pill recovery" title={`错误码 ${r.code}`}>
                        <ShieldAlert size={11} />
                        {r.display}
                      </span>
                    ))}
                  </span>
                )}
              </div>
              <div className="step-card-actions">
                {subChain && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={subOpen}
                    onClick={() => toggleIndex(setExpandedSubChains, pos)}
                  >
                    {subOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {subOpen ? '收起子步骤' : '展开子步骤'}
                  </Button>
                )}
                {subChain && onNavigateChain && (
                  <Button
                    size="sm"
                    variant="ghost"
                    title={`跳转编辑子链 ${label}`}
                    onClick={() => onNavigateChain(id)}
                  >
                    <ArrowUpRight size={13} />
                    编辑子链
                  </Button>
                )}
                {hasVars && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={varsOpen}
                    onClick={() => toggleIndex(setExpandedVars, pos)}
                  >
                    <SlidersHorizontal size={12} />
                    {configuredCount > 0 ? `变量绑定 (${configuredCount})` : '变量绑定'}
                  </Button>
                )}
                <Button size="sm" variant="ghost" disabled={pos === 0} onClick={() => reorderAndChange([...steps.slice(0, pos - 1), raw, steps[pos - 1], ...steps.slice(pos + 1)])}>上移</Button>
                <Button size="sm" variant="ghost" disabled={pos === steps.length - 1} onClick={() => reorderAndChange([...steps.slice(0, pos), steps[pos + 1], raw, ...steps.slice(pos + 2)])}>下移</Button>
                <Button size="sm" variant="ghost" onClick={() => reorderAndChange(steps.filter((_, i) => i !== pos))}>移除</Button>
              </div>
            </div>
            <div className="step-card-controls">
              <input
                aria-label={`步骤 ${pos + 1} ${label} 附加参数`}
                className="mono"
                value={params}
                placeholder="附加参数（可含 {branch} / {projectRoot} / 外层链参数）"
                onChange={e => setParams(e.target.value)}
                spellCheck={false}
              />
              <select
                aria-label={`步骤 ${pos + 1} ${label} 锁策略`}
                title="本步骤遇到文件锁时的处理策略（留空则沿用工具链或子工具默认）"
                value={obj.lockPolicy ?? ''}
                onChange={e => setStepLockPolicy(e.target.value)}
              >
                <option value="">锁策略：沿用默认</option>
                {LOCK_POLICY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            {subChain && app && subOpen && (
              <div className="step-subchain-preview">
                <ChainFlowView
                  steps={app.steps ?? []}
                  allApps={allApps}
                  chainId={id}
                  compact
                  onNavigateChain={onNavigateChain}
                  ariaLabel={`${label} 内部流程`}
                />
              </div>
            )}
            {hasVars && varsOpen && (
              <StepVars
                vars={vars}
                paramDefs={paramDefs}
                toolId={id}
                history={paramHistory}
                extraVarSuggestions={outerParamNames}
                value={{ use: obj.use, ignore: obj.ignore, literal: obj.literal }}
                onChange={setBindings}
              />
            )}
          </div>
        );
      })}
      {candidateOptions.length > 0 && (
        <div className="edit-actions">
          <Combobox
            className="schedule-add-step-combo"
            ariaLabel={`添加 ${chainId} 执行步骤`}
            value=""
            options={candidateOptions}
            allowCustom={false}
            clearOnSelect
            placeholder="搜索并添加原子工具或子工具链…"
            onChange={nextId => {
              if (nextId) onChange([...steps, { id: nextId }]);
            }}
          />
        </div>
      )}
    </div>
  );
}
