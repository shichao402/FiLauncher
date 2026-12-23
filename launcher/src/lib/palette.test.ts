import { describe, expect, it } from 'vitest';
import { previewSettings, type Project, type Task } from './api';
import { actionsFor, describe as describeProject, hotkeyFromEvent, hotkeyPreview, loadHistory, matchCandidates, parseHotkeyText, recordUse, tokenize } from './palette';

/** 示例登记的 8 张卡片：两个工程池各 4 个分支。 */
const card=(poolId:'pool-a'|'pool-b',branch:string):Project=>({
  id:`${poolId}-${branch}`,poolId,poolRoot:poolId==='pool-a'?'D:/workspace/Demo-Pool-Lite':'D:/workspace/Demo-Pool-Full',origin:'pool',branch,name:branch,tags:poolId==='pool-b'?['完整']:[],pinned:false,issue:null,occupancy:null,
  buttons:poolId==='pool-b'?['rider','cursor','unity','builder']:['rider','cursor','builder'],
  inspection:{state:'ready',path:`D:/workspace/Demo-Pool-${poolId==='pool-a'?'Lite':'Full'}/work/${branch}`}});
const cards:Project[]=[
  card('pool-a','RelQA_S2_20261116'),card('pool-a','RelPub_S2_20261106'),card('pool-a','RelPub_S1_20260727'),card('pool-a','trunk'),
  card('pool-b','RelPub_S1_20260727'),card('pool-b','trunk'),card('pool-b','RelPub_S2_20261106'),card('pool-b','RelQA_S2_20261116'),
];
const profiles=[
  ...previewSettings.apps,
  {id:'unity',label:'Unity',category:'general',command:'"C:/Apps/unity/unity.exe" {projectRoot}',track:'',console:false,runMode:'detach' as const,cwd:'{projectRoot}'},
  {id:'builder',label:'Builder',category:'general',command:'"C:/Apps/builder/bp.exe" {projectRoot}',track:'',console:false,runMode:'detach' as const,cwd:'{projectRoot}'},
];
const pools=previewSettings.pools.map(p=>p.id==='pool-b'?{...p,label:'示例工程池 B',root:'D:/workspace/Demo-Pool-Full'}:p);
const pick=(query:string,history={},tasks:Task[]=[])=>matchCandidates(cards,query,{profiles,history,tasks});
const names=(query:string,history={})=>pick(query,history).map(c=>c.project?`${c.action.label}·${c.project.poolId}·${c.project.branch}`:`${c.action.label}·standalone`);

