/**
 * 池用到的 svn 操作：统一的子进程调用（支持 stdin 取消协议）、info/status 解析、
 * 稀疏检出与重新排除、落后 revision。所有命令以池根为 cwd、以绝对路径指定槽位，
 * 这样中断恢复时能按命令行认出还在跑的 svn 进程。
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { runCommand, spawnCaptured } from "../shared/exec";
import { listOccupants } from "../shared/occupants";
import { appendLog, cleanupAfterInterrupt, SVN_GRACEFUL_MS, SVN_WC_WRITE, tailLines } from "../shared/svn-run";
import { createUpdateProgress, parseStatusItems, relativeTo, SvnStatusXmlStream, type StatusItem } from "../shared/svn-status";
import type { ToolRunContext } from "../shared/types";
import { isDepth, isFullCheckout, joinRel, SparsePlan, type Depth, type DirDepth, type SparseSpec } from "./sparse";

export class SvnError extends Error {
  constructor(
    message: string,
    readonly output: string,
  ) {
    super(message);
  }
}

export class Cancelled extends Error {}

/** 支持自动 cleanup + 断点续传的 SVN 网络写命令。 */
const SVN_RETRYABLE_CMDS = new Set(["update", "up", "switch", "sw", "checkout", "co"]);
const DEFAULT_RETRY_BACKOFF_MS = [2_000, 5_000, 10_000];
const SKELTA_CONFIG_OPTIONS = [
  "--config-option=servers:global:http-bulk-updates=no",
  "--config-option=servers:global:http-timeout=300",
];

/** 识别可恢复的 SVN HTTP/网络断流错误（如 ra_serf 截断响应体 E120106、连接意外断开、socket 重置/超时）。 */
export function isTransientSvnError(text: string): boolean {
  return /E12010[4568]|E120171|E175002|E175012|E730053|E730054|E730060|truncated HTTP response body|unexpectedly closed the connection|connection reset by peer|connection timed out/i.test(text);
}

/** 工作副本已被占用锁（E155004）：避免写失败兜底逻辑误对其他活跃进程持有的锁执行 cleanup。 */
export function isWcLockedError(text: string): boolean {
  return /E155004|working copy .* locked/i.test(text);
}

export function isAccessDeniedError(text: string): boolean {
  return /E720005|E155009|拒绝访问|Access is denied|being used by another process/i.test(text);
}

