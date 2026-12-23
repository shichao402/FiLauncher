/** SVN 传输断流自动 cleanup + skelta 分片续传回归测试。 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const runCommandMock = vi.fn();

vi.mock('../shared/exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/exec')>();
  return { ...actual, runCommand: (...args: unknown[]) => runCommandMock(...args) };
});

import { isTransientSvnError, svn, withSkeltaFallback } from '../src/svn';

const dirs: string[] = [];
afterEach(() => {
  runCommandMock.mockReset();
  dirs.splice(0).forEach((d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } });
});

function makeWc(): { root: string; wc: string; logFile: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fi-svn-retry-'));
  dirs.push(root);
  const wc = path.join(root, 'wc');
  mkdirSync(path.join(wc, '.svn'), { recursive: true });
  return { root, wc, logFile: path.join(root, 'svn.log') };
}

function fakeDone(res: { code: number | null; stdout?: string; stderr?: string; cancelled?: boolean; timedOut?: boolean }) {
  return {
    done: Promise.resolve({
      code: res.code,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      cancelled: res.cancelled ?? false,
      timedOut: res.timedOut ?? false,
    }),
  };
}

describe('svn transient network error recovery', () => {
  it('recognizes ra_serf / socket transient errors and ignores normal errors', () => {
    expect(isTransientSvnError('svn: E120106: ra_serf: The server sent a truncated HTTP response body.')).toBe(true);
    expect(isTransientSvnError('svn: E120108: Error running context: The server unexpectedly closed the connection.')).toBe(true);
    expect(isTransientSvnError('svn: E175002: Unexpected HTTP status 502')).toBe(true);
    expect(isTransientSvnError('svn: E730054: Connection reset by peer')).toBe(true);
    expect(isTransientSvnError('svn: E155004: Working copy locked')).toBe(false);
    expect(isTransientSvnError('svn: E170001: Authorization failed')).toBe(false);
  });

  it('appends skelta bulk-updates=no and timeout options idempotently', () => {
    const once = withSkeltaFallback(['switch', 'http://svn/b', 'C:\\wc']);
    expect(once).toContain('--config-option=servers:global:http-bulk-updates=no');
    expect(once).toContain('--config-option=servers:global:http-timeout=300');
    expect(withSkeltaFallback(once)).toEqual(once);
  });

  it('runs svn cleanup and resumes with skelta fallback after E120106', async () => {
    const { root, wc, logFile } = makeWc();
    const calls: string[][] = [];
    runCommandMock
      .mockImplementationOnce((opts: { args: string[] }) => {
        calls.push(opts.args);
        return fakeDone({ code: 1, stderr: 'svn: E120106: ra_serf: The server sent a truncated HTTP response body.' });
      })
      .mockImplementationOnce((opts: { args: string[] }) => {
        calls.push(opts.args);
        return fakeDone({ code: 0 });
      })
      .mockImplementationOnce((opts: { args: string[] }) => {
        calls.push(opts.args);
        return fakeDone({ code: 0, stdout: 'Updated to revision 875679.\n' });
      });

    const progress: string[] = [];
    const ctx = {
      cwd: root,
      timeoutMs: 60_000,
      logFile,
      abortSignal: new AbortController().signal,
      onProgress: (m: string) => progress.push(m),
    };

    const res = await svn(ctx, ['switch', 'http://svn/branches/b1', wc], { wc, progress: '切换', retryBackoffMs: [0] });
    expect(res.code).toBe(0);
    expect(calls).toHaveLength(3);
    // 第 1 次：原参数
    expect(calls[0][0]).toBe('switch');
    expect(calls[0]).not.toContain('--config-option=servers:global:http-bulk-updates=no');
    // 第 2 次：自动 cleanup 解锁
    expect(calls[1][0]).toBe('cleanup');
    expect(calls[1][1]).toBe(wc);
    // 第 3 次：附加分片传输参数续传
    expect(calls[2][0]).toBe('switch');
    expect(calls[2]).toContain('--config-option=servers:global:http-bulk-updates=no');
    expect(calls[2]).toContain('--config-option=servers:global:http-timeout=300');
    expect(progress.some((m) => m.includes('E120106') && m.includes('cleanup'))).toBe(true);
    expect(progress.some((m) => m.includes('1/3'))).toBe(true);
  });

  it('cleans up wc lock before throwing when retries are exhausted', async () => {
    const { root, wc, logFile } = makeWc();
    const calls: string[][] = [];
    runCommandMock.mockImplementation((opts: { args: string[] }) => {
      calls.push(opts.args);
      if (opts.args[0] === 'cleanup') return fakeDone({ code: 0 });
      return fakeDone({ code: 1, stderr: 'svn: E120106: ra_serf: The server sent a truncated HTTP response body.' });
    });

    const ctx = {
      cwd: root,
      timeoutMs: 60_000,
      logFile,
      abortSignal: new AbortController().signal,
    };

    await expect(
      svn(ctx, ['update', wc], { wc, retryTransient: 1, retryBackoffMs: [0] }),
    ).rejects.toThrow(/E120106.*已 svn cleanup/);
    // update(1) -> cleanup -> update(2) -> 兜底 cleanup
    expect(calls.map((c) => c[0])).toEqual(['update', 'cleanup', 'update', 'cleanup']);
  });
});
