/**
 * 池状态与目录布局，规格见 docs/pool-v2.md。
 * 锁内只读写 state.json；耗时操作在锁外用 phase 与 op 占位。
 */
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { PoolConfig } from "./config";

export type Lease = { until: string; tag?: string };
export type SlotPhase = "ready" | "switching" | "retiring";
export type RetiredStatus = "kept" | "purging" | "failed";

export type VhdxSlotMeta = {
  base: string;
  child: string;
  vhdxPath: string;
  blockSizeMB: number;
};

export type RetiredSlot = {
  id: string;
  path: string;
  branch: string;
  removedAt: string;
  status: RetiredStatus;
  purgePid?: number;
  lastError?: string;
  vhdx?: VhdxSlotMeta;
};

export type SlotOp = {
  kind: "create" | "switch" | "update" | "delete";
  target?: string;
  copy?: string;
  linkName?: string;
  pin?: boolean;
  pinHoldId?: string;
  pid: number;
  at: string;
  lease?: Lease | null;
  from?: string;
  fromLinkName?: string;
  created?: boolean;
  prepared?: boolean;
};

export type Slot = {
  id: string;
  path: string;
  copy?: string;
  linkName?: string;
  branch: string;
  url: string;
  revision?: number;
  phase: SlotPhase;
  lease?: Lease | null;
  lastUsed?: string;
  op?: SlotOp;
  holds?: Record<string, Hold>;
  /** 槽级自定义变量（可供维护工具命令/参数以 {slot.xxx} 引用）。 */
  variables?: Record<string, string>;
  /** 可选差分 VHDX 子盘元信息。 */
  vhdx?: VhdxSlotMeta;
};

export type HoldMode = "exclusive" | "attach";
/** 保护支持属主 pid（进程退出自动回收）和/或 expiresAt（TTL 租约到期自动回收）；unhold 只是快路径。 */
export type Hold = { at: string; label?: string; path: string; pid?: number; expiresAt?: string; mode?: HoldMode };
export type PoolState = { version: 2; slots: Slot[]; retired?: RetiredSlot[] };

export type PoolPaths = {
  root: string;
  work: string;
  patches: string;
  meta: string;
  state: string;
  lock: string;
  cache: string;
  history: string;
};

export function poolPaths(root: string): PoolPaths {
  const meta = path.join(root, ".pool");
  return {
    root,
    work: path.join(root, "work"),
    patches: path.join(root, "patches"),
    meta,
    state: path.join(meta, "state.json"),
    lock: path.join(meta, "lock"),
    cache: path.join(meta, "cache"),
    history: path.join(meta, "history.jsonl"),
  };
}

export function slotDir(paths: PoolPaths, value: string | Pick<Slot, "id" | "path">): string {
  const slot = typeof value === "string" ? readState(paths).slots.find((s) => s.id === value) : value;
  if (!slot) throw new Error(`槽位 ${value as string} 不在状态文件里`);
  if (!/^s\d{2,3}$/.test(slot.id)) throw new Error(`槽位编号不合法：${slot.id}`);
  if (typeof slot.path !== "string" || !path.isAbsolute(slot.path) || path.basename(path.normalize(slot.path)) !== slot.id
    || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(slot.path)) || /[\u0000-\u001f]/.test(slot.path)) {
    throw new Error(`槽位 ${slot.id} 的 path 必须是以槽位编号结尾的本机绝对目录`);
  }
  return path.normalize(slot.path);
}

