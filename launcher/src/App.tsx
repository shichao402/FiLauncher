import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Popover } from '@base-ui/react/popover';
import {
  Activity, AlertTriangle, ArrowDownNarrowWide, ArrowDownWideNarrow, ArrowLeft, ArrowUpDown,
  Braces, Check, CheckCircle2, ChevronDown, Clock, Copy, Cpu, Download,
  FileText, FolderKanban, FolderOpen, Gauge, GitBranch, Layers, Loader2,
  Pencil, Pin, Plus, RefreshCw, Route, Search, Server, ShieldCheck,
  SlidersHorizontal, Sparkles, Trash2, Wrench, X, Zap,
} from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox } from './components/ui/combobox';
import type { Pool } from './lib/api';
import { VariablesSettings } from './VariablesSettings';
import { SkillsSettings } from './SkillsSettings';

import { SlotsAdmin } from './SlotsAdmin';
import { VhdxTreeSettings } from './VhdxTreeSettings';
import { SchedulesSettings } from './SchedulesSettings';
import { ConcurrencySettings } from './ConcurrencySettings';
import { ProcessManager } from './ProcessManager';
import { ParamPromptDialog } from './ParamPromptDialog';
import { LogsSettings, ToolLogsView } from './ToolLogsView';
import { ToolsSettings } from './ToolsSettings';
import { SetsSettings } from './SetsSettings';
import { ProjectsSettings } from './ProjectsSettings';
import { HostedAuthPrompt, NodeSwitcher } from './NodeSwitcher';
import {
  DEFAULT_DESKTOP_CAPABILITIES, DEFAULT_HEADLESS_CAPABILITIES,
  isHttpNode, KernelApiError, loadActiveNodeId, loadNodes, makeSameOriginNode,
  nodeDisplayLabel, normalizeHealth, platformLabel, probeHostedWeb,
  resolveInitialActiveNode, saveNodes, setActiveNode, subscribeKernelEvents,
  type HostedWebInfo, type KernelHealth, type KernelNode, type NodeCapabilities,
} from './lib/nodes';

import { active, api, appIssue, branchDirName, clampGrace, DEFAULT_HOTKEY, defaultSortDir, depCall, depProgress, depsCall, depsIssue, effectiveLinkName, effectiveRunMode, filterProjects, finishTask, formatBytes, GRACE_LIMITS, GROUP_KEYS, groupProjects, holdBadge, installableDeps, isChain, isGit, isInternal, isPinnedSlot, isProvider, isSelfManaged, LINK_NAME_ERROR, loadGroupKeys, loadSort, mutexKeys, mutexOverlaps, native, normalizeRoot, plainPath, placementText, previewUpdate, projectLabel, projectVcs, saveGroupKeys, saveSort, SORT_KEYS, sortProjects, taskFailedStepIndex, taskLockConflict, toolCategory, toolCategoryLabel, updateBusy, updateCall, updateSetChannel, updateSummary, validLinkName, watchTheme, type ConcurrencyView, type CopyReceipt, type Dep, type DepsView, type GroupKey, type PaletteStatus, type ParamHistory, type Placement, type PlacementResult, type Profile, type Project, type ProjectSort, type SchedulesView, type Settings, type SkillsSyncResult, type SkillsView, type SortKey, type Task, type ToolSourceSyncSummary, type UpdateCommand, type UpdateView } from './lib/api';
import { DIR_ACTION, hotkeyFromEvent, hotkeyPreview, parseHotkeyText, recordUse } from './lib/palette';
import { fetchParamHistory, hasInteractiveParams } from './lib/params';

function Field({label,children,hint}:{label:string;children:React.ReactNode;hint?:string}) {return <label className="field"><span>{label}</span>{children}{hint&&<small>{hint}</small>}</label>}
function ErrorText({text}:{text:string}) {return text?<div role="alert" className="error-box">{text}</div>:null}
const stateName:Record<string,string>={ready:'工作副本就绪',unmounted:'未挂槽',blocked:'需处理',unchecked:'待刷新',queued:'排队中',working:'执行中',succeeded:'已完成',failed:'失败',canceled:'已取消',interrupted:'已中断'};
const sortDirLabel=({key,dir}:ProjectSort)=>key==='state'?(dir==='asc'?'就绪在前':'需处理在前'):key==='recent'?(dir==='desc'?'最新在前':'最早在前'):(dir==='asc'?'升序':'降序');

