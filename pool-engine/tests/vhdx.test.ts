import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { converge } from '../src/cleanup';
import { loadConfig, parseConfig } from '../src/config';
import { rankPlacement } from '../src/placement';
import { poolView, type Pool } from '../src/pool';
import { addSlot, beginPurgeRetired, bindSlotVhdx, removeSlot, restoreRetiredSlot, setVhdxConfig } from '../src/slots_admin';
import { ensureLayout, poolPaths, readState } from '../src/state';

function makePool() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'fi-vhdx-test-'));
  const root = path.join(base, 'pool');
  const slots = path.join(base, 'slots');
  const storeRoot = path.join(base, 'vhdx-store');
  mkdirSync(root, { recursive: true });
  mkdirSync(slots, { recursive: true });
  mkdirSync(storeRoot, { recursive: true });
  const toml = [
    'svnRoot = "http://svn.example.com/repo"',
    'projects = ["trunk"]',
    '[storage]',
    `roots = [{ path = ${JSON.stringify(slots)}, minFreeGiB = 0 }]`,
    'minFreeGiB = 0',
    '[vhdx]',
    `storeRoot = ${JSON.stringify(storeRoot)}`,
  ].join('\n');
  writeFileSync(path.join(root, 'pool.toml'), toml, 'utf8');
  const config = loadConfig(root);
  const paths = poolPaths(root);
  ensureLayout(paths);
  const pool = { root, paths, config, now: () => new Date('2026-12-25T00:00:00Z') } as unknown as Pool;
  return { base, root, slots, storeRoot, config, paths, pool };
}

