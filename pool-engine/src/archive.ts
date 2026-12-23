/**
 * 改动存档（PRD「改动存档」）与虚拟入口链接。
 */
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { archiveStamp, createArchiveDir, toRelativePatch } from "../shared/svn-archive";
import { parseStatusItems } from "../shared/svn-status";
import { branchDirName, type PoolPaths } from "./state";
import { svn, svnStatus, type StatusSummary, type SvnCtx } from "./svn";

export { archiveStamp, toRelativePatch };

export type ArchiveResult = {
  /** 存档目录；没有改动时为空。 */
  dir?: string;
  versioned: number;
  unversioned: number;
  /** 需要人处理的问题；有值时什么都没动，槽位应标为 blocked。 */
  blocked?: string;
};

/** 池里某个分支的存档根：`patches/<分支目录名>`。 */
export function archiveRootFor(paths: PoolPaths, branch: string, copy?: string): string {
  return path.join(paths.patches, branchDirName(branch || "_unknown"), ...(copy ? [copy] : []));
}

/**
 * 1. svn status 收集改动；冲突、树冲突、阻碍、svn 锁 → 不处理，返回 blocked。
 * 2. 受版本控制的改动：svn diff 写 changes.patch，改动过的文件另拷一份到 files/（二进制改动 patch 装不下），再 revert。
 * 3. 未纳管文件：只写清单 unversioned.txt，不删除。
 */
export async function archiveChanges(
  ctx: SvnCtx,
  paths: PoolPaths,
  wc: string,
  branch: string,
  now: Date,
  status?: StatusSummary,
  copy?: string,
): Promise<ArchiveResult> {
  const st = status ?? (await svnStatus(ctx, wc));
  if (st.problems.length > 0) {
    return { versioned: st.versioned.length, unversioned: st.unversioned.length, blocked: st.problems.join("；") };
  }
  if (st.versioned.length === 0 && st.unversioned.length === 0) {
    return { versioned: 0, unversioned: 0 };
  }
  const dir = createArchiveDir(archiveRootFor(paths, branch, copy), now);

  if (st.versioned.length > 0) {
    const diff = await svn(ctx, ["diff", "--internal-diff", wc], { timeoutMs: Math.min(ctx.timeoutMs, 30 * 60_000) });
    writeFileSync(path.join(dir, "changes.patch"), toRelativePatch(diff.stdout, wc), "utf8");
    const copied: string[] = [];
    for (const it of st.versioned) {
      if (it.item !== "modified" && it.item !== "added" && it.item !== "replaced") continue;
      const from = path.join(wc, ...it.path.split("/"));
      try {
        if (!statSync(from).isFile()) continue;
      } catch {
        continue;
      }
      const to = path.join(dir, "files", ...it.path.split("/"));
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(from, to);
      copied.push(it.path);
    }
    writeFileSync(
      path.join(dir, "versioned.txt"),
      `${st.versioned.map((it) => `${it.item.padEnd(9)} ${it.path}`).join("\n")}\n`,
      "utf8",
    );
    await svn(ctx, ["revert", "-R", wc], { wc, timeoutMs: Math.min(ctx.timeoutMs, 30 * 60_000) });
  }
  if (st.unversioned.length > 0) {
    writeFileSync(path.join(dir, "unversioned.txt"), `${st.unversioned.map((it) => it.path).join("\n")}\n`, "utf8");
  }
  writeFileSync(
    path.join(dir, "README.txt"),
    [
      `分支：${branch}`,
      `时间：${now.toISOString()}`,
      `受版本控制的改动 ${st.versioned.length} 项（changes.patch；改动文件原样拷在 files/）`,
      `未纳管文件 ${st.unversioned.length} 项（unversioned.txt，仅清单，文件仍留在工作副本里）`,
      "恢复：在该分支的工作副本根执行 svn patch <本目录>/changes.patch；二进制文件从 files/ 拷回。",
      "",
    ].join("\n"),
    "utf8",
  );
  return { dir, versioned: st.versioned.length, unversioned: st.unversioned.length };
}