/** 为断流重试附加分片传输参数（禁用大包 bulk-updates，避开服务端/代理单条长响应被掐断）。 */
export function withSkeltaFallback(args: string[]): string[] {
  const out = [...args];
  for (const opt of SKELTA_CONFIG_OPTIONS) {
    const key = opt.slice(0, opt.indexOf("=") + 1);
    const hasSame = out.some((a) => a.startsWith(opt.split("=").slice(0, 2).join("=") + "="));
    if (!hasSame && !out.includes(opt) && key) out.push(opt);
  }
  return out;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Cancelled("已取消")); return; }
    const onAbort = () => { clearTimeout(timer); reject(new Cancelled("已取消")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type SvnRunOptions = {
  /** 被中断时对哪个工作副本补跑 cleanup；缺省不 cleanup。 */
  wc?: string;
  allowFail?: boolean;
  timeoutMs?: number;
  /** 进度前缀；给了就按 update 输出计数（输出量大，捕获的 stdout 只留末尾）。 */
  progress?: string;
  /** stdout 逐行回调。输出很大、不需要整份 stdout 时用；给了就只留 stdout 末尾，不完整保留。 */
  onLine?: (line: string) => void;
  /** 网络断流自动 cleanup + 分片续传次数；对 update/switch/checkout 默认 3，传 0 或 false 禁用。 */
  retryTransient?: boolean | number;
  /** 覆盖重试退避毫秒序列（供测试使用）。 */
  retryBackoffMs?: number[];
};

export type SvnCtx = Pick<ToolRunContext, "cwd" | "timeoutMs" | "logFile" | "abortSignal" | "onProgress">;

export async function svn(ctx: SvnCtx, args: string[], options: SvnRunOptions = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (ctx.abortSignal.aborted) throw new Cancelled("已取消");
  const subcmd = args[0] ?? "";
  const maxRetries = options.retryTransient === false || options.retryTransient === 0
    ? 0
    : typeof options.retryTransient === "number"
      ? Math.max(0, Math.floor(options.retryTransient))
      : SVN_RETRYABLE_CMDS.has(subcmd) ? 3 : 0;
  const backoffs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;

  for (let attempt = 0; ; attempt += 1) {
    if (ctx.abortSignal.aborted) throw new Cancelled("已取消");
    const runArgs = attempt === 0 ? args : withSkeltaFallback(args);
    const counter = options.progress
      ? createUpdateProgress({ total: 0, emit: (message, percent) => ctx.onProgress?.(`${options.progress}：${message}`, percent) })
      : undefined;
    const result = await runCommand({
      command: "svn",
      args: [...runArgs, "--non-interactive"],
      cwd: ctx.cwd,
      timeoutMs: options.timeoutMs ?? ctx.timeoutMs,
      logFile: ctx.logFile,
      abortSignal: ctx.abortSignal,
      gracefulMs: SVN_GRACEFUL_MS,
      onStdoutLine: options.onLine ?? counter?.line,
      // info/status/ls/log/diff 都要整份解析：只留末尾会丢掉开头的条目（ls 两千多个分支只剩一半）
      fullStdout: !options.onLine && !counter,
    }).done;
    if (result.cancelled) {
      const note = options.wc && existsSync(path.join(options.wc, ".svn")) ? await cleanupAfterInterrupt(runArgs, { cwd: options.wc, logFile: ctx.logFile }) : "";
      if (result.timedOut && !ctx.abortSignal.aborted) throw new SvnError(`svn ${subcmd} 超时${note}`, result.stderr);
      throw new Cancelled(`已取消${note}`);
    }
    const combined = `${result.stdout}\n${result.stderr}`;
    if (result.code === 0 && !(SVN_WC_WRITE.has(subcmd) && combined.includes("svn: E"))) {
      if (counter) counter.finish();
      return result;
    }
    if (attempt < maxRetries && isTransientSvnError(combined)) {
      const errCode = /E\d{6}/.exec(combined)?.[0] ?? "网络中断";
      if (options.wc && existsSync(path.join(options.wc, ".svn"))) {
        ctx.onProgress?.(`${options.progress || `svn ${subcmd}`}：命中 ${errCode}，正在自动 cleanup 解锁…`, null);
        const clean = await runCommand({
          command: "svn",
          args: ["cleanup", options.wc, "--non-interactive"],
          cwd: ctx.cwd,
          timeoutMs: Math.min(options.timeoutMs ?? ctx.timeoutMs, 5 * 60_000),
          logFile: ctx.logFile,
          abortSignal: ctx.abortSignal,
          gracefulMs: SVN_GRACEFUL_MS,
        }).done;
        if (clean.cancelled) throw new Cancelled("已取消");
        appendLog(ctx.logFile, `[pool-engine] 断流重试前 svn cleanup code=${clean.code}`);
      }
      const nextAttempt = attempt + 1;
      const delay = backoffs[Math.min(attempt, backoffs.length - 1)] ?? 2_000;
      const note = `${options.progress || `svn ${subcmd}`}：网络断流（${errCode}），切换分片传输进行第 ${nextAttempt}/${maxRetries} 次续传`;
      ctx.onProgress?.(note, null);
      appendLog(ctx.logFile, `[pool-engine] ${note}（等待 ${delay}ms）`);
      await sleepAbortable(delay, ctx.abortSignal);
      continue;
    }
    if (options.allowFail) return result;
    // 写命令非零退出（含重试耗尽）且不是他人持锁/文件被占锁时，顺手尝试释放本次遗留的 WC_LOCK，避免污染后续操作。
    let lockNote = "";
    if (
      options.wc
      && existsSync(path.join(options.wc, ".svn"))
      && SVN_WC_WRITE.has(subcmd)
      && !isWcLockedError(combined)
      && !isAccessDeniedError(combined)
    ) {
      lockNote = await cleanupAfterInterrupt(runArgs, { cwd: options.wc, logFile: ctx.logFile });
    }
    const baseMsg = tailLines(result.stderr || result.stdout) || `svn ${subcmd} 退出码 ${result.code}`;
    throw new SvnError(`${baseMsg}${lockNote}`, combined);
  }
}

export function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export type SvnInfoEntry = { path: string; kind: string; revision: number; url: string; depth?: string; lastChangedRev?: number; relativeUrl?: string; repositoryRoot?: string };

export function parseInfoXml(xml: string): SvnInfoEntry[] {
  const out: SvnInfoEntry[] = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const attrs = match[1];
    const body = match[2];
    const attr = (name: string): string | undefined => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];
    const url = /<url>([\s\S]*?)<\/url>/.exec(body)?.[1];
    const relativeUrl = /<relative-url>([\s\S]*?)<\/relative-url>/.exec(body)?.[1];
    const repositoryRoot = /<root>([\s\S]*?)<\/root>/.exec(body)?.[1];
    const commit = /<commit\b[^>]*\brevision="(\d+)"/.exec(body)?.[1];
    out.push({
      path: unescapeXml(attr("path") ?? "").replace(/\\/g, "/"),
      kind: attr("kind") ?? "",
      revision: Number(attr("revision") ?? -1),
      url: unescapeXml(url ?? ""),
      depth: /<depth>([\s\S]*?)<\/depth>/.exec(body)?.[1],
      lastChangedRev: commit ? Number(commit) : undefined,
      ...(relativeUrl ? { relativeUrl: unescapeXml(relativeUrl) } : {}),
      ...(repositoryRoot ? { repositoryRoot: unescapeXml(repositoryRoot) } : {}),
    });
  }
  return out;
}

