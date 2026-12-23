// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App, { ProjectRow } from './App';
import * as launcherApi from './lib/api';
import { previewDeps, type DepsView, type Profile, type Project } from './lib/api';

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

const project: Project = { id: 'full-pub', poolId: 'pool-b', poolRoot: 'E:/demo-pool-full', branch: 'RelPub_S2_20261106', name: 'RelPub_S2_20261106', tags: [], buttons: ['heat'], pinned: false,
  inspection: { state: 'ready', held: false } };
const heat: Profile = { id: 'heat', label: '预热 Unity', command: '"C:/tools/heat.exe" {projectRoot}', track: '', console: false, cwd: '{projectRoot}', once: true };
const tracked = (appIds: string[]): Project => ({ ...project, occupancy: { state: 'active', signals: [], sessions: 1, adopted: false, appIds } });
const props = (project: Project, profiles: Profile[]) => ({ project, profiles, deps: previewDeps as DepsView | null,
  onViewTask: vi.fn(), onRun: vi.fn().mockResolvedValue({ taskId: 'new-task' }), onCopy: vi.fn(), onSave: vi.fn() });

describe('one-shot tool (once) guard', () => {
  it('keeps the button enabled but asks for confirmation before re-running a tracked tool', async () => {
    const p = props(tracked(['heat']), [heat]);
    render(<ProjectRow {...p} />);
    const button = screen.getByRole('button', { name: '预热 Unity' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(button.title).toContain('正在运行');
    expect(button.className).toContain('once-running');
    expect(button.querySelector('.spin')).toBeTruthy();
    fireEvent.click(button);
    expect(p.onRun).not.toHaveBeenCalled();
    expect(screen.getByText(/「预热 Unity」尚未结束|预热 Unity 尚未结束/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '确认强行执行' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认强行执行' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'heat' }));
    expect(screen.queryByRole('button', { name: '确认强行执行' })).toBeNull();
  });

  it('cancel closes the confirmation without running', () => {
    const p = props(tracked(['heat']), [heat]);
    render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: '预热 Unity' }));
    expect(screen.getByRole('button', { name: '确认强行执行' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(p.onRun).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '确认强行执行' })).toBeNull();
  });

  it('shows the running state when tracked, but opens directly when once is off', async () => {
    const p = props(tracked(['heat']), [{ ...heat, once: false }]);
    render(<ProjectRow {...p} />);
    const button = screen.getByRole('button', { name: '预热 Unity' }) as HTMLButtonElement;
    expect(button.className).toContain('once-running');
    expect(button.querySelector('.spin')).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'heat' }));
  });

  it('opens directly when appIds does not include the once tool', async () => {
    const p = props(tracked(['rider']), [heat]);
    render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: '预热 Unity' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'heat' }));
  });

  it('shows the running state for any tracked tool, even without once', () => {
    const plain: Profile = { ...heat, id: 'plain', label: '普通工具', once: false };
    const p = props({ ...tracked(['plain']), buttons: ['plain'] }, [plain]);
    render(<ProjectRow {...p} />);
    const button = screen.getByRole('button', { name: '普通工具' }) as HTMLButtonElement;
    expect(button.className).toContain('once-running');
    expect(button.title).toContain('正在运行（占用跟踪）');
    expect(button.querySelector('.spin')).toBeTruthy();
    fireEvent.click(button);
    expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'plain' });
  });

  it('blocks a tool sharing the same mutex key as the running one on this card', () => {
    const quickBuild: Profile = { ...heat, id: 'quick-build', label: 'QuickBuild', once: true, mutex: 'build-editor' };
    const fullVerify: Profile = { ...heat, id: 'full-verify', label: 'FullVerify', once: true, mutex: 'build-editor' };
    const p = props({ ...tracked(['full-verify']), buttons: ['quick-build', 'full-verify'] }, [quickBuild, fullVerify]);
    render(<ProjectRow {...p} />);
    const quickBuildButton = screen.getByRole('button', { name: 'QuickBuild' }) as HTMLButtonElement;
    expect(quickBuildButton.className).not.toContain('once-running');
    expect(quickBuildButton.querySelector('.spin')).toBeNull();
    fireEvent.click(quickBuildButton);
    expect(p.onRun).not.toHaveBeenCalled();
    expect(screen.getByText(/同互斥组「build-editor」的「FullVerify」仍在运行/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
  });

  it('does not block a once tool in a different mutex group', async () => {
    const quickBuild: Profile = { ...heat, id: 'quick-build', label: 'QuickBuild', once: true, mutex: 'build-editor' };
    const other: Profile = { ...heat, id: 'other', label: '其它工具', once: true, mutex: 'another' };
    const p = props({ ...tracked(['full-verify']), buttons: ['quick-build', 'other'] }, [quickBuild, other]);
    render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: '其它工具' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'other' }));
  });

  it('blocks when a multi-key tool shares only one key with the running tool', () => {
    const quickBuild: Profile = { ...heat, id: 'quick-build', label: 'QuickBuild', once: true, mutex: ['build-editor', 'unity-editor'] };
    const fullVerify: Profile = { ...heat, id: 'full-verify', label: 'FullVerify', once: true, mutex: 'unity-editor' };
    const p = props({ ...tracked(['full-verify']), buttons: ['quick-build', 'full-verify'] }, [quickBuild, fullVerify]);
    render(<ProjectRow {...p} />);
    const quickBuildButton = screen.getByRole('button', { name: 'QuickBuild' }) as HTMLButtonElement;
    expect(quickBuildButton.className).not.toContain('once-running');
    fireEvent.click(quickBuildButton);
    expect(p.onRun).not.toHaveBeenCalled();
    expect(screen.getByText(/同互斥组「unity-editor」的「FullVerify」仍在运行/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
  });

  it('does not block when multi-key groups are disjoint', async () => {
    const quickBuild: Profile = { ...heat, id: 'quick-build', label: 'QuickBuild', once: true, mutex: ['build-editor', 'unity-editor'] };
    const fullVerify: Profile = { ...heat, id: 'full-verify', label: 'FullVerify', once: true, mutex: 'svn-write' };
    const p = props({ ...tracked(['full-verify']), buttons: ['quick-build', 'full-verify'] }, [quickBuild, fullVerify]);
    render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'QuickBuild' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'quick-build' }));
  });

  it('does not block when the mutex peer runs on a different card', async () => {
    const fullVerify: Profile = { ...heat, id: 'full-verify', label: 'FullVerify', once: true, mutex: 'build-editor' };
    const quickBuild: Profile = { ...heat, id: 'quick-build', label: 'QuickBuild', once: true, mutex: ['build-editor', 'unity-editor'] };
    const p = props({ ...project, occupancy: { state: 'active', signals: [], sessions: 1, adopted: false, appIds: [] }, buttons: ['quick-build'] }, [quickBuild, fullVerify]);
    render(<ProjectRow {...p} />);
    fireEvent.click(screen.getByRole('button', { name: 'QuickBuild' }));
    await waitFor(() => expect(p.onRun).toHaveBeenCalledWith('open', { appId: 'quick-build' }));
  });

  it('settings input writes multiple mutex keys back as an array', async () => {
    const real = launcherApi.api;
    const put = vi.fn();
    const spy = vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route, body) => {
      if (method === 'PUT' && route === '/api/settings') { put(structuredClone(body)); return {} as never; }
      return real(method, route, body) as never;
    });
    try {
      render(<App />);
      await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(6));
      fireEvent.click(screen.getByRole('button', { name: '设置' }));
      fireEvent.click(screen.getByRole('button', { name: /并发、锁与运行依赖/ }));
      const box = screen.getByPlaceholderText('build-editor, unity-editor') as HTMLInputElement;
      fireEvent.change(box, { target: { value: 'build-editor, unity-editor' } });
      fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
      await waitFor(() => expect(put).toHaveBeenCalledOnce());
      const saved = put.mock.calls[0][0] as { apps: Profile[] };
      expect(saved.apps.find(a => a.id === 'rider')?.mutex).toEqual(['build-editor', 'unity-editor']);
    } finally { spy.mockRestore(); }
  });

  it('settings checkbox writes once back into the saved settings', async () => {
    const real = launcherApi.api;
    const put = vi.fn();
    const spy = vi.spyOn(launcherApi, 'api').mockImplementation(async (method, route, body) => {
      if (method === 'PUT' && route === '/api/settings') { put(structuredClone(body)); return {} as never; }
      return real(method, route, body) as never;
    });
    try {
      render(<App />);
      await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(6));
      fireEvent.click(screen.getByRole('button', { name: '设置' }));
      fireEvent.click(screen.getByRole('button', { name: /并发、锁与运行依赖/ }));
      const box = screen.getByRole('checkbox', { name: /执行期间只允许点一次/ }) as HTMLInputElement;
      expect(box.checked).toBe(false);
      fireEvent.click(box);
      expect(box.checked).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
      await waitFor(() => expect(put).toHaveBeenCalledOnce());
      const saved = put.mock.calls[0][0] as { apps: Profile[] };
      expect(saved.apps.find(a => a.id === 'rider')?.once).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it('highlights running captured tool via activity SSOT, hides contradictory 未占用, and opens log on click', () => {
    const build: Profile = { id: 'app-build', label: '应用构建', command: 'python app_build.py', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}' };
    const localWithActivity: Project = {
      id: 'local-1', origin: 'local', root: 'D:/workspace/Demo_Trunk1', branch: 'trunk', name: 'Demo_Trunk1',
      tags: [], buttons: ['app-build'], pinned: false, inspection: { state: 'ready', held: false },
      occupancy: null,
      activity: {
        state: 'working', busy: true,
        task: { id: 'task-42', action: 'open', toolId: 'app-build', toolLabel: '应用构建', runMode: 'captured', state: 'working', message: '[2/9] SVN 更新工作副本', logId: 'log-42', cancelable: true },
        runningToolIds: ['app-build'], trackedAppIds: [],
        displayState: '应用构建 · [2/9] SVN 更新工作副本',
        showOccupancyBadge: false,
      },
    };
    const p = props(localWithActivity, [build]);
    render(<ProjectRow {...p} task={{ id: 'task-42', projectId: 'local-1', branch: 'trunk', action: 'open', state: 'working', message: '[2/9] SVN 更新工作副本', startedAt: Date.now(), lines: [], toolId: 'app-build', toolLabel: '应用构建' }} />);
    const btn = screen.getByRole('button', { name: '应用构建' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(btn.className).toContain('once-running');
    expect(btn.querySelector('.spin')).toBeTruthy();
    expect(btn.title).toContain('点击查看实时日志');
    expect(screen.queryByText('未占用')).toBeNull();
    expect(screen.getByText('应用构建 · [2/9] SVN 更新工作副本')).toBeTruthy();
    fireEvent.click(btn);
    expect(p.onViewTask).toHaveBeenCalledWith('task-42');
    expect(p.onRun).not.toHaveBeenCalled();
  });

  it('shows quick 处理锁冲突 action when latest task was blocked by preflight lockConflict', () => {
    const build: Profile = { id: 'app-build', label: '应用构建', command: 'python app_build.py', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}' };
    const p = props({ ...project, buttons: ['app-build'] }, [build]);
    render(<ProjectRow {...p} latestTask={{
      id: 'task-preflight', projectId: 'full-pub', branch: 'RelPub_S2_20261106', action: 'open',
      state: 'failed', message: '检测到冲突进程占用工程目录：Unity.exe #1234', startedAt: Date.now(), lines: [],
      result: {
        ok: false,
        result: {
          failed: true,
          lockConflict: {
            phase: 'preflight',
            toolId: 'app-build',
            toolLabel: '应用构建',
            policy: 'stop',
            needsRecovery: false,
            recoveryAttempted: 0,
            summary: '检测到冲突进程占用工程目录：Unity.exe #1234',
            lockedFiles: [],
            lockedProcesses: [{ pid: 1234, name: 'Unity.exe', source: 'directory' }],
          },
        },
      },
    }} />);
    const btn = screen.getByRole('button', { name: '处理文件锁冲突' });
    expect(btn).toBeTruthy();
    expect(btn.textContent).toContain('处理锁冲突');
  });

  it('shows 处理锁冲突 action when latest task failed with runtime file-handle lockConflict', () => {
    const svn: Profile = { id: 'svn-tool', label: 'SVN 工具', command: 'python svn_tool.py', track: '', console: false, runMode: 'captured', cwd: '{projectRoot}' };
    const p = props({ ...project, buttons: ['svn-tool'] }, [svn]);
    render(<ProjectRow {...p} latestTask={{
      id: 'task-runtime', projectId: 'full-pub', branch: 'RelPub_S2_20261106', action: 'open',
      state: 'failed', message: '遇到文件锁冲突', startedAt: Date.now(), lines: [],
      rerun: { route: '/api/projects/full-pub/open', body: { appId: 'svn-tool' } },
      result: {
        ok: false,
        result: {
          failed: true,
          lockConflict: {
            phase: 'runtime',
            toolId: 'svn-tool',
            toolLabel: 'SVN 工具',
            policy: 'stop',
            needsRecovery: true,
            recoveryAttempted: 0,
            summary: '遇到文件锁冲突',
            lockedFiles: ['E:/demo-pool-full/work/RelPub_S2_20261106/Project/Assets/Plugins/AppCore.dll'],
            lockedProcesses: [{ pid: 4321, name: 'Unity.exe', source: 'file-handle', reason: '持有被锁文件句柄' }],
          },
        },
      },
    }} />);
    const btn = screen.getByRole('button', { name: '处理文件锁冲突' });
    expect(btn).toBeTruthy();
    expect(btn.textContent).toContain('处理锁冲突');
  });
});