/** 槽位易主时移走未纳管内容。留在同一卷只需重命名，不复制大型构建产物，也不随补丁自动过期。 */
export async function detachLocalArtifacts(ctx: SvnCtx, paths: PoolPaths, wc: string, branch: string, now: Date, copy?: string, preserve: (rel: string) => boolean = () => false): Promise<string | undefined> {
  const { stdout } = await svn(ctx, ["status", "--xml", "--no-ignore", wc], { timeoutMs: Math.min(600_000, ctx.timeoutMs) });
  const root = realpathSync(wc);
  const entries = parseStatusItems(stdout);
  const within = (parent: string, child: string) => {
    const rel = path.relative(parent, child);
    return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  const actual = (item: string) => path.resolve(ctx.cwd, item);
  const externals = entries.filter((item) => item.item === "external").map((item) => actual(item.path));
  if (entries.some((item) => !["normal", "none", "external", "unversioned", "ignored"].includes(item.item)
    && externals.some((external) => within(external, actual(item.path))))) {
    throw new Error("SVN 外部工作副本有本地改动，不能安全借调该槽");
  }
  const candidates = [...new Set(entries.filter(({ item }) => item === "unversioned" || item === "ignored")
    .map(({ path: entry }) => actual(entry)).filter((file) => !preserve(path.relative(wc, file))))].sort((a, b) => a.length - b.length);
  const selected: string[] = [];
  for (const file of candidates) {
    const parent = realpathSync(path.dirname(file));
    if (!within(wc, file) || (parent !== root && !within(root, parent))) throw new Error(`不能移动槽外路径：${file}`);
    if (selected.some((dir) => within(dir, file))) continue;
    selected.push(file);
  }
  if (!selected.length) return undefined;
  const vault = mkdtempSync(path.join(path.dirname(wc), ".fi-pool-local-"));
  const listing = selected.map((file) => path.relative(wc, file));
  const archive = createArchiveDir(archiveRootFor(paths, branch, copy), now);
  const manifest = { vault, from: wc, branch, copy, files: listing };
  writeFileSync(path.join(archive, "local-artifacts.json"), JSON.stringify(manifest, null, 2), "utf8");
  writeFileSync(path.join(vault, "origin.json"), JSON.stringify(manifest, null, 2), "utf8");
  for (const file of selected) {
    const dest = path.join(vault, "files", path.relative(wc, file));
    mkdirSync(path.dirname(dest), { recursive: true });
    try { renameSync(file, dest); }
    catch (error) { throw new Error(`未完成本地内容隔离；已移出的文件保存在 ${vault}：${String(error)}`); }
  }
  return vault;
}

/** 链接是否存在（含断链）。 */
export function linkExists(link: string): boolean {
  try {
    lstatSync(link);
    return true;
  } catch {
    return false;
  }
}

export function isLink(link: string): boolean {
  try {
    return lstatSync(link).isSymbolicLink() || (process.platform === "win32" && isJunction(link));
  } catch {
    return false;
  }
}

function isJunction(link: string): boolean {
  try {
    readlinkSync(link);
    return true;
  } catch {
    return false;
  }
}

export function linkTarget(link: string): string | undefined {
  try {
    return path.resolve(path.dirname(link), readlinkSync(link));
  } catch {
    return undefined;
  }
}

/** 删除链接本身，绝不递归进目标目录；不是链接时报错。 */
export function removeLink(link: string): void {
  if (!linkExists(link)) return;
  if (!isLink(link)) throw new Error(`${link} 不是链接，池子不删除它`);
  try {
    unlinkSync(link);
  } catch (error) {
    if (process.platform !== "win32") throw error;
    // Windows 上目录链接有时只能当目录删；不加 recursive，删不到目标内容
    rmSync(link, { force: true });
  }
}

/** 建 `work/<名称>` → 槽位；Windows 用 junction（不需要管理员权限），其他平台用符号链接。 */
export function createLink(target: string, link: string): void {
  if (linkExists(link)) {
    if (isLink(link) && samePath(linkTarget(link), target)) return;
    removeLink(link);
  }
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(path.resolve(target), link, process.platform === "win32" ? "junction" : "dir");
}

export function samePath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string): string => {
    const r = path.resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}
