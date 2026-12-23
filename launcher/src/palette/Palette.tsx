import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { ArrowLeft, CornerDownLeft, FolderOpen, Loader2, RefreshCw, Search, Wrench } from 'lucide-react';
import {
  api,
  effectiveProjectTarget,
  finishTask,
  isChain,
  isInternal,
  isPinnedSlot,
  isProvider,
  isSelfManaged,
  launchVarValues,
  native,
  projectLabel,
  watchTheme,
  type ParamDef,
  type ParamHistory,
  type ParamOption,
  type Profile,
  type Project,
  type Settings,
  type Task,
} from '../lib/api';
import {
  DIR_ACTION,
  STANDALONE_PROJECT_ID,
  describe,
  describeStandalone,
  loadHistory,
  matchCandidates,
  recordUse,
  type Candidate,
} from '../lib/palette';
import {
  allowsCustomInput,
  fetchDynamicParamOptions,
  fetchParamHistory,
  filterParamOptions,
  hasInteractiveParams,
  initialParamValues,
  mergeParamOptions,
  optionCodeText,
  optionPrimaryText,
  saveParamHistory,
  validateParamValues,
  type MergedParamOption,
} from '../lib/params';

type Data = { projects: Project[]; settings: Settings; tasks: Task[] };
type ParamStep = { candidate: Candidate; profile: Profile; defs: ParamDef[]; hasTargetField: boolean };

const TARGET_PARAM_NAME = '__target__';
const PROJECT_PREFIX = 'project:';
const SANITIZE = (raw: string) => raw.replace(/[\r\n\t]+/g, ' ').replace(/[^A-Za-z0-9 _\-.]/g, '').replace(/^\s+/, '').replace(/\s{2,}/g, ' ');
const EMPTY_PARAM_HISTORY: ParamHistory = { values: {}, lastRun: {} };

