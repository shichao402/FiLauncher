// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { Combobox, type ComboboxOption } from './combobox';

afterEach(() => cleanup());

function Controlled({
  initial = '',
  options,
  allowCustom = false,
  clearable = false,
  showRecentChips = false,
  onConfirm,
}: {
  initial?: string;
  options: ComboboxOption[];
  allowCustom?: boolean;
  clearable?: boolean;
  showRecentChips?: boolean;
  onConfirm?: (v: string) => void;
}) {
  const [val, setVal] = useState(initial);
  return (
    <div>
      <Combobox
        ariaLabel="测试选择"
        value={val}
        options={options}
        allowCustom={allowCustom}
        clearable={clearable}
        showRecentChips={showRecentChips}
        onChange={setVal}
        onConfirm={onConfirm}
      />
      <output data-testid="current-value">{val}</output>
    </div>
  );
}

describe('Combobox', () => {
  it('filters options by text without polluting real value when allowCustom=false, and commits on Enter', () => {
    const onConfirm = vi.fn();
    render(
      <Controlled
        initial="prepare"
        onConfirm={onConfirm}
        options={[
          { value: 'prepare', label: '准备工作副本 (prepare)', source: 'static' },
          { value: 'schema-sync', label: '同步 SchemaRepo (schema-sync)', source: 'static' },
          { value: 'revert-art', label: '还原美术资源 (revert-art)', source: 'static' },
        ]}
      />,
    );

    const input = screen.getByLabelText('测试选择') as HTMLInputElement;
    // 自动去重括号，不出现 "(prepare) (prepare)"
    expect(input.value).toBe('准备工作副本 (prepare)');

    // 输入筛选词期间，底层真实 value 保持不变，直到用户确认选中
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'schema' } });
    expect(screen.getByTestId('current-value').textContent).toBe('prepare');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option').textContent).toContain('同步 SchemaRepo');

    // 按 Enter 选中高亮项并触发 onConfirm
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('current-value').textContent).toBe('schema-sync');
    expect(onConfirm).toHaveBeenCalledWith('schema-sync');
    expect(input.value).toBe('同步 SchemaRepo (schema-sync)');
  });

  it('restores committed display text on blur without modifying value when filtering is abandoned', () => {
    render(
      <Controlled
        initial="prepare"
        options={[
          { value: 'prepare', label: '准备工作副本', source: 'static' },
          { value: 'schema-sync', label: '同步 SchemaRepo', source: 'static' },
        ]}
      />,
    );

    const input = screen.getByLabelText('测试选择') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '不存在的词' } });
    expect(screen.getByText('没有匹配的候选项')).toBeTruthy();

    fireEvent.blur(input);
    expect(screen.getByTestId('current-value').textContent).toBe('prepare');
    expect(input.value).toBe('准备工作副本 (prepare)');
  });

  it('renders quick chips strictly for history items and never duplicates static options', () => {
    const { rerender } = render(
      <Controlled
        initial="a"
        showRecentChips
        options={[
          { value: 'a', label: '静态A', source: 'static' },
          { value: 'b', label: '静态B', source: 'static' },
        ]}
      />,
    );
    expect(screen.queryByRole('group', { name: /最近使用/ })).toBeNull();

    rerender(
      <Controlled
        initial="a"
        showRecentChips
        options={[
          { value: 'b', label: '历史B', source: 'history', usedAt: 2000 },
          { value: 'a', label: '静态A', source: 'static' },
        ]}
      />,
    );
    const recentGroup = screen.getByRole('group', { name: /最近使用/ });
    expect(recentGroup.querySelectorAll('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '历史B' }));
    expect(screen.getByTestId('current-value').textContent).toBe('b');
  });

  it('does not auto-open on bare focus, opens via click with all options visible, renders in portal, and Escape closes popover without bubbling', () => {
    const outerKeyDown = vi.fn();
    const { container } = render(
      <div onKeyDown={outerKeyDown}>
        <Controlled
          initial="quick build"
          allowCustom
          clearable
          options={[
            { value: 'quick build', label: 'QuickBuild', source: 'static' },
            { value: 'full verify', label: 'FullVerify', source: 'static' },
          ]}
        />
      </div>,
    );

    const input = screen.getByLabelText('测试选择') as HTMLInputElement;
    // 普通 focus（例如弹窗自动聚焦第一项）不会擅自弹出遮挡表单的浮层
    fireEvent.focus(input);
    expect(screen.queryByRole('listbox')).toBeNull();

    // 点击输入框展开下拉，且默认展示全部候选（不会被已选值过滤成只剩 1 项）
    fireEvent.click(input);
    const listbox = screen.getByRole('listbox');
    expect(listbox).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    // 浮层通过 Portal 挂载到顶层 document.body，不在局部容器 DOM 树内（免疫父级 transform/overflow）
    expect(container.contains(listbox)).toBe(false);

    // 首次 Escape 只收起下拉浮层，不向外冒泡关闭外层对话框
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(outerKeyDown).not.toHaveBeenCalled();

    // 允许自定义输入时，自由键入直接进入单一状态源，Enter 确认并收起下拉后可一键清空
    fireEvent.change(input, { target: { value: 'custom-flag' } });
    expect(screen.getByTestId('current-value').textContent).toBe('custom-flag');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '清空输入' }));
    expect(screen.getByTestId('current-value').textContent).toBe('');
  });
});
