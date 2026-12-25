// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.fn();

vi.mock('./lib/api', () => ({
  native: true,
  api: (...args: unknown[]) => apiMock(...args),
}));

import { SlotsAdmin, type SlotsAdminView } from './SlotsAdmin';

const sampleView: SlotsAdminView = {
  maxSlots: 6,
  storage: { minFreeGiB: 150 },
  disks: [
    {
      root: 'E:\\workspace\\Demo-Pool-Lite-Slots',
      minFreeGiB: 150,
      totalGiB: 1863.0,
      usedGiB: 1206.3,
      freeGiB: 656.7,
      availableGiB: 506.7,
      usedPercent: 64.8,
      activeSlots: 2,
      retiredSlots: 1,
    },
    {
      root: 'H:\\workspace\\Demo-Pool-Empty',
      minFreeGiB: 200,
      totalGiB: 1000.0,
      usedGiB: 100.0,
      freeGiB: 900.0,
      availableGiB: 700.0,
      usedPercent: 10.0,
      activeSlots: 0,
      retiredSlots: 0,
    },
  ],
  slots: [
    { id: 's01', branch: 'trunk', state: 'idle', path: 'E:\\workspace\\Demo-Pool-Lite-Slots\\s01', variables: {} },
  ],
  retired: [
    {
      id: 's03',
      branch: 'RelPub_S2_20261106',
      path: 'E:\\workspace\\Demo-Pool-Lite-Slots\\s03',
      removedAt: '2026-12-13T10:00:00.000Z',
      status: 'kept',
      exists: true,
      lastError: null,
    },
  ],
};

afterEach(() => {
  cleanup();
  apiMock.mockReset();
});

