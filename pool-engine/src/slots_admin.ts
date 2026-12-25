/**
 * 槽位管理：设置界面增删/剔除/恢复/遗忘/彻底删除状态流转、编辑槽变量，以及查看存储目录完整磁盘容量。
 * 真源是 state.json（槽位与 retired 清单）与 pool.toml（[storage].roots）；这里只做受护栏的原子修改。
 * 标记删除（剔除出池）只改 state.json 并移除分支入口链接，物理目录原路径完全不动。
 */
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { linkExists, linkTarget, removeLink, samePath } from "./archive";
import { hasSlotLimit, loadConfig, saveStorageConfig, saveVhdxConfig, type StorageRoot, type VhdxConfig } from "./config";
import { inspectStorage, rootOf, selectSlotPath } from "./storage";
import {
  acquireLock,
  isHeld,
  leaseActive,
  mutate,
  nextSlotId,
  pidAlive,
  readState,
  slotDir,
  slotLink,
  type PoolState,
  type RetiredSlot,
  type Slot,
  type VhdxSlotMeta,
} from "./state";
import type { Pool } from "./pool";

export type DiskFree = {
  root: string;
  minFreeGiB: number;
  totalGiB: number | null;
  usedGiB: number | null;
  freeGiB: number | null;
  availableGiB: number | null;
  usedPercent: number | null;
  activeSlots: number;
  retiredSlots: number;
  error?: string;
};