export async function svnInfo(ctx: SvnCtx, target: string, extra: string[] = []): Promise<SvnInfoEntry | undefined> {
  const result = await svn(ctx, ["info", "--xml", ...extra, target], { allowFail: true, timeoutMs: Math.min(ctx.timeoutMs, 60_000) });
  if (result.code !== 0) return undefined;
  return parseInfoXml(result.stdout)[0];
}

export type { StatusItem } from "../shared/svn-status";
/** 解析已移到 shared/svn-status，保留原名给池内与测试使用。 */
export const parseStatusXml = parseStatusItems;
export const relTo = relativeTo;

export type StatusSummary = {
  /** 受版本控制的改动（修改、添加、删除、替换、丢失、属性改动）。 */
  versioned: StatusItem[];
  unversioned: StatusItem[];
  /** 需要人处理、不能自动存档的问题；空表示可以存档。 */
  problems: string[];
  incomplete: boolean;
  switched: boolean;
  wcLocked: boolean;
};

const VERSIONED_CHANGE = new Set(["modified", "added", "deleted", "replaced", "missing"]);

export function summarizeStatus(items: StatusItem[]): StatusSummary {
  const versioned: StatusItem[] = [];
  const unversioned: StatusItem[] = [];
  const conflicted: string[] = [];
  const tree: string[] = [];
  const obstructed: string[] = [];
  const locks: string[] = [];
  let incomplete = false;
  let switched = false;
  let wcLocked = false;
  for (const it of items) {
    if (it.item === "conflicted" || it.props === "conflicted") conflicted.push(it.path);
    if (it.treeConflicted) tree.push(it.path);
    if (it.item === "obstructed") obstructed.push(it.path);
    if (it.locked) locks.push(it.path);
    if (it.item === "incomplete") incomplete = true;
    if (it.switched) switched = true;
    if (it.wcLocked) wcLocked = true;
    if (it.item === "unversioned") unversioned.push(it);
    else if (VERSIONED_CHANGE.has(it.item) || it.props === "modified") versioned.push(it);
  }
  const list = (xs: string[]): string => xs.slice(0, 5).join("、") + (xs.length > 5 ? ` 等 ${xs.length} 个` : "");
  const problems: string[] = [];
  if (conflicted.length) problems.push(`冲突：${list(conflicted)}`);
  if (tree.length) problems.push(`树冲突：${list(tree)}`);
  if (obstructed.length) problems.push(`路径被阻碍：${list(obstructed)}`);
  if (locks.length) problems.push(`持有 svn 锁：${list(locks)}`);
  return { versioned, unversioned, problems, incomplete, switched, wcLocked };
}

