// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProcessManager } from './ProcessManager';
import * as apiModule from './lib/api';
import type { Project, RelatedProcess } from './lib/api';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { writable: true, value: vi.fn().mockImplementation((query: string) => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  })) });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const project: Project = { id: 'card', poolId: 'pool-a', poolRoot: 'D:/Pool', branch: 'trunk', name: 'Trunk', tags: [], buttons: [], pinned: false, inspection: { state: 'ready' } };
const rows: RelatedProcess[] = [
  { pid: 99476, name: 'rider64.exe', exe: 'C:/Rider/bin/rider64.exe', cmd: '', created: 1796641895000, appId: 'rider', reason: '已有实例接手' },
  { pid: 56100, name: 'fsnotifier.exe', exe: 'C:/Rider/bin/fsnotifier.exe', cmd: '', created: 1796641900000, appId: 'rider', reason: '子进程接手' },
];
const mockApi = (processes: RelatedProcess[]) => vi.spyOn(apiModule, 'api').mockImplementation(async (method, route) => {
  if (method === 'GET' && route === '/api/projects/card/processes') return { processes } as never;
  if (method === 'POST' && route === '/api/projects/card/processes') return { ok: true, killed: [99476] } as never;
  throw new Error('unexpected call');
});

describe('关联进程面板', () => {
  it('列出关联进程，默认不勾选，强杀按钮不可用', async () => {
    mockApi(rows);
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('rider64.exe')).toBeTruthy());
    expect(screen.getByText('fsnotifier.exe')).toBeTruthy();
    expect(screen.getByText(/#56100/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '强杀' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('已选 0 / 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: '关闭当前窗口' })).toBeTruthy();
  });

  it('勾选后强杀需二次确认，确认后提交所选 pid', async () => {
    const api = mockApi(rows);
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('rider64.exe')).toBeTruthy());
    fireEvent.click(document.querySelectorAll('.process-row input')[0]);
    expect(screen.getByText('已选 1 / 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '强杀' }));
    expect(screen.getByText(/确认强杀 1 个进程/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认强杀' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('POST', '/api/projects/card/processes', { pids: [99476] }));
    expect(screen.queryByText(/确认强杀 1 个进程/)).toBeNull();
  });

  it('二次确认可取消，不提交强杀', async () => {
    const api = mockApi(rows);
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('rider64.exe')).toBeTruthy());
    fireEvent.click(document.querySelectorAll('.process-row input')[0]);
    fireEvent.click(screen.getByRole('button', { name: '强杀' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText(/确认强杀 1 个进程/)).toBeNull();
    expect(api.mock.calls.filter(c => c[0] === 'POST')).toHaveLength(0);
  });

  it('关闭当前窗口回调 onClose', async () => {
    mockApi(rows);
    const onClose = vi.fn();
    render(<ProcessManager project={project} onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('rider64.exe')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '关闭当前窗口' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('无关联进程时给空态提示', async () => {
    mockApi([]);
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/当前没有关联进程/)).toBeTruthy());
    expect((screen.getByRole('button', { name: '强杀' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('区分展示目录外部占锁进程（source=external）并支持勾选强杀', async () => {
    const extRows: RelatedProcess[] = [
      { pid: 181984, name: 'Unity.exe', exe: 'C:/Unity/Unity.exe', cmd: 'Unity.exe -projectPath D:/Pool/s01', created: 1796641895000, appId: '', reason: '外部进程占用目录', source: 'external' },
    ];
    const api = vi.spyOn(apiModule, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/projects/card/processes') return { processes: extRows } as never;
      if (method === 'POST' && route === '/api/projects/card/processes') return { ok: true, killed: [181984] } as never;
      throw new Error('unexpected call');
    });
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Unity.exe')).toBeTruthy());
    expect(screen.getByText('外部占用')).toBeTruthy();
    fireEvent.click(document.querySelectorAll('.process-row input')[0]);
    fireEvent.click(screen.getByRole('button', { name: '强杀' }));
    fireEvent.click(screen.getByRole('button', { name: '确认强杀' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('POST', '/api/projects/card/processes', { pids: [181984] }));
  });

  it('锁冲突模式展示被锁文件、预选句柄占锁进程并支持结束并重试', async () => {
    const onClose = vi.fn();
    const onRetried = vi.fn();
    const api = vi.spyOn(apiModule, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/projects/card/processes') return { processes: rows } as never;
      if (method === 'POST' && route === '/api/tasks/task-99/resolve-lock') return { ok: true, killed: [4242], retriedTaskId: 'task-100' } as never;
      throw new Error(`unexpected call ${method} ${route}`);
    });
    render(
      <ProcessManager
        project={project}
        taskId="task-99"
        canRetry
        conflict={{
          phase: 'runtime',
          toolId: 'svn-tool',
          toolLabel: 'SVN 工具',
          policy: 'stop',
          needsRecovery: true,
          recoveryAttempted: 0,
          summary: 'SVN 更新命中文件锁',
          lockedFiles: ['D:/Pool/s01/Project/Assets/Plugins/AppCore.dll'],
          lockedProcesses: [{ pid: 4242, name: 'Unity.exe', source: 'file-handle', reason: '持有被锁文件句柄' }],
        }}
        onClose={onClose}
        onRetried={onRetried}
      />,
    );
    await waitFor(() => expect(screen.getByText('Unity.exe')).toBeTruthy());
    expect(screen.getByText('运行时文件锁（Reactive）')).toBeTruthy();
    expect(screen.getByText('重试自动解锁')).toBeTruthy();
    expect(screen.getByText('D:/Pool/s01/Project/Assets/Plugins/AppCore.dll')).toBeTruthy();
    expect(screen.getByText('持有文件句柄')).toBeTruthy();
    expect(screen.getByText('已选 1 / 3')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '结束并重试' }));
    expect(screen.getByText(/确认强杀 1 个进程并重试「SVN 工具」/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认结束并重试' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('POST', '/api/tasks/task-99/resolve-lock', { pids: [4242], retry: true }));
    expect(onClose).toHaveBeenCalled();
    expect(onRetried).toHaveBeenCalledWith('task-100');
  });

  it('瞬时锁冲突无存活占锁进程时，可直接解锁并重试', async () => {
    const onRetried = vi.fn();
    const api = vi.spyOn(apiModule, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/projects/card/processes') return { processes: [] } as never;
      if (method === 'POST' && route === '/api/tasks/task-88/resolve-lock') return { ok: true, killed: [], retriedTaskId: 'task-89' } as never;
      throw new Error(`unexpected call ${method} ${route}`);
    });
    render(
      <ProcessManager
        project={project}
        taskId="task-88"
        canRetry
        conflict={{
          phase: 'runtime',
          toolId: 'git-tool',
          toolLabel: 'Git 工具',
          policy: 'stop',
          needsRecovery: true,
          recoveryAttempted: 0,
          summary: 'Git 锁文件残留',
          lockedFiles: ['D:/Pool/s01/.git/index.lock'],
          lockedProcesses: [],
        }}
        onClose={vi.fn()}
        onRetried={onRetried}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: '解锁并重试' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '解锁并重试' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('POST', '/api/tasks/task-88/resolve-lock', { pids: [], retry: true }));
    expect(onRetried).toHaveBeenCalledWith('task-89');
  });

  it('支持全选与取消全选，并清理 //?/ verbatim 前缀显示', async () => {
    mockApi(rows);
    render(
      <ProcessManager
        project={project}
        taskId="task-101"
        canRetry
        conflict={{
          phase: 'runtime',
          toolId: 'app-workcopy-prepare',
          toolLabel: '准备工作副本',
          policy: 'stop',
          needsRecovery: true,
          recoveryAttempted: 0,
          summary: '目录被占用',
          lockedFiles: ['//?/E:/demo-pool-full/slots/s01/Project/Logs'],
          lockedProcesses: [],
        }}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('rider64.exe')).toBeTruthy());
    expect(screen.getByText('E:/demo-pool-full/slots/s01/Project/Logs')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 2 / 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '取消全选' }));
    expect(screen.getByText('已选 0 / 2')).toBeTruthy();
  });

  it('按父子进程树归组折叠，勾选根进程选中整组并可展开查看子进程', async () => {
    const longCmd = `"E:\\demo-pool-full\\slots\\s01\\UnityEngine\\WindowsEditor\\x64\\Release\\Data\\Tools\\UnityShaderCompiler.exe" "E:/demo-pool-full/slots/s01/Project/Temp/ShaderCache" --worker --very-long-argument-tail`;
    const treeRows: RelatedProcess[] = [
      { pid: 1000, ppid: 1, rootPid: 1000, name: 'Unity.exe', exe: 'E:/demo-pool-full/slots/s01/UnityEngine/Unity.exe', cmd: 'Unity.exe -projectPath E:/demo-pool-full/slots/s01/Project', created: 1796641895000, appId: 'app-unity', appLabel: 'UnityEditor', reason: '进程路径匹配', source: 'tracked', isChild: false, childCount: 3 },
      { pid: 1001, ppid: 1000, rootPid: 1000, name: 'UnityShaderCompiler.exe', exe: '', cmd: longCmd, created: 1796641896000, appId: 'app-unity', appLabel: 'UnityEditor', reason: 'UnityEditor 子进程', source: 'external', isChild: true, childCount: 0 },
      { pid: 1002, ppid: 1000, rootPid: 1000, name: 'UnityShaderCompiler.exe', exe: '', cmd: longCmd, created: 1796641897000, appId: 'app-unity', appLabel: 'UnityEditor', reason: 'UnityEditor 子进程', source: 'external', isChild: true, childCount: 0 },
      { pid: 1003, ppid: 1000, rootPid: 1000, name: 'UnityShaderCompiler.exe', exe: '', cmd: longCmd, created: 1796641898000, appId: 'app-unity', appLabel: 'UnityEditor', reason: 'UnityEditor 子进程', source: 'external', isChild: true, childCount: 0 },
    ];
    const api = vi.spyOn(apiModule, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route === '/api/projects/card/processes') return { processes: treeRows } as never;
      if (method === 'POST' && route === '/api/projects/card/processes') return { ok: true, killed: [1000, 1001, 1002, 1003] } as never;
      throw new Error(`unexpected call ${method} ${route}`);
    });
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Unity.exe')).toBeTruthy());
    expect(screen.getByText('UnityEditor')).toBeTruthy();
    expect(screen.getByText('含 3 个子进程')).toBeTruthy();
    // 默认折叠，不直接铺开 3 条子进程
    expect(screen.queryByText('UnityShaderCompiler.exe')).toBeNull();

    // 勾选根进程会联动选中整组 4 个 PID
    fireEvent.click(document.querySelectorAll('.process-row input')[0]);
    expect(screen.getByText('已选 4 / 4')).toBeTruthy();

    // 展开子进程并可展开长命令
    fireEvent.click(screen.getByRole('button', { name: '展开 3 个子进程' }));
    expect(screen.getAllByText('UnityShaderCompiler.exe')).toHaveLength(3);
    fireEvent.click(screen.getAllByRole('button', { name: '展开命令' })[0]);
    expect(screen.getByRole('button', { name: '收起命令' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '强杀' }));
    fireEvent.click(screen.getByRole('button', { name: '确认强杀' }));
    await waitFor(() => expect(api).toHaveBeenCalledWith('POST', '/api/projects/card/processes', { pids: [1000, 1001, 1002, 1003] }));
  });

  it('无父进程的同名孤儿外部进程会自动归组并支持一键选中', async () => {
    const orphans: RelatedProcess[] = [1, 2, 3, 4].map(i => ({
      pid: 2000 + i,
      ppid: 9999,
      rootPid: 2000 + i,
      name: 'UnityShaderCompiler.exe',
      exe: 'E:/s01/UnityShaderCompiler.exe',
      cmd: 'UnityShaderCompiler.exe E:/s01/Temp',
      created: 1796641895000 + i,
      appId: '',
      reason: '目录外部进程',
      source: 'external',
      isChild: false,
      childCount: 0,
    }));
    mockApi(orphans);
    render(<ProcessManager project={project} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('4 个孤儿进程')).toBeTruthy());
    fireEvent.click(document.querySelectorAll('.process-row input')[0]);
    expect(screen.getByText('已选 4 / 4')).toBeTruthy();
  });
});
