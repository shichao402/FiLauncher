/**
 * 池核心流程，规格见 docs/pool-v2.md。
 * 配置即事实、目标分支唯一权威、槽位不够明确失败；无跨度估算、无确认、无保留现场。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../shared/cli";
import { listMaintenanceOccupants, prepareExclusiveAccess } from "../shared/occupants";
import { appendLog } from "../shared/svn-run";
import { displayTime } from "../shared/time";
import type { ToolRunContext } from "../shared/types";
import { archiveRootFor, createLink, isLink, linkExists, linkTarget, removeLink, samePath } from "./archive";
import { assertNoPreservedCollision, converge, presentPreserved, PreservedCollision } from "./cleanup";
import { branchFromUrl, branchUrl, hasSlotLimit, isBranchName, isTtl, leaseUntil, loadConfig, sameUrl, type PoolConfig } from "./config";
import {
  appendHistory,
  branchDirName,
  ensureLayout,
  isHeld,
  isIdle,
  isInterrupted,
  isProject,
  laterLease,
  leaseActive,
  LINK_NAME_ERROR,
  mutate,
  pidAlive,
  poolPaths,
  readState,
  slotDir,
  slotLink,
  slotLinkName,
  validLinkName,
  workLink,
  type Hold,
  type HoldMode,
  type Lease,
  type PoolPaths,
  type PoolState,
  type Slot,
  type SlotOp,
  type VhdxSlotMeta,
} from "./state";
import { applySparse, Cancelled, hasLocalOnlyContents, sparseCheckout, svn, svnBusy, svnInfo, svnStatus, type SvnCtx } from "./svn";
import { matchingSlot, pegUrl, rankPlacement, sameCopy, targetsCopy, taskHoldId, type Destination, type PlacementOption, type PlacementPlan } from "./placement";
import { describeSparse, FULL_SPARSE, isFullCheckout } from "./sparse";
// 池引擎不再据 pool.toml 决定工作副本结构：默认完整检出、不备份、不原地保留。
// 具体结构由池配置的 prepareTool 或通用 svn-workcopy.mjs 参数决定。
const EMPTY_BACKUP = { directories: [], patterns: [], preserveDirectories: [] };
import { assertStorageParent, checkCreationSpace, minFreeFor } from "./storage";

export type Pool = {
  root: string;
  paths: PoolPaths;
  config: PoolConfig;
  ctx: ToolRunContext;
  now: () => Date;
  maintenance?: boolean;
  passive?: boolean;
};

export function openPool(ctx: ToolRunContext, now: () => Date = () => new Date()): Pool {
  const root = path.resolve(ctx.cwd);
  const config = loadConfig(root);
  const paths = poolPaths(root);
  ensureLayout(paths);
  return { root, paths, config, ctx, now };
}

function svnCtx(pool: Pool): SvnCtx {
  return { ...pool.ctx, cwd: pool.root };
}

function stage(pool: Pool, message: string): void {
  pool.ctx.onProgress?.(message, null);
  appendLog(pool.ctx.logFile, `[workingCopyPool] ${message}`);
}

export function timeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function fmtTime(iso: string | undefined): string {
  if (!iso) return "";
  if (iso === "forever") return "永久";
  return displayTime(iso, timeZone()).slice(5, 16);
}

export function describeLease(lease: Lease | null | undefined, now: Date): string {
  if (!leaseActive(lease, now)) return "";
  const until = lease!.until === "forever" ? "永久" : `到 ${fmtTime(lease!.until)}`;
  return `${until}${lease!.tag ? `（${lease!.tag}）` : ""}`;
}

// ---------------------------------------------------------------- 结构化状态

export type SlotView = {
  id: string;
  branch: string;
  copy?: string | null;
  linkName?: string | null;
  url: string;
  revision: number | null;
  state: "occupied" | "held" | "idle" | "switching" | "retiring" | "interrupted";
  phase: Slot["phase"];
  lease: Lease | null;
  lastUsed: string | null;
  path: string;
  link: string | null;
  target: string | null;
  holds: Array<{ id: string } & Hold>;
  variables: Record<string, string>;
  vhdx: VhdxSlotMeta | null;
};

export function slotState(slot: Slot, now: Date): SlotView["state"] {
  if (slot.op && !pidAlive(slot.op.pid)) return "interrupted";
  if (slot.phase === "switching") return "switching";
  if (slot.phase === "retiring") return "retiring";
  if (isHeld(slot)) return "held";
  if (leaseActive(slot.lease, now)) return "occupied";
  return "idle";
}

function isHoldExpired(hold: Hold, now: Date): boolean {
  if (!hold.expiresAt) return false;
  const ts = Date.parse(hold.expiresAt);
  return Number.isFinite(ts) && ts <= now.getTime();
}

export function holdList(slot: Slot, now?: Date): SlotView["holds"] {
  return Object.entries(slot.holds ?? {})
    .filter(([, hold]) => !now || !isHoldExpired(hold, now))
    .map(([id, hold]) => ({ id, ...hold }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/**
 * 死属主/过期租约清扫：带 expiresAt 且已过期、或带 pid 且属主进程已退出时自动回收；无 pid 无 expiresAt 的未知旧格式一并清理。
 * 持久独占保护（filauncher-pin:* / filauncher-task:*）与 Launcher 长期会话保护（filauncher:<id>，不含 run:/op:/schedule: 临时前缀且不绑定 pid/expiresAt）
 * 由显式解除/收工或 Launcher 占用跟踪宽限期解除，退出/重启 Launcher 时必须保留。
 * 由 holdSlot / reconcile / gc 在锁内调用；unhold 只是快路径，不再是正确性依赖。
 */
function isPersistentSessionHold(id: string, hold: Hold): boolean {
  if (id.startsWith("filauncher-task:") || id.startsWith("filauncher-pin:")) return true;
  if (hold.pid || hold.expiresAt) return false;
  return id.startsWith("filauncher:")
    && !id.startsWith("filauncher:run:")
    && !id.startsWith("filauncher:op:")
    && !id.startsWith("filauncher:schedule:");
}

export function dropDeadHolds(state: PoolState, note = "", now: Date = new Date()): string[] {
  const removed: string[] = [];
  for (const slot of state.slots) {
    if (!slot.holds) continue;
    const kept: Record<string, Hold> = {};
    for (const [id, hold] of Object.entries(slot.holds)) {
      if (isPersistentSessionHold(id, hold)) { kept[id] = hold; continue; }
      if (isHoldExpired(hold, now)) {
        removed.push(`${slot.id} 的 ${id}${note ? `（${note}）` : ""}：租约已过期`);
        continue;
      }
      if (hold.pid) {
        if (pidAlive(hold.pid)) kept[id] = hold;
        else removed.push(`${slot.id} 的 ${id}${note ? `（${note}）` : ""}：属主已退出`);
      } else if (hold.expiresAt) {
        kept[id] = hold;
      } else {
        removed.push(`${slot.id} 的 ${id}${note ? `（${note}）` : ""}：属主已退出`);
      }
    }
    slot.holds = Object.keys(kept).length ? kept : undefined;
  }
  return removed;
}