export function branchDirName(branch: string): string {
  return branch.replace(/[\\/:*?"<>|\s]/g, "_");
}

export const LINK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const LINK_NAME_ERROR = "入口目录名仅支持 ASCII 字母、数字、下划线(_)、连字符(-)和点(.)，且须以字母或数字开头、不能以点结尾";

export function validLinkName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 120 && !trimmed.endsWith(".") && LINK_NAME_RE.test(trimmed);
}

export function slotLinkName(slot: Pick<Slot, "branch" | "copy" | "linkName">): string {
  const custom = slot.linkName?.trim();
  if (custom) return custom;
  if (slot.copy) return "";
  return slot.branch || "";
}

export function workLink(paths: PoolPaths, name: string): string {
  return path.join(paths.work, branchDirName(name));
}

export function slotLink(paths: PoolPaths, slot: Pick<Slot, "branch" | "copy" | "linkName">): string | null {
  const name = slotLinkName(slot);
  return name ? workLink(paths, name) : null;
}

export function ensureLayout(paths: PoolPaths): void {
  for (const dir of [paths.work, paths.patches, paths.meta, paths.cache]) mkdirSync(dir, { recursive: true });
  if (!existsSync(paths.state)) writeJsonAtomic(paths.state, { version: 2, slots: [] } satisfies PoolState);
}

export function readState(paths: PoolPaths): PoolState {
  if (!existsSync(paths.state)) return { version: 2, slots: [] };
  const value = JSON.parse(readFileSync(paths.state, "utf8")) as PoolState;
  if (value?.version !== 2 || !Array.isArray(value.slots)) throw new Error(`${paths.state} 不是 v2 状态（0.2.0 断代后不接受旧格式）`);
  const ids = new Set<string>();
  const locations = new Set<string>();
  for (const slot of value.slots) {
    if ([slot.copy, slot.op?.copy].some((id) => id !== undefined && !/^[a-z0-9]{8,32}$/.test(id))) {
      throw new Error(`${paths.state} 副本 ID 不合法：${slot.id}`);
    }
    if ([slot.linkName, slot.op?.linkName].some((name) => name !== undefined && !validLinkName(name))) {
      throw new Error(`${paths.state} 入口链接名不合法：${slot.id}`);
    }
    const wc = slotDir(paths, slot);
    const location = process.platform === "win32" ? wc.toLowerCase() : wc;
    if (ids.has(slot.id) || locations.has(location)) throw new Error(`${paths.state} 存在重复槽位或目录：${slot.id}`);
    ids.add(slot.id);
    locations.add(location);
  }
  if (value.retired !== undefined) {
    if (!Array.isArray(value.retired)) throw new Error(`${paths.state} retired 字段须为数组`);
    for (const item of value.retired) {
      const wc = slotDir(paths, item);
      const location = process.platform === "win32" ? wc.toLowerCase() : wc;
      if (ids.has(item.id) || locations.has(location)) throw new Error(`${paths.state} 存在重复槽位或目录：${item.id}`);
      ids.add(item.id);
      locations.add(location);
    }
  }
  return value;
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

export function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const LOCK_STALE_MS = 5 * 60_000;
const LOCK_WAIT_MS = 15_000;
type LockInfo = { pid: number; at: string };

export function isStaleLock(file: string, now = Date.now()): boolean {
  let info: LockInfo | undefined;
  try {
    info = JSON.parse(readFileSync(file, "utf8")) as LockInfo;
  } catch {
    try {
      return now - statSync(file).mtimeMs > 10_000;
    } catch {
      return true;
    }
  }
  if (!pidAlive(info?.pid)) return true;
  const at = Date.parse(info?.at ?? "");
  return Number.isFinite(at) && now - at > LOCK_STALE_MS;
}

function tryLock(file: string): boolean {
  try {
    const fd = openSync(file, "wx");
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() } satisfies LockInfo));
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export async function acquireLock(file: string, waitMs = LOCK_WAIT_MS): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  while (true) {
    if (tryLock(file)) {
      return () => {
        try {
          unlinkSync(file);
        } catch {
          // 已被接管或删除
        }
      };
    }
    if (isStaleLock(file)) {
      try {
        unlinkSync(file);
      } catch {
        // 别的进程先接管了
      }
      continue;
    }
    if (Date.now() >= deadline) {
      let holder = "";
      try {
        holder = readFileSync(file, "utf8");
      } catch {
        // ignore
      }
      throw new Error(`池状态锁被占用超过 ${Math.round(waitMs / 1000)} 秒：${holder || file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function mutate<T>(paths: PoolPaths, fn: (state: PoolState) => T): Promise<T> {
  const release = await acquireLock(paths.lock);
  try {
    const state = readState(paths);
    const result = fn(state);
    writeJsonAtomic(paths.state, state);
    return result;
  } finally {
    release();
  }
}

export function leaseActive(lease: Lease | null | undefined, now: Date): boolean {
  if (!lease) return false;
  if (lease.until === "forever") return true;
  const until = Date.parse(lease.until);
  return Number.isFinite(until) && until > now.getTime();
}

export function isHeld(slot: Slot): boolean {
  return Boolean(slot.holds) && Object.keys(slot.holds!).length > 0;
}

export function isIdle(slot: Slot, now: Date): boolean {
  return slot.phase === "ready" && !leaseActive(slot.lease, now) && !isHeld(slot);
}

export function isProject(slot: Slot, config: PoolConfig): boolean {
  return !slot.copy && !!slot.branch && config.projects.includes(slot.branch);
}

export function isInterrupted(slot: Slot): boolean {
  return Boolean(slot.op) && !pidAlive(slot.op!.pid);
}

export function laterLease(a: Lease | null | undefined, b: Lease): Lease {
  if (!a) return b;
  if (a.until === "forever" || b.until === "forever") return { until: "forever", tag: b.tag ?? a.tag };
  return Date.parse(a.until) >= Date.parse(b.until) ? { until: a.until, tag: b.tag ?? a.tag } : { until: b.until, tag: b.tag ?? a.tag };
}

function entryExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function nextSlotId(state: PoolState, storageRoots?: string[]): string {
  const used = new Set([
    ...state.slots.map((s) => s.id),
    ...(state.retired ?? []).map((r) => r.id),
  ]);
  for (let i = 1; i < 1000; i++) {
    const id = `s${String(i).padStart(2, "0")}`;
    if (used.has(id)) continue;
    if (storageRoots?.some((root) => entryExists(path.join(root, id)))) continue;
    return id;
  }
  throw new Error("槽位号用完");
}

export type HistoryEntry = { at: string; action: "acquire" | "release" | "prepare"; branch: string; slot?: string; copy?: string; elapsedMs?: number };

export function appendHistory(paths: PoolPaths, entry: HistoryEntry): void {
  try {
    appendFileSync(paths.history, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // 历史只用于候选项排序
  }
}

export function recentBranches(paths: PoolPaths, limit = 20): string[] {
  if (!existsSync(paths.history)) return [];
  const lines = readFileSync(paths.history, "utf8").split(/\r?\n/).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const entry = JSON.parse(lines[i]) as HistoryEntry;
      if (entry.action !== "acquire" || !entry.branch || seen.has(entry.branch)) continue;
      seen.add(entry.branch);
      out.push(entry.branch);
    } catch {
      // 坏行跳过
    }
  }
  return out;
}
