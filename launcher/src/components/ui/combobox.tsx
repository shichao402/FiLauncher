import { useMemo, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { Combobox as BaseCombobox } from '@base-ui/react/combobox';
import { Check, ChevronDown, Loader2, X } from 'lucide-react';
import {
  filterSelectOptions,
  formatOptionText,
  optionCodeText,
  optionPrimaryText,
  type SelectOption,
} from '../../lib/params';

export type ComboboxOption = SelectOption;

export type ComboboxProps = {
  /** 受控唯一值来源；所有界面展示都从该值与 options 派生。 */
  value: string;
  onChange: (value: string) => void;
  options: ComboboxOption[];
  /** 是否允许提交候选项以外的自定义输入。false 时输入仅做文本筛选，选中候选后才写入 value。 */
  allowCustom?: boolean;
  /** 是否允许清空当前值（显示一键清空按钮）。 */
  clearable?: boolean;
  /** 选完立即清空显示（适合「添加步骤…」类动作型选择器）。 */
  clearOnSelect?: boolean;
  /** 收起态展示策略：label 显示可读标签（默认仅限候选时），value 显示原始值（默认允许自定义时）。 */
  displayMode?: 'label' | 'value';
  /** 是否在控件下方外显最近历史快捷条（严格仅渲染 source === 'history'，无历史不占位）。 */
  showRecentChips?: boolean;
  maxRecentChips?: number;
  loading?: boolean;
  disabled?: boolean;
  required?: boolean;
  placeholder?: string;
  emptyText?: string;
  ariaLabel?: string;
  className?: string;
  inputClassName?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** 按 Enter 确认当前字段后触发（供多字段表单串联焦点跳转或末项提交）。 */
  onConfirm?: (committedValue: string) => void;
  /** 按 Ctrl+Enter / Cmd+Enter 时触发立即提交。 */
  onQuickSubmit?: (committedValue: string) => void;
};

const SOURCE_BADGE: Record<NonNullable<SelectOption['source']>, { text: string; title: string }> = {
  history: { text: '近', title: '最近使用' },
  dynamic: { text: '动', title: '动态候选' },
  static: { text: '预', title: '静态预设' },
  custom: { text: '输', title: '自定义输入' },
};

function assignRef(ref: Ref<HTMLInputElement> | undefined, node: HTMLInputElement | null) {
  if (!ref) return;
  if (typeof ref === 'function') ref(node);
  else (ref as { current: HTMLInputElement | null }).current = node;
}

/** 全应用统一的可筛选选择控件（基于 @base-ui/react/combobox + Floating UI + Portal）：
 * - 浮层通过 Portal 挂载到文档顶层并由 Floating UI 动态锚定，完全免疫模态弹窗的 overflow/transform 裁切；
 * - 与 @base-ui/react/dialog 同源弹出层树协同（点击下拉不误关弹窗、Esc 分层关闭）；
 * - 严格分离「已提交真实值」与「临时筛选词」：展开时始终展示全量候选，打字即时多词筛选，未选中时失焦自动回显真实值；
 * - 无候选且非加载中时自动退化为干净文本框，不挂载无意义浮层。
 */
export function Combobox({
  value,
  onChange,
  options,
  allowCustom = false,
  clearable = false,
  clearOnSelect = false,
  displayMode,
  showRecentChips = false,
  maxRecentChips = 5,
  loading = false,
  disabled = false,
  required = false,
  placeholder,
  emptyText = '没有匹配的候选项',
  ariaLabel,
  className = '',
  inputClassName = '',
  inputRef,
  onConfirm,
  onQuickSubmit,
}: ComboboxProps) {
  const controlRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const innerInputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');

  // 记录刚刚由键盘 Enter 在列表内完成一次选中，避免同一帧外层 keydown 重复触发。
  const justSelectedByKeyRef = useRef(false);
  const highlightedRef = useRef<ComboboxOption | undefined>(undefined);

  const mode = displayMode ?? (allowCustom ? 'value' : 'label');
  const hasDropdown = options.length > 0 || loading;

  const selectedOption = useMemo<ComboboxOption | null>(
    () => (value ? (options.find(o => o.value === value) ?? null) : null),
    [options, value],
  );

  const displayText = useMemo(() => {
    if (clearOnSelect) return '';
    if (!value) return '';
    if (mode === 'label' && selectedOption) return formatOptionText(selectedOption);
    return value;
  }, [clearOnSelect, value, mode, selectedOption]);

  const inputValue = editing ? query : displayText;

  // 只有在用户主动敲字进入筛选态时才过滤列表；点开下拉或点箭头展开时始终展示全量候选。
  const visibleItems = useMemo<ComboboxOption[]>(() => {
    if (!hasDropdown) return [];
    const activeQuery = editing ? query : '';
    return filterSelectOptions(options, activeQuery, allowCustom);
  }, [hasDropdown, editing, query, options, allowCustom]);

  const recentChips = useMemo(
    () => (showRecentChips ? options.filter(o => o.source === 'history').slice(0, maxRecentChips) : []),
    [showRecentChips, options, maxRecentChips],
  );

  const resetEditing = () => {
    setEditing(false);
    setQuery('');
  };

  const handleClear = () => {
    if (disabled) return;
    resetEditing();
    onChange('');
    innerInputRef.current?.focus();
  };

  // 无任何候选且未在加载中：表现直接由数据派生为普通输入框（不画多余箭头和浮层）
  if (!hasDropdown) {
    const handlePlainKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        onQuickSubmit?.(value);
        return;
      }
      if (e.key === 'Enter' && onConfirm) {
        e.preventDefault();
        onConfirm(value);
      }
    };

    return (
      <div className={`combobox${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}>
        <div ref={controlRef} className="combobox-control">
          <input
            ref={node => {
              innerInputRef.current = node;
              assignRef(inputRef, node);
            }}
            type="text"
            role="combobox"
            aria-expanded={false}
            aria-autocomplete="none"
            aria-label={ariaLabel}
            className={`combobox-input combobox-input-plain${clearable && Boolean(value) ? ' has-clear' : ''}${inputClassName ? ` ${inputClassName}` : ''}`}
            value={value}
            disabled={disabled}
            required={required}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            onChange={e => onChange(e.target.value)}
            onKeyDown={handlePlainKeyDown}
          />
          {clearable && !disabled && Boolean(value) && (
            <div className="combobox-actions">
              <button
                type="button"
                className="combobox-btn"
                tabIndex={-1}
                aria-label="清空输入"
                title="清空"
                onMouseDown={e => e.preventDefault()}
                onClick={handleClear}
              >
                <X size={13} />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`combobox${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}>
      <BaseCombobox.Root<ComboboxOption>
        items={visibleItems}
        filter={null}
        modal={false}
        open={open}
        onOpenChange={(nextOpen, details) => {
          setOpen(nextOpen);
          if (!nextOpen) {
            highlightedRef.current = undefined;
            resetEditing();
          } else if (details.reason === 'trigger-press' || details.reason === 'input-press') {
            // 点击打开下拉时不套用旧显示文本过滤，直接全量展示所有候选
            resetEditing();
          }
        }}
        value={clearOnSelect ? null : selectedOption}
        onValueChange={(picked, details) => {
          // 下拉收起状态下按 Esc 不应清空已选值；仅限候选模式下删空筛选词只做全显，不污染真实已选值。
          if (details.reason === 'escape-key') return;
          if (!allowCustom && details.reason === 'input-clear') return;
          const nextValue = picked ? picked.value : '';
          resetEditing();
          setOpen(false);
          onChange(nextValue);
          // 键盘 Enter 选中高亮项后同步推进下一项（末项提交）；鼠标点击选完保持在原位便于确认
          const isKeySelect = details.event?.type === 'keydown';
          if (isKeySelect && onConfirm) {
            justSelectedByKeyRef.current = true;
            onConfirm(nextValue);
            queueMicrotask(() => { justSelectedByKeyRef.current = false; });
          }
        }}
        inputValue={inputValue}
        onInputValueChange={(nextText, details) => {
          if (details.reason === 'escape-key') return;
          if (details.reason === 'input-change') {
            setEditing(true);
            setQuery(nextText);
            // 仅在已有真实候选时，打字自动展开筛选下拉；仅有 loading 且允许手填时不强弹浮层挡住下方表单
            if (!open && (options.length > 0 || !allowCustom)) setOpen(true);
            if (allowCustom && !clearOnSelect) {
              onChange(nextText);
            }
          } else if (details.reason === 'clear-press') {
            resetEditing();
            onChange('');
          }
        }}
        onItemHighlighted={item => {
          highlightedRef.current = item;
        }}
        isItemEqualToValue={(a, b) => a.value === b.value}
        itemToStringLabel={opt => formatOptionText(opt)}
        itemToStringValue={opt => opt.value}
        autoHighlight
        openOnInputClick
        disabled={disabled}
      >
        <BaseCombobox.InputGroup ref={controlRef} className="combobox-control">
          <BaseCombobox.Input
            ref={node => {
              innerInputRef.current = node;
              assignRef(inputRef, node);
            }}
            aria-label={ariaLabel}
            className={`combobox-input${inputClassName ? ` ${inputClassName}` : ''}`}
            required={required}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            onClick={e => {
              if (!disabled && !open) {
                resetEditing();
                setOpen(true);
              }
              // 仅限候选模式点击输入框时全选当前可读标签，直接敲字即可开始筛选，无需手动逐字删掉旧文案
              if (!allowCustom && !editing && e.currentTarget.value) {
                e.currentTarget.select();
              }
            }}
            onBlur={e => {
              const nextFocus = e.relatedTarget as Node | null;
              if (!controlRef.current?.contains(nextFocus) && !popupRef.current?.contains(nextFocus)) {
                setOpen(false);
                resetEditing();
              }
            }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                const picked = open && editing && highlightedRef.current ? highlightedRef.current.value : value;
                if (picked !== value) onChange(picked);
                setOpen(false);
                resetEditing();
                onQuickSubmit?.(picked);
                return;
              }
              if (e.key === 'Enter') {
                if (open) {
                  // 下拉打开且有高亮项：不抢先 preventDefault，交给 Base UI 原生 clickHighlightedItem -> onValueChange -> onConfirm
                  if (highlightedRef.current) return;
                  if (editing && visibleItems.length > 0) {
                    e.preventDefault();
                    const picked = visibleItems[0].value;
                    onChange(picked);
                    setOpen(false);
                    resetEditing();
                    onConfirm?.(picked);
                    return;
                  }
                  e.preventDefault();
                  setOpen(false);
                  resetEditing();
                  onConfirm?.(value);
                  return;
                }
                if (onConfirm && !justSelectedByKeyRef.current) {
                  e.preventDefault();
                  onConfirm(value);
                }
              }
            }}
          />
          <div className="combobox-actions">
            {loading && <Loader2 size={13} className="spin combobox-spinner" aria-hidden="true" />}
            {clearable && !disabled && !clearOnSelect && Boolean(value) && (
              <button
                type="button"
                className="combobox-btn"
                tabIndex={-1}
                aria-label="清空输入"
                title="清空"
                onMouseDown={e => e.preventDefault()}
                onClick={handleClear}
              >
                <X size={13} />
              </button>
            )}
            <BaseCombobox.Trigger
              className="combobox-btn"
              tabIndex={-1}
              aria-label="切换选项列表"
            >
              <ChevronDown size={14} className={open ? 'combobox-chevron open' : 'combobox-chevron'} />
            </BaseCombobox.Trigger>
          </div>
        </BaseCombobox.InputGroup>

        <BaseCombobox.Portal>
          <BaseCombobox.Positioner
            anchor={controlRef}
            side="bottom"
            align="start"
            sideOffset={4}
            collisionPadding={10}
            positionMethod="fixed"
            className="combobox-positioner"
          >
            <BaseCombobox.Popup ref={popupRef} className="combobox-popup">
              {visibleItems.length === 0 ? (
                <div className="combobox-empty" role="status">
                  {loading ? '正在获取动态候选项…' : emptyText}
                </div>
              ) : (
                <BaseCombobox.List className="combobox-list">
                  {(opt: ComboboxOption, idx: number) => {
                    const prevGroup = idx > 0 ? visibleItems[idx - 1]?.group : undefined;
                    const showGroup = Boolean(opt.group) && opt.group !== prevGroup;
                    const primary = optionPrimaryText(opt);
                    const code = optionCodeText(opt);
                    const badge = opt.source ? SOURCE_BADGE[opt.source] : undefined;
                    return (
                      <div key={`${opt.source ?? 'item'}-${opt.value}-${idx}`}>
                        {showGroup && <div className="combobox-group">{opt.group}</div>}
                        <BaseCombobox.Item value={opt} index={idx} className="combobox-option">
                          {badge && (
                            <span className={`combobox-badge ${opt.source}`} title={badge.title} aria-hidden="true">
                              {badge.text}
                            </span>
                          )}
                          <div className="combobox-option-text">
                            <span className="combobox-option-title">
                              <span>{primary}</span>
                              {code && <code>{code}</code>}
                            </span>
                            {opt.desc && <small>{opt.desc}</small>}
                          </div>
                          <BaseCombobox.ItemIndicator className="combobox-check">
                            <Check size={14} aria-hidden="true" />
                          </BaseCombobox.ItemIndicator>
                        </BaseCombobox.Item>
                      </div>
                    );
                  }}
                </BaseCombobox.List>
              )}
            </BaseCombobox.Popup>
          </BaseCombobox.Positioner>
        </BaseCombobox.Portal>
      </BaseCombobox.Root>

      {recentChips.length > 0 && (
        <div className="param-quick-chips" role="group" aria-label={`${ariaLabel || ''} 最近使用`}>
          <span className="param-recent-label">最近</span>
          {recentChips.map(opt => {
            const primary = optionPrimaryText(opt);
            return (
              <button
                type="button"
                key={opt.value}
                className={`param-chip history${value === opt.value ? ' selected' : ''}`}
                title={opt.desc || opt.value}
                onMouseDown={e => e.preventDefault()}
                onClick={() => {
                  resetEditing();
                  setOpen(false);
                  onChange(opt.value);
                }}
              >
                {primary}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
