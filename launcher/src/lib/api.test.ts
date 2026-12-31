import { describe, expect, it } from 'vitest';
import { autoTrack, branchDirName, canonicalGroupKeys, clampGrace, DEFAULT_SORT, effectiveLinkName, filterProjects, formatBytes, groupProjects, holdBadge, LAUNCH_VARS, launchVarValues, loadGroupKeys, loadSort, lockPolicyLabel, mutexKeys, mutexOverlaps, NO_VALUE, normalizeRoot, plainPath, previewDeps, previewSettings, previewUpdate, renderVars, rootKey, saveGroupKeys, saveSort, sortProjects, taskLockConflict, trackExcludeArgList, updateBusy, updateSummary, validLinkName, type Pool, type Project, type UpdateView } from './api';
const projects:Project[]=[
  {id:'a',poolId:'pool-a',poolRoot:'D:/lite',branch:'App_Daily',name:'Daily 开发',tags:['Review'],buttons:[],pinned:false,inspection:{state:'ready',path:'D:/lite/work/App_Daily'}},
  {id:'b',poolId:'pool-b',poolRoot:'E:/full',branch:'trunk',name:'trunk',tags:[],buttons:[],pinned:true,setIds:['s1'],inspection:{state:'unchecked'}},
];
describe('project card filtering',()=>{
  const sets=[{id:'s1',label:'核心集',pools:[],rules:[],buttons:[]}];
  it('matches multiple keywords across branch and tags',()=>expect(filterProjects(projects,'daily review').map(p=>p.id)).toEqual(['a']));
  it('filters by project set and matches set labels',()=>{
    expect(filterProjects(projects,'','s1',sets).map(p=>p.id)).toEqual(['b']);
    expect(filterProjects(projects,'核心集','',sets).map(p=>p.id)).toEqual(['b']);
  });
  it('normalizes full-width input',()=>expect(filterProjects(projects,'ＤＡＩＬＹ').map(p=>p.id)).toEqual(['a']));
  it('sorts pinned first',()=>expect(filterProjects(projects,'').map(p=>p.id)).toEqual(['b','a']));
});
describe('automatic occupancy program',()=>{
  it('uses a native entry as written',()=>expect(autoTrack('"C:/Program Files/R/rider64.exe" {projectRoot}')).toBe('C:/Program Files/R/rider64.exe'));
  it('ignores scripts and interpreters',()=>{
    expect(autoTrack('D:\\tools\\open.cmd {projectRoot}')).toBe('不识别（脚本入口）');
    expect(autoTrack('cmd /c x.bat')).toBe('不识别（解释器入口）');
    expect(autoTrack('"C:/Python313/python.exe" run.py')).toBe('不识别（解释器入口）');
  });
it('explains PATH commands and empty commands',()=>{
    expect(autoTrack('code {projectRoot}')).toContain('解析为 EXE');
    expect(autoTrack('   ')).toBe('未填写启动命令');
  });
  it('normalizes track exclude args',()=>{
    expect(trackExcludeArgList('-batchmode, -nographics; -batchmode')).toEqual(['-batchmode', '-nographics']);
    expect(trackExcludeArgList('')).toEqual([]);
    expect(trackExcludeArgList([' -batchmode ', ''])).toEqual(['-batchmode']);
  });
});
describe('update view',()=>{
  const next={planId:'p',version:'0.1.2+2',code:2,mandatory:false,releaseNotes:'',releaseNotesUrl:''};
  const view=(patch:Partial<UpdateView>):UpdateView=>({...previewUpdate,enabled:true,channel:'stable',currentCode:1,message:null,...patch});
  it('formats bytes',()=>{expect(formatBytes(0)).toBe('0 B');expect(formatBytes(1536)).toBe('1.5 KB');expect(formatBytes(5*1024*1024)).toBe('5.0 MB');});
  it('explains disabled builds',()=>expect(updateSummary(previewUpdate)).toContain('不接入更新'));
  it('shows download progress',()=>expect(updateSummary(view({phase:'downloading',available:next,progress:{received:512,total:1024,bytesPerSecond:0}}))).toBe('正在下载 512 B / 1.0 KB（50%）'));
  it('explains that a downloaded update installs and restarts automatically when idle',()=>expect(updateSummary(view({phase:'downloaded',available:next}))).toContain('空闲后会自动安装并重启'));
  it('explains that local builds require manual install after download',()=>expect(updateSummary(view({phase:'downloaded',currentCode:0,available:next}))).toContain('本地构建不会自动覆盖'));
  it('marks mandatory updates',()=>expect(updateSummary(view({phase:'available',available:{...next,mandatory:true}}))).toBe('发现新版本 v0.1.2+2（必须更新）。'));
  it('treats engine calls as busy',()=>{expect(updateBusy(view({phase:'checking'}))).toBe(true);expect(updateBusy(view({phase:'downloaded'}))).toBe(false);});
});
describe('root normalization',()=>{
  it('unifies separators, trailing slashes and drive case',()=>{
    expect(normalizeRoot('d:\\workspace\\Demo-Pool-Full\\')).toBe('D:/workspace/Demo-Pool-Full');
    expect(normalizeRoot('E:/demo-pool-full//branch/')).toBe('E:/demo-pool-full/branch');
    expect(normalizeRoot('e:')).toBe('E:/');
    expect(normalizeRoot('E:\\')).toBe('E:/');
    expect(normalizeRoot('\\\\nas\\pool\\')).toBe('//nas/pool');
    expect(normalizeRoot('/data/pool/')).toBe('/data/pool');
    expect(normalizeRoot('/')).toBe('/');
  });
  it('compares roots case-insensitively',()=>expect(rootKey('D:\\Pool\\')).toBe(rootKey('d:/pool')));
  it('shows windows verbatim paths without the \\\\?\\ prefix',()=>{
    expect(plainPath('\\\\?\\D:\\workspace\\FiLauncher')).toBe('D:\\workspace\\FiLauncher');
    expect(plainPath('\\\\?\\UNC\\nas\\share\\pool')).toBe('\\\\nas\\share\\pool');
    expect(plainPath('\\\\?\\unc\\nas\\share')).toBe('\\\\nas\\share');
    expect(plainPath('D:/workspace/FiLauncher')).toBe('D:/workspace/FiLauncher');
    expect(plainPath('\\\\nas\\share\\pool')).toBe('\\\\nas\\share\\pool');
    expect(plainPath('  ')).toBe('');
  });
});
describe('grouping',()=>{
  const all:Project[]=[...projects,{...projects[1],id:'c',branch:'App_Daily',origin:'pool'}];
  it('fixes key order regardless of selection order',()=>{
    expect(canonicalGroupKeys(['branch','pool'])).toEqual(['pool','branch']);
    expect(canonicalGroupKeys(['pool','branch'])).toEqual(['pool','branch']);
    expect(canonicalGroupKeys(['nope','origin'])).toEqual(['origin']);
  });
  it('puts local projects in their own pool group and origin',()=>{
    const local:Project={...projects[0],id:'l',origin:'local',poolId:undefined,poolRoot:undefined,root:'D:/workspace/Demo_Trunk1',branch:'',name:'Demo_Trunk1'};
    const pools:Pool[]=[{id:'full',label:'全量仓',root:'e:\\full\\'}];
    expect(groupProjects([...all,local],['pool'],pools).map(g=>[g.label,g.projects.length])).toEqual([['D:/lite',1],['全量仓',2],['本地工程',1]]);
    expect(groupProjects([...all,local],['origin']).map(g=>[g.label,g.projects.length])).toEqual([['池化',3],['本地',1]]);
    expect(groupProjects([local],['branch'])[0].label).toBe('（未知分支）');
    expect(filterProjects([...all,local],'本地 demo_trunk1').map(p=>p.id)).toEqual(['l']);
    expect(sortProjects([...all,local],{key:'pool',dir:'asc'},{pools}).filter(p=>!p.pinned).map(p=>p.id)).toEqual(['l','a']);
  });
  it('builds identical groups for different selection orders',()=>{
    const a=groupProjects(all,['branch','pool']);const b=groupProjects(all,['pool','branch']);
    expect(a.map(g=>g.key)).toEqual(b.map(g=>g.key));
    expect(a.map(g=>g.key)).toEqual(['pool=d%3A%2Flite&branch=App_Daily','pool=e%3A%2Ffull&branch=trunk','pool=e%3A%2Ffull&branch=App_Daily']);
  });
  it('labels pools by settings and returns one group when nothing selected',()=>{
    const pools:Pool[]=[{id:'full',label:'全量仓',root:'e:\\full\\'}];
    expect(groupProjects(all,['pool'],pools).map(g=>[g.label,g.projects.length])).toEqual([['D:/lite',1],['全量仓',2]]);
    expect(groupProjects(all,[])).toEqual([{key:'',label:'',parts:[],projects:all}]);
  });
  it('orders groups by the first project in the sorted list, following the chosen sort',()=>{
    const pools:Pool[]=[{id:'full',label:'全量仓',root:'e:\\full\\'}];
    expect(groupProjects(all,['pool'],pools).map(g=>g.label)).toEqual(['D:/lite','全量仓']);
    const sorted=sortProjects(all,{key:'name',dir:'asc'},{pools});
    expect(groupProjects(sorted,['pool'],pools).map(g=>g.label)).toEqual(['全量仓','D:/lite']);
  });
  it('persists canonical keys locally',()=>{
    const data=new Map<string,string>();const storage={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);}};
    expect(saveGroupKeys(['branch','pool'],storage)).toEqual(['pool','branch']);
    expect(data.get('filauncher.groupBy')).toBe('["pool","branch"]');
    expect(loadGroupKeys(storage)).toEqual(['pool','branch']);
    data.set('filauncher.groupBy','not json');expect(loadGroupKeys(storage)).toEqual([]);
  });
});

