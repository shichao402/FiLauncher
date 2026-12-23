import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Button } from './components/ui/button';
import { Combobox, type ComboboxOption } from './components/ui/combobox';
import { isChain, isProvider, type ParamDef, type Profile } from './lib/api';
import { formatStaticOptionsText, parseStaticOptionsText } from './lib/params';

/** 设置 → 工具：可视化配置工具（含工具链）的交互式参数（paramDefs），统一服务于卡片弹窗、快速启动二次确认、工具链步骤与定时任务。 */
export function ParamDefsEditor({
  profile,
  allApps,
  onChange,
}: {
  profile: Profile;
  allApps: Profile[];
  onChange: (next: ParamDef[]) => void;
}) {
  const defs = profile.paramDefs ?? [];
  const [rawText, setRawText] = useState<Record<number, string>>({});

  // 可用作动态提供器的工具：排除自身与工具链，参数提供器优先分组排前。
  const providerOptions = useMemo<ComboboxOption[]>(() => {
    const candidates = allApps.filter(a => a.id !== profile.id && !isChain(a));
    const providers = candidates.filter(a => isProvider(a)).map(a => ({
      value: a.id,
      label: a.label,
      group: '参数提供器（推荐）',
    }));
    const regulars = candidates.filter(a => !isProvider(a)).map(a => ({
      value: a.id,
      label: a.label,
      group: '其他原子工具',
    }));
    return [...providers, ...regulars];
  }, [allApps, profile.id]);

  const patchAt = (index: number, patch: Partial<ParamDef>) => {
    onChange(defs.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= defs.length) return;
    const next = [...defs];
    const [picked] = next.splice(from, 1);
    next.splice(to, 0, picked);
    setRawText({});
    onChange(next);
  };
  const removeAt = (index: number) => {
    setRawText({});
    onChange(defs.filter((_, i) => i !== index));
  };
  const addParam = () => {
    const used = new Set(defs.map(d => d.name));
    let n = defs.length + 1;
    let name = `param${n}`;
    while (used.has(name)) { n++; name = `param${n}`; }
    onChange([...defs, { name, label: '', required: false, allowCustom: true }]);
  };

  return (
    <div className="field" aria-label="交互参数配置">
      <span>交互参数（可选）</span>
      <small>
        配置后，在工程卡片点击或快速启动选中此工具时都会弹出参数选择（自动记住历史值并按最后使用时间排序）；
        定时任务编排也会复用这里的静态/动态候选。在启动命令或参数里用 <code>{'{参数名}'}</code> 引用，非必填留空时自动连同前导 <code>--flag</code> 一并剔除。
      </small>
      {defs.map((def, idx) => {
        const text = rawText[idx] ?? formatStaticOptionsText(def.options);
        const hasStatic = Boolean(def.options?.length);
        const hasProvider = Boolean(def.provider);
        const allowCustom = typeof def.allowCustom === 'boolean' ? def.allowCustom : (!hasStatic && !hasProvider);
        return (
          <div className="param-def-card" key={`${idx}-${def.name}`} aria-label={`参数定义 ${def.name || idx + 1}`}>
            <div className="param-def-head">
              <strong>参数 #{idx + 1} · {def.name ? `{${def.name}}` : '未命名'}</strong>
              <div className="edit-actions">
                <Button size="sm" variant="ghost" aria-label={`上移参数 ${idx + 1}`} disabled={idx === 0} onClick={() => move(idx, idx - 1)}><ArrowUp size={13} /></Button>
                <Button size="sm" variant="ghost" aria-label={`下移参数 ${idx + 1}`} disabled={idx === defs.length - 1} onClick={() => move(idx, idx + 1)}><ArrowDown size={13} /></Button>
                <Button size="sm" variant="ghost" aria-label={`删除参数 ${idx + 1}`} onClick={() => removeAt(idx)}><Trash2 size={13} /></Button>
              </div>
            </div>
            <div className="param-def-grid">
              <label className="field">
                <span>参数名（变量名）</span>
                <input
                  className="mono"
                  aria-label={`参数 ${idx + 1} 变量名`}
                  value={def.name}
                  placeholder="type"
                  spellCheck={false}
                  onChange={e => patchAt(idx, { name: e.target.value.trim() })}
                />
              </label>
              <label className="field">
                <span>显示名称</span>
                <input
                  aria-label={`参数 ${idx + 1} 显示名称`}
                  value={def.label ?? ''}
                  placeholder="例如：构建类型"
                  onChange={e => patchAt(idx, { label: e.target.value || undefined })}
                />
              </label>
              <label className="field">
                <span>默认值（可选，支持 {'{branch}'} 等变量）</span>
                <input
                  className="mono"
                  aria-label={`参数 ${idx + 1} 默认值`}
                  value={def.default ?? ''}
                  placeholder="例如：tiny 或 {branch}"
                  spellCheck={false}
                  onChange={e => patchAt(idx, { default: e.target.value || undefined })}
                />
              </label>
            </div>
            <div className="param-def-checks">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={def.required ?? false}
                  onChange={e => patchAt(idx, { required: e.target.checked })}
                />
                必填（为空时阻止执行）
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={allowCustom}
                  onChange={e => patchAt(idx, { allowCustom: e.target.checked })}
                />
                允许手动输入候选以外的值
              </label>
            </div>
            <label className="field">
              <span>静态预设候选（可选，每行一项：值 或 值 | 显示名 | 说明）</span>
              <textarea
                rows={3}
                className="mono"
                aria-label={`参数 ${idx + 1} 静态候选`}
                value={text}
                spellCheck={false}
                placeholder={'debug | Debug 构建 | 常规开发构建\nrelease | Release 构建'}
                onChange={e => {
                  const nextText = e.target.value;
                  setRawText(prev => ({ ...prev, [idx]: nextText }));
                  const parsed = parseStaticOptionsText(nextText);
                  patchAt(idx, { options: parsed.length ? parsed : undefined });
                }}
              />
            </label>
            <div className="param-def-grid">
              <div className="field">
                <span>动态候选提供器（辅助工具，可选）</span>
                <Combobox
                  ariaLabel={`参数 ${idx + 1} 动态提供器`}
                  value={def.provider ?? ''}
                  options={providerOptions}
                  allowCustom={false}
                  clearable
                  placeholder="不使用动态获取（输入关键字可筛选辅助工具）"
                  onChange={next => patchAt(idx, { provider: next || undefined })}
                />
                <small>辅助工具向 stdout 输出 JSON 数组即可：<code>["aaa","bbb"]</code> 或 <code>[{'{"value":"aaa","label":"说明"}'}]</code>。</small>
              </div>
              {def.provider && (
                <label className="field">
                  <span>提供器附加参数（可选）</span>
                  <input
                    className="mono"
                    aria-label={`参数 ${idx + 1} 提供器附加参数`}
                    value={def.providerParams ?? ''}
                    placeholder="例如：--kind targets"
                    spellCheck={false}
                    onChange={e => patchAt(idx, { providerParams: e.target.value || undefined })}
                  />
                </label>
              )}
            </div>
          </div>
        );
      })}
      <div className="edit-actions">
        <Button size="sm" onClick={addParam}><Plus size={13} />添加交互参数</Button>
      </div>
    </div>
  );
}
