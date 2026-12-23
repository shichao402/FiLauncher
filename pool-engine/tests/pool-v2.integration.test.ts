/** 端到端行为基线：池引擎只做槽位登记；svn 动作由独立工具承担。规格见 docs/pool-v2.md。 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/index';
import { poolPaths, readState } from '../src/state';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5 }); } catch { /* 临时目录稍后清理 */ } }));

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fi-pool-slot-'));
  dirs.push(root);
  const pool = path.join(root, 'pool'), slots = path.join(root, 'slots');
  for (const d of [pool, slots]) mkdirSync(d, { recursive: true });
  const setConfig = (extra = '', top = '') => writeFileSync(path.join(pool, 'pool.toml'),
    `maxSlots = 2\nsvnRoot = "file:///tmp/fi-repo"\nprojects = ["a", "b"]\n${top}\n[aliases]\n"a" = "branches/a"\n\n[storage]\nroots = [${JSON.stringify(slots)}]\nminFreeGiB = 0\n${extra}`);
  const call = (tool: string, params: Record<string, unknown> = {}) => run(tool, params, { cwd: pool, workspacePath: pool,
    abortSignal: new AbortController().signal, logFile: path.join(root, 'engine.log'), timeoutMs: 90_000 });
  setConfig();
  return { root, pool, slots, setConfig, call, state: () => readState(poolPaths(pool)) };
}

