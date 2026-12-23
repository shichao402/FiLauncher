// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as launcher from './lib/api';
import { ParamPromptDialog } from './ParamPromptDialog';

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const project: launcher.Project = {
  id: 'p1',
  name: 'trunk',
  branch: 'trunk',
  origin: 'local',
  root: 'D:/work/trunk',
  tags: [],
  buttons: ['build'],
  pinned: false,
  inspection: { state: 'ready', path: 'D:/work/trunk', branch: 'trunk' },
};

const profile: launcher.Profile = {
  id: 'build',
  label: '打包工具',
  command: 'python build.py',
  params: '--type {type} --note {note}',
  cwd: '{projectRoot}',
  track: '',
  console: false,
  paramDefs: [
    {
      name: 'type',
      label: '构建类型',
      required: true,
      allowCustom: false,
      options: [{ value: 'aaa', label: '模式A' }, { value: 'bbb', label: '模式B' }],
      provider: 'list-types',
    },
    {
      name: 'note',
      label: '备注',
      required: false,
      allowCustom: true,
      default: 'from-{branch}',
    },
  ],
};

describe('ParamPromptDialog', () => {
  it('prefills history/default, fetches dynamic options, filters by text, and advances/submits on Enter', async () => {
    localStorage.setItem('filauncher.param.history', JSON.stringify({
      values: { build: { type: [{ value: 'bbb', usedAt: 2000 }] } },
      lastRun: { build: { type: 'bbb' } },
    }));
    const apiSpy = vi.spyOn(launcher, 'api').mockImplementation(async <T,>(_m: string, route: string): Promise<T> => {
      if (route === '/api/param-options') {
        return { options: [{ value: 'ccc', label: '动态C' }] } as T;
      }
      throw new Error(`unexpected route ${route}`);
    });
    const onSubmit = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();

    render(<ParamPromptDialog project={project} profile={profile} onClose={onClose} onSubmit={onSubmit} />);

    const typeField = await screen.findByLabelText('构建类型') as HTMLInputElement;
    await waitFor(() => expect(typeField.value).toBe('模式B (bbb)'));
    const noteField = screen.getByLabelText('备注') as HTMLInputElement;
    expect(noteField.value).toBe('from-trunk');

    // 外显快捷条严格仅包含最近历史（模式B），不会把静态选项重复外显
    const recentGroup = screen.getByRole('group', { name: /构建类型 最近使用/ });
    expect(recentGroup.querySelectorAll('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '模式A' })).toBeNull();

    // 动态候选已加载，可通过文本筛选直接定位并用 Enter 确认跳到下一项
    await waitFor(() => expect(apiSpy).toHaveBeenCalledWith('POST', '/api/param-options', { providerId: 'list-types', projectId: 'p1' }));
    fireEvent.focus(typeField);
    fireEvent.change(typeField, { target: { value: '动态C' } });
    await waitFor(() => expect(screen.getByRole('option').textContent).toContain('动态C'));
    fireEvent.keyDown(typeField, { key: 'Enter' });

    expect(typeField.value).toBe('动态C (ccc)');
    expect(document.activeElement).toBe(noteField);
    fireEvent.change(noteField, { target: { value: 'release-1' } });
    fireEvent.keyDown(noteField, { key: 'Enter' });

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ type: 'ccc', note: 'release-1' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('keeps user selections intact when parent refreshes props every 1.5s', async () => {
    const apiSpy = vi.spyOn(launcher, 'api').mockResolvedValue({ options: [{ value: 'ccc', label: '动态C' }] });
    const onSubmit = vi.fn().mockResolvedValue(true);
    const { rerender } = render(
      <ParamPromptDialog project={project} profile={profile} settings={launcher.previewSettings} onClose={vi.fn()} onSubmit={onSubmit} />,
    );

    const typeField = await screen.findByLabelText('构建类型') as HTMLInputElement;
    const noteField = screen.getByLabelText('备注') as HTMLInputElement;
    await waitFor(() => expect(noteField.value).toBe('from-trunk'));

    // 用户选择「模式B」并修改备注
    fireEvent.focus(typeField);
    fireEvent.change(typeField, { target: { value: '模式B' } });
    fireEvent.keyDown(typeField, { key: 'Enter' });
    fireEvent.change(noteField, { target: { value: 'my-edited-note' } });
    expect(typeField.value).toBe('模式B (bbb)');

    // 模拟 App 定时轮询 refresh() 传入全新引用的 project / profile / settings
    rerender(
      <ParamPromptDialog
        project={structuredClone(project)}
        profile={structuredClone(profile)}
        settings={structuredClone(launcher.previewSettings)}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    // 用户刚选的值绝不被拉回，也不会重复请求动态候选
    expect(typeField.value).toBe('模式B (bbb)');
    expect(noteField.value).toBe('my-edited-note');
    expect(apiSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '执行工具' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ type: 'bbb', note: 'my-edited-note' }));
  });

  it('falls back to manual input when dynamic provider fails', async () => {
    vi.spyOn(launcher, 'api').mockRejectedValueOnce(new Error('脚本超时'));
    const dynOnlyProfile: launcher.Profile = {
      ...profile,
      paramDefs: [{ name: 'target', label: '动态目标', required: true, allowCustom: false, provider: 'list-targets' }],
    };
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(<ParamPromptDialog project={project} profile={dynOnlyProfile} onClose={vi.fn()} onSubmit={onSubmit} />);

    await screen.findByText(/动态获取失败/);
    const input = screen.getByLabelText('动态目标') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'manual-target' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ target: 'manual-target' }));
  });

  it('lets standalone tool pick a registered project or custom directory in a single Combobox before submitting', async () => {
    const standaloneProfile: launcher.Profile = {
      id: 'git-tool',
      label: 'Git 工具',
      category: 'general',
      projectTarget: 'required',
      command: 'python toolset.py',
      params: 'git-tool --project-root {projectRoot} --action {action}',
      cwd: '{projectRoot}',
      track: '',
      console: true,
      paramDefs: [
        { name: 'action', label: '操作', required: true, allowCustom: false, options: [{ value: 'status', label: '状态' }, { value: 'pull', label: '拉取' }], default: 'status' },
      ],
    };
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(<ParamPromptDialog projects={[project]} profile={standaloneProfile} onClose={vi.fn()} onSubmit={onSubmit} />);

    const targetField = await screen.findByLabelText('目标工程或目录') as HTMLInputElement;
    // 默认选中已登记工程且只显示可读工程名（不暴露内部 project:p1）
    expect(targetField.value).toBe('trunk');

    // 直接在同一 Combobox 中输入任意目录路径并 Enter 跳到操作字段
    fireEvent.change(targetField, { target: { value: 'D:/workspace/AnyRepo' } });
    fireEvent.keyDown(targetField, { key: 'Enter' });

    const actionField = screen.getByLabelText('操作') as HTMLInputElement;
    expect(document.activeElement).toBe(actionField);
    fireEvent.change(actionField, { target: { value: '拉取' } });
    fireEvent.keyDown(actionField, { key: 'Enter' });

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ action: 'pull' }, { projectRoot: 'D:/workspace/AnyRepo' }));
  });
});