describe('sorting',()=>{
  const row=(id:string,patch:Partial<Project>&{state?:string}={}):Project=>{const {state='ready',...rest}=patch;return {...projects[0],id,branch:id,name:id,tags:[],pinned:false,...rest,inspection:{state}};};
  const list=[row('RelPub_S10',{poolRoot:'E:/full'}),row('RelPub_S2',{state:'blocked'}),row('trunk',{pinned:true,state:'unchecked',poolRoot:'E:/full'}),row('App_Daily',{state:'unchecked'})];
  const ids=(ps:Project[])=>ps.map(p=>p.id);
  it('keeps pinned first and compares names numerically',()=>{
    expect(ids(sortProjects(list))).toEqual(['trunk','App_Daily','RelPub_S2','RelPub_S10']);
    expect(ids(sortProjects(list,{key:'name',dir:'desc'}))).toEqual(['trunk','RelPub_S10','RelPub_S2','App_Daily']);
  });
  it('orders states by readiness and breaks ties by name',()=>{
    expect(ids(sortProjects(list,{key:'state',dir:'asc'}))).toEqual(['trunk','RelPub_S10','App_Daily','RelPub_S2']);
    expect(ids(sortProjects(list,{key:'state',dir:'desc'}))).toEqual(['trunk','RelPub_S2','App_Daily','RelPub_S10']);
  });
  it('sorts pools by their configured label',()=>{
    const pools:Pool[]=[{id:'full',label:'A 全量',root:'e:\\full'},{id:'lite',label:'B 精简',root:'D:/lite/'}];
    expect(ids(sortProjects(list,{key:'pool',dir:'asc'},{pools}))).toEqual(['trunk','RelPub_S10','App_Daily','RelPub_S2']);
  });
  it('puts projects without recent activity last in either direction',()=>{
    const lastActive={RelPub_S2:5,RelPub_S10:9};
    expect(ids(sortProjects(list,{key:'recent',dir:'desc'},{lastActive}))).toEqual(['trunk','RelPub_S10','RelPub_S2','App_Daily']);
    expect(ids(sortProjects(list,{key:'recent',dir:'asc'},{lastActive}))).toEqual(['trunk','RelPub_S2','RelPub_S10','App_Daily']);
  });
  it('does not mutate the input',()=>{const before=ids(list);sortProjects(list,{key:'branch',dir:'desc'});expect(ids(list)).toEqual(before);});
  it('ranks unmounted right after ready',()=>{
    const mixed=[row('b1',{state:'blocked'}),row('u1',{state:'unmounted'}),row('c1',{state:'unchecked'}),row('r1')];
    expect(ids(sortProjects(mixed,{key:'state',dir:'asc'}))).toEqual(['r1','u1','c1','b1']);
    expect(ids(sortProjects(mixed,{key:'state',dir:'desc'}))).toEqual(['b1','c1','u1','r1']);
  });
  it('persists the choice and falls back on bad data',()=>{
    const data=new Map<string,string>();const storage={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v);}};
    expect(loadSort(storage)).toEqual(DEFAULT_SORT);
    expect(saveSort({key:'recent',dir:'asc'},storage)).toEqual({key:'recent',dir:'asc'});
    expect(loadSort(storage)).toEqual({key:'recent',dir:'asc'});
    data.set('filauncher.sort','{"key":"recent"}');expect(loadSort(storage)).toEqual({key:'recent',dir:'desc'});
    data.set('filauncher.sort','{"key":"size","dir":"asc"}');expect(loadSort(storage)).toEqual(DEFAULT_SORT);
    data.set('filauncher.sort','not json');expect(loadSort(storage)).toEqual(DEFAULT_SORT);
  });
});

