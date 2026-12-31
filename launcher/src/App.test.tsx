// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App, { ProjectRow } from './App';
import * as launcherApi from './lib/api';
import { previewDeps, previewSettings, previewUpdate, type Project, type UpdateView } from './lib/api';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    })),
  });
});
afterEach(() => { cleanup(); localStorage.clear(); });

async function loaded() {
  render(<App />);
  await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(6));
}

describe('Launcher card interface', () => {
  it('filters by multiple keywords without legacy kind buttons', async () => {
    await loaded();
    expect(screen.queryByRole('button', { name: /^全量/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^精简/ })).toBeNull();
    const search = screen.getByRole('textbox', { name: '搜索工程' });
    fireEvent.change(search, { target: { value: 'main review' } });
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(within(screen.getByRole('article')).getByRole('heading').textContent).toBe('main');
    fireEvent.change(search, { target: { value: 'definitely-not-matching' } });
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    expect(screen.getByRole('heading', { name: '没有匹配的工程' })).toBeTruthy();
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getAllByRole('article')).toHaveLength(6);
  });

  it('pool projects can copy both the stable link path and the physical slot path', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText } });
    await loaded();
    const mainCard = screen.getByRole('article', { name: 'main' });
    const link = within(mainCard).getByRole('button', { name: '复制稳定路径（链接入口）' });
    const physical = within(mainCard).getByRole('button', { name: '复制物理路径（槽位目录）' });
    expect(link).toBeTruthy();
    expect(physical).toBeTruthy();
    fireEvent.click(physical);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('D:/workspace/Pool-Lite/slots/s01'));
    fireEvent.click(link);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('D:/workspace/Pool-Lite/work/main'));
    const unmounted = screen.getByRole('article', { name: 'hotfix-1' });
    expect(within(unmounted).getByRole('button', { name: '复制稳定路径' })).toBeTruthy();
    expect(within(unmounted).queryByRole('button', { name: '复制物理路径（槽位目录）' })).toBeNull();
    const local = screen.getByRole('article', { name: 'MyProject' });
    expect(within(local).getByRole('button', { name: '复制目录路径' })).toBeTruthy();
    expect(within(local).queryByRole('button', { name: '复制物理路径（槽位目录）' })).toBeNull();
  });

  it('jumps from home card edit button to project cards settings workbench and returns cleanly', async () => {
    await loaded();
    const search = screen.getByRole('textbox', { name: '搜索工程' });
    fireEvent.change(search, { target: { value: 'main' } });
    expect(screen.getAllByRole('article')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '编辑 main' }));
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    expect(screen.getByRole('heading', { name: '工程卡片' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull();
    expect(screen.getByRole('button', { name: '返回工程' })).toBeTruthy();
    expect(screen.getByText(/工程池分支 main/)).toBeTruthy();

    const name = screen.getByLabelText(/^显示名称/) as HTMLInputElement;
    expect(name.value).toBe('main');
    fireEvent.change(name, { target: { value: 'Main Review' } });
    expect(screen.getByText('有未保存更改')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('界面预览'));
    expect((screen.getByLabelText(/^显示名称/) as HTMLInputElement).value).toBe('Main Review');

    fireEvent.click(screen.getByRole('button', { name: '放弃更改' }));
    expect((screen.getByLabelText(/^显示名称/) as HTMLInputElement).value).toBe('main');

    fireEvent.click(screen.getByRole('button', { name: '返回工程' }));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect((screen.getByRole('textbox', { name: '搜索工程' }) as HTMLInputElement).value).toBe('main');
    fireEvent.change(screen.getByRole('textbox', { name: '搜索工程' }), { target: { value: '' } });
    expect(screen.getAllByRole('article')).toHaveLength(6);
  });

  it('switches to a complete settings page and returns to cards', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    expect(screen.getByRole('navigation', { name: '设置分类' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '工具' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '本机接口' }));
    expect(screen.getByRole('heading', { name: '本机能力接口' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '工程' }));
    expect(screen.getAllByRole('article')).toHaveLength(6);
  });

