import { describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  isTauri: () => true,
}));

import { api, updateCall } from './api';

describe('native invoke startup race guard', () => {
  it('retries only the "state not managed" race and then returns the result', async () => {
    invoke.mockRejectedValueOnce(new Error("state not managed for field `state` on command `api`. You must call `.manage()` before using this command"))
      .mockResolvedValueOnce({ ok: true });
    const result = await api<{ ok: boolean }>('GET', '/api/health');
    expect(result).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith('api', { method: 'GET', route: '/api/health', body: null });
  });

  it('does not retry ordinary command errors', async () => {
    invoke.mockReset().mockRejectedValue(new Error('接口或方法不存在'));
    await expect(api('GET', '/api/bad')).rejects.toThrow('接口或方法不存在');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('gives up after bounded retries on a persistent race', async () => {
    invoke.mockReset().mockRejectedValue(new Error('state not managed for field `state`'));
    await expect(api('GET', '/api/projects')).rejects.toThrow('state not managed');
    expect(invoke).toHaveBeenCalledTimes(5);
  }, 10000);

  it('also guards update_status which depends on a managed state', async () => {
    invoke.mockReset().mockRejectedValueOnce(new Error('You must call `.manage()` before using this command'))
      .mockResolvedValueOnce({ phase: 'idle' });
    const view = await updateCall('update_status');
    expect(view.phase).toBe('idle');
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