describe('occupancy badge',()=>{
  const now=1_000_000_000;
  const ready={state:'ready'};
  const occ=(patch:Partial<NonNullable<Project['occupancy']>>)=>({state:'active',signals:[],sessions:1,adopted:false,...patch});
  it('shows what keeps a project in use',()=>{
    const b=holdBadge({inspection:ready,occupancy:occ({signals:['rider64.exe #42']})},now);
    expect(b).toMatchObject({text:'使用中',on:true});expect(b?.title).toContain('rider64.exe #42');
    expect(holdBadge({inspection:ready,occupancy:occ({})},now)?.title).toContain('刚启动');
  });
  it('counts down the grace period in whole minutes',()=>{
    expect(holdBadge({inspection:ready,occupancy:occ({state:'idle',releaseAt:now+17*60_000+1})},now)?.text).toBe('空闲 · 18 分钟后自动收工');
    expect(holdBadge({inspection:ready,occupancy:occ({state:'idle',releaseAt:now+30_000})},now)?.text).toBe('空闲 · 即将自动收工');
    expect(holdBadge({inspection:ready,occupancy:occ({state:'releasing'})},now)?.text).toBe('正在自动收工');
  });
  it('mentions adopted protections left by an earlier run',()=>expect(holdBadge({inspection:ready,occupancy:occ({adopted:true,state:'idle',releaseAt:now+60*60_000})},now)?.title).toContain('上次运行遗留'));
  it('shows pinned slot protection instead of an automatic release countdown',()=>{
    const pinned={origin:'pool' as const,pinnedSlot:true,inspection:ready};
    expect(holdBadge({...pinned,occupancy:occ({state:'idle'})},now)?.text).toBe('空闲 · 独占锁定');
    expect(holdBadge({...pinned,occupancy:occ({})},now)?.text).toBe('使用中');
    expect(holdBadge({...pinned,copyPending:true},now)).toBeNull();
    const legacyCopy={origin:'copy' as const,inspection:ready};
    expect(holdBadge({...legacyCopy,occupancy:occ({state:'idle'})},now)?.text).toBe('空闲 · 独占锁定');
  });
  it('falls back to pool holds that Launcher does not own',()=>{
    const b=holdBadge({inspection:{state:'ready',held:true,lease:{tag:'crash-replay',until:'forever'}},occupancy:null},now);
    expect(b).toMatchObject({text:'池中保留',on:false});expect(b?.title).toContain('crash-replay（至 长期）');expect(b?.title).toContain('不会自动收工');
    expect(holdBadge({inspection:ready,occupancy:null},now)?.text).toBe('未占用');
    expect(holdBadge({inspection:{state:'unmounted'},occupancy:null},now)).toBeNull();
  });
  it('clamps the grace minutes like the native validator expects',()=>{
    expect(clampGrace('45')).toBe(45);expect(clampGrace(0)).toBe(1);expect(clampGrace(99999)).toBe(1440);
    expect(clampGrace('12.6')).toBe(13);expect(clampGrace('')).toBe(30);expect(clampGrace('abc')).toBe(30);
  });
});

