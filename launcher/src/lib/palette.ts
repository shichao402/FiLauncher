import { active, appIssue, directoryIssue, effectiveProjectTarget, isChain, isGit, isInternal, isLocal, isProvider, isSelfManaged, projectLabel, projectTargetLabel, rootKey, toolCategory, toolCategoryLabel, type Pool, type Profile, type Project, type Task } from './api';

/** 快速启动的动作：卡片上的应用，或打开目录。 */
export const DIR_ACTION='dir';
/** 独立运行工具（脱离工程卡片）的历史键前缀。 */
export const STANDALONE_PROJECT_ID='__tool__';
export type PaletteAction={id:string;label:string;words:string[]};
export type Candidate={key:string;project:Project|null;standalone?:boolean;action:PaletteAction;score:number;issue:string;used:number};

const norm=(s:string)=>s.normalize('NFKC').toLocaleLowerCase();
const SEPARATORS=/[\s_\-./\\]+/;
const collator=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});

function profileToAction(a:Profile):PaletteAction {
  const label=a.label||a.id;
  const words=[
    ...norm(label).split(/\s+/),
    norm(label).replace(/\s+/g,''),
    norm(a.id),
    ...norm(a.id).split(SEPARATORS),
  ].filter(Boolean);
  return {id:a.id,label,words:[...new Set(words)]};
}

/** 卡片能用的动作：卡片按钮里有、且已配置的应用（按钮顺序），最后是打开目录。入口没配置的应用也列出，由 issue 说明原因。 */
export function actionsFor(p:Project,profiles:Profile[]):PaletteAction[] {
  const buttons=p.effectiveButtons??p.buttons;
  const apps=buttons.map(id=>profiles.find(a=>a.id===id&&!isProvider(a)&&!isInternal(a))).filter((a):a is Profile=>!!a);
  return [...apps.map(profileToAction),
    {id:DIR_ACTION,label:'打开目录',words:['dir','directory','folder']}];
}
/** 动作按名称/ID 词段前缀匹配：r 是 Rider，d 是打开目录，git/svn/build 匹配 git-tool/svn-tool/cmake-build。 */
function actionScore(token:string,action:PaletteAction) {
  let best=0;
  for(const w of action.words){
    if(w===token)return 100;
    if(w.startsWith(token))best=Math.max(best,90);
  }
  return best;
}
type ProjectText={segments:string[];whole:string[];words:string[]};
function projectText(p:Project):ProjectText {
  const branch=p.branch||p.inspection.branch||'';
  const folder=isSelfManaged(p)?(p.root??'').split('/').filter(Boolean).pop()??'':'';
  const subBranches=(p.inspection.subRepos??[]).map(s=>s.branch??'');
  const whole=[branch,p.name,folder,p.inspection.gitOwner??'',p.inspection.gitRepo??'',...p.tags,...subBranches].map(norm).filter(Boolean);
  const words=isSelfManaged(p)?(isGit(p)?['direct','git','local']:['direct','local']):['pool'];
  return {whole,segments:[...new Set(whole.flatMap(s=>s.split(SEPARATORS)).filter(Boolean))],words};
}
/** 分支按 _ 等分隔符切段：段完全相同 100，段前缀 80，整串前缀 70，来源（git/local/pool）前缀 60，
 * 两个字符以上的词才做子串匹配（rel 命中 Release，1106 命中日期段）40；单个字符只做前缀，避免结果太乱。 */
function projectScore(token:string,text:ProjectText) {
  let best=0;
  for(const s of text.segments){if(s===token)return 100;if(s.startsWith(token))best=Math.max(best,80);else if(token.length>1&&s.includes(token))best=Math.max(best,40);}
  for(const w of text.whole){if(w.startsWith(token))best=Math.max(best,70);else if(token.length>1&&w.includes(token))best=Math.max(best,40);}
  if(token.length>1&&text.words.some(w=>w.startsWith(token)))best=Math.max(best,60);
  return best;
}
export const tokenize=(query:string)=>norm(query).trim().split(/\s+/).filter(Boolean);
const useKey=(projectId:string,actionId:string)=>`${projectId}|${actionId}`;

