import { invoke, isTauri } from '@tauri-apps/api/core';
import { getActiveNode, httpApi, isHttpNode } from './nodes';

/** 项目集声明式子仓库探针（通用多仓/混仓展示，零业务硬编码）。 */
export type SubRepoSpec = {label:string;path:string;vcs?:'auto'|'git'|'svn'|string};
/** 后端实时探测出的子仓库状态（挂载在 inspection.subRepos）。 */
export type SubRepoStatus = {label:string;path:string;vcs:'git'|'svn'|'plain'|string;branch?:string;commit?:string;url?:string;state:'ready'|'ok'|'missing'|'invalid'|string};
/** 工具按 key 写入卡片的结构化状态徽章（与用户备注 note 完全分离）。 */
export type MetaBadge = {label?:string;value:string;tone?:'info'|'ok'|'warn'|'error'|string;updatedAt?:number};
/** 通用席位占位描述（独立于永久备注 note、工具状态 meta 与短时 Agent TTL 锁）。 */
export type ProjectClaim = {summary:string;detail?:string;ref?:string;owner?:string;tone?:'warn'|'info'|'ok'|'error'|string;claimedAt?:number;updatedAt?:number};
/** state：ready 可用；unmounted 未挂槽；unchecked 待刷新。 */
export type Inspection = {state:string;reason?:string;path?:string;physicalPath?:string;held?:boolean;dirty?:boolean|null;branch?:string;revision?:number;vcs?:'svn'|'git'|'plain'|string;commit?:string;subRepos?:SubRepoStatus[];holds?:Record<string,{at?:string;path?:string;label?:string;pid?:number;expiresAt?:string;mode?:'exclusive'|'attach'|string}>;lease?:{until?:string;tag?:string}|null;
  slotId?:string;linkName?:string;expectedLinkName?:string;linkDrift?:boolean;svnUrl?:string;gitHost?:string;gitOwner?:string;gitRepo?:string;gitUrl?:string};