describe('launch variables',()=>{
  const pool:Project={...projects[0],id:'pool',origin:'pool',poolRoot:'D:/lite',branch:'trunk',
    inspection:{state:'ready',path:'D:/lite/work/trunk',physicalPath:'G:/slots/s03'}};
  const settings=structuredClone(previewSettings);
  it('lists the physical path variable',()=>{
    expect(LAUNCH_VARS.map(v=>v.name)).toContain('physicalPath');
    expect(LAUNCH_VARS.find(v=>v.name==='physicalPath')?.scope).toBe('per-project');
  });
  it('groups variables into L0-L3 layers and drops the removed poolKind',()=>{
    expect(LAUNCH_VARS.find(v=>v.name==='poolKind')).toBeUndefined();
    expect(LAUNCH_VARS.find(v=>v.name==='physicalPath')?.layer).toBe(1);
    expect(LAUNCH_VARS.find(v=>v.name==='pool.RootPath')?.layer).toBe(2);
    expect(LAUNCH_VARS.find(v=>v.name==='slot.Id')?.layer).toBe(3);
    expect(LAUNCH_VARS.find(v=>v.name==='poolRoot')).toBeUndefined();
    expect(LAUNCH_VARS.find(v=>v.name==='slotId')).toBeUndefined();
    expect(LAUNCH_VARS.map(v=>v.layer)).toEqual([...LAUNCH_VARS.map(v=>v.layer)].sort());
    expect(LAUNCH_VARS.map(v=>v.name)).toContain('pool.*');
    expect(LAUNCH_VARS.map(v=>v.name)).toContain('slot.*');
  });
  it('computes runtime and pool-layer values without inventing slot-layer ones',()=>{
    const v=launchVarValues(pool,settings,previewDeps);
    expect(v.python).toBe('C:/deps/python');
    expect(v.node).toBe('C:/deps/node');
    expect(v.poolEntry).toBe(`${settings.runtime.toolsetRoot}/pool-engine/dist/pack.mjs`);
    expect(v['pool.RootPath']).toBe('D:/workspace/Pool-Lite');
    expect(v['pool.SvnRoot']).toBe('');
    expect(v['pool.Id']).toBe('pool-a');
    expect(v['pool.NodePath']).toBe('C:/deps/node');
    expect(v['slot.Id']).toBe('');
    expect(v['slot.Revision']).toBe('');
    expect(v['pool.PresetBranches']).toBe('');
    expect(v.poolRoot).toBeUndefined();
    expect(v.slotId).toBeUndefined();
  });
  it('keeps physicalPath physical while the link option flips projectRoot',()=>{
    const off=launchVarValues(pool,settings,previewDeps);
    expect(off.physicalPath).toBe('G:/slots/s03');
    expect(off.projectRoot).toBe('G:/slots/s03');
    expect(off.target).toBeUndefined();
    const on=launchVarValues(pool,{...settings,launch:{allowLinks:true}},previewDeps);
    expect(on.physicalPath).toBe('G:/slots/s03');
    expect(on.projectRoot).toBe('D:/lite/work/trunk');
  });
  it('uses the registered directory for a local project and reads branch from inspection',()=>{
    const local:Project={...projects[0],id:'local',origin:'local',root:'D:/Demo_Trunk1',branch:'',
      inspection:{state:'ready',path:'D:/Demo_Trunk1',physicalPath:'D:/Demo_Trunk1',branch:'branches/foo'}};
    const v=launchVarValues(local,settings,previewDeps);
    expect(v.physicalPath).toBe('D:/Demo_Trunk1');
    expect(v.projectRoot).toBe('D:/Demo_Trunk1');
    expect(v.branch).toBe('branches/foo');
  });
  it('falls back to configured runtime paths and the logical entry when not yet inspected',()=>{
    const v=launchVarValues({...pool,inspection:{state:'unchecked'}},settings,null);
    expect(v.python).toBe(settings.runtime.python);
    expect(v.node).toBe(settings.runtime.node);
    expect(v.toolsetRoot).toBe(settings.runtime.toolsetRoot);
    expect(v.physicalPath).toBe('');
    expect(v.projectRoot).toBe('D:/lite/work/trunk');
  });
  it('validates ASCII link names and keeps Chinese display names decoupled',()=>{
    expect(branchDirName('S2/Season:2026')).toBe('S2_Season_2026');
    expect(validLinkName('trunk-verify')).toBe(true);
    expect(validLinkName('DemoCoreOnly_Feature3')).toBe(true);
    expect(validLinkName('s2.v1_ok')).toBe(true);
    for(const bad of ['Trunk验收','a b','a/b','abc.','-abc','..',''])expect(validLinkName(bad)).toBe(false);
    expect(effectiveLinkName({branch:'trunk',name:'Trunk验收',customName:true})).toBe('trunk');
    expect(effectiveLinkName({branch:'trunk',name:'Trunk验收',customName:true,linkName:'trunk-verify'})).toBe('trunk-verify');
    expect(effectiveLinkName({branch:'trunk',name:'DemoCoreOnly_Feature3',customName:true})).toBe('DemoCoreOnly_Feature3');
  });
  it('renders values one pass, reports unknown names and flags empty values',()=>{
    const values={projectRoot:'D:/p',physicalPath:'G:/s',node:''};
    expect(renderVars('{projectRoot} {physicalPath}',values)).toEqual({text:'D:/p G:/s',unknown:[]});
    expect(renderVars('{node} {what}',values)).toEqual({text:`${NO_VALUE} {what}`,unknown:['what']});
    expect(renderVars('x{projectRoot}',{projectRoot:'y{projectRoot}'}).text).toBe('xy{projectRoot}');
    expect(renderVars('{pool.RootPath} {slot.bind_svn_branch} {pool.Nope}',
      {'pool.RootPath':'D:/pool','slot.bind_svn_branch':'trunk'}))
      .toEqual({text:`D:/pool trunk {pool.Nope}`,unknown:['pool.Nope']});
  });
});