export async function svnStatusItems(
  ctx: SvnCtx,
  args: string[],
  options: Omit<SvnRunOptions, "onLine" | "progress"> = {},
): Promise<StatusItem[]> {
  const stream = new SvnStatusXmlStream();
  await svn(ctx, args, { ...options, onLine: (line) => stream.push(line + "\n") });
  return stream.finish();
}

export async function svnStatus(ctx: SvnCtx, wc: string, timeoutMs?: number): Promise<StatusSummary> {
  const items = await svnStatusItems(ctx, ["status", "--xml", wc], { timeoutMs: timeoutMs ?? Math.min(ctx.timeoutMs, 10 * 60_000) });
  return summarizeStatus(items.map((it) => ({ ...it, path: relTo(wc, it.path, ctx.cwd) })));
}

/** 后台删除整个槽位前，额外检查普通状态命令会隐藏的 ignored 项和独立的外部工作副本。 */
export async function hasLocalOnlyContents(ctx: SvnCtx, wc: string): Promise<boolean> {
  const items = await svnStatusItems(ctx, ["status", "--xml", "--no-ignore", wc], { timeoutMs: Math.min(ctx.timeoutMs, 10 * 60_000) });
  return items.some(({ item }) => ["unversioned", "ignored", "added", "replaced", "external"].includes(item));
}

/** svn 报的工作副本阻碍类错误（未纳管文件挡路、树冲突），切换遇到时把槽位标为 blocked。 */
export function isObstruction(text: string): boolean {
  return /E155000|E155037|E195016|obstruct|tree conflict|树冲突|阻碍/i.test(text);
}

/** 稀疏执行（PRD「稀疏」）：规划见 sparse.ts。 */

function abs(wc: string, rel: string): string {
  return rel ? path.join(wc, ...rel.split("/")) : wc;
}

const DEPTH_LABEL: Record<Depth, string> = { exclude: "排除", empty: "空壳", files: "检出", immediates: "展开", infinity: "检出" };

export const protectedUpdateArgs = (revision?: number): string[] => revision === undefined ? [] : ["--ignore-externals", "-r", String(revision)];

async function setDepth(ctx: SvnCtx, wc: string, depth: Depth, rels: string[], revision?: number): Promise<void> {
  // 一次带太多目标会撞命令行长度上限，分批
  for (let i = 0; i < rels.length; i += 50) {
    const batch = rels.slice(i, i + 50).map((rel) => abs(wc, rel));
    await svn(ctx, ["update", ...protectedUpdateArgs(revision), "--set-depth", depth, ...batch], { wc, progress: DEPTH_LABEL[depth] });
  }
}

/** 新建流程第 2 步：按规格检出，根目录先以规划的 depth 检出，再逐层调整，不需要的目录从头到尾不下载。 */
export async function sparseCheckout(ctx: SvnCtx, url: string, wc: string, spec: SparseSpec, revision?: number): Promise<void> {
  const pinned = revision === undefined ? [] : ["-r", String(revision)];
  if (isFullCheckout(spec)) {
    await svn(ctx, ["checkout", ...pinned, url, wc], { wc, progress: "检出" });
    return;
  }
  const plan = new SparsePlan(spec);
  await svn(ctx, ["checkout", "--depth", plan.wcDepth("", spec.root), ...pinned, url, wc], { wc, progress: "检出" });
  await applySparse(ctx, wc, spec, revision);
}

export function parseListXml(xml: string): { name: string; kind: string }[] {
  const out: { name: string; kind: string }[] = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const kind = /\bkind="([^"]*)"/.exec(match[1])?.[1] ?? "";
    const name = /<name>([\s\S]*?)<\/name>/.exec(match[2])?.[1];
    if (name !== undefined) out.push({ name: unescapeXml(name), kind });
  }
  return out;
}

