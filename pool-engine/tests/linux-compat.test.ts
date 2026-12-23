/**
 * Linux 兼容性测试：校验 POSIX 路径、大小写敏感语义、符号链接、statfs、pidAlive、
 * pool.toml LF 换行与 [storage] 约束，以及 cancel/lock 等跨平台不变量。
 * 在 Windows 上运行测试时，仅对纯路径/校验逻辑临时覆写 process.platform，并在 finally 中恢复。
 */
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isCancelLine } from '../shared/cli';
import { killTree, runCommand } from '../shared/exec';
import { isUnityLockHeld } from '../shared/occupants';
import { toRelativePatch } from '../shared/svn-archive';
import { pathsFromSvnError, relativeTo } from '../shared/svn-status';
import { createLink, isLink, linkExists, linkTarget, removeLink, samePath } from '../src/archive';
import { loadConfig, parseConfig, updateStorageConfigText } from '../src/config';
import { dropDeadHolds } from '../src/pool';
import {
  acquireLock,
  ensureLayout,
  isStaleLock,
  pidAlive,
  poolPaths,
  readState,
  slotDir,
  type PoolState,
} from '../src/state';
import { assertStorageParent, checkCreationSpace, inspectStorage, rootOf, selectSlotPath } from '../src/storage';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'fi-linux-compat-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

describe('Linux/POSIX config compatibility', () => {
  it('accepts POSIX absolute storage roots and preserves case distinction on linux', () => {
    withPlatform('linux', () => {
      const cfg = parseConfig(`maxSlots = 4
svnRoot = "https://svn.example.com/demoapp/client"
defaultTtl = "1d"
projects = ["trunk"]

[storage]
roots = [
  { path = "/data/PoolSlots", minFreeGiB = 50 },
  { path = "/data/poolslots", minFreeGiB = 80 },
]
minFreeGiB = 50
`);
      expect(cfg.storage.roots).toHaveLength(2);
      expect(cfg.storage.roots[0].minFreeGiB).toBe(50);
      expect(cfg.storage.roots[1].minFreeGiB).toBe(80);
    });
  });

  it('rejects filesystem root and control characters in storage roots on linux', () => {
    withPlatform('linux', () => {
      expect(() =>
        parseConfig(`maxSlots = 2\nsvnRoot = "https://svn.example.com/r"\n[storage]\nroots = ["/"]\n`),
      ).toThrow();
      expect(() =>
        parseConfig(`maxSlots = 2\nsvnRoot = "https://svn.example.com/r"\n[storage]\nroots = ["/data/bad\\npath"]\n`),
      ).toThrow();
    });
  });

  it('preserves LF line endings and comments when updating [storage]', () => {
    const input = `# Demo pool config (LF)\nmaxSlots = 4\nsvnRoot = "https://svn.example.com/r"\n\n[storage]\nroots = [{ path = "/data/a", minFreeGiB = 10 }]\nminFreeGiB = 10\n\n[variables]\nwc_profile = "tiny"\n`;
    const updated = updateStorageConfigText(input, [{ path: '/data/b', minFreeGiB: 20 }], 20);
    expect(updated).not.toContain('\r\n');
    expect(updated).toContain('# Demo pool config (LF)\n');
    expect(updated).toContain('[variables]\nwc_profile = "tiny"\n');
    expect(updated).toContain('minFreeGiB = 20');
  });

  it('loads pool.toml from temp dir and rejects storage root inside pool root', () => {
    const pool = makeTempDir('fi-pool-cfg-');
    const inside = path.join(pool, 'slots');
    writeFileSync(
      path.join(pool, 'pool.toml'),
      `maxSlots = 2\nsvnRoot = "https://svn.example.com/r"\n[storage]\nroots = [${JSON.stringify(inside)}]\n`,
      'utf8',
    );
    expect(() => loadConfig(pool)).toThrow(/池定义目录/);
  });
});