export type MatchContext={profiles:Profile[];tasks?:Task[];history?:History;limit?:number};
/** 工程 × 动作 + 独立工具的候选。每个词要么匹配工程、要么匹配动作，顺序无关；全部词都匹配上才出现。
 * 排序：匹配程度 → 可用的在前 → 这一组合上次使用时间 → 工程上次使用时间 → 置顶 → 名称 → 按钮顺序。
 * 输入为空时只给最近用过的组合。 */
export function matchCandidates(projects:Project[],query:string,ctx:MatchContext):Candidate[] {
  const tokens=tokenize(query),history=ctx.history??{},limit=ctx.limit??50;
  const projectUsed:Record<string,number>={};
  for(const [key,at] of Object.entries(history)){const id=key.split('|')[0];projectUsed[id]=Math.max(projectUsed[id]??0,at);}
  const busy=new Map((ctx.tasks??[]).filter(active).map(t=>[t.projectId,t]));
  const list:(Candidate&{order:number;pinned:boolean;named:boolean})[]=[];
  for(const p of projects){
    const text=projectText(p),actions=actionsFor(p,ctx.profiles);
    actions.forEach((action,order)=>{
      const used=history[useKey(p.id,action.id)]??0;
      let score=0,named=false;
      if(tokens.length){
        for(const token of tokens){
          const byAction=actionScore(token,action),s=Math.max(projectScore(token,text),byAction);
          if(!s)return;
          score+=s;named||=byAction>0;
        }
      }else if(!used)return;
      const task=busy.get(p.id);
        const issue=task?(task.action==='inspect'?'正在刷新这个工程状态，稍后再试':'这个工程有操作正在执行，等它结束再打开'):action.id===DIR_ACTION?directoryIssue(p):appIssue(p,ctx.profiles.find(a=>a.id===action.id));
      list.push({key:useKey(p.id,action.id),project:p,action,score,issue,used,order,pinned:p.pinned,named});
    });
  }

  // 独立工具候选：工具与工具链不再强绑定工程卡片，搜索工具名或分类即可脱离卡片运行（需工程的工具在 Step 2 指定工程或目录）；标记 internal 的内部积木不直接暴露。
  ctx.profiles.filter(a=>!isProvider(a)&&!isInternal(a)).forEach((profile,order)=>{
    const action=profileToAction(profile);
    const catWords=[norm(toolCategory(profile)),norm(toolCategoryLabel(profile.category)),'tool','工具',...(isChain(profile)?['chain','工具链']:[])].filter(Boolean);
    const standaloneAction:PaletteAction={...action,words:[...new Set([...action.words,...catWords])]};
    const key=useKey(STANDALONE_PROJECT_ID,profile.id);
    const used=history[key]??0;
    let score=0;
    if(tokens.length){
      let matchedOwn=false;
      for(const token of tokens){
        const own=actionScore(token,action);
        const cat=token.length>=2&&catWords.some(w=>w===token||w.startsWith(token))?60:0;
        const s=Math.max(own,cat);
        if(!s)return;
        if(own>0)matchedOwn=true;
        score+=s;
      }
      if(!matchedOwn&&tokens.length===1&&tokens[0].length<2)return;
    }else if(!used)return;
    const targetMode=effectiveProjectTarget(profile,ctx.profiles);
    // 需要指定工程的工具在同时存在已挂接工程候选时稍排后，避免单字母查询顶掉常用工程卡。
    const adjustedScore=tokens.length?(targetMode==='none'?score:Math.max(1,score-15)):score;
    const issue=isChain(profile)
      ?((profile.steps?.length??0)>0?'':'工具链还没有配置步骤，请先在「设置 → 工具」添加')
      :(profile.command.trim()?'':'工具启动命令未配置，请先在「设置 → 工具」填写');
    list.push({key,project:null,standalone:true,action:standaloneAction,score:adjustedScore,issue,used,order:1000+order,pinned:false,named:true});
  });

  // 有词点名了应用（daily r 的 r），就只留点到应用的组合；否则 r 同时命中标签 Review 时，同一工程的其他应用也会混进来。
  const kept=list.some(c=>c.named)?list.filter(c=>c.named):list;
  const recent=(c:Candidate)=>projectUsed[c.project?.id??STANDALONE_PROJECT_ID]??0;
  const titleOf=(c:Candidate)=>c.project?projectLabel(c.project):c.action.label;
  const idOf=(c:Candidate)=>c.project?.id??`${STANDALONE_PROJECT_ID}:${c.action.id}`;
  kept.sort((a,b)=>b.score-a.score||Number(!!a.issue)-Number(!!b.issue)||b.used-a.used||recent(b)-recent(a)||Number(b.pinned)-Number(a.pinned)
    ||collator.compare(titleOf(a),titleOf(b))||idOf(a).localeCompare(idOf(b))||a.order-b.order);
  return kept.slice(0,tokens.length?limit:6).map(({order:_order,pinned:_pinned,named:_named,...c})=>c);
}

