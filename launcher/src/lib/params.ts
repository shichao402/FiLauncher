import { api, native, NO_VALUE, renderVars, type ParamDef, type ParamHistory, type ParamHistoryItem, type ParamOption, type Profile } from './api';

export type SelectOption = {
  value: string;
  label?: string;
  desc?: string;
  group?: string;
  source?: 'history' | 'static' | 'dynamic' | 'custom';
  usedAt?: number;
  /** 为 true 时不在界面展示原始 value（适用于内部 ID，如工程 ID、项目集 ID）。 */
  hideCode?: boolean;
};

export type MergedParamOption = ParamOption & {
  source: 'history' | 'static' | 'dynamic' | 'custom';
  usedAt?: number;
};

const EMPTY_HISTORY: ParamHistory = { values: {}, lastRun: {}, lastRunByProject: {} };
const LOCAL_HISTORY_KEY = 'filauncher.param.history';

/** 去掉 label 末尾与 value 重复的括号后缀（如 "准备工作副本 (prepare)" → "准备工作副本"），避免展示层重复拼接。 */
export function optionPrimaryText(opt: Pick<SelectOption, 'value' | 'label'>): string {
  const raw = (opt.label ?? '').trim();
  if (!raw) return opt.value;
  const escaped = opt.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = raw.replace(new RegExp(`\\s*[\\(（]${escaped}[\\)）]$`, 'i'), '').trim();
  return stripped || raw;
}

/** 返回需要补充展示的原始值（若主文字本身就是 value、自定义输入提示行或声明 hideCode 则返回空串）。 */
export function optionCodeText(opt: Pick<SelectOption, 'value' | 'label' | 'source' | 'hideCode'>): string {
  if (opt.hideCode || opt.source === 'custom') return '';
  const primary = optionPrimaryText(opt);
  return primary.toLocaleLowerCase() === opt.value.toLocaleLowerCase() ? '' : opt.value;
}

/** 单行可读展示文本（用于输入框回显）。 */
export function formatOptionText(opt: Pick<SelectOption, 'value' | 'label' | 'source' | 'hideCode'>): string {
  const primary = optionPrimaryText(opt);
  const code = optionCodeText(opt);
  return code ? `${primary} (${code})` : primary;
}

/** 通用候选筛选（支持空格分词匹配 value / label / desc / group）。 */
export function filterSelectOptions<T extends SelectOption>(
  options: T[],
  input: string,
  allowCustom: boolean,
): Array<T | SelectOption> {
  const trimmed = input.trim();
  const tokens = trimmed.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const filtered = tokens.length
    ? options.filter(o => {
      const hay = `${o.value} ${o.label ?? ''} ${o.desc ?? ''} ${o.group ?? ''}`.toLocaleLowerCase();
      return tokens.every(t => hay.includes(t));
    })
    : options;
  if (allowCustom && trimmed && !options.some(o => o.value === trimmed)) {
    return [{ value: trimmed, label: `使用输入值：${trimmed}`, source: 'custom' as const }, ...filtered];
  }
  return filtered;
}

/** 判断工具是否配置了交互式参数（只要配置了 paramDefs，执行前均弹窗/二次确认）。 */
export function hasInteractiveParams(profile?: Pick<Profile, 'paramDefs'> | null): boolean {
  return Boolean(profile?.paramDefs && profile.paramDefs.length > 0);
}

/** 该参数是否允许用户输入候选之外的值：未配静态候选也未配动态提供器时自动允许手动输入。 */
export function allowsCustomInput(def: ParamDef, dynamicFailed = false): boolean {
  if (dynamicFailed) return true;
  if (typeof def.allowCustom === 'boolean') return def.allowCustom;
  const hasStatic = Boolean(def.options && def.options.length > 0);
  const hasDynamic = Boolean(def.provider && def.provider.trim());
  return !hasStatic && !hasDynamic;
}

/** 把「最近使用历史（按最后使用时间倒序）」与静态预设、动态获取的候选合并去重，交给界面统一渲染。 */
export function mergeParamOptions(
  def: ParamDef,
  dynamicOptions: ParamOption[] = [],
  historyItems: ParamHistoryItem[] = [],
): MergedParamOption[] {
  const catalog = new Map<string, ParamOption & { source: 'static' | 'dynamic' }>();
  for (const item of def.options ?? []) {
    if (item.value && !catalog.has(item.value)) catalog.set(item.value, { ...item, source: 'static' });
  }
  for (const item of dynamicOptions) {
    if (item.value && !catalog.has(item.value)) catalog.set(item.value, { ...item, source: 'dynamic' });
  }

  const sortedHistory = [...historyItems]
    .filter(h => Boolean(h?.value))
    .sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0));

  const seen = new Set<string>();
  const merged: MergedParamOption[] = [];

  for (const h of sortedHistory) {
    if (seen.has(h.value)) continue;
    seen.add(h.value);
    const meta = catalog.get(h.value);
    merged.push({
      value: h.value,
      label: meta?.label,
      desc: meta?.desc,
      source: 'history',
      usedAt: h.usedAt,
    });
  }
  for (const [val, meta] of catalog.entries()) {
    if (seen.has(val)) continue;
    seen.add(val);
    merged.push({ ...meta });
  }
  return merged;
}