describe('Linux/POSIX state and locking invariants', () => {
  it('validates POSIX slot paths and keeps case-sensitive uniqueness on linux', () => {
    const paths = poolPaths('/srv/demo-pool');
    withPlatform('linux', () => {
      expect(slotDir(paths, { id: 's01', path: '/data/Pool/s01' })).toContain('s01');
      expect(() => slotDir(paths, { id: 's01', path: 'relative/s01' })).toThrow();
      expect(() => slotDir(paths, { id: 's01', path: '/data/Pool/wrong' })).toThrow();
      expect(() => slotDir(paths, { id: 'bad', path: '/data/Pool/bad' })).toThrow();
    });

    const p = poolPaths(makeTempDir('fi-state-case-'));
    ensureLayout(p);
    const state: PoolState = {
      version: 2,
      slots: [
        { id: 's01', path: '/data/Pool/s01', branch: 'trunk', url: 'u', phase: 'ready' },
        { id: 's02', path: '/data/pool/s02', branch: 'dev', url: 'u', phase: 'ready' },
      ],
    };
    writeFileSync(p.state, JSON.stringify(state, null, 2), 'utf8');
    withPlatform('linux', () => {
      expect(readState(p).slots).toHaveLength(2);
    });
  });

  it('distinguishes identical paths differing only by case between linux and win32', () => {
    withPlatform('linux', () => {
      expect(samePath('/srv/pool/s01', '/srv/pool/s01/')).toBe(true);
      expect(samePath('/srv/Pool/s01', '/srv/pool/s01')).toBe(false);
    });
    withPlatform('win32', () => {
      expect(samePath('C:\\Pool\\s01', 'c:\\pool\\s01\\')).toBe(true);
    });
  });

  it('handles pidAlive edge cases and stale lock detection', async () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(undefined)).toBe(false);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(1.5)).toBe(false);
    expect(pidAlive(2147483000)).toBe(false);

    const p = poolPaths(makeTempDir('fi-lock-'));
    ensureLayout(p);
    writeFileSync(p.lock, JSON.stringify({ pid: 2147483000, at: new Date().toISOString() }), 'utf8');
    expect(isStaleLock(p.lock)).toBe(true);

    const release = await acquireLock(p.lock);
    const lockInfo = JSON.parse(readFileSync(p.lock, 'utf8')) as { pid: number };
    expect(lockInfo.pid).toBe(process.pid);
    expect(isStaleLock(p.lock)).toBe(false);
    release();
  });

  it('drops expired TTL holds and dead PID holds while keeping persistent holds', () => {
    const now = new Date('2026-12-22T05:00:00Z');
    const state: PoolState = {
      version: 2,
      slots: [
        {
          id: 's01',
          path: '/data/slots/s01',
          branch: 'trunk',
          url: 'u',
          phase: 'ready',
          holds: {
            'cli:expired': { at: '2026-12-22T04:00:00Z', path: '/data/slots/s01', expiresAt: '2026-12-22T04:30:00Z' },
            'cli:active-ttl': { at: '2026-12-22T04:00:00Z', path: '/data/slots/s01', expiresAt: '2026-12-22T06:00:00Z' },
            'cli:dead-pid': { at: '2026-12-22T04:00:00Z', path: '/data/slots/s01', pid: 2147483000 },
            'cli:live-pid': { at: '2026-12-22T04:00:00Z', path: '/data/slots/s01', pid: process.pid },
            'filauncher-pin:fixed': { at: '2026-12-22T04:00:00Z', path: '/data/slots/s01' },
          },
        },
      ],
    };
    const removed = dropDeadHolds(state, 'linux-test', now);
    expect(removed).toHaveLength(2);
    expect(Object.keys(state.slots[0].holds!).sort()).toEqual([
      'cli:active-ttl',
      'cli:live-pid',
      'filauncher-pin:fixed',
    ]);
  });
});

describe('Linux/POSIX storage and statfs invariants', () => {
  it('inspects real storage volume using statfsSync', () => {
    const dir = makeTempDir('fi-statfs-');
    const info = inspectStorage(dir);
    expect(info.root).toBe(realpathSync(dir));
    expect(info.volume.length).toBeGreaterThan(0);
    expect(Number.isFinite(info.totalGiB)).toBe(true);
    expect(info.totalGiB).toBeGreaterThan(0);
    expect(Number.isFinite(info.freeGiB)).toBe(true);
    expect(info.freeGiB).toBeGreaterThanOrEqual(0);
    expect(info.usedGiB).toBeGreaterThanOrEqual(0);
  });

  it('selects root with highest available space and rejects collisions/protected paths', () => {
    const poolDir = makeTempDir('fi-pool-root-');
    const rootA = makeTempDir('fi-root-a-');
    const rootB = makeTempDir('fi-root-b-');
    const paths = poolPaths(poolDir);
    const state: PoolState = { version: 2, slots: [] };
    const storage = {
      roots: [
        { path: rootA, minFreeGiB: 50 },
        { path: rootB, minFreeGiB: 20 },
      ],
      minFreeGiB: 20,
    };

    const chosen = selectSlotPath(paths, state, 's01', storage, (root) => ({
      root: realpathSync(root),
      volume: root === rootA ? 'vol-a' : 'vol-b',
      totalGiB: 500,
      usedGiB: 300,
      freeGiB: root === rootA ? 100 : 120,
    }));
    expect(chosen).toBe(path.join(realpathSync(rootB), 's01'));

    expect(rootOf(storage, chosen)?.path).toBe(rootB);

    // Protected pool directory must be rejected
    expect(() =>
      selectSlotPath(paths, state, 's01', { roots: [{ path: paths.work, minFreeGiB: 0 }], minFreeGiB: 0 }, (root) => ({
        root: realpathSync(root),
        volume: 'vol-p',
        totalGiB: 100,
        usedGiB: 10,
        freeGiB: 90,
      })),
    ).toThrow(/没有可用的槽位存储目录/);

    // Missing parent fails with clear mount message
    expect(() => assertStorageParent(path.join(poolDir, 'unmounted-disk', 's01'))).toThrow(/磁盘挂载/);

    // checkCreationSpace rejects unrealistically huge minFreeGiB
    expect(() => checkCreationSpace(path.join(rootA, 's09'), Number.MAX_SAFE_INTEGER)).toThrow(/剩余/);
  });
});