describe('mutex keys (multiple groups)',()=>{
  it('normalizes a single string, a comma/space separated string and arrays',()=>{
    expect(mutexKeys(undefined)).toEqual([]);
    expect(mutexKeys('build-editor')).toEqual(['build-editor']);
    expect(mutexKeys('build-editor, unity-editor  abc')).toEqual(['build-editor','unity-editor','abc']);
    expect(mutexKeys(['build-editor','unity-editor','build-editor'])).toEqual(['build-editor','unity-editor']);
    expect(mutexKeys(['a,b',' c '])).toEqual(['a','b','c']);
  });
  it('matches when two tools share at least one key, not when disjoint or empty',()=>{
    expect(mutexOverlaps(['build-editor','unity-editor'],'unity-editor')).toBe(true);
    expect(mutexOverlaps('build-editor',['build-editor','abc'])).toBe(true);
    expect(mutexOverlaps(['a','b'],['c','d'])).toBe(false);
    expect(mutexOverlaps(undefined,['a'])).toBe(false);
    expect(mutexOverlaps(['a'],undefined)).toBe(false);
  });
});

describe('lockConflict helpers',()=>{
  it('parses unified lockConflict from task result and ignores absent/malformed results',()=>{
    expect(taskLockConflict(undefined)).toBeNull();
    expect(taskLockConflict({result:{ok:false,result:{failed:true}}})).toBeNull();
    const parsed=taskLockConflict({
      result:{ok:false,result:{failed:true,lockConflict:{phase:'runtime',toolId:'svn-tool',toolLabel:'SVN 工具',policy:'kill-and-retry',needsRecovery:true,recoveryAttempted:1,summary:'文件被占用',lockedFiles:['D:/a/foo.dll'],lockedProcesses:[{pid:10,name:'Unity.exe',source:'file-handle'}]}}},
    });
    expect(parsed).toEqual({
      phase:'runtime',toolId:'svn-tool',toolLabel:'SVN 工具',policy:'kill-and-retry',needsRecovery:true,
      recoveryAttempted:1,summary:'文件被占用',
      lockedFiles:['D:/a/foo.dll'],lockedProcesses:[{pid:10,name:'Unity.exe',source:'file-handle'}],
    });
    expect(lockPolicyLabel('stop')).toContain('停止');
    expect(lockPolicyLabel('cleanup-and-stop')).toContain('清理');
    expect(lockPolicyLabel('kill-and-retry')).toContain('解锁续传');
  });
});

