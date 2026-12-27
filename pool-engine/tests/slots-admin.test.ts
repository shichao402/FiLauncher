/** 槽位管理：磁盘完整容量统计、两段式剔除/恢复/移出清单/彻底删除状态流转与变量编辑；规格见 docs/pool-v2.md。 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addSlot,
  addStorageRoot,
  assertSlotId,
  beginPurgeRetired,
  disksFree,
  editSlotVariables,
  finishPurgeRetired,
  forgetRetiredSlot,
  parseVars,
  removeSlot,
  removeStorageRoot,
  restoreRetiredSlot,
  updateStorageRoot,
} from '../src/slots_admin';
import { loadConfig } from '../src/config';
import { selectSlotPath } from '../src/storage';
import { ensureLayout, mutate, poolPaths, readState, type Slot } from '../src/state';
import { unholdSlot, type Pool } from '../src/pool';

function poolFixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'fi-slots-admin-'));
  const root = path.join(base, 'pool');
  const storage = path.join(base, 'slots');
  mkdirSync(root, { recursive: true });
  mkdirSync(storage, { recursive: true });
  const paths = poolPaths(root);
  ensureLayout(paths);
  const pool = {
    root, paths, now: () => new Date('2026-12-09T00:00:00Z'),
    config: { maxSlots: 3, storage: { roots: [{ path: storage, minFreeGiB: 0 }], minFreeGiB: 0 } },
  } as unknown as Pool;
  return { base, pool, paths, storage };
}

describe('parseVars / assertSlotId', () => {
  it('parses JSON object of strings', () => {
    expect(parseVars('{"bind_svn_branch":"branches/xxx","abc":"2"}')).toEqual({ bind_svn_branch: 'branches/xxx', abc: '2' });
    expect(parseVars('')).toEqual({});
    expect(() => parseVars('not json')).toThrow();
    expect(() => parseVars('{"a":1}')).toThrow();
  });
  it('only accepts sNN / sNNN', () => {
    expect(() => assertSlotId('s01')).not.toThrow();
    expect(() => assertSlotId('bad')).toThrow();
  });
});

describe('addSlot / removeSlot / retired lifecycle / editSlotVariables', () => {
  it('adds an empty slot and reports full disk capacity and slot counts', async () => {
    const { base, pool, paths, storage } = poolFixture();
    try {
      const summary = await addSlot(pool);
      expect(summary).toContain('s01');
      const state = readState(paths);
      expect(state.slots).toHaveLength(1);
      expect(state.slots[0].branch).toBe('');
      expect(state.slots[0].path).toBe(path.join(storage, 's01'));
      const disks = disksFree(pool);
      expect(disks).toHaveLength(1);
      expect(disks[0].totalGiB).not.toBeNull();
      expect(disks[0].usedGiB).not.toBeNull();
      expect(disks[0].freeGiB).not.toBeNull();
      expect(disks[0].availableGiB).not.toBeNull();
      expect(disks[0].usedPercent).not.toBeNull();
      expect(disks[0].activeSlots).toBe(1);
      expect(disks[0].retiredSlots).toBe(0);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('refuses to evict a slot that is protected, leased, a copy, or busy', async () => {
    const { base, pool, paths } = poolFixture();
    try {
      await addSlot(pool);
      const cases: Array<Partial<Slot>> = [
        { holds: { x: { at: 'now', path: 'p' } } },
        { lease: { until: 'forever' } },
        { copy: 'abcdef12' },
        { op: { kind: 'update', target: 'trunk', pid: 1, at: 'now' } },
      ];
      for (const patch of cases) {
        await editSlotVariables(pool, 's01', {});
        await mutate(paths, (state) => { Object.assign(state.slots[0], patch); });
        await expect(removeSlot(pool, 's01')).rejects.toThrow();
        await mutate(paths, (state) => {
          delete state.slots[0].holds;
          delete state.slots[0].lease;
          delete state.slots[0].copy;
          delete state.slots[0].op;
        });
      }
      // 物理目录尚未创建时直接移除空槽
      await expect(removeSlot(pool, 's01')).resolves.toContain('已移除空槽');
      expect(readState(paths).slots).toHaveLength(0);
      expect(readState(paths).retired ?? []).toHaveLength(0);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('marks an idle branched slot as retired in state.json without moving files, prevents ID collision, and supports restore/forget/purge', async () => {
    const { base, pool, paths, storage } = poolFixture();
    try {
      await addSlot(pool);
      const slotPath = path.join(storage, 's01');
      mkdirSync(slotPath, { recursive: true });
      writeFileSync(path.join(slotPath, 'keep.txt'), 'data');
      await mutate(paths, (state) => { state.slots[0].branch = 'trunk'; });

      // 阶段 1：剔除出池（原目录不动，仅改 state）
      const evicted = await removeSlot(pool, 's01');
      expect(evicted).toContain('保留不动');
      expect(existsSync(path.join(slotPath, 'keep.txt'))).toBe(true);
      const afterEvict = readState(paths);
      expect(afterEvict.slots).toHaveLength(0);
      expect(afterEvict.retired).toHaveLength(1);
      expect(afterEvict.retired![0]).toMatchObject({ id: 's01', path: slotPath, branch: 'trunk', status: 'kept' });

      // 磁盘统计能反映 retiredSlots=1
      expect(disksFree(pool)[0].activeSlots).toBe(0);
      expect(disksFree(pool)[0].retiredSlots).toBe(1);

      // 新增槽位自动避开 retired 的 s01，落到 s02
      await addSlot(pool);
      expect(readState(paths).slots.map((s) => s.id)).toEqual(['s02']);

      // 可原样恢复回池
      await expect(restoreRetiredSlot(pool, 's01')).resolves.toContain('恢复回池');
      expect(readState(paths).slots.map((s) => s.id).sort()).toEqual(['s01', 's02']);
      expect(readState(paths).retired ?? []).toHaveLength(0);

      // 再次剔除并测试阶段 2 状态流转（begin -> fail -> begin -> ok）
      await removeSlot(pool, 's01');
      const target = await beginPurgeRetired(pool, 's01', process.pid);
      expect(target.path).toBe(slotPath);
      expect(readState(paths).retired![0].status).toBe('purging');

      // purging 中（存活 PID）拒绝重复启动、恢复或移出清单
      await expect(beginPurgeRetired(pool, 's01', process.pid)).rejects.toThrow('正在后台清理');
      await expect(restoreRetiredSlot(pool, 's01')).rejects.toThrow('正在后台彻底删除');
      await expect(forgetRetiredSlot(pool, 's01')).rejects.toThrow('正在后台彻底删除');

      // 清理未完标 failed，禁止直接恢复回池
      await finishPurgeRetired(pool, 's01', false, '1 个文件被占用');
      expect(readState(paths).retired![0].status).toBe('failed');
      await expect(restoreRetiredSlot(pool, 's01')).rejects.toThrow('不完整');

      // 断点续删完成后移除记录
      await beginPurgeRetired(pool, 's01', process.pid);
      await finishPurgeRetired(pool, 's01', true);
      expect(readState(paths).retired ?? []).toHaveLength(0);

      // 移出清单保留物理目录
      await mutate(paths, (state) => { state.slots[0].branch = 'dev'; });
      const s02Path = path.join(storage, 's02');
      mkdirSync(s02Path, { recursive: true });
      await removeSlot(pool, 's02');
      await expect(forgetRetiredSlot(pool, 's02')).resolves.toContain('移出待删清单');
      expect(readState(paths).retired ?? []).toHaveLength(0);
      expect(existsSync(s02Path)).toBe(true);
      // 遗忘后原目录仍在盘上，新增槽位自动跳过 s02 落到 s03，不覆盖遗留目录
      await addSlot(pool);
      expect(readState(paths).slots.map((s) => s.id)).toEqual(['s03']);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('edits variables with validation', async () => {
    const { base, pool, paths } = poolFixture();
    try {
      await addSlot(pool);
      await expect(editSlotVariables(pool, 's01', { bind_svn_branch: 'branches/xxx' })).resolves.toContain('s01');
      expect(readState(paths).slots[0].variables).toEqual({ bind_svn_branch: 'branches/xxx' });
      await expect(editSlotVariables(pool, 's01', { 'Bad-Key': 'x' })).rejects.toThrow('变量名不合法');
      await expect(editSlotVariables(pool, 'nope', {})).rejects.toThrow('不存在');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('respects maxSlots', async () => {
    const { base, pool } = poolFixture();
    try {
      await addSlot(pool); await addSlot(pool); await addSlot(pool);
      await expect(addSlot(pool)).rejects.toThrow('maxSlots');
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('allows unlimited slots when maxSlots is null and restores retired slots without cap', async () => {
    const { base, pool, paths, storage } = poolFixture();
    try {
      pool.config.maxSlots = null;
      pool.config.storage = { roots: [{ path: storage, minFreeGiB: 0 }], minFreeGiB: 0 };
      for (let i = 0; i < 8; i++) await addSlot(pool);
      expect(readState(paths).slots).toHaveLength(8);

      const s01Path = path.join(storage, 's01');
      mkdirSync(s01Path, { recursive: true });
      await removeSlot(pool, 's01');
      expect(readState(paths).slots).toHaveLength(7);
      await expect(restoreRetiredSlot(pool, 's01')).resolves.toContain('恢复回池');
      expect(readState(paths).slots).toHaveLength(8);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('reserves minFreeGiB for pending empty slots until their directory exists on disk', () => {
    const { base, paths, storage } = poolFixture();
    try {
      const storageCfg = { roots: [{ path: storage, minFreeGiB: 150 }], minFreeGiB: 150 };
      const inspect = () => ({ root: storage, volume: 'vol-1', totalGiB: 1000, usedGiB: 650, freeGiB: 350 });

      const p1 = selectSlotPath(paths, { version: 2, slots: [] }, 's01', storageCfg, inspect);
      expect(p1).toBe(path.join(storage, 's01'));

      const state1 = { version: 2 as const, slots: [{ id: 's01', path: p1, branch: '', url: '', phase: 'ready' as const }] };
      const p2 = selectSlotPath(paths, state1, 's02', storageCfg, inspect);
      expect(p2).toBe(path.join(storage, 's02'));

      const state2 = {
        version: 2 as const,
        slots: [...state1.slots, { id: 's02', path: p2, branch: '', url: '', phase: 'ready' as const }],
      };
      expect(() => selectSlotPath(paths, state2, 's03', storageCfg, inspect)).toThrow(/预留/);

      // 一旦 s01 目录已落盘，磁盘剩余空间已反映其占用，不再重复计入空槽预留
      mkdirSync(p1, { recursive: true });
      expect(selectSlotPath(paths, state2, 's03', storageCfg, inspect)).toBe(path.join(storage, 's03'));
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('clears slot.copy and linkName on unhold with clearLink when unheld and unleased, allowing removeSlot', async () => {
    const { base, pool, paths } = poolFixture();
    try {
      await addSlot(pool);
      await mutate(paths, (state) => {
        state.slots[0].branch = 'trunk';
        state.slots[0].copy = 'abc12345';
        state.slots[0].linkName = 'trunk-auto-1';
        state.slots[0].holds = {
          'filauncher-task:abc12345': { at: pool.now().toISOString(), path: state.slots[0].path, label: 'task' },
        };
      });

      const res = await unholdSlot(pool, 'trunk', 'filauncher-task:abc12345', true, true, 'abc12345', true);
      expect(res.removed).toBe(true);
      expect(res.holders).toBe(0);

      const after = readState(paths).slots[0];
      expect(after.copy).toBeUndefined();
      expect(after.linkName).toBeUndefined();

      await expect(removeSlot(pool, 's01')).resolves.toContain('已移除空槽');
      expect(readState(paths).slots).toHaveLength(0);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});

describe('storage roots add / update / remove', () => {
  function poolWithToml() {
    const { base, pool, paths, storage } = poolFixture();
    const toml = [
      '# header comment should stay',
      'maxSlots = 3',
      'svnRoot = "http://example.invalid/repo"',
      'defaultTtl = "1d"',
      'projects = []',
      'tags = ["lite"]',
      '',
      '[aliases]',
      '"trunk" = "trunk"',
      '',
      '[storage]',
      'roots = [',
      `  { path = ${JSON.stringify(storage)}, minFreeGiB = 0 },`,
      ']',
      'minFreeGiB = 0',
      '',
    ].join('\n');
    writeFileSync(path.join(pool.root, 'pool.toml'), toml, 'utf8');
    pool.config = loadConfig(pool.root);
    return { base, pool, paths, storage };
  }

  it('adds, updates, removes storage roots while preserving comments and enforcing slot guards', async () => {
    const { base, pool, storage } = poolWithToml();
    try {
      const second = path.join(base, 'slots-disk2');
      const third = path.join(base, 'slots-disk3');

      // 唯一目录不允许移除
      await expect(removeStorageRoot(pool, storage)).rejects.toThrow('至少需要保留一个');

      // 新增目录并自动创建
      await expect(addStorageRoot(pool, second, 25, true)).resolves.toContain('已添加');
      expect(existsSync(second)).toBe(true);
      expect(pool.config.storage.roots.map((r) => ({ path: r.path, min: r.minFreeGiB }))).toEqual([
        { path: path.normalize(storage), min: 0 },
        { path: path.normalize(second), min: 25 },
      ]);
      // pool.toml 头部注释与其他段保持完整
      const textAfterAdd = readFileSync(path.join(pool.root, 'pool.toml'), 'utf8');
      expect(textAfterAdd).toContain('# header comment should stay');
      expect(textAfterAdd).toContain('"trunk" = "trunk"');

      // 拒绝与池目录或已有目录重叠
      await expect(addStorageRoot(pool, path.join(pool.root, 'inside'), 10, false)).rejects.toThrow('池定义目录');
      await expect(addStorageRoot(pool, path.join(second, 'nested'), 10, false)).rejects.toThrow('父子嵌套');

      // 修改空闲目录的路径与下限
      await expect(updateStorageRoot(pool, second, third, 40, true)).resolves.toContain('已更新存储目录');
      expect(existsSync(third)).toBe(true);
      expect(pool.config.storage.roots[1]).toEqual({ path: path.normalize(third), minFreeGiB: 40 });

      // 往第一个目录放一个槽位后：允许改下限，但禁止改路径或删除
      await addSlot(pool);
      const occupiedRoot = path.dirname(readState(pool.paths).slots[0].path);
      const otherRoot = path.normalize(occupiedRoot) === path.normalize(storage) ? third : storage;
      await expect(updateStorageRoot(pool, occupiedRoot, occupiedRoot, 88, false)).resolves.toContain('安全下限为 88 GiB');
      await expect(updateStorageRoot(pool, occupiedRoot, path.join(base, 'moved'), 88, false)).rejects.toThrow('活跃槽位');
      await expect(removeStorageRoot(pool, occupiedRoot)).rejects.toThrow('活跃槽位');

      // 空闲的另一目录可以安全移除且不删物理文件
      writeFileSync(path.join(otherRoot, 'keep.txt'), 'safe');
      await expect(removeStorageRoot(pool, otherRoot)).resolves.toContain('已从配置移除');
      expect(existsSync(path.join(otherRoot, 'keep.txt'))).toBe(true);
      expect(pool.config.storage.roots).toHaveLength(1);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});
