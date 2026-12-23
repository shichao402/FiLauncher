// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as apiModule from './lib/api';
import { ToolLogsView } from './ToolLogsView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ToolLogsView', () => {
  it('renders runs, parses OUT/ERR streams, filters errors and pins logs', async () => {
    const runItem: apiModule.LogRunMeta = {
      id: 'run-1',
      taskId: 'run-1',
      toolId: 'svn-tool',
      toolLabel: 'SVN 工具',
      action: 'run-app',
      projectId: 'p1',
      target: 'Demo_Trunk1',
      targetPath: 'D:/workspace/Demo_Trunk1',
      command: 'python toolset.py svn-tool --action status',
      cwd: 'D:/workspace/Demo_Trunk1',
      state: 'succeeded',
      exitCode: 0,
      message: 'SVN 工具 执行完成',
      startedAt: 1765600000000,
      finishedAt: 1765600001500,
      durationMs: 1500,
      relPath: '2026-12-13/143000_svn-tool_Demo_Trunk1_run1.log',
      bytes: 2048,
      lines: 3,
      truncated: false,
      droppedDiskLines: 0,
      pinned: false,
      artifacts: [],
      rerun: { route: '/api/apps/svn-tool/run', body: { projectId: 'p1', paramValues: { action: 'status' } } },
    };

    const apiSpy = vi.spyOn(apiModule, 'api').mockImplementation(async (method, route) => {
      if (method === 'GET' && route.startsWith('/api/logs?')) {
        return {
          items: [runItem],
          stats: { dir: 'C:/Logs', totalBytes: 2048, totalCount: 1, pinnedCount: 0, retentionDays: 14, maxTotalMb: 500, maxFileMb: 50 },
        };
      }
      if (method === 'GET' && route.startsWith('/api/logs/run-1/content')) {
        return {
          text: '[14:30:00.100][OUT] normal line\n[14:30:00.200][ERR] fatal warning\n',
          offset: 0,
          nextOffset: 66,
          totalBytes: 66,
          hasMoreBefore: false,
          hasMoreAfter: false,
        };
      }
      if (method === 'POST' && route === '/api/logs/run-1/pin') {
        return { ...runItem, pinned: true };
      }
      if (method === 'POST' && route === '/api/apps/svn-tool/run') {
        return { taskId: 'run-2', logId: 'run-2', runMode: 'captured' };
      }
      return {};
    });

    const onNotice = vi.fn();
    const onError = vi.fn();
    render(<ToolLogsView onOpenSettings={() => {}} onNotice={onNotice} onError={onError} />);

    await waitFor(() => expect(screen.getByText('normal line')).toBeTruthy());
    expect(screen.getByText('fatal warning')).toBeTruthy();

    // 仅看错误筛选
    fireEvent.click(screen.getByLabelText(/仅看错误/));
    expect(screen.queryByText('normal line')).toBeNull();
    expect(screen.getByText('fatal warning')).toBeTruthy();

    // 标星固定
    fireEvent.click(screen.getByTitle('标星固定（免受自动清理）'));
    await waitFor(() => expect(apiSpy).toHaveBeenCalledWith('POST', '/api/logs/run-1/pin', { pinned: true }));
    expect(onNotice).toHaveBeenCalledWith('已标星固定，不会参与自动清理');

    // 原参数重跑
    fireEvent.click(screen.getByRole('button', { name: /原参数重跑/ }));
    await waitFor(() => expect(apiSpy).toHaveBeenCalledWith('POST', '/api/apps/svn-tool/run', { projectId: 'p1', paramValues: { action: 'status' } }));
    expect(onError).not.toHaveBeenCalled();
  });
});
