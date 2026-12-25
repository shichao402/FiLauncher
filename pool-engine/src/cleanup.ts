/**
 * 单向收敛的清理：规格见 docs/pool-v2.md。
 * 备份命中 backup.directories × backup.patterns 的改动，还原或丢弃其余全部改动，冲突以切换目标为准。
 * 不保留现场、不标阻塞；原地保留目录整体不动。
 */
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createArchiveDir } from "../shared/svn-archive";
import { relativeTo, type StatusItem } from "../shared/svn-status";
import { archiveRootFor, samePath } from "./archive";
import { backupMatcher, preserveAncestorMatcher, preserveMatcher, type BackupPolicy } from "./cleanup-policy";
import type { PoolPaths, Slot } from "./state";
import { Cancelled, svn, svnBusy, svnStatusItems, type SvnCtx } from "./svn";

export class PreservedCollision extends Error {}

export type CleanupEntry = { path: string; state: string; file?: boolean };
export type CleanupInventory = { preserve: string[]; backup: CleanupEntry[]; discard: CleanupEntry[] };

function cancelled(ctx: SvnCtx) {
  if (ctx.abortSignal.aborted) throw new Cancelled("已取消");
}

function relative(wc: string, raw: string, cwd: string): string {
  const rel = relativeTo(wc, raw, cwd);
  if (rel === ".") return rel;
  if (!rel || /[:\x00-\x1f]/.test(rel) || rel.split("/").some((piece) => !piece || piece === "." || piece === ".." || piece.toLowerCase() === ".svn")) {
    throw new Error(`SVN 返回了不安全的槽位路径：${raw}`);
  }
  return rel;
}

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }

/** 不穿过目录链接；只有删除链接本身时允许叶子是链接。 */
function inside(wc: string, rel: string, allowLeafLink = false) {
  let current = wc;
  let stat = lstatSync(wc);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync(wc), wc)) throw new Error(`槽位不是独立的物理目录：${wc}`);
  if (rel === ".") return stat;
  const parts = rel.split("/");
  for (const [i, part] of parts.entries()) {
    current = path.join(current, part);
    try { stat = lstatSync(current); }
    catch (error) { if (missing(error)) return undefined; throw error; }
    if (stat.isSymbolicLink() && !(allowLeafLink && i === parts.length - 1)) throw new Error(`不会穿过槽位内的文件或目录链接：${rel}`);
  }
  return stat;
}

export function presentPreserved(wc: string, policy: BackupPolicy): string[] {
  if (!policy.preserveDirectories.length) return [];
  try { inside(wc, "."); }
  catch (error) { if (missing(error)) return []; throw error; }
  const topLevel = policy.preserveDirectories.filter((p) => !p.replace(/\\/g, "/").includes("/"));
  const nested = policy.preserveDirectories.filter((p) => p.replace(/\\/g, "/").includes("/"));
  const found: string[] = [];
  if (topLevel.length) {
    const topMatcher = preserveMatcher({ directories: [], patterns: [], preserveDirectories: topLevel });
    found.push(...readdirSync(wc).filter(topMatcher));
  }
  for (const rel of nested) {
    const normalized = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    try {
      if (inside(wc, normalized)?.isDirectory()) found.push(normalized);
    } catch {
      /* 忽略异常或链接目录 */
    }
  }
  return found;
}

/** 目标版本含与原地保留目录同名的路径时明确失败，不引入固定修订。 */
export async function assertNoPreservedCollision(ctx: SvnCtx, wc: string, url: string, policy: BackupPolicy, revision?: number): Promise<void> {
  const keep = presentPreserved(wc, policy).filter((name) => !name.includes("/"));
  if (!keep.length) return;
  const pinned = revision === undefined ? [] : ["-r", String(revision)];
  const { stdout } = await svn(ctx, ["list", "--xml", "--depth", "immediates", ...pinned, revision === undefined ? `${url}@HEAD` : `${url}@${revision}`]);
  const names = new Set([...stdout.matchAll(/<name>([^<]*)<\/name>/g)].map((m) => decode(m[1]).toLowerCase()));
  const collision = keep.find((name) => names.has(name.toLowerCase()));
  if (collision) throw new PreservedCollision(`目标 SVN 分支包含与原地保留目录同名的路径：${collision}，已停止`);
}

