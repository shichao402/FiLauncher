/** 状态只记录当前事实：规格见 docs/pool-v2.md 的「状态」。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireLock, ensureLayout, isIdle, isInterrupted, isProject, mutate, poolPaths, readState, slotDir } from '../src/state';
import { dropDeadHolds } from '../src/pool';
import type { PoolConfig } from '../src/config';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const paths = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fi-v2-'));
  dirs.push(root);
  return poolPaths(root);
};

const config = { projects: ['trunk', 'A'] } as PoolConfig;

describe('state v2', () => {
  it('starts empty and rejects old state files', () => {
    const p = paths();
    ensureLayout(p);
    expect(readState(p)).toEqual({ version: 2, slots: [] });
    writeFileSync(p.state, JSON.stringify({ version: 1, slots: [] }));
    expect(() => readState(p)).toThrow(/v2/);
  });

  it('records only current facts and in-flight ops', async () => {
    const p = paths();
    ensureLayout(p);
    await mutate(p, (state) => {
      state.slots.push({ id: 's01', path: path.join(p.root, 's01'), branch: 'trunk', url: 'u', revision: 42, phase: 'ready', lease: null, op: undefined });
    });
    const slot = readState(p).slots[0];
    expect(Object.keys(slot).sort()).toEqual(['branch', 'id', 'lease', 'path', 'phase', 'revision', 'url']);
    expect(slotDir(p, slot)).toBe(path.join(p.root, 's01'));
  });

  it('derives idle, project and interrupted status', () => {
    const now = new Date('2026-12-07T00:00:00Z');
    const slot = (patch: Record<string, unknown>) => ({ id: 's01', path: 'E:/s/s01', branch: 'trunk', url: 'u', phase: 'ready', lease: null, ...patch }) as never;
    expect(isIdle(slot({}), now)).toBe(true);
    expect(isIdle(slot({ lease: { until: 'forever' } }), now)).toBe(false);
    expect(isIdle(slot({ holds: { h: { at: '', path: '' } } }), now)).toBe(false);
    expect(isProject(slot({}), config)).toBe(true);
    expect(isProject(slot({ branch: 'Old' }), config)).toBe(false);
    expect(isInterrupted(slot({ op: { kind: 'switch', pid: 2147483000, at: '' } }))).toBe(true);
  });

  it('takes over a stale lock', async () => {
    const p = paths();
    ensureLayout(p);
    writeFileSync(p.lock, JSON.stringify({ pid: 2147483000, at: new Date().toISOString() }));
    const release = await acquireLock(p.lock);
    release();
  });

  it('drops dead-owner holds and unknown legacy holds while keeping live, session, and copy holds', () => {
    const state: import('../src/state').PoolState = { version: 2, slots: [{ id: 's01', path: 'E:/s/s01', branch: 'trunk', url: 'u', phase: 'ready',
      holds: {
        'filauncher:run:dead': { at: '', path: 'E:/s/s01', pid: 2147483000 },
        'filauncher:run:live': { at: '', path: 'E:/s/s01', pid: process.pid },
        'filauncher:session1': { at: '', path: 'E:/s/s01', label: 'FiLauncher 开工' },
        'legacy:no-pid': { at: '', path: 'E:/s/s01' },
        'filauncher-task:copy1': { at: '', path: 'E:/s/s01', label: 'FiLauncher 任务副本' },
      } }] };
    const removed = dropDeadHolds(state);
    expect(removed.some((s) => s.includes('filauncher:run:dead'))).toBe(true);
    expect(removed.some((s) => s.includes('legacy:no-pid'))).toBe(true);
    expect(Object.keys(state.slots[0].holds!).sort()).toEqual(['filauncher-task:copy1', 'filauncher:run:live', 'filauncher:session1']);
  });
});
