// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { ChainFlowView } from './ChainFlowView';
import { ChainStepsEditor } from './ChainStepsEditor';
import { ParamPromptDialog } from './ParamPromptDialog';
import {
  buildChainTree,
  previewSettings,
  type ChainStep,
  type Profile,
  type Settings,
} from './lib/api';

afterEach(cleanup);

function makeDemoApps(): Profile[] {
  return [
    {
      id: 'app-clear-build-cache',
      label: '清理构建缓存',
      kind: 'tool',
      internal: true,
      command: 'clear.py',
      track: '',
      console: false,
      cwd: '{projectRoot}',
    },
    {
      id: 'svn-tool',
      label: 'SVN 工具',
      kind: 'tool',
      command: 'svn.py',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [
        { name: 'action', label: '操作', required: true, default: 'cleanup' },
        { name: 'url', label: 'URL', required: false },
        { name: 'revision', label: '修订号', required: false },
        { name: 'paths', label: '路径', required: false },
      ],
    },
    {
      id: 'app-cmake-generate',
      label: '生成工程',
      kind: 'tool',
      command: 'gen.py',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [
        { name: 'preset', label: 'Preset', required: true, default: 'windows_visual_studio' },
        { name: 'fresh', label: 'Fresh', required: true, default: 'false' },
      ],
    },
    {
      id: 'cmake-build',
      label: 'CMake 构建',
      kind: 'tool',
      command: 'build.py',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [
        { name: 'buildDir', label: '目录', required: true },
        { name: 'target', label: '目标', required: false },
        { name: 'config', label: '配置', required: true, default: 'Debug' },
      ],
    },
    {
      id: 'app-sync',
      label: '代码与协议同步',
      kind: 'chain',
      internal: true,
      command: '',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [{ name: 'revision', label: '修订号', required: false }],
      steps: [
        { id: 'app-clear-build-cache' },
        {
          id: 'svn-tool',
          literal: { action: 'update' },
          use: { revision: 'revision' },
          ignore: ['url', 'paths'],
          onError: {
            SVN_WC_LOCKED: { action: 'recover', toolId: 'svn-tool', literal: { action: 'unlock' }, maxRetries: 1 },
          },
        },
      ],
    },
    {
      id: 'app-build-editor',
      label: '代码生成与编辑器编译',
      kind: 'chain',
      internal: true,
      command: '',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [
        { name: 'config', label: '配置', required: true, default: 'Debug' },
        { name: 'fresh', label: 'Fresh', required: true, default: 'false' },
      ],
      steps: [
        { id: 'app-cmake-generate', literal: { preset: 'windows_visual_studio' }, use: { fresh: 'fresh' } },
        {
          id: 'cmake-build',
          literal: { buildDir: 'AppCore/Build/build_win', target: 'AppCore_Editor' },
          use: { config: 'config' },
          onError: {
            CMAKE_CACHE_STALE: { action: 'recover', toolId: 'app-cmake-generate', literal: { preset: 'windows_visual_studio', fresh: 'true' }, maxRetries: 1 },
          },
        },
      ],
    },
    {
      id: 'app-build-all',
      label: '快速增量更新并编译',
      description: '日常开发更新与编译。',
      kind: 'chain',
      command: '',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [
        { name: 'revision', label: '修订号', required: false },
        { name: 'config', label: '配置', required: true, default: 'Debug' },
        { name: 'fresh', label: 'Fresh', required: true, default: 'false' },
      ],
      steps: [
        { id: 'app-sync', use: { revision: 'revision' } },
        { id: 'app-build-editor', use: { config: 'config', fresh: 'fresh' } },
      ],
    },
    {
      id: 'app-clean-rebuild',
      label: '深度清理并全量构建',
      kind: 'chain',
      internal: true,
      command: '',
      track: '',
      console: false,
      cwd: '{projectRoot}',
      paramDefs: [
        { name: 'revision', label: '修订号', required: false },
        { name: 'config', label: '配置', required: true, default: 'Debug' },
      ],
      steps: [
        { id: 'svn-tool', literal: { action: 'cleanup' }, ignore: ['url', 'revision', 'paths'] },
        { id: 'app-build-all', literal: { fresh: 'true' }, use: { revision: 'revision', config: 'config' } },
      ],
    },
  ];
}