export default function App() {
  const [projects,setProjects]=useState<Project[]>([]),[settings,setSettings]=useState<Settings|null>(null),[tasks,setTasks]=useState<Task[]>([]),[deps,setDeps]=useState<DepsView|null>(null);
  const [page,setPage]=useState<'home'|'logs'|'settings'>('home'),[query,setQuery]=useState(''),[setFilter,setSetFilter]=useState('');
  const [selectedLogId,setSelectedLogId]=useState<string|null>(null);
  const [groupBy,setGroupBy]=useState<GroupKey[]>(()=>loadGroupKeys());
  const toggleGroup=(key:GroupKey,on:boolean)=>setGroupBy(current=>saveGroupKeys(on?[...current,key]:current.filter(k=>k!==key)));
  const [sort,setSort]=useState<ProjectSort>(()=>loadSort());
  const changeSort=(next:ProjectSort)=>setSort(saveSort(next));
  const flipped:ProjectSort={...sort,dir:sort.dir==='asc'?'desc':'asc'};
  const [settingsSection,setSettingsSection]=useState('apps'),[selectedTask,setSelectedTask]=useState('');
  const [editProjectId,setEditProjectId]=useState<string|null>(null);
  const [editFromHome,setEditFromHome]=useState(false);
  const openProjectEditor=(projectId:string)=>{setEditProjectId(projectId);setEditFromHome(true);setSettingsSection('projects');setPage('settings');};
  const configureRuntime=()=>{setEditProjectId(null);setEditFromHome(false);setSettingsSection('runtime');setPage('settings');};
  const [nodes,setNodes]=useState<KernelNode[]>(()=>loadNodes());
  const [hostedWeb,setHostedWeb]=useState<HostedWebInfo|null>(null);
  const [activeNode,setActiveNodeState]=useState<KernelNode|null>(()=>{
    const initial=resolveInitialActiveNode(loadNodes(),loadActiveNodeId(),{isTauri:native,hosted:false});
    setActiveNode(initial,false);
    return initial;
  });
  const [kernelHealth,setKernelHealth]=useState<KernelHealth|null>(null);
  const [authRequired,setAuthRequired]=useState(false);
  const [nodeError,setNodeError]=useState('');
  const [nodeVersion,setNodeVersion]=useState(0);
  const isHttp=isHttpNode(activeNode);
  const isLocalNative=native&&!isHttp;
  const canCallBackend=isLocalNative||isHttp;
  const capabilities:NodeCapabilities=kernelHealth
    ? kernelHealth.capabilities
    : isHttp
      ? DEFAULT_HEADLESS_CAPABILITIES
      : DEFAULT_DESKTOP_CAPABILITIES;
  const [update,setUpdate]=useState<UpdateView>(previewUpdate);
  const [schedulesView,setSchedulesView]=useState<SchedulesView|null>(null);
  const [concurrencyView,setConcurrencyView]=useState<ConcurrencyView|null>(null);
  const [skillsView,setSkillsView]=useState<SkillsView|null>(null);
  const [skillsBusy,setSkillsBusy]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[noticeLogId,setNoticeLogId]=useState<string|null>(null),[adding,setAdding]=useState<AddCardInitial|null>(null),[taskPanel,setTaskPanel]=useState(false);
  const showNotice=useCallback((text:string,logId:string|null=null)=>{setNotice(text);setNoticeLogId(logId);},[]);
  const openLog=(logId?:string|null)=>{if(logId)setSelectedLogId(logId);setTaskPanel(false);setPage('logs');};
  const search=useRef<HTMLInputElement>(null),initialized=useRef(false),inspecting=useRef(new Set<string>());
  const projectsRef=useRef<Project[]>([]);
  const activeNodeRef=useRef<KernelNode|null>(activeNode);
  activeNodeRef.current=activeNode;

  const persistNodes=useCallback((next:KernelNode[])=>{
    const saved=saveNodes(next);
    setNodes(saved);
  },[]);

  const selectNode=useCallback((next:KernelNode|null,persist=true)=>{
    setActiveNode(next,persist);
    activeNodeRef.current=next;
    setActiveNodeState(next);
    setKernelHealth(null);
    setAuthRequired(false);
    setNodeError('');
    setError('');
    setProjects([]);
    projectsRef.current=[];
    setSettings(null);
    setTasks([]);
    setDeps(null);
    setSchedulesView(null);
    setConcurrencyView(null);
    setSkillsView(null);
    setEditProjectId(null);
    setEditFromHome(false);
    initialized.current=false;
    setNodeVersion(v=>v+1);
  },[]);

  // 非桌面端自动探测是否由 filauncherd --web-dir 托管
  useEffect(()=>{
    if(native)return;
    let disposed=false;
    void probeHostedWeb().then(info=>{
      if(disposed||!info)return;
      setHostedWeb(info);
      const savedId=loadActiveNodeId();
      const savedList=loadNodes();
      const resolved=resolveInitialActiveNode(savedList,savedId,{isTauri:false,hosted:true});
      const current=activeNodeRef.current;
      if(resolved&&resolved.kind==='same-origin'&&!current){
        selectNode(resolved,false);
      }
    });
    return()=>{disposed=true;};
  },[selectNode]);

  // 切换或初始化节点时拉取 /api/health 获取平台、模式与能力集
  const checkHealth=useCallback(async(target:KernelNode|null=activeNodeRef.current)=>{
    if(!target){setKernelHealth(null);setAuthRequired(false);setNodeError('');return null;}
    try{
      const raw=await api<Partial<KernelHealth>&Record<string,unknown>>('GET','/api/health');
      if(activeNodeRef.current?.id!==target.id||activeNodeRef.current?.token!==target.token)return null;
      const normalized=normalizeHealth(raw);
      setKernelHealth(normalized);
      setAuthRequired(false);
      setNodeError('');
      return normalized;
    }catch(e){
      if(activeNodeRef.current?.id!==target.id||activeNodeRef.current?.token!==target.token)return null;
      if(e instanceof KernelApiError&&(e.status===401||e.status===403)){
        setKernelHealth(null);
        setAuthRequired(true);
        setNodeError(e.message);
      }else{
        setKernelHealth(null);
        setNodeError(e instanceof Error?e.message:String(e));
      }
      return null;
    }
  },[]);

  const handleHostedTokenSubmit=useCallback(async(token:string)=>{
    const trimmed=token.trim();
    const probeNode=makeSameOriginNode(trimmed);
    // 先用新令牌探测 /api/health，失败则直接抛错留在输入框
    const prev=activeNodeRef.current;
    setActiveNode(probeNode,false);
    try{
      const raw=await api<Partial<KernelHealth>&Record<string,unknown>>('GET','/api/health');
      if(!raw||raw.ok!==true)throw new Error('目标服务返回的健康状态异常');
      const normalized=normalizeHealth(raw);
      const nextNodes=[...nodes.filter(n=>n.kind!=='same-origin'),probeNode];
      persistNodes(nextNodes);
      selectNode(probeNode,true);
      setKernelHealth(normalized);
      setAuthRequired(false);
      setNodeError('');
    }catch(e){
      setActiveNode(prev,false);
      throw e;
    }
  },[nodes,persistNodes,selectNode]);

  useEffect(()=>{
    if(isHttp||!capabilities.updater){
      setUpdate(previewUpdate);
      return;
    }
    void updateCall('update_status').then(setUpdate).catch(e=>console.warn(e));
    if(!isLocalNative)return;
    const offs:(()=>void)[]=[];let disposed=false;
    const keep=(p:Promise<()=>void>)=>void p.then(unlisten=>{if(disposed)unlisten();else offs.push(unlisten);});
    keep(listen<UpdateView>('update-status',e=>setUpdate(e.payload)));
    keep(listen<string>('open-settings',e=>{setEditProjectId(null);setEditFromHome(false);setSettingsSection(e.payload||'update');setPage('settings');}));
    return()=>{disposed=true;offs.forEach(off=>off());};
  },[capabilities.updater,isHttp,isLocalNative]);

  const refresh=useCallback(async()=>{
    const current=activeNodeRef.current;
    if(isHttpNode(current)&&authRequired)return [];
    const [p,s,t,d,sv,cv,skv]=await Promise.all([api<Project[]>('GET','/api/projects'),api<Settings>('GET','/api/settings'),api<Task[]>('GET','/api/tasks'),api<DepsView>('GET','/api/deps'),api<SchedulesView>('GET','/api/schedules'),api<ConcurrencyView>('GET','/api/concurrency').catch(()=>null),api<SkillsView>('GET','/api/skills').catch(()=>null)]);
    if(activeNodeRef.current?.id!==current?.id)return p;
    projectsRef.current=p;
    setProjects(p);setSettings(s);setTasks(t.sort((a,b)=>b.startedAt-a.startedAt));setDeps(d);setSchedulesView(sv);setConcurrencyView(cv);setSkillsView(skv);return p;
  },[authRequired]);
  const guard=async<T,>(operation:()=>Promise<T>):Promise<T|undefined>=>{setError('');try{return await operation()}catch(e){setError(String(e));}};
  const inspect=useCallback(async(id:string)=>{
    if(!canCallBackend||authRequired||inspecting.current.has(id))return;
    inspecting.current.add(id);
    try{const task=await api<{taskId:string}>('POST',`/api/projects/${id}/inspect`,{});for(let i=0;i<100;i++){const snapshot=await api<Task>('GET',`/api/tasks/${task.taskId}`);if(!active(snapshot))break;await new Promise(resolve=>setTimeout(resolve,100));}}catch(e){console.warn(e);}finally{inspecting.current.delete(id);}
  },[canCallBackend,authRequired]);
  const syncPools=useCallback(async(reconcile=false)=>{
    if(!canCallBackend||authRequired)return;
    const result=await api<{problems?:string[]}>('POST','/api/sync',{reconcile});
    if(result.problems?.length)setNotice(`工程池同步提示：${result.problems.join('；')}`);
  },[canCallBackend,authRequired]);
  const refreshAll=useCallback(async(reconcile=true)=>{
    if(isHttp&&authRequired)return;
    await syncPools(reconcile);
    const p=await refresh();
    if(canCallBackend&&!authRequired)for(const x of p)if(isSelfManaged(x))await inspect(x.id);
  },[isHttp,authRequired,syncPools,refresh,canCallBackend,inspect]);
  useEffect(()=>{
    let disposed=false;
    const runStartup=async()=>{
      if(activeNode){
        const h=await checkHealth(activeNode);
        if(disposed)return;
        if(!h&&isHttp){
          // 远程或托管节点健康检查失败（如 403/断连），暂停自动拉取业务数据
          return;
        }
      }
      await guard(async()=>{
        if(!initialized.current){initialized.current=true;await refreshAll(true);}
        else{await refresh();}
      });
    };
    void runStartup();
    const timer=window.setInterval(()=>{
      if(isHttp&&(authRequired||nodeError))return;
      void refresh().catch(e=>{
        if(e instanceof KernelApiError&&(e.status===401||e.status===403)){
          setAuthRequired(true);setKernelHealth(null);setNodeError(e.message);return;
        }
        setError(String(e));
      });
    },1500);
    const handler=(e:KeyboardEvent)=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();setPage('home');search.current?.focus();}if(e.key==='Escape'){setAdding(null);setTaskPanel(false);}};
    window.addEventListener('keydown',handler);
    const onTaskFinished=(t:Task)=>{
      if(!t)return;
      if(!['inspect','copy-plan','copy-candidates'].includes(t.action))showNotice(`${t.branch} · ${t.message}`,t.logId??null);
      void refresh().catch(e=>console.warn(e));
      if(t.retry){setSelectedTask(t.id);setTaskPanel(true);}
      if(t.state!=='succeeded'&&['tool','open','run-app','directory'].includes(t.action)&&projectsRef.current.some(x=>x.id===t.projectId&&isSelfManaged(x)))void inspect(t.projectId);
    };
    let off:(()=>void)|undefined;
    // 池化卡状态由后端池快照实时派生（任务结束后已立即更新）；仅自管（local/git）工程失败时补一次核验。
    if(isHttp&&activeNode&&!authRequired){
      off=subscribeKernelEvents(activeNode,ev=>{
        if(ev.event==='task-finished')onTaskFinished(ev.data as Task);
        if(ev.event==='skills-updated'&&ev.data)setSkillsView(ev.data as SkillsView);
      },{
        onError:err=>{
          if(err instanceof KernelApiError&&(err.status===401||err.status===403)){
            setAuthRequired(true);setKernelHealth(null);setNodeError(err.message);
          }
        },
      });
    }else if(isLocalNative){
      let offSkills:(()=>void)|undefined;
      void listen<Task>('task-finished',e=>onTaskFinished(e.payload)).then(unlisten=>{if(disposed)unlisten();else off=unlisten;});
      void listen<SkillsView>('skills-updated',e=>setSkillsView(e.payload)).then(unlisten=>{if(disposed)unlisten();else offSkills=unlisten;});
      return()=>{disposed=true;clearInterval(timer);window.removeEventListener('keydown',handler);off?.();offSkills?.();};
    }
    return()=>{disposed=true;clearInterval(timer);window.removeEventListener('keydown',handler);off?.();};
  },[activeNode,authRequired,checkHealth,isHttp,isLocalNative,nodeError,nodeVersion,refresh,refreshAll,inspect,showNotice]);
  useEffect(()=>watchTheme(settings?.appearance.theme),[settings?.appearance.theme]);
  useEffect(()=>{if(!notice)return;const t=setTimeout(()=>{setNotice('');setNoticeLogId(null);},7000);return()=>clearTimeout(t)},[notice]);
  const run=async(p:Project,action:string,body:unknown={})=>{const receipt=await api<{taskId:string;logId?:string;runMode?:string}>('POST',`/api/projects/${p.id}/${action}`,body);
    // 主窗口打开应用或目录也记一笔，快速启动面板里“上次用的”包括这里的操作。
    if(action==='open'&&typeof (body as {appId?:unknown}).appId==='string')recordUse(p.id,(body as {appId:string}).appId);
    if(action==='directory')recordUse(p.id,DIR_ACTION);
    await refresh();
    if(receipt.logId){showNotice(`${projectLabel(p)} · 已开始运行（可在工具日志实时查看输出）`,receipt.logId);}
    else{showNotice(`${projectLabel(p)} · 请求已受理，可在任务记录查看结果`);}
    return receipt;};
  const addLocal=async(body:LocalInput)=>{
    const res=await api<Project|{taskId?:string;projectId?:string}>('POST','/api/projects',body);
    setAdding(null);
    const maybeTask=(res as {taskId?:string}).taskId;
    if(maybeTask){
      const newId=(res as {projectId?:string}).projectId;
      if(newId&&page==='settings')setEditProjectId(newId);
      await refresh();
      showNotice('工程卡已创建，正在按放置计划分配槽位',maybeTask);
      setSelectedTask(maybeTask);setTaskPanel(true);
      return;
    }
    const p=res as Project;
    if(page==='settings'&&p.id)setEditProjectId(p.id);
    if(!isSelfManaged(p))await syncPools(false);
    await refresh();
    setNotice(`已添加卡片 ${projectLabel(p)}`);
    if(isSelfManaged(p))void inspect(p.id);
  };
  const onBorrowed=(receipt:CopyReceipt)=>{
    setAdding(null);void refresh().catch(e=>setError(String(e)));
    if(receipt.projectId&&page==='settings')setEditProjectId(receipt.projectId);
    showNotice(receipt.reused&&!receipt.taskId?'已有同名独立卡片，未额外占用槽位':'槽位分配请求已受理，可在任务记录查看进度',receipt.taskId??null);
    if(receipt.taskId){setSelectedTask(receipt.taskId);setTaskPanel(true);}
  };
  const saveProject=async(p:Project,body:Record<string,unknown>)=>{
    await api('PATCH',`/api/projects/${p.id}`,body);
    await refresh();
    const nextName=typeof body.name==='string'&&body.name.trim()?body.name.trim():p.name;
    showNotice(`已保存卡片 ${projectLabel({...p,name:nextName})}`);
    return true;
  };
  const removeProjectRaw=async(p:Project)=>{
    await api('DELETE',`/api/projects/${p.id}`);
    await refresh();
    setNotice(isPinnedSlot(p)?`已移除卡片 ${projectLabel(p)}，独占保护已解除且入口软链已清理`:`已移除卡片 ${projectLabel(p)}，目录与槽位未改动`);
    return true;
  };
  const removeLocal=(p:Project)=>guard(()=>removeProjectRaw(p));
  const removeApp=(id:string)=>guard(async()=>{await api('DELETE',`/api/settings/apps/${encodeURIComponent(id)}`);await refresh();setNotice('应用已删除，相关工程与项目集上的按钮已一并清理');return true;});
  const openPools=()=>{setEditProjectId(null);setEditFromHome(false);setSettingsSection('pools');setPage('settings');};
  const copy=async(text:string)=>guard(async()=>{await navigator.clipboard.writeText(text);setNotice('路径已复制');});
  const refreshSkills=async()=>guard(async()=>{const next=await api<SkillsView>('GET','/api/skills');setSkillsView(next);return next;});
  const syncSkills=async()=>{
    if(skillsView&&skillsView.targets.length===0){
      setEditProjectId(null);setEditFromHome(false);setSettingsSection('skills');setPage('settings');
      showNotice('请先勾选需要同步 Skill 的 IDE');
      return;
    }
    setSkillsBusy(true);
    try{
      await guard(async()=>{
        const res=await api<SkillsSyncResult>('POST','/api/skills/sync',{mode:'manual'});
        if(res.view)setSkillsView(res.view);
        if(res.errors?.length){
          setError(res.errors.map(e=>`${e.ideId}: ${e.message}`).join('；'));
        }else{
          const labels=res.updated.map(id=>res.view?.ides.find(i=>i.id===id)?.label??id);
          showNotice(labels.length?`已更新 Skill v${res.view?.appVersion??''} 到：${labels.join('、')}`:'已同步内置 Skill');
        }
      });
    }finally{
      setSkillsBusy(false);
    }
  };
  const saveSkillsConfig=async(patch:{autoUpdate?:boolean;targets?:string[]})=>{
    setSkillsBusy(true);
    try{
      await guard(async()=>{
        const res=await api<SkillsSyncResult>('PUT','/api/skills/config',patch);
        if(res.view)setSkillsView(res.view);
        const s=await api<Settings>('GET','/api/settings').catch(()=>null);
        if(s)setSettings(s);
        if(res.errors?.length){
          setError(res.errors.map(e=>`${e.ideId}: ${e.message}`).join('；'));
        }else{
          const added=res.updated.map(id=>res.view?.ides.find(i=>i.id===id)?.label??id);
          const removed=res.removed.map(id=>res.view?.ides.find(i=>i.id===id)?.label??id);
          const parts:string[]=[];
          if(added.length)parts.push(`已同步：${added.join('、')}`);
          if(removed.length)parts.push(`已移除：${removed.join('、')}`);
          showNotice(parts.length?parts.join('；'):'Skill 同步设置已保存');
        }
      });
    }finally{
      setSkillsBusy(false);
    }
  };
  const live=tasks.filter(active);
  const liveCaptured=live.filter(t=>Boolean(t.logId));
  const depsAction=(call:()=>Promise<DepsView>)=>guard(async()=>{setDeps(await call());const s=await api<Settings>('GET','/api/settings');setSettings(s);});
  const installMissing=()=>depsAction(()=>depsCall('install'));
  const depsWarning=deps?depsIssue(deps):'';
  const depsInstalling=!!deps?.items.some(d=>d.state==='installing'||d.state==='queued');
  const lastActive=useMemo(()=>{const at:Record<string,number>={};for(const t of tasks)if(t.action!=='inspect')at[t.projectId]=Math.max(at[t.projectId]??0,t.startedAt);return at;},[tasks]);
  const visible=sortProjects(filterProjects(projects,query,setFilter,settings?.sets??[]),sort,{pools:settings?.pools,lastActive});
  const alertText=error||((isHttp&&nodeError&&!authRequired)?`节点连接失败：${nodeError}`:'');
  return <div className="app-shell">
    <header className="app-header">
      <div className="header-left">
        <div className="brand"><div className="brand-mark"><GitBranch size={18}/></div><strong>FiLauncher</strong></div>
        <nav className="primary-nav" aria-label="主导航">
          <button type="button" className={page==='home'?'selected':''} aria-current={page==='home'?'page':undefined} onClick={()=>setPage('home')}>工程</button>
          <button type="button" className={page==='logs'?'selected':''} aria-current={page==='logs'?'page':undefined} onClick={()=>setPage('logs')}>工具日志{liveCaptured.length>0&&<span className="nav-count">{liveCaptured.length}</span>}</button>
          <button type="button" className={page==='settings'?'selected':''} aria-current={page==='settings'?'page':undefined} aria-label="设置" onClick={()=>{if(page!=='settings'){setEditProjectId(null);setEditFromHome(false);setSettingsSection(page==='logs'?'logs':'apps');}setPage('settings');}}>设置</button>
        </nav>
      </div>
      <div className="header-actions">
        <NodeSwitcher activeNode={activeNode} health={kernelHealth} nodes={nodes} hostedWeb={hostedWeb} connected={Boolean(activeNode&&kernelHealth&&!authRequired&&!nodeError)} authRequired={authRequired} connectionError={nodeError} onSelectNode={n=>selectNode(n,true)} onSaveNodes={persistNodes} onHostedTokenSubmit={handleHostedTokenSubmit} onRefreshHealth={()=>void checkHealth()}/>
        <Button size="sm" variant={skillsView?.needsUpdate?'default':'outline'} disabled={skillsBusy||(isHttp&&authRequired)} title={skillsView?.needsUpdate?`有 ${skillsView.outdatedCount} 个 IDE 的 Skill 需要更新，点击立即同步`:'将内置 Skill 同步更新到已勾选的 IDE'} onClick={()=>void syncSkills()}>{skillsBusy?<Loader2 size={14} className="spin"/>:<Sparkles size={14}/>}更新 Skill{skillsView&&skillsView.outdatedCount>0&&<span className="nav-count">{skillsView.outdatedCount}</span>}</Button>
        {page==='home'&&<Button size="sm" variant="default" onClick={()=>setAdding({})}><Plus size={15}/>添加工程卡</Button>}
      </div>
    </header>
    {!native&&!isHttp&&<div className="preview-banner">界面预览 · 示例数据，不会启动应用或修改真实工程</div>}
    {isHttp&&authRequired&&activeNode?.kind==='same-origin'?<main className="app-main page-auth"><div className="auth-scroll"><HostedAuthPrompt error={nodeError} onSubmit={handleHostedTokenSubmit}/></div></main>:
    <main className={`app-main page-${page}`}>
      {(alertText||(isHttp&&authRequired)||(page==='home'&&depsWarning))&&<div className="main-alerts">
        <ErrorText text={alertText}/>
        {isHttp&&authRequired&&<div className="runtime-warning" role="alert"><span>节点「{activeNode?.name}」需要有效的 Bearer 访问令牌，请在右上角节点切换器中编辑令牌后重试。</span></div>}
        {page==='home'&&depsWarning&&<div className="runtime-warning" role="status"><span>{depsInstalling&&<Loader2 size={13} className="spin"/>} {depsWarning}{deps?.items.filter(d=>d.state==='installing').map(d=>` ${d.label} ${depProgress(d)}`).join('')}</span><div className="edit-actions">{!depsInstalling&&installableDeps(deps).some(d=>d.id!=='pool')&&<Button size="sm" variant="default" onClick={()=>void installMissing()}><Download size={14}/>一键安装缺失项</Button>}<Button size="sm" onClick={configureRuntime}>查看详情</Button></div></div>}
      </div>}
      {page==='home'?<div className="home-workbench">
        <div className="home-sticky-top">
          <div className="toolbar"><div className="search"><Search size={18}/><input ref={search} placeholder="搜索分支、标签或路径…" value={query} onChange={e=>setQuery(e.target.value)} aria-label="搜索工程"/><kbd>Ctrl K</kbd></div>
            {!!settings?.sets.length&&<select aria-label="项目集筛选" value={setFilter} onChange={e=>setSetFilter(e.target.value)}><option value="">所有项目集</option>{settings.sets.map(s=><option key={s.id} value={s.id}>{s.label}</option>)}</select>}
            <Button size="icon" title="对账工程池并刷新全部工程状态" onClick={()=>void guard(()=>refreshAll(true))}><RefreshCw size={17}/></Button></div>
          <div className="section-label"><span>我的工程</span><small>卡片可任意添加；未挂槽的打开时自动分配，本地工程是你自己管理的工作副本目录</small></div>
          <div className="list-controls">
            <div className="group-bar" role="group" aria-label="分组方式"><Layers size={15}/><span>分组</span>{GROUP_KEYS.map(k=><label key={k.id}><input type="checkbox" checked={groupBy.includes(k.id)} onChange={e=>toggleGroup(k.id,e.target.checked)}/>{k.label}</label>)}{groupBy.length>0&&<button className="text-action" onClick={()=>setGroupBy(saveGroupKeys([]))}>不分组</button>}</div>
            <div className="sort-bar" role="group" aria-label="排序方式" title="置顶的工程始终排在最前"><ArrowUpDown size={15}/><span>排序</span>
              <select aria-label="排序字段" value={sort.key} onChange={e=>{const key=e.target.value as SortKey;changeSort({key,dir:defaultSortDir(key)});}}>{SORT_KEYS.map(k=><option key={k.id} value={k.id}>{k.label}</option>)}</select>
              <button className="sort-dir" aria-label={`排序方向：${sortDirLabel(sort)}，点击切换`} title={`点击切换为${sortDirLabel(flipped)}`} onClick={()=>changeSort(flipped)}>{sort.dir==='asc'?<ArrowDownNarrowWide size={14}/>:<ArrowDownWideNarrow size={14}/>}{sortDirLabel(sort)}</button></div>
          </div>
        </div>
        <div className="home-scroll">
          {groupProjects(visible,groupBy,settings?.pools??[],settings?.sets??[]).filter(g=>g.projects.length).map(group=><section key={group.key||'all'} className="project-group" aria-label={group.label?`分组 ${group.label}`:'工程列表'}>
            {group.label&&<div className="group-heading"><h3>{group.parts.map((part,i)=><span key={part.key}>{i>0&&<i>·</i>}<small>{GROUP_KEYS.find(k=>k.id===part.key)?.label}</small>{part.label}</span>)}</h3><span className="group-count">{group.projects.length}</span></div>}
            <div className="project-list"><div className="list-head" aria-hidden="true"><span>工程</span><span>状态</span><span>打开</span><span>操作</span></div>
            {arrangeCopies(group.projects).map(p=><ProjectRow key={p.id} project={p} profiles={settings?.apps??[]} settings={settings} task={live.find(t=>t.projectId===p.id)} latestTask={tasks.find(t=>t.projectId===p.id&&t.action!=='inspect')} deps={deps} capabilities={capabilities} onViewTask={id=>{setSelectedTask(id);setTaskPanel(true)}}
            onRun={(action,body)=>run(p,action,body)} onCopy={text=>void copy(text)} onEdit={()=>openProjectEditor(p.id)}
            onClaimChanged={()=>refresh()}
            onDelete={()=>removeLocal(p)}
            onRetryBorrow={p.copyPending&&p.poolId&&settings?.pools.some(pool=>pool.id===p.poolId&&normalizeRoot(pool.root).toLowerCase()===normalizeRoot(p.poolRoot??'').toLowerCase())?
              ()=>setAdding({mode:'pool',placeNow:true,pinnedSlot:isPinnedSlot(p),poolId:p.poolId,branch:p.branch,name:p.name,linkName:p.linkName,retryCardId:p.id}):undefined}/>)}</div></section>)}
          {!visible.length&&(projects.length?<div className="empty"><FolderOpen size={32}/><h2>没有匹配的工程</h2><p>换个关键词或筛选条件试试。</p></div>
            :<div className="empty"><FolderOpen size={32}/><h2>还没有工程</h2><p>卡片可以任意添加：登记自己管理的 SVN/Git 目录，或为某个池的分支建卡，也可以手动增删。</p>
              <div className="edit-actions">{settings?.pools.length?<Button onClick={()=>void guard(()=>refreshAll(true))}>同步工程池</Button>:<Button onClick={openPools}>登记工程池</Button>}<Button onClick={()=>setAdding({})}><Plus size={14}/>添加工程卡</Button></div></div>)}
        </div>
      </div>
      :page==='logs'?<div className="logs-page-wrap"><ToolLogsView initialRunId={selectedLogId} onSelectConsumed={()=>setSelectedLogId(null)} onOpenSettings={()=>{setEditProjectId(null);setEditFromHome(false);setSettingsSection('logs');setPage('settings');}} onNotice={text=>showNotice(text)} onError={setError} onRerunStarted={id=>setSelectedLogId(id)} activeNode={activeNode} capabilities={capabilities} authRequired={authRequired}/></div>
      :settings&&<SettingsPage key={`${activeNode?.id??'preview'}:${settingsSection}`} initialSection={settingsSection} value={settings} deps={deps} onDeps={depsAction} onSave={value=>guard(async()=>{const result=await api<{problems?:string[]}>('PUT','/api/settings',value);await refresh();showNotice(result?.problems?.length?`设置已保存；工程池同步提示：${result.problems.join('；')}`:'设置已保存');return true;})} onRemoveApp={removeApp} onToolSourceSynced={async()=>{const fresh=await api<Settings>('GET','/api/settings');await refresh();return fresh;}} onError={setError} onNotice={text=>showNotice(text)}
        projects={projects} initialProjectId={editProjectId} onInitialProjectConsumed={()=>setEditProjectId(null)} onSaveProject={saveProject} onRemoveProject={removeProjectRaw} onAddProject={()=>setAdding({})} onCopy={text=>void copy(text)} fromHome={editFromHome} onBackToHome={()=>{setEditFromHome(false);setPage('home');}}
        schedulesView={schedulesView} concurrencyView={concurrencyView} onRunSchedule={id=>guard(async()=>{const receipt=await api<{taskId:string;logId?:string;count?:number}>('POST',`/api/schedules/${encodeURIComponent(id)}/run`,{});await refresh();showNotice((receipt.count??1)>1?`定时任务已提交 ${receipt.count} 个工程流水线，按并发配额并行推进`:'定时任务已受理，可在工具日志实时查看输出',receipt.logId??receipt.taskId);return receipt;})}
        onViewTask={id=>{const found=tasks.find(t=>t.id===id);if(found?.logId){openLog(found.logId);return;}setSelectedTask(id);setTaskPanel(true)}}
        update={update} onUpdate={(command:UpdateCommand)=>void guard(async()=>setUpdate(await updateCall(command)))}
        onChannel={(channel:'dev'|'stable')=>void guard(async()=>{const next=await updateSetChannel(channel);setUpdate(next);setSettings(prev=>prev?{...prev,update:{channel:next.channel}}:prev);showNotice(next.enabled?`已切换到 ${channel} 渠道，请重新检查更新`:`已保存默认更新渠道：${channel}`);})}
        skillsView={skillsView} skillsBusy={skillsBusy} onRefreshSkills={refreshSkills} onSyncSkills={syncSkills} onSaveSkillsConfig={saveSkillsConfig}
        activeNode={activeNode} kernelHealth={kernelHealth} capabilities={capabilities}/>}
    </main>}
    <footer><span className="connection"><i style={authRequired||nodeError?{background:'var(--warning)'}:undefined}/>{activeNode?`${nodeDisplayLabel(activeNode,kernelHealth,authRequired)}${authRequired?'':nodeError?' · 连接异常':kernelHealth?' 已连接':' · 连接中'}`:'浏览器视觉预览'}</span><button onClick={()=>setTaskPanel(true)}>{live.length?<><Loader2 size={14} className="spin"/>{live[0].branch} · {live[0].message}{live.length>1?`（共 ${live.length} 项）`:''}</>:<><CheckCircle2 size={14}/>查看最近任务</>}</button><span>{projects.length} 个工程</span></footer>
    {notice&&<div className="toast" role="status"><CheckCircle2 size={18}/><span>{notice}</span>{noticeLogId&&<button type="button" className="toast-link" onClick={()=>{const id=noticeLogId;setNotice('');setNoticeLogId(null);openLog(id);}}>查看日志</button>}<button aria-label="关闭提示" onClick={()=>{setNotice('');setNoticeLogId(null);}}><X size={14}/></button></div>}
    {adding&&<AddLocalProject initial={adding} onClose={()=>setAdding(null)} onAdd={addLocal} onBorrowed={onBorrowed} pools={settings?.pools??[]} projects={projects}/>}
    {taskPanel&&<div className="overlay" onClick={()=>setTaskPanel(false)}><section className="task-panel" role="dialog" aria-modal="true" aria-label="任务记录" onClick={e=>e.stopPropagation()}><div className="panel-title"><h2>任务记录</h2><Button size="icon" onClick={()=>setTaskPanel(false)} aria-label="关闭任务面板"><X size={18}/></Button></div>
      {concurrencyView&&(concurrencyView.workingTotal>0||concurrencyView.waitingTotal>0)&&<div className="concurrency-bar" aria-label="并发配额实时占用">
        <span className="tool-meta-pill">运行 {concurrencyView.workingTotal}/{concurrencyView.maxWorking}</span>
        {concurrencyView.waitingTotal>0&&<span className="badge queued">排队 {concurrencyView.waitingTotal}</span>}
        {concurrencyView.keys.filter(k=>k.active>0||k.waiting>0).map(k=><span key={k.key} className={`badge ${k.waiting>0?'queued':'working'}`}>{k.key} {k.active}/{k.limit}{k.waiting>0?` · ${k.waiting}排队`:''}</span>)}
      </div>}
      {!tasks.length&&<p className="muted">尚无执行记录。</p>}{tasks.map(t=><details className="task" key={t.id} open={t.id===selectedTask?true:undefined}><summary><span>{t.branch} · {t.toolLabel||taskTitle[t.action]||t.action}</span><span className={`badge ${t.state}`}>{stateName[t.state]??t.state}</span></summary><p>{t.message}</p>{t.retry&&(()=>{const plan=(t.result as {result?:PlacementResult}|undefined)?.result?.placement;return plan&&<div className="inline-menu"><small>{placementText(plan)}</small><Button size="sm" onClick={()=>void guard(async()=>{const receipt=await api<{taskId:string|null}>('POST',t.retry!.route,t.retry!.body);await refresh();if(receipt.taskId)setSelectedTask(receipt.taskId);})}>重试该槽位</Button></div>;})()}<div className="edit-actions">{t.logId&&<Button size="sm" variant="ghost" onClick={()=>openLog(t.logId)}><FileText size={13}/>在工具日志查看</Button>}{active(t)&&(t.state==='queued'||t.cancelable||['prepare','tool','inspect','copy-create','copy-plan','copy-candidates','update'].includes(t.action))&&<Button size="sm" onClick={()=>void guard(async()=>{await api('POST',`/api/tasks/${t.id}/cancel`,{});await refresh()})}>取消任务</Button>}</div><pre>{t.lines.join('\n')||'尚无日志'}</pre></details>)}</section></div>}
  </div>;
}