export default function Palette() {
  const [data, setData] = useState<Data | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState(() => loadHistory());

  // Step 2：纯键盘参数（及独立工具目标工程/目录）二次确认流
  const [paramStep, setParamStep] = useState<ParamStep | null>(null);
  const [paramIdx, setParamIdx] = useState(0);
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [paramHistory, setParamHistory] = useState<ParamHistory>(EMPTY_PARAM_HISTORY);
  const [dynamicMap, setDynamicMap] = useState<Record<string, ParamOption[]>>({});
  const [loadingMap, setLoadingMap] = useState<Record<string, boolean>>({});
  const [errorMap, setErrorMap] = useState<Record<string, string>>({});
  const [paramInput, setParamInput] = useState('');
  const [paramTyped, setParamTyped] = useState(false);
  const [optIdx, setOptIdx] = useState(-1);
  const [optMoved, setOptMoved] = useState(false);

  const list = useRef<HTMLDivElement>(null);
  const paramList = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const paramInputRef = useRef<HTMLInputElement>(null);
  const attempt = useRef(0);

  const clearParamStep = useCallback(() => {
    setParamStep(null);
    setParamIdx(0);
    setParamValues({});
    setDynamicMap({});
    setLoadingMap({});
    setErrorMap({});
    setParamInput('');
    setParamTyped(false);
    setOptIdx(-1);
    setOptMoved(false);
    setError('');
  }, []);

  const load = useCallback(async () => {
    try {
      const [projects, settings, tasks] = await Promise.all([
        api<Project[]>('GET', '/api/projects'),
        api<Settings>('GET', '/api/settings'),
        api<Task[]>('GET', '/api/tasks'),
      ]);
      setData({ projects, settings, tasks });
      setHistory(loadHistory());
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const reset = useCallback(() => {
    attempt.current++;
    setQuery('');
    setSelected(0);
    setError('');
    setRunning(false);
    busy.current = false;
    composing.current = false;
    clearParamStep();
  }, [clearParamStep]);

  useEffect(() => {
    void load();
    inputRef.current?.focus();
    if (!native) return;
    let off: (() => void) | undefined;
    let disposed = false;
    void listen('palette-shown', () => {
      reset();
      void load();
      inputRef.current?.focus();
    }).then(unlisten => {
      if (disposed) unlisten();
      else off = unlisten;
    });
    window.addEventListener('blur', reset);
    return () => {
      disposed = true;
      attempt.current++;
      off?.();
      window.removeEventListener('blur', reset);
    };
  }, [load, reset]);

  useEffect(() => watchTheme(data?.settings.appearance.theme), [data?.settings.appearance.theme]);

  const candidates = useMemo(
    () => (data ? matchCandidates(data.projects, query, { profiles: data.settings.apps, tasks: data.tasks, history }) : []),
    [data, query, history],
  );
  const current = Math.min(selected, Math.max(candidates.length - 1, 0));

  useEffect(() => {
    if (!paramStep) {
      list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [current, candidates, paramStep]);

  const close = useCallback(() => {
    reset();
    if (native) void invoke('palette_hide').catch(e => console.warn(e));
  }, [reset]);

  const executeCandidate = useCallback(async (
    c: Candidate,
    resolvedParams?: Record<string, string>,
    target?: { projectId?: string; projectRoot?: string },
  ) => {
    if (busy.current) return;
    const activeAttempt = ++attempt.current;
    busy.current = true;
    setRunning(true);
    setError('');
    const dir = c.action.id === DIR_ACTION;
    try {
      let boundProject = c.project
        ?? (target?.projectId ? data?.projects.find(x => x.id === target.projectId) ?? null : null);

      if (boundProject?.copyPending) throw new Error('独立槽位尚未就绪，请先重试分配槽位或点挂槽');

      let approvedSlot = '';
      let approvedPath = '';
      if (boundProject && boundProject.poolId && !isSelfManaged(boundProject) && boundProject.inspection.state === 'unmounted') {
        // 带独立 copyId 的多开/固定独占卡必须按独立槽位实例做放置计划（purpose: copy），
        // 否则会命中同分支主槽 s01，claim 时因槽位已被主卡占用而失败。
        const isolated = Boolean(boundProject.copyId || isPinnedSlot(boundProject));
        const receipt = await api<{ taskId: string }>('POST', '/api/copies/plan', {
          poolId: boundProject.poolId,
          branch: boundProject.branch,
          purpose: isolated ? 'copy' : 'open',
          ...(isolated && boundProject.copyId ? { planCopy: boundProject.copyId } : {}),
        });
        const { placement } = await finishTask(receipt.taskId);
        if (activeAttempt !== attempt.current) return;
        if (!placement?.selected) throw new Error(placement?.reason || '没有可用槽位');
        approvedSlot = placement.selected.slot;
        approvedPath = placement.selected.path;
      }

      if (c.project) {
        const body = {
          ...(!dir ? { appId: c.action.id } : {}),
          ...(resolvedParams ? { paramValues: resolvedParams } : {}),
          approvedSlot,
          approvedPath,
        };
        await api('POST', `/api/projects/${c.project.id}/${dir ? 'directory' : 'open'}`, body);
      } else {
        const body = {
          ...(target?.projectId ? { projectId: target.projectId } : {}),
          ...(target?.projectRoot ? { projectRoot: target.projectRoot } : {}),
          ...(resolvedParams && Object.keys(resolvedParams).length ? { paramValues: resolvedParams } : {}),
          ...(approvedSlot ? { approvedSlot, approvedPath } : {}),
        };
        await api('POST', `/api/apps/${encodeURIComponent(c.action.id)}/run`, body);
      }
      if (resolvedParams && Object.keys(resolvedParams).length && !dir) {
        void saveParamHistory(c.action.id, resolvedParams, c.project?.id ?? target?.projectId);
      }
      const nextHistory = recordUse(c.project?.id ?? STANDALONE_PROJECT_ID, c.action.id);
      if (activeAttempt === attempt.current) {
        setHistory(nextHistory);
        close();
      }
    } catch (e) {
      if (activeAttempt === attempt.current) setError(String(e).replace(/^Error:\s*/, ''));
    } finally {
      if (activeAttempt === attempt.current) {
        setRunning(false);
        busy.current = false;
      }
    }
  }, [close, data?.projects]);

  const focusParamField = useCallback((
    idx: number,
    defs: ParamDef[],
    profileId: string,
    vals: Record<string, string>,
    hist: ParamHistory,
    dyn: Record<string, ParamOption[]>,
  ) => {
    const def = defs[idx];
    if (!def) return;
    const cur = vals[def.name] ?? '';
    const merged = mergeParamOptions(def, dyn[def.name] ?? [], def.name === TARGET_PARAM_NAME ? [] : (hist.values?.[profileId]?.[def.name] ?? []));
    let nextOpt = -1;
    if (cur) {
      nextOpt = merged.findIndex(o => o.value === cur);
    } else if (def.required && merged.length > 0) {
      nextOpt = 0;
    }
    setParamIdx(idx);
    setParamInput(def.name === TARGET_PARAM_NAME && cur.startsWith(PROJECT_PREFIX)
      ? (merged.find(o => o.value === cur)?.label ?? cur)
      : cur);
    setParamTyped(false);
    setOptMoved(false);
    setOptIdx(nextOpt);
    setError('');
    requestAnimationFrame(() => {
      paramInputRef.current?.focus();
      paramInputRef.current?.select();
    });
  }, []);

  const loadDynamicForParam = useCallback(async (
    projectId: string | undefined,
    projectRoot: string | undefined,
    paramName: string,
    providerId: string,
    providerParams: string | undefined,
    force: boolean,
    stepAttempt: number,
  ) => {
    setLoadingMap(prev => ({ ...prev, [paramName]: true }));
    setErrorMap(prev => { const next = { ...prev }; delete next[paramName]; return next; });
    try {
      const opts = await fetchDynamicParamOptions(providerId, projectId, providerParams, force, projectRoot);
      if (stepAttempt !== attempt.current) return;
      setDynamicMap(prev => ({ ...prev, [paramName]: opts }));
    } catch (err) {
      if (stepAttempt !== attempt.current) return;
      setErrorMap(prev => ({ ...prev, [paramName]: String(err).replace(/^Error:\s*/, '') }));
    } finally {
      if (stepAttempt === attempt.current) {
        setLoadingMap(prev => ({ ...prev, [paramName]: false }));
      }
    }
  }, []);

  const targetFromValue = useCallback((raw?: string): { projectId?: string; projectRoot?: string } => {
    const text = (raw ?? '').trim();
    if (!text) return {};
    if (text.startsWith(PROJECT_PREFIX)) return { projectId: text.slice(PROJECT_PREFIX.length) };
    const matched = data?.projects.find(p => projectLabel(p) === text || p.id === text);
    if (matched) return { projectId: matched.id };
    return { projectRoot: text };
  }, [data?.projects]);

  const enterParamStep = useCallback((c: Candidate, profile: Profile) => {
    const targetMode = effectiveProjectTarget(profile, data?.settings.apps);
    const hasTargetField = !c.project && targetMode !== 'none';
    const targetDef: ParamDef | null = hasTargetField ? {
      name: TARGET_PARAM_NAME,
      label: '目标工程 / 目录',
      required: targetMode === 'required',
      allowCustom: true,
      options: (data?.projects ?? []).map(p => ({
        value: `${PROJECT_PREFIX}${p.id}`,
        label: projectLabel(p),
        desc: describe(p, data?.settings.pools),
      })),
    } : null;
    const realDefs = profile.paramDefs ?? [];
    const allDefs = targetDef ? [targetDef, ...realDefs] : realDefs;

    const stepAttempt = ++attempt.current;
    const ctxVars = c.project
      ? (data?.settings
        ? launchVarValues(c.project, data.settings, null)
        : { branch: c.project.branch || c.project.inspection.branch || '' })
      : (data?.settings ? launchVarValues(null, data.settings, null) : {});

    setParamStep({ candidate: c, profile, defs: allDefs, hasTargetField });
    setDynamicMap({});
    setLoadingMap({});
    setErrorMap({});
    setError('');

    const defaultTargetVal = hasTargetField && targetMode === 'required' && data?.projects.length
      ? `${PROJECT_PREFIX}${data.projects[0].id}`
      : '';
    const quickVals: Record<string, string> = {
      ...(hasTargetField ? { [TARGET_PARAM_NAME]: defaultTargetVal } : {}),
      ...initialParamValues(profile.id, realDefs, EMPTY_PARAM_HISTORY, ctxVars, c.project?.id),
    };
    setParamValues(quickVals);
    focusParamField(0, allDefs, profile.id, quickVals, EMPTY_PARAM_HISTORY, {});

    void fetchParamHistory().then(hist => {
      if (stepAttempt !== attempt.current) return;
      setParamHistory(hist);
      const nextVals: Record<string, string> = {
        ...(hasTargetField ? { [TARGET_PARAM_NAME]: defaultTargetVal } : {}),
        ...initialParamValues(profile.id, realDefs, hist, ctxVars, c.project?.id),
      };
      setParamValues(nextVals);
      focusParamField(0, allDefs, profile.id, nextVals, hist, {});
    });

    if (c.project) {
      for (const def of realDefs) {
        if (def.provider) {
          void loadDynamicForParam(c.project.id, undefined, def.name, def.provider, def.providerParams, false, stepAttempt);
        }
      }
    }
  }, [data?.projects, data?.settings, focusParamField, loadDynamicForParam]);

  const run = useCallback(async (c: Candidate | undefined) => {
    if (!c || busy.current) return;
    if (c.issue) {
      setError(c.issue);
      return;
    }
    if (c.action.id !== DIR_ACTION) {
      const profile = data?.settings.apps.find(a => a.id === c.action.id);
      const needTarget = !c.project && effectiveProjectTarget(profile, data?.settings.apps) !== 'none';
      if (profile && (hasInteractiveParams(profile) || needTarget)) {
        enterParamStep(c, profile);
        return;
      }
    }
    await executeCandidate(c);
  }, [data?.settings.apps, enterParamStep, executeCandidate]);

  const defs = useMemo(() => paramStep?.defs ?? [], [paramStep]);
  const activeDef = paramStep ? defs[paramIdx] : undefined;
  const activeAllowCustom = useMemo(
    () => (activeDef ? allowsCustomInput(activeDef, Boolean(errorMap[activeDef.name])) : true),
    [activeDef, errorMap],
  );
  const activeMerged = useMemo<MergedParamOption[]>(() => {
    if (!paramStep || !activeDef) return [];
    const histItems = activeDef.name === TARGET_PARAM_NAME ? [] : (paramHistory.values?.[paramStep.profile.id]?.[activeDef.name] ?? []);
    return mergeParamOptions(activeDef, dynamicMap[activeDef.name] ?? [], histItems);
  }, [paramStep, activeDef, paramHistory, dynamicMap]);

  const activeOptions = useMemo<MergedParamOption[]>(() => {
    if (!activeDef) return [];
    if (!paramTyped) return activeMerged;
    return filterParamOptions(activeMerged, paramInput, activeAllowCustom);
  }, [activeDef, paramTyped, activeMerged, paramInput, activeAllowCustom]);

  useEffect(() => {
    if (paramStep) {
      paramList.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [optIdx, activeOptions, paramStep]);

  const submitAllParams = useCallback((step: ParamStep, nextValues: Record<string, string>) => {
    const target = step.hasTargetField ? targetFromValue(nextValues[TARGET_PARAM_NAME]) : undefined;
    if (step.hasTargetField && effectiveProjectTarget(step.profile, data?.settings.apps) === 'required' && !target?.projectId && !target?.projectRoot) {
      if (paramIdx !== 0) focusParamField(0, step.defs, step.profile.id, nextValues, paramHistory, dynamicMap);
      setError('请选择目标工程或输入目录路径');
      return;
    }
    const realDefs = step.profile.paramDefs ?? [];
    const issue = validateParamValues(
      realDefs,
      nextValues,
      dynamicMap,
      errorMap,
      paramHistory.values?.[step.profile.id] ?? {},
    );
    if (issue) {
      const badIdx = step.defs.findIndex(d => d.name === issue.paramName);
      if (badIdx >= 0 && badIdx !== paramIdx) {
        focusParamField(badIdx, step.defs, step.profile.id, nextValues, paramHistory, dynamicMap);
      }
      setError(issue.message);
      return;
    }
    const cleaned: Record<string, string> = {};
    for (const d of realDefs) cleaned[d.name] = (nextValues[d.name] ?? '').trim();
    void executeCandidate(step.candidate, cleaned, target);
  }, [dynamicMap, errorMap, paramHistory, paramIdx, focusParamField, executeCandidate, targetFromValue]);

  const resolveCurrentField = useCallback((explicitOption?: MergedParamOption): { ok: true; value: string } | { ok: false; error: string } => {
    if (!activeDef) return { ok: true, value: '' };
    const title = activeDef.label || activeDef.name;
    if (explicitOption) return { ok: true, value: explicitOption.value };
    if (optMoved && optIdx >= 0 && optIdx < activeOptions.length) {
      return { ok: true, value: activeOptions[optIdx].value };
    }
    const trimmed = paramInput.trim();
    if (paramTyped) {
      if (activeOptions.length > 0 && optIdx >= 0 && optIdx < activeOptions.length) {
        return { ok: true, value: activeOptions[optIdx].value };
      }
      if (activeAllowCustom) return { ok: true, value: trimmed };
      if (!trimmed && !activeDef.required) return { ok: true, value: '' };
      return { ok: false, error: `参数「${title}」须从候选项中选择` };
    }
    // 未键入时优先保留已选中的原值（兼容 __target__ 显示工程名、实际值是 project:<id>）
    if (activeDef.name === TARGET_PARAM_NAME && optIdx >= 0 && optIdx < activeOptions.length) {
      return { ok: true, value: activeOptions[optIdx].value };
    }
    if (trimmed) {
      if (!activeAllowCustom && activeMerged.length > 0 && !activeMerged.some(o => o.value === trimmed)) {
        if (optIdx >= 0 && optIdx < activeOptions.length) return { ok: true, value: activeOptions[optIdx].value };
        return { ok: false, error: `参数「${title}」须从候选项中选择` };
      }
      return { ok: true, value: trimmed };
    }
    if (activeDef.required) {
      if (optIdx >= 0 && optIdx < activeOptions.length) return { ok: true, value: activeOptions[optIdx].value };
      return { ok: false, error: `请填写必填参数「${title}」` };
    }
    return { ok: true, value: '' };
  }, [activeDef, optMoved, optIdx, activeOptions, paramInput, paramTyped, activeAllowCustom, activeMerged]);

  const confirmAndAdvance = useCallback((explicitOption?: MergedParamOption) => {
    if (!paramStep || !activeDef || busy.current) return;
    const resolved = resolveCurrentField(explicitOption);
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }
    let nextValues = { ...paramValues, [activeDef.name]: resolved.value };
    // 独立工具刚选完目标工程后，用该工程的实时上下文与工程专属历史重填后续默认值并拉取动态候选
    if (activeDef.name === TARGET_PARAM_NAME) {
      const target = targetFromValue(resolved.value);
      const chosenProject = target.projectId ? data?.projects.find(p => p.id === target.projectId) ?? null : null;
      if (chosenProject && data?.settings) {
        const ctxVars = launchVarValues(chosenProject, data.settings, null);
        const reseeded = initialParamValues(paramStep.profile.id, paramStep.profile.paramDefs ?? [], paramHistory, ctxVars, chosenProject.id);
        nextValues = { ...reseeded, [TARGET_PARAM_NAME]: resolved.value };
      }
      for (const def of paramStep.profile.paramDefs ?? []) {
        if (def.provider) {
          void loadDynamicForParam(target.projectId, target.projectRoot, def.name, def.provider, def.providerParams, false, attempt.current);
        }
      }
    }
    setParamValues(nextValues);
    if (paramIdx < defs.length - 1) {
      focusParamField(paramIdx + 1, defs, paramStep.profile.id, nextValues, paramHistory, dynamicMap);
    } else {
      submitAllParams(paramStep, nextValues);
    }
  }, [paramStep, activeDef, resolveCurrentField, paramValues, paramIdx, defs, focusParamField, paramHistory, dynamicMap, submitAllParams, targetFromValue, data?.projects, data?.settings, loadDynamicForParam]);

  const switchField = useCallback((targetIdx: number) => {
    if (!paramStep || !activeDef || defs.length === 0) return;
    const safeIdx = ((targetIdx % defs.length) + defs.length) % defs.length;
    const resolved = resolveCurrentField();
    const nextValues = resolved.ok ? { ...paramValues, [activeDef.name]: resolved.value } : paramValues;
    setParamValues(nextValues);
    focusParamField(safeIdx, defs, paramStep.profile.id, nextValues, paramHistory, dynamicMap);
  }, [paramStep, activeDef, defs, resolveCurrentField, paramValues, focusParamField, paramHistory, dynamicMap]);

  const backToStep1 = useCallback(() => {
    attempt.current++;
    clearParamStep();
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [clearParamStep]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.key === 'Process') return;
      if (!paramStep) {
        const move = (delta: number) => {
          e.preventDefault();
          setSelected(Math.min(Math.max(current + delta, 0), Math.max(candidates.length - 1, 0)));
        };
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        else if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) move(1);
        else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) move(-1);
        else if (e.key === 'PageDown') move(5);
        else if (e.key === 'PageUp') move(-5);
        else if (e.key === 'Enter') { e.preventDefault(); void run(candidates[current]); }
        return;
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        backToStep1();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
        if (activeDef?.provider) {
          e.preventDefault();
          const t = paramStep.candidate.project
            ? { projectId: paramStep.candidate.project.id, projectRoot: undefined }
            : targetFromValue(paramValues[TARGET_PARAM_NAME]);
          void loadDynamicForParam(t.projectId, t.projectRoot, activeDef.name, activeDef.provider, activeDef.providerParams, true, attempt.current);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!activeDef) return;
        const resolved = resolveCurrentField();
        if (!resolved.ok) {
          setError(resolved.error);
          return;
        }
        const nextValues = { ...paramValues, [activeDef.name]: resolved.value };
        setParamValues(nextValues);
        submitAllParams(paramStep, nextValues);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        if (defs.length > 1) switchField(paramIdx + (e.shiftKey ? -1 : 1));
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (activeOptions.length > 0) {
          setOptMoved(true);
          setOptIdx(prev => (prev < 0 ? 0 : Math.min(prev + 1, activeOptions.length - 1)));
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (activeOptions.length > 0) {
          setOptMoved(true);
          setOptIdx(prev => (prev < 0 ? activeOptions.length - 1 : Math.max(prev - 1, 0)));
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmAndAdvance();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    paramStep, candidates, current, run, close,
    backToStep1, activeDef, loadDynamicForParam, resolveCurrentField,
    paramValues, submitAllParams, defs.length, switchField, paramIdx,
    activeOptions.length, confirmAndAdvance, targetFromValue,
  ]);

  const apps = data?.settings.apps.filter(a => !isProvider(a) && !isInternal(a) && data.projects.some(p => (p.effectiveButtons ?? p.buttons).includes(a.id))) ?? [];
  const legend = [...apps.map(a => ({ key: (a.label || a.id).charAt(0).toLowerCase(), label: a.label || a.id })), { key: 'd', label: '目录' }];
  const hotkey = data?.settings.palette?.enabled ? data.settings.palette.hotkey : '';
  const commit = (raw: string) => { setError(''); setSelected(0); setQuery(SANITIZE(raw)); };

  if (paramStep && activeDef) {
    const isLast = paramIdx >= defs.length - 1;
    const dynLoading = Boolean(loadingMap[activeDef.name]);
    const dynError = errorMap[activeDef.name];
    const activeTitle = activeDef.label || activeDef.name;
    const headContext = paramStep.candidate.project
      ? projectLabel(paramStep.candidate.project)
      : (() => {
          const t = targetFromValue(paramValues[TARGET_PARAM_NAME]);
          if (t.projectId) return projectLabel(data?.projects.find(p => p.id === t.projectId) ?? { name: t.projectId, branch: '' });
          if (t.projectRoot) return t.projectRoot;
          return '独立运行';
        })();

    return (
      <div className="palette" role="dialog" aria-label={`${paramStep.profile.label} 参数确认`}>
        <div className="palette-param-head">
          <button type="button" className="palette-back" aria-label="返回选择工程与工具" onClick={backToStep1}><ArrowLeft size={15} /></button>
          <strong className="palette-param-title">{paramStep.profile.label}<span> · </span>{headContext}</strong>
          <span className="palette-param-step">{paramIdx + 1} / {defs.length}</span>
          {activeDef.provider && (
            <button
              type="button"
              className="palette-refresh"
              disabled={dynLoading}
              title="刷新动态候选 (Ctrl+R)"
              onClick={() => {
                const t = paramStep.candidate.project
                  ? { projectId: paramStep.candidate.project.id, projectRoot: undefined }
                  : targetFromValue(paramValues[TARGET_PARAM_NAME]);
                void loadDynamicForParam(t.projectId, t.projectRoot, activeDef.name, activeDef.provider!, activeDef.providerParams, true, attempt.current);
              }}
            >
              {dynLoading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
            </button>
          )}
        </div>
        {defs.length > 1 && (
          <div className="palette-param-tabs" role="tablist" aria-label="工具参数列表">
            {defs.map((d, idx) => {
              const rawVal = idx === paramIdx ? paramInput : (paramValues[d.name] ?? '');
              const val = d.name === TARGET_PARAM_NAME && rawVal.startsWith(PROJECT_PREFIX)
                ? (projectLabel(data?.projects.find(p => p.id === rawVal.slice(PROJECT_PREFIX.length)) ?? { name: rawVal, branch: '' }))
                : rawVal;
              return (
                <button
                  key={d.name}
                  type="button"
                  role="tab"
                  aria-selected={idx === paramIdx}
                  className={`palette-param-tab${idx === paramIdx ? ' active' : ''}${val ? ' filled' : ''}`}
                  onClick={() => switchField(idx)}
                >
                  <span>{d.label || d.name}{d.required ? '*' : ''}</span>
                  {val && <code>{val}</code>}
                </button>
              );
            })}
          </div>
        )}
        <div className="palette-input palette-param-input" role="combobox" aria-expanded={activeOptions.length > 0} aria-controls="palette-param-list" aria-activedescendant={optIdx >= 0 && optIdx < activeOptions.length ? `palette-param-opt-${optIdx}` : undefined} aria-label={activeTitle}>
          <span className="palette-param-tag">{activeTitle}{activeDef.required ? ' *' : ''}</span>
          <input
            ref={paramInputRef}
            className="palette-query-input"
            data-testid="palette-param-input"
            value={paramInput}
            readOnly={running}
            onChange={e => {
              const val = e.target.value;
              setError('');
              setParamInput(val);
              setParamTyped(true);
              setOptMoved(false);
              setOptIdx(0);
            }}
            placeholder={activeDef.name === TARGET_PARAM_NAME
              ? '上下选择已登记工程，或直接输入任意绝对路径…'
              : activeAllowCustom
                ? (activeDef.required ? '输入或上下选择…' : '输入、上下选择，或直接 Enter 留空跳过')
                : '上下选择候选项…'}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label={activeTitle}
          />
          {(running || dynLoading) && <Loader2 size={16} className="spin" />}
        </div>
        {error && <div className="palette-error" role="alert">{error}</div>}
        {dynError && <div className="palette-error" role="status">动态获取失败（可手动输入或选历史）：{dynError}</div>}
        <div className="palette-list" id="palette-param-list" role="listbox" aria-label={`${activeTitle} 候选项`} ref={paramList}>
          {activeOptions.map((opt, i) => {
            const primary = activeDef.name === TARGET_PARAM_NAME ? (opt.label || opt.value) : optionPrimaryText(opt);
            const code = activeDef.name === TARGET_PARAM_NAME ? '' : optionCodeText(opt);
            return (
              <div
                key={`${opt.source}-${opt.value}`}
                id={`palette-param-opt-${i}`}
                role="option"
                aria-selected={i === optIdx}
                className="palette-item"
                onMouseMove={() => { if (i !== optIdx) { setOptIdx(i); setOptMoved(true); } }}
                onClick={() => confirmAndAdvance(opt)}
              >
                <div className={`palette-icon palette-opt-badge ${opt.source}`} aria-hidden="true">
                  {activeDef.name === TARGET_PARAM_NAME
                    ? (opt.source === 'custom' ? '径' : '程')
                    : (opt.source === 'history' ? '近' : opt.source === 'dynamic' ? '动' : opt.source === 'custom' ? '输' : '预')}
                </div>
                <div className="palette-text">
                  <strong>
                    {primary}
                    {code && <span> · {code}</span>}
                  </strong>
                  <small>{opt.desc || (opt.source === 'history' ? '最近使用' : opt.source === 'dynamic' ? '动态候选' : opt.source === 'custom' ? '自定义输入' : '静态预设')}</small>
                </div>
                {i === optIdx && <kbd aria-hidden="true"><CornerDownLeft size={12} /></kbd>}
              </div>
            );
          })}
          {!activeOptions.length && (
            <div className="palette-empty">
              {dynLoading
                ? '正在获取动态候选项…'
                : activeAllowCustom
                  ? (activeDef.required ? '直接输入参数值后按 Enter。' : '直接输入参数值，或按 Enter 留空跳过。')
                  : '没有匹配的候选项。'}
            </div>
          )}
        </div>
        <footer className="palette-foot">
          <span className="palette-legend">
            <span><b>Enter</b> {isLast ? '提交执行' : '确认并下一项'}</span>
            {defs.length > 1 && <span><b>Tab</b> 切字段</span>}
            {activeDef.provider && <span><b>Ctrl+R</b> 刷新</span>}
            <span><b>Ctrl+Enter</b> 立即提交</span>
          </span>
          <span>↑↓ 选择 · Esc 返回</span>
        </footer>
      </div>
    );
  }

  return <div className="palette" role="dialog" aria-label="FiLauncher 快速启动">
    <div className="palette-input" role="combobox" aria-expanded={candidates.length > 0} aria-controls="palette-list" aria-activedescendant={candidates.length ? `palette-option-${current}` : undefined} aria-label="输入分支和应用">
      <Search size={18} />
      <input ref={inputRef} className="palette-query-input" data-testid="palette-query" value={query} readOnly={running}
        onChange={e => { if (composing.current) setQuery(e.target.value); else commit(e.target.value); }}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={e => { composing.current = false; commit(e.currentTarget.value); }}
        placeholder="输入分支和应用，或直接搜工具名（如 s2 u / svn / git）" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} aria-label="输入分支和应用" />
      {running && <Loader2 size={16} className="spin" />}
    </div>
    {error && <div className="palette-error" role="alert">{error}</div>}
    <div className="palette-list" id="palette-list" role="listbox" aria-label="候选" ref={list}>
      {!query && candidates.length > 0 && <div className="palette-section">最近使用</div>}
      {candidates.map((c, i) => {
        const prof = c.action.id === DIR_ACTION ? undefined : data?.settings.apps.find(a => a.id === c.action.id);
        const hasParams = hasInteractiveParams(prof);
        const isStandalone = !c.project;
        return <div key={c.key} id={`palette-option-${i}`} role="option" aria-selected={i === current} aria-disabled={c.issue ? true : undefined}
          className="palette-item" onMouseMove={() => { if (i !== current) setSelected(i); }} onClick={() => void run(c)}>
          <div className="palette-icon" aria-hidden="true">
            {c.action.id === DIR_ACTION ? <FolderOpen size={15} /> : isStandalone ? <Wrench size={15} /> : c.action.label.charAt(0).toUpperCase()}
          </div>
          <div className="palette-text">
            <strong>
              {c.action.label}
              {hasParams && <span className="palette-has-params"> · 参数</span>}
              {c.project
                ? <><span> · </span>{projectLabel(c.project)}</>
                : <span className="palette-has-params"> · {isChain(prof) ? '工具链' : '独立工具'}</span>}
            </strong>
            <small className={c.issue ? 'warn' : undefined}>
              {c.issue || (c.project ? describe(c.project, data?.settings.pools) : describeStandalone(prof, data?.settings.apps))}
            </small>
          </div>
          {i === current && !c.issue && <kbd aria-hidden="true"><CornerDownLeft size={12} /></kbd>}
        </div>;
      })}
      {!data && !error && <div className="palette-empty">正在读取工程…</div>}
      {data && !data.projects.length && !candidates.length && <div className="palette-empty">还没有工程。可输入工具名独立运行，或在主窗口登记工程池、添加本地工程。</div>}
      {data && data.projects.length > 0 && !candidates.length && (query
        ? <div className="palette-empty">没有匹配的工程或工具。分支按 _ 分段匹配，例如 <code>Release_S2_20261106</code> 可以用 <code>s2</code>、<code>rel</code>、<code>1106</code> 找到；也可直接输入工具名独立运行。</div>
        : <div className="palette-empty">输入分支和应用的片段，或直接输入工具名，回车打开。例如 <code>main r</code> 用 Rider 打开 main 分支，<code>svn</code> 独立运行工具；只输入分支会列出它能打开的应用，用过的排在前面。</div>)}
    </div>
    <footer className="palette-foot">
      <span className="palette-legend">{legend.map(x => <span key={x.label}><b>{x.key}</b> {x.label}</span>)}</span>
      <span>{'↑↓ 选择 · Enter 打开 · Esc 关闭'}{hotkey ? ` · ${hotkey}` : ''}</span>
    </footer>
  </div>;
}