describe('buildChainTree', () => {
  it('propagates 3-level overrides, resolves outerValues, formats recoveries, and guards missing/cycle', () => {
    const apps = makeDemoApps();
    const rebuild = apps.find(a => a.id === 'app-clean-rebuild')!;
    const tree = buildChainTree(rebuild.steps!, apps, {
      chainId: rebuild.id,
      outerValues: { revision: '9988', config: 'Release' },
    });
    expect(tree).toHaveLength(2);
    expect(tree[0].id).toBe('svn-tool');
    expect(tree[0].bindings.map(b => b.display)).toContain('action: cleanup');
    // cleanup 步骤忽略了 revision，绝不解析外层 revision=9988
    expect(tree[0].bindings.some(b => b.key === 'revision')).toBe(false);

    const allNode = tree[1];
    expect(allNode.kind).toBe('chain');
    expect(allNode.atomicCount).toBe(4);
    expect(allNode.bindings.some(b => b.kind === 'literal' && b.display === '--fresh')).toBe(true);
    expect(allNode.bindings.some(b => b.kind === 'resolved' && b.display === 'revision=9988')).toBe(true);

    const syncNode = allNode.children[0];
    const updateNode = syncNode.children[1];
    expect(updateNode.bindings.some(b => b.kind === 'resolved' && b.display === 'revision=9988')).toBe(true);
    expect(updateNode.recoveries.map(r => r.display)).toContain('遇锁自动解锁');

    const buildEditorNode = allNode.children[1];
    const genNode = buildEditorNode.children[0];
    expect(genNode.bindings.some(b => b.kind === 'override' && b.display === '--fresh（外层覆写）')).toBe(true);
    const buildNode = buildEditorNode.children[1];
    expect(buildNode.bindings.some(b => b.kind === 'resolved' && b.display === 'config=Release')).toBe(true);
    expect(buildNode.recoveries.map(r => r.display)).toContain('缓存失效自动 --fresh');

    // 缺失与环防卫
    const cyclicApps: Profile[] = [
      { id: 'c1', label: '环1', kind: 'chain', command: '', track: '', console: false, cwd: '', steps: [{ id: 'c2' }] },
      { id: 'c2', label: '环2', kind: 'chain', command: '', track: '', console: false, cwd: '', steps: [{ id: 'c1' }, { id: 'missing-tool' }] },
    ];
    const badTree = buildChainTree(cyclicApps[0].steps!, cyclicApps, { chainId: 'c1' });
    expect(badTree[0].children[0].kind).toBe('cycle');
    expect(badTree[0].children[1].kind).toBe('missing');
  });
});