describe('Link, symlink, patch, and status helpers', () => {
  it('creates, reads, and safely removes directory links without touching target contents', () => {
    const base = makeTempDir('fi-link-');
    const target = path.join(base, 'slot-s01');
    const link = path.join(base, 'work', 'trunk');
    ensureLayout(poolPaths(target));
    const sentinel = path.join(target, 'keep.txt');
    writeFileSync(sentinel, 'intact', 'utf8');

    createLink(target, link);
    expect(linkExists(link)).toBe(true);
    expect(isLink(link)).toBe(true);
    expect(samePath(linkTarget(link), target)).toBe(true);

    removeLink(link);
    expect(linkExists(link)).toBe(false);
    expect(readFileSync(sentinel, 'utf8')).toBe('intact');

    // Refuses to remove a real directory
    expect(() => removeLink(target)).toThrow(/不是链接/);
  });

  it.skipIf(process.platform === 'win32')('detects dangling POSIX symlinks and avoids overwriting them', () => {
    const base = makeTempDir('fi-dangling-');
    const root = makeTempDir('fi-dangling-root-');
    const wc = path.join(root, 's01');
    symlinkSync(path.join(base, 'missing-target'), wc);
    expect(lstatSync(wc).isSymbolicLink()).toBe(true);
    expect(linkExists(wc)).toBe(true);
    expect(() =>
      selectSlotPath(poolPaths(base), { version: 2, slots: [] }, 's01', { roots: [{ path: root, minFreeGiB: 0 }], minFreeGiB: 0 }),
    ).toThrow(/没有可用的槽位存储目录/);
  });

  it('normalizes relative paths and patches for POSIX svn output', () => {
    withPlatform('linux', () => {
      expect(relativeTo('/srv/pool/s01', '/srv/pool/s01/AppCore/main.cpp')).toBe('AppCore/main.cpp');
      expect(relativeTo('/srv/pool/s01', '/srv/pool/s01')).toBe('.');
      // Case sensitive on linux: different casing is not stripped
      expect(relativeTo('/srv/pool/s01', '/srv/Pool/s01/a.cpp')).toBe('/srv/Pool/s01/a.cpp');
    });

    const patch = 'Index: /srv/pool/s01/Assets/a.cs\n--- /srv/pool/s01/Assets/a.cs\n+++ /srv/pool/s01/Assets/a.cs\n';
    expect(toRelativePatch(patch, '/srv/pool/s01')).toBe('Index: Assets/a.cs\n--- Assets/a.cs\n+++ Assets/a.cs\n');

    expect(pathsFromSvnError("svn: E155004: Working copy '/srv/pool/s01/Assets' locked")).toEqual(['/srv/pool/s01/Assets']);
  });

  it('treats existing UnityLockfile conservatively on linux and accepts cancel lines', () => {
    const dir = makeTempDir('app-unity-lock-');
    const lock = path.join(dir, 'UnityLockfile');
    expect(isUnityLockHeld(lock)).toBe(false);
    writeFileSync(lock, '', 'utf8');
    withPlatform('linux', () => {
      expect(isUnityLockHeld(lock)).toBe(true);
    });
    expect(isCancelLine('{"type":"cancel"}')).toBe(true);
    expect(isCancelLine('  {"type":"cancel"}\r\n')).toBe(true);
    expect(isCancelLine('{"type":"progress","message":"ok"}')).toBe(false);
  });

  it('kills POSIX process groups in killTree with ESRCH ignore and fallback to proc.kill', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const procKill = vi.fn(() => true);
    const fakeProc = { pid: 4242, kill: procKill } as unknown as import('node:child_process').ChildProcess;

    try {
      withPlatform('linux', () => {
        killTree(fakeProc, false);
        expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM');
        expect(procKill).not.toHaveBeenCalled();

        killSpy.mockClear();
        killTree(fakeProc, true);
        expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGKILL');

        // ESRCH means group already exited -> do not fall back
        killSpy.mockImplementationOnce(() => {
          const err = new Error('no such process') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        });
        killTree(fakeProc, false);
        expect(procKill).not.toHaveBeenCalled();

        // Non-ESRCH error (e.g. EPERM) -> fall back to proc.kill
        killSpy.mockImplementationOnce(() => {
          const err = new Error('not permitted') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        });
        killTree(fakeProc, true);
        expect(procKill).toHaveBeenCalledWith('SIGKILL');
      });
    } finally {
      killSpy.mockRestore();
    }
  });

  it('does not spawn powershell for lowPriority on non-Windows', async () => {
    const dir = makeTempDir('fi-exec-lowprio-');
    const logFile = path.join(dir, 'run.log');
    const result = await withPlatform('linux', () =>
      runCommand({
        command: process.execPath,
        args: ['-e', 'console.log("ok")'],
        cwd: dir,
        timeoutMs: 10_000,
        logFile,
        lowPriority: true,
      }).done,
    );
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('ok');
  });
});