/** 独立工具候选的说明行：分类 + 工具链步骤数 + 工程绑定要求。 */
export function describeStandalone(profile?:Profile|null,allApps?:Profile[]):string {
  if(!profile)return '独立工具';
  const cat=toolCategoryLabel(profile.category);
  const mode=effectiveProjectTarget(profile,allApps);
  const chainTag=isChain(profile)?`工具链 · ${(profile.steps?.length??0)} 步 · `:'';
  const modeHint=mode==='none'?'独立运行，无需工程':mode==='optional'?'独立运行（可选目标工程或目录）':'独立运行 · 回车后指定工程或目录';
  return `${cat} · ${chainTag}${projectTargetLabel(mode)} · ${modeHint}`;
}

/** 候选的说明行：所在工程池或本地目录，加上状态；不可用时由界面另外显示原因。 */
export function describe(p:Project,pools:Pool[]=[]):string {
  const where=isGit(p)?`Git 工程 · ${p.inspection.gitOwner?`${p.inspection.gitOwner}/`:''}${p.inspection.gitRepo??p.root??''}`:isLocal(p)?`本地工程 · ${p.root??''}`:(pools.find(x=>rootKey(x.root)===rootKey(p.poolRoot??''))?.label??p.poolRoot??'工程池');
  const branch=projectLabel(p)!==p.branch&&p.branch?` · ${p.branch}`:'';
  const pinned=(p.pinnedSlot===true||p.origin==='copy')?` · 独占槽位${p.inspection.slotId?` ${p.inspection.slotId}`:''}`:'';
  const state=p.inspection.state==='ready'?'就绪':p.inspection.state==='unmounted'&&p.origin!=='copy'?'未挂槽，打开时自动分配槽位':p.inspection.reason??'待刷新';
  return `${where}${branch}${pinned} · ${state}`;
}

/** 快速启动的使用记录（工程 ID|动作 → 毫秒时间戳），主窗口和面板同源共用，主窗口打开应用也会记一笔。 */
export type History=Record<string,number>;
const HISTORY_STORAGE='filauncher.palette.history';
const HISTORY_LIMIT=100;
export function loadHistory(storage:Pick<Storage,'getItem'>|undefined=globalThis.localStorage):History {
  try{
    const raw=JSON.parse(storage?.getItem(HISTORY_STORAGE)??'{}');
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return {};
    return Object.fromEntries(Object.entries(raw).filter((e):e is [string,number]=>typeof e[1]==='number'&&e[0].includes('|')));
  }catch{return {};}
}
export function recordUse(projectId:string,actionId:string,storage:Pick<Storage,'getItem'|'setItem'>|undefined=globalThis.localStorage,now=Date.now()):History {
  const next={...loadHistory(storage),[useKey(projectId,actionId)]:now};
  const kept=Object.fromEntries(Object.entries(next).sort((a,b)=>b[1]-a[1]).slice(0,HISTORY_LIMIT));
  try{storage?.setItem(HISTORY_STORAGE,JSON.stringify(kept));}catch{/* 存储不可用时不记录 */}
  return kept;
}

/** 录入快捷键：与原生侧 palette::parse 同一格式（修饰键按 Ctrl、Alt、Shift、Win 排序，键名取 KeyboardEvent.code 的写法）。
 * 只按了修饰键返回 null（继续等）；没带 Ctrl、Alt、Win 或按键不能用时返回 { error }。 */