describe('pool engine slot registration', () => {
  it('claim registers an op without running svn, complete adopts it', async () => {
    const f = fixture();
    const result = await f.call('claim', { branch: 'a', ownerPid: process.pid });
    expect(result.summary).toContain('登记');
    const slot = f.state().slots[0];
    expect(slot.branch).toBe('a');
    expect(slot.phase).toBe('switching');
    expect(slot.op?.prepared).toBe(true);
    expect(slot.op?.pid).toBe(process.pid);
    // 引擎不跑 svn：登记后目录尚未检出。
    expect(existsSync(path.join(f.slots, 's01', '.svn'))).toBe(false);
    const done = await f.call('complete', { slot: slot.id });
    expect(done.summary).toContain('就绪');
    const after = f.state().slots[0];
    expect(after.phase).toBe('ready');
    expect(after.op).toBeUndefined();
  });

  it('abandon rolls back a prepared registration and keeps the slot', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    const slot = f.state().slots[0].id;
    await f.call('abandon', { slot });
    expect(f.state().slots[0].op).toBeUndefined();
    expect(f.state().slots[0].phase).toBe('ready');
    expect(f.state().slots[0].branch).toBe('');
    expect(f.state().slots[0].lease).toBeNull();
  });

  it('claim hit returns an existing branch without a new op', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    const hit = await f.call('claim', { branch: 'a' });
    expect(hit.summary).toContain('已在池中');
    expect(f.state().slots).toHaveLength(1);
  });

  it('reports slot shortage explicitly and never displaces a resident', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ttl: 'forever', ownerPid: process.pid });
    await f.call('claim', { branch: 'b', ttl: 'forever', ownerPid: process.pid });
    await expect(f.call('claim', { branch: 'missing', ownerPid: process.pid })).rejects.toThrow(/槽位不够/);
    expect(f.state().slots.map((s) => s.branch).sort()).toEqual(['a', 'b']);
  });

  it('retries bind the approved slot and refuse a changed one', async () => {
    const f = fixture();
    const plan = await f.call('plan', { branch: 'a' });
    const selected = (plan.placement as { selected: { slot: string; path: string } }).selected;
    const result = await f.call('claim', { branch: 'a', approvedSlot: selected.slot, approvedPath: selected.path, ownerPid: process.pid });
    expect(result.summary).toContain('登记');
    await expect(f.call('claim', { branch: 'b', approvedSlot: selected.slot, approvedPath: selected.path, ownerPid: process.pid })).rejects.toThrow(/不再可用/);
  });

  it('refuses to overwrite an existing slot directory after state loss', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    writeFileSync(poolPaths(f.pool).state, JSON.stringify({ version: 2, slots: [] }));
    // 物理目录还在：纯登记引擎不认领已有目录，明确报错而不是覆盖工作副本。
    await expect(f.call('claim', { branch: 'a', ownerPid: process.pid })).rejects.toThrow(/已有 s01 目录|不覆盖/);
  });

  it('tags do not affect placement decisions', async () => {
    const f = fixture();
    f.setConfig('', 'tags = ["lite", "demo"]\n');
    const result = await f.call('claim', { branch: 'a', ownerPid: process.pid });
    expect(result.summary).toContain('登记');
    expect(readFileSync(path.join(f.pool, 'pool.toml'), 'utf8')).toContain('tags = ["lite", "demo"]');
  });

  it('complete pins task hold on a switched or created copy slot without creating a work link', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    expect(existsSync(path.join(f.pool, 'work', 'a'))).toBe(true);
    await f.call('release', { branch: 'a' });
    const claimed = await f.call('claim', { branch: 'hotfix', copy: 'copy0001', approvedSlot: 's01', ownerPid: process.pid });
    expect(claimed.detail).toContain('无独立入口');
    // 槽位切离原分支 a 后，原分支入口软链应被立即移除，不再错指正在跑任务副本的槽位
    expect(existsSync(path.join(f.pool, 'work', 'a'))).toBe(false);
    await f.call('complete', { slot: 's01', revision: 12345 });
    const slot = f.state().slots.find((s) => s.id === 's01')!;
    expect(slot.phase).toBe('ready');
    expect(slot.copy).toBe('copy0001');
    expect(slot.revision).toBe(12345);
    expect(slot.holds?.['filauncher-task:copy0001']).toBeDefined();
    expect(existsSync(path.join(f.pool, 'work', 'hotfix'))).toBe(false);
  });

  it('supports multiple slots on the same branch with independent linkName, set-link rename, inplace switch, and clearLink release', async () => {
    const f = fixture();
    // 主卡 trunk -> work/trunk
    await f.call('claim', { branch: 'trunk', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    expect(existsSync(path.join(f.pool, 'work', 'trunk'))).toBe(true);

    // 同分支多开副本 Feature2 -> work/DemoCoreOnly_Feature2 + filauncher-pin 持久锁
    await f.call('claim', {
      branch: 'trunk',
      copy: 'feat0002',
      linkName: 'DemoCoreOnly_Feature2',
      pin: true,
      pinHoldId: 'filauncher-pin:card-feat2',
      ownerPid: process.pid,
    });
    await f.call('complete', { slot: 's02' });
    expect(existsSync(path.join(f.pool, 'work', 'trunk'))).toBe(true);
    expect(existsSync(path.join(f.pool, 'work', 'DemoCoreOnly_Feature2'))).toBe(true);
    const s2 = f.state().slots.find((s) => s.id === 's02')!;
    expect(s2.linkName).toBe('DemoCoreOnly_Feature2');
    expect(s2.holds?.['filauncher-pin:card-feat2']).toBeDefined();

    // set-link 原子改名
    await f.call('set-link', { branch: 'trunk', copy: 'feat0002', linkName: 'DemoCoreOnly_Feature2_Renamed' });
    expect(existsSync(path.join(f.pool, 'work', 'DemoCoreOnly_Feature2'))).toBe(false);
    expect(existsSync(path.join(f.pool, 'work', 'DemoCoreOnly_Feature2_Renamed'))).toBe(true);

    // 固定独占槽原地切分支（不抢 s01，保留持久锁与独立入口名）
    await f.call('claim', {
      branch: 'release_s2',
      copy: 'feat0002',
      linkName: 'DemoCoreOnly_Feature2_Renamed',
      pin: true,
      pinHoldId: 'filauncher-pin:card-feat2',
      inplaceSlot: 's02',
      ownerPid: process.pid,
    });
    await f.call('complete', { slot: 's02' });
    const s2Switched = f.state().slots.find((s) => s.id === 's02')!;
    expect(s2Switched.branch).toBe('release_s2');
    expect(s2Switched.holds?.['filauncher-pin:card-feat2']).toBeDefined();
    expect(existsSync(path.join(f.pool, 'work', 'DemoCoreOnly_Feature2_Renamed'))).toBe(true);

    // 归还并清理专属入口软链
    await f.call('unhold', {
      branch: 'release_s2',
      copy: 'feat0002',
      holdId: 'filauncher-pin:card-feat2',
      confirmClosed: true,
      releaseLease: true,
      clearLink: true,
    });
    expect(existsSync(path.join(f.pool, 'work', 'DemoCoreOnly_Feature2_Renamed'))).toBe(false);
    expect(f.state().slots.find((s) => s.id === 's02')?.holds).toBeUndefined();
  });

  it('rejects non-ASCII and invalid linkName on claim and set-link', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'trunk', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    for (const bad of ['Trunk验收', 'a b', 'a/b', 'abc.', '-abc']) {
      await expect(f.call('claim', { branch: 'a', linkName: bad, ownerPid: process.pid })).rejects.toThrow(/ASCII/);
      await expect(f.call('set-link', { branch: 'trunk', linkName: bad })).rejects.toThrow(/ASCII/);
    }
    await f.call('set-link', { branch: 'trunk', linkName: 'trunk-verify.1' });
    expect(existsSync(path.join(f.pool, 'work', 'trunk-verify.1'))).toBe(true);
  });

  it('syncLinks creates work entries, removes legacy branch junctions, and keeps real directories inside branch/', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    const legacyBranch = path.join(f.pool, 'branch');
    const keepDir = path.join(legacyBranch, 'real_dir');
    mkdirSync(keepDir, { recursive: true });
    writeFileSync(path.join(keepDir, 'keep.txt'), 'ok');
    const legacyLink = path.join(legacyBranch, 'a');
    symlinkSync(path.join(f.slots, 's01'), legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
    rmSync(path.join(f.pool, 'work', 'a'), { recursive: true, force: true });

    const res = await f.call('gc');
    expect(existsSync(path.join(f.pool, 'work', 'a'))).toBe(true);
    expect(existsSync(legacyLink)).toBe(false);
    expect(existsSync(path.join(keepDir, 'keep.txt'))).toBe(true);
    expect(res.detail).toContain('清理旧入口 branch/a');
  });

  it('abandon on a switched copy slot clears dirty copy id and restores previous branch', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    await f.call('release', { branch: 'a' });
    await f.call('claim', { branch: 'hotfix', copy: 'copy0002', approvedSlot: 's01', ownerPid: process.pid });
    expect(existsSync(path.join(f.pool, 'work', 'a'))).toBe(false);
    await f.call('abandon', { slot: 's01' });
    const slot = f.state().slots.find((s) => s.id === 's01')!;
    expect(slot.op).toBeUndefined();
    expect(slot.phase).toBe('ready');
    expect(slot.copy).toBeUndefined();
    expect(slot.branch).toBe('a');
    expect(existsSync(path.join(f.pool, 'work', 'a'))).toBe(true);
  });

  it('status --reconcile corrects missing slot directory in state.json and returns fresh view', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    // 模拟池外直接删除槽位物理目录
    rmSync(path.join(f.slots, 's01'), { recursive: true, force: true });
    // 纯只读 brief 仍返回旧账本
    const brief = await f.call('status', { brief: true });
    expect(((brief.pool as { slots: unknown[] }).slots)).toHaveLength(1);
    // 带 reconcile 时按磁盘事实清理缺失槽位并更新 state.json
    const reconciled = await f.call('status', { brief: true, reconcile: true });
    expect(((reconciled.pool as { slots: unknown[] }).slots)).toHaveLength(0);
    expect(f.state().slots).toHaveLength(0);
    expect(reconciled.detail).toContain('目录已不存在');
  });

  it('supports TTL-only and mode holds without ownerPid and reaps expired holds on reconcile', async () => {
    const f = fixture();
    await f.call('claim', { branch: 'a', ownerPid: process.pid });
    await f.call('complete', { slot: 's01' });
    const slotPath = path.join(f.slots, 's01');

    // Invalid mode or forever ttl rejected
    await expect(f.call('hold', { branch: 'a', holdId: 'filauncher-agent:bad1', expectedPath: slotPath, ttl: 'forever' })).rejects.toThrow(/ttl/);
    await expect(f.call('hold', { branch: 'a', holdId: 'filauncher-agent:bad2', expectedPath: slotPath, mode: 'shared' })).rejects.toThrow(/mode/);

    // TTL-only hold (no ownerPid) survives gc and exposes expiresAt/mode
    await f.call('hold', { branch: 'a', holdId: 'filauncher-agent:ttl1', expectedPath: slotPath, ttl: '30m', mode: 'attach', label: 'AgentCI TTL' });
    await f.call('gc');
    const st1 = await f.call('status', { brief: true });
    const s1 = (st1.pool as { slots: Array<{ holds: Array<{ id: string; expiresAt?: string; mode?: string; pid?: number }> }> }).slots[0];
    const h = s1.holds.find((x) => x.id === 'filauncher-agent:ttl1');
    expect(h).toBeDefined();
    expect(h!.mode).toBe('attach');
    expect(h!.pid).toBeUndefined();
    expect(typeof h!.expiresAt).toBe('string');

    // Expired TTL hold is filtered in status and reaped in state.json by reconcile/gc
    const paths = poolPaths(f.pool);
    const expiredState = readState(paths);
    expiredState.slots[0].holds!['filauncher-agent:ttl1'].expiresAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(paths.state, `${JSON.stringify(expiredState, null, 2)}\n`, 'utf8');
    const st2 = await f.call('status', { brief: true });
    const s2 = (st2.pool as { slots: Array<{ holds: Array<{ id: string }> }> }).slots[0];
    expect(s2.holds).toHaveLength(0);
    await f.call('status', { brief: true, reconcile: true });
    expect(f.state().slots[0].holds).toBeUndefined();
  });
});