describe('ChainFlowView', () => {
  it('collapses sub-chains by default, toggles individual/all nodes, and invokes onNavigateChain', () => {
    const apps = makeDemoApps();
    const allChain = apps.find(a => a.id === 'app-build-all')!;
    const onNav = vi.fn();
    render(
      <ChainFlowView
        steps={allChain.steps!}
        allApps={apps}
        chainId={allChain.id}
        onNavigateChain={onNav}
      />,
    );

    expect(screen.getByText('顶层 2 步 · 共 4 个原子步骤')).toBeTruthy();
    // 默认折叠，看不到内部步骤
    expect(screen.queryByText('清理构建缓存')).toBeNull();

    // 展开单个子链
    fireEvent.click(screen.getByRole('button', { name: '展开子链 代码与协议同步' }));
    expect(screen.getByText('清理构建缓存')).toBeTruthy();
    expect(screen.getByText('遇锁自动解锁')).toBeTruthy();
    expect(screen.queryByText('CMake 构建')).toBeNull();

    // 点击编辑按钮跳转子链
    const navBtns = screen.getAllByRole('button', { name: /编辑/ });
    fireEvent.click(navBtns[0]);
    expect(onNav).toHaveBeenCalledWith('app-sync');

    // 一键展开全部 / 收起全部
    fireEvent.click(screen.getByRole('button', { name: '展开全部子链' }));
    expect(screen.getByText('CMake 构建')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起子链' }));
    expect(screen.queryByText('清理构建缓存')).toBeNull();
    expect(screen.queryByText('CMake 构建')).toBeNull();
  });
});

describe('ChainStepsEditor compact mode', () => {
  it('collapses StepVars by default while displaying binding chips and allows expanding vars and sub-chains', () => {
    const apps = makeDemoApps();
    const allChain = apps.find(a => a.id === 'app-build-all')!;
    function Wrapper() {
      const [steps, setSteps] = useState<ChainStep[]>(allChain.steps!);
      return (
        <ChainStepsEditor
          chainId={allChain.id}
          steps={steps}
          allApps={apps}
          outerParamNames={['revision', 'config', 'fresh']}
          paramHistory={{ values: {}, lastRun: {} }}
          onChange={setSteps}
        />
      );
    }
    render(<Wrapper />);

    // 默认外显关键绑定胶囊，但不铺开变量绑定大表单
    expect(screen.getByText('revision ← {revision}')).toBeTruthy();
    expect(screen.queryByLabelText('变量绑定')).toBeNull();

    // 展开第 1 步变量绑定表单
    fireEvent.click(screen.getByRole('button', { name: '变量绑定 (1)' }));
    expect(screen.getByLabelText('变量绑定')).toBeTruthy();

    // 展开第 1 步子链内部预览
    const expandSub = screen.getAllByRole('button', { name: '展开子步骤' });
    fireEvent.click(expandSub[0]);
    expect(within(screen.getByLabelText('代码与协议同步 内部流程')).getByText('清理构建缓存')).toBeTruthy();
  });
});

describe('ParamPromptDialog chain flow preview', () => {
  it('shows description and live-updated collapsible chain flow preview', async () => {
    const apps = makeDemoApps();
    const allChain = apps.find(a => a.id === 'app-build-all')!;
    const settings: Settings = { ...previewSettings, apps };
    render(
      <ParamPromptDialog
        profile={allChain}
        settings={settings}
        project={{
          id: 'p1',
          origin: 'direct',
          root: 'D:/DemoApp',
          branch: 'trunk',
          name: 'trunk',
          tags: [],
          buttons: [],
          pinned: false,
          inspection: { state: 'ready', branch: 'trunk', path: 'D:/DemoApp' },
        }}
        onClose={vi.fn()}
        onSubmit={vi.fn().mockResolvedValue(true)}
      />,
    );

    expect(screen.getByText('日常开发更新与编译。')).toBeTruthy();
    const toggle = screen.getByRole('button', { name: /查看执行流程（共 4 个原子步骤）/ });
    fireEvent.click(toggle);
    const preview = screen.getByLabelText('快速增量更新并编译 执行流程预览');
    expect(within(preview).getByText('代码与协议同步')).toBeTruthy();

    // 修改 fresh 参数为 true，预览实时反映 resolved 态的 --fresh 胶囊
    const freshInput = screen.getByLabelText('Fresh') as HTMLInputElement;
    fireEvent.change(freshInput, { target: { value: 'true' } });
    fireEvent.click(within(preview).getByRole('button', { name: '展开全部子链' }));
    const freshPills = within(preview).getAllByText('--fresh');
    expect(freshPills.length).toBeGreaterThanOrEqual(2);
    expect(freshPills.every(el => el.className.includes('resolved'))).toBe(true);
  });
});