function decode(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

async function changes(ctx: SvnCtx, wc: string): Promise<StatusItem[]> {
  const items = await svnStatusItems(ctx, ["status", "--xml", "--no-ignore", `${wc}@`]);
  return items.map((x) => ({ ...x, path: relative(wc, x.path, ctx.cwd) }));
}

function changed(item: StatusItem) {
  return !["normal", "none"].includes(item.item) || !["normal", "none"].includes(item.props) || item.treeConflicted;
}

const VOLUME_SYSTEM_ROOTS = new Set(["system volume information", "$recycle.bin"]);
function isVolumeSystemRoot(rel: string): boolean {
  const first = rel.split("/")[0]?.toLowerCase() ?? "";
  return VOLUME_SYSTEM_ROOTS.has(first);
}

function localOnly(item: StatusItem) {
  return (item.item === "unversioned" || item.item === "ignored") && item.props === "none" && !item.treeConflicted && !item.switched && !item.locked && !item.wcLocked;
}


function inventory(status: StatusItem[], policy: BackupPolicy, wc: string): CleanupInventory {
  const matcher = backupMatcher(policy);
  const preserveAncestor = preserveAncestorMatcher(policy);
  const keep = presentPreserved(wc, policy);
  const backup = new Map<string, CleanupEntry>();
  const discard: CleanupEntry[] = [];
  const walk = (rel: string, state: string): void => {
    if (matcher.preserve(rel)) return;
    const stat = inside(wc, rel, true);
    if (!stat) return;
    if (stat.isDirectory() && !stat.isSymbolicLink() && (matcher.mayContain(rel) || preserveAncestor(rel))) {
      for (const entry of readdirSync(path.join(wc, rel))) walk(`${rel}/${entry}`, state);
    } else if (matcher.matches(rel) && !stat.isDirectory()) {
      if (stat.isFile()) backup.set(rel, { path: rel, state, file: true });
      else discard.push({ path: rel, state });
    } else discard.push({ path: rel, state });
  };
  for (const item of status) {
    const rel = item.path;
    if (isVolumeSystemRoot(rel)) continue;
    if (item.item === "incomplete" && ["normal", "none"].includes(item.props) && !item.treeConflicted) continue;
    if (!changed(item) || matcher.preserve(rel) || preserveAncestor(rel)) continue;
    const state = item.treeConflicted ? "tree-conflict" : item.props === "conflicted" ? "conflicted" : item.item;
    if (localOnly(item)) walk(rel, state);
    else if (matcher.matches(rel) && !inside(wc, rel)?.isDirectory()) {
      const stat = inside(wc, rel);
      if (stat && !stat.isFile()) discard.push({ path: rel, state });
      else backup.set(rel, { path: rel, state, file: !!stat });
    } else discard.push({ path: rel, state });
  }
  return { preserve: keep, backup: [...backup.values()], discard };
}

function deletionRoots(status: StatusItem[], preserve: (rel: string) => boolean, preserveAncestor: (rel: string) => boolean = () => false): string[] {
  const targets = status.filter((item) => !isVolumeSystemRoot(item.path) && !preserve(item.path) && !preserveAncestor(item.path) && (localOnly(item) || ["added", "replaced"].includes(item.item)))
    .map((item) => item.path).sort((a, b) => a.length - b.length);
  const roots = new Set<string>();
  for (const rel of targets) {
    if (rel === ".") throw new Error("不能将槽位根加入清理清单");
    let parent = path.posix.dirname(rel);
    while (parent !== "." && !roots.has(parent)) parent = path.posix.dirname(parent);
    if (parent !== ".") continue;
    roots.add(rel);
  }
  return [...roots];
}

/** 备份失败不改工作副本；其余改动一律还原或丢弃，不保留现场。 */
export async function converge(
  ctx: SvnCtx,
  paths: PoolPaths,
  wc: string,
  slot: Slot,
  policy: BackupPolicy,
  now: Date,
  out?: { switched?: boolean; incomplete?: boolean },
): Promise<string> {
  cancelled(ctx);
  let status = await changes(ctx, wc);
  let cleanedLock = false;
  if (status.some((item) => item.wcLocked)) {
    if (await svnBusy(wc, ctx.abortSignal)) {
      throw new Error(`工作副本仍有活跃 svn 进程持锁，已停止：${wc}`);
    }
    ctx.onProgress?.("检测到工作副本残留锁，正在自动 svn cleanup 解锁…", null);
    await svn(ctx, ["cleanup", wc], { wc, timeoutMs: Math.min(ctx.timeoutMs, 10 * 60_000) });
    cleanedLock = true;
    status = await changes(ctx, wc);
  }
  if (out) {
    out.switched = status.some((item) => item.switched);
    out.incomplete = status.some((item) => item.item === "incomplete");
  }
  const { preserve, backup, discard } = inventory(status, policy, wc);
  const lockPrefix = cleanedLock ? "已自动清理残留锁；" : "";
  const keepNote = preserve.length ? `；原地保留 ${preserve.join("、")}` : "";
  if (!backup.length && !discard.length) return `${lockPrefix}${keepNote.slice(1)}`.replace(/；$/, "");
  let archive: string | undefined;
  if (backup.length) {
    const root = archiveRootFor(paths, slot.branch, slot.copy);
    for (let p = root; ; p = path.dirname(p)) {
      try {
        const st = lstatSync(p);
        if (!st.isDirectory() || st.isSymbolicLink() || !samePath(realpathSync(p), p)) throw new Error(`备份目录不是独立的物理目录：${p}`);
        break;
      } catch (error) {
        if (!missing(error) || path.dirname(p) === p) throw error;
      }
    }
    archive = createArchiveDir(root, now);
    if (!samePath(realpathSync(archive), archive)) throw new Error(`备份目录经过链接：${archive}`);
    for (const entry of backup) {
      cancelled(ctx);
      if (!entry.file) continue;
      if (!inside(wc, entry.path)?.isFile()) throw new Error(`备份文件消失：${entry.path}`);
      const dest = path.join(archive, "files", entry.path);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(path.join(wc, entry.path), dest, constants.COPYFILE_EXCL);
    }
    writeFileSync(path.join(archive, "backup.pending"), JSON.stringify({ branch: slot.branch, url: slot.url, copy: slot.copy, slot: slot.id, entries: backup }, null, 2));
    renameSync(path.join(archive, "backup.pending"), path.join(archive, "backup.json"));
  }
  cancelled(ctx);
  const versioned = status.filter((item) => changed(item) && !localOnly(item) && !isVolumeSystemRoot(item.path));
  if (versioned.length > 0) {
    const rootChanged = versioned.some((item) => item.path === ".");
    const rawChildren = versioned
      .filter((item) => item.path !== ".")
      .map((item) => item.path)
      .sort((a, b) => a.length - b.length);
    const childRoots = new Set<string>();
    for (const rel of rawChildren) {
      let parent = path.posix.dirname(rel);
      let covered = false;
      while (parent !== ".") {
        if (childRoots.has(parent)) {
          covered = true;
          break;
        }
        parent = path.posix.dirname(parent);
      }
      if (!covered) childRoots.add(rel);
    }
    if (childRoots.size > 0) {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "fi-svn-revert-"));
      const targetsFile = path.join(tmpDir, "targets.txt");
      try {
        const lines = [...childRoots].map((rel) => `${path.join(wc, rel)}@`);
        writeFileSync(targetsFile, lines.join("\n") + "\n", "utf8");
        await svn(ctx, ["revert", "-R", "--targets", targetsFile], { wc });
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }
    if (rootChanged) {
      await svn(ctx, ["revert", "--depth", "empty", `${wc}@`], { wc });
    }
  }
  const preserveFn = preserveMatcher(policy);
  const preserveAncestorFn = preserveAncestorMatcher(policy);
  const afterRevert = await changes(ctx, wc);
  for (const rel of deletionRoots(afterRevert, preserveFn, preserveAncestorFn)) {
    cancelled(ctx);
    const stat = inside(wc, rel, true);
    if (!stat) continue;
    const target = path.join(wc, rel);
    if (stat.isSymbolicLink()) unlinkSync(target);
    else rmSync(target, { recursive: stat.isDirectory(), force: true, maxRetries: 3 });
  }
  return `${lockPrefix}本地改动已收敛：备份 ${backup.length} 项，丢弃 ${discard.length} 项${keepNote}${archive ? `；备份在 ${archive}` : ""}`;
}