it('edits an app as one command with occupancy and console options', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const command = screen.getByLabelText(/^启动命令/) as HTMLInputElement;
    expect(command.value).toBe('"C:/Apps/rider/rider.exe" {projectRoot}');
    fireEvent.click(screen.getByRole('button', { name: /占用识别/ }));
    const trackMode = screen.getByRole('combobox', { name: '占用识别模式' }) as HTMLSelectElement;
    expect(trackMode.value).toBe('auto');
    const track = screen.getByLabelText(/^占用识别进程/) as HTMLInputElement;
    expect(track.placeholder).toBe('自动：C:/Apps/rider/rider.exe');
    fireEvent.change(command, { target: { value: 'D:/tools/open-rider.cmd {projectRoot}' } });
    expect(track.placeholder).toBe('自动：不识别（脚本入口）');
    fireEvent.change(track, { target: { value: 'rider64.exe' } });
    expect(track.value).toBe('rider64.exe');
    const trackWindow = screen.getByLabelText(/^占用识别窗口标题/) as HTMLInputElement;
    expect(trackWindow.value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: '按工程路径' }));
    expect(trackWindow.value).toBe('{path}');
    fireEvent.click(screen.getByRole('button', { name: '按目录名' }));
    expect(trackWindow.value).toBe('{dirName}');
    fireEvent.click(screen.getByRole('button', { name: '清空' }));
    expect(trackWindow.value).toBe('');
    fireEvent.change(trackMode, { target: { value: 'process-path' } });
    expect(screen.queryByLabelText(/^占用识别窗口标题/)).toBeNull();
    expect(screen.getByLabelText(/^排除参数/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^排除参数/), { target: { value: '-batchmode, -nographics' } });
    expect((screen.getByLabelText(/^排除参数/) as HTMLInputElement).value).toBe('-batchmode, -nographics');
    fireEvent.change(trackMode, { target: { value: 'jetbrains-ide' } });
    expect(screen.getByLabelText(/^占用识别进程/)).toBeTruthy();
    fireEvent.change(trackMode, { target: { value: 'none' } });
    expect(screen.queryByLabelText(/^占用识别进程/)).toBeNull();
    const runMode = screen.getByRole('combobox', { name: '工具运行模式' }) as HTMLSelectElement;
    expect(runMode.value).toBe('detach');
    fireEvent.change(runMode, { target: { value: 'captured' } });
    expect(runMode.value).toBe('captured');
    // 受管日志流模式下自动隐藏占用识别折叠区
    expect(screen.queryByRole('button', { name: /占用识别/ })).toBeNull();
    fireEvent.change(runMode, { target: { value: 'terminal' } });
    expect(runMode.value).toBe('terminal');
    expect(screen.getByRole('button', { name: /占用识别/ })).toBeTruthy();
    expect(screen.queryByLabelText(/^参数数组/)).toBeNull();
    expect(screen.queryByText(/不接受 BAT/)).toBeNull();
    expect(screen.queryByText(/内置应用不能删除/)).toBeNull();
    expect(screen.getByRole('button', { name: '删除工具' })).toBeTruthy();
  });

  it('guards deleting a custom app behind a confirmation', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '添加工具' }));
    expect(screen.getByRole('button', { name: '删除工具' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '删除工具' }));
    expect(screen.getByRole('button', { name: '确认删除' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('button', { name: '确认删除' })).toBeNull();
  });

  it('shows the update section with the reason updates are off in preview', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '软件更新' }));
    expect(screen.getByRole('heading', { name: '软件更新' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('不接入更新');
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull();
    expect(screen.queryByRole('button', { name: '检查更新' })).toBeNull();
    expect(screen.queryByRole('button', { name: '立即安装并重启' })).toBeNull();
  });

  it('lets the user install a downloaded update while a tracked application is still open', async () => {
    const downloaded: UpdateView = { ...previewUpdate, enabled: true, channel: 'dev', phase: 'downloaded',
      message: 'Launcher 跟踪的应用仍在使用工程。',
      available: { planId: 'p', version: '0.1.1+14', code: 14, mandatory: false, releaseNotes: '', releaseNotesUrl: '' } };
    const call = vi.spyOn(launcherApi, 'updateCall')
      .mockResolvedValueOnce(downloaded)
      .mockResolvedValueOnce({ ...downloaded, phase: 'applying', message: '正在准备安装…' });
    try {
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: '设置' }));
      fireEvent.click(screen.getByRole('button', { name: '软件更新' }));
      expect(screen.getByText('Launcher 跟踪的应用仍在使用工程。')).toBeTruthy();
      const install = screen.getByRole('button', { name: '立即安装并重启' }) as HTMLButtonElement;
      expect(install.disabled).toBe(false);
      fireEvent.click(install);
      expect(call).toHaveBeenLastCalledWith('update_apply');
      await waitFor(() => expect(screen.queryByRole('button', { name: '立即安装并重启' })).toBeNull());
      expect(screen.getByRole('status').textContent).toContain('正在准备安装');
    } finally { call.mockRestore(); }
  });

  it('allows switching update channels on a local-deployed build', async () => {
    const localView: UpdateView = { ...previewUpdate, enabled: true, channel: 'stable', currentVersion: '0.4.0-local', currentCode: 0, phase: 'idle', message: null };
    const call = vi.spyOn(launcherApi, 'updateCall').mockResolvedValue(localView);
    const setCh = vi.spyOn(launcherApi, 'updateSetChannel').mockResolvedValue({ ...localView, channel: 'dev' });
    try {
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: '设置' }));
      fireEvent.click(screen.getByRole('button', { name: '软件更新' }));
      expect(screen.getByText('本地部署')).toBeTruthy();
      expect(screen.getByRole('button', { name: '检查更新' })).toBeTruthy();
      const select = screen.getByLabelText('更新渠道') as HTMLSelectElement;
      expect(select.value).toBe('stable');
      expect(select.disabled).toBe(false);
      fireEvent.change(select, { target: { value: 'dev' } });
      await waitFor(() => expect(setCh).toHaveBeenCalledWith('dev'));
      await waitFor(() => expect(screen.getByText(/已切换到 dev 渠道/)).toBeTruthy());
    } finally {
      call.mockRestore();
      setCh.mockRestore();
    }
  });

  it('enables attached tools without removed validation flags and obeys card buttons', async () => {
    await loaded();
    expect(screen.getAllByRole('button', { name: 'Cursor' }).some(b=>(b as HTMLButtonElement).disabled===false)).toBe(true);
    const mainCard = screen.getByRole('article', { name: 'main' });
    expect(within(mainCard).queryByRole('button', { name: 'Unity' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Rider' })[0]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('不会启动应用或修改真实工程'));
  });
  it('lists checked runtime dependencies with version and source in settings', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '工具运行时' }));
    const cmake = screen.getByLabelText('依赖 CMake');
    expect(within(cmake).getByText('正常')).toBeTruthy();
    expect(cmake.textContent).toContain('v4.5.1');
    expect(cmake.textContent).toContain('内置安装');
    expect(screen.getByRole('button', { name: /重新检查/ })).toBeTruthy();
    expect(screen.queryByText(/不在任务执行过程中安装依赖/)).toBeNull();
  });

  it('explains what a missing runtime item blocks and hides windows verbatim prefixes', async () => {
    const original = previewSettings.runtime.toolsetRoot;
    previewSettings.runtime.toolsetRoot = '\\\\?\\D:\\workspace\\FiLauncher';
    try {
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: '设置' }));
      fireEvent.click(screen.getByRole('button', { name: '工具运行时' }));
      expect(screen.getByText(/缺了会怎样：Python 影响全部工程操作和生成构建；Node、工作副本池入口影响查看工程状态/)).toBeTruthy();
      expect(screen.getByText(/留空使用随 FiLauncher 内置的工作副本池/)).toBeTruthy();
      expect(screen.getByText(/不会改系统 PATH/)).toBeTruthy();
      const root = screen.getByDisplayValue('D:\\workspace\\FiLauncher') as HTMLInputElement;
      expect(root.value).toBe('D:\\workspace\\FiLauncher');
      expect(root.value).not.toContain('\\\\?\\');
      fireEvent.change(root, { target: { value: '\\\\?\\E:\\tools' } });
      expect((screen.getByDisplayValue('E:\\tools') as HTMLInputElement).value).toBe('E:\\tools');
    } finally { previewSettings.runtime.toolsetRoot = original; }
  });

  it('warns on the home page and offers one-click install for missing dependencies', async () => {
    const original = structuredClone(previewDeps.items);
    previewDeps.items = previewDeps.items.map(d => d.id === 'svn' ? { ...d, state: 'missing', installable: true, message: '未找到 SVN 命令行' } : d);
    try {
      await loaded();
      expect(screen.getByText(/缺少运行依赖：SVN 命令行/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '一键安装缺失项' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('界面预览'));
      fireEvent.click(screen.getByRole('button', { name: '查看详情' }));
      expect(screen.getByRole('heading', { name: '工具运行时' })).toBeTruthy();
      expect(within(screen.getByLabelText('依赖 SVN 命令行')).getByRole('button', { name: /安装 1\.14\.5/ })).toBeTruthy();
    } finally { previewDeps.items = original; }
  });

  it('groups by combinable keys with a fixed, persisted key order', async () => {
    await loaded();
    const bar = screen.getByRole('group', { name: '分组方式' });
    expect(screen.getByRole('region', { name: '工程列表' })).toBeTruthy();
    fireEvent.click(within(bar).getByRole('checkbox', { name: '分支' }));
    fireEvent.click(within(bar).getByRole('checkbox', { name: '工程池' }));
    const first = localStorage.getItem('filauncher.groupBy');
    expect(first).toBe('["pool","branch"]');
    const sections = screen.getAllByRole('region').filter(r => r.getAttribute('aria-label')?.startsWith('分组 '));
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.reduce((n, s) => n + within(s).getAllByRole('article').length, 0)).toBe(6);
    fireEvent.click(within(bar).getByRole('button', { name: '不分组' }));
    fireEvent.click(within(bar).getByRole('checkbox', { name: '工程池' }));
    fireEvent.click(within(bar).getByRole('checkbox', { name: '分支' }));
    expect(localStorage.getItem('filauncher.groupBy')).toBe(first);
  });

  it('sorts the list by a chosen key and direction, keeps pinned rows first and remembers the choice', async () => {
    await loaded();
    const order = () => screen.getAllByRole('article').map(a => a.getAttribute('aria-label'));
    expect(order()).toEqual(['main', 'feat-alpha', 'hotfix-1', 'MyProject', 'release-2.0', 'trunk']);
    const bar = screen.getByRole('group', { name: '排序方式' });
    fireEvent.change(within(bar).getByRole('combobox', { name: '排序字段' }), { target: { value: 'state' } });
    expect(within(bar).getByRole('button', { name: '排序方向：就绪在前，点击切换' })).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: /^排序方向：/ }));
    const desc = ['main', 'feat-alpha', 'hotfix-1', 'MyProject', 'release-2.0', 'trunk'];
    expect(order()).toEqual(desc);
    expect(JSON.parse(localStorage.getItem('filauncher.sort') ?? 'null')).toEqual({ key: 'state', dir: 'desc' });
    cleanup();
    await loaded();
    expect((screen.getByRole('combobox', { name: '排序字段' }) as HTMLSelectElement).value).toBe('state');
    expect(screen.getByRole('button', { name: '排序方向：需处理在前，点击切换' })).toBeTruthy();
    expect(order()).toEqual(desc);
  });

  it('shows local cards with their directory and only local actions', async () => {
    await loaded();
    const local = screen.getAllByRole('article').filter(a => within(a).queryByText('直连', { exact: true }));
    expect(local).toHaveLength(1);
    const card = local[0];
    expect(card.getAttribute('aria-label')).toBe('MyProject');
    expect(within(card).getByText('D:/workspace/MyProject')).toBeTruthy();
    expect(within(card).getByText('trunk', { exact: true })).toBeTruthy();
    for (const name of ['更新', '收工释放', '提前挂槽', '准备此分支']) expect(within(card).queryByRole('button', { name })).toBeNull();
    expect((within(card).getByRole('button', { name: 'Rider' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getAllByRole('button', { name: /^移除 / })).toHaveLength(screen.getAllByRole('article').length);
    expect(screen.queryByText('手动', { exact: true })).toBeNull();
    fireEvent.click(within(card).getByRole('button', { name: '移除 MyProject' }));
    expect(within(card).getByText(/不会删除目录、槽位或 SVN 内容/)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '确认移除' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('界面预览'));
    const pooled = screen.getAllByRole('article').find(a => a.getAttribute('aria-label') === 'trunk');
    expect(pooled).toBeTruthy();
    fireEvent.click(within(pooled!).getByRole('button', { name: '移除 trunk' }));
    expect(within(pooled!).getByText(/不会删除目录、槽位或 SVN 内容/)).toBeTruthy();
    fireEvent.click(within(pooled!).getByRole('button', { name: '取消' }));
  });


  it('adds a local working copy from the header and reports errors inside the dialog', async () => {
    await loaded();
    expect(screen.queryByRole('button', { name: '临时借调' })).toBeNull();
    expect(screen.queryByRole('button', { name: '再开一份' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '添加工程卡' }));
    const dialog = screen.getByRole('dialog', { name: '添加工程卡' });
    const modeTabs = within(dialog).getByRole('tablist', { name: '绑定方式' });
    const poolTab = within(modeTabs).getByRole('tab', { name: /工程池分支/ });
    const directTab = within(modeTabs).getByRole('tab', { name: /直连目录/ });
    expect(poolTab.getAttribute('aria-selected')).toBe('true');
    expect(directTab.getAttribute('aria-selected')).toBe('false');
    // 切到直连目录：校验必填、默认目录名占位符与预览模式错误提示
    fireEvent.click(directTab);
    expect(directTab.getAttribute('aria-selected')).toBe('true');
    const submit = within(dialog).getByRole('button', { name: '添加工程卡' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/工作副本目录/), { target: { value: 'D:\\workspace\\DemoCoreOnly1\\' } });
    expect((within(dialog).getByLabelText(/显示名称/) as HTMLInputElement).placeholder).toBe('DemoCoreOnly1');
    fireEvent.click(submit);
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('界面预览'));
    // 切换回工程池分支：统一表单支持独立入口预览、固定独占槽位与立即分配槽位（自动估算放置方案）
    fireEvent.click(poolTab);
    expect(within(dialog).getByLabelText(/SVN 版本号/)).toBeTruthy();
    expect(within(dialog).getByRole('checkbox', { name: /固定独占槽位/ })).toBeTruthy();
    const branchInput = within(dialog).getByRole('combobox', { name: 'SVN 分支' });
    fireEvent.change(branchInput, { target: { value: 'main' } });
    // 同池已存在 main 时提示入口冲突并自动推荐固定独占槽位
    expect((within(dialog).getByRole('checkbox', { name: /固定独占槽位/ }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText(/已存在入口「main」/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: 'main_feat2' } });
    expect(within(dialog).getByText(/\/work\/main_feat2/)).toBeTruthy();
    // 入口目录名硬限制 ASCII：填入中文时报错并禁用提交，填入英文时与中文显示名解耦
    fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: 'Trunk验收' } });
    const linkInput = within(dialog).getByLabelText(/入口目录名（ASCII）/) as HTMLInputElement;
    fireEvent.change(linkInput, { target: { value: 'Trunk验收' } });
    expect(within(dialog).getByText(/仅支持 ASCII/)).toBeTruthy();
    expect(submit.disabled).toBe(true);
    fireEvent.change(linkInput, { target: { value: 'trunk-verify' } });
    expect(within(dialog).getByText(/\/work\/trunk-verify/)).toBeTruthy();
    expect(submit.disabled).toBe(false);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /立即分配槽位/ }));
    expect(within(dialog).getByRole('region', { name: '槽位分配方案' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '创建并挂槽' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog', { name: '添加工程卡' })).toBeNull();
  });

  it('auto-estimates placement plan and lets users pick an alternate candidate slot', async () => {
    const origApi = launcherApi.api;
    const planPayload: launcherApi.Placement = {
      branch: 'AppDev_HotFix',
      selected: { mode: 'switch', slot: 's02', path: 'F:/slots/s02', fromBranch: 'AppDev_HotFix_20261130', reason: '闲置非工程槽（名称最接近）' },
      candidates: [
        { mode: 'switch', slot: 's02', path: 'F:/slots/s02', fromBranch: 'AppDev_HotFix_20261130', reason: '闲置非工程槽（名称最接近）' },
        { mode: 'switch', slot: 's04', path: 'F:/slots/s04', fromBranch: 'RelPub_S2_20261106', reason: '闲置非工程槽（空闲可切换）' },
        { mode: 'create', slot: 's07', path: 'F:/slots/s07', reason: '新建空槽位（需全量检出）' },
      ],
    };
    const apiSpy = vi.spyOn(launcherApi, 'api').mockImplementation(async <T,>(method: string, route: string, body?: unknown) => {
      if (method === 'POST' && route === '/api/copies/candidates') return { taskId: 'cand-1' } as T;
      if (method === 'POST' && route === '/api/copies/plan') return { taskId: 'plan-1' } as T;
      if (method === 'POST' && route === '/api/projects') return { projectId: 'new-1', taskId: 'create-1' } as T;
      return origApi<T>(method, route, body);
    });
    const finishSpy = vi.spyOn(launcherApi, 'finishTask').mockImplementation(async (taskId: string) => {
      if (taskId === 'cand-1') return { choices: [{ value: 'AppDev_HotFix' }] };
      if (taskId === 'plan-1') return { placement: planPayload };
      return {};
    });
    try {
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: '添加工程卡' }));
      const dialog = screen.getByRole('dialog', { name: '添加工程卡' });
      const branchInput = within(dialog).getByRole('combobox', { name: 'SVN 分支' });
      fireEvent.change(branchInput, { target: { value: 'AppDev_HotFix' } });
      fireEvent.click(within(dialog).getByRole('checkbox', { name: /立即分配槽位/ }));

      const group = await within(dialog).findByRole('radiogroup', { name: '候选槽位' });
      const radios = within(group).getAllByRole('radio') as HTMLInputElement[];
      expect(radios).toHaveLength(3);
      expect(radios[0].checked).toBe(true);
      expect(within(group).getByText('推荐')).toBeTruthy();
      expect(within(group).getByText(/AppDev_HotFix_20261130/)).toBeTruthy();
      expect(within(group).getByText('闲置非工程槽（名称最接近）')).toBeTruthy();
      expect(within(group).getByText('s04')).toBeTruthy();
      expect(within(group).getByText('s07')).toBeTruthy();

      const planCallsBefore = apiSpy.mock.calls.filter(([m, r]) => m === 'POST' && r === '/api/copies/plan').length;
      expect(planCallsBefore).toBe(1);

      // 编辑显示名称与备注不应重复触发放置估算
      fireEvent.change(within(dialog).getByLabelText(/显示名称/), { target: { value: '热修验证' } });
      fireEvent.change(within(dialog).getByLabelText(/卡片备注/), { target: { value: '临时核对' } });
      await new Promise(resolve => setTimeout(resolve, 400));
      const planCallsAfter = apiSpy.mock.calls.filter(([m, r]) => m === 'POST' && r === '/api/copies/plan').length;
      expect(planCallsAfter).toBe(1);

      // 改选候选槽位 s04 后提交
      fireEvent.click(radios[1]);
      expect(radios[1].checked).toBe(true);
      const createBtn = within(dialog).getByRole('button', { name: '创建并挂槽' }) as HTMLButtonElement;
      expect(createBtn.disabled).toBe(false);
      fireEvent.click(createBtn);

      await waitFor(() => {
        expect(apiSpy).toHaveBeenCalledWith('POST', '/api/projects', expect.objectContaining({
          poolId: 'pool-a',
          branch: 'AppDev_HotFix',
          name: '热修验证',
          note: '临时核对',
          placeNow: true,
          approvedSlot: 's04',
          approvedPath: 'F:/slots/s04',
        }));
      });
    } finally {
      apiSpy.mockRestore();
      finishSpy.mockRestore();
    }
  });

  it('manages both pooled and direct project cards in settings without global save button', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '工程卡片' }));
    expect(screen.getByRole('heading', { name: '工程卡片' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存设置' })).toBeNull();
    expect(screen.queryByRole('button', { name: '返回工程' })).toBeNull();

    const listPane = screen.getByRole('complementary', { name: '工程卡片列表' });
    expect(within(listPane).getByRole('button', { name: /main/ })).toBeTruthy();
    expect(within(listPane).getByRole('button', { name: /MyProject/ })).toBeTruthy();

    fireEvent.click(within(listPane).getByRole('button', { name: '直连 1' }));
    expect(within(listPane).queryByRole('button', { name: /main/ })).toBeNull();
    fireEvent.click(within(listPane).getByRole('button', { name: /MyProject/ }));

    expect(screen.getByText(/直连目录 D:\/workspace\/MyProject/)).toBeTruthy();
    const save = screen.getByRole('button', { name: '保存修改' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: '主干工作副本' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('界面预览'));

    fireEvent.click(within(listPane).getByRole('button', { name: '添加工程卡' }));
    expect(screen.getByRole('dialog', { name: '添加工程卡' })).toBeTruthy();
  });

  it('shows tracked occupancy and lets unmounted cards open with automatic slot allocation', async () => {
    await loaded();
    const card = (name: string) => screen.getAllByRole('article').find(a => a.getAttribute('aria-label') === name)!;
    expect(within(card('main')).getByText('使用中')).toBeTruthy();
    expect(within(card('release-2.0')).getByText(/^空闲 · \d+ 分钟后自动收工$/)).toBeTruthy();
    expect(within(card('trunk')).getByText('池中保留')).toBeTruthy();
    const unmounted = card('hotfix-1');
    expect(within(unmounted).getByText('未挂槽')).toBeTruthy();
    expect(within(unmounted).getByText(/打开或执行工具时自动分配/)).toBeTruthy();
    expect(within(unmounted).getByRole('button', { name: '提前挂槽' })).toBeTruthy();
    expect((within(unmounted).getByRole('button', { name: '目录' }) as HTMLButtonElement).disabled).toBe(false);
    const rider = within(unmounted).getByRole('button', { name: 'Rider' }) as HTMLButtonElement;
    expect(rider.disabled).toBe(false);
    fireEvent.click(rider);
    await waitFor(() => expect(within(unmounted).getByRole('alert').textContent).toContain('不会启动应用'));
  });

  it('edits the idle grace period in its own settings section', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '占用与收工' }));
    expect(screen.getByRole('heading', { name: '占用与收工' })).toBeTruthy();
    const input = screen.getByLabelText(/空闲宽限期/) as HTMLInputElement;
    expect(input.value).toBe('30');
    fireEvent.change(input, { target: { value: '5000' } });