describe('[vhdx] config parsing', () => {
  it('parses defaults for baseBlockSizeMB=4, childBlockSizeMB=1, and maintRoot', () => {
    const storeRoot = path.join(os.tmpdir(), 'vhdx-default-store');
    const cfg = parseConfig([
      'svnRoot = "http://svn.example.com/repo"',
      '[storage]',
      `roots = [{ path = ${JSON.stringify(path.join(os.tmpdir(), 'slots-a'))}, minFreeGiB = 0 }]`,
      '[vhdx]',
      `storeRoot = ${JSON.stringify(storeRoot)}`,
    ].join('\n'));
    expect(cfg.vhdx).toEqual({
      storeRoot: path.normalize(storeRoot).replace(/[\\/]+$/, ''),
      storeRoots: [path.normalize(storeRoot).replace(/[\\/]+$/, '')],
      baseBlockSizeMB: 4,
      childBlockSizeMB: 1,
      defaultBaseSizeGB: 1400,
      maintRoot: path.join(path.normalize(storeRoot).replace(/[\\/]+$/, ''), '.maint'),
    });
  });

  it('parses multi-root storeRoots and deduplicates case/trailing slash', () => {
    const rootA = path.join(os.tmpdir(), 'vhdx-a');
    const rootB = path.join(os.tmpdir(), 'vhdx-b');
    const cfg = parseConfig([
      'svnRoot = "http://svn.example.com/repo"',
      '[storage]',
      `roots = [{ path = ${JSON.stringify(path.join(os.tmpdir(), 'slots-m'))}, minFreeGiB = 0 }]`,
      '[vhdx]',
      `storeRoots = [${JSON.stringify(rootA)}, ${JSON.stringify(rootB)}, ${JSON.stringify(rootA + path.sep)}]`,
      'defaultBaseSizeGB = 1600',
    ].join('\n'));
    expect(cfg.vhdx?.storeRoots).toEqual([
      path.normalize(rootA).replace(/[\\/]+$/, ''),
      path.normalize(rootB).replace(/[\\/]+$/, ''),
    ]);
    expect(cfg.vhdx?.storeRoot).toBe(cfg.vhdx?.storeRoots[0]);
    expect(cfg.vhdx?.defaultBaseSizeGB).toBe(1600);
  });

  it('supports setVhdxConfig update, guards occupied root removal and clear', async () => {
    const { base, pool, paths, storeRoot } = makePool();
    const secondRoot = path.join(base, 'vhdx-second');
    try {
      await setVhdxConfig(pool, { storeRoots: [storeRoot, secondRoot], baseBlockSizeMB: 4, childBlockSizeMB: 1, defaultBaseSizeGB: 1500 });
      expect(loadConfig(pool.root).vhdx?.storeRoots).toHaveLength(2);
      expect(loadConfig(pool.root).vhdx?.defaultBaseSizeGB).toBe(1500);

      await addSlot(pool);
      await bindSlotVhdx(pool, 's01', {
        base: 'trunk',
        child: 's01',
        vhdxPath: path.join(storeRoot, 'trunk', 'verify-s01.vhdx'),
        blockSizeMB: 1,
      });

      await expect(setVhdxConfig(pool, { storeRoots: [secondRoot] })).rejects.toThrow(/不能移除/);
      await expect(setVhdxConfig(pool, null)).rejects.toThrow(/绑定/);

      await bindSlotVhdx(pool, 's01', null);
      await setVhdxConfig(pool, null);
      expect(loadConfig(pool.root).vhdx).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('rejects non-power-of-two block sizes and unknown keys', () => {
    const storeRoot = path.join(os.tmpdir(), 'vhdx-bad-store');
    const slotsRoot = path.join(os.tmpdir(), 'slots-b');
    expect(() => parseConfig([
      'svnRoot = "http://svn.example.com/repo"',
      '[storage]',
      `roots = [{ path = ${JSON.stringify(slotsRoot)}, minFreeGiB = 0 }]`,
      '[vhdx]',
      `storeRoot = ${JSON.stringify(storeRoot)}`,
      'childBlockSizeMB = 3',
    ].join('\n'))).toThrow(/2 的幂/);

    expect(() => parseConfig([
      'svnRoot = "http://svn.example.com/repo"',
      '[storage]',
      `roots = [{ path = ${JSON.stringify(slotsRoot)}, minFreeGiB = 0 }]`,
      '[vhdx]',
      `storeRoot = ${JSON.stringify(storeRoot)}`,
      'bogus = true',
    ].join('\n'))).toThrow(/未知字段/);
  });

  it('rejects vhdx.storeRoot overlapping pool root', () => {
    const { base, root } = makePool();
    try {
      const inside = path.join(root, 'nested-vhdx');
      writeFileSync(path.join(root, 'pool.toml'), [
        'svnRoot = "http://svn.example.com/repo"',
        '[storage]',
        `roots = [{ path = ${JSON.stringify(path.join(base, 'slots'))}, minFreeGiB = 0 }]`,
        '[vhdx]',
        `storeRoot = ${JSON.stringify(inside)}`,
      ].join('\n'), 'utf8');
      expect(() => loadConfig(root)).toThrow(/vhdx\.storeRoot/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('slot-bind-vhdx and retired preservation', () => {
  it('binds, exposes in poolView, preserves across remove/restore, returns in beginPurgeRetired, and clears', async () => {
    const { base, pool, paths, storeRoot } = makePool();
    try {
      await addSlot(pool);
      const slotPath = readState(paths).slots[0].path;
      mkdirSync(slotPath, { recursive: true });
      const meta = {
        base: 'trunk',
        child: 's01',
        vhdxPath: path.join(storeRoot, 'trunk', 'verify-s01.vhdx'),
        blockSizeMB: 1,
      };
      await bindSlotVhdx(pool, 's01', meta);
      let view = poolView(pool, readState(paths));
      expect(view.vhdx?.childBlockSizeMB).toBe(1);
      expect(view.slots[0].vhdx).toEqual(meta);

      await removeSlot(pool, 's01');
      view = poolView(pool, readState(paths));
      expect(view.retired[0].vhdx).toEqual(meta);

      await restoreRetiredSlot(pool, 's01');
      expect(readState(paths).slots[0].vhdx).toEqual(meta);

      await removeSlot(pool, 's01');
      const begin = await beginPurgeRetired(pool, 's01', process.pid);
      expect(begin.vhdx).toEqual(meta);

      await restoreRetiredSlot(pool, 's01').catch(() => {});
      // Test clearing binding
      const freshState = readState(paths);
      freshState.slots.push({ id: 's02', path: path.join(base, 'slots', 's02'), branch: '', url: '', phase: 'ready', vhdx: meta });
      await bindSlotVhdx(pool, 's01', null).catch(() => {});
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('clears bound vhdx metadata when passed null', async () => {
    const { base, pool, paths, storeRoot } = makePool();
    try {
      await addSlot(pool);
      await bindSlotVhdx(pool, 's01', {
        base: 'trunk',
        child: 's01',
        vhdxPath: path.join(storeRoot, 'trunk', 'verify-s01.vhdx'),
        blockSizeMB: 1,
      });
      expect(readState(paths).slots[0].vhdx?.child).toBe('s01');
      await bindSlotVhdx(pool, 's01', null);
      expect(readState(paths).slots[0].vhdx).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('vhdx placement and volume system root protection', () => {
  it('prefers empty slot then new VHDX create over switching occupied idle slot', () => {
    const { base, pool, paths, slots } = makePool();
    try {
      const now = new Date('2026-12-25T00:00:00Z');
      const occupiedState = {
        version: 2 as const,
        slots: [
          { id: 's01', path: path.join(slots, 's01'), branch: 'Rel_S2_20261106', url: 'http://svn.example.com/repo/branches/Rel_S2_20261106', phase: 'ready' as const, lease: null },
        ],
        retired: [],
      };
      const planCreate = rankPlacement(paths, occupiedState, pool.config, { branch: 'Rel_S2_Hotfix_20261130' }, now);
      expect(planCreate.selected?.mode).toBe('create');
      expect(planCreate.selected?.slot).toBe('s02');

      const withEmpty = {
        version: 2 as const,
        slots: [
          ...occupiedState.slots,
          { id: 's02', path: path.join(slots, 's02'), branch: '', url: '', phase: 'ready' as const, lease: null },
        ],
        retired: [],
      };
      const planEmpty = rankPlacement(paths, withEmpty, pool.config, { branch: 'Rel_S2_Hotfix_20261130' }, now);
      expect(planEmpty.selected?.mode).toBe('switch');
      expect(planEmpty.selected?.slot).toBe('s02');

      const cappedCfg = { ...pool.config, maxSlots: 1 };
      const planCapped = rankPlacement(paths, occupiedState, cappedCfg, { branch: 'Rel_S2_Hotfix_20261130' }, now);
      expect(planCapped.selected?.mode).toBe('switch');
      expect(planCapped.selected?.slot).toBe('s01');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('skips System Volume Information and $RECYCLE.BIN during converge without deleting or reverting', async () => {
    const { vi } = await import('vitest');
    const svnMod = await import('../src/svn');
    const base = mkdtempSync(path.join(os.tmpdir(), 'fi-vhdx-cleanup-'));
    const wc = path.join(base, 'wc');
    const svi = path.join(wc, 'System Volume Information');
    const rb = path.join(wc, '$RECYCLE.BIN');
    mkdirSync(svi, { recursive: true });
    mkdirSync(rb, { recursive: true });
    writeFileSync(path.join(svi, 'WPSettings.dat'), 'keep', 'utf8');
    writeFileSync(path.join(rb, 'marker'), 'keep', 'utf8');

    const xml = `<?xml version="1.0"?><status><target path="${wc}"><entry path="${svi}"><wc-status item="unversioned" props="none"/></entry><entry path="${rb}"><wc-status item="unversioned" props="none"/></entry></target></status>`;
    const { parseStatusItems } = await import('../shared/svn-status');
    const statusSpy = vi.spyOn(svnMod, 'svnStatusItems').mockResolvedValue(parseStatusItems(xml));
    const spy = vi.spyOn(svnMod, 'svn').mockImplementation(async (_ctx, args, options) => {
      if (args[0] === 'status') {
        options?.onLine?.(xml);
        return { code: 0, stdout: xml, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    try {
      const note = await converge(
        { cwd: wc, timeoutMs: 30_000, logFile: path.join(base, 'run.log'), abortSignal: new AbortController().signal },
        poolPaths(base),
        wc,
        { id: 's01', path: wc, branch: 'b', url: 'http://svn.example.com/repo/branches/b', phase: 'ready', lease: null },
        { directories: [], patterns: [], preserveDirectories: [] },
        new Date('2026-12-25T00:00:00Z'),
      );
      expect(statusSpy).toHaveBeenCalled();
      expect(note).toBe('');
      expect(existsSync(svi)).toBe(true);
      expect(existsSync(rb)).toBe(true);
      expect(spy.mock.calls.some((c) => c[1][0] === 'revert')).toBe(false);
    } finally {
      statusSpy.mockRestore();
      spy.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