describe('SlotsAdmin', () => {
  it('renders total/used/free/available disk stats and retired slot lifecycle', async () => {
    apiMock.mockResolvedValueOnce(sampleView);
    render(<SlotsAdmin id="lite" onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('1863.0 GiB')).toBeTruthy();
    });
    expect(screen.getByText('1206.3 GiB')).toBeTruthy();
    expect(screen.getByText('656.7 GiB')).toBeTruthy();
    expect(screen.getByText('506.7 GiB')).toBeTruthy();
    expect(screen.getByText('本池 2 槽')).toBeTruthy();
    expect(screen.getByText('已剔除 1 槽')).toBeTruthy();
    expect(screen.getByText('已剔除·保留中')).toBeTruthy();
  });

  it('supports adding, editing (locking path when occupied), and removing storage roots', async () => {
    apiMock.mockResolvedValueOnce(sampleView);
    apiMock.mockResolvedValueOnce({ ok: true, summary: '已添加存储目录', view: sampleView });
    apiMock.mockResolvedValueOnce({ ok: true, summary: '已更新安全下限', view: sampleView });
    apiMock.mockResolvedValueOnce({ ok: true, summary: '已移除存储目录', view: sampleView });
    render(<SlotsAdmin id="lite" onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('+ 添加存储目录')).toBeTruthy();
    });

    // 新增存储目录
    fireEvent.click(screen.getByText('+ 添加存储目录'));
    fireEvent.change(screen.getByLabelText('新存储目录路径'), { target: { value: 'I:\\Demo-Slots' } });
    fireEvent.change(screen.getByLabelText('新存储目录安全下限'), { target: { value: '300' } });
    fireEvent.click(screen.getByText('确认添加'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/lite/slots-admin', {
        action: 'storage-add',
        path: 'I:\\Demo-Slots',
        minFreeGiB: 300,
        createDir: true,
      });
    });

    // 有槽位的目录：移除按钮禁用、编辑时路径框锁定但可改下限
    const removeButtons = screen.getAllByText('移除') as HTMLButtonElement[];
    expect(removeButtons[0].disabled).toBe(true);
    expect(removeButtons[1].disabled).toBe(false);

    const editButtons = screen.getAllByText('编辑');
    fireEvent.click(editButtons[0]);
    const lockedPath = screen.getByLabelText('编辑存储目录路径 E:\\workspace\\Demo-Pool-Lite-Slots') as HTMLInputElement;
    expect(lockedPath.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('编辑安全下限 E:\\workspace\\Demo-Pool-Lite-Slots'), { target: { value: '180' } });
    fireEvent.click(screen.getByText('保存修改'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/lite/slots-admin', {
        action: 'storage-update',
        oldPath: 'E:\\workspace\\Demo-Pool-Lite-Slots',
        path: 'E:\\workspace\\Demo-Pool-Lite-Slots',
        minFreeGiB: 180,
        createDir: true,
      });
    });

    // 无槽位目录可确认移除
    fireEvent.click(screen.getAllByText('移除')[1]);
    fireEvent.click(screen.getByText('确认移除'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/lite/slots-admin', {
        action: 'storage-remove',
        path: 'H:\\workspace\\Demo-Pool-Empty',
      });
    });
  });

  it('requires typing slot id for stage-2 permanent purge', async () => {
    apiMock.mockResolvedValueOnce(sampleView);
    apiMock.mockResolvedValueOnce({
      ok: true,
      taskId: 'task-1',
      summary: '已启动 s03 后台彻底删除任务',
      view: sampleView,
    });
    render(<SlotsAdmin id="lite" onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('彻底删除')).toBeTruthy();
    });
    fireEvent.click(screen.getByText('彻底删除'));

    const confirmBtn = screen.getByText('确认永久删除') as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    const input = screen.getByLabelText('确认彻底删除 s03');
    fireEvent.change(input, { target: { value: 's99' } });
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 's03' } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/lite/slots-admin', {
        action: 'purge',
        slot: 's03',
        confirmSlot: 's03',
      });
    });
  });

  it('shows unlimited space-gated hint when maxSlots is null', async () => {
    apiMock.mockResolvedValueOnce({ ...sampleView, maxSlots: null });
    render(<SlotsAdmin id="lite" onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText(/不限数量，按存储空间准入/)).toBeTruthy();
    });
    expect(screen.queryByText(/\/ 上限/)).toBeNull();
  });

  it('supports enabling vhdx config, editing base affinity rules, and converting/detaching slots', async () => {
    const vhdxView: SlotsAdminView = {
      ...sampleView,
      slots: [
        { id: 's01', branch: 'Rel_S2_20261106', state: 'idle', path: 'E:\\demo-pool\\slots\\s01', variables: {} },
        {
          id: 's05', branch: 'trunk', state: 'idle', path: 'G:\\slots\\s05', variables: {},
          vhdx: { base: 'trunk-verify', child: 's05', vhdxPath: 'G:\\vhdx\\trunk-verify\\verify-s05.vhdx', blockSizeMB: 1 },
        },
      ],
      vhdx: {
        config: { storeRoot: 'G:\\vhdx', storeRoots: ['G:\\vhdx', 'E:\\vhdx'], baseBlockSizeMB: 4, childBlockSizeMB: 1, defaultBaseSizeGB: 1400 },
        roots: [
          { path: 'G:\\vhdx', exists: true, totalGiB: 1863, usedGiB: 985, freeGiB: 878 },
          { path: 'E:\\vhdx', exists: true, totalGiB: 3626, usedGiB: 2970, freeGiB: 656 },
        ],
        bases: [
          {
            baseKey: 'trunk-verify', branch: 'trunk', matchPatterns: ['App_Daily'],
            storeRoot: 'G:\\vhdx', storeDir: 'G:\\vhdx\\trunk-verify', basePath: 'G:\\vhdx\\trunk-verify\\base.vhdx',
            baseSizeGB: 919.1, readonly: true, head: 'G:\\vhdx\\trunk-verify\\base.vhdx', chainDepth: 0,
            dailyChain: [], childrenCount: 1, pendingDaily: null, blockSizeMB: 4,
            children: [{ name: 's05', vhdx: 'G:\\vhdx\\trunk-verify\\verify-s05.vhdx', mount: 'G:\\slots\\s05', sizeGB: 0.05 }],
          },
        ],
        activeTasks: [],
      },
    };
    apiMock.mockResolvedValueOnce(vhdxView);
    apiMock.mockResolvedValueOnce({ ok: true, summary: '已更新规则', view: vhdxView });
    apiMock.mockResolvedValueOnce({ ok: true, taskId: 't-conv', summary: '已启动后台转换', view: vhdxView });
    apiMock.mockResolvedValueOnce({ ok: true, taskId: 't-det', summary: '已启动转回', view: vhdxView });

    render(<SlotsAdmin id="full" onError={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('trunk-verify')).toBeTruthy();
    });

    // 编辑亲缘规则
    fireEvent.click(screen.getByText('编辑规则'));
    fireEvent.change(screen.getByLabelText('母盘 trunk-verify 亲缘规则'), { target: { value: 'App_Daily, Dev_*' } });
    fireEvent.click(screen.getByText('保存规则'));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/full/slots-admin', {
        action: 'vhdx-base-meta',
        baseKey: 'trunk-verify',
        storeDir: 'G:\\vhdx\\trunk-verify',
        label: '',
        tags: [],
        note: '',
        branch: 'trunk',
        matchPatterns: ['App_Daily', 'Dev_*'],
      });
    });

    // 物理槽位转为 VHDX
    fireEvent.click(screen.getByText('转为 VHDX'));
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

    // VHDX 槽位转回物理目录（需二次确认）
    fireEvent.click(screen.getByText('转回物理目录'));
    const confirmDetachBtn = screen.getByText('确认转回') as HTMLButtonElement;
    expect(confirmDetachBtn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('确认转回物理目录 s05'), { target: { value: 's05' } });
    expect(confirmDetachBtn.disabled).toBe(false);
    fireEvent.click(confirmDetachBtn);
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('POST', '/api/pools/full/slots-admin', {
        action: 'vhdx-detach',
        slot: 's05',
        confirmSlot: 's05',
      });
    });
  });
});
