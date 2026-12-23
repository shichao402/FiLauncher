import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { ChevronDown, ChevronRight, FolderOpen, Loader2, Play, RefreshCw, X } from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox, type ComboboxOption } from './components/ui/combobox';
import { ChainFlowView } from './ChainFlowView';
import {
  aggregateChainMeta,
  effectiveProjectTarget,
  isChain,
  launchVarValues,
  projectLabel,
  toolCategoryLabel,
  type DepsView,
  type ParamHistory,
  type ParamOption,
  type Profile,
  type Project,
  type Settings,
} from './lib/api';
import {
  allowsCustomInput,
  fetchDynamicParamOptions,
  fetchParamHistory,
  initialParamValues,
  mergeParamOptions,
  saveParamHistory,
  validateParamValues,
} from './lib/params';

export type TargetSelection = {
  projectId?: string;
  projectRoot?: string;
};

const PROJECT_PREFIX = 'project:';

/** 工具参数确认框（单一状态源、与父级轮询隔离）：
 * - 从工程卡片打开（传入固定 project）：直接展示工具交互参数；
 * - 脱离卡片独立打开（project 为空，传入 projects 列表）：若工具需要/可选工程，在顶部用同一 Combobox 选择已登记工程或直接输入任意绝对目录。
 * - 所有候选选择统一使用 Combobox：支持实时文本筛选、仅外显最近历史、全键盘 Enter 顺序推进与末项直接提交。
 */