function pathKey(p: string): string {
  const norm = path.resolve(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function realKey(p: string): string {
  try {
    return pathKey(realpathSync(p));
  } catch {
    return pathKey(p);
  }
}

/** 每个 [storage].roots 目录的完整卷容量（总大小/已用/剩余/可分配/下限）及本池活跃/已剔除槽位数。 */
export function disksFree(pool: Pool): DiskFree[] {
  let activeByRoot = new Map<string, number>();
  let retiredByRoot = new Map<string, number>();
  try {
    const state = readState(pool.paths);
    const matchKey = (slotPath: string): string | undefined => {
      const matched = rootOf(pool.config.storage, slotPath);
      return matched ? pathKey(matched.path) : undefined;
    };
    for (const s of state.slots) {
      const k = matchKey(s.path);
      if (k) activeByRoot.set(k, (activeByRoot.get(k) ?? 0) + 1);
    }
    for (const r of state.retired ?? []) {
      const k = matchKey(r.path);
      if (k) retiredByRoot.set(k, (retiredByRoot.get(k) ?? 0) + 1);
    }
  } catch {
    activeByRoot = new Map();
    retiredByRoot = new Map();
  }

  return pool.config.storage.roots.map((root) => {
    const k = pathKey(root.path);
    const activeSlots = activeByRoot.get(k) ?? 0;
    const retiredSlots = retiredByRoot.get(k) ?? 0;
    try {
      const info = inspectStorage(root.path);
      const totalGiB = Number(info.totalGiB.toFixed(1));
      const freeGiB = Number(info.freeGiB.toFixed(1));
      const usedGiB = Number(Math.max(0, info.usedGiB).toFixed(1));
      const availableGiB = Number(Math.max(0, info.freeGiB - root.minFreeGiB).toFixed(1));
      const usedPercent = info.totalGiB > 0 ? Number(((info.usedGiB / info.totalGiB) * 100).toFixed(1)) : 0;
      return {
        root: root.path,
        minFreeGiB: root.minFreeGiB,
        totalGiB,
        usedGiB,
        freeGiB,
        availableGiB,
        usedPercent,
        activeSlots,
        retiredSlots,
      };
    } catch (error) {
      return {
        root: root.path,
        minFreeGiB: root.minFreeGiB,
        totalGiB: null,
        usedGiB: null,
        freeGiB: null,
        availableGiB: null,
        usedPercent: null,
        activeSlots,
        retiredSlots,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/** 新增一个空槽：落点由 [storage].roots 准入选择，只写 state.json，不检出、不创建目录。 */
export async function addSlot(pool: Pool): Promise<string> {
  return mutate(pool.paths, (state) => {
    const id = nextSlotId(state, pool.config.storage.roots.map((r) => r.path));
    if (hasSlotLimit(pool.config) && state.slots.length >= pool.config.maxSlots) {
      throw new Error(`已达 maxSlots=${pool.config.maxSlots}，不能新增槽位；可先剔除槽位，或移除/调高 pool.toml 的 maxSlots`);
    }
    const wc = selectSlotPath(pool.paths, state, id, pool.config.storage);
    const slot: Slot = { id, path: wc, branch: "", url: "", phase: "ready", variables: {} };
    state.slots.push(slot);
    return `${id} 落点 ${wc}（空闲，待维护工具对齐分支）`;
  });
}

/**
 * 阶段 1：标记删除（剔除出池）。
 * 受保护、有效租约、任务副本或进行中操作的槽拒绝剔除；空闲槽（含已挂分支）可直接剔除：
 * 只改 state.json 并移除 work/<名称> 入口链接，物理目录原路径完全不动。
 * 若目录已存在，转入 state.retired（状态 kept），后续可选择恢复回池、移出清单或二次确认后彻底删除。
 */
export async function removeSlot(pool: Pool, slotId: string): Promise<string> {
  return mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`槽位 ${slotId} 不存在`);
    if (slot.op) throw new Error(`槽位 ${slotId} 正在被另一个任务处理`);
    if (isHeld(slot)) throw new Error(`槽位 ${slotId} 受保护，不能剔除`);
    if (slot.copy) throw new Error(`槽位 ${slotId} 是任务副本，请先结束任务`);
    if (leaseActive(slot.lease, pool.now())) throw new Error(`槽位 ${slotId} 被占用，请先收工释放租约`);

    const wc = slotDir(pool.paths, slot);
    const link = slot.branch ? slotLink(pool.paths, slot) : null;
    if (link) {
      if (linkExists(link) && samePath(linkTarget(link), wc)) {
        try {
          removeLink(link);
        } catch {
          // 入口链接移除失败不影响剔除，下次 gc 会自动清理失效入口
        }
      }
    }

    state.slots = state.slots.filter((s) => s.id !== slotId);
    if (!existsSync(wc)) {
      return `已移除空槽 ${slotId}（物理目录 ${wc} 尚未创建，无文件残留）`;
    }

    const retired: RetiredSlot = {
      id: slot.id,
      path: wc,
      branch: slot.branch || "",
      removedAt: pool.now().toISOString(),
      status: "kept",
      ...(slot.vhdx ? { vhdx: { ...slot.vhdx } } : {}),
    };
    state.retired = [...(state.retired ?? []), retired];
    return `已标记删除并将 ${slotId} 剔除出池（原目录 ${wc} 保留不动，不再由池管理）`;
  });
}

/** 从已剔除清单恢复回池（物理目录未被移动，撤销阶段 1 剔除）。 */
export async function restoreRetiredSlot(pool: Pool, slotId: string): Promise<string> {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) throw new Error(`已剔除清单里没有槽位 ${slotId}`);
    if (entry.status === "purging" && pidAlive(entry.purgePid)) {
      throw new Error(`槽位 ${slotId} 正在后台彻底删除，无法恢复`);
    }
    if (entry.status === "failed") {
      throw new Error(`槽位 ${slotId} 已开始部分清理，目录可能已不完整，不能直接恢复回池`);
    }
    if (!existsSync(entry.path)) {
      throw new Error(`目录 ${entry.path} 已不存在，无法恢复`);
    }
    if (hasSlotLimit(pool.config) && state.slots.length >= pool.config.maxSlots) {
      throw new Error(`当前活跃槽位已达 maxSlots=${pool.config.maxSlots}，请先腾出名额再恢复`);
    }
    state.retired = list.filter((r) => r.id !== slotId);
    if (state.retired.length === 0) delete state.retired;
    const restored: Slot = {
      id: entry.id,
      path: entry.path,
      branch: entry.branch || "",
      url: "",
      phase: "ready",
      variables: {},
      ...(entry.vhdx ? { vhdx: { ...entry.vhdx } } : {}),
    };
    state.slots.push(restored);
    return `已将 ${slotId}（${entry.path}）恢复回池`;
  });
}

/** 将已剔除槽位从清单移出：物理目录原样保留交由用户自行管理，本工具从此彻底忘掉它。 */
export async function forgetRetiredSlot(pool: Pool, slotId: string): Promise<string> {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) throw new Error(`已剔除清单里没有槽位 ${slotId}`);
    if (entry.status === "purging" && pidAlive(entry.purgePid)) {
      throw new Error(`槽位 ${slotId} 正在后台彻底删除，请先取消任务再移出清单`);
    }
    state.retired = list.filter((r) => r.id !== slotId);
    if (state.retired.length === 0) delete state.retired;
    return `已将 ${slotId} 移出待删清单，物理目录 ${entry.path} 保留由你自行管理`;
  });
}

