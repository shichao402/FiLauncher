/** 池槽同分支 revision 自动刷新回归测试（reconcile / unholdSlot）。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const runCommandMock = vi.fn();

vi.mock('../shared/exec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/exec')>();
  return { ...actual, runCommand: (...args: unknown[]) => runCommandMock(...args) };
});

import { run } from '../src/index';
import { poolPaths, readState } from '../src/state';

const dirs: string[] = [];
afterEach(() => {
  runCommandMock.mockReset();
  dirs.splice(0).forEach((d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } });
});

function makeInfoXml(url: string, revision: number): string {
  return `<?xml version="1.0" encoding="UTF-8"?><info><entry revision="${revision}"><url>${url}</url><repository><root>file:///tmp/fi-repo</root></repository></entry></info>`;
}

function fakeInfoDone(url: string, revision: number) {
  return {
    done: Promise.resolve({
      code: 0,
      stdout: makeInfoXml(url, revision),
      stderr: '',
      cancelled: false,
      timedOut: false,
    }),
  };
}

function setupPool() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fi-rev-refresh-'));
  dirs.push(root);
  const pool = path.join(root, 'pool');
  const slots = path.join(root, 'slots');
  mkdirSync(pool, { recursive: true });
  mkdirSync(slots, { recursive: true });
  writeFileSync(
    path.join(pool, 'pool.toml'),
    `maxSlots = 1\nsvnRoot = "file:///tmp/fi-repo"\nprojects = ["trunk"]\n\n[storage]\nroots = [${JSON.stringify(slots)}]\nminFreeGiB = 0\n`,
  );
  const call = (tool: string, params: Record<string, unknown> = {}) => run(tool, params, {
    cwd: pool,
    workspacePath: pool,
    abortSignal: new AbortController().signal,
    logFile: path.join(root, 'engine.log'),
    timeoutMs: 30_000,
  });
  return { pool, slots, call, state: () => readState(poolPaths(pool)) };
}

describe('slot revision auto-refresh on same-branch svn info', () => {
  it('updates cached revision during reconcile when url stays on same branch', async () => {
    const f = setupPool();
    await f.call('claim', { branch: 'trunk', ownerPid: process.pid, revision: 867933 });
    await f.call('complete', { slot: 's01', revision: 867933 });
    const wc = path.join(f.slots, 's01');
    mkdirSync(path.join(wc, '.svn'), { recursive: true });
    const slotUrl = f.state().slots[0].url;

    runCommandMock.mockImplementation(() => fakeInfoDone(slotUrl, 891311));
    await f.call('status', { brief: true, reconcile: true });

    expect(f.state().slots[0].revision).toBe(891311);
  });

  it('updates cached revision during unhold when disk revision advanced on same branch', async () => {
    const f = setupPool();
    await f.call('claim', { branch: 'trunk', ownerPid: process.pid, revision: 867933 });
    await f.call('complete', { slot: 's01', revision: 867933 });
    const wc = path.join(f.slots, 's01');
    mkdirSync(path.join(wc, '.svn'), { recursive: true });
    const slotUrl = f.state().slots[0].url;

    runCommandMock.mockImplementation(() => fakeInfoDone(slotUrl, 891500));
    await f.call('hold', {
      branch: 'trunk',
      holdId: 'filauncher-agent:bundle-video:test',
      expectedPath: wc,
      ttl: '30m',
    });

    runCommandMock.mockImplementation(() => fakeInfoDone(slotUrl, 891999));
    await f.call('unhold', {
      branch: 'trunk',
      holdId: 'filauncher-agent:bundle-video:test',
      confirmClosed: true,
    });

    expect(f.state().slots[0].revision).toBe(891999);
  });
});
