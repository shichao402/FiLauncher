// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { SchedulesSettings } from './SchedulesSettings';
import { ChainStepsEditor } from './ChainStepsEditor';
import { previewSettings, type ChainStep, type Profile, type Settings } from './lib/api';

afterEach(cleanup);

function Harness({ initial, onRun = vi.fn() }: { initial: Settings; onRun?: (id: string) => Promise<unknown> }) {
  const [draft, setDraft] = useState<Settings>(() => structuredClone(initial));
  return (
    <SchedulesSettings
      draft={draft}
      saved={initial}
      setDraft={setDraft}
      view={{ schedules: [] }}
      onRun={onRun}
      onViewTask={() => {}}
    />
  );
}

function ChainHarness({ chainId, initialSteps, apps }: { chainId: string; initialSteps: ChainStep[]; apps: Profile[] }) {
  const [steps, setSteps] = useState<ChainStep[]>(initialSteps);
  return (
    <ChainStepsEditor
      chainId={chainId}
      steps={steps}
      allApps={apps}
      outerParamNames={['config']}
      paramHistory={{ values: {}, lastRun: {} }}
      onChange={setSteps}
    />
  );
}

describe('SchedulesSettings (pure trigger)', () => {
  it('creates a schedule bound to a tool or chain and configures fixed paramValues', () => {
    const settings: Settings = {
      ...previewSettings,
      apps: [
        { id: 'cleanup', label: 'SVN清理', kind: 'tool', command: 'cleanup.bat', track: '', console: false, cwd: '{projectRoot}' },
        {
          id: 'nightly-chain',
          label: '夜间同步构建链',
          kind: 'chain',
          command: '',
          track: '',
          console: false,
          cwd: '{projectRoot}',
          steps: [{ id: 'cleanup' }],
          paramDefs: [{ name: 'config', label: '构建配置', default: 'Debug', options: [{ value: 'Debug' }, { value: 'Release' }] }],
        },
      ],
      schedules: [],
    };
    render(<Harness initial={settings} />);

    fireEvent.click(screen.getByRole('button', { name: /添加定时任务/ }));
    expect(screen.getByDisplayValue('新定时任务')).toBeTruthy();

    const toolInput = screen.getByLabelText('新定时任务 执行工具') as HTMLInputElement;
    fireEvent.focus(toolInput);
    fireEvent.change(toolInput, { target: { value: '夜间同步构建链' } });
    fireEvent.keyDown(toolInput, { key: 'Enter' });

    // 选中工具链后，显示步骤摘要与链级固定触发参数输入
    expect(screen.getByText(/共 1 个原子步骤/)).toBeTruthy();
    const paramInput = screen.getByLabelText('新定时任务 参数 构建配置') as HTMLInputElement;
    fireEvent.change(paramInput, { target: { value: 'Release' } });
    expect(paramInput.value).toBe('Release');
  });

  it('switches target between standalone and project set context', () => {
    const settings: Settings = {
      ...previewSettings,
      sets: [{ id: 'set-main', label: '主工程集', pools: [], rules: [], buttons: [] }],
      schedules: [{ id: 's1', label: '每日同步', enabled: true, time: '03:00', setId: '', toolId: 'rider' }],
    };
    render(<Harness initial={settings} />);

    const targetInput = screen.getByLabelText('每日同步 执行目标') as HTMLInputElement;
    expect(targetInput.value).toBe('');
    expect(screen.getByText(/不绑定项目集时/)).toBeTruthy();

    fireEvent.focus(targetInput);
    fireEvent.change(targetInput, { target: { value: '主工程集' } });
    fireEvent.keyDown(targetInput, { key: 'Enter' });
    expect(targetInput.value).toBe('项目集：主工程集');
    expect(screen.getByText(/绑定项目集时，对集合内命中的就绪工程逐一执行/)).toBeTruthy();
  });

  it('switches between multiple schedules in the master-detail list', () => {
    const settings: Settings = {
      ...previewSettings,
      schedules: [
        { id: 's1', label: '早间检查', enabled: true, time: '08:00', setId: '', toolId: 'rider' },
        { id: 's2', label: '夜间预热', enabled: false, time: '03:00', setId: '', toolId: 'cursor' },
      ],
    };
    render(<Harness initial={settings} />);
    expect(screen.getByRole('heading', { name: '早间检查' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /夜间预热/ }));
    expect(screen.getByRole('heading', { name: '夜间预热' })).toBeTruthy();
    expect((screen.getByDisplayValue('夜间预热') as HTMLInputElement).value).toBe('夜间预热');
  });
});

describe('ChainStepsEditor', () => {
  it('orchestrates repeated steps, reorders them, overrides lockPolicy, and filters cyclic chains', () => {
    const apps: Profile[] = [
      { id: 'cleanup', label: 'SVN清理', kind: 'tool', command: 'cleanup.bat', track: '', console: false, cwd: '{projectRoot}' },
      { id: 'build', label: '构建工具', kind: 'tool', command: 'build.bat', track: '', console: false, cwd: '{projectRoot}', lockPolicy: 'stop' },
      { id: 'sub-chain', label: '子链', kind: 'chain', command: '', track: '', console: false, cwd: '{projectRoot}', steps: [{ id: 'cleanup' }] },
      { id: 'parent-chain', label: '父链', kind: 'chain', command: '', track: '', console: false, cwd: '{projectRoot}', steps: [{ id: 'my-chain' }] },
      { id: 'my-chain', label: '当前链', kind: 'chain', command: '', track: '', console: false, cwd: '{projectRoot}', steps: [] },
    ];
    render(<ChainHarness chainId="my-chain" initialSteps={[]} apps={apps} />);

    const addStep = screen.getByLabelText('添加 my-chain 执行步骤') as HTMLInputElement;
    // 添加构建工具两次 + 子链一次
    fireEvent.focus(addStep);
    fireEvent.change(addStep, { target: { value: 'build' } });
    fireEvent.keyDown(addStep, { key: 'Enter' });

    fireEvent.focus(addStep);
    fireEvent.change(addStep, { target: { value: '构建工具' } });
    fireEvent.keyDown(addStep, { key: 'Enter' });

    fireEvent.focus(addStep);
    fireEvent.change(addStep, { target: { value: '子链' } });
    fireEvent.keyDown(addStep, { key: 'Enter' });

    const param1 = screen.getByLabelText('步骤 1 构建工具 附加参数') as HTMLInputElement;
    const param2 = screen.getByLabelText('步骤 2 构建工具 附加参数') as HTMLInputElement;
    fireEvent.change(param1, { target: { value: '--target a' } });
    fireEvent.change(param2, { target: { value: '--target b' } });
    expect(param1.value).toBe('--target a');
    expect(param2.value).toBe('--target b');
    expect(screen.getByText('#3 子链')).toBeTruthy();

    // 锁策略覆写
    const select = screen.getByLabelText('步骤 1 构建工具 锁策略') as HTMLSelectElement;
    expect(select.value).toBe('');
    fireEvent.change(select, { target: { value: 'kill-and-retry' } });
    expect(select.value).toBe('kill-and-retry');

    // 上移第 3 步到第 2 位
    const moveUps = screen.getAllByRole('button', { name: '上移' });
    fireEvent.click(moveUps[2]);
    expect(screen.getByText('#2 子链')).toBeTruthy();
    expect(screen.getByText('#3 构建工具')).toBeTruthy();

    // 会形成循环引用的 parent-chain 不会出现在候选中
    fireEvent.focus(addStep);
    fireEvent.change(addStep, { target: { value: '父链' } });
    expect(screen.queryByRole('option', { name: /父链/ })).toBeNull();
  });
});