fireEvent.blur(input);
    expect(input.value).toBe('1440');
    expect(screen.getByText(/按工具配置实时观测进程与窗口/)).toBeTruthy();
  });

  it('prompts for parameters on card click and allows editing paramDefs/helper in settings', async () => {
    const project = {
      id: 'p-param',
      name: 'trunk',
      branch: 'trunk',
      origin: 'local' as const,
      root: 'D:/work/trunk',
      tags: [],
      buttons: ['builder', 'helper-list'],
      pinned: false,
      inspection: { state: 'ready', path: 'D:/work/trunk', branch: 'trunk' },
    };
    const profiles = [
      {
        id: 'helper-list',
        label: '枚举器',
        command: 'python list.py',
        cwd: '{projectRoot}',
        track: '',
        console: false,
        helper: true,
      },
      {
        id: 'builder',
        label: '打包',
        command: 'python build.py',
        params: '--type {type}',
        cwd: '{projectRoot}',
        track: '',
        console: false,
        paramDefs: [
          { name: 'type', label: '构建类型', required: true, allowCustom: false, options: [{ value: 'aaa', label: '模式A' }, { value: 'bbb', label: '模式B' }] },
        ],
      },
    ];
    const onRun = vi.fn().mockResolvedValue({});
    render(
      <ProjectRow
        project={project}
        profiles={profiles}
        onViewTask={vi.fn()}
        onRun={onRun}
        onCopy={vi.fn()}
      />,
    );

    // 辅助工具不渲染按钮，带参工具渲染按钮
    expect(screen.queryByRole('button', { name: /枚举器/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /打包/ }));

    // 弹出参数确认对话框，选择 bbb 并按 Enter 直接提交
    const select = await screen.findByLabelText('构建类型') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'bbb' } });
    fireEvent.keyDown(select, { key: 'Enter' });
    await waitFor(() => expect(onRun).toHaveBeenCalledWith('open', { appId: 'builder', paramValues: { type: 'bbb' } }));

    // 设置页中可添加交互参数、勾选运行依赖并切换工具类型（工具 / 参数提供器 / 工具链）
    cleanup();
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '添加工具' }));
    fireEvent.click(screen.getByRole('button', { name: /并发、锁与运行依赖/ }));
    const cmakeBox = screen.getByLabelText('CMake (cmake)') as HTMLInputElement;
    expect(cmakeBox.checked).toBe(false);
    fireEvent.click(cmakeBox);
    expect(cmakeBox.checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /交互参数与变量/ }));
    fireEvent.click(screen.getByRole('button', { name: /添加交互参数/ }));
    expect(screen.getByLabelText('参数 1 变量名')).toBeTruthy();
    const kindSelect = screen.getByLabelText('工具类型') as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: 'provider' } });
    expect(screen.queryByLabelText('参数 1 变量名')).toBeNull();
    fireEvent.change(kindSelect, { target: { value: 'chain' } });
    expect(screen.getByLabelText('工具链步骤')).toBeTruthy();
    // 切换为工具链后，同一个折叠区（保持展开）显示工具链自动聚合属性
    expect(screen.getByLabelText('工具链自动聚合属性')).toBeTruthy();
  });

  it('keeps only primary apps directly on card and renders overflow tools in a Portal popover', async () => {
    const project: Project = {
      id: 'lite-1',
      origin: 'pool',
      poolId: 'pool-lite',
      poolRoot: 'D:/workspace/Demo-Pool-Lite',
      branch: 'trunk',
      name: 'DemoCoreOnly_Feature3',
      tags: [],
      buttons: ['rider', 'cursor', 'builder', 'app-build-all', 'app-switch-branch', 'svn-tool', 'app-workcopy-prepare'],
      pinned: false,
      inspection: { state: 'ready', held: false, path: 'D:/workspace/Demo-Pool-Lite/work/trunk' },
    };
    const profiles = [
      { id: 'rider', label: 'Rider', command: 'rider.exe {projectRoot}', track: '', console: false, cwd: '{projectRoot}', category: 'general' },
      { id: 'cursor', label: 'Cursor', command: 'cursor.exe {projectRoot}', track: '', console: false, cwd: '{projectRoot}', category: 'general' },
      { id: 'builder', label: 'Builder', command: 'bp.exe {projectRoot}', track: '', console: false, cwd: '{projectRoot}', category: 'project' },
      { id: 'app-build-all', label: '快速增量构建', kind: 'chain' as const, command: '', track: '', console: false, runMode: 'captured' as const, cwd: '{projectRoot}', category: 'project', steps: [] },
      { id: 'app-switch-branch', label: '一站式切换分支', kind: 'chain' as const, command: '', track: '', console: false, runMode: 'captured' as const, cwd: '{projectRoot}', category: 'project', steps: [] },
      { id: 'svn-tool', label: 'SVN 工具', command: 'svn.exe', track: '', console: false, runMode: 'captured' as const, cwd: '{projectRoot}', category: 'general' },
      { id: 'app-workcopy-prepare', label: '准备工作副本', internal: true, command: 'py prep', track: '', console: false, runMode: 'captured' as const, cwd: '{projectRoot}', category: 'project' },
    ];
    const onRun = vi.fn().mockResolvedValue({});
    render(
      <ProjectRow
        project={project}
        profiles={profiles}
        onViewTask={vi.fn()}
        onRun={onRun}
        onCopy={vi.fn()}
      />,
    );

    const card = screen.getByRole('article', { name: 'DemoCoreOnly_Feature3' });
    expect(within(card).getByRole('button', { name: 'Rider' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Cursor' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'Builder' })).toBeTruthy();
    expect(within(card).queryByRole('button', { name: /快速增量构建/ })).toBeNull();
    expect(within(card).queryByRole('button', { name: /SVN 工具/ })).toBeNull();

    const trigger = within(card).getByRole('button', { name: /工具 \+3/ });
    fireEvent.click(trigger);

    const menu = await screen.findByRole('menu', { name: '工程工具与工具链' });
    // 通过 Portal 挂载在卡片 DOM 之外，避免被 .project-list 的 overflow:hidden 裁切
    expect(card.contains(menu)).toBe(false);
    expect(within(menu).getByRole('menuitem', { name: /快速增量构建/ })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: /SVN 工具/ })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /准备工作副本/ })).toBeNull();

    const search = within(menu).getByPlaceholderText('搜索工具或工具链…');
    fireEvent.change(search, { target: { value: 'svn' } });
    expect(within(menu).queryByRole('menuitem', { name: /快速增量构建/ })).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: /SVN 工具/ }));
    await waitFor(() => expect(onRun).toHaveBeenCalledWith('open', { appId: 'svn-tool' }));
  });

  it('renders root VCS badge, subRepos badges, tool meta badges, note and triggers onEdit', () => {
    const onEdit = vi.fn();
    const project = {
      id: 'card-uuid-1',
      origin: 'direct' as const,
      root: 'D:/workspace/Demo_Trunk1',
      branch: 'App_Daily',
      name: 'App_Daily',
      note: '当前在调试 S2 协议',
      meta: {
        proto: { label: '协议校验', value: '已同步', tone: 'ok' },
      },
      tags: ['联调'],
      buttons: ['rider'],
      effectiveButtons: ['rider'],
      pinned: false,
      inspection: {
        state: 'ready',
        vcs: 'svn',
        branch: 'App_Daily',
        path: 'D:/workspace/Demo_Trunk1',
        physicalPath: 'D:/workspace/Demo_Trunk1',
        subRepos: [
          { label: 'SchemaRepo', path: 'SchemaRepo', vcs: 'git', branch: 'App_Daily_Schema', state: 'ok' },
        ],
      },
    };
    const profiles = [
      { id: 'rider', label: 'Rider', command: 'rider.exe', track: '', console: false, runMode: 'detach' as const, cwd: '{projectRoot}', category: 'general' },
    ];
    render(
      <ProjectRow
        project={project}
        profiles={profiles}
        onViewTask={vi.fn()}
        onRun={vi.fn()}
        onCopy={vi.fn()}
        onEdit={onEdit}
      />,
    );

    const card = screen.getByRole('article', { name: 'App_Daily' });
    // 即使标题与分支名相同，也显示根 VCS 分支徽章与子仓库徽章
    expect(within(card).getByText('SVN')).toBeTruthy();
    expect(within(card).getByText('SchemaRepo')).toBeTruthy();
    expect(within(card).getByText('App_Daily_Schema')).toBeTruthy();
    expect(within(card).getByText('协议校验')).toBeTruthy();
    expect(within(card).getByText('已同步')).toBeTruthy();
    expect(within(card).getByText('当前在调试 S2 协议')).toBeTruthy();

    fireEvent.click(within(card).getByRole('button', { name: '编辑 App_Daily' }));
    expect(onEdit).toHaveBeenCalledOnce();
  });

  it('shows active agent hold with reclaim button and exposeToAgent settings toggle', async () => {
    const project: Project = {
      id: 'p-agent',
      poolId: 'pool-full',
      poolRoot: 'D:/workspace/Demo-Pool-Full',
      origin: 'pool',
      branch: 'trunk',
      name: 'Trunk验收',
      linkName: 'trunk-verify',
      tags: [],
      buttons: [],
      pinned: false,
      inspection: {
        state: 'ready',
        held: true,
        path: 'D:/workspace/Demo-Pool-Full/work/trunk-verify',
        physicalPath: 'G:/workspace/Demo-Pool-Full-Slots/s05',
        holds: {
          'filauncher-agent:lv-run1': {
            label: 'AgentCI 回归',
            mode: 'attach',
            expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
          },
        },
      },
    };
    render(
      <ProjectRow
        project={project}
        profiles={[]}
        onViewTask={vi.fn()}
        onRun={vi.fn().mockResolvedValue({})}
        onCopy={vi.fn()}
      />,
    );
    const card = screen.getByRole('article', { name: 'Trunk验收' });
    expect(within(card).getByText(/Agent 占用 · AgentCI 回归（协作附着/)).toBeTruthy();
    expect(within(card).getByRole('button', { name: '收回' })).toBeTruthy();
  });

  it('lets user toggle exposeToAgent and edit agentDesc in tool settings', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: /入口可见性与 Agent 开放/ }));
    const checkbox = screen.getByRole('checkbox', { name: /允许外部 \/ Agent 调用/ }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.queryByLabelText(/^外部说明/)).toBeNull();
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    const desc = screen.getByLabelText(/^外部说明/) as HTMLInputElement;
    fireEvent.change(desc, { target: { value: '编译并验证目标' } });
    expect(desc.value).toBe('编译并验证目标');
  });

  it('shows dirty state in settings header, supports discard and Ctrl+S save', async () => {
    const real = launcherApi.api;
    const put = vi.fn();
    const spy = vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route, body) => {
      if (method === 'PUT' && route === '/api/settings') { put(structuredClone(body)); return {} as never; }
      return real(method, route, body) as never;
    });
    try {
      await loaded();
      fireEvent.click(screen.getByRole('button', { name: '设置' }));
      const nav = screen.getByRole('navigation', { name: '设置分类' });
      expect(within(nav).getByText('工程管理')).toBeTruthy();
      expect(within(nav).getByText('工具与编排')).toBeTruthy();
      expect(within(nav).getByText('运行与日志')).toBeTruthy();
      expect(within(nav).getByText('应用与系统')).toBeTruthy();

      expect(screen.queryByText('有未保存更改')).toBeNull();
      const nameInput = screen.getByLabelText(/^工具名称/) as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: 'Rider Pro' } });
      expect(screen.getByText('有未保存更改')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: '放弃更改' }));
      expect((screen.getByLabelText(/^工具名称/) as HTMLInputElement).value).toBe('Rider');
      expect(screen.queryByText('有未保存更改')).toBeNull();

      fireEvent.change(screen.getByLabelText(/^工具名称/), { target: { value: 'Rider Saved' } });
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      await waitFor(() => expect(put).toHaveBeenCalledOnce());
      expect((put.mock.calls[0][0] as { apps: { id: string; label: string }[] }).apps[0].label).toBe('Rider Saved');
    } finally {
      spy.mockRestore();
    }
  });

  it('switches project sets in master-detail layout and adds a new set', async () => {
    await loaded();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '项目集' }));
    const listPane = screen.getByRole('complementary', { name: '项目集列表' });
    expect(within(listPane).getByRole('button', { name: /示例项目集 A/ })).toBeTruthy();
    fireEvent.click(within(listPane).getByRole('button', { name: /示例项目集 B/ }));
    expect(screen.getByRole('heading', { name: '示例项目集 B' })).toBeTruthy();
    fireEvent.click(within(listPane).getByRole('button', { name: /添加项目集/ }));
    expect(screen.getByRole('heading', { name: '新项目集' })).toBeTruthy();
  });

  it('supports generic claimable seat badges, inline claim/update/unclaim actions and search filtering', async () => {
    const origApi = launcherApi.api;
    const apiSpy = vi.spyOn(launcherApi, 'api').mockImplementation(async <T,>(method: string, route: string, body?: unknown) => {
      if (method === 'POST' && route === '/api/projects/seat-free/claim') return { ok: true } as T;
      if (method === 'PATCH' && route === '/api/projects/seat-busy/claim') return { ok: true } as T;
      if (method === 'POST' && route === '/api/projects/seat-busy/unclaim') return { ok: true, wasClaimed: true } as T;
      return origApi<T>(method, route, body);
    });
    try {
      const onEdit = vi.fn();
      const onClaimChanged = vi.fn().mockResolvedValue(undefined);
      const freeSeat: Project = {
        id: 'seat-free',
        origin: 'pool',
        poolId: 'lite',
        poolRoot: 'D:/PoolLite',
        branch: 'trunk',
        name: 'seat-free',
        linkName: 'seat-free',
        claimable: true,
        claim: null,
        tags: [],
        buttons: [],
        pinned: false,
        inspection: { state: 'ready', path: 'D:/PoolLite/work/seat-free', physicalPath: 'E:/Slots/s01' },
      };
      const busySeat: Project = {
        id: 'seat-busy',
        origin: 'pool',
        poolId: 'lite',
        poolRoot: 'D:/PoolLite',
        branch: 'trunk',
        name: 'seat-busy',
        linkName: 'seat-busy',
        claimable: true,
        claim: { summary: '协议联调', detail: '等待后端接口', ref: 'https://example.com/item/1', owner: 'alice', tone: 'warn' },
        tags: [],
        buttons: [],
        pinned: false,
        inspection: { state: 'ready', path: 'D:/PoolLite/work/seat-busy', physicalPath: 'E:/Slots/s02' },
      };

      expect(launcherApi.filterProjects([freeSeat, busySeat], '协议联调').map(p => p.id)).toEqual(['seat-busy']);
      expect(launcherApi.filterProjects([freeSeat, busySeat], '空闲席位').map(p => p.id)).toEqual(['seat-free']);

      render(
        <div>
          <ProjectRow project={freeSeat} profiles={[]} onViewTask={vi.fn()} onRun={vi.fn()} onCopy={vi.fn()} onClaimChanged={onClaimChanged} />
          <ProjectRow project={busySeat} profiles={[]} onViewTask={vi.fn()} onRun={vi.fn()} onCopy={vi.fn()} onEdit={onEdit} onClaimChanged={onClaimChanged} />
        </div>,
      );

      const freeCard = screen.getByRole('article', { name: 'seat-free' });
      expect(within(freeCard).getByText('席位')).toBeTruthy();
      expect(within(freeCard).getByText('空闲')).toBeTruthy();
      fireEvent.click(within(freeCard).getByRole('button', { name: '占位' }));
      fireEvent.change(within(freeCard).getByLabelText(/^占位说明/), { target: { value: '修复崩溃' } });
      fireEvent.change(within(freeCard).getByLabelText(/^占有人/), { target: { value: 'bob' } });
      fireEvent.click(within(freeCard).getByRole('button', { name: '确认占位' }));
      await waitFor(() => expect(apiSpy).toHaveBeenCalledWith('POST', '/api/projects/seat-free/claim', {
        summary: '修复崩溃',
        owner: 'bob',
        tone: 'warn',
      }));
      expect(onClaimChanged).toHaveBeenCalled();

      const busyCard = screen.getByRole('article', { name: 'seat-busy' });
      expect(within(busyCard).getByText('占位')).toBeTruthy();
      expect(within(busyCard).getByText('协议联调 · alice')).toBeTruthy();
      expect(within(busyCard).getByText('等待后端接口')).toBeTruthy();
      expect(within(busyCard).getByRole('link', { name: 'https://example.com/item/1' })).toBeTruthy();

      // 点击编辑触发外部跳转回调
      fireEvent.click(within(busyCard).getByRole('button', { name: '编辑 seat-busy' }));
      expect(onEdit).toHaveBeenCalledOnce();

      // 改占位
      fireEvent.click(within(busyCard).getByRole('button', { name: '改占位' }));
      fireEvent.change(within(busyCard).getByLabelText(/^补充说明/), { target: { value: '已联调通过' } });
      fireEvent.click(within(busyCard).getByRole('button', { name: '保存占位' }));
      await waitFor(() => expect(apiSpy).toHaveBeenCalledWith('PATCH', '/api/projects/seat-busy/claim', {
        summary: '协议联调',
        detail: '已联调通过',
        ref: 'https://example.com/item/1',
        owner: 'alice',
        tone: 'warn',
      }));

      // 释占位
      fireEvent.click(within(busyCard).getByRole('button', { name: '释占位' }));
      fireEvent.click(within(busyCard).getByRole('button', { name: '确认释占位' }));
      await waitFor(() => expect(apiSpy).toHaveBeenCalledWith('POST', '/api/projects/seat-busy/unclaim', {}));
    } finally {
      apiSpy.mockRestore();
    }
  });
});