const NAMED_KEYS=new Set(['Space','Backquote','Minus','Equal','BracketLeft','BracketRight','Backslash','Semicolon','Quote','Comma','Period','Slash','Insert','Home','End','PageUp','PageDown','Pause']);
export function hotkeyFromEvent(e:Pick<KeyboardEvent,'code'|'ctrlKey'|'altKey'|'shiftKey'|'metaKey'>):string|{error:string}|null {
  if(/^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(e.code))return null;
  const key=/^Key[A-Z]$/.test(e.code)?e.code.slice(3):/^Digit\d$/.test(e.code)?e.code.slice(5):/^F([1-9]|1\d|2[0-4])$/.test(e.code)||NAMED_KEYS.has(e.code)?e.code:'';
  if(!key)return {error:`${e.code||'这个键'} 不能用作呼出键`};
  if(!e.ctrlKey&&!e.altKey&&!e.metaKey)return {error:'需要同时按住 Ctrl、Alt 或 Win 其中一个'};
  return [e.ctrlKey&&'Ctrl',e.altKey&&'Alt',e.shiftKey&&'Shift',e.metaKey&&'Win',key].filter(Boolean).join('+');
}

/** 录制时的实时预览：把当前看到的修饰键与按键拼成可见文本，做到所见即所得。
 * keydown 时带上正在按下的主键；keyup（phase='up'）时只保留仍按着的修饰键。 */
export function hotkeyPreview(e:Pick<KeyboardEvent,'code'|'ctrlKey'|'altKey'|'shiftKey'|'metaKey'>,phase:'down'|'up'='down'):string {
  const mods=[e.ctrlKey&&'Ctrl',e.altKey&&'Alt',e.shiftKey&&'Shift',e.metaKey&&'Win'].filter(Boolean) as string[];
  if(phase==='up')return mods.join('+');
  if(/^(Control|Alt|Shift|Meta|OS)(Left|Right)?$/.test(e.code))return mods.join('+');
  const key=/^Key[A-Z]$/.test(e.code)?e.code.slice(3):/^Digit\d$/.test(e.code)?e.code.slice(5):/^F([1-9]|1\d|2[0-4])$/.test(e.code)||NAMED_KEYS.has(e.code)?e.code:'';
  return [...mods,key].filter(Boolean).join('+');
}

/** 手动输入快捷键文本的解析：把 "win+Space"、"alt+space" 之类识别成与原生 palette::parse
 * 同一格式的规范组合（修饰键按 Ctrl、Alt、Shift、Win 排序）。用于系统保留键等录不出来的组合，
 * 让用户直接输入。无法识别返回 { error }。 */
const TEXT_MODS:Record<string,string>={'ctrl':'Ctrl','control':'Ctrl','alt':'Alt','shift':'Shift','win':'Win','super':'Win','meta':'Win','cmd':'Win'};
const TEXT_KEYS=new Set([...NAMED_KEYS,'Backquote','`']);
const TEXT_ALIASES:Record<string,string>={'`':'Backquote','spacebar':'Space','esc':'Escape'};
export function parseHotkeyText(raw:string):string|{error:string} {
  const parts=raw.split('+').map(x=>x.trim()).filter(Boolean);
  if(parts.length<2)return {error:'至少写一个修饰键和一个按键，例如 Alt+Space'};
  const keyRaw=parts[parts.length-1];
  const modsRaw=parts.slice(0,-1);
  const lower=keyRaw.toLowerCase();
  const named=[...TEXT_KEYS].find(k=>k.toLowerCase()===lower);
  const key=TEXT_ALIASES[lower]??(named??null)
    ??(/^[a-z]$/.test(lower)?lower.toUpperCase():null)
    ??(/^f([1-9]|1\d|2[0-4])$/.test(lower)?lower.toUpperCase():null)
    ??(/^\d$/.test(keyRaw)?keyRaw:null);
  if(!key)return {error:`按键「${keyRaw}」不能用作呼出键`};
  const mods=new Set<string>();
  for(const m of modsRaw){
    const norm=TEXT_MODS[m.toLowerCase()];
    if(!norm)return {error:`不认识的修饰键「${m}」，可用 Ctrl、Alt、Shift、Win`};
    mods.add(norm);
  }
  if(!mods.has('Ctrl')&&!mods.has('Alt')&&!mods.has('Win'))return {error:'需要带 Ctrl、Alt 或 Win'};
  return ['Ctrl','Alt','Shift','Win'].filter(x=>mods.has(x)).concat(key).join('+');
}