export function holdNames(slot: Pick<Slot, "holds"> | SlotView): string {
  const list = Array.isArray(slot.holds) ? slot.holds : holdList(slot as Slot);
  return list.map((h) => (h.label ? `${h.label}（${h.id}）` : h.id)).join("、");
}

export function viewSlots(pool: Pool, state: PoolState): SlotView[] {
  const now = pool.now();
  return state.slots.map((slot) => ({
    id: slot.id,
    branch: slot.branch,
    copy: slot.copy ?? null,
    linkName: slot.linkName ?? null,
    url: slot.url ?? "",
    revision: typeof slot.revision === "number" ? slot.revision : null,
    state: slotState(slot, now),
    phase: slot.phase,
    lease: leaseActive(slot.lease, now) ? slot.lease! : null,
    lastUsed: slot.lastUsed ?? null,
    path: slotDir(pool.paths, slot),
    link: slot.branch ? slotLink(pool.paths, slot) : null,
    target: slot.op?.target ?? null,
    holds: holdList(slot, now),
    variables: { ...(slot.variables ?? {}) },
    vhdx: slot.vhdx ? { ...slot.vhdx } : null,
  }));
}

export type RetiredSlotView = {
  id: string;
  path: string;
  branch: string;
  removedAt: string;
  status: "kept" | "purging" | "failed";
  exists: boolean;
  lastError: string | null;
  vhdx: VhdxSlotMeta | null;
};

export function viewRetired(state: PoolState): RetiredSlotView[] {
  return (state.retired ?? []).map((item) => {
    const purgingAlive = item.status === "purging" && pidAlive(item.purgePid);
    const status = item.status === "purging" && !purgingAlive ? "failed" : item.status;
    const lastError = item.status === "purging" && !purgingAlive
      ? (item.lastError || "上次后台清理已中断，可继续清理")
      : (item.lastError ?? null);
    return {
      id: item.id,
      path: item.path,
      branch: item.branch || "",
      removedAt: item.removedAt,
      status,
      exists: existsSync(item.path),
      lastError,
      vhdx: item.vhdx ? { ...item.vhdx } : null,
    };
  });
}

export type PoolView = { root: string; maxSlots: number | null; projects: string[]; tags: string[]; storage: PoolConfig["storage"]; vhdx: PoolConfig["vhdx"] | null; autoExpand: PoolConfig["autoExpand"] | null; variables: Record<string, string>; slots: SlotView[]; retired: RetiredSlotView[] };

export function poolView(pool: Pool, state: PoolState): PoolView {
  return { root: pool.root, maxSlots: pool.config.maxSlots ?? null, projects: pool.config.projects, tags: pool.config.tags, storage: pool.config.storage,
    vhdx: pool.config.vhdx ?? null, autoExpand: pool.config.autoExpand ?? null, variables: { ...pool.config.variables }, slots: viewSlots(pool, state), retired: viewRetired(state) };
}

const STATE_TEXT: Record<SlotView["state"], string> = {
  occupied: "占用",
  held: "保护中",
  idle: "空闲",
  switching: "切换中",
  retiring: "删除中",
  interrupted: "中断待恢复",
};

export function describeSlot(view: SlotView, now: Date): string {
  const parts = [`${view.id} ${view.branch || "(未定)"}`, STATE_TEXT[view.state]];
  if (view.holds.length) parts.push(`持有者 ${holdNames(view)}`);
  if (view.lease) parts.push(`租约${describeLease(view.lease, now)}`);
  if (view.target && (view.state === "switching" || view.state === "interrupted")) parts.push(`→ ${view.target}`);
  if (view.lastUsed) parts.push(`最后使用 ${fmtTime(view.lastUsed)}`);
  return parts.join("，");
}

// ---------------------------------------------------------------- 释放占用

async function releaseSlotOccupants(pool: Pool, wc: string): Promise<string | undefined> {
  if (pool.maintenance || pool.passive || process.platform !== "win32" || !existsSync(wc)) return undefined;
  stage(pool, `释放 ${path.basename(wc)} 的占用`);
  const prepared = await prepareExclusiveAccess({ target: wc, abortSignal: pool.ctx.abortSignal, includeUnityByName: false });
  if (prepared.remaining.length > 0) throw new Error(`无法释放占用：${prepared.remaining.map((o) => `${o.name}(${o.pid})`).join(", ")}，请先关闭后再试`);
  return prepared.closed.length ? `已关闭 ${prepared.closed.map((o) => `${o.name}(${o.pid})`).join(", ")}` : undefined;
}

async function dropLink(pool: Pool, link: string, wc: string, notes: string[]): Promise<void> {
  try {
    removeLink(link);
  } catch (error) {
    if (pool.maintenance || pool.passive || process.platform !== "win32") throw error;
    const released = await releaseSlotOccupants(pool, wc);
    if (released) notes.push(released);
    removeLink(link);
  }
}

class MaintenanceBusy extends Error {}

async function assertMaintenanceIdle(pool: Pool, slot: Slot, wc: string): Promise<void> {
  if ((!pool.maintenance && !pool.passive) || !existsSync(wc)) return;
  const signal = pool.ctx.abortSignal;
  try {
    if (process.platform === "win32") {
      const app = await listMaintenanceOccupants(wc, slot.branch ? (slotLink(pool.paths, slot) ?? "") : "", signal);
      if (app.length) throw new MaintenanceBusy(`${slot.id} 有进程占用：${app.map((o) => `${o.name}(${o.pid})`).join("、")}`);
    } else if (await svnBusy(wc, signal)) throw new MaintenanceBusy(`${slot.id} 有 SVN 进程占用`);
  } catch (error) {
    if (signal.aborted) throw new Cancelled("已取消");
    if (error instanceof MaintenanceBusy) throw error;
    throw new MaintenanceBusy(`${slot.id} 无法确认进程占用：${error instanceof Error ? error.message : String(error)}`);
  }
}

async function assertMaintenanceCanRetire(pool: Pool, slot: Slot, wc: string): Promise<void> {
  assertNoPreservedForRemoval(pool, slot, wc);
  if ((!pool.maintenance && !slot.copy) || !existsSync(wc)) return;
  const hasLocal = existsSync(path.join(wc, ".svn")) ? await hasLocalOnlyContents(svnCtx(pool), wc) : readdirSync(wc).length > 0;
  if (hasLocal) throw new MaintenanceBusy(`${slot.id} 含未纳管内容，不删除`);
}

function assertNoPreservedForRemoval(pool: Pool, slot: Slot, wc: string): void {
  const keep = presentPreserved(wc, EMPTY_BACKUP);
  if (keep.length) throw new MaintenanceBusy(`${slot.id} 含原地保留目录 ${keep.join("、")}，请先手动迁走再回收`);
}

function restoreLink(pool: Pool, slot: Slot): void {
  const link = slot.branch ? slotLink(pool.paths, slot) : null;
  if (!link) return;
  try {
    createLink(slotDir(pool.paths, slot), link);
  } catch (error) {
    appendLog(pool.ctx.logFile, `[workingCopyPool] 恢复链接失败 ${slotLinkName(slot)}: ${String(error)}`);
  }
}

function findSlot(state: PoolState, id: string): Slot {
  const slot = state.slots.find((s) => s.id === id);
  if (!slot) throw new Error(`槽位 ${id} 不在状态文件里（被其他进程删了？）`);
  return slot;
}