/** 校验待彻底删除的路径严格属于本池 [storage].roots 下的直接槽位目录且不是链接/盘根。 */
function assertSafePurgePath(pool: Pool, slotId: string, targetPath: string): string {
  const normalized = path.normalize(targetPath);
  if (!path.isAbsolute(normalized) || path.basename(normalized) !== slotId) {
    throw new Error(`待清理路径不合法：${targetPath}`);
  }
  const parsedRoot = path.parse(path.resolve(normalized)).root;
  if (pathKey(normalized) === pathKey(parsedRoot) || pathKey(normalized) === pathKey(pool.root)) {
    throw new Error(`拒绝清理根目录或池定义目录：${targetPath}`);
  }
  const parent = path.dirname(normalized);
  const matched = pool.config.storage.roots.some((r) => pathKey(r.path) === pathKey(parent) || realKey(r.path) === realKey(parent));
  if (!matched) {
    throw new Error(`路径 ${targetPath} 不在池配置 [storage].roots 范围内，拒绝删除`);
  }
  if (existsSync(normalized)) {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`目标 ${targetPath} 不是普通实体目录，拒绝删除`);
    }
  }
  return normalized;
}

/** 阶段 2 开始前登记 purging 状态并校验路径安全（短暂持锁，立刻释放，实际删文件在锁外执行）。 */
export async function beginPurgeRetired(
  pool: Pool,
  slotId: string,
  ownerPid: number,
): Promise<{ id: string; path: string; branch: string; vhdx: VhdxSlotMeta | null }> {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) throw new Error(`槽位 ${slotId} 不在已剔除清单里，请先执行「剔除出池」标记删除`);
    if (entry.status === "purging" && pidAlive(entry.purgePid)) {
      throw new Error(`槽位 ${slotId} 正在后台清理中（PID ${entry.purgePid}），请勿重复启动`);
    }
    const safePath = assertSafePurgePath(pool, slotId, entry.path);
    entry.status = "purging";
    entry.purgePid = ownerPid;
    delete entry.lastError;
    return { id: entry.id, path: safePath, branch: entry.branch || "", vhdx: entry.vhdx ? { ...entry.vhdx } : null };
  });
}

/** 绑定或清除槽位的差分 VHDX 子盘元信息。 */
export async function bindSlotVhdx(pool: Pool, slotId: string, meta: VhdxSlotMeta | null): Promise<string> {
  return mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`槽位 ${slotId} 不存在`);
    if (meta === null) {
      delete slot.vhdx;
      return `槽位 ${slotId} 已清除 VHDX 子盘绑定`;
    }
    if (!meta.base.trim() || !meta.child.trim() || !meta.vhdxPath.trim()) {
      throw new Error("VHDX 元信息缺少 base / child / vhdxPath");
    }
    if (!Number.isInteger(meta.blockSizeMB) || meta.blockSizeMB < 1 || meta.blockSizeMB > 256) {
      throw new Error(`VHDX blockSizeMB 不合法：${meta.blockSizeMB}`);
    }
    slot.vhdx = {
      base: meta.base.trim(),
      child: meta.child.trim(),
      vhdxPath: meta.vhdxPath.trim(),
      blockSizeMB: meta.blockSizeMB,
    };
    return `槽位 ${slotId} 已绑定 VHDX 子盘 ${slot.vhdx.base}/${slot.vhdx.child}（${slot.vhdx.blockSizeMB}MB）`;
  });
}

function isUnderDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export async function setVhdxConfig(
  pool: Pool,
  next: {
    storeRoots: string[];
    baseBlockSizeMB?: number;
    childBlockSizeMB?: number;
    defaultBaseSizeGB?: number;
    createDirs?: boolean;
  } | null,
): Promise<string> {
  const release = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const state = readState(pool.paths);
    const bound = [
      ...state.slots.filter((s) => s.vhdx).map((s) => ({ id: s.id, vhdxPath: s.vhdx!.vhdxPath })),
      ...(state.retired ?? []).filter((r) => r.vhdx).map((r) => ({ id: r.id, vhdxPath: r.vhdx!.vhdxPath })),
    ];
    if (next === null) {
      if (bound.length > 0) {
        throw new Error(`仍有 ${bound.length} 个槽位绑定在差分 VHDX 上（${bound.map((b) => b.id).join("、")}），请先转回物理目录或清理后再关闭 [vhdx]`);
      }
      pool.config = saveVhdxConfig(pool.root, null);
      return "已关闭工程池 [vhdx] 配置（磁盘上已有母盘文件保留不动）";
    }
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of next.storeRoots) {
      const trimmed = String(raw || "").trim();
      if (!trimmed) continue;
      if (!path.isAbsolute(trimmed) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(trimmed))) {
        throw new Error(`母盘目录应为本机绝对路径：${trimmed}`);
      }
      const norm = path.normalize(trimmed).replace(/[\\/]+$/, "");
      const k = pathKey(norm);
      if (!seen.has(k)) {
        seen.add(k);
        deduped.push(norm);
      }
    }
    if (deduped.length === 0) {
      throw new Error("至少需要配置一个 VHDX 母盘目录");
    }
    const prevRoots = current.vhdx?.storeRoots ?? (current.vhdx ? [current.vhdx.storeRoot] : []);
    for (const prev of prevRoots) {
      const stillPresent = deduped.some((r) => pathKey(r) === pathKey(prev));
      if (!stillPresent) {
        const using = bound.filter((b) => isUnderDir(b.vhdxPath, prev));
        if (using.length > 0) {
          throw new Error(`母盘目录 ${prev} 下仍有槽位绑定（${using.map((b) => b.id).join("、")}），不能移除`);
        }
      }
    }
    if (next.createDirs !== false) {
      for (const dir of deduped) {
        ensureStorageDir(dir, true);
      }
    }
    const cfg: VhdxConfig = {
      storeRoot: deduped[0],
      storeRoots: deduped,
      baseBlockSizeMB: next.baseBlockSizeMB ?? current.vhdx?.baseBlockSizeMB ?? 4,
      childBlockSizeMB: next.childBlockSizeMB ?? current.vhdx?.childBlockSizeMB ?? 1,
      defaultBaseSizeGB: next.defaultBaseSizeGB ?? current.vhdx?.defaultBaseSizeGB ?? 1400,
      maintRoot: path.join(deduped[0], ".maint"),
    };
    pool.config = saveVhdxConfig(pool.root, cfg);
    return `已更新 [vhdx] 配置（${deduped.length} 个母盘目录，母盘块 ${cfg.baseBlockSizeMB}MB，子盘块 ${cfg.childBlockSizeMB}MB，默认上限 ${cfg.defaultBaseSizeGB} GiB）`;
  } finally {
    release();
  }
}

/** 阶段 2 结束回调：目录已删空则从 retired 移除；未删完或取消则记录 failed 便于断点续删。 */
export async function finishPurgeRetired(
  pool: Pool,
  slotId: string,
  ok: boolean,
  errorMessage?: string,
): Promise<string> {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) return `槽位 ${slotId} 已不在待删清单`;
    if (ok) {
      state.retired = list.filter((r) => r.id !== slotId);
      if (state.retired.length === 0) delete state.retired;
      return `已彻底删除 ${slotId}（${entry.path}）并移出清单`;
    }
    entry.status = "failed";
    delete entry.purgePid;
    entry.lastError = (errorMessage || "清理未完成，可稍后继续清理").slice(0, 500);
    return `槽位 ${slotId} 清理未完全结束：${entry.lastError}`;
  });
}

/** 编辑槽级变量：只改 variables（字符串键值），分支/路径/phase 不动。 */
export async function editSlotVariables(pool: Pool, slotId: string, vars: Record<string, string>): Promise<string> {
  for (const [key, value] of Object.entries(vars)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new Error(`变量名不合法：${key}（须为小写字母、数字、下划线，且以字母开头）`);
    if (typeof value !== "string" || /[\r\n\x00-\x1f]/.test(value) || value.length > 512) {
      throw new Error(`变量 ${key} 的值须为单行字符串，最长 512 字符`);
    }
  }
  return mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`槽位 ${slotId} 不存在`);
    slot.variables = { ...vars };
    return `槽位 ${slotId} 变量已更新（${Object.keys(vars).length} 项）`;
  });
}