describe('palette matching on the real cards',()=>{
  it('s2 u finds Unity on both S2 branches with Unity attached, last used first',()=>{
    expect(names('s2 u')).toEqual(['Unity·pool-b·RelPub_S2_20261106','Unity·pool-b·RelQA_S2_20261116']);
    expect(names('s2 u',{'pool-b-RelQA_S2_20261116|unity':2,'pool-b-RelPub_S2_20261106|rider':1})[0]).toBe('Unity·pool-b·RelQA_S2_20261116');
    expect(names('u s2')).toEqual(names('s2 u'));
  });
  it('narrows with substrings, segments and tags',()=>{
    expect(names('qa u')).toEqual(['Unity·pool-b·RelQA_S2_20261116']);
    expect(names('t u')).toEqual(['Unity·pool-b·trunk']);
    expect(names('pub s2 r')).toEqual(['Rider·pool-a·RelPub_S2_20261106','Rider·pool-b·RelPub_S2_20261106']);
    expect(names('完整 s2 r')).toEqual(['Rider·pool-b·RelPub_S2_20261106','Rider·pool-b·RelQA_S2_20261116']);
    expect(names('1106 c')).toEqual(['Cursor·pool-a·RelPub_S2_20261106','Cursor·pool-b·RelPub_S2_20261106']);
    expect(names('s2 d')).toHaveLength(4);
  });
  it('a bare branch lists all its actions with no validation issues',()=>{
    const all=pick('s1');
    expect(all).toHaveLength(9);
    expect(all.every(c=>!c.issue)).toBe(true);
    expect(pick('s1',{'pool-b-RelPub_S1_20260727|unity':5})[0].key).toBe('pool-b-RelPub_S1_20260727|unity');
  });
  it('single letters only match prefixes, unknown words match nothing',()=>{
    expect(pick('y')).toEqual([]);
    expect(pick('s2 zzz')).toEqual([]);
    expect(pick('s2 c u')).toEqual([]);
  });
  it('a word that names an app keeps only that app even if it also hits a tag',()=>{
    const tagged={...card('pool-a','App_Daily'),tags:['Review']};
    expect(matchCandidates([tagged],'daily r',{profiles}).map(c=>c.action.id)).toEqual(['rider']);
    expect(matchCandidates([tagged],'review',{profiles})).toHaveLength(4);
  });
  it('empty input shows recent pairs only',()=>{
    expect(pick('')).toEqual([]);
    expect(pick('',{'pool-a-trunk|rider':3,'pool-b-RelPub_S2_20261106|unity':9,'gone|rider':10}).map(c=>c.key)).toEqual(['pool-b-RelPub_S2_20261106|unity','pool-a-trunk|rider']);
  });
  it('explains why an action cannot run',()=>{
    expect(pick('t r').every(c=>!c.issue)).toBe(true);
    const noCommand={...card('pool-a','App_Daily'),buttons:['builder']};
    const unready=matchCandidates([{...noCommand,inspection:{...noCommand.inspection,state:'blocked',reason:'需处理'}}],'daily b',{profiles});
    expect(unready[0].issue).toBeTruthy();
    const emptyCmd=matchCandidates([noCommand],'daily b',{profiles:profiles.map(p=>p.id==='builder'?{...p,command:''}:p)});
    expect(emptyCmd[0].issue).toContain('启动命令');
    const busy=pick('qa u',{},[{id:'t1',projectId:'pool-b-RelQA_S2_20261116',branch:'RelQA_S2_20261116',action:'inspect',state:'working',message:'刷新中',startedAt:1,lines:[]}]);
    expect(busy[0].issue).toContain('正在刷新');
    const unmounted={...card('pool-b','App_Next'),inspection:{state:'unmounted'}};
    expect(matchCandidates([unmounted],'next u',{profiles})[0].issue).toBe('');
    expect(describeProject(unmounted,pools)).toContain('未挂槽');
    expect(describeProject(cards[6],pools)).toBe('示例工程池 B · 就绪');
  });
  it('never lists a pending slot card as ready to open and describes pinned slots',()=>{
    const pending:Project={...cards[0],id:'pool-feat2',name:'Feature2',origin:'pool',pinnedSlot:true,copyId:'f2',copyPending:true};
    expect(matchCandidates([pending],'feature2',{profiles}).every(c=>c.issue.includes('独立槽位尚未就绪'))).toBe(true);
    const unmounted={...pending,copyPending:false,inspection:{state:'unmounted'}};
    expect(matchCandidates([unmounted],'feature2 d',{profiles})[0].issue).toBe('');
    expect(describeProject({...pending,copyPending:false,inspection:{state:'ready',slotId:'s02'}},pools)).toContain('独占槽位 s02');
  });
  it('lists only actions available on the card',()=>{
    expect(actionsFor(cards[0],profiles).map(a=>a.id)).toEqual(['rider','cursor','builder','dir']);
    expect(actionsFor(cards[6],profiles).map(a=>a.id)).toEqual(['rider','cursor','unity','builder','dir']);
    expect(tokenize('  S2   Ｕ ')).toEqual(['s2','u']);
  });
  it('matches standalone tools by id/name/category without polluting project pair queries',()=>{
    const extraProfiles=[
      ...profiles,
      {id:'svn-tool',label:'SVN 工具',category:'general',projectTarget:'required' as const,command:'python toolset.py',params:'svn-tool --project-root {projectRoot}',cwd:'{projectRoot}',track:'',console:true},
      {id:'git-tool',label:'Git 工具',category:'general',projectTarget:'required' as const,command:'python toolset.py',params:'git-tool --project-root {projectRoot}',cwd:'{projectRoot}',track:'',console:true},
    ];
    const svnHits=matchCandidates(cards,'svn',{profiles:extraProfiles});
    expect(svnHits.map(c=>`${c.action.id}:${c.standalone?'standalone':c.project?.id}`)).toEqual(['svn-tool:standalone']);
    const gitHits=matchCandidates(cards,'git',{profiles:extraProfiles});
    expect(gitHits.some(c=>c.action.id==='git-tool'&&c.standalone)).toBe(true);
    const catHits=matchCandidates(cards,'通用',{profiles:extraProfiles});
    expect(catHits.filter(c=>c.standalone).map(c=>c.action.id)).toEqual(expect.arrayContaining(['svn-tool','git-tool']));
  });
});

describe('palette history',()=>{
  const memory=()=>{const data=new Map<string,string>();return {getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>void data.set(k,v)};};
  it('records uses and keeps the newest 100',()=>{
    const storage=memory();
    for(let i=0;i<105;i++)recordUse(`p${i}`,'rider',storage,i);
    const history=loadHistory(storage);
    expect(Object.keys(history)).toHaveLength(100);
    expect(history['p104|rider']).toBe(104);
    expect(history['p0|rider']).toBeUndefined();
  });
  it('ignores damaged storage',()=>{
    expect(loadHistory({getItem:()=>'not json'})).toEqual({});
    expect(loadHistory({getItem:()=>'[1,2]'})).toEqual({});
    expect(loadHistory({getItem:()=>JSON.stringify({'a|b':1,bad:2,'c|d':'x'})})).toEqual({'a|b':1});
  });
});