function ourOp(slot: Slot): boolean {
  return slot.op?.pid === process.pid;
}

// ---------------------------------------------------------------- 中断恢复

export async function recover(pool: Pool): Promise<string[]> {
  const claimed = await mutate(pool.paths, (state) => {
    const out: Array<{ id: string; op: SlotOp; branch: string }> = [];
    for (const slot of state.slots) {
      if (!isInterrupted(slot) || (pool.maintenance && (isHeld(slot) || leaseActive(slot.lease, pool.now())))) continue;
      out.push({ id: slot.id, op: { ...slot.op! }, branch: slot.branch });
      slot.op = { ...slot.op!, pid: process.pid, at: pool.now().toISOString() };
    }
    return out;
  });
  const notes: string[] = [];
  for (const item of claimed) {
    try {
      notes.push(await recoverSlot(pool, item.id, item.op, item.branch));
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      if (error instanceof MaintenanceBusy) {
        await mutate(pool.paths, (state) => {
          const slot = state.slots.find((s) => s.id === item.id);
          if (slot && ourOp(slot)) slot.op = item.op;
        });
        notes.push(`跳过中断恢复：${error.message}`);
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      await mutate(pool.paths, (state) => {
        const slot = state.slots.find((s) => s.id === item.id);
        if (slot && ourOp(slot)) slot.op = undefined;
      });
      notes.push(`${item.id} 中断恢复失败：${message}`);
    }
  }
  notes.push(...await reconcile(pool));
  return notes;
}

async function recoverSlot(pool: Pool, id: string, op: SlotOp, branch: string): Promise<string> {
  const slot = findSlot(readState(pool.paths), id);
  const wc = slotDir(pool.paths, slot);
  assertStorageParent(wc);
  if (op.kind === "create" && !op.created && existsSync(wc)) throw new Error(`新建目录所有权未确认：${wc}`);
  const sctx = svnCtx(pool);
  const removeSlot = async (why: string): Promise<string> => {
    assertNoPreservedForRemoval(pool, slot, wc);
    if (existsSync(wc)) rmSync(wc, { recursive: true, force: true, maxRetries: 3 });
    await mutate(pool.paths, (state) => {
      state.slots = state.slots.filter((s) => s.id !== id);
    });
    return `${id} ${why}，已删除槽位`;
  };
  await assertMaintenanceIdle(pool, slot, wc);
  if (op.kind === "delete") {
    await assertMaintenanceCanRetire(pool, slot, wc);
    return removeSlot("删除中断");
  }
  if (!existsSync(path.join(wc, ".svn"))) return removeSlot(op.kind === "create" ? "新建中断" : "工作副本缺失");
  if (await svnBusy(wc, pool.ctx.abortSignal)) {
    await mutate(pool.paths, (state) => {
      const current = state.slots.find((s) => s.id === id);
      if (current && ourOp(current)) current.op = op;
    });
    return `${id} 有 svn 进程正在操作，暂不恢复`;
  }
  let info = await svnInfo(sctx, wc);
  const st0 = info ? await svnStatus(sctx, wc).catch(() => undefined) : undefined;
  if (!info || !st0 || st0.wcLocked) {
    stage(pool, `${id} svn cleanup`);
    await svn(sctx, ["cleanup", wc], { allowFail: true });
    info = await svnInfo(sctx, wc);
  }
  if (!info) {
    if (op.kind === "create") return removeSlot("新建中断");
    throw new Error("读不出 svn info");
  }
  const st = await svnStatus(sctx, wc);
  const actual = branchFromUrl(pool.config, info.url) ?? "";
  const target = op.kind === "create" || op.kind === "switch" ? op.target : branch;
  const complete = Boolean(target) && sameUrl(info.url, branchUrl(pool.config, target!)) && !st.incomplete && !st.wcLocked;
  if (complete && op.kind === "create" && !isFullCheckout(FULL_SPARSE)) await applySparse(sctx, wc, FULL_SPARSE);
  const done = await mutate(pool.paths, (state) => {
    const current = findSlot(state, id);
    if (!ourOp(current)) return false;
    current.url = info!.url;
    current.revision = info!.revision;
    current.branch = complete ? target! : st.incomplete ? "" : actual;
    if (complete && (op.kind === "create" || op.kind === "switch")) {
      current.copy = op.copy;
      current.linkName = op.linkName;
    }
    current.phase = "ready";
    current.op = undefined;
    return true;
  });
  if (!done) return `${id} 已被其他进程接手`;
  const fresh = findSlot(readState(pool.paths), id);
  if (fresh.branch) restoreLink(pool, fresh);
  return complete ? `${id} 中断前已完成 ${target}，已补建入口` : `${id} 中断时未完成，下次占用时重新切换`;
}

// ---------------------------------------------------------------- 校正池外改动

function missingDir(wc: string): boolean {
  try {
    lstatSync(wc);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function reconcile(pool: Pool): Promise<string[]> {
  const notes: string[] = [];
  notes.push(...await mutate(pool.paths, (state) => dropDeadHolds(state, "", pool.now())));
  const sctx = svnCtx(pool);
  const list = readState(pool.paths).slots.filter((s) => s.phase === "ready" && !s.op);
  for (const seen of list) {
    const wc = slotDir(pool.paths, seen);
    const name = `${seen.id} ${seen.branch || "(未定)"}`;
    const same = (slot: Slot | undefined): slot is Slot => Boolean(slot) && slot!.phase === "ready" && !slot!.op && slot!.branch === seen.branch && slot!.copy === seen.copy && slot!.url === seen.url;
    try {
      assertStorageParent(wc);
    } catch (error) {
      notes.push(`${name}：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (missingDir(wc)) {
      const result = await mutate(pool.paths, (state) => {
        const slot = state.slots.find((s) => s.id === seen.id);
        if (!same(slot)) return "";
        if (isHeld(slot)) return `${name}：目录不存在，仍受保护`;
        state.slots = state.slots.filter((s) => s.id !== seen.id);
        return `${name}：目录已不存在，已移除槽位记录`;
      });
      if (result) notes.push(result);
      continue;
    }
    if (!seen.branch || !existsSync(path.join(wc, ".svn"))) continue;
    let info: Awaited<ReturnType<typeof svnInfo>>;
    try {
      info = await svnInfo(sctx, wc);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      info = undefined;
    }
    if (!info) continue;
    if (sameUrl(info.url, seen.url) || sameUrl(info.url, branchUrl(pool.config, seen.branch))) {
      if (typeof info.revision === "number" && info.revision !== seen.revision) {
        await mutate(pool.paths, (state) => {
          const slot = state.slots.find((s) => s.id === seen.id);
          if (!same(slot)) return;
          slot.revision = info!.revision;
        });
      }
      continue;
    }
    const url = info.url;
    const actual = branchFromUrl(pool.config, url) ?? "";
    let st: Awaited<ReturnType<typeof svnStatus>> | undefined;
    try {
      st = await svnStatus(sctx, wc);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      st = undefined;
    }
    const incomplete = !st || st.incomplete || st.wcLocked;
    // 未固定自定义入口名时，池外切离原分支应移除旧 work/<旧分支> 入口；固定了自定义入口名的则留在原入口。
    if (!seen.linkName) {
      const oldLink = slotLink(pool.paths, seen);
      if (oldLink) {
        try {
          if (linkExists(oldLink) && samePath(linkTarget(oldLink), wc)) removeLink(oldLink);
        } catch (error) {
          notes.push(`${seen.id}：删除旧入口失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const result = await mutate(pool.paths, (state) => {
      const slot = state.slots.find((s) => s.id === seen.id);
      if (!same(slot)) return "";
      const other = actual ? state.slots.find((s) => s.id !== seen.id && (sameCopy(s, actual, seen.copy) || targetsCopy(s, actual, seen.copy))) : undefined;
      slot.url = url;
      slot.revision = info!.revision;
      if (incomplete) {
        slot.branch = "";
        slot.lease = null;
        return `${name}：工作副本未完成（incomplete/wc-lock），已记为未定等待重新准备`;
      }
      if (other) {
        slot.branch = "";
        return `${name}：被池外切换到 ${actual}，与 ${other.id} 重复，记为未定`;
      }
      slot.branch = actual;
      return `${name}：被池外切换到 ${actual || url}，已按实际记录`;
    });
    if (result) notes.push(result);
  }
  notes.push(...syncLinks(pool));
  return notes;
}

// ---------------------------------------------------------------- acquire

export type AcquireOutcome = { slot: string; branch: string; mode: "hit" | "switch" | "create"; notes: string[] };

type Claim =
  | { kind: "hit"; slot: Slot }
  | { kind: "switch"; slot: Slot }
  | { kind: "create"; slot: Slot }
  | { kind: "busy"; slot: Slot }
  | { kind: "full"; slots: Slot[] };

export function claimSlot(state: PoolState, { branch, copy }: Destination, lease: Lease | null, now: Date, selected: PlacementOption | null, ownerPid: number = process.pid): Claim {
  const existing = matchingSlot(state, { branch, copy });
  if (existing) {
    if (lease) existing.lease = laterLease(leaseActive(existing.lease, now) ? existing.lease : null, lease);
    existing.lastUsed = now.toISOString();
    return { kind: "hit", slot: { ...existing } };
  }
  const moving = state.slots.find((s) => s.op && (targetsCopy(s, branch, copy) || sameCopy(s, branch, copy)) && pidAlive(s.op.pid));
  if (moving) return { kind: "busy", slot: { ...moving } };
  const op = (kind: SlotOp["kind"], from?: string): SlotOp => ({ kind, target: branch, copy, pid: ownerPid, at: now.toISOString(), lease, from });
  if (selected?.mode === "switch") {
    const slot = findSlot(state, selected.slot);
    slot.phase = "switching";
    slot.op = op("switch", slot.branch);
    return { kind: "switch", slot: { ...slot } };
  }
  if (selected?.mode === "create") {
    const slot: Slot = { id: selected.slot, path: selected.path, branch: "", url: "", phase: "switching", lease: null, op: op("create") };
    state.slots.push(slot);
    return { kind: "create", slot: { ...slot } };
  }
  return { kind: "full", slots: state.slots.map((s) => ({ ...s })) };
}

export function describeFull(pool: Pool, slots: Slot[]): string {
  const now = pool.now();
  const lines = viewSlots(pool, { version: 2, slots }).map((v) => `  ${describeSlot(v, now)}`);
  if (hasSlotLimit(pool.config)) {
    return `槽位不够（${slots.length}/${pool.config.maxSlots}），没有可用槽位：\n${lines.join("\n")}\n可以释放一个分支、等租约到期，或移除/调大 pool.toml 的 maxSlots`;
  }
  return `槽位不够（当前 ${slots.length} 个槽位，没有可用空闲槽且存储目录空间不足）：\n${lines.join("\n")}\n可以释放一个分支、等租约到期，或添加存储目录 / 释放磁盘空间`;
}

export async function planPlacement(pool: Pool, target: Destination): Promise<PlacementPlan> {
  return rankPlacement(pool.paths, readState(pool.paths), pool.config, target, pool.now());
}

function pinSlotHold(slot: Slot, wc: string, holdId: string, label: string, at: Date) {
  slot.holds = { ...slot.holds, [holdId]: { at: at.toISOString(), path: wc, label } };
}

function linkKey(name: string): string {
  const dir = branchDirName(name);
  return process.platform === "win32" ? dir.toLowerCase() : dir;
}

function checkLinkCollision(state: PoolState, excludeSlotId: string | undefined, desiredName: string): void {
  if (!desiredName) return;
  const key = linkKey(desiredName);
  const conflict = state.slots.find((s) => {
    if (s.id === excludeSlotId) return false;
    const activeName = s.op?.target
      ? slotLinkName({ branch: s.op.target, copy: s.op.copy, linkName: s.op.linkName })
      : slotLinkName(s);
    return Boolean(activeName) && linkKey(activeName) === key;
  });
  if (conflict) {
    throw new Error(`入口名 ${branchDirName(desiredName)} 已被槽位 ${conflict.id} 占用，请换一个名称`);
  }
}

/** 纯登记：选槽并占槽（写 op/branch/url/lease），不跑 svn、不建目录、不建链接。
 *  op 留在 state.json 里作为「进行中」占位，pid 指向编排层（--owner-pid，长驻 Launcher 进程）；
 *  编排层调工程准备工具跑完 svn 后调 completeSlot 收养清理。
 *  命中已挂分支时直接返回，无需 svn。 */
export type ClaimOutcome = {
  slot: string; branch: string; mode: "hit" | "switch" | "create"; notes: string[];
  path: string; link: string; url: string; ownerPid: number;
};

export async function claimSlotOnly(pool: Pool, branch: string, lease: Lease | null, ownerPid: number,
  options: {
    copy?: string;
    linkName?: string;
    pin?: boolean;
    pinHoldId?: string;
    inplaceSlot?: string;
    revision?: number;
    approvedSlot?: string;
    approvedPath?: string;
  } = {}): Promise<ClaimOutcome> {
  if (!isBranchName(branch)) throw new UsageError(`分支名不合法：${branch}`);
  const cleanLinkName = typeof options.linkName === "string" && options.linkName.trim() ? options.linkName.trim() : undefined;
  if (cleanLinkName !== undefined && !validLinkName(cleanLinkName)) throw new UsageError(`${LINK_NAME_ERROR}：${options.linkName}`);
  const pinHoldId = typeof options.pinHoldId === "string" && options.pinHoldId.trim() ? checkHoldId(options.pinHoldId.trim()) : undefined;
  const expectedUrl = branchUrl(pool.config, branch);
  const copy = options.copy;
  const target: Destination = { branch, copy, revision: options.revision, preserveProjects: pool.maintenance, approvedSlot: options.approvedSlot, approvedPath: options.approvedPath };
  const notes: string[] = [];
  const shouldPin = options.pin !== undefined ? options.pin : Boolean(copy);
  const effectivePinHoldId = shouldPin ? (pinHoldId ?? (copy ? taskHoldId(copy) : undefined)) : undefined;
  const pinLabel = effectivePinHoldId?.startsWith("filauncher-pin:") ? "FiLauncher 固定独占" : "FiLauncher 任务副本";

  for (;;) {
    const now = pool.now();
    let chosen: PlacementPlan | undefined;
    let previousLinkForHit: string | null = null;
    const claim = await mutate(pool.paths, (state) => {
      // 固定独占卡片原地切分支：直接在自身已挂槽位上登记 switch，保留持久锁且不抢其他槽位。
      if (options.inplaceSlot) {
        const own = state.slots.find((s) => s.id === options.inplaceSlot);
        if (!own) throw new Error(`指定原地切换的槽位 ${options.inplaceSlot} 不存在`);
        if (own.op && pidAlive(own.op.pid)) return { kind: "busy" as const, slot: own };
        if (own.phase !== "ready") throw new Error(`槽位 ${own.id} 当前状态未就绪（${own.phase}）`);
        if ((own.copy ?? undefined) !== (copy ?? undefined)) {
          throw new Error(`槽位 ${own.id} 不属于当前卡片实例，已拒绝原地切换`);
        }
        const desiredLinkName = slotLinkName({ branch, copy, linkName: cleanLinkName });
        checkLinkCollision(state, own.id, desiredLinkName);
        if (own.branch === branch) {
          previousLinkForHit = slotLink(pool.paths, own);
          if (options.linkName !== undefined) own.linkName = cleanLinkName;
          if (lease) own.lease = laterLease(leaseActive(own.lease, now) ? own.lease : null, lease);
          own.lastUsed = now.toISOString();
          if (effectivePinHoldId) pinSlotHold(own, slotDir(pool.paths, own), effectivePinHoldId, pinLabel, now);
          return { kind: "hit" as const, slot: { ...own } };
        }
        const fromBranch = own.branch;
        const fromLinkName = own.linkName;
        own.phase = "switching";
        own.op = {
          kind: "switch",
          target: branch,
          copy,
          linkName: cleanLinkName,
          pin: options.pin,
          pinHoldId: effectivePinHoldId,
          pid: ownerPid,
          at: now.toISOString(),
          lease,
          from: fromBranch,
          fromLinkName,
        };
        return { kind: "switch" as const, slot: { ...own } };
      }

      const existing = matchingSlot(state, target);
      const busy = state.slots.find((s) => s.op && (targetsCopy(s, branch, copy) || sameCopy(s, branch, copy)) && pidAlive(s.op.pid));
      if (busy) return { kind: "busy" as const, slot: busy };
      const plan = chosen = rankPlacement(pool.paths, state, pool.config, target, now, new Set<string>());
      if (plan.selected) {
        const desiredLinkName = slotLinkName({ branch, copy, linkName: cleanLinkName });
        checkLinkCollision(state, plan.selected.mode === "create" ? undefined : plan.selected.slot, desiredLinkName);
      }
      const claimed = claimSlot(state, target, lease, now, plan.selected, ownerPid);
      if (claimed.kind === "hit") {
        const hitSlot = findSlot(state, claimed.slot.id);
        previousLinkForHit = slotLink(pool.paths, hitSlot);
        if (options.linkName !== undefined) hitSlot.linkName = cleanLinkName;
        if (effectivePinHoldId) pinSlotHold(hitSlot, slotDir(pool.paths, hitSlot), effectivePinHoldId, pinLabel, now);
        claimed.slot = { ...hitSlot };
      }
      if (existing && claimed.kind !== "hit") return undefined;
      return claimed;
    });
    if (!claim) continue;
    if (claim.kind === "full") throw new Error(`${chosen?.reason ?? describeFull(pool, claim.slots)}${notes.length ? `；${notes.join("；")}` : ""}`);
    if (claim.kind === "busy") throw new Error(`${branch} 正在 ${claim.slot.id} 上被另一个任务处理，稍后再试`);
    if (claim.kind === "hit") {
      const wc = slotDir(pool.paths, claim.slot);
      const nextLink = slotLink(pool.paths, claim.slot);
      if (previousLinkForHit && previousLinkForHit !== nextLink) {
        try {
          if (linkExists(previousLinkForHit) && samePath(linkTarget(previousLinkForHit), wc)) removeLink(previousLinkForHit);
        } catch { /* 旧入口清理失败不阻断命中 */ }
      }
      restoreLink(pool, claim.slot);
      if (lease) appendHistory(pool.paths, { at: now.toISOString(), action: "acquire", branch, slot: claim.slot.id });
      return { slot: claim.slot.id, branch, mode: "hit", notes, path: wc, link: nextLink ?? "", url: expectedUrl, ownerPid };
    }
    const wc = slotDir(pool.paths, claim.slot);
    const previousLink = claim.kind === "switch"
      ? slotLink(pool.paths, { branch: claim.slot.op?.from ?? claim.slot.branch, copy: claim.slot.copy, linkName: claim.slot.op?.fromLinkName ?? claim.slot.linkName })
      : null;
    await mutate(pool.paths, (state) => {
      const slot = findSlot(state, claim.slot.id);
      if (!slot.op || slot.op.pid !== ownerPid) throw new Error(`${claim.slot.id} 登记操作已被其他进程接手`);
      const fromLinkName = slot.op.fromLinkName ?? slot.linkName;
      slot.branch = branch;
      slot.url = expectedUrl;
      slot.copy = copy;
      slot.linkName = cleanLinkName;
      slot.lease = lease;
      slot.op = {
        ...slot.op!,
        target: branch,
        copy,
        linkName: cleanLinkName,
        pin: options.pin,
        pinHoldId: effectivePinHoldId,
        fromLinkName,
        pid: ownerPid,
        at: now.toISOString(),
        prepared: true,
      };
    });
    const nextLink = slotLink(pool.paths, { branch, copy, linkName: cleanLinkName });
    // 槽位切离原分支或入口名变更时，立即拆掉指向该物理目录的旧入口链接，避免悬空误指。
    if (previousLink && previousLink !== nextLink) {
      try {
        if (linkExists(previousLink) && samePath(linkTarget(previousLink), wc)) removeLink(previousLink);
      } catch { /* 旧入口清理失败不阻断登记 */ }
    }
    return { slot: claim.slot.id, branch, mode: claim.kind, notes, path: wc, link: nextLink ?? "", url: expectedUrl, ownerPid };
  }
}

/** 收养登记：工程准备工具跑完 svn 后调用，清 op、就绪、回填 revision、建链接与历史。 */
export async function completeSlot(pool: Pool, slotId: string, revision?: number): Promise<{ slot: string; branch: string; path: string; link: string }> {
  const done = pool.now();
  await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`槽位 ${slotId} 不存在`);
    if (!slot.op || !slot.op.prepared) throw new Error(`${slotId} 没有待完成的登记操作`);
    slot.phase = "ready";
    if (revision !== undefined) slot.revision = revision;
    slot.lastUsed = done.toISOString();
    const shouldPin = slot.op.pin !== undefined ? slot.op.pin : Boolean(slot.copy);
    if (shouldPin) {
      const holdId = slot.op.pinHoldId || (slot.copy ? taskHoldId(slot.copy) : "");
      if (holdId) {
        const label = holdId.startsWith("filauncher-pin:") ? "FiLauncher 固定独占" : "FiLauncher 任务副本";
        pinSlotHold(slot, slotDir(pool.paths, slot), holdId, label, done);
      }
    }
    slot.op = undefined;
  });
  const fresh = findSlot(readState(pool.paths), slotId);
  const wc = slotDir(pool.paths, fresh);
  // 登记收养时建好空目录作为槽位落点；内容由工程准备工具检出填入。
  // 目录存在才能让 reconcile 的 missingDir 不把刚登记的槽位当作已丢失而删除。
  mkdirSync(wc, { recursive: true });
  const link = slotLink(pool.paths, fresh);
  if (link) createLink(wc, link);
  appendHistory(pool.paths, { at: done.toISOString(), action: "prepare", branch: fresh.branch, copy: fresh.copy, slot: slotId });
  return { slot: slotId, branch: fresh.branch, path: wc, link: link ?? "" };
}

/** 放弃登记：工程准备工具失败时回滚 op（保留槽位供下次占用重新登记）。 */
export async function abandonSlot(pool: Pool, slotId: string): Promise<void> {
  const before = readState(pool.paths).slots.find((s) => s.id === slotId);
  if (!before || !before.op?.prepared) return;
  const from = before.op.from;
  const fromLinkName = before.op.fromLinkName;
  const wc = slotDir(pool.paths, before);
  // 若磁盘上工作副本已在中途被切离原分支（例如 switch 跑到一半断流），不能假装它仍是原分支。
  let diskDiverged = false;
  let diskUrl = "";
  let diskRev: number | undefined;
  if (before.op.kind === "switch" && from && existsSync(path.join(wc, ".svn"))) {
    const info = await svnInfo(svnCtx(pool), wc).catch(() => undefined);
    if (info && !sameUrl(info.url, branchUrl(pool.config, from))) {
      diskDiverged = true;
      diskUrl = info.url;
      diskRev = info.revision;
    }
  }
  await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot || !slot.op?.prepared) return;
    const hasPersistentPin = Boolean(slot.holds) && Object.keys(slot.holds!).some((id) => id.startsWith("filauncher-task:") || id.startsWith("filauncher-pin:"));
    if (slot.copy && !hasPersistentPin) slot.copy = undefined;
    slot.lease = null;
    if (diskDiverged) {
      slot.branch = "";
      slot.linkName = undefined;
      slot.url = diskUrl;
      if (diskRev !== undefined) slot.revision = diskRev;
    } else if (slot.op.kind === "create") {
      slot.branch = "";
      slot.linkName = undefined;
      slot.url = "";
    } else if (from) {
      slot.branch = from;
      slot.linkName = fromLinkName;
      slot.url = branchUrl(pool.config, from);
    }
    slot.op = undefined;
    slot.phase = "ready";
  });
  if (diskDiverged && from) {
    const oldLink = slotLink(pool.paths, { branch: from, copy: before.copy, linkName: fromLinkName });
    if (oldLink) {
      try {
        if (linkExists(oldLink) && samePath(linkTarget(oldLink), wc)) removeLink(oldLink);
      } catch { /* 清理旧入口失败不阻断回滚 */ }
    }
  } else if (!diskDiverged && before.op.kind === "switch" && from) {
    const restored = readState(pool.paths).slots.find((s) => s.id === slotId);
    if (restored && restored.branch === from) restoreLink(pool, restored);
  }
}