const taskTitle:Record<string,string>={maintain:'工程池维护','run-app':'独立工具','copy-plan':'放置估算','copy-candidates':'候选分支','copy-create':'分配槽位',finish:'归还槽位','set-link':'更新入口链接','set-pin':'切换独占策略','release-card':'归还槽位'};

function arrangeCopies(projects:Project[]):Project[] {
  const key=(p:Project)=>`${p.poolRoot}\n${p.branch}`;
  const isSecondary=(p:Project)=>!isSelfManaged(p)&&(p.origin==='copy'||Boolean(p.copyId));
  const primary=projects.filter(p=>!isSecondary(p));
  const attached=new Set(primary.filter(p=>!isSelfManaged(p)).map(key));
  const secondary=projects.filter(isSecondary);
  return [...primary.flatMap(p=>!isSelfManaged(p)?[p,...secondary.filter(c=>key(c)===key(p))]:[p]),...secondary.filter(c=>!attached.has(key(c)))];
}

function ProjectMoreToolsMenu({
  ids, profiles, project, busy, usable, stateText, activeTaskId, activeTaskToolId, runningTools, trackedActive,
  onViewTask, onOnceGuard, onTrigger,
}:{
  ids:string[];profiles:Profile[];project:Project;busy:boolean;usable:boolean;stateText:string;
  activeTaskId:string;activeTaskToolId:string;runningTools:string[];trackedActive:string[];
  onViewTask:(id:string)=>void;onOnceGuard:(id:string)=>void;onTrigger:(id:string)=>void;
}) {
  const [open,setOpen]=useState(false);
  const [search,setSearch]=useState('');
  const inputRef=useRef<HTMLInputElement>(null);

  const anyRunning=ids.some(id=>runningTools.includes(id));
  const tokens=search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered=ids.filter(id=>{
    if(!tokens.length)return true;
    const prof=profiles.find(a=>a.id===id);
    const hay=`${id} ${prof?.label??''} ${toolCategoryLabel(prof?.category)} ${isChain(prof)?'工具链 chain':''}`.toLowerCase();
    return tokens.every(t=>hay.includes(t));
  });

  const groups=useMemo(()=>{
    const chains:string[]=[];
    const buckets=new Map<string,string[]>();
    for(const id of filtered){
      const prof=profiles.find(a=>a.id===id);
      if(isChain(prof)){chains.push(id);continue;}
      const cat=toolCategory(prof);
      if(!buckets.has(cat))buckets.set(cat,[]);
      buckets.get(cat)!.push(id);
    }
    const orderedKeys=[...[...buckets.keys()].filter(k=>k!=='general').sort(),...(buckets.has('general')?['general']:[])];
    return [
      ...(chains.length?[{key:'chain',label:'工具链',items:chains}]:[]),
      ...orderedKeys.map(key=>({key,label:toolCategoryLabel(key),items:buckets.get(key)!})),
    ];
  },[filtered,profiles]);

  const runItem=(id:string)=>{
    const profile=profiles.find(a=>a.id===id);
    const issue=project.copyPending?'任务副本尚未就绪':appIssue(project,profile);
    const isTaskRunning=busy&&!!activeTaskToolId&&activeTaskToolId===id;
    const unavailable=isTaskRunning?false:(busy||!!issue||!usable);
    if(unavailable)return;
    const blocker=profile?.once?profiles.find(a=>trackedActive.includes(a.id)&&(a.id===id||mutexOverlaps(profile.mutex,a.mutex))):undefined;
    const onceGuard=!!blocker&&!unavailable&&!isTaskRunning;
    setOpen(false);
    if(isTaskRunning&&activeTaskId){onViewTask(activeTaskId);return;}
    if(onceGuard){onOnceGuard(id);return;}
    onTrigger(id);
  };

  return <Popover.Root open={open} onOpenChange={next=>{if(next)setSearch('');setOpen(next);}}>
    <Popover.Trigger
      render={<Button
        size="sm"
        variant="outline"
        className={anyRunning?'once-running':undefined}
        aria-haspopup="menu"
        title={`查看 ${ids.length} 个工程工具与工具链`}
      />}
    >
      {anyRunning&&<Loader2 size={13} className="spin"/>}
      工具 +{ids.length}
      <ChevronDown size={13}/>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner
        className="more-tools-positioner"
        side="bottom"
        align="start"
        sideOffset={6}
        collisionPadding={12}
      >
        <Popover.Popup
          className="more-tools-menu"
          role="menu"
          aria-label="工程工具与工具链"
          initialFocus={inputRef}
        >
          <div className="more-tools-search">
            <Search size={13}/>
            <input
              ref={inputRef}
              value={search}
              placeholder="搜索工具或工具链…"
              onChange={e=>setSearch(e.target.value)}
              onKeyDown={e=>{
                if(e.key==='Enter'){
                  const first=groups.flatMap(g=>g.items)[0];
                  if(first){e.preventDefault();runItem(first);}
                }
              }}
            />
          </div>
          <div className="more-tools-list">
            {groups.length===0&&<div className="more-tools-empty">没有匹配的工具</div>}
            {groups.map(group=><div key={group.key} className="more-tools-group">
              <div className="more-tools-heading">{group.label}</div>
              {group.items.map(id=>{
                const profile=profiles.find(a=>a.id===id);
                const issue=project.copyPending?'任务副本尚未就绪':appIssue(project,profile);
                const isTaskRunning=busy&&!!activeTaskToolId&&activeTaskToolId===id;
                const running=runningTools.includes(id);
                const unavailable=isTaskRunning?false:(busy||!!issue||!usable);
                const hasParams=hasInteractiveParams(profile);
                const label=profile?.label??id;
                return <button
                  key={id}
                  type="button"
                  role="menuitem"
                  className={`more-tools-item${running?' running':''}`}
                  disabled={unavailable}
                  title={issue||(busy?stateText:(profile?.description||`运行 ${label}`))}
                  onClick={()=>runItem(id)}
                >
                  <span className="more-tools-item-name">
                    {running&&<Loader2 size={12} className="spin"/>}
                    {label}
                    {hasParams&&<span className="param-dot" aria-hidden="true">…</span>}
                  </span>
                  <span className="more-tools-item-meta">{isChain(profile)?'链':id}</span>
                </button>;
              })}
            </div>)}
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

export function ProjectRow({project:p,profiles,settings,task,latestTask,deps,capabilities=DEFAULT_DESKTOP_CAPABILITIES,onViewTask,onRun,onCopy,onEdit,onClaimChanged,onDelete,onRetryBorrow}:{project:Project;profiles:Profile[];settings?:Settings|null;task?:Task;latestTask?:Task;deps?:DepsView|null;capabilities?:NodeCapabilities;onViewTask:(id:string)=>void;onRun:(action:string,body?:unknown)=>Promise<unknown>;onCopy:(t:string)=>void;onEdit?:()=>void;onClaimChanged?:()=>Promise<unknown>;onDelete?:()=>Promise<unknown>;onRetryBorrow?:()=>void}) {
  const [confirmRelease,setConfirmRelease]=useState(false),[details,setDetails]=useState(false),[confirmDelete,setConfirmDelete]=useState(false),[confirmOnce,setConfirmOnce]=useState(''),[paramPromptId,setParamPromptId]=useState('');
  const [claimPanel,setClaimPanel]=useState<'claim'|'update'|'unclaim'|''>(''),[claimSummary,setClaimSummary]=useState(''),[claimDetail,setClaimDetail]=useState(''),[claimRef,setClaimRef]=useState(''),[claimOwner,setClaimOwner]=useState(''),[claimTone,setClaimTone]=useState<'warn'|'info'|'ok'|'error'>('warn'),[claimForce,setClaimForce]=useState(false),[claimSaving,setClaimSaving]=useState(false),[claimError,setClaimError]=useState('');
  const local=isSelfManaged(p),git=isGit(p),vcs=projectVcs(p),pooled=!local,pinnedSlot=isPinnedSlot(p),title=projectLabel(p);
  const activeClaim=p.claim?.summary?p.claim:null;
  const openClaimForm=(mode:'claim'|'update')=>{
    setClaimError('');
    setClaimForce(false);
    if(mode==='update'&&activeClaim){
      setClaimSummary(activeClaim.summary);
      setClaimDetail(activeClaim.detail??'');
      setClaimRef(activeClaim.ref??'');
      setClaimOwner(activeClaim.owner??'');
      const t=activeClaim.tone;
      setClaimTone(t==='info'||t==='ok'||t==='error'?t:'warn');
    }else{
      setClaimSummary('');setClaimDetail('');setClaimRef('');setClaimOwner('');setClaimTone('warn');
    }
    setClaimPanel(mode);
  };
  const submitClaim=async()=>{
    setClaimSaving(true);setClaimError('');
    try{
      if(claimPanel==='claim'){
        await api('POST',`/api/projects/${p.id}/claim`,{
          summary:claimSummary.trim(),
          ...(claimDetail.trim()?{detail:claimDetail.trim()}:{}),
          ...(claimRef.trim()?{ref:claimRef.trim()}:{}),
          ...(claimOwner.trim()?{owner:claimOwner.trim()}:{}),
          tone:claimTone,
          ...(claimForce?{force:true}:{}),
        });
      }else if(claimPanel==='update'){
        await api('PATCH',`/api/projects/${p.id}/claim`,{
          summary:claimSummary.trim(),
          detail:claimDetail.trim(),
          ref:claimRef.trim(),
          owner:claimOwner.trim(),
          tone:claimTone,
        });
      }else if(claimPanel==='unclaim'){
        await api('POST',`/api/projects/${p.id}/unclaim`,claimForce?{force:true}:{});
      }
      await onClaimChanged?.();
      setClaimPanel('');
      setClaimForce(false);
    }catch(e){setClaimError(String(e));}finally{setClaimSaving(false);}
  };
  const [submitting,setSubmitting]=useState(false),[actionError,setActionError]=useState(''),[processes,setProcesses]=useState(false);
  const runAction=async(action:string,body?:unknown)=>{if(submitting||task)return false;setActionError('');setSubmitting(true);try{await onRun(action,body);return true;}catch(error){setActionError(String(error));return false;}finally{setSubmitting(false);}};
  const info=p.inspection;
  const fallbackPoolLink=pooled&&p.poolRoot?`${p.poolRoot}/work/${branchDirName(effectiveLinkName(p))}`:'';
  const path=info.path??(local?p.root??'':fallbackPoolLink);
  const physicalPath=info.physicalPath??'';
  const ready=info.state==='ready';
  const rootBranch=info.branch||p.branch||'';
  const subRepos=info.subRepos??[];
  const metaEntries=Object.entries(p.meta??{});
  const activity=p.activity;
  const caps=p.capabilities;
  const activeTaskId=task?.id??activity?.task?.id??'';
  const activeTaskToolId=task?.toolId??activity?.task?.toolId??'';
  const activeTaskToolLabel=task?.toolLabel??activity?.task?.toolLabel??'';
  const busy=!!task||submitting||!!activity?.busy;
  // 未挂槽的池化工程打开或打开目录时由工程池自动分配槽位；本地工程刷新通过才可用。
  const unmounted=pooled&&info.state==='unmounted',usable=(ready&&!p.copyPending)||(unmounted&&!p.copyPending),badge=holdBadge(p),locked=!!(badge?.on||info.held);
  const trackedActive=activity?.trackedAppIds??p.occupancy?.appIds??[];
  const runningTools=Array.from(new Set([...(activity?.runningToolIds??trackedActive),...(busy&&activeTaskToolId?[activeTaskToolId]:[])]));
  const showOccupancy=activity?activity.showOccupancyBadge:!(local&&busy&&!p.occupancy&&!info.held);
  const hiddenIds=new Set(profiles.filter(a=>isProvider(a)||isInternal(a)).map(a=>a.id));
  const effectiveButtons=(p.effectiveButtons??p.buttons).filter(id=>!hiddenIds.has(id));
  const triggerApp=(id:string)=>{const profile=profiles.find(a=>a.id===id);if(hasInteractiveParams(profile)){setParamPromptId(id);return;}void runAction('open',{appId:id});};
  const fallbackBusyText=task?(activeTaskToolLabel&&(!task.message||task.message==='正在执行'||task.message==='等待执行')?`正在执行 · ${activeTaskToolLabel}`:task.message):'正在提交请求';
  const stateText=busy?(activity?.displayState||fallbackBusyText):(stateName[info.state]??'待刷新');
  const appButton=(id:string)=>{const profile=profiles.find(a=>a.id===id);const issue=p.copyPending?'独立槽位尚未就绪':appIssue(p,profile);
    const isTaskRunning=busy&&!!activeTaskToolId&&activeTaskToolId===id;
    const running=runningTools.includes(id);
    const unavailable=isTaskRunning?false:(busy||!!issue||!usable);
    // once 只管再次启动时的二次确认：同互斥组里有工具仍在运行时也需要确认。
    const blocker=profile?.once?profiles.find(a=>trackedActive.includes(a.id)&&(a.id===id||mutexOverlaps(profile.mutex,a.mutex))):undefined;
    const onceGuard=!!blocker&&!unavailable&&!isTaskRunning;
    const hasParams=hasInteractiveParams(profile);
    const label=profile?.label??id;
    const buttonTitle=isTaskRunning
      ?`${label} 正在执行（点击查看实时日志）`
      :(issue||(busy?stateText:running?`${label} 正在运行（占用跟踪）`:`用 ${label} 打开 ${title}${unmounted?'（自动分配槽位）':''}${hasParams?'（选择参数）':''}`));
    return <Button key={id} size="sm" disabled={unavailable} className={running?'once-running':undefined} title={buttonTitle} onClick={()=>{if(isTaskRunning&&activeTaskId){onViewTask(activeTaskId);return;}if(onceGuard){setConfirmOnce(id);return;}triggerApp(id);}}>{running&&<Loader2 size={13} className="spin"/>}{label}{hasParams&&<span className="param-dot" aria-hidden="true">…</span>}</Button>};
  const isGuiApp=(id:string)=>{
    const profile=profiles.find(a=>a.id===id);
    return !!profile&&!isChain(profile)&&effectiveRunMode(profile)==='detach';
  };
  const ide=effectiveButtons.filter(id=>isGuiApp(id)&&toolCategory(profiles.find(a=>a.id===id))==='general');
  const otherGui=effectiveButtons.filter(id=>isGuiApp(id)&&toolCategory(profiles.find(a=>a.id===id))!=='general');
  const nonGui=effectiveButtons.filter(id=>!isGuiApp(id));
  const { directTools, overflowTools } = useMemo(()=>{
    // 极简卡片（无界面程序且仅挂接 1~2 个工具）直接平铺，避免无意义折叠。
    if(ide.length===0&&otherGui.length===0&&nonGui.length<=2)return {directTools:nonGui,overflowTools:[] as string[]};
    const direct:string[]=[...otherGui], overflow:string[]=[];
    for(const id of nonGui){
      if(runningTools.includes(id))direct.push(id);
      else overflow.push(id);
    }
    if(overflow.length<=1)return {directTools:[...direct,...overflow],overflowTools:[] as string[]};
    return {directTools:direct,overflowTools:overflow};
  },[ide.length,otherGui,nonGui,runningTools]);
  const taskFailed=!!latestTask&&['failed','interrupted'].includes(latestTask.state);
  const lockConflict=taskLockConflict(latestTask);
  const failedStepIndex=taskFailedStepIndex(latestTask);
  const [conflictMode,setConflictMode]=useState(false);
  const paramProfile=paramPromptId?profiles.find(a=>a.id===paramPromptId):undefined;
  const canUpdate=caps?caps.canUpdate:(ready&&!local&&!(pinnedSlot?(p.copyPending||p.occupancy?.state==='active'):locked));
  const canPrepare=caps?caps.canPrepare:(!ready&&pooled);
  const canRelease=caps?caps.canRelease:(pooled&&!pinnedSlot);
  const canRemove=caps?caps.canRemove:!!onDelete;

  return <article className={`project-row${pinnedSlot?' pinned-slot':''}${p.pinned?' pinned':''}${busy?' busy':''}`} aria-label={title}>
    <div className="row-main">
      <div className="cell cell-id">
        <div className="row-title"><GitBranch size={15}/><h2 title={local?p.root:p.branch}>{title}</h2>{p.pinned&&<span className="pin-mark" title="已置顶"><Pin size={12}/></span>}
          <span className={`badge origin ${git?'git':local?'local':'pool'}`} title={git?'直连目录（Git 仓库）：自动读取分支与 remote，不经过工程池':local?'直连目录：你自己管理的本机目录，Launcher 不挂槽、不收工':'池化：由工程池管理槽位，支持一键切分支与同分支多开'}>{git?'直连 · Git':local?'直连':'池化'}</span>
          {pooled&&pinnedSlot&&<span className="badge origin pinned-slot" title="固定独占槽位：不自动收工、不被工程池抢槽、定时任务默认跳过；可在编辑中切回弹性共享">独占槽位</span>}
          {p.tags.map(tag=><span key={tag} className="tag">{tag}</span>)}</div>
        {(rootBranch||subRepos.length>0||metaEntries.length>0||activeClaim||p.claimable)&&<div className="repo-badges">
          {rootBranch&&<span className={`repo-pill vcs-${vcs}`} title={vcs==='git'?`Git 分支：${rootBranch}${info.commit?` (${info.commit})`:''}${info.gitUrl?`\n${info.gitUrl}`:''}`:vcs==='svn'?`SVN 分支：${rootBranch}${typeof info.revision==='number'?` (r${info.revision})`:''}${info.svnUrl?`\n${info.svnUrl}`:''}`:`分支：${rootBranch}`}><b>{vcs==='git'?'Git':vcs==='svn'?'SVN':'分支'}</b><code>{rootBranch}</code></span>}
          {subRepos.map(sr=>{const subOk=sr.state==='ready'||sr.state==='ok';return <span key={`${sr.path}:${sr.label}`} className={`repo-pill subrepo${subOk?'':' missing'}`} title={`子仓库 ${sr.label} (${sr.path})\n类型：${sr.vcs}${sr.branch?`\n分支：${sr.branch}`:''}${sr.commit?`\n提交：${sr.commit}`:''}${sr.url?`\n地址：${sr.url}`:''}`}><b>{sr.label}</b><code>{sr.branch||(sr.state==='missing'?'未检出':'未知')}</code></span>;})}
          {activeClaim&&<span className={`meta-pill claim-pill tone-${activeClaim.tone||'warn'}`} title={activeClaim.updatedAt?`更新时间：${new Date(activeClaim.updatedAt*1000).toLocaleString()}`:undefined}><b>占位</b><span>{activeClaim.summary}{activeClaim.owner?` · ${activeClaim.owner}`:''}</span></span>}
          {!activeClaim&&p.claimable&&<span className="meta-pill claim-pill tone-ok" title="已开启可认领席位，当前空闲"><b>席位</b><span>空闲</span></span>}
          {metaEntries.map(([k,m])=><span key={k} className={`meta-pill tone-${m.tone||'info'}`} title={m.updatedAt?`更新时间：${new Date(m.updatedAt*1000).toLocaleString()}`:undefined}><b>{m.label||k}</b><span>{m.value}</span></span>)}
        </div>}
        {activeClaim&&(activeClaim.detail||activeClaim.ref)&&<div className="claim-detail-line">
          {activeClaim.detail&&<span>{activeClaim.detail}</span>}
          {activeClaim.ref&&(/^https?:\/\//i.test(activeClaim.ref)
            ?<a href={activeClaim.ref} target="_blank" rel="noreferrer" title={activeClaim.ref}>{activeClaim.ref}</a>
            :<code>{activeClaim.ref}</code>)}
        </div>}
        <div className="path-lines">
          {path&&<div className="path-line"><span title={path}>{path}</span>{pooled&&physicalPath&&<span className="path-kind">入口</span>}<button title={local?'复制目录路径':pooled&&physicalPath?'复制稳定路径（链接入口）':'复制稳定路径'} aria-label={local?'复制目录路径':pooled&&physicalPath?'复制稳定路径（链接入口）':'复制稳定路径'} onClick={()=>onCopy(path)}><Copy size={13}/></button></div>}
          {pooled&&physicalPath&&<div className="path-line"><span title={physicalPath}>{physicalPath}</span><span className="path-kind">物理</span><button title="复制物理路径（槽位目录）" aria-label="复制物理路径（槽位目录）" onClick={()=>onCopy(physicalPath)}><Copy size={13}/></button></div>}
        </div>
        {p.note&&p.note.trim()&&<div className="card-note" title={p.note}>{p.note}</div>}
      </div>
      <div className="cell cell-status">
        <div className="status-line"><span className={`badge ${busy?'working':info.state}`} title={stateText}>{busy?<Loader2 size={11} className="spin"/>:<span className="status-dot"/>}<span className="badge-text">{stateText}</span></span>
          {badge&&showOccupancy&&<span className={`hold${badge.on?' on':''}`} title={badge.title}>{badge.on&&<ShieldCheck size={12}/>}{badge.text}</span>}
          {!ready&&pooled&&canPrepare&&<Button size="sm" className="row-prep h-6 px-2 text-[11px]" disabled={busy} title={unmounted?(pinnedSlot?'提前分配独占槽位并锁定；不准备也能直接打开':'提前分配槽位并按池默认时长保留；不准备也能直接打开'):undefined} onClick={()=>void runAction('prepare')}>{unmounted?'提前挂槽':'准备此分支'}</Button>}</div>
        {p.issue&&<div className="row-note warn" role="status"><AlertTriangle size={12}/><span>{p.issue}</span></div>}
        {unmounted&&!busy&&<div className="row-note" title={info.reason}><span>{info.reason??'未挂槽（维护时补齐，也可按需分配）'}</span></div>}

        {pooled&&info.dirty===true&&<div className="row-note warn" role="status"><AlertTriangle size={12}/><span>主副本有 SVN 本地改动，维护时按池规则处理</span></div>}
        {pooled&&Object.entries(info.holds??{}).filter(([id,h])=>{if(!id.startsWith('filauncher-agent:'))return false;if(h?.expiresAt){const ts=Date.parse(h.expiresAt);if(Number.isFinite(ts)&&ts<=Date.now())return false;}return true;}).map(([holdId,h])=>{
          const holder=holdId.slice('filauncher-agent:'.length);
          const modeText=h?.mode==='attach'?'协作附着':'独占';
          const remainMin=h?.expiresAt?Math.max(1,Math.ceil((Date.parse(h.expiresAt)-Date.now())/60_000)):null;
          return <div key={holdId} className="row-note warn" role="status"><ShieldCheck size={12}/><span>Agent 占用 · {h?.label||holder}（{modeText}{remainMin!==null?` · 约剩 ${remainMin} 分钟`:h?.pid?` · PID ${h.pid}`:''}）</span><button type="button" className="text-action" disabled={submitting} onClick={async()=>{setActionError('');setSubmitting(true);try{await api('POST',`/api/projects/${p.id}/unhold`,{holdId});await onRun('inspect');}catch(e){setActionError(String(e));}finally{setSubmitting(false);}}}>收回</button></div>;
        })}
        {p.occupancy?.message&&<div className="row-note warn" title={p.occupancy.message}><AlertTriangle size={12}/><span>{p.occupancy.message}</span></div>}
        {pooled&&(pinnedSlot||p.copyId)&&info.slotId&&<div className="row-note"><span>槽位 {info.slotId}{pinnedSlot?' · 固定独占（定时任务自动跳过）':' · 独立槽位'}{p.createdAt?` · ${new Date(p.createdAt*1000).toLocaleString()}`:''}</span></div>}
        {pooled&&info.linkDrift&&info.expectedLinkName&&<div className="row-note warn" role="status"><AlertTriangle size={12}/><span>入口软链尚未同步（期望 work/{info.expectedLinkName}），关闭占用后点「刷新」或编辑保存即可对齐</span></div>}
        {!busy&&info.state==='blocked'&&info.reason&&<div className="row-note warn" title={info.reason}><span>{info.reason}</span></div>}
        {!busy&&latestTask&&<div className={`row-task ${latestTask.state}`} role={taskFailed?'alert':'status'}><strong>最近操作 · {stateName[latestTask.state]??latestTask.state}</strong><button className="text-action" aria-label="查看任务详情" onClick={()=>onViewTask(latestTask.id)}>查看</button>{lockConflict&&<button className="text-action" aria-label="处理文件锁冲突" onClick={()=>{setConflictMode(true);setProcesses(true);}}>处理锁冲突</button>}<span title={latestTask.message}>{latestTask.message}</span></div>}
      </div>
      <div className="cell cell-open">{ide.map(appButton)}{ide.length>0&&(directTools.length>0||overflowTools.length>0)&&<span className="cell-divider" aria-hidden="true"/>}{directTools.map(appButton)}{overflowTools.length>0&&<ProjectMoreToolsMenu ids={overflowTools} profiles={profiles} project={p} busy={busy} usable={usable} stateText={stateText} activeTaskId={activeTaskId} activeTaskToolId={activeTaskToolId} runningTools={runningTools} trackedActive={trackedActive} onViewTask={onViewTask} onOnceGuard={setConfirmOnce} onTrigger={triggerApp}/>}
        <Button size="sm" disabled={!usable||busy||!capabilities.openDirectory} title={!capabilities.openDirectory?'当前无头/远程节点不支持打开本地文件管理器':unmounted?'打开工作副本目录（自动分配槽位）':'打开工作副本目录'} onClick={()=>void runAction('directory')}><FolderOpen size={14}/>目录</Button></div>
      <div className="cell cell-ops">
        <div className="text-actions"><button className="text-action" disabled={busy} title="刷新目录、分支、VCS 地址与槽位占用状态" onClick={()=>void runAction('inspect')}>刷新</button>{ready&&!local&&<button className="text-action" disabled={busy||!canUpdate} title={locked&&!pinnedSlot?'受保护或被占用时池不更新，收工后再试':'从 SVN 更新这个分支的工作副本'} onClick={()=>void runAction('update')}>更新</button>}{!activeClaim&&p.claimable&&<button className="text-action" disabled={busy} title="为此席位登记占位描述" onClick={()=>openClaimForm('claim')}>占位</button>}{activeClaim&&<button className="text-action" disabled={busy} title="更新当前占位描述" onClick={()=>openClaimForm('update')}>改占位</button>}{activeClaim&&<button className="text-action" disabled={busy} title="清除当前占位描述（保留槽位与持久锁）" onClick={()=>{setClaimError('');setClaimForce(false);setClaimPanel('unclaim');}}>释占位</button>}<button className="text-action" disabled={busy} onClick={()=>setDetails(!details)}>详情</button><button className="text-action" disabled={busy} title="列出这张卡当前关联的进程与目录外部占锁进程，勾选后可强杀" onClick={()=>{setConflictMode(false);setProcesses(true);}}>关联进程</button>{!local&&canRelease&&<button className="text-action" disabled={busy} title="立即解除 Launcher 的保护和租约；不收工时，空闲超过宽限期也会自动收工" onClick={()=>setConfirmRelease(true)}>收工释放</button>}{onRetryBorrow&&p.copyPending&&<button className="text-action" disabled={busy} onClick={onRetryBorrow}>重试分配</button>}{onDelete&&canRemove&&<button className="text-action danger" disabled={busy} aria-label={`移除 ${title}`} title={local?'只从列表移除，不删除目录':pinnedSlot?'移除卡片并解除独占保护、清理专属入口软链（槽位工作副本留池复用）':'只从列表移除卡片，不删除槽位或目录'} onClick={()=>setConfirmDelete(true)}>移除</button>}</div>
        <Button variant="ghost" size="icon" className="h-8 w-8" title="编辑卡片" aria-label={`编辑 ${title}`} onClick={()=>onEdit?.()}><Pencil size={14}/></Button></div>
    </div>
    {(actionError||confirmDelete||details||confirmRelease||confirmOnce||claimPanel)&&<div className="row-extra">
      <ErrorText text={actionError}/>
      {claimPanel==='unclaim'&&<div className="inline-menu release-confirm">
        <strong>释放当前占位？</strong>
        <small>清除占位描述「{activeClaim?.summary}」，保留卡片、槽位、持久锁与永久备注；默认检查工作副本是否干净。</small>
        <ErrorText text={claimError}/>
        {claimError&&<label className="check-row"><input type="checkbox" checked={claimForce} onChange={e=>setClaimForce(e.target.checked)}/>忽略未提交改动强制继续</label>}
        <div><Button size="sm" disabled={claimSaving} onClick={()=>void submitClaim()}>{claimSaving?<Loader2 size={13} className="spin"/>:<Check size={13}/>}确认释占位</Button><Button size="sm" variant="ghost" disabled={claimSaving} onClick={()=>{setClaimError('');setClaimPanel('');}}>取消</Button></div>
      </div>}
      {(claimPanel==='claim'||claimPanel==='update')&&<form className="inline-menu claim-form" onSubmit={e=>{e.preventDefault();void submitClaim();}}>
        <strong>{claimPanel==='claim'?'登记占位描述':'修改占位描述'}</strong>
        <ErrorText text={claimError}/>
        <div className="claim-form-grid">
          <Field label="占位说明（必填）"><input value={claimSummary} required maxLength={200} disabled={claimSaving} placeholder="例如：回归测试 / 分支联调 / 待排查问题" onChange={e=>setClaimSummary(e.target.value)}/></Field>
          <Field label="占有人（可选）"><input value={claimOwner} maxLength={120} disabled={claimSaving} placeholder="姓名或 Agent 标识" onChange={e=>setClaimOwner(e.target.value)}/></Field>
          <Field label="语气"><select value={claimTone} disabled={claimSaving} onChange={e=>setClaimTone(e.target.value as 'warn'|'info'|'ok'|'error')}><option value="warn">警告（占用中）</option><option value="info">信息</option><option value="ok">成功</option><option value="error">阻塞/错误</option></select></Field>
          <Field label="关联引用 / 链接（可选）"><input value={claimRef} maxLength={500} disabled={claimSaving} placeholder="工单号、PR 或 https:// 链接" onChange={e=>setClaimRef(e.target.value)}/></Field>
          <Field label="补充说明（可选）"><input value={claimDetail} maxLength={2000} disabled={claimSaving} placeholder="当前进度或注意事项" onChange={e=>setClaimDetail(e.target.value)}/></Field>
        </div>
        {claimPanel==='claim'&&claimError&&<label className="check-row"><input type="checkbox" checked={claimForce} onChange={e=>setClaimForce(e.target.checked)}/>忽略未提交改动强制继续</label>}
        <div className="edit-actions"><Button size="sm" variant="default" type="submit" disabled={claimSaving||!claimSummary.trim()}>{claimSaving?<Loader2 size={13} className="spin"/>:<Check size={13}/>}{claimPanel==='claim'?'确认占位':'保存占位'}</Button><Button size="sm" type="button" variant="ghost" disabled={claimSaving} onClick={()=>{setClaimError('');setClaimPanel('');}}>取消</Button></div>
      </form>}
      {confirmDelete&&<div className="inline-menu release-confirm"><strong>移除这张卡片？</strong><small>{pooled&&pinnedSlot?'从 Launcher 列表移除卡片，并自动解除独占保护锁与清理专属入口软链；槽位工作副本目录原地留在工程池中供后续复用（请先关闭占用此目录的 IDE 或工具）。':'只从 Launcher 列表移除，不会删除目录、槽位或 SVN 内容；以后可以重新添加。'}</small><div><Button size="sm" onClick={async()=>{const result=await onDelete?.();if(result!==undefined)setConfirmDelete(false)}}><Trash2 size={13}/>确认移除</Button><Button size="sm" variant="ghost" onClick={()=>setConfirmDelete(false)}>取消</Button></div></div>}
{confirmOnce&&<div className="inline-menu release-confirm"><strong>{profiles.find(a=>a.id===confirmOnce)?.label??confirmOnce} 尚未结束</strong><small>{(()=>{const target=profiles.find(a=>a.id===confirmOnce);const active=p.occupancy?.appIds??[];const blocker=profiles.find(a=>active.includes(a.id)&&(a.id===confirmOnce||mutexOverlaps(target?.mutex,a.mutex)));if(blocker&&blocker.id!==confirmOnce){const shared=mutexKeys(target?.mutex).filter(k=>mutexKeys(blocker.mutex).includes(k));return `本卡上同互斥组「${shared.join('、')||'（未命名）'}」的「${blocker.label??blocker.id}」仍在运行（实时观测仍检测到它为打开状态），进程结束或收工后按钮会自动恢复。确认要强行执行吗？`;}return '实时观测仍检测到这个工具处于打开状态，进程结束或收工后按钮会自动恢复。确认要强行再执行一次吗？';})()}</small><div><Button size="sm" onClick={async()=>{const id=confirmOnce;const target=profiles.find(a=>a.id===id);if(hasInteractiveParams(target)){setConfirmOnce('');setParamPromptId(id);return;}if(await runAction('open',{appId:id}))setConfirmOnce('');}}>确认强行执行</Button><Button size="sm" variant="ghost" onClick={()=>setConfirmOnce('')}>取消</Button></div></div>}
      {details&&<div className="inline-menu"><small>卡片 ID：{p.id}</small><small>物理目录：{info.physicalPath??(unmounted?'未挂槽':'尚未刷新')}</small>{pooled&&<small>槽位策略：{pinnedSlot?'固定独占（不自动收工 · 跳过定时任务）':'弹性共享（空闲自动收工 · 参与定时任务）'}{p.copyId?` · 实例 ${p.copyId}`:''}</small>}{git&&info.gitUrl&&<small>Git Remote：{info.gitUrl}{info.gitOwner?` · 作者 ${info.gitOwner}`:''}{info.gitRepo?` · 仓库 ${info.gitRepo}`:''}</small>}{local&&typeof info.revision==='number'&&<small>工作副本版本：r{info.revision}（Launcher 不更新直连目录）</small>}{subRepos.length>0&&<small>子仓库：{subRepos.map(sr=>`${sr.label}(${sr.path})=${sr.branch||sr.state}`).join(' · ')}</small>}{badge&&<small>占用：{badge.text} · {badge.title}</small>}<small>工程就绪不代表 IDE 已加载；工具名称与最近工程身份仍需实机验收。</small></div>}
      {confirmRelease&&<div className="inline-menu release-confirm"><strong>确认收工</strong><small>请先关闭这个工程的 IDE 和工具。确认后解除 Launcher 为它建立的保护和租约，不关闭应用；其他工具的租约保留，仍检测到占用进程时会拒绝。不手动收工的话，空闲超过宽限期也会自动收工。</small><div><Button size="sm" onClick={async()=>{if(await runAction('release',{confirmedClosed:true}))setConfirmRelease(false)}}>已关闭应用，释放</Button><Button size="sm" variant="ghost" onClick={()=>setConfirmRelease(false)}>取消</Button></div></div>}
    </div>}
      {processes&&<ProcessManager project={p} conflict={conflictMode?lockConflict:null} taskId={conflictMode?latestTask?.id:undefined} canRetry={conflictMode&&Boolean(latestTask?.rerun)} failedStepIndex={conflictMode?failedStepIndex:null} onClose={()=>{setProcesses(false);setConflictMode(false);}} onChanged={()=>void runAction('inspect')} onRetried={tid=>{if(tid)onViewTask(tid);}}/>}
      {paramProfile&&<ParamPromptDialog project={p} profile={paramProfile} settings={settings} deps={deps} onClose={()=>setParamPromptId('')} onSubmit={paramValues=>runAction('open',{appId:paramProfile.id,paramValues})}/>}
  </article>;
}

type LocalInput={root?:string;name?:string;linkName?:string;note?:string;poolId?:string;branch?:string;pinnedSlot?:boolean;claimable?:boolean;revision?:number;placeNow?:boolean;approvedSlot?:string;approvedPath?:string};
export type AddCardInitial={mode?:'direct'|'pool';placeNow?:boolean;pinnedSlot?:boolean;claimable?:boolean;poolId?:string;branch?:string;name?:string;linkName?:string;retryCardId?:string};
const PLACEMENT_MODE_META:Record<'hit'|'switch'|'create',{label:string;tone:'hit'|'switch'|'create'}>={
  hit:{label:'直接命中',tone:'hit'},
  switch:{label:'复用切换',tone:'switch'},
  create:{label:'新建槽位',tone:'create'},
};
export function AddLocalProject({initial,onClose,onAdd,onBorrowed,pools,projects=[]}:{initial?:AddCardInitial;onClose:()=>void;onAdd:(body:LocalInput)=>Promise<void>;onBorrowed?:(receipt:CopyReceipt)=>void;pools:Pool[];projects?:Project[]}) {
  const retryAlloc=Boolean(initial?.placeNow&&initial?.name);
  const [mode,setMode]=useState<'direct'|'pool'>(()=>pools.length>0?(initial?.mode??'pool'):'direct');
  const [root,setRoot]=useState(''),[name,setName]=useState(initial?.name??''),[note,setNote]=useState(''),[saving,setSaving]=useState(false),[error,setError]=useState('');
  const [linkName,setLinkName]=useState(initial?.linkName??''),[linkTouched,setLinkTouched]=useState(Boolean(initial?.linkName));
  const [poolId,setPoolId]=useState(initial?.poolId??pools[0]?.id??''),[branch,setBranch]=useState(initial?.branch??''),[revision,setRevision]=useState('');
  const [pinnedSlot,setPinnedSlot]=useState(Boolean(initial?.pinnedSlot));
  const [pinTouched,setPinTouched]=useState(initial?.pinnedSlot!==undefined);
  const [claimable,setClaimable]=useState(Boolean(initial?.claimable));
  const [placeNow,setPlaceNow]=useState(Boolean(initial?.placeNow));
  const [choices,setChoices]=useState<{value:string;hint?:string}[]>([]),[loadingChoices,setLoadingChoices]=useState(false);
  const [plan,setPlan]=useState<Placement|null>(null),[chosenSlot,setChosenSlot]=useState('');
  const [planLoading,setPlanLoading]=useState(false),[planError,setPlanError]=useState(''),[planRefreshNonce,setPlanRefreshNonce]=useState(0);
  const planSeqRef=useRef(0);
  const guess=normalizeRoot(root).split('/').filter(Boolean).pop()??'';
  const currentPool=useMemo(()=>pools.find(p=>p.id===poolId),[pools,poolId]);
  const poolCards=useMemo(()=>{
    if(!currentPool)return [] as Project[];
    const key=normalizeRoot(currentPool.root).toLowerCase();
    return projects.filter(p=>!isSelfManaged(p)&&normalizeRoot(p.poolRoot??'').toLowerCase()===key);
  },[projects,currentPool]);
  const trimmedBranch=branch.trim();
  const sameBranchCards=useMemo(()=>trimmedBranch?poolCards.filter(p=>p.branch===trimmedBranch):[],[poolCards,trimmedBranch]);
  const rawLink=linkTouched?linkName.trim():(validLinkName(name.trim())?name.trim():'');
  const linkInvalid=rawLink!==''&&!validLinkName(rawLink);
  const sameBranchMissingLink=mode==='pool'&&sameBranchCards.length>0&&!retryAlloc&&!rawLink;
  const effectiveName=name.trim()||trimmedBranch;
  const effectiveLink=rawLink?(validLinkName(rawLink)?rawLink:''):branchDirName(trimmedBranch);
  const duplicateLinkCard=useMemo(()=>{
    if(!effectiveLink)return undefined;
    const key=effectiveLink.toLowerCase();
    return poolCards.find(p=>branchDirName(effectiveLinkName(p)).toLowerCase()===key);
  },[poolCards,effectiveLink]);

  const nameRef=useRef(effectiveName);
  nameRef.current=effectiveName;
  const linkRef=useRef(rawLink);
  linkRef.current=rawLink;

  useEffect(()=>{
    if(mode!=='pool'||!poolId||retryAlloc)return;
    let live=true;
    setChoices([]);setLoadingChoices(true);
    void api<{taskId:string}>('POST','/api/copies/candidates',{poolId})
      .then(r=>finishTask(r.taskId)).then(t=>{if(live)setChoices(t.choices??[]);})
      .catch(()=>{/* 候选不可用时仍可直接输入分支名 */})
      .finally(()=>{if(live)setLoadingChoices(false);});
    return()=>{live=false;};
  },[mode,poolId,retryAlloc]);

  // 同池同分支多开或指定历史版本时，若用户未手动改动策略，自动默认推荐固定独占槽位。
  const rev=revision.trim();
  useEffect(()=>{
    if(mode!=='pool'||pinTouched)return;
    if(sameBranchCards.length>0||rev!=='')setPinnedSlot(true);
  },[mode,sameBranchCards.length,rev,pinTouched]);

  const branchOptions=useMemo(()=>choices.map(c=>({value:c.value,desc:c.hint,source:'dynamic' as const})),[choices]);
  const selectedOption=useMemo(()=>{
    if(!plan)return null;
    if(chosenSlot){const found=plan.candidates.find(c=>c.slot===chosenSlot);if(found)return found;}
    return plan.selected;
  },[plan,chosenSlot]);
  const revOk=!rev||(/^\d+$/.test(rev)&&Number(rev)>0&&Number.isSafeInteger(Number(rev)));
  const needPlacePlan=mode==='pool'&&(placeNow||rev!==''||retryAlloc);
  const prevPlanTriggerRef=useRef({needPlacePlan,poolId,retryAlloc,planRefreshNonce});
  const resetPlan=()=>{
    planSeqRef.current+=1;
    setPlanLoading(false);
    setPlanError('');
    setPlan(null);
    setChosenSlot('');
    setError('');
  };

  useEffect(()=>{
    if(mode!=='pool'||!needPlacePlan||!poolId||!trimmedBranch||!revOk){
      planSeqRef.current+=1;
      setPlanLoading(false);
      setPlanError('');
      setPlan(null);
      setChosenSlot('');
      prevPlanTriggerRef.current={needPlacePlan,poolId,retryAlloc,planRefreshNonce};
      return;
    }
    const prev=prevPlanTriggerRef.current;
    const immediate=!prev.needPlacePlan||prev.poolId!==poolId||prev.retryAlloc!==retryAlloc||prev.planRefreshNonce!==planRefreshNonce;
    prevPlanTriggerRef.current={needPlacePlan,poolId,retryAlloc,planRefreshNonce};
    const delay=immediate?0:320;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const runPlan=()=>{
      const seq=++planSeqRef.current;
      setPlanLoading(true);
      setPlanError('');
      const req={
        poolId,
        branch:trimmedBranch,
        name:nameRef.current||trimmedBranch,
        ...(linkRef.current?{linkName:linkRef.current}:{}),
        ...(rev?{revision:Number(rev)}:{}),
        ...(retryAlloc&&initial?.retryCardId?{retryCardId:initial.retryCardId}:{}),
      };
      void api<{taskId:string}>('POST','/api/copies/plan',req)
        .then(result=>finishTask(result.taskId))
        .then(checked=>{
          if(seq!==planSeqRef.current)return;
          if(!checked.placement)throw new Error('引擎没有返回放置计划');
          const nextPlan=checked.placement;
          setPlan(nextPlan);
          setChosenSlot(cur=>cur&&nextPlan.candidates.some(c=>c.slot===cur)?cur:(nextPlan.selected?.slot??''));
        })
        .catch(e=>{
          if(seq!==planSeqRef.current)return;
          setPlan(null);
          setChosenSlot('');
          setPlanError(e instanceof Error?e.message:String(e));
        })
        .finally(()=>{
          if(seq===planSeqRef.current)setPlanLoading(false);
        });
    };
    if(delay===0)runPlan();
    else timer=setTimeout(runPlan,delay);
    return()=>{
      if(timer!==undefined)clearTimeout(timer);
      planSeqRef.current+=1;
    };
  },[mode,needPlacePlan,poolId,trimmedBranch,rev,revOk,retryAlloc,initial?.retryCardId,planRefreshNonce]);

  const submit=async()=>{
    setSaving(true);setError('');
    try{
      if(mode==='pool'){
        const trimmedName=name.trim();
        const trimmedNote=note.trim();
        if(needPlacePlan&&!selectedOption){
          if(!planLoading&&trimmedBranch&&revOk)setPlanRefreshNonce(n=>n+1);
          return;
        }
        if(retryAlloc&&selectedOption){
          const req={poolId,branch:trimmedBranch,name:trimmedName||trimmedBranch,...(rawLink?{linkName:rawLink}:{}),...(rev?{revision:Number(rev)}:{}),
            ...(initial?.retryCardId?{retryCardId:initial.retryCardId,pinnedSlot}:{})};
          const receipt=await api<CopyReceipt>('POST','/api/copies',{...req,approvedSlot:selectedOption.slot,approvedPath:selectedOption.path});
          onBorrowed?.(receipt);
          return;
        }
        await onAdd({
          poolId,
          branch:trimmedBranch,
          ...(trimmedName?{name:trimmedName}:{}),
          ...(rawLink?{linkName:rawLink}:{}),
          ...(trimmedNote?{note:trimmedNote}:{}),
          pinnedSlot,
          claimable,
          ...(rev?{revision:Number(rev)}:{}),
          ...(needPlacePlan&&selectedOption?{placeNow:true,approvedSlot:selectedOption.slot,approvedPath:selectedOption.path}:{}),
        });
      }else{
        await onAdd({root:root.trim(),...(name.trim()?{name:name.trim()}:{}),...(note.trim()?{note:note.trim()}:{}),...(claimable?{claimable:true}:{})});
      }
    }catch(e){setError(String(e));}finally{setSaving(false);}
  };

  const canSubmit=mode==='direct'
    ?!!root.trim()
    :(!!poolId&&!!trimmedBranch&&revOk&&!linkInvalid&&!sameBranchMissingLink&&(retryAlloc||!duplicateLinkCard)&&(!needPlacePlan||(!planLoading&&!!selectedOption)));

  const targetRef=plan?`${plan.branch}${plan.revision!==undefined?`@${plan.revision}`:''}`:trimmedBranch;
  const footStatus=mode==='direct'
    ?(root.trim()?'自动识别 SVN / Git / 普通目录':'请填写本机工作副本目录')
    :needPlacePlan
      ?(planLoading?'正在估算可用槽位…':selectedOption?`将使用 ${selectedOption.slot}（${PLACEMENT_MODE_META[selectedOption.mode].label}）`:!trimmedBranch?'选择分支后自动推荐槽位':planError?'槽位估算失败':'暂无可用槽位')
      :(pinnedSlot?'创建后不自动挂槽，挂槽时挂持久锁':'创建后不自动挂槽，打开时自动分配');

  return <div className="overlay" onClick={saving?undefined:onClose}><form className="add-panel" role="dialog" aria-modal="true" aria-label={retryAlloc?'重试分配槽位':'添加工程卡'} onClick={e=>e.stopPropagation()} onSubmit={e=>{e.preventDefault();void submit();}}>
    <div className="add-panel-head">
      <div>
        <h2>{retryAlloc?'重试分配槽位':'添加工程卡'}</h2>
        <p className="add-panel-sub">{retryAlloc?'重新选择可用槽位，完成后复用原卡片并补齐副本。':'绑定工程池分支或直连本机目录，统一管理工程工作副本。'}</p>
      </div>
      <Button size="icon" variant="ghost" type="button" aria-label="关闭" disabled={saving} onClick={onClose}><X size={16}/></Button>
    </div>
    <div className="add-panel-body">
      <ErrorText text={error}/>
      {!retryAlloc&&<div className="add-mode-tabs" role="tablist" aria-label="绑定方式">
        <button type="button" role="tab" aria-selected={mode==='pool'} className={`add-mode-tab${mode==='pool'?' active':''}`} disabled={saving||!pools.length} title={!pools.length?'需先在设置中登记工程池':'绑定工程池分支，支持多开、独立入口与固定独占'} onClick={()=>{setMode('pool');resetPlan();}}>
          <Layers size={14}/><span>工程池分支</span><span className="add-mode-tag">{pools.length?'槽位管理':'需登记池'}</span>
        </button>
        <button type="button" role="tab" aria-selected={mode==='direct'} className={`add-mode-tab${mode==='direct'?' active':''}`} disabled={saving} onClick={()=>{setMode('direct');resetPlan();}}>
          <FolderOpen size={14}/><span>直连目录</span><span className="add-mode-tag">自动识别</span>
        </button>
      </div>}
      {mode==='pool'?<>
        <div className="add-grid-pool">
          <Field label="工程池"><select value={poolId} disabled={saving||retryAlloc} onChange={e=>{setPoolId(e.target.value);setBranch('');resetPlan();}}>{pools.map(p=><option key={p.id} value={p.id}>{p.label||p.id}</option>)}</select></Field>
          <div className="field"><span>SVN 分支</span>
            <Combobox ariaLabel="SVN 分支" value={branch} options={branchOptions} allowCustom required loading={loadingChoices} disabled={saving||retryAlloc} placeholder="搜索或输入分支名" onChange={v=>{setBranch(v);setError('');}}/>
          </div>
        </div>
        {sameBranchCards.length>0&&!retryAlloc&&<div className="add-inline-info" role="status"><AlertTriangle size={12}/><span>该工程池已有 {sameBranchCards.length} 张「{trimmedBranch}」卡片，请区分独立入口目录名以创建多开卡。</span></div>}
        <div className="add-grid-2">
          <Field label="显示名称" hint="留空跟随分支，可写中文">
            <input value={name} disabled={saving} onChange={e=>{setName(e.target.value);setError('');}} placeholder={sameBranchCards.length>0?`${trimmedBranch}_2`:(trimmedBranch||'默认使用分支名')}/>
          </Field>
          <Field label="入口目录名（ASCII）" hint="仅限字母、数字、_、-、.">
            <input value={linkTouched?linkName:rawLink} disabled={saving} onChange={e=>{setLinkTouched(true);setLinkName(e.target.value);setError('');}} placeholder={sameBranchCards.length>0?`${branchDirName(trimmedBranch)}_2`:(branchDirName(trimmedBranch)||'例如 trunk-verify')}/>
          </Field>
        </div>
        {((currentPool&&effectiveLink)||linkInvalid||sameBranchMissingLink||(duplicateLinkCard&&!retryAlloc))&&<div className="add-path-stack">
          {currentPool&&effectiveLink&&<div className="add-path-preview" title={`${normalizeRoot(currentPool.root)}/work/${effectiveLink}`}><span>稳定入口</span><code>{normalizeRoot(currentPool.root)}/work/{effectiveLink}</code></div>}
          {linkInvalid&&<small className="row-note warn" role="status"><AlertTriangle size={12}/><span>{LINK_NAME_ERROR}</span></small>}
          {sameBranchMissingLink&&!linkInvalid&&<small className="row-note warn" role="status"><AlertTriangle size={12}/><span>同分支多开须填写独立的英文入口目录名，例如 {branchDirName(trimmedBranch)}_verify</span></small>}
          {duplicateLinkCard&&!retryAlloc&&!linkInvalid&&<small className="row-note warn" role="status"><AlertTriangle size={12}/><span>该工程池已存在入口「{effectiveLink}」（{projectLabel(duplicateLinkCard)}），请更换入口目录名。</span></small>}
        </div>}
        <div className="add-toggle-grid">
          <label className={`add-toggle-card${pinnedSlot?' checked':''}${saving||retryAlloc?' disabled':''}`}>
            <input type="checkbox" checked={pinnedSlot} disabled={saving||retryAlloc} onChange={e=>{setPinTouched(true);setPinnedSlot(e.target.checked);}}/>
            <span className="add-toggle-text">
              <span className="add-toggle-title"><strong>固定独占槽位</strong>{!pinTouched&&pinnedSlot&&<em className="add-mini-pill">自动推荐</em>}</span>
              <small>持久锁保护，不自动收工、跳过定时任务</small>
            </span>
          </label>
          <label className={`add-toggle-card${claimable?' checked':''}${saving?' disabled':''}`}>
            <input type="checkbox" checked={claimable} disabled={saving} onChange={e=>setClaimable(e.target.checked)}/>
            <span className="add-toggle-text">
              <span className="add-toggle-title"><strong>可认领席位</strong></span>
              <small>允许通过界面或 launcher-ctl seat 占位描述</small>
            </span>
          </label>
          {!retryAlloc&&<label className={`add-toggle-card${needPlacePlan?' checked':''}${saving||rev!==''?' disabled':''}`}>
            <input type="checkbox" checked={needPlacePlan} disabled={saving||rev!==''} onChange={e=>{setPlaceNow(e.target.checked);setError('');}}/>
            <span className="add-toggle-text">
              <span className="add-toggle-title"><strong>立即分配槽位</strong>{rev!==''&&<em className="add-mini-pill">指定版本必选</em>}</span>
              <small>自动估算就近槽位，可改选候选槽位</small>
            </span>
          </label>}
        </div>
        {needPlacePlan&&<section className="placement-panel" role="region" aria-label="槽位分配方案">
          <div className="placement-head">
            <div className="placement-head-title">
              <strong>槽位分配方案</strong>
              {plan&&<span className="placement-count">{plan.candidates.length} 个候选</span>}
            </div>
            <Button type="button" size="sm" variant="ghost" disabled={saving||planLoading||!trimmedBranch||!revOk} onClick={()=>setPlanRefreshNonce(n=>n+1)}>
              <RefreshCw size={12} className={planLoading?'spin':undefined}/>重新估算
            </Button>
          </div>
          {!trimmedBranch?<div className="placement-state">输入或选择 SVN 分支后，将自动推荐最接近的可用槽位。</div>
            :!revOk?<div className="placement-state warn"><AlertTriangle size={13}/><span>请先修正 SVN 版本号（仅接受正整数）。</span></div>
            :planLoading&&!plan?<div className="placement-state"><Loader2 size={13} className="spin"/><span>正在估算工程池可用槽位…</span></div>
            :planError?<div className="placement-state warn" role="alert"><AlertTriangle size={13}/><span>{planError}</span><Button type="button" size="sm" variant="outline" className="placement-state-action" disabled={saving||planLoading} onClick={()=>setPlanRefreshNonce(n=>n+1)}>重试估算</Button></div>
            :plan&&plan.candidates.length===0?<div className="placement-state warn" role="status"><AlertTriangle size={13}/><span>{plan.reason||'当前工程池无可用槽位，请先释放空闲槽位或调整槽位上限。'}</span></div>
            :plan&&<>
              <div className="placement-options" role="radiogroup" aria-label="候选槽位">
                {plan.candidates.map((opt,idx)=>{
                  const meta=PLACEMENT_MODE_META[opt.mode];
                  const activeOpt=selectedOption?.slot===opt.slot;
                  return <label key={opt.slot} className={`placement-option${activeOpt?' active':''}`}>
                    <input type="radio" name="add-copy-slot" checked={activeOpt} disabled={saving} onChange={()=>setChosenSlot(opt.slot)}/>
                    <span className="placement-option-body">
                      <span className="placement-option-head">
                        <code className="placement-slot-id">{opt.slot}</code>
                        <span className={`placement-mode-pill ${meta.tone}`}>{meta.label}</span>
                        {idx===0&&<span className="placement-rec-pill">推荐</span>}
                        <span className="placement-branch">
                          {opt.mode==='switch'?<>{opt.fromBranch||'空槽'}<span className="placement-arrow">→</span>{targetRef}</>
                            :opt.mode==='hit'?<>已在 {targetRef}</>
                            :<>全量检出 {targetRef}</>}
                        </span>
                      </span>
                      <span className="placement-option-meta">
                        {opt.reason&&<span className="placement-reason">{opt.reason}</span>}
                        <code className="placement-path" title={opt.path}>{opt.path}</code>
                      </span>
                    </span>
                  </label>;
                })}
              </div>
              <div className="placement-foot">
                <span>执行时会重新校验槽位可用性。</span>
                {planLoading&&<span><Loader2 size={11} className="spin"/> 正在刷新候选…</span>}
              </div>
            </>}
        </section>}
        <div className="add-grid-meta">
          <Field label="SVN 版本号（可选）" hint={revOk?'留空为 HEAD；仅正整数':undefined}>
            <input value={revision} disabled={saving} inputMode="numeric" onChange={e=>{setRevision(e.target.value);setError('');}} placeholder="留空为 HEAD"/>
            {!revOk&&<small className="row-note warn" role="status"><AlertTriangle size={12}/><span>仅接受正整数</span></small>}
          </Field>
          <Field label="卡片备注（可选）" hint="用途、协议分支或注意事项">
            <input value={note} disabled={saving} onChange={e=>setNote(e.target.value)} placeholder="选填"/>
          </Field>
        </div>
      </>:<>
        <Field label="工作副本目录" hint="SVN / Git / 普通工程目录均可，自动探测；勿填工程池内部目录。"><input autoFocus required value={root} disabled={saving} onChange={e=>setRoot(e.target.value)} placeholder="D:/workspace/MyProject"/></Field>
        <div className="add-grid-2">
          <Field label="显示名称" hint="留空使用目录名"><input value={name} disabled={saving} onChange={e=>setName(e.target.value)} placeholder={guess||'默认使用目录名'}/></Field>
          <Field label="卡片备注（可选）" hint="用途、协议分支或注意事项"><input value={note} disabled={saving} onChange={e=>setNote(e.target.value)} placeholder="选填"/></Field>
        </div>
        <label className={`add-toggle-card${claimable?' checked':''}${saving?' disabled':''}`}>
          <input type="checkbox" checked={claimable} disabled={saving} onChange={e=>setClaimable(e.target.checked)}/>
          <span className="add-toggle-text">
            <span className="add-toggle-title"><strong>可认领席位</strong></span>
            <small>允许通过界面或 launcher-ctl seat 占位描述</small>
          </span>
        </label>
      </>}
    </div>
    <div className="add-panel-foot">
      <span className="add-foot-status">{footStatus}</span>
      <div className="add-foot-actions">
        <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
        <Button variant="default" type="submit" disabled={saving||!canSubmit}>
          {saving?<Loader2 size={14} className="spin"/>:needPlacePlan?null:<Plus size={14}/>}
          {retryAlloc?'确认分配槽位':needPlacePlan?'创建并挂槽':'添加工程卡'}
        </Button>
      </div>
    </div>
  </form></div>;
}

function UpdateSection({view,onUpdate,onChannel}:{view:UpdateView;onUpdate:(c:UpdateCommand)=>void;onChannel:(c:'dev'|'stable')=>void}) {
  const next=view.available,busy=updateBusy(view),p=view.progress;
  const percent=p&&p.total>0?Math.min(100,Math.floor(p.received*100/p.total)):0;
  const isLocalBuild=view.enabled&&view.currentCode===0;
  const channelValue:'dev'|'stable'=view.channel==='dev'?'dev':'stable';
  const canSwitchChannel=(view.enabled||native)&&!busy&&view.phase!=='applied';
  return <>
    <div className="settings-card"><h2>当前版本<span className="badge info">{channelValue}</span>{isLocalBuild&&<span className="badge info">本地部署</span>}</h2>
      <p>FiLauncher v{view.currentVersion}{view.checkedAt?` · 上次检查 ${new Date(view.checkedAt).toLocaleString()}`:''}</p>
      <Field label="更新渠道" hint={isLocalBuild?'本地部署构建不会在后台自动覆盖。请先选择 dev 或 stable，再点击「检查更新」与「立即安装并重启」；切换到发布版后恢复自动更新。':'dev 先拿新版本，stable 只收正式版。切换后立即生效并写入设置，重启后保留；会清空当前渠道的检查结果，请重新检查更新。'}>
        <select aria-label="更新渠道" value={channelValue} disabled={!canSwitchChannel} onChange={e=>onChannel(e.target.value as 'dev'|'stable')}><option value="stable">stable（正式版）</option><option value="dev">dev（开发版）</option></select>
      </Field>
      <p role={view.phase==='error'?'alert':'status'}>{busy&&<Loader2 size={13} className="spin"/>} {updateSummary(view)}</p>
      {view.phase==='downloading'&&p&&p.total>0&&<progress max={100} value={percent} aria-label="下载进度" style={{width:'100%'}}/>}
      {view.phase!=='downloading'&&view.message&&!['disabled','error','applying','applied','fallback'].includes(view.phase)&&<p>{view.message}</p>}
      {view.manualUrl&&<p>完整安装包：<code>{view.manualUrl}</code></p>}
      {view.enabled&&<div className="edit-actions">
        <Button disabled={busy||view.phase==='applied'} onClick={()=>onUpdate('update_check')}><RefreshCw size={15}/>检查更新</Button>
        {view.phase==='downloaded'&&next&&<Button variant="default" onClick={()=>onUpdate('update_apply')}><Check size={15}/>立即安装并重启</Button>}
      </div>}
    </div>
    {next&&(next.releaseNotes||next.releaseNotesUrl)&&<div className="settings-card"><h2>v{next.version} 更新说明</h2>{next.releaseNotes&&<p style={{whiteSpace:'pre-wrap'}}>{next.releaseNotes}</p>}{next.releaseNotesUrl&&<code>{next.releaseNotesUrl}</code>}</div>}
    <div className="info-box">{isLocalBuild?'当前为本地部署构建：不会后台自动检查或覆盖，可随时选择 dev / stable 渠道并手动检查、下载和安装更新。安装只重启 Launcher，不关闭已打开的工程应用；有工具任务或依赖安装在排队或执行时，仍须先等它们结束。':'后台每 4 小时检查一次，发现新版会自动下载，空闲时自动安装并重启。也可在下载完成后立即安装，只重启 Launcher，不关闭已打开的工程应用；有工具任务或依赖安装在排队或执行时，仍须先等它们结束。'}</div>
  </>;
}

function PaletteSettings({value,saved,onChange}:{value:Settings['palette'];saved:Settings['palette'];onChange:(v:Settings['palette'])=>void}) {
  const [recording,setRecording]=useState(false),[hint,setHint]=useState(''),[status,setStatus]=useState<PaletteStatus|null>(null);
  const [draft,setDraft]=useState(''),[live,setLive]=useState('');
  const [manual,setManual]=useState(''),[manualHint,setManualHint]=useState('');
  const liveRef=useRef('');
  // 保存后（saved 变化）重新读取实际生效的快捷键。
  useEffect(()=>{void api<PaletteStatus>('GET','/api/palette').then(setStatus).catch(e=>setStatus({enabled:saved.enabled,hotkey:saved.hotkey,active:null,error:String(e),defaultHotkey:DEFAULT_HOTKEY}));},[saved.enabled,saved.hotkey]);
  const defaultHotkey=status?.defaultHotkey??DEFAULT_HOTKEY;
  const clear=()=>{setRecording(false);setDraft('');setHint('');setLive('');liveRef.current='';};
  const show=(combo:string)=>{liveRef.current=combo;setLive(combo);};
  const finish=(combo:string)=>{
    if(combo!==value.hotkey)onChange({...value,hotkey:combo});
    clear();
  };
  const record=(e:React.KeyboardEvent)=>{
    if(!recording)return;
    e.preventDefault();e.stopPropagation();
    if(e.key==='Escape'&&!e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.shiftKey){clear();return;}
    // 修饰键本身实时显示，等按下主键再判定。
    if(/^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(e.nativeEvent.code)){show(hotkeyPreview(e.nativeEvent));return;}
    const combo=hotkeyFromEvent(e.nativeEvent);
    if(combo===null){show(hotkeyPreview(e.nativeEvent));return;}
    if(typeof combo!=='string'){setHint(combo.error);show(hotkeyPreview(e.nativeEvent));return;}
    setDraft(combo);show(combo);
  };
  const recordUp=(e:React.KeyboardEvent)=>{
    if(!recording||!draft)return;
    e.preventDefault();e.stopPropagation();
    // 松开修饰键后没有任何修饰键残留时，确认这步录制（含 Win 的组合以 keydown 为准，同理在这里确认）。
    const remain=hotkeyPreview(e.nativeEvent,'up');
    if(!remain)finish(draft);
  };
  const dirty=value.enabled!==saved.enabled||value.hotkey!==saved.hotkey;
  const state=!status?'':dirty?'修改后点“保存设置”生效':!status.enabled?'未启用':status.active?`已生效：${status.active}`:status.error?`未生效：${status.error}`:'未生效';
  return <>
    <p className="muted">在任何地方按呼出快捷键，弹出一个小输入框：输入分支和应用的片段，回车打开。例如 <code>rel r</code> 用 Rider 打开 release 分支，<code>m c</code> 用编辑器打开 main；只输入分支会列出它能打开的应用，上次用的排第一。</p>
    <label className="check-row" style={{margin:'18px 0'}}><input type="checkbox" checked={value.enabled} onChange={e=>onChange({...value,enabled:e.target.checked})}/>启用快速启动快捷键</label>
    <div className="field"><span>呼出快捷键</span>
      <div className="hotkey-row">
        <button type="button" className={`hotkey-recorder${recording?' recording':''}`} aria-label="呼出快捷键，点击后按下新的组合键" disabled={!value.enabled}
          onClick={()=>{setRecording(true);setDraft('');setHint('');setLive('');liveRef.current='';}} onKeyDown={record} onKeyUp={recordUp} onBlur={clear}>{recording?(live||'请按下组合键…（Esc 取消）'):value.hotkey}</button>
        {value.hotkey!==defaultHotkey&&<button type="button" className="text-action" disabled={!value.enabled} onClick={()=>onChange({...value,hotkey:defaultHotkey})}>恢复默认（{defaultHotkey}）</button>}
        {state&&<span role="status" className={`hotkey-status${dirty||!status?.enabled?' off':status?.active?'':' warn'}`}>{state}</span>}
      </div>
      <small>{hint||'点一下再按组合键，按下的同时这里实时显示，松开后生效（Esc 取消）。必须带 Ctrl、Alt 或 Win。'}</small>
      <div className="hotkey-manual">
        <input type="text" value={manual} disabled={!value.enabled} placeholder="手动输入，例如 Win+Space、Alt+Space"
          aria-label="手动输入快捷键组合" onChange={e=>{setManual(e.target.value);setManualHint('');}}
          onKeyDown={e=>{if(e.key==='Enter'&&manual.trim()){e.preventDefault();const r=parseHotkeyText(manual);if(typeof r==='string'){finish(r);setManual('');}else{setManualHint(r.error);}}}} />
        <button type="button" className="text-action" disabled={!value.enabled||!manual.trim()} onClick={()=>{const r=parseHotkeyText(manual);if(typeof r==='string'){finish(r);setManual('');}else{setManualHint(r.error);}}}>应用输入</button>
        {manualHint&&<small role="alert" className="error-text">{manualHint}</small>}
        <small>录不出来的组合（如系统保留的 Win+Space）可直接输入，回车或点“应用输入”生效。</small>
      </div>
    </div>
    <div className="settings-card"><h2>输入规则</h2>
      <p>空格分词，顺序随意；每个词要么匹配分支，要么匹配应用。分支按 _ 切段，<code>Release_S2_20261106</code> 可以用 <code>s2</code>、<code>rel</code>、<code>1106</code> 找到；两个字符以上也匹配段内文字，<code>dev</code> 能找到 AppDev。应用按名称开头匹配（如 r Rider、d 打开目录）。两个池都有同一分支时加 <code>full</code> 或 <code>lite</code> 区分。</p>
      <p>↑↓ 选择，Enter 打开，Esc 关闭。提交后面板立即收起，结果走任务结束的系统通知；当场被拒绝时留在面板上显示原因。不能用的应用照样列出并写明原因。</p></div>
    <div className="info-box">只在 FiLauncher 运行时有效：关闭窗口会留在托盘，退出后快捷键失效。默认的 {defaultHotkey} 在对应档位实测没有其他程序注册，也不和 Rider 的默认键位冲突。不建议用 Ctrl+Space、Ctrl+Shift+Space、Ctrl+Alt+Space（Rider 补全和输入法切换），也不建议用 Alt+Space（窗口菜单，PowerToys Run 和 Flow Launcher 默认也用它）。</div>
  </>;
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter(k => obj[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
}

function settingsFingerprint(s: Settings): string {
  return stableJson(s);
}

function SettingsPage({value,initialSection,deps,onDeps,onSave,onRemoveApp,onToolSourceSynced,onError,onNotice,projects,initialProjectId,onInitialProjectConsumed,onSaveProject,onRemoveProject,onAddProject,onCopy,fromHome,onBackToHome,schedulesView,concurrencyView,onRunSchedule,onViewTask,update,onUpdate,onChannel,skillsView,skillsBusy,onRefreshSkills,onSyncSkills,onSaveSkillsConfig,activeNode,kernelHealth,capabilities}:{value:Settings;initialSection:string;deps:DepsView|null;onDeps:(call:()=>Promise<DepsView>)=>Promise<unknown>;onSave:(s:Settings)=>Promise<unknown>;onRemoveApp:(id:string)=>Promise<unknown>;onToolSourceSynced?:(sync?:ToolSourceSyncSummary)=>Promise<Settings|undefined>;onError:(e:string)=>void;onNotice:(t:string)=>void;
projects:Project[];initialProjectId?:string|null;onInitialProjectConsumed?:()=>void;onSaveProject:(p:Project,body:Record<string,unknown>)=>Promise<unknown>;onRemoveProject:(p:Project)=>Promise<unknown>;onAddProject:()=>void;onCopy:(text:string)=>void;fromHome?:boolean;onBackToHome?:()=>void;schedulesView:SchedulesView|null;concurrencyView:ConcurrencyView|null;onRunSchedule:(id:string)=>Promise<unknown>;onViewTask:(id:string)=>void;update:UpdateView;onUpdate:(c:UpdateCommand)=>void;onChannel:(c:'dev'|'stable')=>void;skillsView:SkillsView|null;skillsBusy:boolean;onRefreshSkills:()=>Promise<unknown>;onSyncSkills:()=>Promise<unknown>;onSaveSkillsConfig:(patch:{autoUpdate?:boolean;targets?:string[]})=>Promise<unknown>;activeNode:KernelNode|null;kernelHealth:KernelHealth|null;capabilities:NodeCapabilities}) {
  const [draft,setDraft]=useState(()=>structuredClone(value)),[section,setSection]=useState(initialSection),[saved,setSaved]=useState(false),[saving,setSaving]=useState(false);
  const [grace,setGrace]=useState(()=>String(value.occupancy?.graceMinutes??GRACE_LIMITS.default));
  const [targetSetId,setTargetSetId]=useState<string|null>(null);
  const [paramHistory,setParamHistory]=useState<ParamHistory>({values:{},lastRun:{}});
  useEffect(()=>{let alive=true;void fetchParamHistory().then(h=>{if(alive)setParamHistory(h);});return()=>{alive=false;};},[]);
  useEffect(()=>{
    setDraft(prev=>({...prev,update:value.update?structuredClone(value.update):prev.update}));
  },[value.update?.channel]);
  const httpMode=isHttpNode(activeNode);
  const navGroups=([
    {title:'工程管理',items:[
      {id:'projects',label:'工程卡片',icon:FolderOpen},
      {id:'pools',label:'工程池',icon:Layers},
      {id:'vhdx',label:'母盘与派生',icon:GitBranch},
      {id:'sets',label:'项目集',icon:FolderKanban},
    ]},
    {title:'工具与编排',items:[
      {id:'apps',label:'工具',icon:Wrench},
      {id:'schedules',label:'定时任务',icon:Clock},
      {id:'concurrency',label:'并发配额',icon:Gauge},
      {id:'vars',label:'变量速查',icon:Braces},
    ]},
    {title:'运行与日志',items:[
      {id:'logs',label:'工具日志',icon:FileText},
      {id:'runtime',label:'工具运行时',icon:Cpu},
      {id:'occupancy',label:'占用与收工',icon:Activity},
      {id:'paths',label:'工程路径',icon:Route},
    ]},
    {title:'应用与系统',items:[
      ...(capabilities.palette?[{id:'palette',label:'快速启动',icon:Zap}]:[]),
      {id:'service',label:httpMode?'节点与接口':'本机接口',icon:Server},
      {id:'appearance',label:'界面与托盘',icon:SlidersHorizontal},
      {id:'skills',label:'Skill 同步',icon:Sparkles},
      ...(capabilities.updater?[{id:'update',label:'软件更新',icon:RefreshCw}]:[]),
    ]},
  ]);
  const allItems=navGroups.flatMap(g=>g.items);
  // 工程卡片独立按单卡保存；软件更新、Skill 同步与变量速查也不涉及设置：不显示“保存设置”。
  const savable=section!=='update'&&section!=='projects'&&section!=='vars'&&section!=='vhdx'&&section!=='skills';
  const workbenchSection=section==='projects'||section==='apps'||section==='sets'||section==='schedules'||section==='vhdx';
  const draftWithGrace=useMemo(()=>({...draft,occupancy:{...draft.occupancy,graceMinutes:clampGrace(grace)}}),[draft,grace]);
  const isDirty=useMemo(()=>settingsFingerprint(draftWithGrace)!==settingsFingerprint(value),[draftWithGrace,value]);

  const handleSave=useCallback(async()=>{
    if(saving)return;
    const graceMinutes=clampGrace(grace);
    setGrace(String(graceMinutes));
    setSaving(true);
    try{
      const result=await onSave({...draft,occupancy:{...draft.occupancy,graceMinutes}});
      if(result!==undefined){setSaved(true);setTimeout(()=>setSaved(false),3000);}
    }finally{setSaving(false);}
  },[draft,grace,onSave,saving]);

  const discardChanges=()=>{
    setDraft(structuredClone(value));
    setGrace(String(value.occupancy?.graceMinutes??GRACE_LIMITS.default));
    setSaved(false);
  };

  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'&&savable&&isDirty){
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown',onKey);
    return()=>window.removeEventListener('keydown',onKey);
  },[handleSave,isDirty,savable]);

  const handleRemoveApp=useCallback(async(id:string)=>{
    const ok=await onRemoveApp(id);
    if(ok!==undefined){
      setDraft(prev=>({
        ...prev,
        apps:prev.apps.filter(a=>a.id!==id).map(a=>a.steps?.length?{...a,steps:a.steps.filter(s=>(typeof s==='string'?s:s.id)!==id)}:a),
        sets:prev.sets.map(s=>({...s,buttons:s.buttons.filter(b=>b!==id)})),
      }));
    }
    return ok;
  },[onRemoveApp]);

  const handleToolSourceSynced=useCallback(async(sync?:ToolSourceSyncSummary)=>{
    const fresh=await onToolSourceSynced?.(sync);
    if(!fresh)return undefined;
    const touched=new Set([...(sync?.updated??[]),...(sync?.adopted??[]),...(sync?.added??[])]);
    if(touched.size>0){
      const freshById=new Map(fresh.apps.map(a=>[a.id,a]));
      setDraft(prev=>{
        const nextApps=prev.apps.map(a=>{
          if(!touched.has(a.id))return a;
          const updated=freshById.get(a.id);
          return updated?structuredClone(updated):a;
        });
        const existingIds=new Set(nextApps.map(a=>a.id));
        for(const id of sync?.added??[]){
          if(existingIds.has(id))continue;
          const added=freshById.get(id);
          if(added){nextApps.push(structuredClone(added));existingIds.add(id);}
        }
        return {...prev,apps:nextApps};
      });
    }
    return fresh;
  },[onToolSourceSynced]);

  const intro=section==='projects'?'统一管理池化与直连工程卡片的显示名称、入口目录、默认按钮、标签、备注与槽位策略。':section==='pools'?'登记工程池目录并管理池内槽位。':section==='vhdx'?'以树状拓扑直观管理工程池的 VHDX 隐藏母盘、分支派生路由规则与子盘生命周期；修改即时写入 pool.toml 与母盘清单。':section==='schedules'?'定时触发器：按设定时间对指定项目集（或独立模式）触发工具或工具链。':section==='concurrency'?'集中配置本机各资源类的跨工程最大并发数；满额任务自动排队等待并支持随时取消。':section==='logs'?'设置命令行工具日志的集中落地目录、保留天数、容量配额与单文件上限。':section==='apps'?'统一管理已配置工具、声明式工具链、参数提供器，以及内置与外部 Git 工具源。':section==='skills'?'将 FiLauncher 内置 Skill 同步到各 IDE 的用户级目录；勾选即安装，取消勾选即整目录删除。':section==='update'?'检查、下载并安装 FiLauncher 新版本。':section==='sets'?'把工程和工程池组织成集合，统一挂接可用工具与子仓库探针。':section==='palette'?'全局快捷键呼出，输入分支和应用快速打开。':section==='vars'?'启动命令可用变量一览，按当前工程预览实际值并测试替换结果。':section==='paths'?'池化工程默认走物理槽位路径，避开链接入口导致的引擎资源加载失败。':'设置应用入口和工程操作。';

  return <div className="settings-layout">
    <nav className="settings-nav" aria-label="设置分类">
      <div className="settings-nav-scroll">
        {navGroups.map(group=><div className="settings-nav-group" key={group.title}>
          <div className="settings-nav-heading">{group.title}</div>
          {group.items.map(({id,label,icon:Icon})=><button type="button" key={id} className={section===id?'selected':''} aria-current={section===id?'page':undefined} onClick={()=>setSection(id)}><Icon size={15}/><span>{label}</span></button>)}
        </div>)}
      </div>
      <div className="settings-note"><ShieldCheck size={14}/>{httpMode?(activeNode?.kind==='same-origin'?'托管 Web':'远程 HTTP'):'本机 HTTP'}<br/><small>{httpMode?'Bearer 令牌 · SSE 推送':'仅回环地址 · 需要凭据'}</small></div>
    </nav>
    <section className="settings-content">
      <div className="settings-header">
        <div className="settings-header-title">
          <h1>{allItems.find(s=>s.id===section)?.label}</h1>
          <p className="muted">{intro}</p>
        </div>
        {section==='projects'&&fromHome&&onBackToHome&&<div className="settings-header-actions">
          <Button size="sm" variant="outline" onClick={onBackToHome}><ArrowLeft size={14}/>返回工程</Button>
        </div>}
        {savable&&<div className="settings-header-actions">
          {isDirty&&<>
            <span className="dirty-pill" role="status"><i/>有未保存更改</span>
            <Button size="sm" variant="ghost" disabled={saving} onClick={discardChanges}>放弃更改</Button>
          </>}
          <Button size="sm" variant={isDirty||saved?'default':'outline'} disabled={saving} onClick={()=>void handleSave()}>
            {saved?<Check size={15}/>:saving?<Loader2 size={15} className="spin"/>:null}
            {saved?'已保存':'保存设置'}
          </Button>
        </div>}
      </div>
      <div className={`settings-body ${workbenchSection?'workbench':'scrollable'}`}>
        {section==='projects'&&<ProjectsSettings projects={projects} settings={value} initialProjectId={initialProjectId} onInitialProjectConsumed={onInitialProjectConsumed} onSaveProject={onSaveProject} onRemoveProject={onRemoveProject} onAddProject={onAddProject} onOpenSet={setId=>{setTargetSetId(setId);setSection('sets');}} onCopy={onCopy}/>}
        {section==='vhdx'&&<VhdxTreeSettings pools={value.pools} onError={onError}/>}
        {section==='apps'&&<ToolsSettings draft={draft} setDraft={setDraft} paramHistory={paramHistory} onRemoveApp={handleRemoveApp} onToolSourceSynced={handleToolSourceSynced} onError={onError} onNotice={onNotice}/>}
        {section==='sets'&&<SetsSettings draft={draft} setDraft={setDraft} initialSetId={targetSetId} onInitialSetConsumed={()=>setTargetSetId(null)}/>}
        {section==='schedules'&&<SchedulesSettings draft={draft} saved={value} setDraft={setDraft} view={schedulesView} onRun={onRunSchedule} onViewTask={onViewTask}/>}
        {!workbenchSection&&<div className="settings-body-inner">
          {section==='occupancy'&&<><Field label="空闲宽限期（分钟）" hint={`${GRACE_LIMITS.min}–${GRACE_LIMITS.max} 分钟，默认 ${GRACE_LIMITS.default}。Launcher 打开的工程检测不到使用进程后，超过这个时长自动收工。`}><input type="number" inputMode="numeric" min={GRACE_LIMITS.min} max={GRACE_LIMITS.max} step={1} value={grace} onChange={e=>setGrace(e.target.value)} onBlur={()=>setGrace(String(clampGrace(grace)))}/></Field>
            <div className="settings-card"><h2>怎样算在使用</h2><p>按工具配置实时观测进程与窗口，不依赖固定的启动链路：Rider 等 JetBrains IDE 优先匹配可见主窗口标题里的工程路径，再用 IDE 最近打开工程列表兜底；其他 GUI 工具按可执行名和命令行里的工程路径边界匹配（支持排除参数，例如 <code>-batchmode</code>）；配了窗口标题模板的工具按模板匹配。Launcher 点击启动时另有 60 秒启动保护窗，观测命中后自动接管；桌面手动打开的应用也会自动亮灯并保护槽位，关闭后自动灭灯。</p></div>
            <div className="settings-card"><h2>自动收工做什么</h2><p>只解除 Launcher 自己建立的保护和租约，不关闭应用，也不动其他工具的租约。有 Launcher 保护的工程在既无任务也无观测占用时才开始累计空闲，超过宽限期自动收工；定时自动派发也会跳过当前被观测为活跃的工程。FiLauncher 未运行时不会收工；再次启动后先重新观测进程与窗口，遗留的 Launcher 保护会被接管并从头计时。</p></div>
            <div className="info-box">同一个 Rider 窗口切到别的工程时，按主窗口标题里的工程路径或 IDE 最近打开工程记录实时判定，原工程会随即灭灯。</div></>}
          {section==='vars'&&<VariablesSettings settings={value} projects={projects} deps={deps}/>}
          {section==='skills'&&<SkillsSettings view={skillsView} busy={skillsBusy} onRefresh={onRefreshSkills} onSyncAll={onSyncSkills} onSaveConfig={onSaveSkillsConfig} onCopy={onCopy}/>}
          {section==='update'&&(capabilities.updater?<UpdateSection view={update} onUpdate={onUpdate} onChannel={onChannel}/>:<div className="info-box">当前连接的是无头/远程服务节点，不提供桌面端 Relkit 自动更新。</div>)}
          {section==='paths'&&<><Field label="允许使用链接入口打开工程" hint="默认关闭：打开应用和目录时改用池槽位的物理路径。自研引擎会把资源路径的物理真实路径与传入路径逐字比对，链接入口与物理槽位前缀不同，会把配置表判成不存在并导致编辑器崩溃。仅在确认需要稳定入口时勾选。"><span className="check-row"><input type="checkbox" checked={draft.launch?.allowLinks??false} onChange={e=>setDraft({...draft,launch:{allowLinks:e.target.checked}})}/>勾选后 {'{projectRoot}'} 和工作目录恢复用稳定分支入口</span></Field>
            <div className="settings-card"><h2>默认行为</h2><p>池化工程默认使用当前槽位的物理路径打开（从池状态实时取得，不写死槽位编号），这样传入引擎的路径与物理真实路径一致。实时占用观测仍同时核对入口与物理路径，收工和 cmake 生成本就走物理路径，不受影响。本地 / Git 工程是普通目录、不经过池，行为不变。</p></div>
            <div className="info-box">该开关只影响 Launcher 打开应用与打开目录时传给命令行和工作目录的路径；不会改动工程池的分支入口、槽位或 SVN 工作副本。</div></>}
          {section==='palette'&&(capabilities.palette?<PaletteSettings value={draft.palette} saved={value.palette} onChange={palette=>setDraft({...draft,palette})}/>:<div className="info-box">当前连接的是无头/远程服务节点，不支持全局快捷键快速启动面板。</div>)}
          {section==='concurrency'&&<ConcurrencySettings draft={draft} setDraft={setDraft} view={concurrencyView}/>}
          {section==='logs'&&<LogsSettings draft={draft} setDraft={setDraft} onNotice={onNotice} onError={onError} capabilities={capabilities}/>}
          {section==='pools'&&<><p className="muted">登记工程池不修改池内文件。卡片可任意手建；移除工程池不会自动删卡，只把卡标记为失去归属。需要定时批量操作时，请将工程或工程池归入「项目集」，再在「定时任务」页签绑定该项目集。</p>
            {!draft.pools.length&&<p className="muted">当前没有任何工程池。</p>}
            {draft.pools.map((p,index)=>{const patch=(partial:Partial<typeof p>)=>setDraft({...draft,pools:draft.pools.map((item,i)=>i===index?{...item,...partial}:item)});const normalized=normalizeRoot(p.root);
              return <div className="settings-card" key={p.id} aria-label={`工程池 ${p.label}`}><h2>{p.label||'未命名工程池'}</h2>
                <div className="form-grid-2">
                  <Field label="名称"><input value={p.label} onChange={e=>patch({label:e.target.value})}/></Field>
                  <Field label="池根目录" hint={normalized&&normalized!==p.root?`保存为 ${normalized}`:'绝对路径；分隔符、末尾斜杠和盘符大小写会统一。'}><input value={p.root} placeholder="D:/workspace/MyPool" onChange={e=>patch({root:e.target.value})}/></Field>
                  <Field label="工作副本准备钩子（prepareTool）" hint="可选。留空使用内置通用 SVN prepare。">
                    <select aria-label="工作副本准备钩子" value={p.prepareTool??''} onChange={e=>patch({prepareTool:e.target.value||undefined})}>
                      <option value="">内置通用 SVN prepare</option>
                      {draft.apps.filter(a=>!isProvider(a)).map(a=><option key={a.id} value={a.id}>{a.label}（{a.id}）</option>)}
                    </select>
                  </Field>
                  <Field label="挂载后钩子（postMountTools）" hint="可选。逗号分隔的工具 ID，挂槽/更新/切分支后按顺序执行。">
                    <input aria-label="挂载后钩子" value={(p.postMountTools??[]).join(', ')} placeholder="例如：my-rider-config" onChange={e=>{const list=e.target.value.split(/[\s,，]+/).map(s=>s.trim()).filter(Boolean);patch({postMountTools:list.length?list:undefined});}}/>
                  </Field>
                </div>
                {value.pools.some(savedPool=>savedPool.id===p.id&&normalizeRoot(savedPool.root)===normalized)&&<SlotsAdmin key={`${p.id}:${normalized}:slots`} id={p.id} onError={onError} onOpenVhdx={()=>setSection('vhdx')}/>}
                <div className="edit-actions">
                  <Button size="sm" variant="ghost" onClick={()=>setDraft({...draft,pools:draft.pools.filter((_,i)=>i!==index)})}><Trash2 size={13}/>移除此工程池</Button></div></div>;})}
            <div style={{marginTop:14}}><Button size="sm" onClick={()=>setDraft({...draft,pools:[...draft.pools,{id:`pool-${Date.now().toString(36)}`,label:'新工程池',root:''}]})}><Plus size={13}/>添加工程池</Button></div></>}
          {section==='runtime'&&<><p className="muted">启动时和每次执行工具前都会自动检查下面这些工具；缺哪一项，用到它的操作就会被拦住，可以在这里一键安装，不会改系统 PATH。</p>
            <RuntimeDeps view={deps} onDeps={onDeps}/>
            <div className="settings-card"><h2>自定义运行时路径（可选）</h2>
              <div className="form-grid-2">
                {(Object.keys(draft.runtime) as (keyof Settings['runtime'])[]).map(k=><Field key={k} label={{python:'Python 可执行文件',node:'Node 可执行文件',toolsetRoot:'FiLauncher 目录',poolEntry:'工作副本池程序（pack.mjs）'}[k]} hint={k==='poolEntry'?'留空使用随 FiLauncher 内置的工作副本池；只在调试其他版本的池引擎时填写。':k==='toolsetRoot'?'一般不用改：这套工具随 FiLauncher 一起安装。':'留空就用自动检测或内置安装的版本。'}><input value={plainPath(draft.runtime[k])} placeholder={k==='python'||k==='node'?'自动':undefined} onChange={e=>setDraft({...draft,runtime:{...draft.runtime,[k]:plainPath(e.target.value)}})}/></Field>)}
              </div>
            </div>
            <div className="info-box">缺了会怎样：Python 影响全部工程操作和生成构建；Node、工作副本池入口影响查看工程状态、准备、打开工程或目录、更新、执行工具、占用跟踪和收工释放（含自动收工），本地工程不需要这两项；SVN、CMake、Git 只在对应操作里用到。内置安装放在 FiLauncher 数据目录的 deps 下，从官方公网地址下载，核对文件大小和 SHA-256、试运行通过后才启用。工作副本池随 FiLauncher 一起安装，不单独下载。</div></>}
          {section==='service'&&<>{kernelHealth&&<div className="settings-card"><h2>当前内核节点<span className={`badge ${kernelHealth.mode==='headless'?'info':'ready'}`}>{platformLabel(kernelHealth.platform)} · {kernelHealth.mode==='headless'?'无头':'桌面'}</span></h2><p>名称：{activeNode?.name||'本机'}{activeNode?.url?<> · 地址：<code>{activeNode.url}</code></>:null}<br/>主机：{kernelHealth.hostname||'-'} · 版本：v{kernelHealth.version||'-'}</p><div className="tool-card-meta"><span className="tool-meta-pill">桌面：{capabilities.desktop?'支持':'不支持'}</span><span className="tool-meta-pill">GUI 启动：{capabilities.guiLaunch?'支持':'不支持'}</span><span className="tool-meta-pill">打开目录：{capabilities.openDirectory?'支持':'不支持'}</span><span className="tool-meta-pill">快速启动：{capabilities.palette?'支持':'不支持'}</span><span className="tool-meta-pill">自动更新：{capabilities.updater?'支持':'不支持'}</span><span className="tool-meta-pill">依赖安装：{capabilities.depsInstall?'支持':'不支持'}</span><span className="tool-meta-pill">占用跟踪：{capabilities.occupancy?'支持':'不支持'}</span></div></div>}<div className="settings-card"><h2>本机能力接口</h2><p>{httpMode?'远程/托管 filauncherd 通过 HTTP API 与 SSE 事件流提供相同能力，所有请求均使用 Authorization: Bearer 令牌认证（令牌绝不写入 URL）。':'仅监听 127.0.0.1，端口在启动时分配，通过当前用户的数据目录发现。'}</p><p>HTTP 调用需要 Bearer 凭据。凭据只供本机适配器读取，不在界面显示，不开放跨域。</p><code>discovery.json · 每次服务启动轮换凭据</code></div><div className="settings-card"><h2>同一套能力，两个入口</h2><p>GUI 和 HTTP 均可准备工程、启动应用、执行工具、查询任务与收工释放；占用跟踪明细可从 /api/occupancy 查询。</p></div></>}
          {section==='appearance'&&<><Field label="主题"><select value={draft.appearance.theme} onChange={e=>setDraft({...draft,appearance:{...draft.appearance,theme:e.target.value}})}><option value="system">跟随系统</option><option value="dark">深色</option><option value="light">浅色</option></select></Field>{capabilities.desktop?<><p>关闭窗口隐藏到托盘。退出不会关闭 IDE，也不会收工；再次启动后继续跟踪占用，空闲超过宽限期才自动收工。</p><Button onClick={()=>{if(native&&!httpMode)void invoke('quit').catch(e=>onError(String(e)));else onError('预览页面不会退出本机应用。')}}>退出 FiLauncher</Button><div className="info-box">首版不设置开机启动。自动更新在“软件更新”中查看，托盘菜单也可以检查更新。</div></>:<div className="info-box">当前连接的是无头/远程服务节点（{kernelHealth?.hostname||activeNode?.name||'remote'}），不包含桌面托盘与退出本机应用操作。</div>}</>}
        </div>}
      </div>
    </section>
  </div>;
}

const depStateName:Record<string,string>={ok:'正常',missing:'缺失',outdated:'版本过低',unchecked:'检查中',installing:'安装中',queued:'排队中'};
const depSourceName:Record<string,string>={settings:'设置指定',bundled:'内置安装',system:'系统 PATH'};
function RuntimeDeps({view,onDeps}:{view:DepsView|null;onDeps:(call:()=>Promise<DepsView>)=>Promise<unknown>}) {
  if(!view)return <p className="muted"><Loader2 size={13} className="spin"/> 正在读取依赖状态…</p>;
  const missing=installableDeps(view).filter(d=>d.id!=='pool');
  const row=(d:Dep)=>{
    const bad=d.state==='missing'||d.state==='outdated',running=d.state==='installing'||d.state==='queued';
    return <div className={`runtime-dep-row${bad?' warn':''}`} key={d.id} aria-label={`依赖 ${d.label}`}>
      <div className="runtime-dep-main">
        <div className="runtime-dep-title">
          <strong>{d.label}</strong>
          <span className={`badge ${d.state==='ok'?'ready':bad?'blocked':'working'}`}>{running&&<Loader2 size={11} className="spin"/>}{depStateName[d.state]??d.state}</span>
          {d.state==='ok'&&<span className="muted runtime-dep-ver">{d.version?`v${d.version} · `:''}{depSourceName[d.source??'']??d.source}</span>}
        </div>
        {(d.purpose||d.path||d.message)&&<div className="runtime-dep-meta">
          {d.purpose&&<span className="muted">{d.purpose}{d.min?` · 需要 ${d.min}+`:''}</span>}
          {d.state==='ok'&&d.path&&<code title={d.path}>{d.path}</code>}
          {d.message&&<span role={bad?'alert':undefined} className={bad?'param-warn':'muted'}>{d.message}</span>}
        </div>}
        {d.lastError&&<div className="error-box">上次安装失败：{d.lastError}</div>}
        {d.state==='installing'&&d.progress&&<div className="runtime-dep-progress"><small>{depProgress(d)}</small>{d.progress.phase==='downloading'&&d.progress.total>0&&<progress max={d.progress.total} value={d.progress.received} aria-label={`${d.label} 下载进度`} style={{width:'100%'}}/>}</div>}
      </div>
      <div className="runtime-dep-actions">
        {bad&&d.installable&&<Button size="sm" variant="default" onClick={()=>void onDeps(()=>depCall(d.id,'install'))}><Download size={14}/>安装 {d.installVersion}{d.size?`（${formatBytes(d.size)}）`:''}</Button>}
        {running&&<Button size="sm" onClick={()=>void onDeps(()=>depCall(d.id,'cancel'))}>取消</Button>}
      </div>
    </div>;
  };
  return <div className="runtime-deps-block">
    <div className="runtime-deps-toolbar">
      <Button size="sm" disabled={view.checking} onClick={()=>void onDeps(()=>depsCall('check'))}>{view.checking?<Loader2 size={14} className="spin"/>:<RefreshCw size={14}/>}重新检查</Button>
      {missing.length>0&&<Button size="sm" variant="default" onClick={()=>void onDeps(()=>depsCall('install'))}><Download size={14}/>安装全部缺失项（{missing.length}）</Button>}
      {view.checkedAt&&<small className="muted">上次检查 {new Date(view.checkedAt*(view.checkedAt<1e12?1000:1)).toLocaleString()}</small>}
      {!view.installSupported&&<small className="muted">当前系统只做检查；内置下载安装仅支持 Windows。</small>}
    </div>
    <div className="runtime-dep-list">{view.items.map(row)}</div>
  </div>;
}