// ---------------------------------------------------------------- 存储目录（[storage].roots）增删改

function containsPath(parent: string, child: string): boolean {
  const rel = path.relative(pathKey(parent), pathKey(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizeStorageInput(rawPath: string, rawMinFree: number | undefined, fallbackMinFree: number): StorageRoot {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("存储目录路径不能为空");
  if (/[\u0000-\u001f]/.test(trimmed)) throw new Error(`存储目录路径含非法控制字符：${trimmed}`);
  if (!path.isAbsolute(trimmed) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(trimmed))) {
    throw new Error(`存储目录必须为本机绝对路径：${trimmed}`);
  }
  const resolved = path.resolve(trimmed);
  const driveRoot = path.parse(resolved).root;
  if (pathKey(resolved) === pathKey(driveRoot)) {
    throw new Error(`不能直接使用磁盘根目录作为存储目录：${trimmed}`);
  }
  const cleaned = path.normalize(trimmed).replace(/[\\/]+$/, "");
  const minFreeGiB = rawMinFree === undefined ? fallbackMinFree : rawMinFree;
  if (!Number.isInteger(minFreeGiB) || minFreeGiB < 0) {
    throw new Error("安全下限（minFreeGiB）必须为不小于 0 的整数");
  }
  return { path: cleaned, minFreeGiB };
}

function assertNoStorageOverlap(poolRoot: string, candidate: string, others: StorageRoot[]): void {
  if (containsPath(poolRoot, candidate) || containsPath(candidate, poolRoot)) {
    throw new Error(`存储目录 ${candidate} 不能与池定义目录 ${poolRoot} 重叠`);
  }
  for (const other of others) {
    if (
      pathKey(other.path) === pathKey(candidate)
      || realKey(other.path) === realKey(candidate)
      || containsPath(other.path, candidate)
      || containsPath(candidate, other.path)
    ) {
      throw new Error(`存储目录 ${candidate} 与已有目录 ${other.path} 重复或存在父子嵌套`);
    }
  }
}

function ensureStorageDir(dir: string, createDir: boolean): void {
  if (existsSync(dir)) {
    if (!statSync(dir).isDirectory()) throw new Error(`路径已存在但不是目录：${dir}`);
    return;
  }
  if (!createDir) return;
  const driveRoot = path.parse(path.resolve(dir)).root;
  if (!existsSync(driveRoot)) {
    throw new Error(`磁盘 ${driveRoot} 不存在或未挂载，无法创建目录 ${dir}`);
  }
  mkdirSync(dir, { recursive: true });
}

function countSlotsUnderRoot(state: PoolState, storage: Pool["config"]["storage"], targetRoot: string): { active: number; retired: number } {
  const k = pathKey(targetRoot);
  const rk = realKey(targetRoot);
  const belongs = (slotPath: string): boolean => {
    const matched = rootOf(storage, slotPath);
    if (matched) return pathKey(matched.path) === k || realKey(matched.path) === rk;
    const parent = path.dirname(slotPath);
    return pathKey(parent) === k || realKey(parent) === rk;
  };
  let active = 0;
  let retired = 0;
  for (const s of state.slots) if (belongs(s.path)) active += 1;
  for (const r of state.retired ?? []) if (belongs(r.path)) retired += 1;
  return { active, retired };
}

/** 向 pool.toml 的 [storage].roots 新增一条存储目录配置。 */
export async function addStorageRoot(
  pool: Pool,
  rawPath: string,
  minFreeGiB?: number,
  createDir = true,
): Promise<string> {
  const release = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const entry = normalizeStorageInput(rawPath, minFreeGiB, current.storage.minFreeGiB);
    assertNoStorageOverlap(pool.root, entry.path, current.storage.roots);
    ensureStorageDir(entry.path, createDir);
    const nextRoots = [...current.storage.roots, entry];
    pool.config = saveStorageConfig(pool.root, nextRoots, current.storage.minFreeGiB);
    return `已添加存储目录 ${entry.path}（下限 ${entry.minFreeGiB} GiB）`;
  } finally {
    release();
  }
}

/** 修改 pool.toml 的 [storage].roots 中某一条存储目录的路径或安全下限。 */
export async function updateStorageRoot(
  pool: Pool,
  oldPath: string,
  newPath: string,
  minFreeGiB?: number,
  createDir = true,
): Promise<string> {
  const release = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const oldKey = pathKey(oldPath);
    const index = current.storage.roots.findIndex((r) => pathKey(r.path) === oldKey || realKey(r.path) === realKey(oldPath));
    if (index < 0) throw new Error(`找不到要修改的存储目录：${oldPath}`);
    const prev = current.storage.roots[index];
    const next = normalizeStorageInput(newPath, minFreeGiB, prev.minFreeGiB);
    const others = current.storage.roots.filter((_, i) => i !== index);
    assertNoStorageOverlap(pool.root, next.path, others);

    const pathChanged = pathKey(prev.path) !== pathKey(next.path);
    if (pathChanged) {
      const state = readState(pool.paths);
      const usage = countSlotsUnderRoot(state, current.storage, prev.path);
      if (usage.active > 0 || usage.retired > 0) {
        const parts = [
          usage.active ? `${usage.active} 个活跃槽位` : "",
          usage.retired ? `${usage.retired} 个已剔除槽位` : "",
        ].filter(Boolean).join("、");
        throw new Error(`存储目录 ${prev.path} 下仍有 ${parts}，修改路径不会自动搬迁物理文件；可仅调整安全下限，或先处理这些槽位后再改路径`);
      }
      ensureStorageDir(next.path, createDir);
    }

    const nextRoots = current.storage.roots.map((r, i) => (i === index ? next : r));
    pool.config = saveStorageConfig(pool.root, nextRoots, current.storage.minFreeGiB);
    return pathChanged
      ? `已更新存储目录：${prev.path} → ${next.path}（下限 ${next.minFreeGiB} GiB）`
      : `已更新 ${next.path} 的安全下限为 ${next.minFreeGiB} GiB`;
  } finally {
    release();
  }
}