/** 根据当前输入词过滤候选项；若允许自定义输入且输入词不在列表里，在首位附加一条「使用输入值」供回车直选。 */
export function filterParamOptions(
  merged: MergedParamOption[],
  input: string,
  allowCustom: boolean,
): MergedParamOption[] {
  return filterSelectOptions(merged, input, allowCustom) as MergedParamOption[];
}

/** 解析含 `{...}` 的动态上下文默认值；只有全部变量都有可用实值时才返回非空结果。 */
function renderDynamicDefault(template: string, contextVars: Record<string, string>): string | null {
  if (!template.includes('{')) return null;
  const { text, unknown } = renderVars(template, contextVars);
  if (unknown.length > 0 || !text || text.includes(NO_VALUE)) return null;
  return text;
}

/** 计算参数初始预填值：
 * 1. 动态上下文默认值（含 `{workcopy.type}` / `{branch}` 等模板且当前上下文有有效值）始终优先，绝不被历史覆盖；
 * 2. 若有 projectId，按工程隔离读取 `lastRunByProject[projectId][toolId]`；
 * 3. 若有静态默认值 `def.default`，优先使用静态默认；
 * 4. 仅在无工程上下文（独立工具）或老历史尚未记录过任何工程级隔离记录且无静态默认时，温和回退全局 `lastRun` / `values[0]`。 */
export function initialParamValues(
  toolId: string,
  defs: ParamDef[],
  history: ParamHistory,
  contextVars: Record<string, string> = {},
  projectId?: string,
): Record<string, string> {
  const pid = (projectId ?? '').trim();
  const byProj = history.lastRunByProject ?? {};
  const hasAnyProjectScoped = Object.values(byProj).some(m => Boolean(m && m[toolId] && Object.keys(m[toolId]).length > 0));
  const projLast = pid ? (byProj[pid]?.[toolId] ?? {}) : {};
  const globalLast = history.lastRun?.[toolId] ?? {};
  const vals = history.values?.[toolId] ?? {};
  const allowGlobalFallback = !pid || !hasAnyProjectScoped;

  const out: Record<string, string> = {};
  for (const def of defs) {
    // 1. 含变量的动态默认值：始终跟随当前槽/池/卡片实时状态
    if (def.default && def.default.includes('{')) {
      const rendered = renderDynamicDefault(def.default, contextVars);
      if (rendered !== null) {
        out[def.name] = rendered;
        continue;
      }
    }
    // 2. 当前工程专属的历史记录
    if (pid && typeof projLast[def.name] === 'string' && projLast[def.name] !== '') {
      out[def.name] = projLast[def.name];
      continue;
    }
    // 3. 独立工具（无工程）按全局上次运行 > 最近历史首条
    if (!pid) {
      if (typeof globalLast[def.name] === 'string' && globalLast[def.name] !== '') {
        out[def.name] = globalLast[def.name];
        continue;
      }
      const hist = vals[def.name];
      if (Array.isArray(hist) && hist.length > 0 && hist[0]?.value) {
        out[def.name] = hist[0].value;
        continue;
      }
    }
    // 4. 静态默认值
    if (def.default && !def.default.includes('{')) {
      out[def.name] = def.default;
      continue;
    }
    // 5. 老数据兼容兜底：尚未有按工程隔离记录且无静态默认值时，温和回退全局历史
    if (allowGlobalFallback) {
      if (typeof globalLast[def.name] === 'string' && globalLast[def.name] !== '') {
        out[def.name] = globalLast[def.name];
        continue;
      }
      const hist = vals[def.name];
      if (Array.isArray(hist) && hist.length > 0 && hist[0]?.value) {
        out[def.name] = hist[0].value;
        continue;
      }
    }
    out[def.name] = '';
  }
  return out;
}

/** 校验全部参数值；返回第一个错误消息，全部合法返回空串。 */
export function validateParamValues(
  defs: ParamDef[],
  values: Record<string, string>,
  dynamicByParam: Record<string, ParamOption[]> = {},
  failedByParam: Record<string, string> = {},
  historyValues: Record<string, ParamHistoryItem[]> = {},
): { paramName: string; message: string } | null {
  for (const def of defs) {
    const val = (values[def.name] ?? '').trim();
    const title = def.label || def.name;
    if (!val) {
      if (def.required) return { paramName: def.name, message: `请填写必填参数「${title}」` };
      continue;
    }
    const allowCustom = allowsCustomInput(def, Boolean(failedByParam[def.name]));
    if (!allowCustom) {
      const merged = mergeParamOptions(def, dynamicByParam[def.name] ?? [], historyValues[def.name] ?? []);
      if (merged.length > 0 && !merged.some(o => o.value === val)) {
        return { paramName: def.name, message: `参数「${title}」须从候选项中选择` };
      }
    }
  }
  return null;
}

