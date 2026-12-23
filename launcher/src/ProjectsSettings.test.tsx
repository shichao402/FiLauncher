// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProjectsSettings } from './ProjectsSettings';
import { previewSettings, type Project, type Settings } from './lib/api';

afterEach(cleanup);

function makeSettings(): Settings {
  const base = structuredClone(previewSettings);
  return {
    ...base,
    apps: [
      { id: 'rider', label: 'Rider', category: 'general', command: 'rider.exe {projectRoot}', track: '', console: false, runMode: 'detach', cwd: '{projectRoot}' },
      { id: 'cursor', label: 'Cursor', category: 'general', command: 'cursor.exe {projectRoot}', track: '', console: false, runMode: 'detach', cwd: '{projectRoot}' },
      { id: 'svn-tool', label: 'SVN 工具', category: 'general', command: 'svn.exe', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}' },
      { id: 'daily-chain', label: '日常流水线', kind: 'chain', category: 'project', command: '', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}', steps: ['svn-tool'] },
      { id: 'branch-provider', label: '分支枚举', kind: 'provider', category: 'general', command: 'branches.py', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}' },
      { id: 'internal-prep', label: '准备钩子', internal: true, category: 'project', command: 'prep.py', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}' },
    ],
  };
}

function makeProjects(): Project[] {
  return [
    {
      id: 'card-pool-1',
      origin: 'pool',
      poolId: 'pool-a',
      poolRoot: 'D:/workspace/Pool-Lite',
      branch: 'main',
      name: '主干验收',
      linkName: 'main-verify',
      note: '当前调试协议兼容',
      meta: {
        proto: { label: '协议校验', value: '已同步', tone: 'ok' },
      },
      tags: ['常用'],
      buttons: ['rider', 'cursor'],
      effectiveButtons: ['rider', 'daily-chain'],
      setIds: ['set-a'],
      pinned: true,
      pinnedSlot: true,
      claimable: true,
      inspection: {
        state: 'ready',
        slotId: 's01',
        path: 'D:/workspace/Pool-Lite/work/main-verify',
        physicalPath: 'D:/workspace/Pool-Lite/slots/s01',
        held: true,
      },
    },
    {
      id: 'card-pool-2',
      origin: 'pool',
      poolId: 'pool-a',
      poolRoot: 'D:/workspace/Pool-Lite',
      branch: 'release-2.0',
      name: 'release-2.0',
      tags: [],
      buttons: ['rider'],
      pinned: false,
      copyId: 'copy-2',
      linkName: 'rel-2',
      inspection: {
        state: 'unmounted',
        path: 'D:/workspace/Pool-Lite/work/rel-2',
      },
    },
    {
      id: 'card-direct-1',
      origin: 'direct',
      root: 'D:/workspace/MyProject',
      branch: 'trunk',
      name: 'MyProject',
      tags: ['本地'],
      buttons: ['cursor'],
      pinned: false,
      inspection: {
        state: 'ready',
        vcs: 'git',
        branch: 'trunk',
        path: 'D:/workspace/MyProject',
        physicalPath: 'D:/workspace/MyProject',
      },
    },
  ];
}