/** 从 pool.toml 的 [storage].roots 移除一条存储目录配置（绝不删除物理目录）。 */
export async function removeStorageRoot(pool: Pool, targetPath: string): Promise<string> {
  const release = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const targetKey = pathKey(targetPath);
    const index = current.storage.roots.findIndex((r) => pathKey(r.path) === targetKey || realKey(r.path) === realKey(targetPath));
    if (index < 0) throw new Error(`找不到要移除的存储目录：${targetPath}`);
    if (current.storage.roots.length <= 1) {
      throw new Error("工程池至少需要保留一个存储目录；请先添加新的存储目录，再移除此项");
    }
    const target = current.storage.roots[index];
    const state = readState(pool.paths);
    const usage = countSlotsUnderRoot(state, current.storage, target.path);
    if (usage.active > 0 || usage.retired > 0) {
      const parts = [
        usage.active ? `${usage.active} 个活跃槽位` : "",
        usage.retired ? `${usage.retired} 个已剔除槽位` : "",
      ].filter(Boolean).join("、");
      throw new Error(`存储目录 ${target.path} 下仍有 ${parts}，不能移除；请先剔除并清理或移出清单后再移除`);
    }
    const nextRoots = current.storage.roots.filter((_, i) => i !== index);
    pool.config = saveStorageConfig(pool.root, nextRoots, current.storage.minFreeGiB);
    return `已从配置移除存储目录 ${target.path}（磁盘物理目录保留不动）`;
  } finally {
    release();
  }
}

/** status 视图附带每个槽的 variables 与存储目录剩余空间，供设置界面展示。 */
export function slotAdminExtras(pool: Pool) {
  return { disks: disksFree(pool), maxSlots: pool.config.maxSlots ?? null };
}

/** 校验 id 形如 s01–s999，与 slotDir 一致。 */
export function assertSlotId(id: string): void {
  if (!/^s\d{2,3}$/.test(id)) throw new Error(`槽位编号不合法：${id}`);
}

export function parseVars(raw: string): Record<string, string> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("--vars 须为 JSON 对象字符串"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--vars 须为 JSON 对象字符串");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as object)) {
    if (typeof v !== "string") throw new Error(`变量 ${k} 的值须为字符串`);
    out[k] = v;
  }
  return out;
}

export function normalizeSlotPath(p: string): string { return path.normalize(p); }