async function syncMissingDirFiles(
  ctx: SvnCtx,
  wc: string,
  rel: string,
  dirUrl: string,
  presentFiles: Set<string>,
  revision?: number,
): Promise<number> {
  const revArgs = revision === undefined ? [] : ["-r", String(revision)];
  const targetUrl = revision === undefined ? dirUrl : `${dirUrl}@${revision}`;
  const result = await svn(ctx, ["list", "--xml", ...revArgs, targetUrl], { allowFail: true, timeoutMs: Math.min(ctx.timeoutMs, 60_000) });
  if (result.code !== 0) return 0;
  const missingRels = parseListXml(result.stdout)
    .filter((entry) => entry.kind === "file" && entry.name && !entry.name.includes("/"))
    .map((entry) => joinRel(rel, entry.name))
    .filter((fileRel) => !presentFiles.has(fileRel));
  if (!missingRels.length) return 0;
  for (let i = 0; i < missingRels.length; i += 50) {
    const batch = missingRels.slice(i, i + 50).map((fileRel) => `${abs(wc, fileRel)}@`);
    await svn(ctx, ["update", ...protectedUpdateArgs(revision), ...batch], { wc, progress: "补齐文件" });
  }
  return missingRels.length;
}

/**
 * 按规格把工作副本调整到位，新建、switch、update 之后都调用：
 * 列出的目录设到规划 depth；infinity 展开节点下新增的子目录补成 infinity；
 * 非 infinity 目录下需要的空壳和列出目录逐个带下来，不需要的排除。
 * 列出了但当前分支上没有的路径跳过并记一条说明。返回调整说明。
 */
export async function applySparse(ctx: SvnCtx, wc: string, spec: SparseSpec, revision?: number): Promise<string[]> {
  // 完整检出也走一遍：根目录若还是之前稀疏留下的 immediates/empty，设回 infinity 把排除的目录带回来
  const plan = new SparsePlan(spec);
  const notes: string[] = [];
  const missing: string[] = [];

  const readLevel = async (rel: string): Promise<{ self?: SvnInfoEntry; children: Map<string, SvnInfoEntry>; files: Set<string> } | undefined> => {
    const result = await svn(ctx, ["info", "--xml", "--depth", "immediates", abs(wc, rel)], { allowFail: true });
    if (result.code !== 0) return undefined;
    const children = new Map<string, SvnInfoEntry>();
    const files = new Set<string>();
    let self: SvnInfoEntry | undefined;
    for (const entry of parseInfoXml(result.stdout)) {
      const r = relTo(wc, entry.path, ctx.cwd);
      if (r === (rel || ".")) self = entry;
      else if (entry.kind === "dir") children.set(r, entry);
      else if (entry.kind === "file") files.add(r);
    }
    return { self, children, files };
  };

  const walk = async (rel: string, depth: Depth): Promise<void> => {
    let level = await readLevel(rel);
    if (!level?.self) return;
    if (!plan.satisfied(rel, depth, level.self.depth)) {
      const target = plan.wcDepth(rel, depth);
      // SVN 的 `--set-depth files` / `--set-depth empty` 会把已有子目录整体折叠删除；
      // 目录下已有子目录且需要保留后代时禁止直接收缩本层 depth，改为按需补齐缺失文件并由子目录循环逐一收敛。
      const wouldPruneChildren = level.children.size > 0 && (target === "files" || (target === "empty" && plan.hasDescendants(rel)));
      if (wouldPruneChildren) {
        if (target === "files" && level.self.depth === "empty" && level.self.url) {
          const added = await syncMissingDirFiles(ctx, wc, rel, level.self.url, level.files, revision);
          if (added > 0) notes.push(`${rel || "(根)"} 补齐顶层文件（${added} 个）`);
        }
      } else {
        await setDepth(ctx, wc, target, [rel], revision);
        notes.push(`${rel || "(根)"} 设为 ${target}`);
        level = await readLevel(rel);
        if (!level?.self) return;
      }
    }
    if (!plan.hasDescendants(rel)) return;

    const buckets = new Map<Depth, string[]>();
    const push = (d: Depth, child: string): void => void buckets.set(d, [...(buckets.get(d) ?? []), child]);
    const recurse: [string, Depth][] = [];
    const needed = new Set(plan.neededChildren(rel).map((name) => joinRel(rel, name)));
    const shellParent = depth !== "infinity";

    for (const [child, entry] of level.children) {
      let d = plan.depthOf(child, depth);
      // 非 infinity 目录下没列出、也不是列出路径祖先的子目录：empty/files 下本不该在，排除；immediates 下保持 empty
      if (shellParent && !needed.has(child) && !(child in spec.paths) && depth !== "immediates") d = "exclude";
      if (d === "exclude") {
        if (entry.depth !== "exclude") push("exclude", child);
        continue;
      }
      if (plan.hasDescendants(child)) {
        recurse.push([child, d]);
        continue;
      }
      if (entry.depth !== d) push(d, child);
    }

    const toAdd: [string, Depth][] = [];
    for (const child of needed) {
      if (level.children.has(child)) continue;
      const d = plan.depthOf(child, depth);
      if (d === "exclude") continue;
      // infinity / immediates 目录下 info 会列出所有子目录，没列出就是分支上没有
      if (depth === "infinity" || depth === "immediates" || level.self.depth === "infinity" || level.self.depth === "immediates") {
        missing.push(child);
        continue;
      }
      toAdd.push([child, d]);
    }

    const order: Depth[] = ["exclude", "empty", "files", "immediates", "infinity"];
    for (const d of order) {
      const items = buckets.get(d);
      if (!items?.length) continue;
      await setDepth(ctx, wc, d, items, revision);
      notes.push(`${DEPTH_LABEL[d]}（${d}）${items.join("、")}`);
    }
    for (const [child, d] of toAdd) {
      await setDepth(ctx, wc, plan.wcDepth(child, d), [child], revision);
      // 分支上没有这个路径时 svn update 返回 0 但什么也不建
      if (!existsSync(abs(wc, child))) {
        missing.push(child);
        continue;
      }
      if (plan.hasDescendants(child)) recurse.push([child, d]);
      else notes.push(`${DEPTH_LABEL[d]}（${d}）${child}`);
    }
    for (const [child, d] of recurse) await walk(child, d);
  };

  await walk("", spec.root);
  if (missing.length) notes.push(`分支上没有，已跳过：${missing.join("、")}`);
  return notes;
}