/** 工具配置页便捷编辑：把多行文本（每行 `value` 或 `value | label | desc`）解析为 ParamOption[]。 */
export function parseStaticOptionsText(text: string): ParamOption[] {
  const seen = new Set<string>();
  const out: ParamOption[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('|').map(s => s.trim());
    const value = parts[0] ?? '';
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const opt: ParamOption = { value };
    if (parts[1]) opt.label = parts[1];
    if (parts[2]) opt.desc = parts[2];
    out.push(opt);
  }
  return out;
}

export function formatStaticOptionsText(options?: ParamOption[]): string {
  return (options ?? [])
    .map(o => [o.value, o.label, o.desc].filter((x, i) => i === 0 || Boolean(x)).join(' | '))
    .join('\n');
}

function loadLocalHistory(): ParamHistory {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(LOCAL_HISTORY_KEY) ?? 'null');
    if (raw && typeof raw === 'object' && raw.values && raw.lastRun) {
      return { values: raw.values, lastRun: raw.lastRun, lastRunByProject: raw.lastRunByProject ?? {} };
    }
  } catch { /* ignore */ }
  return structuredClone(EMPTY_HISTORY);
}

function saveLocalHistory(history: ParamHistory) {
  try { globalThis.localStorage?.setItem(LOCAL_HISTORY_KEY, JSON.stringify(history)); } catch { /* ignore */ }
}

/** 本地乐观更新参数历史（用于预览模式及请求发送后立即反映在 UI 里）。 */
export function recordParamHistoryInMemory(
  history: ParamHistory,
  toolId: string,
  values: Record<string, string>,
  now = Date.now(),
  projectId?: string,
): ParamHistory {
  const next: ParamHistory = {
    values: { ...(history.values ?? {}) },
    lastRun: { ...(history.lastRun ?? {}) },
    lastRunByProject: { ...(history.lastRunByProject ?? {}) },
  };
  const toolVals: Record<string, ParamHistoryItem[]> = { ...(next.values[toolId] ?? {}) };
  const last: Record<string, string> = { ...(next.lastRun[toolId] ?? {}) };
  for (const [k, raw] of Object.entries(values)) {
    last[k] = raw;
    if (!raw) continue;
    const prev = (toolVals[k] ?? []).filter(item => item.value !== raw);
    toolVals[k] = [{ value: raw, usedAt: now }, ...prev]
      .sort((a, b) => b.usedAt - a.usedAt)
      .slice(0, 20);
  }
  next.values[toolId] = toolVals;
  next.lastRun[toolId] = last;
  const pid = (projectId ?? '').trim();
  if (pid) {
    const projMap = { ...(next.lastRunByProject![pid] ?? {}) };
    projMap[toolId] = { ...(projMap[toolId] ?? {}), ...values };
    next.lastRunByProject![pid] = projMap;
  }
  return next;
}

export async function fetchParamHistory(): Promise<ParamHistory> {
  if (!native) return loadLocalHistory();
  try {
    const data = await api<ParamHistory>('GET', '/api/param-history');
    return {
      values: data?.values ?? {},
      lastRun: data?.lastRun ?? {},
      lastRunByProject: data?.lastRunByProject ?? {},
    };
  } catch {
    return loadLocalHistory();
  }
}

export async function saveParamHistory(
  toolId: string,
  values: Record<string, string>,
  projectId?: string,
): Promise<ParamHistory> {
  const localNext = recordParamHistoryInMemory(loadLocalHistory(), toolId, values, Date.now(), projectId);
  saveLocalHistory(localNext);
  if (!native) return localNext;
  try {
    return await api<ParamHistory>('POST', '/api/param-history', {
      toolId,
      values,
      ...(projectId ? { projectId } : {}),
    });
  } catch {
    return localNext;
  }
}

export async function fetchDynamicParamOptions(
  providerId: string,
  projectId?: string,
  providerParams?: string,
  force = false,
  projectRoot?: string,
): Promise<ParamOption[]> {
  const res = await api<{ options?: ParamOption[] }>('POST', '/api/param-options', {
    providerId,
    ...(projectId ? { projectId } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    ...(providerParams ? { providerParams } : {}),
    ...(force ? { force: true } : {}),
  });
  return Array.isArray(res?.options) ? res.options : [];
}
