// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToolsSettings, compareScannedTool, resolveSourceSyncStatus } from './ToolsSettings';
import * as launcherApi from './lib/api';
import { previewSettings, type ScannedTool, type Settings, type ToolSourceView } from './lib/api';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleSource: ToolSourceView = {
  source: { url: 'git@example.com:team/tools.git', keyPath: '', username: '', hasPassword: false },
  root: 'D:/cache/tools',
  synced: true,
  builtinTools: [
    {
      id: 'rider',
      label: 'Rider',
      description: '打开 Rider',
      kind: 'tool',
      category: 'general',
      builtin: true,
      command: '"C:/Apps/rider/rider.exe" {projectRoot}',
      params: '',
      track: '',
      runMode: 'detach',
      cwd: '{projectRoot}',
      path: 'builtin-tools/rider/tool.json',
    },
    {
      id: 'svn-tool',
      label: 'SVN 工具',
      description: '通用 SVN 维护工具',
      kind: 'tool',
      category: 'general',
      builtin: true,
      command: 'python toolset.py svn-tool',
      params: '',
      track: '',
      runMode: 'captured',
      cwd: '{projectRoot}',
      path: 'builtin-tools/svn-tool/tool.json',
    },
  ],
  tools: [
    {
      id: 'ext-helper',
      label: '外部提供器',
      description: '枚举动态目标',
      kind: 'provider',
      category: 'project',
      command: 'python helper.py',
      params: '',
      track: '',
      runMode: 'captured',
      cwd: '{projectRoot}',
      path: '.cache/ext-helper/tool.json',
    },
    {
      id: 'ext-chain',
      label: '外部同步链',
      description: '先跑 SVN 再跑构建',
      kind: 'chain',
      category: 'project',
      command: '',
      params: '',
      track: '',
      runMode: 'captured',
      cwd: '{projectRoot}',
      steps: [{ id: 'svn-tool' }],
      paramDefs: [{ name: 'target', label: '目标', provider: 'ext-helper' }],
      path: '.cache/ext-chain/tool.json',
    },
  ],
};

function Harness({ initial, onNotice = vi.fn(), onError = vi.fn(), onToolSourceSynced }: {
  initial: Settings;
  onNotice?: (t: string) => void;
  onError?: (e: string) => void;
  onToolSourceSynced?: (sync?: launcherApi.ToolSourceSyncSummary) => Promise<Settings | undefined>;
}) {
  const [draft, setDraft] = useState<Settings>(() => structuredClone(initial));
  return (
    <ToolsSettings
      draft={draft}
      setDraft={setDraft}
      paramHistory={{ values: {}, lastRun: {} }}
      onRemoveApp={async id => {
        setDraft(prev => ({ ...prev, apps: prev.apps.filter(a => a.id !== id) }));
        return true;
      }}
      onToolSourceSynced={onToolSourceSynced}
      onError={onError}
      onNotice={onNotice}
    />
  );
}

describe('compareScannedTool', () => {
  const base: ScannedTool = {
    id: 'my-tool',
    label: 'My Tool',
    description: 'desc',
    kind: 'tool',
    category: 'general',
    command: 'python run.py',
    params: '',
    track: '',
    runMode: 'captured',
    cwd: '{projectRoot}',
    path: 'my-tool/tool.json',
  };

  it('returns new, synced, and changed with normalized defaults', () => {
    expect(compareScannedTool(base, undefined)).toBe('new');
    expect(compareScannedTool(base, {
      id: 'my-tool',
      label: 'My Tool',
      description: 'desc',
      command: 'python run.py',
      track: '',
      console: false,
      runMode: 'captured',
      cwd: '{projectRoot}',
    })).toBe('synced');
    expect(compareScannedTool(base, {
      id: 'my-tool',
      label: 'My Tool',
      description: 'desc',
      command: 'python run.py --modified',
      track: '',
      console: false,
      runMode: 'captured',
      cwd: '{projectRoot}',
    })).toBe('changed');
  });
});