/** 修改已就绪槽位的稳定入口链接名（work/<linkName>），原子删旧建新。 */
export async function setSlotLink(pool: Pool, branch: string, linkName: string | undefined, copy?: string): Promise<{ slot: string; link: string; linkName: string | null; detail: string }> {
  const cleanLinkName = typeof linkName === "string" && linkName.trim() ? linkName.trim() : undefined;
  if (cleanLinkName !== undefined && !validLinkName(cleanLinkName)) {
    throw new UsageError(`${LINK_NAME_ERROR}：${linkName}`);
  }
  const updated = await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => sameCopy(s, branch, copy));
    if (!slot) throw new Error(`${branch} 不在池里，无法修改入口链接`);
    if (slot.op || slot.phase !== "ready") throw new Error(`${branch}（${slot.id}）未就绪，暂不能修改入口链接`);
    const desired = slotLinkName({ branch: slot.branch, copy: slot.copy, linkName: cleanLinkName });
    checkLinkCollision(state, slot.id, desired);
    const oldLink = slotLink(pool.paths, slot);
    slot.linkName = cleanLinkName;
    const newLink = slotLink(pool.paths, slot);
    return { id: slot.id, wc: slotDir(pool.paths, slot), oldLink, newLink, linkName: slot.linkName ?? null };
  });
  if (updated.oldLink && updated.oldLink !== updated.newLink) {
    try {
      if (linkExists(updated.oldLink) && samePath(linkTarget(updated.oldLink), updated.wc)) removeLink(updated.oldLink);
    } catch (error) {
      throw new Error(`删除旧入口 ${updated.oldLink} 失败（可能有程序正在占用）：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (updated.newLink && existsSync(updated.wc)) {
    createLink(updated.wc, updated.newLink);
  }
  const detail = updated.newLink
    ? `${updated.id} 入口已更新为 ${updated.newLink}`
    : `${updated.id} 已移除入口链接`;
  return { slot: updated.id, link: updated.newLink ?? "", linkName: updated.linkName, detail };
}

export function acquireSummary(outcome: AcquireOutcome): string {
  const mode = { hit: "已在池中", switch: "切换", create: "新建" }[outcome.mode];
  return `${outcome.branch} 就绪（${outcome.slot}，${mode}）`;
}

// ---------------------------------------------------------------- release

export async function releaseBranch(pool: Pool, branch: string, copy?: string): Promise<{ released: boolean; slot?: string; detail: string }> {
  const now = pool.now();
  const result = await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => sameCopy(s, branch, copy));
    if (!slot) return { released: false, detail: `${branch} 不在池里` };
    const held = isHeld(slot) ? `；仍有持有保护（${holdNames(slot)}），槽位不会被切换或回收` : "";
    if (!leaseActive(slot.lease, now)) {
      slot.lease = null;
      return { released: false, slot: slot.id, detail: `${branch}（${slot.id}）没有有效租约${held}` };
    }
    slot.lease = null;
    return { released: true, slot: slot.id, detail: `已释放 ${branch}（${slot.id}），工作副本留在原分支${held}` };
  });
  if (result.released) appendHistory(pool.paths, { at: now.toISOString(), action: "release", branch, slot: result.slot });
  return result;
}

// ---------------------------------------------------------------- hold / unhold

export function checkHoldId(value: unknown): string {
  const id = typeof value === "string" ? value : "";
  if (!id || id !== id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new UsageError(`holdId 不合法：${JSON.stringify(value)}`);
  }
  return id;
}

function realPath(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

export type HoldOutcome = { slot: string; renewed: boolean; holders: number; detail: string };

export async function holdSlot(pool: Pool, branch: string, holdId: string, expectedPath: string, label?: string, ownerPid?: number, copy?: string, ttl?: string, mode?: HoldMode): Promise<HoldOutcome> {
  if (!path.isAbsolute(expectedPath)) throw new UsageError(`expectedPath 必须是绝对路径：${expectedPath}`);
  const cleanTtl = typeof ttl === "string" && ttl.trim() ? ttl.trim() : undefined;
  if (cleanTtl !== undefined && (cleanTtl === "forever" || !isTtl(cleanTtl))) {
    throw new UsageError(`保护租约 ttl 不合法（示例：30m、2h）：${ttl}`);
  }
  if (mode !== undefined && mode !== "exclusive" && mode !== "attach") {
    throw new UsageError(`保护模式 mode 仅支持 exclusive 或 attach：${mode}`);
  }
  const ids = new Set(readState(pool.paths).slots.filter((s) => sameCopy(s, branch, copy)).map((s) => s.id));
  if (ids.size) await reconcile(pool);
  const now = pool.now();
  const expiresAt = cleanTtl ? leaseUntil(cleanTtl, now) : undefined;
  return mutate(pool.paths, (state) => {
    dropDeadHolds(state, `${branch}（${holdId}）`, now);
    const slot = state.slots.find((s) => sameCopy(s, branch, copy));
    if (!slot) throw new Error(`${branch} 不在池里，请先占用（acquire）再保护`);
    if (slot.op || slot.phase !== "ready") throw new Error(`${branch}（${slot.id}）未就绪，不能保护`);
    const wc = slotDir(pool.paths, slot);
    const actual = realPath(wc);
    if (!actual) throw new Error(`${branch}（${slot.id}）的实际目录不存在：${wc}`);
    if (!samePath(actual, realPath(expectedPath) ?? expectedPath)) throw new Error(`${branch} 现在位于 ${slot.id}（${actual}），与调用方确认的 ${expectedPath} 不一致，未加保护`);
    const holds = slot.holds ?? {};
    const renewed = Object.prototype.hasOwnProperty.call(holds, holdId);
    holds[holdId] = {
      at: now.toISOString(),
      path: actual,
      ...(ownerPid ? { pid: ownerPid } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(mode ? { mode } : {}),
      ...(label ? { label } : {}),
    };
    slot.holds = holds;
    slot.lastUsed = now.toISOString();
    return { slot: slot.id, renewed, holders: Object.keys(holds).length,
      detail: `${renewed ? "已刷新" : "已建立"} ${branch}（${slot.id}）的保护 ${holdId}；当前 ${Object.keys(holds).length} 个持有者` };
  });
}

export type UnholdOutcome = { slot?: string; removed: boolean; leaseReleased: boolean; holders: number; detail: string };

export async function unholdSlot(pool: Pool, branch: string, holdId: string, confirmClosed: boolean, releaseLease: boolean, copy?: string, clearLink = false): Promise<UnholdOutcome> {
  if (!confirmClosed) throw new UsageError("解除保护前须确认用到该工作副本的应用已关闭（--confirm-closed）");
  const now = pool.now();
  let removedLinkPath: string | null = null;
  let removedLinkWc = "";
  const result = await mutate(pool.paths, (state): UnholdOutcome => {
    const has = (s: Slot): boolean => Boolean(s.holds) && Object.prototype.hasOwnProperty.call(s.holds, holdId);
    const exact = (s: Slot) => sameCopy(s, branch, copy);
    const slot = state.slots.find((s) => exact(s) && has(s)) ?? state.slots.find((s) => s.copy === copy && has(s)) ?? state.slots.find(exact);
    if (copy && state.slots.some((s) => s.op && pidAlive(s.op.pid) && (exact(s) || targetsCopy(s, branch, copy)))) throw new Error("任务副本有进行中操作，暂不能解除保护");
    if (!slot) return { removed: false, leaseReleased: false, holders: 0, detail: `${branch} 不在池里，无需解除` };
    const label = slot.branch === branch ? branch : `${branch}（现为 ${slot.branch || "未定"}）`;
    const holds = slot.holds ?? {};
    const removed = Object.prototype.hasOwnProperty.call(holds, holdId);
    if (removed) delete holds[holdId];
    slot.holds = Object.keys(holds).length ? holds : undefined;
    const leaseReleased = releaseLease && leaseActive(slot.lease, now);
    if (releaseLease) slot.lease = null;
    if (clearLink && slot.linkName) {
      removedLinkPath = slotLink(pool.paths, slot);
      removedLinkWc = slotDir(pool.paths, slot);
      slot.linkName = undefined;
    }
    const holders = Object.keys(holds).length;
    if (clearLink && holders === 0 && !leaseActive(slot.lease, now) && slot.copy) {
      slot.copy = undefined;
    }
    const parts = [removed ? `已解除 ${label}（${slot.id}）的保护 ${holdId}` : `${label}（${slot.id}）上没有 ${holdId} 的保护`];
    if (releaseLease) parts.push(leaseReleased ? "已释放租约" : "没有有效租约");
    parts.push(holders ? `仍有 ${holders} 个持有者（${holdNames(slot)}），继续受保护` : "槽位已不受保护");
    return { slot: slot.id, removed, leaseReleased, holders, detail: parts.join("；") };
  });
  if (removedLinkPath && removedLinkWc) {
    try {
      if (linkExists(removedLinkPath) && samePath(linkTarget(removedLinkPath), removedLinkWc)) removeLink(removedLinkPath);
    } catch { /* 旧入口清理失败不阻断解除 */ }
  }
  if (result.leaseReleased) appendHistory(pool.paths, { at: now.toISOString(), action: "release", branch, slot: result.slot });
  if (result.slot) await syncSlotRevisionFromDisk(pool, result.slot);
  return result;
}

/** 尽力读取单槽当前磁盘 SVN revision 并回写状态（同分支且 revision 变化时更新），供后续按最接近版本选槽。 */
async function syncSlotRevisionFromDisk(pool: Pool, slotId: string): Promise<void> {
  const seen = readState(pool.paths).slots.find((s) => s.id === slotId);
  if (!seen || seen.phase !== "ready" || seen.op || !seen.branch) return;
  const wc = slotDir(pool.paths, seen);
  if (!existsSync(path.join(wc, ".svn"))) return;
  let info: Awaited<ReturnType<typeof svnInfo>>;
  try {
    info = await svnInfo(svnCtx(pool), wc);
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    return;
  }
  if (!info || typeof info.revision !== "number" || info.revision === seen.revision) return;
  if (!sameUrl(info.url, seen.url) && !sameUrl(info.url, branchUrl(pool.config, seen.branch))) return;
  await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot || slot.phase !== "ready" || slot.op || slot.branch !== seen.branch || slot.copy !== seen.copy) return;
    slot.revision = info!.revision;
  });
}

// ---------------------------------------------------------------- gc

export type GcReport = { recovered: string[]; retired: string[]; pendingShrink: string[]; links: string[]; patches: number; errors: string[] };

export async function gc(pool: Pool): Promise<GcReport> {
  const report: GcReport = { recovered: await recover(pool), retired: [], pendingShrink: [], links: [], patches: 0, errors: [] };
  await shrinkSlots(pool, report);
  report.links = syncLinks(pool);
  report.patches = prunePatches(pool);
  return report;
}

async function shrinkSlots(pool: Pool, report: Pick<GcReport, "retired" | "pendingShrink" | "errors">): Promise<void> {
  if (!hasSlotLimit(pool.config)) return;
  const maxSlots = pool.config.maxSlots;
  const tried = new Set<string>();
  for (;;) {
    const now = pool.now();
    const pick = await mutate(pool.paths, (state) => {
      if (state.slots.length <= maxSlots) return undefined;
      const idle = state.slots
        .filter((s) => isIdle(s, now) && !s.op && !tried.has(s.id) && (!pool.maintenance || !isProject(s, pool.config)))
        .sort((a, b) => Number(isProject(a, pool.config)) - Number(isProject(b, pool.config)) || (a.lastUsed ?? "").localeCompare(b.lastUsed ?? "") || b.id.localeCompare(a.id));
      if (idle.length === 0) return { none: state.slots.length - maxSlots };
      const slot = idle[0];
      slot.phase = "retiring";
      slot.op = { kind: "delete", pid: process.pid, at: now.toISOString(), from: slot.branch };
      return { slot: { ...slot } };
    });
    if (!pick) break;
    if ("none" in pick) {
      report.pendingShrink.push(`还需缩减 ${pick.none} 个槽位，等租约结束或保护解除后再回收`);
      break;
    }
    tried.add(pick.slot.id);
    try {
      report.retired.push(await retireSlot(pool, pick.slot));
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      if (error instanceof MaintenanceBusy) report.pendingShrink.push(error.message);
      else report.errors.push(`${pick.slot.id} 删除失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function retireSlot(pool: Pool, claimed: Slot): Promise<string> {
  const wc = slotDir(pool.paths, claimed);
  const notes: string[] = [];
  const back = async (): Promise<void> => {
    await mutate(pool.paths, (state) => {
      const slot = findSlot(state, claimed.id);
      Object.assign(slot, { phase: "ready", op: undefined });
    });
    restoreLink(pool, findSlot(readState(pool.paths), claimed.id));
  };
  try {
    assertStorageParent(wc);
    await assertMaintenanceIdle(pool, claimed, wc);
    assertNoPreservedForRemoval(pool, claimed, wc);
    await assertMaintenanceCanRetire(pool, claimed, wc);
    const claimedLink = claimed.branch ? slotLink(pool.paths, claimed) : null;
    if (claimedLink) {
      if (linkExists(claimedLink) && samePath(linkTarget(claimedLink), wc)) await dropLink(pool, claimedLink, wc, notes);
    }
    const released = await releaseSlotOccupants(pool, wc);
    if (released) notes.push(released);
    assertNoPreservedForRemoval(pool, claimed, wc);
    stage(pool, `删除槽位 ${claimed.id}`);
    rmSync(wc, { recursive: true, force: true, maxRetries: 3 });
    await mutate(pool.paths, (state) => {
      state.slots = state.slots.filter((s) => s.id !== claimed.id);
    });
    return `已删除 ${claimed.id}（${claimed.branch || "未定"}）${notes.length ? `：${notes.join("；")}` : ""}`;
  } catch (error) {
    await back();
    throw error;
  }
}

export function syncLinks(pool: Pool): string[] {
  const state = readState(pool.paths);
  const notes: string[] = [];
  const wanted = new Map<string, string>();
  for (const slot of state.slots) {
    if (!slot.branch || slot.op || slot.phase !== "ready") continue;
    const rawName = slotLinkName(slot);
    if (!rawName) continue;
    const dir = slotDir(pool.paths, slot);
    if (existsSync(dir)) {
      const name = branchDirName(rawName);
      if (wanted.has(name)) {
        notes.push(`入口名 work/${name} 存在重复槽位，跳过 ${slot.id}`);
        continue;
      }
      wanted.set(name, dir);
    }
  }
  const busyDirs = new Set(state.slots.filter((s) => s.op).map((s) => slotDir(pool.paths, s)));
  if (existsSync(pool.paths.work)) {
    for (const name of readdirSync(pool.paths.work)) {
      const link = path.join(pool.paths.work, name);
      if (!isLink(link)) continue;
      const target = linkTarget(link);
      const want = wanted.get(name);
      if (want && samePath(target, want)) continue;
      if (!want && target && [...busyDirs].some((d) => samePath(d, target))) continue;
      try {
        removeLink(link);
        notes.push(`删除失效入口 work/${name}`);
      } catch (error) {
        notes.push(`删除入口 work/${name} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  for (const [name, dir] of wanted) {
    const link = path.join(pool.paths.work, name);
    if (isLink(link) && samePath(linkTarget(link), dir)) continue;
    if (!existsSync(dir)) continue;
    try {
      createLink(dir, link);
      notes.push(`补建入口 work/${name}`);
    } catch (error) {
      notes.push(`补建入口 work/${name} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 清理旧版 branch/ 下指向池槽位（含 retired）的 junction 链接；非链接的真实子目录原样保留。
  const legacyBranch = path.join(pool.paths.root, "branch");
  if (existsSync(legacyBranch) && !isLink(legacyBranch)) {
    const knownSlotDirs = [
      ...state.slots.map((s) => slotDir(pool.paths, s)),
      ...(state.retired ?? []).map((r) => slotDir(pool.paths, r)),
    ];
    try {
      for (const name of readdirSync(legacyBranch)) {
        const entryPath = path.join(legacyBranch, name);
        if (!isLink(entryPath)) continue;
        const target = linkTarget(entryPath);
        if (!target || knownSlotDirs.some((d) => samePath(d, target))) {
          try {
            removeLink(entryPath);
            notes.push(`清理旧入口 branch/${name}`);
          } catch (error) {
            notes.push(`清理旧入口 branch/${name} 失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (readdirSync(legacyBranch).length === 0) {
        try {
          rmdirSync(legacyBranch);
        } catch { /* 目录非空或被占用时忽略 */ }
      }
    } catch (error) {
      notes.push(`扫描旧入口目录 branch 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return notes;
}

export function prunePatches(pool: Pool): number {
  const cutoff = pool.now().getTime() - pool.config.patchRetentionDays * 86_400_000;
  let removed = 0;
  if (!existsSync(pool.paths.patches)) return 0;
  const prune = (dir: string, allowCopy: boolean) => {
    try {
      const folder = lstatSync(dir);
      if (!folder.isDirectory() || folder.isSymbolicLink()) return;
      for (const name of readdirSync(dir)) {
        const entry = path.join(dir, name);
        if (/^\d{8}-\d{6}(?:_\d+)?$/.test(name)) {
          const stat = lstatSync(entry);
          if (stat.isDirectory() && !stat.isSymbolicLink() && stat.mtimeMs < cutoff) {
            rmSync(entry, { recursive: true, force: true });
            removed += 1;
          }
        } else if (allowCopy && /^[a-z0-9]{8,32}$/.test(name)) prune(entry, false);
      }
      if (!readdirSync(dir).length) rmdirSync(dir);
    } catch { /* skipped */ }
  };
  for (const branch of readdirSync(pool.paths.patches)) prune(path.join(pool.paths.patches, branch), true);
  return removed;
}

// ---------------------------------------------------------------- refresh

// ---------------------------------------------------------------- acquire 参数

export function resolveLease(pool: Pool, ttl: unknown, tag: unknown): Lease {
  const value = typeof ttl === "string" && ttl.trim() ? ttl.trim() : pool.config.defaultTtl;
  const lease: Lease = { until: leaseUntil(value, pool.now()) };
  if (typeof tag === "string" && tag.trim()) lease.tag = tag.trim();
  return lease;
}