/**
 * 读工作副本每个目录的实际 depth（`svn info -R --show-item depth`，文件的 depth 为空，跳过）。
 * 逐行流式解析，不把整份输出留在内存里。
 */
export async function readDirDepths(ctx: SvnCtx, wc: string): Promise<DirDepth[]> {
  const dirs: DirDepth[] = [];
  await svn(ctx, ["info", "-R", "--show-item", "depth", wc], {
    onLine: (line) => {
      const match = /^(\S+)\s+(.+)$/.exec(line);
      if (!match || !isDepth(match[1])) return;
      const rel = relTo(wc, match[2].trim(), ctx.cwd);
      dirs.push({ rel: rel === "." ? "" : rel, depth: match[1] });
    },
  });
  return dirs;
}

/** 落后多少个 revision：工作副本 revision 之后、这个分支 URL 上的提交数。读不到返回 undefined。 */
export async function behindCount(ctx: SvnCtx, wc: string): Promise<number | undefined> {
  const local = await svnInfo(ctx, wc);
  if (!local) return undefined;
  const remote = await svnInfo(ctx, local.url, ["-r", "HEAD"]);
  if (!remote || remote.lastChangedRev === undefined) return undefined;
  if (remote.lastChangedRev <= local.revision) return 0;
  const log = await svn(ctx, ["log", "-q", "-r", `${local.revision + 1}:HEAD`, local.url], { allowFail: true, timeoutMs: 60_000 });
  if (log.code !== 0) return undefined;
  return log.stdout.split(/\r?\n/).filter((line) => /^r\d+ /.test(line)).length;
}

/**
 * 是否有 svn 进程正在操作这个工作副本（PRD「并发」已知限制）。
 * Windows 查句柄与命令行；其他平台按命令行里出现槽位路径判断（本包的 svn 都以绝对路径传槽位）。
 */
export async function svnBusy(wc: string, abortSignal?: AbortSignal): Promise<boolean> {
  if (process.platform === "win32") {
    const list = await listOccupants(wc, abortSignal);
    return list.some((item) => /(^|[\\/])svn(\.exe)?$/i.test(item.name) || /^svn/i.test(path.parse(item.name).name));
  }
  try {
    const result = await spawnCaptured({ command: "ps", args: ["-Ao", "pid=,command="], timeoutMs: 10_000, abortSignal });
    const needle = path.resolve(wc);
    return result.stdout.split(/\r?\n/).some((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match || Number(match[1]) === process.pid) return false;
      const command = match[2];
      return /(^|\/)svn\s/.test(command) && command.includes(needle);
    });
  } catch {
    return false;
  }
}