describe('ProjectsSettings master-detail workbench', () => {
  it('filters cards by search query and origin/strategy pills', () => {
    render(
      <ProjectsSettings
        projects={makeProjects()}
        settings={makeSettings()}
        onSaveProject={vi.fn().mockResolvedValue(true)}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );

    const listPane = screen.getByRole('complementary', { name: '工程卡片列表' });
    expect(within(listPane).getByRole('button', { name: /主干验收/ })).toBeTruthy();
    expect(within(listPane).getByRole('button', { name: /release-2.0/ })).toBeTruthy();
    expect(within(listPane).getByRole('button', { name: /MyProject/ })).toBeTruthy();

    fireEvent.click(within(listPane).getByRole('button', { name: '池化 2' }));
    expect(within(listPane).queryByRole('button', { name: /MyProject/ })).toBeNull();
    expect(within(listPane).getByRole('button', { name: /主干验收/ })).toBeTruthy();

    fireEvent.click(within(listPane).getByRole('button', { name: '独占 1' }));
    expect(within(listPane).queryByRole('button', { name: /release-2.0/ })).toBeNull();
    expect(within(listPane).getByRole('button', { name: /主干验收/ })).toBeTruthy();

    fireEvent.click(within(listPane).getByRole('button', { name: '席位 1' }));
    expect(within(listPane).getByRole('button', { name: /主干验收/ })).toBeTruthy();

    fireEvent.click(within(listPane).getByRole('button', { name: '直连 1' }));
    expect(within(listPane).getByRole('button', { name: /MyProject/ })).toBeTruthy();

    fireEvent.click(within(listPane).getByRole('button', { name: '全部 3' }));
    const search = within(listPane).getByRole('textbox', { name: '搜索工程卡片' });
    fireEvent.change(search, { target: { value: '协议兼容' } });
    expect(within(listPane).getByRole('button', { name: /主干验收/ })).toBeTruthy();
    expect(within(listPane).queryByRole('button', { name: /MyProject/ })).toBeNull();

    fireEvent.click(within(listPane).getByRole('button', { name: '清空搜索' }));
    expect(within(listPane).getByRole('button', { name: /MyProject/ })).toBeTruthy();
  });

  it('validates pool linkName (ASCII, copyId required, duplicate link) and hides pool-only fields for direct cards', () => {
    render(
      <ProjectsSettings
        projects={makeProjects()}
        settings={makeSettings()}
        initialProjectId="card-pool-1"
        onSaveProject={vi.fn().mockResolvedValue(true)}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );

    const linkInput = screen.getByLabelText(/^入口目录名（ASCII）/) as HTMLInputElement;
    const saveBtn = screen.getByRole('button', { name: '保存修改' }) as HTMLButtonElement;
    expect(screen.getByText(/对应稳定入口：D:\/workspace\/Pool-Lite\/work\/main-verify/)).toBeTruthy();

    // 非 ASCII 入口名被拦截
    fireEvent.change(linkInput, { target: { value: '中文目录' } });
    expect(screen.getByText(/入口目录名仅支持 ASCII 字母/)).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    // 同池重复入口名被拦截
    fireEvent.change(linkInput, { target: { value: 'rel-2' } });
    expect(screen.getByText(/该工程池已存在入口「rel-2」/)).toBeTruthy();
    expect(saveBtn.disabled).toBe(true);

    // 独立槽位副本不能清空入口名
    fireEvent.click(screen.getByRole('button', { name: '放弃更改' }));
    const listPane = screen.getByRole('complementary', { name: '工程卡片列表' });
    fireEvent.click(within(listPane).getByRole('button', { name: /release-2.0/ }));
    const copyLink = screen.getByLabelText(/^入口目录名（ASCII）/) as HTMLInputElement;
    fireEvent.change(copyLink, { target: { value: '' } });
    expect(screen.getByText(/独立槽位副本须填写英文入口目录名/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '保存修改' }) as HTMLButtonElement).disabled).toBe(true);

    // 直连卡片不显示入口目录名与固定独占槽位
    fireEvent.click(screen.getByRole('button', { name: '放弃更改' }));
    fireEvent.click(within(listPane).getByRole('button', { name: /MyProject/ }));
    expect(screen.queryByLabelText(/^入口目录名（ASCII）/)).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /固定独占槽位/ })).toBeNull();
  });

  it('saves full card payload including tags, linkName, note, buttons, policies and meta removal with undo and Ctrl+S', async () => {
    const onSaveProject = vi.fn().mockResolvedValue(true);
    render(
      <ProjectsSettings
        projects={makeProjects()}
        settings={makeSettings()}
        initialProjectId="card-pool-1"
        onSaveProject={onSaveProject}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );

    // provider 和未勾选的 internal 工具不出现在按钮列表中
    expect(screen.queryByRole('checkbox', { name: /分支枚举/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /准备钩子/ })).toBeNull();

    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: '主干联调' } });
    fireEvent.change(screen.getByLabelText(/^自定义标签/), { target: { value: '常用，联调, 核心' } });
    fireEvent.change(screen.getByLabelText(/^入口目录名（ASCII）/), { target: { value: 'main-dev' } });
    fireEvent.change(screen.getByLabelText(/^卡片备注/), { target: { value: '已切换联调分支' } });

    // 勾选/取消按钮与策略
    fireEvent.click(screen.getByRole('checkbox', { name: 'SVN 工具' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /可认领席位/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /固定独占槽位/ }));

    // 清除 meta 支持撤销再清除
    fireEvent.click(screen.getByRole('button', { name: '清除状态 协议校验' }));
    expect(screen.getByText(/保存后将移除 1 个状态徽章/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '撤销清除' }));
    expect(screen.getByText('协议校验')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除状态 协议校验' }));

    // 使用 Ctrl+S 保存
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(onSaveProject).toHaveBeenCalledOnce());
    expect(onSaveProject.mock.calls[0][1]).toEqual({
      name: '主干联调',
      tags: ['常用', '联调', '核心'],
      buttons: ['rider', 'cursor', 'svn-tool'],
      pinned: true,
      claimable: false,
      note: '已切换联调分支',
      pinnedSlot: false,
      linkName: 'main-dev',
      meta: { proto: null },
    });
    expect(await screen.findByRole('button', { name: '已保存' })).toBeTruthy();
  });

  it('preserves dirty draft across polling updates and syncs external updates when clean', () => {
    const initial = makeProjects();
    const { rerender } = render(
      <ProjectsSettings
        projects={initial}
        settings={makeSettings()}
        initialProjectId="card-pool-1"
        onSaveProject={vi.fn().mockResolvedValue(true)}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );

    // 干净状态下服务端变更应自动同步
    const updatedClean = makeProjects();
    updatedClean[0].note = '服务端新备注';
    rerender(
      <ProjectsSettings
        projects={updatedClean}
        settings={makeSettings()}
        onSaveProject={vi.fn().mockResolvedValue(true)}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^卡片备注/) as HTMLTextAreaElement).value).toBe('服务端新备注');

    // 有未保存修改时，轮询传回新数组引用不得覆盖本地草稿
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: '编辑中名称' } });
    const polled = makeProjects();
    polled[0].name = '远端改名';
    rerender(
      <ProjectsSettings
        projects={polled}
        settings={makeSettings()}
        onSaveProject={vi.fn().mockResolvedValue(true)}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^显示名称/) as HTMLInputElement).value).toBe('编辑中名称');
  });

  it('guards switching cards while dirty with keep editing, discard and switch, or save and switch', async () => {
    const onSaveProject = vi.fn().mockResolvedValue(true);
    render(
      <ProjectsSettings
        projects={makeProjects()}
        settings={makeSettings()}
        initialProjectId="card-pool-1"
        onSaveProject={onSaveProject}
        onRemoveProject={vi.fn().mockResolvedValue(true)}
        onAddProject={vi.fn()}
      />,
    );

    const listPane = screen.getByRole('complementary', { name: '工程卡片列表' });
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: '暂未保存' } });
    fireEvent.click(within(listPane).getByRole('button', { name: /MyProject/ }));

    expect(screen.getByText(/切换到「MyProject」前如何处理/)).toBeTruthy();

    // 继续编辑
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryByText(/切换到「MyProject」前如何处理/)).toBeNull();
    expect((screen.getByLabelText(/^显示名称/) as HTMLInputElement).value).toBe('暂未保存');

    // 放弃修改并切换
    fireEvent.click(within(listPane).getByRole('button', { name: /MyProject/ }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并切换' }));
    expect((screen.getByLabelText(/^显示名称/) as HTMLInputElement).value).toBe('MyProject');

    // 保存并切换
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: 'MyProject 2' } });
    fireEvent.click(within(listPane).getByRole('button', { name: /release-2.0/ }));
    fireEvent.click(screen.getByRole('button', { name: '保存并切换' }));
    await waitFor(() => expect(onSaveProject).toHaveBeenCalledOnce());
    expect(onSaveProject.mock.calls[0][1]).toMatchObject({ name: 'MyProject 2' });
    await waitFor(() => expect((screen.getByLabelText(/^显示名称/) as HTMLInputElement).value).toBe('release-2.0'));
  });

  it('shows ProjectSet chips with jump callback and supports inline card removal confirmation', async () => {
    const onOpenSet = vi.fn();
    const onRemoveProject = vi.fn().mockResolvedValue(true);
    render(
      <ProjectsSettings
        projects={makeProjects()}
        settings={makeSettings()}
        initialProjectId="card-pool-1"
        onSaveProject={vi.fn().mockResolvedValue(true)}
        onRemoveProject={onRemoveProject}
        onAddProject={vi.fn()}
        onOpenSet={onOpenSet}
      />,
    );

    const setSection = screen.getByRole('region', { name: '所属项目集' });
    expect(within(setSection).getByText('日常流水线（链）')).toBeTruthy();
    fireEvent.click(within(setSection).getByRole('button', { name: '示例项目集 A' }));
    expect(onOpenSet).toHaveBeenCalledWith('set-a');

    // 卡片移除二次确认
    fireEvent.click(screen.getByRole('button', { name: '移除 主干验收' }));
    expect(screen.getByText(/自动解除独占保护锁与清理专属入口软链/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认移除' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '移除 主干验收' }));
    fireEvent.click(screen.getByRole('button', { name: '确认移除' }));
    await waitFor(() => expect(onRemoveProject).toHaveBeenCalledOnce());
    expect(onRemoveProject.mock.calls[0][0].id).toBe('card-pool-1');
  });
});