export function ParamPromptDialog({
  project,
  projects = [],
  profile,
  settings,
  deps,
  onClose,
  onSubmit,
}: {
  project?: Project | null;
  projects?: Project[];
  profile: Profile;
  settings?: Settings | null;
  deps?: DepsView | null;
  onClose: () => void;
  onSubmit: (values: Record<string, string>, target?: TargetSelection) => Promise<boolean>;
}) {
  const defs = useMemo(() => profile.paramDefs ?? [], [profile.paramDefs]);
  const targetMode = effectiveProjectTarget(profile, settings?.apps);
  const needsTargetPicker = !project && targetMode !== 'none';

  // 目标值统一编码：已登记工程为 "project:<id>"，手动目录直接为路径字符串，空串表示不指定工程。
  const [targetValue, setTargetValue] = useState<string>(() => {
    if (project) return `${PROJECT_PREFIX}${project.id}`;
    if (targetMode === 'required' && projects.length > 0) return `${PROJECT_PREFIX}${projects[0].id}`;
    return '';
  });

  const [history, setHistory] = useState<ParamHistory>({ values: {}, lastRun: {} });
  const [values, setValues] = useState<Record<string, string>>({});
  const [dynamicMap, setDynamicMap] = useState<Record<string, ParamOption[]>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [errorMap, setErrorMap] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showFlow, setShowFlow] = useState(false);

  const chainStepCount = useMemo(() => {
    if (!isChain(profile) || !settings?.apps) return 0;
    return aggregateChainMeta(profile, settings.apps).atomicSteps.length;
  }, [profile, settings?.apps]);
  const canPreviewFlow = isChain(profile) && (profile.steps?.length ?? 0) > 0 && Boolean(settings?.apps);

  const targetInputRef = useRef<HTMLInputElement | null>(null);
  const inputsRef = useRef<Array<HTMLInputElement | null>>([]);
  // 记录用户主动编辑过的字段；轮询刷新或切工程时绝不覆盖用户已改的值。
  const dirtyRef = useRef<Set<string>>(new Set());

  const resolvedTarget = useMemo<{ project: Project | null; root: string }>(() => {
    if (project) return { project, root: '' };
    const trimmed = targetValue.trim();
    if (!trimmed) return { project: null, root: '' };
    if (trimmed.startsWith(PROJECT_PREFIX)) {
      const id = trimmed.slice(PROJECT_PREFIX.length);
      return { project: projects.find(p => p.id === id) ?? null, root: '' };
    }
    const matched = projects.find(p => p.id === trimmed || projectLabel(p) === trimmed);
    if (matched) return { project: matched, root: '' };
    return { project: null, root: trimmed };
  }, [project, projects, targetValue]);

  const resolvedProject = resolvedTarget.project;
  const resolvedRoot = resolvedTarget.root;

  const contextVars = useMemo(() => {
    if (resolvedProject) {
      return settings
        ? launchVarValues(resolvedProject, settings, deps ?? null)
        : { branch: resolvedProject.branch || resolvedProject.inspection.branch || '' };
    }
    const base = settings ? launchVarValues(null, settings, deps ?? null) : {};
    return resolvedRoot ? { ...base, projectRoot: resolvedRoot, physicalPath: resolvedRoot } : base;
  }, [resolvedProject, resolvedRoot, settings, deps]);

  // 用 ref 读取最新上下文，避免 App 每 1.5 秒 refresh() 产生的新对象引用把表单重置拉回默认值。
  const latestRef = useRef({ defs, contextVars, needsTargetPicker, projectId: resolvedProject?.id, history });
  latestRef.current = { defs, contextVars, needsTargetPicker, projectId: resolvedProject?.id, history };

  const initKey = `${profile.id}::${project?.id ?? '__standalone__'}`;
  useEffect(() => {
    let active = true;
    dirtyRef.current = new Set();
    void fetchParamHistory().then(h => {
      if (!active) return;
      const { defs: curDefs, contextVars: curCtx, needsTargetPicker: pickTarget, projectId: curPid } = latestRef.current;
      setHistory(h);
      setValues(initialParamValues(profile.id, curDefs, h, curCtx, curPid));
      requestAnimationFrame(() => {
        if (pickTarget) targetInputRef.current?.focus();
        else inputsRef.current[0]?.focus();
      });
    });
    return () => { active = false; };
  }, [initKey, profile.id]);

  // 独立模式下用户显式切换目标工程/目录时，按新工程的实时上下文与工程专属历史重算未手动编辑的字段。
  const prevTargetIdRef = useRef<string>('');
  const targetContextKey = `${resolvedProject?.id ?? ''}::${resolvedRoot}`;
  useEffect(() => {
    if (!needsTargetPicker) return;
    if (!prevTargetIdRef.current) {
      prevTargetIdRef.current = targetContextKey;
      return;
    }
    if (prevTargetIdRef.current === targetContextKey) return;
    prevTargetIdRef.current = targetContextKey;
    const { defs: curDefs, contextVars: curCtx, projectId: curPid, history: curHist } = latestRef.current;
    const recomputed = initialParamValues(profile.id, curDefs, curHist, curCtx, curPid);
    setValues(prev => {
      let changed = false;
      const next = { ...prev };
      for (const def of curDefs) {
        if (dirtyRef.current.has(def.name)) continue;
        const nextVal = recomputed[def.name] ?? '';
        if (next[def.name] !== nextVal) {
          next[def.name] = nextVal;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [needsTargetPicker, targetContextKey, profile.id]);

  const loadDynamic = useCallback(
    async (paramName: string, providerId: string, providerParams?: string, force = false) => {
      setLoadingMap(prev => ({ ...prev, [paramName]: true }));
      setErrorMap(prev => { const next = { ...prev }; delete next[paramName]; return next; });
      try {
        const opts = await fetchDynamicParamOptions(
          providerId,
          resolvedProject?.id,
          providerParams,
          force,
          resolvedRoot || undefined,
        );
        setDynamicMap(prev => ({ ...prev, [paramName]: opts }));
      } catch (err) {
        setErrorMap(prev => ({ ...prev, [paramName]: String(err).replace(/^Error:\s*/, '') }));
      } finally {
        setLoadingMap(prev => ({ ...prev, [paramName]: false }));
      }
    },
    [resolvedProject?.id, resolvedRoot],
  );

  // 动态候选拉取只随稳定的 provider 定义签名与目标工程变化触发，不受父级 1.5s 轮询干扰。
  const providerSignature = useMemo(
    () => defs.filter(d => d.provider).map(d => `${d.name}=${d.provider ?? ''}:${d.providerParams ?? ''}`).join('|'),
    [defs],
  );
  useEffect(() => {
    if (!providerSignature) return;
    for (const def of latestRef.current.defs) {
      if (def.provider) void loadDynamic(def.name, def.provider, def.providerParams, false);
    }
  }, [profile.id, providerSignature, loadDynamic]);

  const targetOptions = useMemo<ComboboxOption[]>(() => (
    projects.map(p => ({
      value: `${PROJECT_PREFIX}${p.id}`,
      label: projectLabel(p),
      hideCode: true,
      desc: [
        p.branch && p.branch !== projectLabel(p) ? p.branch : '',
        p.origin === 'direct' ? '直连' : p.origin === 'git' ? 'Git' : p.origin === 'local' ? '本地' : '工程池',
        p.inspection.path || p.root || '',
      ].filter(Boolean).join(' · '),
    }))
  ), [projects]);

  const setFieldValue = (name: string, nextVal: string) => {
    dirtyRef.current.add(name);
    setSubmitError('');
    setValues(prev => ({ ...prev, [name]: nextVal }));
  };

  const confirm = async (overrideValues?: Record<string, string>, overrideTarget?: string) => {
    if (submitting) return;
    const activeTargetRaw = (overrideTarget ?? targetValue).trim();
    let targetSelection: TargetSelection | undefined;
    if (needsTargetPicker) {
      if (!activeTargetRaw) {
        if (targetMode === 'required') {
          setSubmitError('请选择目标工程或输入目录路径');
          targetInputRef.current?.focus();
          return;
        }
        targetSelection = {};
      } else if (activeTargetRaw.startsWith(PROJECT_PREFIX)) {
        targetSelection = { projectId: activeTargetRaw.slice(PROJECT_PREFIX.length) };
      } else {
        const matched = projects.find(p => p.id === activeTargetRaw || projectLabel(p) === activeTargetRaw);
        targetSelection = matched ? { projectId: matched.id } : { projectRoot: activeTargetRaw };
      }
    }

    const activeValues = overrideValues ?? values;
    const issue = validateParamValues(defs, activeValues, dynamicMap, errorMap, history.values?.[profile.id] ?? {});
    if (issue) {
      setSubmitError(issue.message);
      const idx = defs.findIndex(d => d.name === issue.paramName);
      if (idx >= 0) inputsRef.current[idx]?.focus();
      return;
    }

    setSubmitError('');
    setSubmitting(true);
    const cleaned: Record<string, string> = {};
    for (const def of defs) cleaned[def.name] = (activeValues[def.name] ?? '').trim();
    try {
      const ok = targetSelection !== undefined ? await onSubmit(cleaned, targetSelection) : await onSubmit(cleaned);
      if (ok) {
        const histPid = project?.id ?? targetSelection?.projectId;
        if (defs.length > 0) void saveParamHistory(profile.id, cleaned, histPid);
        onClose();
      }
    } catch (err) {
      setSubmitError(String(err).replace(/^Error:\s*/, ''));
    } finally {
      setSubmitting(false);
    }
  };

  const subtitle = project
    ? `工程：${projectLabel(project)}（Enter 进入下一项，末项直接执行）`
    : `${toolCategoryLabel(profile.category)} · ${targetMode === 'none' ? '独立运行' : targetMode === 'optional' ? '可选目标工程' : '需指定目标工程或目录'}（Enter 进入下一项，末项直接执行）`;

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="generation-backdrop" />
        <Dialog.Popup className="generation-dialog param-prompt-dialog" aria-label={`${profile.label} 参数配置`}>
          <div className="panel-title">
            <div>
              <Dialog.Title>{profile.label} · {defs.length > 0 ? '选择参数' : '指定目标'}</Dialog.Title>
              <Dialog.Description>{subtitle}</Dialog.Description>
            </div>
            <Dialog.Close render={<Button size="icon" variant="ghost" aria-label="关闭参数选择" />}><X size={16} /></Dialog.Close>
          </div>
          {submitError && <div className="error-box" role="alert">{submitError}</div>}
          {profile.description && <p className="param-prompt-desc">{profile.description}</p>}
          {canPreviewFlow && settings?.apps && (
            <div className="param-flow-preview">
              <button
                type="button"
                className="text-action param-flow-toggle"
                aria-expanded={showFlow}
                onClick={() => setShowFlow(v => !v)}
              >
                {showFlow ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {showFlow ? '收起执行流程' : `查看执行流程（共 ${chainStepCount} 个原子步骤）`}
              </button>
              {showFlow && (
                <ChainFlowView
                  steps={profile.steps ?? []}
                  allApps={settings.apps}
                  chainId={profile.id}
                  outerValues={values}
                  compact
                  ariaLabel={`${profile.label} 执行流程预览`}
                />
              )}
            </div>
          )}
          <div className="param-prompt-list">
            {needsTargetPicker && (
              <div className="field param-prompt-field">
                <div className="param-prompt-label">
                  <span><FolderOpen size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />目标工程 / 目录{targetMode === 'required' && <em className="param-req">必填</em>}</span>
                </div>
                <Combobox
                  inputRef={targetInputRef}
                  ariaLabel="目标工程或目录"
                  value={targetValue}
                  options={targetOptions}
                  allowCustom
                  clearable={targetMode !== 'required'}
                  displayMode="label"
                  placeholder={targetMode === 'required' ? '搜索已登记工程，或直接输入任意目录路径…' : '可留空独立运行，或搜索工程 / 输入目录路径…'}
                  onChange={next => { setSubmitError(''); setTargetValue(next); }}
                  onConfirm={committed => {
                    if (defs.length > 0) inputsRef.current[0]?.focus();
                    else void confirm(undefined, committed);
                  }}
                  onQuickSubmit={committed => void confirm(undefined, committed)}
                />
              </div>
            )}
            {defs.map((def, index) => {
              const histItems = history.values?.[profile.id]?.[def.name] ?? [];
              const dynamicOpts = dynamicMap[def.name] ?? [];
              const dynErr = errorMap[def.name];
              const loading = Boolean(loadingMap[def.name]);
              const merged = mergeParamOptions(def, dynamicOpts, histItems);
              const allowCustom = allowsCustomInput(def, Boolean(dynErr));
              const current = values[def.name] ?? '';
              const title = def.label || def.name;
              return (
                <div className="field param-prompt-field" key={def.name}>
                  <div className="param-prompt-label">
                    <span>{title} <code>{`{${def.name}}`}</code>{def.required && <em className="param-req">必填</em>}</span>
                    {def.provider && (
                      <button
                        type="button"
                        className="text-action param-refresh"
                        disabled={loading}
                        onClick={() => void loadDynamic(def.name, def.provider!, def.providerParams, true)}
                      >
                        {loading ? <><Loader2 size={12} className="spin" /> 获取候选中…</> : <><RefreshCw size={12} /> 刷新候选</>}
                      </button>
                    )}
                  </div>
                  <Combobox
                    inputRef={el => { inputsRef.current[index] = el; }}
                    ariaLabel={title}
                    inputClassName={allowCustom ? 'mono' : ''}
                    value={current}
                    options={merged}
                    allowCustom={allowCustom}
                    clearable={!def.required}
                    showRecentChips
                    loading={loading}
                    placeholder={allowCustom
                      ? (def.required ? '输入或搜索候选…' : '留空表示不传此参数')
                      : (def.required ? '输入关键字筛选并选择…' : '可留空，或输入关键字筛选…')}
                    onChange={next => setFieldValue(def.name, next)}
                    onConfirm={committed => {
                      const nextVals = { ...values, [def.name]: committed };
                      if (index < defs.length - 1) inputsRef.current[index + 1]?.focus();
                      else void confirm(nextVals);
                    }}
                    onQuickSubmit={committed => void confirm({ ...values, [def.name]: committed })}
                  />
                  {dynErr && <small className="param-warn">动态获取失败（已切换为手动/历史输入）：{dynErr}</small>}
                </div>
              );
            })}
          </div>
          <div className="edit-actions" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={onClose}>取消</Button>
            <Button variant="default" disabled={submitting} onClick={() => void confirm()}>
              {submitting ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
              {submitting ? '正在提交…' : '执行工具'}
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