/** 占用跟踪：Launcher 对工程的占用；时间均为毫秒时间戳。没有 Launcher 会话或保护时为 null。 */
export type Occupancy = {state:'active'|'idle'|'releasing'|string;signals:string[];idleSince?:number|null;releaseAt?:number|null;sessions:number;adopted:boolean;message?:string|null;appIds?:string[]};
/** 「关联进程」面板的一行：pid 是强杀的唯一标识，source 区分声明式工具观测、句柄持锁、目录占锁与外部进程。 */
export type RelatedProcess = {pid:number;ppid?:number;rootPid?:number;name:string;exe?:string|null;cmd?:string|null;created:number;appId:string;appLabel?:string;reason:string;source?:'tracked'|'external'|'file-handle'|'directory';isChild?:boolean;childCount?:number;protected?:boolean};
/** 后端派生的活跃任务摘要（ProjectActivity.task）。 */
export type ProjectActivityTask = {id:string;action:string;toolId?:string|null;toolLabel?:string|null;runMode?:string|null;state:string;message:string;logId?:string|null;cancelable?:boolean};
/** 后端派生的工程运行时单一真相源：统一合并受管任务与长期占用会话。 */
export type ProjectActivity = {state:'working'|'occupied'|'idle'|string;busy:boolean;task?:ProjectActivityTask|null;runningToolIds:string[];trackedAppIds:string[];displayState:string;showOccupancyBadge:boolean};
/** 后端派生的工程卡片操作能力集。 */
export type ProjectCapabilities = {canPrepare:boolean;canUpdate:boolean;canRelease:boolean;canFinish:boolean;canBorrow:boolean;canRemove:boolean};
/** 统一卡片模型：每张卡拥有独立稳定 UUID，绑定模式只有二元——直连目录（origin=direct，兼容旧 local/git）或工程池（origin=pool，通过 copyId/pinnedSlot/linkName 支持同分支多开与固定独占）。 */
export type Project = {id:string;poolId?:string;poolRoot?:string;root?:string;branch:string;name:string;customName?:boolean;claimable?:boolean;claim?:ProjectClaim|null;note?:string;meta?:Record<string,MetaBadge>;tags:string[];buttons:string[];pinned:boolean;inspection:Inspection;origin?:'pool'|'direct'|'local'|'git'|'copy';copyId?:string;pinnedSlot?:boolean;linkName?:string;copyPending?:boolean;source?:'manual'|'api';createdAt?:number;issue?:string|null;occupancy?:Occupancy|null;activity?:ProjectActivity|null;capabilities?:ProjectCapabilities|null;setIds?:string[];effectiveButtons?:string[];poolTags?:string[];workcopyType?:'tiny'|'full'|''};
export const projectVcs=(p:Pick<Project,'origin'|'inspection'>):'svn'|'git'|'plain'=>{
  const v=(p.inspection?.vcs??'').toLowerCase();
  if(v==='svn'||v==='git'||v==='plain')return v;
  if(p.origin==='git'||p.inspection?.gitUrl||p.inspection?.gitRepo)return 'git';
  if(p.origin==='pool'||p.origin==='copy'||p.origin==='local'||p.inspection?.svnUrl)return 'svn';
  return 'plain';
};
export const isDirect=(p:Pick<Project,'origin'>)=>p.origin==='direct';
export const isSelfManaged=(p:Pick<Project,'origin'>)=>p.origin==='direct'||p.origin==='local'||p.origin==='git';
export const isPinnedSlot=(p:Pick<Project,'origin'|'pinnedSlot'>)=>p.pinnedSlot===true||p.origin==='copy';
export const isGit=(p:Pick<Project,'origin'|'inspection'>)=>p.origin==='git'||(p.origin==='direct'&&projectVcs(p)==='git');
export const isLocal=(p:Pick<Project,'origin'|'inspection'>)=>p.origin==='local'||(p.origin==='direct'&&!isGit(p));
/** 清洗工程池稳定入口目录名（与后端 branch_dir_name 保持一致）。 */
export const branchDirName=(name:string)=>name.trim().replace(/[\\/:*?"<>|\s]/g,'_');
export const LINK_NAME_RE=/^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const LINK_NAME_ERROR='入口目录名仅支持 ASCII 字母、数字、下划线(_)、连字符(-)和点(.)，且须以字母或数字开头、不能以点结尾';
export const validLinkName=(raw:string):boolean=>{
  const trimmed=raw.trim();
  return trimmed.length>=1&&trimmed.length<=120&&!trimmed.endsWith('.')&&LINK_NAME_RE.test(trimmed);
};
/** 工程池卡片的有效稳定入口名（映射至 <poolRoot>/work/<name>）：硬限制 ASCII。 */
export const effectiveLinkName=(p:Pick<Project,'branch'|'name'|'customName'|'linkName'|'copyId'|'pinnedSlot'|'origin'>)=>{
  const explicit=(p.linkName??'').trim();
  if(explicit&&validLinkName(explicit))return explicit;
  if(p.customName||p.copyId||isPinnedSlot(p)){
    const n=(p.name??'').trim();
    if(n&&validLinkName(n))return n;
  }
  return branchDirName(p.branch||'');
};
/** 卡片标题：显示名称，其次分支，本地工程最后用目录。 */
export const projectLabel=(p:Pick<Project,'name'|'branch'|'root'>)=>p.name||p.branch||p.root||'';
/** 工具链/步骤声明式异常处理策略（按标准 error.code 或 '*' 匹配）。 */
export type OnErrorRule = 'throw' | 'ignore' | 'retry' | { action: 'recover'; toolId: string; literal?: Record<string, string>; maxRetries?: number };
export type OnErrorMap = Record<string, OnErrorRule>;
/** 工具链步骤（兼容旧 ScheduleStep 别名）：工具/子链 ID 字符串，或带本次执行参数与逐变量绑定的对象。 */
export type ChainStep = string | {id:string;params?:string;use?:Record<string,string>;ignore?:string[];literal?:Record<string,string>;lockPolicy?:LockPolicy;onError?:OnErrorMap};
export type ScheduleStep = ChainStep;
export type MaintenanceStep = ChainStep;
export type Pool = {id:string;label:string;root:string;prepareTool?:string;postMountTools?:string[]};
/** 定时任务触发器：按时间触发单个原子工具或工具链（toolId + 可选固定 paramValues）。 */
export type Schedule = {id:string;label:string;enabled:boolean;time:string;setId?:string;toolId:string;paramValues?:Record<string,string>;steps?:ChainStep[]};
export type ScheduleStatus = {id:string;pending:boolean;nextAt:number|null;runningTaskId:string|null;
  runningCount?:number;workingCount?:number;queuedCount?:number;
  last:{scheduledFor?:number|null;finishedAt?:number|null;state?:string|null;summary?:string|null;taskId?:string|null;totalCount?:number;succeededCount?:number;failedCount?:number}|null};
export type SchedulesView = {schedules:ScheduleStatus[]};
export type ConcurrencyKeyView = {key:string;limit:number;configured:boolean;active:number;waiting:number;activeTasks:string[];waitingTasks:string[]};
export type ConcurrencyView = {limits:Record<string,number>;keys:ConcurrencyKeyView[];workingTotal:number;maxWorking:number;waitingTotal:number};
export const CONCURRENCY_LIMITS = { min: 1, max: 64, default: 1 } as const;
export function validConcurrencyKey(key:string):boolean {
  const s = key.trim();
  return s.length >= 1 && s.length <= 64 && /^[A-Za-z0-9._-]+$/.test(s);
}
export function concurrencyKeys(v?:string|string[]):string[] {
  const raw = Array.isArray(v) ? v : (v ? [v] : []);
  return [...new Set(raw.flatMap(k => String(k).split(/[\s,，]+/)).map(k => k.trim()).filter(Boolean))];
}
/** 项目集规则：按字段对工程做文本匹配，同集合内多条规则须全部命中。 */
export type SetRule = {field:'svnUrl'|'vcs'|'gitHost'|'gitOwner'|'gitRepo'|'gitUrl'|'branch'|'name'|'tags'|'path'|'root'|'poolRoot'|'origin'|string;op:'contains'|'equals'|'startsWith'|'endsWith'|'notContains'|string;value:string};
export type ProjectSet = {id:string;label:string;pools:string[];rules:SetRule[];buttons:string[];subRepos?:SubRepoSpec[]};
/** 工具参数的单个候选项（静态预设与动态获取统一使用同一数据结构）。 */
export type ParamOption = {value:string;label?:string;desc?:string};
/** 工具交互参数定义：用于卡片执行弹窗、快速启动二次确认以及定时任务步骤字面量下拉。 */
export type ParamDef = {
  name:string;
  label?:string;
  required?:boolean;
  default?:string;
  allowCustom?:boolean;
  options?:ParamOption[];
  provider?:string;
  providerParams?:string;
};
export type ParamHistoryItem = {value:string;usedAt:number};
export type ParamHistory = {
  values:Record<string,Record<string,ParamHistoryItem[]>>;
  lastRun:Record<string,Record<string,string>>;
  lastRunByProject?:Record<string,Record<string,Record<string,string>>>;
};
export type ToolKind = 'tool' | 'provider' | 'chain';
export function toolKind(p?: Pick<Profile, 'kind' | 'helper'> | null): ToolKind {
  if (!p) return 'tool';
  if (p.kind === 'provider' || p.kind === 'chain' || p.kind === 'tool') return p.kind;
  return p.helper ? 'provider' : 'tool';
}
export const isProvider = (p?: Pick<Profile, 'kind' | 'helper'> | null): boolean => toolKind(p) === 'provider';
export const isChain = (p?: Pick<Profile, 'kind' | 'helper'> | null): boolean => toolKind(p) === 'chain';
export const isInternal = (p?: Pick<Profile, 'internal'> | null): boolean => p?.internal === true;
export const toolKindLabel = (kind: ToolKind): string =>
  kind === 'chain' ? '工具链' : kind === 'provider' ? '参数提供器' : '原子工具';
export const chainStepId = (s: ChainStep): string => (typeof s === 'string' ? s : s.id);

export type ChainAggregateMeta = {
  atomicApps: Profile[];
  atomicSteps: Profile[];
  stepCount: number;
  cycleError: string | null;
  deps: string[];
  mutex: string[];
  concurrency: string[];
  conflictProcesses: string[];
  projectTarget: ProjectTarget;
};

/** 递归展开工具链（带环防卫），用于前端只读属性聚合、步骤预览与工程绑定推导。 */
export function expandChainAtomicSteps(targetId: string, allApps: readonly Profile[], stack: string[] = []): Profile[] {
  if (stack.includes(targetId) || stack.length >= 8) return [];
  const app = allApps.find(a => a.id === targetId);
  if (!app || isProvider(app)) return [];
  if (!isChain(app)) return [app];
  const nextStack = [...stack, targetId];
  const out: Profile[] = [];
  for (const raw of app.steps ?? []) {
    const sid = chainStepId(raw);
    if (!sid) continue;
    out.push(...expandChainAtomicSteps(sid, allApps, nextStack));
    if (out.length >= 64) break;
  }
  return out;
}

/** 检测指定工具链是否存在循环引用，若存在返回环路路径描述，否则返回 null。 */
export function detectChainCycle(targetId: string, allApps: readonly Profile[], stack: string[] = []): string | null {
  if (stack.includes(targetId)) {
    const start = stack.indexOf(targetId);
    return [...stack.slice(start), targetId].join(' -> ');
  }
  if (stack.length >= 8) return `嵌套深度超过 8 层（${[...stack, targetId].join(' -> ')}）`;
  const app = allApps.find(a => a.id === targetId);
  if (!app || !isChain(app)) return null;
  const nextStack = [...stack, targetId];
  for (const raw of app.steps ?? []) {
    const sid = chainStepId(raw);
    if (!sid) continue;
    const err = detectChainCycle(sid, allApps, nextStack);
    if (err) return err;
  }
  return null;
}

/** 检测若在 chainId 中引入 candidateId 是否会造成直接或间接循环引用。 */
export function wouldCreateChainCycle(chainId: string, candidateId: string, allApps: readonly Profile[]): boolean {
  if (chainId === candidateId) return true;
  const visited = new Set<string>();
  const dfs = (id: string): boolean => {
    if (id === chainId) return true;
    if (visited.has(id)) return false;
    visited.add(id);
    const app = allApps.find(a => a.id === id);
    if (!app || !isChain(app)) return false;
    return (app.steps ?? []).some(s => dfs(chainStepId(s)));
  };
  return dfs(candidateId);
}

/** 聚合一条工具链的宿主属性并集（与 Rust chains::aggregate_tool 口径一致）。 */
export function aggregateChainMeta(profile: Profile, allApps: readonly Profile[]): ChainAggregateMeta {
  const cycleError = isChain(profile) ? detectChainCycle(profile.id, allApps) : null;
  const atomic = expandChainAtomicSteps(profile.id, allApps);
  const deps: string[] = [];
  const mutex: string[] = [];
  const concurrency: string[] = [];
  const conflictProcesses: string[] = [];
  let hasRequired = false;
  let hasOptional = false;
  const seen = new Set<string>();
  for (const app of atomic) {
    if (seen.has(app.id)) continue;
    seen.add(app.id);
    for (const d of app.deps ?? []) { const norm = d.trim().toLowerCase(); if (norm && !deps.includes(norm)) deps.push(norm); }
    for (const m of mutexKeys(app.mutex)) { if (!mutex.includes(m)) mutex.push(m); }
    for (const c of concurrencyKeys(app.concurrency)) { if (!concurrency.includes(c)) concurrency.push(c); }
    for (const p of conflictProcessList(app.conflictProcesses)) {
      if (!conflictProcesses.some(x => x.toLowerCase() === p.toLowerCase())) conflictProcesses.push(p);
    }
    const mode = effectiveProjectTarget(app);
    if (mode === 'required') hasRequired = true;
    else if (mode === 'optional') hasOptional = true;
  }
  return {
    atomicApps: atomic,
    atomicSteps: atomic,
    stepCount: atomic.length,
    cycleError,
    deps,
    mutex,
    concurrency,
    conflictProcesses,
    projectTarget: hasRequired ? 'required' : hasOptional ? 'optional' : 'none',
  };
}

/** 供工具链流程树共用的最小工具描述接口（Profile 与 ScannedTool 均可直接兼容）。 */
export type ChainCatalogItem = Pick<
  Profile,
  'id' | 'label' | 'kind' | 'helper' | 'internal' | 'steps' | 'paramDefs' | 'onError' | 'description'
>;

export type ChainBindingKind = 'literal' | 'use' | 'override' | 'resolved';
export type ChainBindingSummary = {
  key: string;
  kind: ChainBindingKind;
  value: string;
  display: string;
};
export type ChainRecoverySummary = {
  code: string;
  action: string;
  toolId?: string;
  toolLabel?: string;
  display: string;
};
export type ChainFlowNode = {
  key: string;
  index: number;
  step: Exclude<ChainStep, string>;
  id: string;
  label: string;
  kind: 'tool' | 'chain' | 'missing' | 'cycle';
  internal?: boolean;
  description?: string;
  bindings: ChainBindingSummary[];
  recoveries: ChainRecoverySummary[];
  lockPolicy?: LockPolicy;
  rawParams?: string;
  atomicCount: number;
  children: ChainFlowNode[];
};

const normalizeChainStep = (step: ChainStep): Exclude<ChainStep, string> =>
  (typeof step === 'string' ? { id: step } : step);

function formatBindingValue(key: string, value: string): string {
  if (key === 'fresh' && value === 'true') return '--fresh';
  if (key === 'fresh' && value === 'false') return 'fresh: 智能';
  if (key === 'action') return `action: ${value}`;
  if (key === 'target') return value;
  return `${key}=${value}`;
}

/** 提取单个步骤的关键有效参数绑定摘要（屏蔽 ignore 中的噪声项，并识别外层覆写与运行时值）。 */
export function summarizeStepBindings(
  rawStep: ChainStep,
  targetApp?: ChainCatalogItem,
  env?: Record<string, string>,
  outerValues?: Record<string, string>,
): ChainBindingSummary[] {
  const step = normalizeChainStep(rawStep);
  const ignored = new Set(step.ignore ?? []);
  const out: ChainBindingSummary[] = [];
  const handled = new Set<string>();

  for (const [key, val] of Object.entries(step.literal ?? {})) {
    if (ignored.has(key) || !val) continue;
    handled.add(key);
    out.push({
      key,
      kind: 'literal',
      value: val,
      display: formatBindingValue(key, val),
    });
  }

  for (const [key, src] of Object.entries(step.use ?? {})) {
    if (ignored.has(key) || handled.has(key) || !src) continue;
    handled.add(key);
    const outerVal = outerValues?.[src]?.trim();
    if (outerVal) {
      out.push({
        key,
        kind: 'resolved',
        value: outerVal,
        display: key === 'fresh' && outerVal === 'true' ? '--fresh' : `${key}=${outerVal}`,
      });
      continue;
    }
    const overrideVal = env?.[src];
    if (overrideVal !== undefined && overrideVal !== '') {
      const base = formatBindingValue(key, overrideVal);
      out.push({
        key,
        kind: 'override',
        value: overrideVal,
        display: `${base}（外层覆写）`,
      });
      continue;
    }
    out.push({
      key,
      kind: 'use',
      value: src,
      display: `${key} ← {${src}}`,
    });
  }

  // 同名透传检查：若目标子链/工具声明了同名参数且未显式出现在 use/literal/ignore 中，仅提示外层覆写或运行时值。
  for (const def of targetApp?.paramDefs ?? []) {
    const key = def.name;
    if (!key || ignored.has(key) || handled.has(key)) continue;
    const outerVal = outerValues?.[key]?.trim();
    if (outerVal) {
      out.push({
        key,
        kind: 'resolved',
        value: outerVal,
        display: key === 'fresh' && outerVal === 'true' ? '--fresh' : `${key}=${outerVal}`,
      });
      continue;
    }
    const overrideVal = env?.[key];
    if (overrideVal !== undefined && overrideVal !== '') {
      const base = formatBindingValue(key, overrideVal);
      out.push({
        key,
        kind: 'override',
        value: overrideVal,
        display: `${base}（外层覆写）`,
      });
    }
  }

  return out;
}

/** 将步骤级 onError 策略格式化为人类可读的自愈标签列表。 */
export function summarizeStepRecoveries(
  onError: OnErrorMap | undefined,
  appById: ReadonlyMap<string, ChainCatalogItem>,
): ChainRecoverySummary[] {
  if (!onError) return [];
  const out: ChainRecoverySummary[] = [];
  for (const [code, rule] of Object.entries(onError)) {
    if (typeof rule === 'string') {
      if (rule === 'throw') continue;
      const actionLabel = rule === 'ignore' ? '忽略' : rule === 'retry' ? '重试' : rule;
      out.push({ code, action: rule, display: `${code}: ${actionLabel}` });
      continue;
    }
    if (!rule || typeof rule !== 'object') continue;
    const action = rule.action;
    if (action === 'recover') {
      const tid = rule.toolId;
      const tLabel = appById.get(tid)?.label ?? tid;
      const lit = rule.literal ?? {};
      let display = '';
      if (code === 'SVN_WC_LOCKED' && tid === 'svn-tool' && lit.action === 'unlock') {
        display = '遇锁自动解锁';
      } else if (code === 'SVN_WC_LOCKED' && tid === 'svn-tool' && lit.action === 'cleanup') {
        display = '遇锁自动清理';
      } else if (code === 'CMAKE_CACHE_STALE' && lit.fresh === 'true') {
        display = '缓存失效自动 --fresh';
      } else {
        const extra = lit.action ? `(${lit.action})` : lit.fresh === 'true' ? '(--fresh)' : '';
        display = `${code} → ${tLabel}${extra}`;
      }
      out.push({ code, action, toolId: tid, toolLabel: tLabel, display });
    }
  }
  return out;
}

/** 递归构建嵌套工具链流程树（镜像 Rust chains.rs 的参数覆写传播、防环保护与深度上限）。 */
export function buildChainTree(
  steps: readonly ChainStep[],
  allApps: readonly ChainCatalogItem[],
  options?: {
    chainId?: string;
    outerValues?: Record<string, string>;
    env?: Record<string, string>;
    stack?: string[];
  },
): ChainFlowNode[] {
  const appById = new Map(allApps.map(a => [a.id, a]));
  const baseStack = options?.stack ?? (options?.chainId ? [options.chainId] : []);
  const outerValues = options?.outerValues;
  const baseEnv = options?.env ?? {};

  const walk = (
    rawSteps: readonly ChainStep[],
    env: Record<string, string>,
    currentOuter: Record<string, string> | undefined,
    stack: string[],
    pathPrefix: string,
  ): ChainFlowNode[] => {
    const result: ChainFlowNode[] = [];
    rawSteps.forEach((raw, idx) => {
      const step = normalizeChainStep(raw);
      const id = step.id;
      const app = appById.get(id);
      const key = `${pathPrefix}${idx}:${id}`;
      const recoveries = summarizeStepRecoveries(step.onError, appById);
      const rawParams = step.params?.trim() || undefined;

      if (!app) {
        result.push({
          key,
          index: idx + 1,
          step,
          id,
          label: id,
          kind: 'missing',
          bindings: summarizeStepBindings(step, undefined, env, currentOuter),
          recoveries,
          lockPolicy: step.lockPolicy,
          rawParams,
          atomicCount: 1,
          children: [],
        });
        return;
      }

      const bindings = summarizeStepBindings(step, app, env, currentOuter);

      if (isChain(app)) {
        if (stack.includes(id) || stack.length >= 8) {
          result.push({
            key,
            index: idx + 1,
            step,
            id,
            label: app.label || id,
            kind: 'cycle',
            internal: app.internal,
            description: app.description,
            bindings,
            recoveries,
            lockPolicy: step.lockPolicy,
            rawParams,
            atomicCount: 0,
            children: [],
          });
          return;
        }

        // 仅把显式来自外层覆写或本层 literal 的参数作为 override 环境传进子链，同时解析 outerValues。
        const ignored = new Set(step.ignore ?? []);
        const childEnv: Record<string, string> = {};
        const childOuter: Record<string, string> = {};

        for (const [k, v] of Object.entries(env)) {
          if (!ignored.has(k) && v !== undefined && v !== '') childEnv[k] = v;
        }
        if (currentOuter) {
          for (const [k, v] of Object.entries(currentOuter)) {
            if (!ignored.has(k) && v !== undefined && v !== '') childOuter[k] = v;
          }
        }
        for (const [k, src] of Object.entries(step.use ?? {})) {
          if (ignored.has(k)) continue;
          const ov = currentOuter?.[src];
          if (ov !== undefined && ov !== '') {
            childOuter[k] = ov;
            delete childEnv[k];
          } else if (env[src] !== undefined && env[src] !== '') {
            childEnv[k] = env[src];
          }
        }
        for (const [k, v] of Object.entries(step.literal ?? {})) {
          if (ignored.has(k)) continue;
          childEnv[k] = v;
          delete childOuter[k];
        }

        const children = walk(
          app.steps ?? [],
          childEnv,
          Object.keys(childOuter).length ? childOuter : undefined,
          [...stack, id],
          `${key}/`,
        );
        const atomicCount = children.reduce((sum, child) => sum + child.atomicCount, 0);
        result.push({
          key,
          index: idx + 1,
          step,
          id,
          label: app.label || id,
          kind: 'chain',
          internal: app.internal,
          description: app.description,
          bindings,
          recoveries,
          lockPolicy: step.lockPolicy,
          rawParams,
          atomicCount,
          children,
        });
        return;
      }

      result.push({
        key,
        index: idx + 1,
        step,
        id,
        label: app.label || id,
        kind: 'tool',
        internal: app.internal,
        description: app.description,
        bindings,
        recoveries,
        lockPolicy: step.lockPolicy,
        rawParams,
        atomicCount: 1,
        children: [],
      });
    });
    return result;
  };

  return walk(steps, baseEnv, outerValues, baseStack, '');
}

export type ProjectTarget = 'none' | 'optional' | 'required';
export const TOOL_CATEGORIES = [
  { id: 'general', label: '通用工具' },
] as const;
export const TOOL_DEP_OPTIONS = [
  { id: 'python', label: 'Python' },
  { id: 'node', label: 'Node' },
  { id: 'svn', label: 'SVN' },
  { id: 'git', label: 'Git' },
  { id: 'cmake', label: 'CMake' },
  { id: 'pool', label: '工作副本池入口' },
] as const;
export const toolCategory = (p?: Pick<Profile, 'category'> | null): string => (p?.category ?? '').trim() || 'general';
export const toolCategoryLabel = (cat?: string): string => {
  const key = (cat ?? '').trim() || 'general';
  return TOOL_CATEGORIES.find(c => c.id === key)?.label ?? key;
};
const PROJECT_VAR_RE = /\{(?:projectRoot|physicalPath|branch|pool\.|slot\.)/;
/** 推断工具或工具链的工程绑定模式：显式配置优先，工具链未配置时按展平子步骤聚合推导，原子工具按命令/参数/工作目录自动识别。 */
export function effectiveProjectTarget(
  p?: Pick<Profile, 'id' | 'kind' | 'helper' | 'steps' | 'projectTarget' | 'command' | 'params' | 'cwd'> | null,
  allApps?: readonly Profile[],
): ProjectTarget {
  if (!p) return 'none';
  if (p.projectTarget === 'none' || p.projectTarget === 'optional' || p.projectTarget === 'required') return p.projectTarget;
  if (isChain(p) && allApps && p.id) {
    return aggregateChainMeta(p as Profile, allApps).projectTarget;
  }
  const usesProject = [p.command, p.params, p.cwd].some(text => PROJECT_VAR_RE.test(text ?? ''));
  return usesProject ? 'required' : 'none';
}
export const projectTargetLabel = (mode: ProjectTarget): string =>
  mode === 'none' ? '无需工程' : mode === 'optional' ? '可选工程' : '需要工程';
/** 将工具列表按「通用工具 → 自定义分类 → 参数提供器」分组，组内保持原序。 */
export function groupAppsByCategory<T extends Pick<Profile, 'category' | 'helper' | 'kind'>>(apps: T[]): { key: string; label: string; items: T[] }[] {
  const order = ['general'];
  const buckets = new Map<string, T[]>();
  const providers: T[] = [];
  for (const app of apps) {
    if (isProvider(app)) { providers.push(app); continue; }
    const cat = toolCategory(app);
    if (!buckets.has(cat)) buckets.set(cat, []);
    buckets.get(cat)!.push(app);
  }
  const keys = [...order.filter(k => buckets.has(k)), ...[...buckets.keys()].filter(k => !order.includes(k)).sort()];
  const groups = keys.map(key => ({ key, label: toolCategoryLabel(key), items: buckets.get(key)! }));
  if (providers.length) groups.push({ key: '__helper__', label: '参数提供器', items: providers });
  return groups;
}
export type RunMode = 'detach' | 'captured' | 'terminal';
export function effectiveRunMode(p?: Pick<Profile, 'kind' | 'helper' | 'runMode' | 'console'> | null): RunMode {
  if (!p) return 'detach';
  if (isChain(p)) return 'captured';
  if (p.runMode === 'detach' || p.runMode === 'captured' || p.runMode === 'terminal') return p.runMode;
  return p.console ? 'captured' : 'detach';
}
export const runModeLabel = (mode: RunMode): string =>
  mode === 'captured' ? '受管日志流' : mode === 'terminal' ? '独立终端' : '界面程序';
export type LockPolicy = 'stop' | 'cleanup-and-stop' | 'kill-and-retry';
export const LOCK_POLICY_OPTIONS: {value:LockPolicy;label:string;desc:string}[] = [
  {value:'stop', label:'停止并上报（默认）', desc:'遇文件锁立即停下，精确反查占锁进程供手工处理'},
  {value:'cleanup-and-stop', label:'无占锁时清理并停止', desc:'仅确认已无活跃占锁进程时执行解锁清理，有占用则跳过清理避免二次失败'},
  {value:'kill-and-retry', label:'安全结束并解锁续传', desc:'仅自动结束通过工程归属安全闸门的占锁进程，再自动解锁续传（最多 1 轮）'},
];
export const lockPolicyLabel = (p?: string): string =>
  LOCK_POLICY_OPTIONS.find(o => o.value === p)?.label ?? '停止并上报（默认）';
/** 占用识别模式：auto 按命令与配置自动推导；none 不跟踪；process-path 按可执行文件路径；jetbrains-ide 按主窗口标题与最近打开工程；window 按进程存活与窗口标题模板。 */
export type TrackMode = 'auto' | 'none' | 'process-path' | 'jetbrains-ide' | 'window';
/** 将逗号、分号或换行分隔的排除参数解析为去重后的非空列表。 */
export function trackExcludeArgList(v?:string|string[]):string[] {
  const raw = Array.isArray(v) ? v : (v ? [v] : []);
  return [...new Set(raw.flatMap(k => String(k).split(/[,，;\r\n]+/)).map(k => k.trim()).filter(Boolean))];
}
export const TRACK_MODE_OPTIONS: {value:TrackMode; label:string; desc:string}[] = [
  {value:'auto', label:'自动识别', desc:'按启动命令与配置自动推导识别方式'},
  {value:'none', label:'不跟踪', desc:'该工具不参与占用识别（受管 CLI、辅助工具用）'},
  {value:'process-path', label:'进程路径', desc:'按可执行文件名与工程路径边界匹配，可排除命令行参数（如 -batchmode）'},
  {value:'jetbrains-ide', label:'JetBrains IDE', desc:'主窗口标题含工程路径优先，最近打开工程列表兜底（Rider 等）'},
  {value:'window', label:'窗口标题模板', desc:'进程存活 + 可见主窗口标题匹配 {path}/{dirName}/{projectName}/{branch} 模板'},
];
/** kind 区分原子工具(tool)/参数提供器(provider)/声明式工具链(chain)；command 是整行启动命令；steps 为工具链步骤序列；helper 仅作旧字段兼容。 */
export type Profile = {id:string;label:string;description?:string;kind?:ToolKind;internal?:boolean;readonly?:boolean;exposeToAgent?:boolean;agentDesc?:string;steps?:ChainStep[];onError?:OnErrorMap;category?:string;projectTarget?:ProjectTarget;deps?:string[];command:string;params?:string;vars?:string[];paramDefs?:ParamDef[];helper?:boolean;track:string;trackWindow?:string;trackMode?:TrackMode;trackExcludeArgs?:string[];console:boolean;runMode?:RunMode;cwd:string;once?:boolean;mutex?:string|string[];concurrency?:string|string[];conflictProcesses?:string[];lockPolicy?:LockPolicy;timeoutSec?:number;sourceDigest?:string};
export function conflictProcessList(v?:string|string[]):string[] {
  const raw = Array.isArray(v) ? v : (v ? [v] : []);
  return [...new Set(raw.flatMap(k => String(k).split(/[,，\r\n]+/)).map(k => k.trim()).filter(Boolean))];
}
export type LockedProcessInfo = {pid:number;ppid?:number;rootPid?:number;name:string;cmd?:string|null;exe?:string|null;created?:number;appId?:string;appLabel?:string;reason?:string;source?:'file-handle'|'directory'|'external'|'tracked';isChild?:boolean;childCount?:number;protected?:boolean};
export type LockConflict = {
  phase:'preflight'|'runtime';
  policy:LockPolicy;
  toolId:string;
  toolLabel:string;
  lockedFiles:string[];
  lockedProcesses:LockedProcessInfo[];
  needsRecovery:boolean;
  recoveryAttempted:number;
  summary:string;
};
/** 从任务结果中提取统一锁冲突视图（同时覆盖事前 Preflight 与事中 Reactive 句柄反查）。 */
export function taskLockConflict(task?:Pick<Task,'result'>|null):LockConflict|null {
  const outer = task?.result as {result?:{lockConflict?:LockConflict};lockConflict?:LockConflict} | undefined;
  const inner = outer?.result ?? outer;
  const lc = inner?.lockConflict;
  if (!lc || typeof lc !== 'object') return null;
  return {
    phase: lc.phase === 'preflight' ? 'preflight' : 'runtime',
    policy: lc.policy ?? 'stop',
    toolId: lc.toolId ?? '',
    toolLabel: lc.toolLabel ?? '',
    lockedFiles: Array.isArray(lc.lockedFiles) ? lc.lockedFiles : [],
    lockedProcesses: Array.isArray(lc.lockedProcesses) ? lc.lockedProcesses : [],
    needsRecovery: Boolean(lc.needsRecovery),
    recoveryAttempted: Number(lc.recoveryAttempted ?? 0),
    summary: lc.summary ?? '',
  };
}
/** 从失败的流水线任务结果中提取可断点续跑的失败步骤下标（0-based），非流水线或无记录返回 null。 */
export function taskFailedStepIndex(task?:Pick<Task,'result'>|null):number|null {
  const outer = task?.result as {result?:{failedStepIndex?:unknown};failedStepIndex?:unknown} | undefined;
  const raw = outer?.result?.failedStepIndex ?? outer?.failedStepIndex;
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;
}
const INTERPRETERS=new Set(['cmd.exe','powershell.exe','pwsh.exe','python.exe','pythonw.exe','py.exe','pyw.exe','node.exe','wscript.exe','cscript.exe','conhost.exe','wt.exe','bash.exe','sh.exe','wsl.exe']);
/** 占用识别进程留空时的自动取值说明，规则与 fitoolset.launcher.track_for 一致；PATH 解析只能在启动时确定。 */
export function autoTrack(command:string):string {
  const text=command.trim();
  const entry=(text.startsWith('"')?text.slice(1).split('"')[0]:text.split(/[ \t]/)[0])??'';
  if(!entry)return '未填写启动命令';
  const name=entry.replace(/\\/g,'/').split('/').pop()!.toLowerCase();
  const ext=name.includes('.')?name.slice(name.lastIndexOf('.')):'';
  if(['.bat','.cmd','.ps1','.py','.pyw'].includes(ext))return '不识别（脚本入口）';
  if(INTERPRETERS.has(name)||INTERPRETERS.has(`${name}.exe`))return '不识别（解释器入口）';
  if(ext==='.exe'||ext==='.com')return entry;
  if(!ext)return `${entry} 解析为 EXE 时用它本身，脚本则不识别`;
  return '不识别';
}
export type ToolSource = {url:string;keyPath:string;username:string;passwordEnc?:string;password?:string};
export type ScannedTool = {id:string;label:string;description:string;kind?:ToolKind;internal?:boolean;readonly?:boolean;builtin?:boolean;exposeToAgent?:boolean;agentDesc?:string;steps?:ChainStep[];onError?:OnErrorMap;category?:string;projectTarget?:ProjectTarget;deps?:string[];command:string;params?:string;vars?:string[];paramDefs?:ParamDef[];helper?:boolean;path:string;once?:boolean;mutex?:string|string[];concurrency?:string|string[];conflictProcesses?:string[];lockPolicy?:LockPolicy;timeoutSec?:number;console?:boolean;runMode?:RunMode;track?:string;trackWindow?:string;trackMode?:TrackMode;trackExcludeArgs?:string[];cwd?:string;sourceDigest?:string;syncStatus?:'new'|'synced'|'changed'|'customized';upstreamChanged?:boolean};
export type LogsConfig = {dir:string;retentionDays:number;maxTotalMb:number;maxFileMb:number};
export const LOGS_DEFAULTS:LogsConfig={dir:'',retentionDays:14,maxTotalMb:500,maxFileMb:50};
export type LogArtifact = {label:string;path:string};
export type LogRunMeta = {
  id:string;taskId:string;toolId:string;toolLabel:string;action:string;
  projectId:string;target:string;targetPath:string;command:string;cwd:string;
  state:string;exitCode?:number|null;message:string;startedAt:number;finishedAt?:number|null;
  durationMs?:number|null;relPath:string;bytes:number;lines:number;truncated:boolean;
  droppedDiskLines:number;pinned:boolean;artifacts?:LogArtifact[];
  rerun?:{route:string;body:Record<string,unknown>}|null;
};
export type LogsStats = {dir:string;totalBytes:number;totalCount:number;pinnedCount:number;retentionDays:number;maxTotalMb:number;maxFileMb:number};
export type LogListResponse = {items:LogRunMeta[];stats:LogsStats};
export type LogContentResponse = {text:string;offset:number;nextOffset:number;totalBytes:number;hasMoreBefore:boolean;hasMoreAfter:boolean};
export type LogChunkLine = {s:'OUT'|'ERR'|string;t:string;m:string};
export type LogChunkEvent = {runId:string;lines:LogChunkLine[];dropped:number;totalLines:number;bytes:number;truncated:boolean};
export type LogsCleanupStats = {removedCount:number;freedBytes:number;totalCount:number;totalBytes:number;pinnedCount:number};
export function formatDuration(ms?:number|null):string {
  if(ms==null||ms<0)return '-';
  if(ms<1000)return `${ms}ms`;
  const s=ms/1000;
  if(s<60)return `${s.toFixed(1)}s`;
  const m=Math.floor(s/60),rem=Math.round(s%60);
  return `${m}m ${rem}s`;
}
/** 互斥 key 归一化为去空去重的数组；单个字符串与数组（旧配置 / 工具源）都兼容，也支持逗号、空格分隔。 */
export function mutexKeys(v?:string|string[]):string[] {
  const raw=Array.isArray(v)?v:(v?[v]:[]);
  return [...new Set(raw.flatMap(k=>String(k).split(/[\s,，]+/)).map(k=>k.trim()).filter(Boolean))];
}
/** 两个工具的互斥 key 是否有交集（同组即互斥）；空组不互斥。 */
export function mutexOverlaps(a?:string|string[],b?:string|string[]):boolean {
  const keys=mutexKeys(b);
  return mutexKeys(a).some(k=>keys.includes(k));
}
export type ToolSourceSyncSkipped = {id:string;label:string;reason:'customized'|'untracked'|string};
export type ToolSourceSyncSummary = {updated:string[];added:string[];adopted:string[];skipped:ToolSourceSyncSkipped[]};
export type ToolSourceSyncResult = {ok:boolean;status:string;builtinTools?:ScannedTool[];tools:ScannedTool[];sync?:ToolSourceSyncSummary;settingsChanged?:boolean};
export type ToolSourceView = {source:{url:string;keyPath:string;username:string;hasPassword:boolean};root:string;synced:boolean;builtinTools?:ScannedTool[];tools:ScannedTool[]};
export type SkillsConfig = {autoUpdate:boolean;targets:string[]};
export type BundledSkillInfo = {name:string;description?:string;fileCount:number;sourceDigest:string};
export type SkillIdeStatusKind = 'up-to-date'|'outdated'|'changed'|'legacy'|'missing'|'newer'|'disabled';
export type SkillIdeStatus = {
  id:string;label:string;skillsRoot:string;targetDir:string;
  detected:boolean;enabled:boolean;installed:boolean;status:SkillIdeStatusKind;
  installedVersion?:string|null;installedReleaseCode?:number|null;
  managedBy?:string|null;updatedAt?:number|null;error?:string|null;
};
export type SkillsView = {
  appVersion:string;releaseCode:number;flavor:string;autoUpdate:boolean;targets:string[];
  sourceDir:string;sourceAvailable:boolean;skills:BundledSkillInfo[];
  needsUpdate:boolean;outdatedCount:number;ides:SkillIdeStatus[];
};
export type SkillsSyncResult = {
  ok:boolean;mode?:string;updated:string[];skipped?:string[];removed:string[];
  errors:{ideId:string;message:string}[];view:SkillsView;
};
export type Settings = {runtime:{python:string;node:string;toolsetRoot:string;poolEntry:string};pools:Pool[];sets:ProjectSet[];apps:Profile[];schedules?:Schedule[];concurrency?:Record<string,number>;appearance:{theme:string;closeToTray:boolean;notifications:boolean};occupancy:{graceMinutes:number};launch?:{allowLinks:boolean};logs?:LogsConfig;palette:{enabled:boolean;hotkey:string};skills?:SkillsConfig;toolSource?:ToolSource;update?:{channel:string}};
export const GRACE_LIMITS={min:1,max:1440,default:30} as const;
/** 与原生侧 palette::DEFAULT_HOTKEY 一致。 */
export const DEFAULT_HOTKEY='Alt+Shift+Space';
/** GET /api/palette：设置里的开关与快捷键，active 是实际注册成功的快捷键，error 是最近一次注册失败的原因。 */
export type PaletteStatus={enabled:boolean;hotkey:string;active:string|null;error:string|null;defaultHotkey:string};
export type PlacementOption = {mode:'hit'|'switch'|'create';slot:string;path:string;fromBranch?:string;fromCopy?:string;reason?:string};
export type Placement = {branch:string;revision?:number;selected:PlacementOption|null;candidates:PlacementOption[];reason?:string};
export type CopyReceipt = {projectId:string;taskId:string|null;state:string;reused?:boolean};
export type PlacementResult = {placement?:Placement;choices?:{value:string;hint?:string}[]};
/** 单个候选槽位的可读描述（含池引擎给出的推荐理由）。 */
export function placementOptionText(option:PlacementOption,branch:string,revision?:number):string {
  const target=revision===undefined?branch:`${branch}@${revision}`;
  const base=option.mode==='create'
    ? `新建 ${option.slot}：${option.path}`
    : option.mode==='hit'
      ? `继续使用 ${option.slot}：${option.path}`
      : `${option.slot}：${option.fromBranch||'未知分支'} → ${target}`;
  return option.reason?`${base}（${option.reason}）`:base;
}
/** 放置计划摘要；chosen 可指定用户改选的候选槽位。 */
export function placementText(plan:Placement,chosen?:PlacementOption|null):string {
  const option=chosen??plan.selected;
  if(!option)return plan.reason||'槽位不够，没有可用槽位';
  return placementOptionText(option,plan.branch,plan.revision);
}
export async function finishTask(taskId:string):Promise<PlacementResult> {
  for(let i=0;i<600;i++){
    const task=await api<Task>('GET',`/api/tasks/${taskId}`);
    if(!active(task)){
      if(task.state!=='succeeded')throw new Error(task.message);
      return (task.result as {result?:PlacementResult}|undefined)?.result??{};
    }
    await new Promise(resolve=>setTimeout(resolve,350));
  }
  throw new Error('仍在查询，可在任务记录查看结果。');
}
export type Task = {id:string;projectId:string;branch:string;action:string;state:string;message:string;startedAt:number;finishedAt?:number;lines:string[];result?:unknown;retry?:{route:string;body:Record<string,unknown>};rerun?:{route:string;body:Record<string,unknown>}|null;toolId?:string;toolLabel?:string;runMode?:string;logId?:string|null;logPath?:string;cancelable?:boolean;concurrency?:string[];scheduleId?:string;scheduleBatchId?:string};
export const native = isTauri();
const samples:Project[] = [
  ['main','pool-a','ready'],['release-2.0','pool-a','ready'],['trunk','pool-b','ready'],
  ['feat-alpha','pool-a','blocked'],['hotfix-1','pool-b','unmounted'],
].map(([branch,poolId,state],i):Project=>{const root=poolId==='pool-a'?'D:/workspace/Pool-Lite':'E:/Pool-Full';return {id:`sample-${i}`,poolId,poolRoot:root,origin:'pool',issue:null,
  branch,name:branch,tags:i===0?['常用','Review']:[],buttons:['rider','cursor'],pinned:i===0,
  occupancy:i===0?{state:'active',signals:['rider64.exe #23816'],sessions:1,adopted:false}:i===1?{state:'idle',signals:[],idleSince:Date.now()-12*60_000,releaseAt:Date.now()+18*60_000,sessions:0,adopted:false}:null,
  inspection:{state,path:`${root}/work/${branch}`,physicalPath:state==='ready'?`${root}/slots/s0${i+1}`:undefined,held:i<3,lease:i===2?{until:'forever',tag:'review'}:null,
    reason:state==='blocked'?'工作副本存在冲突，保留现场':state==='unmounted'?'分支未挂槽，打开或执行工具时自动分配':undefined}};}).concat([{
  id:'sample-local',origin:'local',root:'D:/workspace/MyProject',branch:'trunk',name:'MyProject',tags:[],issue:null,occupancy:null,
  buttons:['rider','cursor'],pinned:false,
  inspection:{state:'ready',path:'D:/workspace/MyProject',physicalPath:'D:/workspace/MyProject',held:false,branch:'trunk',revision:183420}}]);
export const previewSettings:Settings={runtime:{python:'C:/Python313/python.exe',node:'C:/Program Files/nodejs/node.exe',toolsetRoot:'D:/workspace/FiLauncher',poolEntry:''},
  pools:[{id:'pool-a',label:'示例工程池 A',root:'D:/workspace/Pool-Lite'},{id:'pool-b',label:'示例工程池 B',root:'E:/Pool-Full'}],
  apps:['rider','cursor'].map(id=>({id,label:id==='rider'?'Rider':'Cursor',category:'general',command:`"C:/Apps/${id}/${id}.exe" {projectRoot}`,track:'',console:false,runMode:'detach',cwd:'{projectRoot}'})),
  sets:[{id:'set-a',label:'示例项目集 A',pools:['pool-a'],rules:[],buttons:['rider','cursor']},{id:'set-b',label:'示例项目集 B',pools:['pool-b'],rules:[{field:'name',op:'equals',value:'MyProject'}],buttons:['rider','cursor']}],
  schedules:[],concurrency:{'svn-io':3,build:1},
  appearance:{theme:'system',closeToTray:true,notifications:true},occupancy:{graceMinutes:GRACE_LIMITS.default},launch:{allowLinks:false},logs:{...LOGS_DEFAULTS},palette:{enabled:true,hotkey:DEFAULT_HOTKEY},skills:{autoUpdate:true,targets:['with','antigravity','codebuddy','cursor','codex']}};
export const previewSkills:SkillsView={
  appVersion:'0.3.0',
  releaseCode:0,
  flavor:'stable',
  autoUpdate:true,
  targets:['with','antigravity','codebuddy','cursor','codex'],
  sourceDir:'D:/workspace/FiLauncher/skills',
  sourceAvailable:true,
  skills:[{name:'filauncher',description:'通过 FiLauncher HTTP API 管理通用席位、工具调用与槽位租约',fileCount:2,sourceDigest:'sha256:preview'}],
  needsUpdate:false,
  outdatedCount:0,
  ides:[
    {id:'with',label:'With',skillsRoot:'C:\\Users\\demo\\.bg-agent\\config-with-app\\skills',targetDir:'C:\\Users\\demo\\.bg-agent\\config-with-app\\skills\\filauncher',detected:true,enabled:true,installed:true,status:'up-to-date',installedVersion:'0.3.0',installedReleaseCode:0,managedBy:'filauncher',updatedAt:1798539000},
    {id:'antigravity',label:'Antigravity',skillsRoot:'C:\\Users\\demo\\.gemini\\config\\skills',targetDir:'C:\\Users\\demo\\.gemini\\config\\skills\\filauncher',detected:true,enabled:true,installed:true,status:'up-to-date',installedVersion:'0.3.0',installedReleaseCode:0,managedBy:'filauncher',updatedAt:1798539000},
    {id:'codebuddy',label:'CodeBuddy',skillsRoot:'C:\\Users\\demo\\.codebuddy\\skills',targetDir:'C:\\Users\\demo\\.codebuddy\\skills\\filauncher',detected:true,enabled:true,installed:true,status:'up-to-date',installedVersion:'0.3.0',installedReleaseCode:0,managedBy:'filauncher',updatedAt:1798539000},
    {id:'cursor',label:'Cursor',skillsRoot:'C:\\Users\\demo\\.cursor\\skills',targetDir:'C:\\Users\\demo\\.cursor\\skills\\filauncher',detected:true,enabled:true,installed:true,status:'up-to-date',installedVersion:'0.3.0',installedReleaseCode:0,managedBy:'filauncher',updatedAt:1798539000},
    {id:'codex',label:'Codex',skillsRoot:'C:\\Users\\demo\\.codex\\skills',targetDir:'C:\\Users\\demo\\.codex\\skills\\filauncher',detected:true,enabled:true,installed:true,status:'up-to-date',installedVersion:'0.3.0',installedReleaseCode:0,managedBy:'filauncher',updatedAt:1798539000},
  ],
};
export const previewToolSource:ToolSourceView={
  source:{url:'git@example.com:team/sample-tools.git',keyPath:'',username:'',hasPassword:false},
  root:'D:/workspace/FiLauncher/.cache/tool-source',
  synced:true,
  builtinTools:[
    {
      id:'rider',
      label:'Rider',
      description:'用 JetBrains Rider 打开工程解决方案',
      kind:'tool',
      category:'general',
      builtin:true,
      command:'"C:/Apps/rider/rider.exe" {projectRoot}',
      params:'',
      track:'',
      console:false,
      runMode:'detach',
      cwd:'{projectRoot}',
      path:'builtin-tools/rider/tool.json',
    },
    {
      id:'svn-tool',
      label:'SVN 工具',
      description:'通用 SVN 状态查询、清理、更新与解锁工具',
      kind:'tool',
      category:'general',
      builtin:true,
      command:'python "{toolsetRoot}/toolset.py" svn-tool',
      params:'--root {projectRoot}',
      track:'',
      console:false,
      runMode:'captured',
      cwd:'{projectRoot}',
      deps:['python','svn'],
      path:'builtin-tools/svn-tool/tool.json',
    },
  ],
  tools:[
    {
      id:'sample-sync',
      label:'示例增量同步',
      description:'拉取远端更新并校验生成物',
      kind:'tool',
      category:'demo',
      command:'python "{toolDir}/run.py"',
      params:'--root {projectRoot}',
      track:'',
      console:false,
      runMode:'captured',
      cwd:'{projectRoot}',
      deps:['python'],
      path:'.cache/tool-source/sample-sync/tool.json',
    },
    {
      id:'sample-daily',
      label:'示例日常流水线',
      description:'先执行 SVN 同步，再执行增量同步校验',
      kind:'chain',
      category:'demo',
      command:'',
      params:'',
      track:'',
      console:false,
      runMode:'captured',
      cwd:'{projectRoot}',
      steps:[{id:'svn-tool'},{id:'sample-sync'}],
      path:'.cache/tool-source/sample-daily/tool.json',
    },
  ],
};
/** 启动竞态兜底：窗口可能先于 setup 里 app.manage(...) 完成就发起 invoke。
 * 仅对 "state not managed ... You must call .manage()" 这类错误短暂重试，其它错误照常抛出。 */
async function invokeManaged<T>(command:string,args?:Record<string,unknown>):Promise<T> {
  for(let attempt=0;;attempt++) {
    try { return await invoke<T>(command,args); }
    catch(error) {
      const text=String(error);
      const race=text.includes('state not managed')||text.includes('You must call `.manage()`');
      if(!race||attempt>=4) throw error;
      await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));
    }
  }
}
export async function api<T>(method:string,route:string,body?:unknown):Promise<T> {
  const activeNode=getActiveNode();
  if(isHttpNode(activeNode)) return httpApi<T>(activeNode,method,route,body);
  if(native) return invokeManaged<T>('api',{method,route,body:body??null});
  if(method==='GET'&&route==='/api/projects') return structuredClone(samples) as T;
  if(method==='GET'&&route==='/api/settings') return structuredClone(previewSettings) as T;
  if(method==='GET'&&route==='/api/tasks') return [] as T;
  if(method==='GET'&&route.startsWith('/api/logs')) return {items:[],stats:{...LOGS_DEFAULTS,dir:'%LOCALAPPDATA%/FiLauncher/logs',totalBytes:0,totalCount:0,pinnedCount:0}} as T;
  if(method==='GET'&&route==='/api/schedules') return {schedules:[]} as T;
  if(method==='GET'&&route==='/api/concurrency') return {limits:previewSettings.concurrency??{},keys:[],workingTotal:0,maxWorking:16,waitingTotal:0} as T;
  if(method==='GET'&&route==='/api/param-history') return {values:{},lastRun:{},lastRunByProject:{}} as T;
  if(method==='POST'&&route==='/api/param-history') return {values:{},lastRun:{},lastRunByProject:{}} as T;
  if(method==='POST'&&route==='/api/param-options') return {options:[]} as T;
  if(method==='GET'&&route==='/api/deps') return structuredClone(previewDeps) as T;
  if(method==='GET'&&route==='/api/skills') return structuredClone(previewSkills) as T;
  if(method==='GET'&&route==='/api/tool-source') return structuredClone(previewToolSource) as T;
if(method==='GET'&&route==='/api/palette') return {...previewSettings.palette,active:null,error:'界面预览不注册全局快捷键',defaultHotkey:DEFAULT_HOTKEY} as T;
  throw new Error('这是界面预览，不会启动应用或修改真实工程；请在桌面版操作。');
}
export type DepState='ok'|'missing'|'outdated'|'unchecked'|'installing'|'queued';
/** 变量作用域层级：L0 全局运行时 → L1 工程卡 → L2 池层 → L3 槽层；内层可见外层全部变量。 */
export type VarLayer=0|1|2|3;
/** 速查页用的变量条目：name 不含花括号，layer 决定取值在哪条链路上可见。 */
export type LaunchVar={name:string;scope:'per-project'|'runtime';layer:VarLayer;desc:string};
export const VAR_LAYERS:readonly {layer:VarLayer;title:string;reach:string}[]=[
  {layer:0,title:'L0 全局运行时',reach:'所有场景共享；来自工具运行时设置与依赖视图'},
  {layer:1,title:'L1 工程层',reach:'普通启动、定时任务；来自工程卡与状态刷新'},
  {layer:2,title:'L2 池层',reach:'上下文里拿到池实例时叠加；来自池配置与 pool.toml'},
  {layer:3,title:'L3 槽层',reach:'上下文里拿到槽实例时叠加；来自池引擎槽实况'},
];
/** Launcher 启动命令支持的占位符，按 L0-L3 分层排列，顺序即速查页展示顺序。 */
export const LAUNCH_VARS:readonly LaunchVar[]=[
  {name:'python',scope:'runtime',layer:0,desc:'工具运行时实际使用的 Python 可执行文件，设置留空时取自动检测或内置安装的版本'},
  {name:'node',scope:'runtime',layer:0,desc:'工具运行时实际使用的 Node 可执行文件，设置留空时取自动检测或内置安装的版本；未配置到可用值时该变量报错'},
  {name:'toolsetRoot',scope:'runtime',layer:0,desc:'FiLauncher 工具目录，一般随 FiLauncher 一起安装'},
  {name:'poolEntry',scope:'runtime',layer:0,desc:'工作副本池程序 pack.mjs 的完整路径，供工具调用池引擎的通用能力'},
  {name:'toolDir',scope:'runtime',layer:0,desc:'工具源里当前工具目录的绝对路径（含 tool.json），供脚本读取自身配置与资源'},
  {name:'projectRoot',scope:'per-project',layer:1,desc:'工程根目录：池化工程默认取物理槽位路径，勾选“允许使用链接入口打开工程”后取稳定分支入口；直连目录取登记目录'},
  {name:'physicalPath',scope:'per-project',layer:1,desc:'工程物理真实路径：始终是槽位物理路径（或直连目录），不受“允许使用链接入口”开关影响；用于需要绕过 junction 别名、与引擎物理路径逐字比对的场景'},
  {name:'dirName',scope:'per-project',layer:1,desc:'工程根目录末段文件夹名（如 MyProject、s02）；常用于窗口标题只显示目录名的 IDE（如 Cursor/VS Code）做占用窗口匹配'},
  {name:'branch',scope:'per-project',layer:1,desc:'工程分支名：按工程/槽位执行时取当前分支'},
  {name:'projectId',scope:'per-project',layer:1,desc:'工程卡片稳定 UUID：改名或切分支不变，供内部工具调用引擎接口修改卡片状态'},
  {name:'projectName',scope:'per-project',layer:1,desc:'工程卡片当前显示名称'},
  {name:'projectOrigin',scope:'per-project',layer:1,desc:'工程卡片绑定模式：direct（直连目录）、pool（工程池）或 copy（任务副本）'},
  {name:'workcopy.type',scope:'per-project',layer:1,desc:'工作副本类型标签（如 tiny / full），仅依据 pool.toml 的 tags 或池/卡名称提示推导'},
  {name:'pool.RootPath',scope:'per-project',layer:2,desc:'池实例内置属性：工程池根目录；池化工程执行时可用'},
  {name:'pool.SvnRoot',scope:'per-project',layer:2,desc:'池实例内置属性：pool.toml 中声明的 svnRoot 仓库根地址'},
  {name:'pool.Id',scope:'per-project',layer:2,desc:'池实例内置属性：工程池配置 ID'},
  {name:'pool.Tags',scope:'per-project',layer:2,desc:'池实例内置属性：pool.toml 声明的 tags，逗号分隔'},
  {name:'pool.PresetBranches',scope:'per-project',layer:2,desc:'池实例内置属性：pool.toml 的 projects，空格分隔；维护工具据此补齐、更新常驻分支'},
  {name:'pool.NodePath',scope:'runtime',layer:2,desc:'池实例内置属性：Node 可执行文件完整路径，一般随安装提供；池化工程执行时可用'},
  {name:'pool.*',scope:'per-project',layer:2,desc:'池级自定义变量：pool.toml [variables] 的小写键，运行时才知道实际键名；内置属性用大驼峰，与自定义键天然区分'},
  {name:'slot.Id',scope:'per-project',layer:3,desc:'槽实例内置属性：槽位 ID；池化槽位执行时可用'},
  {name:'slot.Revision',scope:'per-project',layer:3,desc:'槽实例内置属性：槽位当前 SVN 版本号；池化槽位执行时可用'},
  {name:'slot.*',scope:'per-project',layer:3,desc:'槽级自定义变量：state.json 槽 variables 的键（含 slot.bind_svn_branch 即预设 SVN 分支）；内置属性用大驼峰；运行时才知道实际键名'},
];
/** 维护步骤变量绑定常用的扁平变量别名（大多已在 LAUNCH_VARS，这里保证下拉覆盖面并去重）。 */
const FLAT_VARIABLE_EXTRAS=['workcopy.type','dirName','projectId','projectName','projectOrigin','pool.RootPath','pool.SvnRoot','pool.Id','pool.Tags','pool.PresetBranches','pool.NodePath','slot.Id','slot.Revision','branch','physicalPath','projectRoot','python','node','toolsetRoot','poolEntry','toolDir'];
/** 常见 pool.*（pool.toml 的 [variables] 池级键）与 slot.*（槽级变量）示例；实际键运行时才知道，输入框可自由填任意 pool.xxx / slot.xxx。 */
const NAMESPACE_VARIABLE_EXAMPLES=['pool.projects','slot.bind_svn_branch','slot.branch','slot.revision','slot.path'];
/** 变量绑定来源下拉候选：全部扁平启动变量 + 常见 pool 与 slot 命名空间示例。供 datalist 筛选使用。 */
export const VARIABLE_SUGGESTIONS:string[]=Array.from(new Set([...LAUNCH_VARS.map(v=>v.name).filter(n=>!n.includes('*')),...FLAT_VARIABLE_EXTRAS,...NAMESPACE_VARIABLE_EXAMPLES]));
/** 值在预览里显示为暂无（不可用时渲染会报错，与 Python render 一致）。 */
export const NO_VALUE='（暂无可用值）';
/** 依赖视图里状态为 ok 的项的路径，就是工具运行时真正会用的可执行文件。 */
function depPath(deps:DepsView|null,id:string):string {
  const item=deps?.items.find(d=>d.id===id&&d.state==='ok');
  return item?.path??'';
}
/** 池化工程未挂槽/未核验时用根目录拼一个稳定分支入口，与卡片路径行一致。 */
function projectLogicalPath(p:Project):string {
  return p.inspection.path??(isSelfManaged(p)?p.root??'':`${p.poolRoot??''}/work/${effectiveLinkName(p)}`);
}
function fallbackWorkcopyType(p:Project):string {
  if(isGit(p))return '';
  if(p.workcopyType==='tiny'||p.workcopyType==='full')return p.workcopyType;
  const tags=(p.poolTags??[]).map(t=>t.toLowerCase());
  if(tags.some(t=>t==='lite'||t==='tiny'||t==='精简'||t.includes('lite')||t.includes('tiny')))return 'tiny';
  if(tags.some(t=>t==='full'||t==='全量'||t.includes('full')))return 'full';
  const hint=`${p.poolRoot??''} ${p.poolId??''} ${p.name??''}`.toLowerCase();
  if(hint.includes('lite')||hint.includes('tiny')||hint.includes('精简'))return 'tiny';
  if(hint.includes('full')||hint.includes('全量'))return 'full';
  return '';
}
/** 按分层作用域算出每个变量此刻的实际值；无值时返回空串，速查页据此提示。
 * L3 槽层与池级、槽级命名空间变量由维护执行时注入，不属于工程卡字段，这里不臆造值。 */
export function launchVarValues(p:Project|null,settings:Settings,deps:DepsView|null):Record<string,string> {
  const runtime=settings.runtime??{} as Settings['runtime'];
  const root=String(runtime.toolsetRoot||'');
  const globals:Record<string,string>={
    python:depPath(deps,'python')||runtime.python||'',
    node:depPath(deps,'node')||runtime.node||'',
    toolsetRoot:root,
    poolEntry:runtime.poolEntry||(root?`${root}/pool-engine/dist/pack.mjs`:''),
    toolDir:'',
  };
  if(!p)return globals;
  const physical=p.inspection.physicalPath??'';
  const logical=projectLogicalPath(p);
  const allowLinks=settings.launch?.allowLinks===true;
  const projectRoot=isSelfManaged(p)?logical:(allowLinks?logical:(physical||logical));
  const dirName=(projectRoot||physical).replace(/\\/g,'/').replace(/\/+$/,'').split('/').pop()||'';
  const pool=settings.pools?.find(x=>x.id===p.poolId);
  return {...globals,
    projectRoot,
    physicalPath:physical||(isSelfManaged(p)?logical:''),
    dirName,
    branch:p.inspection.branch||p.branch||'',
    projectId:p.id||'',
    projectName:p.name||'',
    projectOrigin:p.origin||'pool',
    'workcopy.type':fallbackWorkcopyType(p),
    'pool.RootPath':pool?.root||p.poolRoot||'',
    'pool.SvnRoot':'',
    'pool.Id':p.poolId||'',
    'pool.Tags':(p.poolTags??[]).join(','),
    'pool.NodePath':globals.node,
    'pool.PresetBranches':'',
    'slot.Id':p.inspection.slotId||'',
    'slot.Revision':typeof p.inspection.revision==='number'?String(p.inspection.revision):'',
  };
}
/** 把一段含 {name} 的文本按当前值替换；一次扫描，值里的花括号不会二次展开，未知变量原样保留并单独报告。 */
export function renderVars(text:string,values:Record<string,string>):{text:string;unknown:string[]} {
  const unknown:string[]=[];
  const out=text.replace(/\{([A-Za-z][A-Za-z0-9_.]*)\}/g,(whole,name)=>{
    if(!(name in values)){unknown.push(name);return whole;}
    const value=values[name];
    return value===''?NO_VALUE:value;
  });
  return {text:out,unknown};
}
export type Dep={id:string;label:string;purpose?:string;state:DepState;min?:string;version?:string;installVersion?:string;size?:number;path?:string;source?:string;
  installable:boolean;message?:string;lastError?:string;progress?:{phase:string;received:number;total:number}};
export type DepsView={checking:boolean;checkedAt?:number|null;installSupported:boolean;items:Dep[]};
export const previewDeps:DepsView={checking:false,checkedAt:Date.now(),installSupported:true,items:[
  ['python','Python','3.12.10','system'],['node','Node','26.5.0','bundled'],['svn','SVN 命令行','1.14.5','bundled'],['cmake','CMake','4.5.1','bundled'],['git','Git','2.56.1','system'],
].map(([id,label,version,source]):Dep=>({id,label,state:'ok',version,installVersion:version,source,installable:false,path:`C:/deps/${id}`})).concat([{id:'pool',label:'工作副本池入口',state:'ok',source:'bundled',installable:false,path:'D:/workspace/FiLauncher/pool-engine/dist/pack.mjs'}])};
const pending=(d:Dep)=>d.state==='missing'||d.state==='outdated';
/** 返回阻止执行的依赖问题；needs 缺省时检查全部依赖。尚未检查完成的项不提前拦截，后端启动任务前还会现场复核。 */
export function depsIssue(view?:DepsView|null,needs?:string[]) {
  if(!view)return '运行依赖状态尚未加载';
  const items=view.items.filter(d=>!needs||needs.includes(d.id));
  const busy=items.filter(d=>d.state==='installing'||d.state==='queued');
  if(busy.length)return `正在安装 ${busy.map(d=>d.label).join('、')}，完成后即可执行。`;
  const missing=items.filter(pending);
  if(!missing.length)return '';
  const names=missing.map(d=>d.state==='outdated'?`${d.label}（版本过低）`:d.label).join('、');
  const fixable=missing.every(d=>d.installable);
  return `缺少运行依赖：${names}，相关操作尚未开始。${fixable?'可一键安装。':'请到设置 → 工具运行时处理。'}`;
}
export const installableDeps=(view?:DepsView|null)=>(view?.items??[]).filter(d=>pending(d)&&d.installable);
export const depsCall=(action:'check'|'install',ids?:string[])=>api<DepsView>('POST',`/api/deps/${action}`,ids?{ids}:{});
export const depCall=(id:string,action:'install'|'cancel')=>api<DepsView>('POST',`/api/deps/${id}/${action}`,{});
export function depProgress(d:Dep) {
  const p=d.progress;if(!p)return '';
  const phase={downloading:'下载中',verifying:'校验中',extracting:'解压并验证'}[p.phase]??p.phase;
  return p.phase==='downloading'&&p.total>0?`${phase} ${Math.min(100,Math.floor(p.received*100/p.total))}%`:phase;
}
export const active = (task:Task) => ['queued','working'].includes(task.state);

/** 池化卡片（含固定独占多开）未挂槽时均可在打开时按需分配槽位；仅兼容历史未就绪 copyPending 卡片拦截。 */
export function directoryIssue(p:Pick<Project,'origin'|'inspection'|'copyPending'>):string {
  const state=p.inspection.state;
  if(p.copyPending)return '独立槽位尚未就绪，请等待任务完成或点击重试';
  if(p.origin==='copy'&&state==='unmounted')return '任务副本尚未就绪，请在主窗口重试借调';
  if(state==='ready'||(!isSelfManaged(p)&&p.origin!=='copy'&&state==='unmounted'))return '';
  return isSelfManaged(p)?'先刷新本地工程目录':'先准备并刷新工作副本';
}
/** 用某个应用或工具链打开工程前的检查，卡片按钮和快速启动共用；可用返回空串，否则返回原因。工程正忙不在这里判断。 */
export function appIssue(p:Pick<Project,'origin'|'inspection'|'copyPending'>,profile:Profile|undefined):string {
  const dir=directoryIssue(p);if(dir)return dir;
  if(!profile)return '请在设置中配置该工具';
  if(isChain(profile))return (profile.steps?.length??0)>0?'':'请在设置中为该工具链添加至少一个步骤';
  if(!profile.command.trim())return '请在设置中填写应用的启动命令';
  return '';
}
/** 按设置的主题切换 dark 类；跟随系统时监听系统切换。返回取消监听的函数。 */
export function watchTheme(theme:string|undefined):()=>void {
  const media=window.matchMedia('(prefers-color-scheme: dark)');
  const apply=()=>document.documentElement.classList.toggle('dark',theme==='dark'||((theme??'system')==='system'&&media.matches));
  apply();media.addEventListener('change',apply);return()=>media.removeEventListener('change',apply);
}

/** 卡片上的占用标记。on 表示正在使用；title 给出依据，悬停可见。 */
export type HoldBadge={text:string;on:boolean;title:string};
/** Launcher 跟踪的占用优先；没有 Launcher 会话时回落到池里的保护或租约。固定独占槽位不走自动收工倒计时。 */
export function holdBadge(p:Pick<Project,'occupancy'|'inspection'|'origin'|'copyPending'|'pinnedSlot'>,now=Date.now()):HoldBadge|null {
  const o=p.occupancy,info=p.inspection;
  const origin=o?.adopted?'接管了上次运行遗留的 Launcher 保护。':'';
  if(o?.state==='active')return {text:'使用中',on:true,title:`${origin}${o.signals.length?`检测到：${o.signals.join('、')}`:'刚启动，稍后确认进程'}`};
  if(isPinnedSlot(p))return info.state==='ready'&&!p.copyPending
    ?{text:'空闲 · 独占锁定',on:false,title:'固定独占槽位：不会自动收工、不被工程池抢槽，定时任务默认跳过；可在编辑中切回弹性共享，移除卡片时自动归还槽位。'}:null;
  if(o?.state==='releasing')return {text:'正在自动收工',on:false,title:`${origin}空闲已超过宽限期，正在解除 Launcher 的保护和租约。`};
  if(o?.state==='idle'){
    const left=typeof o.releaseAt==='number'?o.releaseAt-now:NaN;
    const when=!Number.isFinite(left)?'等待自动收工':left>60_000?`${Math.ceil(left/60_000)} 分钟后自动收工`:'即将自动收工';
    return {text:`空闲 · ${when}`,on:false,title:`${origin}没有检测到使用这个工程的进程；期间重新打开会继续占用，宽限期满后自动收工。`};
  }
  if(info.state!=='ready')return null;
  const lease=info.lease,others=Object.keys(info.holds??{}).length;
  if(lease?.tag||others||info.held){
    const parts=[lease?.tag?`租约 ${lease.tag}${lease.until?`（至 ${lease.until==='forever'?'长期':lease.until}）`:''}`:'',others?`${others} 项保护`:''].filter(Boolean);
    return {text:'池中保留',on:false,title:`${parts.join('，')||'工程池保留了这个槽位'}；不是 Launcher 打开的，不会自动收工。`};
  }
  return {text:'未占用',on:false,title:'当前没有应用或工具占用这个工程。'};
}
/** 宽限期（分钟）保存前规整到 1–1440 的整数，空值或非法输入回到默认 30；原生侧对越界或非整数直接拒绝保存。 */
export function clampGrace(raw:unknown) {
  const n=typeof raw==='number'?raw:Number(String(raw??'').trim());
  if(!Number.isFinite(n)||String(raw??'').trim()==='')return GRACE_LIMITS.default;
  return Math.min(GRACE_LIMITS.max,Math.max(GRACE_LIMITS.min,Math.round(n)));
}

export type UpdatePhase = 'disabled'|'idle'|'checking'|'up-to-date'|'available'|'downloading'|'downloaded'|'applying'|'applied'|'fallback'|'error';
export type UpdateView = {enabled:boolean;channel:string;currentVersion:string;currentCode:number;phase:UpdatePhase;message:string|null;
  available:{planId:string;version:string;code:number;mandatory:boolean;releaseNotes:string;releaseNotesUrl:string}|null;
  progress:{received:number;total:number;bytesPerSecond:number}|null;manualUrl:string|null;checkedAt:number|null};
export const previewUpdate:UpdateView={enabled:false,channel:'stable',currentVersion:'0.1.1',currentCode:0,phase:'disabled',
  message:'界面预览不接入更新；Windows 安装版与本地部署版均可选择渠道并更新。',available:null,progress:null,manualUrl:null,checkedAt:null};
export type UpdateCommand='update_status'|'update_check'|'update_apply';
export type UpdateChannelCommand='update_set_channel';
export async function updateCall(command:UpdateCommand):Promise<UpdateView> {
  if(native&&!isHttpNode(getActiveNode())) return invokeManaged<UpdateView>(command);
  return structuredClone(previewUpdate);
}
/** 切换 dev/stable 渠道，返回重置后的更新视图；本地预览下不生效。 */
export async function updateSetChannel(channel:'dev'|'stable'):Promise<UpdateView> {
  if(native&&!isHttpNode(getActiveNode())) return invokeManaged<UpdateView>('update_set_channel',{channel});
  return structuredClone(previewUpdate);
}
export function formatBytes(n:number) {
  if(!(n>0))return '0 B';
  const units=['B','KB','MB','GB'];let i=0;while(n>=1024&&i<units.length-1){n/=1024;i++;}
  return `${n.toFixed(i?1:0)} ${units[i]}`;
}
export function updateSummary(view:UpdateView) {
  const next=view.available;
  switch(view.phase){
    case 'disabled':return view.message??'此构建未接入更新。';
    case 'idle':return '尚未检查更新。';
    case 'checking':return '正在检查更新…';
    case 'up-to-date':return '已是最新版本。';
    case 'available':return next?`发现新版本 v${next.version}${next.mandatory?'（必须更新）':''}。`:'发现新版本。';
    case 'downloading':{const p=view.progress;return p&&p.total>0?`正在下载 ${formatBytes(p.received)} / ${formatBytes(p.total)}（${Math.floor(p.received*100/p.total)}%）`:'正在下载更新包…';}
    case 'downloaded':return view.currentCode===0
      ?`${next?`v${next.version} `:'更新包'}已下载，本地构建不会自动覆盖，请点击「立即安装并重启」。`
      :`${next?`v${next.version} `:'更新包'}已下载，空闲后会自动安装并重启 FiLauncher。`;
    case 'applying':return view.message??'正在安装更新…';
    case 'applied':return view.message??'重新打开 FiLauncher 后更新生效。';
    case 'fallback':return view.message??'当前版本无法自动升级，请下载完整安装包。';
    case 'error':return view.message??'更新失败。';
  }
}
export const updateBusy=(view:UpdateView)=>['checking','downloading','applying'].includes(view.phase);
export function filterProjects(projects:Project[],query:string,setId:string='',sets:ProjectSet[]=[]) {
  const words=query.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return sortProjects(projects.filter(p=>{
    if(setId&&!(p.setIds??[]).includes(setId))return false;
    const setLabels=(p.setIds??[]).map(id=>sets.find(s=>s.id===id)?.label??id);
    const subTexts=(p.inspection.subRepos??[]).flatMap(sr=>[sr.label,sr.branch??'',sr.vcs]);
    const metaTexts=Object.entries(p.meta??{}).flatMap(([k,v])=>[k,v.label??'',v.value??'']);
    const claim=p.claim?.summary?p.claim:null;
    const claimTexts=claim?[claim.summary,claim.detail??'',claim.ref??'',claim.owner??'','已占位','席位']:p.claimable?['空闲席位','席位']:[];
    const vcs=projectVcs(p);
    return words.every(w=>[p.name,p.branch,p.note??'',p.poolRoot??'',p.root??'',p.inspection.path??'',p.inspection.svnUrl??'',p.inspection.gitHost??'',p.inspection.gitOwner??'',p.inspection.gitRepo??'',p.inspection.gitUrl??'',vcs,...p.tags,...setLabels,...subTexts,...metaTexts,...claimTexts,isSelfManaged(p)?(isGit(p)?'直连 git 本地':'直连 本地'):'池化'].join(' ').normalize('NFKC').toLocaleLowerCase().includes(w));
  }));
}

/** 列表排序键。切换键时方向回到该键的自然方向：最近操作默认最新在前，其余默认升序。 */
export const SORT_KEYS=[{id:'name',label:'名称'},{id:'branch',label:'分支'},{id:'state',label:'状态'},{id:'pool',label:'工程池'},{id:'recent',label:'最近操作'}] as const;
export type SortKey=typeof SORT_KEYS[number]['id'];
export type SortDir='asc'|'desc';
export type ProjectSort={key:SortKey;dir:SortDir};
export const DEFAULT_SORT:ProjectSort={key:'name',dir:'asc'};
export const defaultSortDir=(key:SortKey):SortDir=>key==='recent'?'desc':'asc';
const collator=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
/** 状态升序 = 就绪在前；降序 = 需处理在前。未挂槽打开时会自动分配，排在就绪之后、待核验之前。 */
const stateRank:Record<string,number>={ready:0,unmounted:1,unchecked:2,blocked:3};
/** 置顶始终在最前；其余按所选键排序，相同时按名称、分支兜底。没有操作记录的工程按最近操作排序时总在末尾。 */
export function sortProjects(projects:Project[],sort:ProjectSort=DEFAULT_SORT,ctx:{pools?:Pool[];lastActive?:Record<string,number>}={}) {
  const sign=sort.dir==='desc'?-1:1,label=(p:Project)=>p.name||p.branch,last=(p:Project)=>ctx.lastActive?.[p.id];
const poolLabel=(p:Project)=>{if(isGit(p))return 'Git 工程';if(isLocal(p))return LOCAL_GROUP;const root=rootKey(p.poolRoot??'');return ctx.pools?.find(x=>rootKey(x.root)===root)?.label??normalizeRoot(p.poolRoot??'');};
  const primary=(a:Project,b:Project)=>{switch(sort.key){
    case 'name':return collator.compare(label(a),label(b));
    case 'branch':return collator.compare(a.branch,b.branch);
    case 'state':return (stateRank[a.inspection.state]??3)-(stateRank[b.inspection.state]??3);
    case 'pool':return collator.compare(poolLabel(a),poolLabel(b));
    case 'recent':return (last(a)??0)-(last(b)??0);
  }};
  return [...projects].sort((a,b)=>{
    if(a.pinned!==b.pinned)return a.pinned?-1:1;
    if(sort.key==='recent'&&!last(a)!==!last(b))return last(a)?-1:1;
    return sign*primary(a,b)||collator.compare(label(a),label(b))||collator.compare(a.branch,b.branch)||a.id.localeCompare(b.id);
  });
}
const SORT_STORAGE='filauncher.sort';
export function loadSort(storage:Pick<Storage,'getItem'>|undefined=globalThis.localStorage):ProjectSort {
  try{
    const raw=JSON.parse(storage?.getItem(SORT_STORAGE)??'null');const key=SORT_KEYS.find(k=>k.id===raw?.key)?.id;
    if(!key)return DEFAULT_SORT;
    return {key,dir:raw.dir==='asc'||raw.dir==='desc'?raw.dir:defaultSortDir(key)};
  }catch{return DEFAULT_SORT;}
}
export function saveSort(sort:ProjectSort,storage:Pick<Storage,'setItem'>|undefined=globalThis.localStorage) {
  try{storage?.setItem(SORT_STORAGE,JSON.stringify(sort));}catch{/* 存储不可用时仅本次会话生效 */}
  return sort;
}

/** 与原生侧 normalize_root 同一规则：`\` 转 `/`、合并重复分隔符（保留 UNC 前导 //）、去末尾分隔符（保留根）、盘符大写。 */
export function normalizeRoot(raw:string) {
  const s=raw.trim().replace(/\\/g,'/');const unc=s.startsWith('//');
  let out=s.replace(/\/{2,}/g,'/');if(unc)out='/'+out;
  const drive=(x:string)=>/^[A-Za-z]:/.test(x);
  while(out.endsWith('/')&&out.length>1&&!(out.length===3&&drive(out))&&out!=='//')out=out.slice(0,-1);
  if(drive(out)){out=out[0].toUpperCase()+out.slice(1);if(out.length===2)out+='/';}
  return out;
}
export const rootKey=(raw:string)=>normalizeRoot(raw).toLowerCase();

/** 生产构建的资源目录可能带 Windows verbatim 前缀（`\\?\D:\…`、`\\?\UNC\server\…`）；显示和手工编辑都用普通写法。 */
export function plainPath(raw:string) {
  const s=raw.trim();
  if(/^\\\\\?\\UNC\\/i.test(s))return `\\\\${s.slice(8)}`;
  return s.replace(/^\\\\\?\\/,'');
}

/** 可组合的分组键。数组顺序就是规范顺序：无论用户先勾哪个，组合键都按此顺序拼接。 */
export const GROUP_KEYS=[{id:'pool',label:'工程池'},{id:'origin',label:'来源'},{id:'branch',label:'分支'},{id:'set',label:'项目集'}] as const;
export type GroupKey=typeof GROUP_KEYS[number]['id'];
export function canonicalGroupKeys(selected:readonly string[]):GroupKey[] {
  return GROUP_KEYS.map(k=>k.id).filter(id=>selected.includes(id));
}
/** 本地工程不属于任何工程池，按工程池分组或排序时归到这一组。 */
export const LOCAL_GROUP='本地工程';
/** 一个工程可能属于多个项目集，因此 groupPart 返回多个分组片段；其他维度都只有一个。 */
function groupPart(p:Project,key:GroupKey,pools:Pool[],sets:ProjectSet[]):{value:string;label:string}[] {
  switch(key){
    case 'pool':{if(isGit(p))return [{value:'git',label:'Git 工程'}];if(isLocal(p))return [{value:'local',label:LOCAL_GROUP}];const root=rootKey(p.poolRoot??'');const pool=pools.find(x=>rootKey(x.root)===root);return [{value:root,label:pool?.label??normalizeRoot(p.poolRoot??'')}];}
    case 'origin':return isGit(p)?[{value:'git',label:'Git'}]:isLocal(p)?[{value:'local',label:'本地'}]:[{value:'pool',label:'池化'}];
    case 'branch':return [{value:p.branch,label:p.branch||'（未知分支）'}];
    case 'set':{const ids=p.setIds??[];if(!ids.length)return [{value:'none',label:'未归档'}];return ids.map(id=>({value:id,label:sets.find(s=>s.id===id)?.label??id}));}
  }
}
export type ProjectGroup={key:string;label:string;parts:{key:GroupKey;label:string}[];projects:Project[]};
/** 按勾选键组合分组；含项目集时一个工程可进入多个组；组之间按各组最先工程在已排序列表中的位次排列，让列表排序同样决定分组先后。 */
export function groupProjects(projects:Project[],selected:readonly string[],pools:Pool[]=[],sets:ProjectSet[]=[]):ProjectGroup[] {
  const keys=canonicalGroupKeys(selected);
  if(!keys.length)return [{key:'',label:'',parts:[],projects}];
  const groups=new Map<string,ProjectGroup>();
  const firstIndex=new Map<string,number>();
  for(let i=0;i<projects.length;i++){
    const p=projects[i];
    const perKey=keys.map(k=>({k,parts:groupPart(p,k,pools,sets)}));
    let combos:{k:GroupKey;value:string;label:string}[][]=[[]];
    for(const e of perKey){
      const next:{k:GroupKey;value:string;label:string}[][]=[];
      for(const c of combos)for(const part of e.parts)next.push([...c,{k:e.k,value:part.value,label:part.label}]);
      combos=next;
    }
    for(const combo of combos){
      const key=combo.map(x=>`${x.k}=${encodeURIComponent(x.value)}`).join('&');
      const group=groups.get(key)??{key,label:combo.map(x=>x.label).join(' · '),parts:combo.map(x=>({key:x.k,label:x.label})),projects:[]};
      group.projects.push(p);groups.set(key,group);
      if(!firstIndex.has(key))firstIndex.set(key,i);
    }
  }
  return [...groups.values()].sort((a,b)=>(firstIndex.get(a.key)??0)-(firstIndex.get(b.key)??0)||a.key.localeCompare(b.key));
}
const GROUP_STORAGE='filauncher.groupBy';
export function loadGroupKeys(storage:Pick<Storage,'getItem'>|undefined=globalThis.localStorage):GroupKey[] {
  try{const raw=JSON.parse(storage?.getItem(GROUP_STORAGE)??'[]');return Array.isArray(raw)?canonicalGroupKeys(raw.filter(x=>typeof x==='string')):[];}catch{return [];}
}
export function saveGroupKeys(keys:readonly string[],storage:Pick<Storage,'setItem'>|undefined=globalThis.localStorage) {
  const canonical=canonicalGroupKeys(keys);try{storage?.setItem(GROUP_STORAGE,JSON.stringify(canonical));}catch{/* 存储不可用时仅本次会话生效 */}
  return canonical;
}
