// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostedAuthPrompt, NodeSwitcher } from './NodeSwitcher';
import * as nodesModule from './lib/nodes';
import type { KernelHealth, KernelNode } from './lib/nodes';

const LINUX_HEALTH: KernelHealth = {
  ok: true,
  name: 'FiLauncher',
  version: '0.2.0',
  platform: 'linux',
  mode: 'headless',
  hostname: 'linux-ci-01',
  capabilities: {
    desktop: false,
    guiLaunch: false,
    openDirectory: false,
    palette: false,
    updater: false,
    depsInstall: false,
    occupancy: false,
  },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('NodeSwitcher', () => {
  it('renders active pill, adds/tests/saves/switches and removes a remote node', async () => {
    const testSpy = vi.spyOn(nodesModule, 'testNodeConnection').mockResolvedValue(LINUX_HEALTH);
    const onSelectNode = vi.fn();
    const onSaveNodes = vi.fn();
    const onHostedTokenSubmit = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <NodeSwitcher
        activeNode={null}
        health={null}
        nodes={[]}
        hostedWeb={null}
        connected={false}
        authRequired={false}
        connectionError=""
        onSelectNode={onSelectNode}
        onSaveNodes={onSaveNodes}
        onHostedTokenSubmit={onHostedTokenSubmit}
      />,
    );

    const trigger = screen.getByRole('button', { name: /切换内核节点：预览模式/ });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '内核节点管理' });
    expect(dialog).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '添加远程节点' }));
    fireEvent.change(screen.getByLabelText('节点名称'), { target: { value: 'CI 构建机' } });
    fireEvent.change(screen.getByLabelText('节点服务地址'), { target: { value: 'http://10.0.0.12:17650/' } });
    fireEvent.change(screen.getByLabelText('节点访问令牌'), { target: { value: 'secret-token' } });

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(testSpy).toHaveBeenCalledWith('http://10.0.0.12:17650/', 'secret-token'));
    expect(await screen.findByText(/Linux · 无头 · v0.2.0 · linux-ci-01/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '保存并切换' }));
    expect(onSaveNodes).toHaveBeenCalledTimes(1);
    const savedList = onSaveNodes.mock.calls[0][0] as KernelNode[];
    expect(savedList).toHaveLength(1);
    expect(savedList[0]).toMatchObject({
      name: 'CI 构建机',
      url: 'http://10.0.0.12:17650',
      token: 'secret-token',
      kind: 'remote',
    });
    expect(onSelectNode).toHaveBeenCalledWith(savedList[0]);

    // 重新渲染为已选中远程节点并测试移除流程
    rerender(
      <NodeSwitcher
        activeNode={savedList[0]}
        health={LINUX_HEALTH}
        nodes={savedList}
        hostedWeb={null}
        connected={true}
        authRequired={false}
        connectionError=""
        onSelectNode={onSelectNode}
        onSaveNodes={onSaveNodes}
        onHostedTokenSubmit={onHostedTokenSubmit}
      />,
    );

    const activeTrigger = screen.getByRole('button', { name: /切换内核节点：Linux 无头 · linux-ci-01/ });
    fireEvent.click(activeTrigger);
    await screen.findByRole('dialog', { name: '内核节点管理' });

    fireEvent.click(screen.getByRole('button', { name: '移除节点 CI 构建机' }));
    fireEvent.click(screen.getByRole('button', { name: '确认移除' }));
    expect(onSaveNodes).toHaveBeenLastCalledWith([]);
    expect(onSelectNode).toHaveBeenLastCalledWith(null);
  });

  it('shows hosted Web UI token prompt inside switcher and standalone HostedAuthPrompt', async () => {
    const onHostedTokenSubmit = vi.fn().mockResolvedValue(undefined);
    const sameOrigin: KernelNode = { id: 'same-origin', name: '当前主机', url: '', token: '', kind: 'same-origin' };

    render(
      <NodeSwitcher
        activeNode={sameOrigin}
        health={null}
        nodes={[]}
        hostedWeb={{ hosted: true, name: 'FiLauncher', mode: 'headless' }}
        connected={false}
        authRequired={true}
        connectionError="未授权 (UNAUTHORIZED)"
        onSelectNode={vi.fn()}
        onSaveNodes={vi.fn()}
        onHostedTokenSubmit={onHostedTokenSubmit}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /切换内核节点：当前主机 · 待认证/ }));
    const input = await screen.findByLabelText('当前主机访问令牌');
    fireEvent.change(input, { target: { value: 'hosted-tok' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(onHostedTokenSubmit).toHaveBeenCalledWith('hosted-tok'));

    cleanup();
    const onStandaloneSubmit = vi.fn().mockResolvedValue(undefined);
    render(<HostedAuthPrompt error="请重新认证" onSubmit={onStandaloneSubmit} />);
    expect(screen.getByRole('alert').textContent).toContain('请重新认证');
    fireEvent.change(screen.getByLabelText('托管服务访问令牌'), { target: { value: 'tok-abc' } });
    fireEvent.click(screen.getByRole('button', { name: '连接' }));
    await waitFor(() => expect(onStandaloneSubmit).toHaveBeenCalledWith('tok-abc'));
  });
});
