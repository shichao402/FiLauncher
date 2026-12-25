// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.fn();

vi.mock('./lib/api', () => ({
  native: true,
  api: (...args: unknown[]) => apiMock(...args),
}));

import { VhdxTreeSettings } from './VhdxTreeSettings';
import type { SlotsAdminView } from './SlotsAdmin';

const pools = [
  { id: 'full', label: 'Demo 全量池', root: 'D:/workspace/Demo-Pool-Full' },
];

const treeView: SlotsAdminView = {
  maxSlots: null,
  disks: [],
  slots: [
    { id: 's01', branch: 'Rel_S2_20261106', state: 'idle', path: 'E:\\slots\\s01', variables: {} },
    {
      id: 's05',
      branch: 'trunk',
      state: 'idle',
      path: 'G:\\slots\\s05',
      variables: {},
      vhdx: { base: 'trunk-verify', child: 's05', vhdxPath: 'G:\\vhdx\\trunk-verify\\verify-s05.vhdx', blockSizeMB: 1 },
    },
  ],
  retired: [],
  vhdx: {
    config: {
      storeRoot: 'G:\\vhdx',
      storeRoots: ['G:\\vhdx', 'E:\\vhdx'],
      baseBlockSizeMB: 4,
      childBlockSizeMB: 1,
      defaultBaseSizeGB: 1400,
    },
    roots: [
      { path: 'G:\\vhdx', exists: true, totalGiB: 1863, usedGiB: 985, freeGiB: 878 },
      { path: 'E:\\vhdx', exists: true, totalGiB: 3626, usedGiB: 2970, freeGiB: 656 },
    ],
    bases: [
      {
        baseKey: 'trunk-verify',
        label: '主干母盘',
        tags: ['主干'],
        note: '主干基准说明',
        branch: 'trunk',
        matchPatterns: ['App_Daily', 'Dev_*'],
        storeRoot: 'G:\\vhdx',
        storeDir: 'G:\\vhdx\\trunk-verify',
        basePath: 'G:\\vhdx\\trunk-verify\\base.vhdx',
        baseSizeGB: 919.1,
        readonly: true,
        head: 'G:\\vhdx\\trunk-verify\\base.vhdx',
        chainDepth: 0,
        dailyChain: [],
        childrenCount: 2,
        pendingDaily: null,
        blockSizeMB: 4,
        children: [
          { name: 's05', vhdx: 'G:\\vhdx\\trunk-verify\\verify-s05.vhdx', mount: 'G:\\slots\\s05', sizeGB: 6.7 },
          { name: 'ext-bundle', vhdx: 'G:\\vhdx\\trunk-verify\\verify-ext-bundle.vhdx', mount: 'G:\\slots\\ext', sizeGB: 18.2 },
        ],
      },
    ],
    activeTasks: [],
  },
};

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe('VhdxTreeSettings', () => {
  it('renders tree topology and simulates 3-tier branch routing live', async () => {
    apiMock.mockResolvedValue(treeView);
    render(<VhdxTreeSettings pools={pools} onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('主干母盘')).toBeTruthy();
    });
    expect(screen.getByText('trunk-verify')).toBeTruthy();
    expect(screen.getByText('主干')).toBeTruthy();
    expect(screen.getByText('主干基准说明')).toBeTruthy();
    expect(screen.getByText('ext-bundle')).toBeTruthy();
    expect(screen.getByText('s01')).toBeTruthy();

    const sim = screen.getByLabelText('测试分支路由');
    fireEvent.change(sim, { target: { value: 'trunk' } });
    expect(screen.getByText('精确直出 → 主干母盘 (trunk-verify)')).toBeTruthy();

    fireEvent.change(sim, { target: { value: 'App_Daily' } });
    expect(screen.getByText('亲缘派生 → 主干母盘 (trunk-verify) (App_Daily)')).toBeTruthy();

    fireEvent.change(sim, { target: { value: 'Legacy_S1' } });
    expect(screen.getByText('未命中 → 物理槽位')).toBeTruthy();
  });

  it('adds and removes affinity rule chips inline via vhdx-base-meta', async () => {
    apiMock.mockImplementation((method: string) =>
      Promise.resolve(method === 'GET' ? treeView : { ok: true, summary: '已更新规则', view: treeView }),
    );
    render(<VhdxTreeSettings pools={pools} onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByLabelText('为 trunk-verify 添加亲缘规则')).toBeTruthy();
    });

    const quickInput = screen.getByLabelText('为 trunk-verify 添加亲缘规则');
    fireEvent.change(quickInput, { target: { value: 'Feature_trunk_*' } });
    fireEvent.keyDown(quickInput, { key: 'Enter' });

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/full/slots-admin', {
        action: 'vhdx-base-meta',
        baseKey: 'trunk-verify',
        storeDir: 'G:\\vhdx\\trunk-verify',
        branch: 'trunk',
        matchPatterns: ['App_Daily', 'Dev_*', 'Feature_trunk_*'],
      });
    });

    fireEvent.click(screen.getByLabelText('移除规则 Dev_*'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/full/slots-admin', {
        action: 'vhdx-base-meta',
        baseKey: 'trunk-verify',
        storeDir: 'G:\\vhdx\\trunk-verify',
        branch: 'trunk',
        matchPatterns: ['App_Daily'],
      });
    });
  });

  it('triggers vhdx-audit on bound child and vhdx-convert on physical slot', async () => {
    apiMock.mockImplementation((method: string) =>
      Promise.resolve(method === 'GET' ? treeView : { ok: true, summary: '已完成', view: treeView }),
    );
    render(<VhdxTreeSettings pools={pools} onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('空间审计')).toBeTruthy();
    });

    fireEvent.click(screen.getByText('空间审计'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/full/slots-admin', {
        action: 'vhdx-audit',
        slot: 's05',
      });
    });

    fireEvent.click(screen.getByText('升级为新母盘'));
    fireEvent.click(screen.getByText('开始后台转换'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/full/slots-admin', expect.objectContaining({
        action: 'vhdx-convert',
        slot: 's01',
        storeRoot: 'G:\\vhdx',
        baseKey: 'b01',
        cleanupBackup: true,
      }));
    });
  });

  it('keeps manually selected non-VHDX pool and avoids refetching when pools prop gets new array references', async () => {
    const litePool = { id: 'lite', label: 'Demo 精简池', root: 'D:/workspace/Demo-Pool-Lite' };
    const fullPool = { id: 'full', label: 'Demo 全量池', root: 'D:/workspace/Demo-Pool-Full' };
    const liteView: SlotsAdminView = {
      maxSlots: null,
      disks: [],
      slots: [{ id: 's01', branch: 'trunk', state: 'idle', path: 'E:\\lite\\s01', variables: {} }],
      retired: [],
    };
    apiMock.mockImplementation((method: string, url: string) => {
      if (method === 'GET' && url === '/api/pools/lite/slots-admin') return Promise.resolve(liteView);
      if (method === 'GET' && url === '/api/pools/full/slots-admin') return Promise.resolve(treeView);
      return Promise.resolve({ ok: true, summary: '完成', view: liteView });
    });

    const { rerender } = render(<VhdxTreeSettings pools={[litePool, fullPool]} onError={vi.fn()} />);

    // Initially auto-selects the first VHDX-enabled pool (full)
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Demo 全量池/ }).getAttribute('aria-selected')).toBe('true');
    });

    // User manually switches to the non-VHDX pool (lite)
    fireEvent.click(screen.getByRole('tab', { name: /Demo 精简池/ }));
    await waitFor(() => {
      expect(screen.getByText(/该工程池尚未启用 VHDX 隐藏母盘/)).toBeTruthy();
    });
    expect(screen.getByRole('tab', { name: /Demo 精简池/ }).getAttribute('aria-selected')).toBe('true');

    // Open the [vhdx] policy editor
    fireEvent.click(screen.getByRole('button', { name: '启用 VHDX' }));
    expect(screen.getByText('[vhdx] 母盘目录与默认策略')).toBeTruthy();

    const callsBeforeRerender = apiMock.mock.calls.length;

    // Simulate App.tsx 1.5s polling delivering new pools array & object references with identical ids/roots
    rerender(<VhdxTreeSettings pools={[{ ...litePool }, { ...fullPool }]} onError={vi.fn()} />);
    rerender(<VhdxTreeSettings pools={[{ ...litePool }, { ...fullPool }]} onError={vi.fn()} />);

    expect(screen.getByRole('tab', { name: /Demo 精简池/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('[vhdx] 母盘目录与默认策略')).toBeTruthy();
    expect(apiMock.mock.calls.length).toBe(callsBeforeRerender);
  });
});