describe('ToolsSettings workbench', () => {
  it('filters configured tools, shows summary pills, and hides occupancy in captured mode', async () => {
    vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/tool-source') return structuredClone(sampleSource) as never;
      return {} as never;
    });
    const initial: Settings = {
      ...structuredClone(previewSettings),
      apps: [
        {
          id: 'rider',
          label: 'Rider',
          kind: 'tool',
          category: 'general',
          command: '"C:/Apps/rider/rider.exe" {projectRoot}',
          track: 'rider64.exe',
          console: false,
          runMode: 'detach',
          cwd: '{projectRoot}',
          once: true,
          mutex: ['ide-lock'],
          exposeToAgent: true,
        },
        {
          id: 'cli-tool',
          label: 'CLI 同步',
          kind: 'tool',
          category: 'general',
          command: 'python sync.py',
          track: '',
          console: false,
          runMode: 'captured',
          cwd: '{projectRoot}',
          internal: true,
        },
      ],
    };
    render(<Harness initial={initial} />);

    // 折叠区摘要胶囊在不展开时即可看到
    const schedBtn = screen.getByRole('button', { name: /并发、锁与运行依赖/ });
    expect(schedBtn.textContent).toContain('一次性');
    expect(schedBtn.textContent).toContain('互斥: ide-lock');
    const visBtn = screen.getByRole('button', { name: /入口可见性与 Agent 开放/ });
    expect(visBtn.textContent).toContain('已开放 Agent');
    expect(screen.getByRole('button', { name: /占用识别/ })).toBeTruthy();

    // 筛选到内部工具后，受管日志流模式隐藏占用识别区块
    const typeGroup = screen.getByRole('group', { name: '工具类型筛选' });
    fireEvent.click(within(typeGroup).getByRole('button', { name: '内部' }));
    const list = screen.getByRole('complementary', { name: '已配置工具列表' });
    expect(within(list).queryByRole('button', { name: /Rider/ })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /CLI 同步/ }));
    expect(screen.queryByRole('button', { name: /占用识别/ })).toBeNull();

    // 搜索过滤与清空
    const search = screen.getByRole('textbox', { name: '搜索已配置工具' });
    fireEvent.change(search, { target: { value: 'not-found' } });
    expect(screen.getByText('没有匹配的工具')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    expect(within(list).getByRole('button', { name: /Rider/ })).toBeTruthy();
  });

  it('switches to sources tab, toggles git config, filters catalog, imports with dependencies and jumps to edit', async () => {
    vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/tool-source') return structuredClone(sampleSource) as never;
      return {} as never;
    });
    const onNotice = vi.fn();
    const initial: Settings = {
      ...structuredClone(previewSettings),
      apps: [
        {
          id: 'rider',
          label: 'Rider',
          description: '打开 Rider（本地修改过）',
          kind: 'tool',
          category: 'general',
          command: '"C:/Apps/rider/rider.exe" {projectRoot}',
          track: '',
          console: false,
          runMode: 'detach',
          cwd: '{projectRoot}',
        },
      ],
    };
    render(<Harness initial={initial} onNotice={onNotice} />);

    // 页签角标提示可更新数量
    const sourcesTab = await screen.findByRole('tab', { name: /工具源与导入/ });
    await waitFor(() => expect(sourcesTab.textContent).toContain('1 可更新'));
    fireEvent.click(sourcesTab);

    // Git 源配置默认折叠，点击「配置源」展开
    expect(screen.queryByLabelText('外部 Git 工具源配置')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '配置源' }));
    expect(screen.getByLabelText('外部 Git 工具源配置')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起源配置' }));
    expect(screen.queryByLabelText('外部 Git 工具源配置')).toBeNull();

    // 筛选外部源并展开工具链预览
    fireEvent.click(within(screen.getByRole('group', { name: '工具来源筛选' })).getByRole('button', { name: /外部源/ }));
    expect(screen.queryByText('SVN 工具')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开 外部同步链 详情' }));
    expect(screen.getByLabelText('外部同步链 流程预览')).toBeTruthy();

    // 导入外部同步链时自动级联导入依赖（svn-tool 和 ext-helper）
    const chainRow = screen.getByText('外部同步链').closest('[role="listitem"]') as HTMLElement;
    fireEvent.click(within(chainRow).getByRole('button', { name: '加入（含依赖）' }));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('新增 3 个')));
    expect(within(chainRow).getByText('已同步')).toBeTruthy();

    // 点「去编辑」切回已配置工具页签并选中该工具链
    fireEvent.click(within(chainRow).getByRole('button', { name: /去编辑/ }));
    expect(screen.getByRole('tab', { name: /已配置工具/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('heading', { name: '外部同步链' })).toBeTruthy();
  });

  it('tracks sourceDigest, shows customized status, restores default, and triggers sync callback', async () => {
    const srcWithDigest: ToolSourceView = {
      ...structuredClone(sampleSource),
      tools: [
        {
          id: 'ext-tool',
          label: '外部工具',
          description: '原始描述',
          kind: 'tool',
          category: 'project',
          command: 'python orig.py',
          params: '',
          track: '',
          runMode: 'captured',
          cwd: '{projectRoot}',
          path: '.cache/ext-tool/tool.json',
          sourceDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          syncStatus: 'customized',
        },
      ],
    };
    const apiSpy = vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/tool-source') return structuredClone(srcWithDigest) as never;
      if (method === 'POST' && route === '/api/tool-source/sync') {
        return {
          ok: true,
          status: '已更新',
          tools: srcWithDigest.tools,
          builtinTools: srcWithDigest.builtinTools,
          settingsChanged: true,
          sync: {
            updated: ['osg-abru'],
            added: ['osg-sync'],
            adopted: [],
            skipped: [{ id: 'ext-tool', label: '外部工具', reason: 'customized' }],
          },
        } as never;
      }
      return {} as never;
    });

    const onNotice = vi.fn();
    const onToolSourceSynced = vi.fn(async () => undefined);
    const initial: Settings = {
      ...structuredClone(previewSettings),
      apps: [
        {
          id: 'ext-tool',
          label: '外部工具',
          description: '原始描述',
          kind: 'tool',
          category: 'project',
          command: 'python local_edit.py',
          params: '',
          track: '',
          console: false,
          runMode: 'captured',
          cwd: '{projectRoot}',
          sourceDigest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      ],
    };
    expect(resolveSourceSyncStatus(srcWithDigest.tools[0], initial.apps[0])).toBe('customized');

    render(<Harness initial={initial} onNotice={onNotice} onToolSourceSynced={onToolSourceSynced} />);

    // 已配置工具页显示「本地已改」和「恢复源默认」
    expect(await screen.findByText('本地已改')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复源默认' }));
    expect(await screen.findByText('跟随工具源')).toBeTruthy();

    // 切到工具源页签并点击同步，触发 onToolSourceSynced 与摘要提示
    fireEvent.click(screen.getByRole('tab', { name: /工具源与导入/ }));
    fireEvent.click(screen.getByRole('button', { name: '同步并扫描' }));
    await waitFor(() => expect(onToolSourceSynced).toHaveBeenCalledTimes(1));
    expect(apiSpy).toHaveBeenCalledWith('POST', '/api/tool-source/sync', {});
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('自动更新 1 个'));
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('补齐依赖 1 个'));
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('跳过 1 个（本地已修改）'));
  });

  it('prevents .source-row from shrinking inside scrollable flex column .source-list', () => {
    const stylesCss = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
    const match = stylesCss.match(/\.source-row\{([^}]*)\}/);
    expect(match).not.toBeNull();
    expect(match?.[1]).toMatch(/\b(?:flex\s*:\s*(?:none|0\s+0)|flex-shrink\s*:\s*0)\b/);
  });
});
