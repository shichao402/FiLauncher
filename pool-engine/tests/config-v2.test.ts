/** 配置即事实：规格见 docs/pool-v2.md 的「配置格式」与「断代边界」。 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { branchUrl, parseConfig, type PoolConfig } from '../src/config';
import { extractBranchDateDay, pegUrl, rankPlacement } from '../src/placement';
import { mergeCandidates, missHint } from '../src/queries';
import { poolPaths, type PoolState } from '../src/state';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const SLOTS_ROOT = process.platform === 'win32' ? 'E:/pool-slots' : '/pool-slots';
const ALT_SLOTS = process.platform === 'win32' ? 'E:/slots' : '/slots';
const POOL_ROOT = process.platform === 'win32' ? 'D:/pool' : '/pool';

const base = `maxSlots = 6
svnRoot = "http://svn.example.com/DemoApp/Client"
defaultTtl = "1d"
projects = ["trunk", "RelPub_S2_20261106"]
patchRetentionDays = 30
tags = ["lite", "demo"]

[branches]
pattern = "branches/{name}"
listFrom = ["branches"]
recentDays = 30

[aliases]
"trunk" = "trunk"

[storage]
roots = [{ path = "${SLOTS_ROOT}", minFreeGiB = 150 }]
minFreeGiB = 150
`;

describe('pool.toml v2', () => {
  it('is the only fact source', () => {
    const c = parseConfig(base);
    expect(c.projects).toEqual(['trunk', 'RelPub_S2_20261106']);
    expect(c.tags).toEqual(['lite', 'demo']);
    expect(c.storage.roots[0].minFreeGiB).toBe(150);
    expect(c.storage.minFreeGiB).toBe(150);
    expect(branchUrl(c, 'trunk')).toBe('http://svn.example.com/DemoApp/Client/trunk');
    expect(branchUrl(c, 'RelPub_S2_20261106')).toBe('http://svn.example.com/DemoApp/Client/branches/RelPub_S2_20261106');
  });

  it('rejects every old-format field instead of carrying compatibility', () => {
    for (const text of [
      'maxSlots = 6\n[svnRules]\nenable = ["art"]\n',
      'maxSlots = 6\n[placement]\nfarSpan = 30000\n',
      'maxSlots = 6\n[sparse]\nexclude = ["AppCore"]\n',
      'maxSlots = 6\n[backup]\nenabled = false\n',
      'maxSlots = 6\nresident = ["trunk"]\n',
      `maxSlots = 6\n[storage]\nfullCheckoutGiB = 800\nreserveGiB = 150\nroots = ["${ALT_SLOTS}"]\n`,
      'maxSlots = 6\nhooks = []\n',
      'maxSlots = 6\nunknown = 1\n',
    ]) expect(() => parseConfig(text)).toThrow();
  });

  it('defaults to full checkout with no backup', () => {
    const c = parseConfig(`maxSlots = 6\nsvnRoot = "http://x"\nprojects = []\n[storage]\nroots = ["${ALT_SLOTS}"]\n`);
    expect(c.tags).toEqual([]);
  });

  it('parses [autoExpand] with defaults and validates bounds', () => {
    const c = parseConfig(
      `maxSlots = 16\nsvnRoot = "http://x"\nprojects = []\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\nmaxPerBranch = 8\ndefaultKeep = 1\nkeepByBranch = { trunk = 4 }\nminBaseFreeGiB = 120\n`,
    );
    expect(c.autoExpand).toEqual({
      maxPerBranch: 8,
      defaultKeep: 1,
      keepByBranch: { trunk: 4 },
      minBaseFreeGiB: 120,
    });

    const d = parseConfig(
      `svnRoot = "http://x"\nprojects = []\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\n`,
    );
    expect(d.autoExpand).toEqual({
      maxPerBranch: null,
      defaultKeep: 1,
      keepByBranch: {},
      minBaseFreeGiB: 100,
    });

    for (const bad of [
      `svnRoot = "http://x"\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\nunknown = 1\n`,
      `svnRoot = "http://x"\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\nmaxPerBranch = 100\n`,
      `svnRoot = "http://x"\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\ndefaultKeep = -1\n`,
      `svnRoot = "http://x"\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\nkeepByBranch = { trunk = 100 }\n`,
      `svnRoot = "http://x"\n[storage]\nroots = ["${ALT_SLOTS}"]\n[autoExpand]\nminBaseFreeGiB = 10001\n`,
    ]) {
      expect(() => parseConfig(bad)).toThrow();
    }
  });

  it('pegs only when a revision is given', () => {
    const c = parseConfig(base);
    expect(pegUrl(c, 'trunk')).toBe('http://svn.example.com/DemoApp/Client/trunk');
    expect(pegUrl(c, 'RelPub_S2_20261106', 867082)).toBe('http://svn.example.com/DemoApp/Client/branches/RelPub_S2_20261106@867082');
  });

  it('ranks idle slots, then creation, with no span or confirmation', () => {
    const c: PoolConfig = parseConfig(base);
    const root = mkdtempSync(path.join(os.tmpdir(), 'fi-rank-'));
    dirs.push(root);
    c.storage.roots = [{ path: root, minFreeGiB: 0 }];
    const paths = poolPaths(POOL_ROOT);
    const state: PoolState = { version: 2, slots: [
      { id: 's01', path: path.join(root, 's01'), branch: 'trunk', url: 'u', phase: 'ready', lease: null },
      { id: 's02', path: path.join(root, 's02'), branch: 'Old', url: 'u', phase: 'ready', lease: { until: 'forever' } },
    ] };
    const plan = rankPlacement(paths, state, c, { branch: 'X' }, new Date());
    expect(plan.selected?.mode).toBe('switch');
    expect(plan.selected?.slot).toBe('s01');
    expect(plan.candidates.some((x) => x.mode === 'create')).toBe(true);
    expect(JSON.stringify(plan)).not.toMatch(/far|span|cost|fullCreate/);
  });

  it('prefers the closest branch by series/date, then revision and LRU, and honors alternate approvedSlot', () => {
    const c: PoolConfig = parseConfig(base);
    c.projects = ['trunk', 'RelPub_S1_20260727', 'RelPub_S2_20261106', 'RelPub_S2_20261130'];
    const root = mkdtempSync(path.join(os.tmpdir(), 'fi-prox-'));
    dirs.push(root);
    c.storage.roots = [{ path: root, minFreeGiB: 0 }];
    const paths = poolPaths(POOL_ROOT);
    const state: PoolState = { version: 2, slots: [
      { id: 's01', path: path.join(root, 's01'), branch: 'trunk', url: 'u', revision: 900000, phase: 'ready', lease: null, lastUsed: '2026-12-10T00:00:00Z' },
      { id: 's02', path: path.join(root, 's02'), branch: 'RelPub_S1_20260727', url: 'u', revision: 780000, phase: 'ready', lease: null, lastUsed: '2026-12-01T00:00:00Z' },
      { id: 's03', path: path.join(root, 's03'), branch: 'RelPub_S2_20261106', url: 'u', revision: 880000, phase: 'ready', lease: null, lastUsed: '2026-12-11T00:00:00Z' },
      { id: 's04', path: path.join(root, 's04'), branch: 'RelPub_S2_20261130', url: 'u', revision: 895000, phase: 'ready', lease: null, lastUsed: '2026-12-12T00:00:00Z' },
    ] };
    expect(extractBranchDateDay('RelPub_S1_20260815')).not.toBeNull();
    expect(extractBranchDateDay('trunk')).toBeNull();

    // 切冷门 S1 分支时应优先挑日期/系列最近的 s02，而不是永远挑 s01
    const s1Plan = rankPlacement(paths, state, c, { branch: 'RelPub_S1_20260815', copy: 'new-copy' }, new Date());
    expect(s1Plan.selected?.slot).toBe('s02');
    expect(s1Plan.selected?.reason).toContain('日期差');

    // 切 S2 11月中旬分支时应优先挑 s03（差 10 天 < s04 差 14 天）
    const s2Plan = rankPlacement(paths, state, c, { branch: 'RelPub_S2_20261116', copy: 'new-copy' }, new Date());
    expect(s2Plan.selected?.slot).toBe('s03');

    // 用户手工改选候选列表里的第 2 个槽位 s04 时，approvedSlot 应当放行并选定 s04
    const chosen = rankPlacement(paths, state, c, { branch: 'RelPub_S2_20261116', copy: 'new-copy', approvedSlot: 's04', approvedPath: path.join(root, 's04') }, new Date());
    expect(chosen.selected?.slot).toBe('s04');

    // 当两槽没有日期但都闲置时，优先选更久未用（LRU）的槽位
    const lruState: PoolState = { version: 2, slots: [
      { id: 's01', path: path.join(root, 's01'), branch: 'alpha', url: 'u', phase: 'ready', lease: null, lastUsed: '2026-12-15T00:00:00Z' },
      { id: 's02', path: path.join(root, 's02'), branch: 'beta', url: 'u', phase: 'ready', lease: null, lastUsed: '2026-12-01T00:00:00Z' },
    ] };
    const lruPlan = rankPlacement(paths, lruState, c, { branch: 'gamma' }, new Date());
    expect(lruPlan.selected?.slot).toBe('s02');
  });

  it('keeps older cold remote branches after recent branches in mergeCandidates for searchability', () => {
    const c = parseConfig(base);
    const now = new Date('2026-12-16T00:00:00Z');
    const choices = mergeCandidates({
      views: [],
      state: { version: 2, slots: [] },
      config: c,
      recent: [],
      remote: [
        { branch: 'RelPub_S2_20261210', date: '2026-12-10T00:00:00Z' },
        { branch: 'RelPub_S1_20260727', date: '2026-07-27T00:00:00Z' },
      ],
      now,
    });
    const values = choices.map((x) => x.value);
    expect(values.indexOf('RelPub_S2_20261210')).toBeGreaterThan(-1);
    expect(values.indexOf('RelPub_S1_20260727')).toBeGreaterThan(values.indexOf('RelPub_S2_20261210'));
    expect(choices.find((x) => x.value === 'RelPub_S1_20260727')?.hint).toContain('较早提交');
  });

  it('treats omitted or zero maxSlots as unlimited', () => {
    const omitted = parseConfig(base.replace(/^maxSlots = 6\r?\n/, ''));
    expect(omitted.maxSlots).toBeNull();
    const zero = parseConfig(base.replace(/^maxSlots = 6/, 'maxSlots = 0'));
    expect(zero.maxSlots).toBeNull();
    expect(() => parseConfig(base.replace(/^maxSlots = 6/, 'maxSlots = -1'))).toThrow();
    expect(() => parseConfig(base.replace(/^maxSlots = 6/, 'maxSlots = 100'))).toThrow();

    const root = mkdtempSync(path.join(os.tmpdir(), 'fi-unlimited-'));
    dirs.push(root);
    omitted.storage.roots = [{ path: root, minFreeGiB: 0 }];
    const state: PoolState = {
      version: 2,
      slots: [
        { id: 's01', path: path.join(root, 's01'), branch: 'trunk', url: 'u', phase: 'ready', lease: { until: 'forever' } },
      ],
    };
    const plan = rankPlacement(poolPaths(POOL_ROOT), state, omitted, { branch: 'X' }, new Date());
    expect(plan.selected?.mode).toBe('create');
    expect(missHint(state, omitted, new Date())).toBe('需新建槽位');
  });
});
