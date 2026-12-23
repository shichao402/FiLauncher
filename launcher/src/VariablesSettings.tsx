import { useMemo, useRef, useState } from 'react';
import { Button } from './components/ui/button';
import { Combobox } from './components/ui/combobox';
import { LAUNCH_VARS, VAR_LAYERS, launchVarValues, NO_VALUE, renderVars, type DepsView, type Project, type Settings } from './lib/api';

/** 只由维护执行时注入、工程卡上没有对应字段的变量；速查页不臆造取值，也不按「配置缺失」报错。 */
const RUNTIME_INJECTED=new Set(['pool.PresetBranches','slot.Id','slot.Revision','pool.*','slot.*']);

/** 设置 → 变量速查：按 L0-L3 分层列出变量、每个变量此刻的实际值，并可输入任意文本实时预览替换结果。 */
export function VariablesSettings({settings,projects,deps}:{settings:Settings;projects:Project[];deps:DepsView|null}) {
  const [projectId,setProjectId]=useState(()=>projects[0]?.id??'');
  const [text,setText]=useState('"C:/Apps/Rider/bin/rider64.exe" {projectRoot}\n{physicalPath}');
  const box=useRef<HTMLTextAreaElement>(null);
  const project=useMemo(()=>projects.find(p=>p.id===projectId)??null,[projects,projectId]);
  const projectOptions=useMemo(()=>projects.map(p=>({
    value:p.id,
    label:p.name||p.branch||p.root||p.id,
    desc:p.inspection.path||p.root||'',
    hideCode:true,
  })),[projects]);
  const values=useMemo(()=>launchVarValues(project,settings,deps),[project,settings,deps]);
  const preview=useMemo(()=>renderVars(text,values),[text,values]);
  const insert=(name:string)=>{
    const token=`{${name}}`;
    const el=box.current;
    const start=el?.selectionStart??text.length,end=el?.selectionEnd??text.length;
    const next=text.slice(0,start)+token+text.slice(end);
    setText(next);
    requestAnimationFrame(()=>{el?.focus();const caret=start+token.length;el?.setSelectionRange(caret,caret);});
  };
  return <div className="var-page">
    <p className="muted">启动命令和工作目录里可以用 <code>{'{变量名}'}</code> 引用下面的变量。变量作用域是逐层叠加的：内层可见外层全部变量，每层只新增自己的键。表格按 L0-L3 分层列出每个变量的含义和当前实际值；点变量名可把它插入到下方输入框，输入任意文本即可实时预览替换后的结果。</p>
    <div className="field"><span>当前工程</span>
      <Combobox
        ariaLabel="选择工程以查看变量实际值"
        value={projectId}
        options={projectOptions}
        allowCustom={false}
        disabled={!projects.length}
        placeholder={projects.length?'搜索并选择工程…':'（还没有工程）'}
        onChange={setProjectId}
      />
      <small>L1 层的变量随这里选择的工程变化；L2/L3 层由执行时上下文里拿到的池/槽实例叠加，不属于工程卡字段，这里不臆造取值。工程未刷新或未挂槽时，物理路径可能还没有值。</small>
    </div>
    <div className="settings-card"><h2>变量速查</h2>
      {VAR_LAYERS.map(layer=>{
        const vars=LAUNCH_VARS.filter(v=>v.layer===layer.layer);
        return <section className="var-layer" key={layer.layer}>
          <div className="var-layer-head"><h3>{layer.title}</h3><small>{layer.reach}</small></div>
          <div className="var-table" role="table" aria-label={layer.title}>
            <div className="var-head" role="row"><span>变量</span><span>取值</span><span>说明</span></div>
            {vars.map(v=>{
              const injected=RUNTIME_INJECTED.has(v.name);
              const value=values[v.name]??'';
              const empty=value==='';
              const shown=injected?'（运行时注入）':empty?NO_VALUE:value;
              return <div className="var-row" role="row" key={v.name}>
                <button className="var-name mono" title="插入到下方输入框" onClick={()=>insert(v.name)}>{`{${v.name}}`}</button>
                <span className={`var-value mono${empty&&!injected?' is-empty':''}${injected?' is-injected':''}`} title={shown}>{shown}</span>
          <span className="var-desc"><span className={`badge ${v.scope==='per-project'?'info':'origin'}`}>{v.scope==='per-project'?'随工程':'随运行时'}</span>{v.desc}</span>
              </div>;
            })}
          </div>
        </section>;
      })}
      <div className="info-box">{'{physicalPath}'} 始终给物理真实路径，不受「允许使用链接入口打开工程」开关影响；{'{projectRoot}'} 会随该开关在物理槽位和稳定分支入口之间切换。变量值始终作为一个完整参数传入，带空格也不用另加引号。L2/L3 层的变量（含 {'{pool.RootPath}'} 等池/槽实例内置属性与 pool.*、slot.* 命名空间变量）由执行时上下文里拿到的池/槽实例叠加：有实例就有值，没有实例时引用会被渲染器拒绝。</div>
    </div>
    <div className="settings-card"><h2>替换预览</h2>
      <div className="field"><span>输入含变量的文本</span>
        <textarea ref={box} className="mono var-input" rows={3} spellCheck={false} value={text} onChange={e=>setText(e.target.value)} aria-label="变量测试输入"/>
        <small>点上方变量名可插入到光标处。未知变量原样保留并在下方提示；取值不可用时显示为「{NO_VALUE}」，实际启动会报错。</small>
      </div>
      <div className="field"><span>预览当前实际值</span>
        <pre className="mono var-output" aria-label="替换结果">{preview.text}</pre>
        {preview.unknown.length>0&&<div className="error-box">未知变量：{[...new Set(preview.unknown)].map(n=>`{${n}}`).join('、')}</div>}
      {preview.text.includes(NO_VALUE)&&<div className="error-box">有变量当前没有可用值，用这个命令启动会被拒绝；请先配置对应工具运行时或刷新/挂槽工程。</div>}
      </div>
      <div className="edit-actions"><Button size="sm" variant="ghost" onClick={()=>setText('')}>清空输入</Button></div>
    </div>
  </div>;
}
