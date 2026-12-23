import { useMemo, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { Combobox, type ComboboxOption } from './components/ui/combobox';
import { VARIABLE_SUGGESTIONS, type ParamDef, type ParamHistory, type ParamOption } from './lib/api';
import { fetchDynamicParamOptions, mergeParamOptions, type MergedParamOption } from './lib/params';

/** 维护步骤里逐变量绑定的值，字段含义与 MaintenanceStep 的 use/ignore/literal 一致。 */
export type StepVarsValue = { use?: Record<string, string>; ignore?: string[]; literal?: Record<string, string> };

/** 一行一个变量：来源变量与字面量统一用可筛选 Combobox（支持自由输入与静态/动态/历史候选）。 */
export function StepVars({
  vars,
  paramDefs,
  toolId,
  history,
  extraVarSuggestions,
  value,
  onChange,
}: {
  vars: string[];
  paramDefs?: ParamDef[];
  toolId?: string;
  history?: ParamHistory;
  extraVarSuggestions?: string[];
  value: StepVarsValue;
  onChange: (next: StepVarsValue) => void;
}) {
  const [dynamicMap, setDynamicMap] = useState<Record<string, ParamOption[]>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [errorMap, setErrorMap] = useState<Record<string, string>>({});

  const varSuggestionOptions = useMemo<ComboboxOption[]>(() => {
    const extras = (extraVarSuggestions ?? []).filter(Boolean);
    const seen = new Set<string>();
    const list: ComboboxOption[] = [];
    for (const v of extras) {
      if (seen.has(v)) continue;
      seen.add(v);
      list.push({ value: v, label: `链参数 {${v}}`, group: '外层工具链参数', source: 'static' as const });
    }
    for (const v of VARIABLE_SUGGESTIONS) {
      if (seen.has(v)) continue;
      seen.add(v);
      list.push({ value: v, group: extras.length ? '上下文内置变量' : undefined, source: 'static' as const });
    }
    return list;
  }, [extraVarSuggestions]);

  const defByName = new Map<string, ParamDef>((paramDefs ?? []).map(d => [d.name, d]));
  const allNames = [...new Set([...(paramDefs ?? []).map(d => d.name), ...vars])].filter(Boolean);
  if (!allNames.length) return null;

  const use = value.use ?? {}, literal = value.literal ?? {}, ignore = value.ignore ?? [];

  const setUse = (name: string, text: string) => {
    const next: StepVarsValue = { ...value };
    const u = { ...(next.use ?? {}) };
    if (text) u[name] = text; else delete u[name];
    if (Object.keys(u).length) next.use = u; else delete next.use;
    if (text) {
      const l = { ...(next.literal ?? {}) };
      delete l[name];
      if (Object.keys(l).length) next.literal = l; else delete next.literal;
    }
    onChange(next);
  };

  const setLiteral = (name: string, text: string) => {
    const next: StepVarsValue = { ...value };
    const l = { ...(next.literal ?? {}) };
    if (text) l[name] = text; else delete l[name];
    if (Object.keys(l).length) next.literal = l; else delete next.literal;
    if (text) {
      const u = { ...(next.use ?? {}) };
      delete u[name];
      if (Object.keys(u).length) next.use = u; else delete next.use;
    }
    onChange(next);
  };

  const toggleIgnore = (name: string, checked: boolean) => {
    const next: StepVarsValue = { ...value };
    const set = new Set(next.ignore ?? []);
    if (checked) set.add(name); else set.delete(name);
    if (set.size) next.ignore = [...set]; else delete next.ignore;
    onChange(next);
  };

  const refreshDynamic = async (def: ParamDef) => {
    if (!def.provider) return;
    setLoadingMap(prev => ({ ...prev, [def.name]: true }));
    setErrorMap(prev => { const next = { ...prev }; delete next[def.name]; return next; });
    try {
      const opts = await fetchDynamicParamOptions(def.provider, undefined, def.providerParams, true);
      setDynamicMap(prev => ({ ...prev, [def.name]: opts }));
    } catch (err) {
      setErrorMap(prev => ({ ...prev, [def.name]: String(err).replace(/^Error:\s*/, '') }));
    } finally {
      setLoadingMap(prev => ({ ...prev, [def.name]: false }));
    }
  };

  return (
    <div className="field" aria-label="变量绑定">
      <span>变量绑定</span>
      <small className="muted">来源可填 pool.xxx / slot.xxx（键在运行时才知道，可自由输入）或扁平变量；字面量自动关联参数预设与历史值，与来源二选一，勾选忽略则不传该参数。</small>
      {allNames.map(name => {
        const off = ignore.includes(name);
        const def = defByName.get(name);
        const histItems = toolId ? (history?.values?.[toolId]?.[name] ?? []) : [];
        const merged: MergedParamOption[] = def
          ? mergeParamOptions(def, dynamicMap[name] ?? [], histItems)
          : histItems.map(h => ({ value: h.value, source: 'history' as const, usedAt: h.usedAt }));
        const loading = Boolean(loadingMap[name]);
        const dynErr = errorMap[name];
        return (
          <div key={name} aria-label={`变量 ${name}`}>
            <div className="edit-actions step-var-row">
              <span className="badge info" title={def?.label || name}>{def?.label ? `${def.label} (${name})` : name}</span>
              <Combobox
                className="step-var-combo"
                ariaLabel={`${name} 来源变量`}
                value={use[name] ?? ''}
                options={varSuggestionOptions}
                allowCustom
                clearable
                disabled={off}
                placeholder="来源变量（pool.* / slot.* / 扁平变量）"
                onChange={next => setUse(name, next)}
              />
              <Combobox
                className="step-var-combo"
                ariaLabel={`${name} 字面量`}
                value={literal[name] ?? ''}
                options={merged}
                allowCustom
                clearable
                loading={loading}
                disabled={off}
                placeholder={def?.default ? `字面量（默认：${def.default}）` : '字面量（与来源二选一）'}
                onChange={next => setLiteral(name, next)}
              />
              {def?.provider && (
                <button
                  type="button"
                  className="text-action param-refresh"
                  disabled={off || loading}
                  title="从辅助工具获取动态候选项"
                  onClick={() => void refreshDynamic(def)}
                >
                  {loading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                  候选
                </button>
              )}
              <label className="check-row">
                <input
                  type="checkbox"
                  aria-label={`${name} 忽略`}
                  checked={off}
                  onChange={e => toggleIgnore(name, e.target.checked)}
                />
                忽略
              </label>
            </div>
            {dynErr && <small className="param-warn">{name} 动态候选获取失败：{dynErr}</small>}
          </div>
        );
      })}
    </div>
  );
}