describe('hotkey recording',()=>{
  const key=(code:string,mods:Partial<Record<'ctrlKey'|'altKey'|'shiftKey'|'metaKey',boolean>>={})=>hotkeyFromEvent({code,ctrlKey:false,altKey:false,shiftKey:false,metaKey:false,...mods});
  it('produces the same format as the native parser',()=>{
    expect(key('Space',{altKey:true,shiftKey:true})).toBe('Alt+Shift+Space');
    expect(key('KeyK',{ctrlKey:true,altKey:true})).toBe('Ctrl+Alt+K');
    expect(key('KeyO',{metaKey:true,altKey:true})).toBe('Alt+Win+O');
    expect(key('Digit7',{altKey:true})).toBe('Alt+7');
    expect(key('F12',{ctrlKey:true})).toBe('Ctrl+F12');
    expect(key('Backquote',{ctrlKey:true,altKey:true})).toBe('Ctrl+Alt+Backquote');
  });
  it('waits on modifiers and refuses unusable combos',()=>{
    expect(key('AltLeft',{altKey:true})).toBeNull();
    expect(key('ShiftRight',{shiftKey:true})).toBeNull();
    expect(key('KeyA',{shiftKey:true})).toEqual({error:expect.stringContaining('Ctrl、Alt 或 Win')});
    expect(key('Enter',{altKey:true})).toEqual({error:expect.stringContaining('不能用作呼出键')});
    expect(key('F25',{altKey:true})).toEqual({error:expect.any(String)});
  });
  it('previews the exact combo as it is being pressed',()=>{
    expect(hotkeyPreview({code:'AltLeft',ctrlKey:false,altKey:true,shiftKey:false,metaKey:false})).toBe('Alt');
    expect(hotkeyPreview({code:'ShiftLeft',ctrlKey:false,altKey:true,shiftKey:true,metaKey:false})).toBe('Alt+Shift');
    expect(hotkeyPreview({code:'Space',ctrlKey:false,altKey:true,shiftKey:true,metaKey:true})).toBe('Alt+Shift+Win+Space');
  });
  it('shows only remaining modifiers on keyup',()=>{
    expect(hotkeyPreview({code:'Space',ctrlKey:false,altKey:true,shiftKey:false,metaKey:false},'up')).toBe('Alt');
    expect(hotkeyPreview({code:'AltLeft',ctrlKey:false,altKey:false,shiftKey:false,metaKey:false},'up')).toBe('');
  });
});

describe('parseHotkeyText',()=>{
  it('recognizes manual combos into canonical format',()=>{
    expect(parseHotkeyText('win+Space')).toBe('Win+Space');
    expect(parseHotkeyText('alt+space')).toBe('Alt+Space');
    expect(parseHotkeyText(' ctrl + shift + k ')).toBe('Ctrl+Shift+K');
    expect(parseHotkeyText('win+alt+o')).toBe('Alt+Win+O');
    expect(parseHotkeyText('ctrl+alt+`')).toBe('Ctrl+Alt+Backquote');
    expect(parseHotkeyText('alt+F12')).toBe('Alt+F12');
    expect(parseHotkeyText('alt+7')).toBe('Alt+7');
  });
  it('accepts aliases and rejects invalid input',()=>{
    expect(parseHotkeyText('super+spacebar')).toBe('Win+Space');
    expect(parseHotkeyText('Space')).toEqual({error:expect.any(String)});
    expect(parseHotkeyText('shift+k')).toEqual({error:expect.stringContaining('Ctrl')});
    expect(parseHotkeyText('foo+k')).toEqual({error:expect.any(String)});
    expect(parseHotkeyText('win+Enter')).toEqual({error:expect.any(String)});
  });
});

describe('internal tools visibility',()=>{
  it('hides internal tools from both project actions and standalone palette search',()=>{
    const internalTool={id:'app-workcopy-prepare',label:'准备工作副本',internal:true,category:'project',command:'py prep',track:'',console:false,cwd:'{projectRoot}'};
    const p={...cards[0],buttons:[...cards[0].buttons,'app-workcopy-prepare']};
    const all=[...profiles,internalTool];
    expect(actionsFor(p,all).some(a=>a.id==='app-workcopy-prepare')).toBe(false);
    expect(matchCandidates([p],'workcopy',{profiles:all})).toEqual([]);
    expect(matchCandidates([p],'准备工作副本',{profiles:all})).toEqual([]);
  });
});
