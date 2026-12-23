/**
 * 通用 SVN 工作副本准备引擎（零项目假设）：
 *   按传入的 url（或 svnRoot + branch）、sparse 规格与原地保留目录列表，
 *   对单个 SVN 工作副本做首次 checkout 或 收敛 + switch/update + applySparse。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../shared/cli";
import type { ToolRunContext, ToolRunResult } from "../shared/types";
import { converge } from "./cleanup";
import type { BackupPolicy } from "./cleanup-policy";
import { type PoolPaths, type Slot, poolPaths } from "./state";
import { FULL_SPARSE, isDepth, specErrors, type Depth, type SparseSpec } from "./sparse";
import { applySparse, sparseCheckout, svn, svnInfo, type SvnCtx } from "./svn";

/** 从工作副本 URL 反推 svnRoot：截到 /trunk 或 /branches/<name> 之前。 */
export function svnRootOf(url: string): string {
  const clean = url.replace(/\/+$/, "");
  const marker = /\/(trunk|branches\/[^/]+)$/.exec(clean);
  if (!marker) throw new UsageError(`无法从工作副本 URL 反推 SVN 根：${url}`);
  return clean.slice(0, marker.index);
}

/** 常规 SVN 分支 URL 拼装：trunk 走 <root>/trunk，其余走 <root>/branches/<branch>。 */
export function targetUrl(svnRoot: string, branch: string): string {
  const cleanRoot = svnRoot.replace(/\/+$/, "");
  const cleanBranch = branch.replace(/^\/+|\/+$/g, "");
  if (cleanBranch === "trunk") return `${cleanRoot}/trunk`;
  if (cleanBranch.startsWith("branches/")) return `${cleanRoot}/${cleanBranch}`;
  return `${cleanRoot}/branches/${cleanBranch}`;
}

function sctx(ctx: ToolRunContext): SvnCtx {
  return { cwd: ctx.cwd, timeoutMs: ctx.timeoutMs, logFile: ctx.logFile, abortSignal: ctx.abortSignal, onProgress: ctx.onProgress };
}

export function loadSparseFile(filePath: string): SparseSpec {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError(`sparse 文件须为 JSON 对象：${filePath}`);
  }
  const obj = raw as Record<string, unknown>;
  const root = obj.root ?? "infinity";
  if (!isDepth(root) || root === "exclude") {
    throw new UsageError(`sparse 文件的 root 必须是 empty/files/immediates/infinity：${String(root)}`);
  }
  const pathsRaw = obj.paths ?? {};
  if (!pathsRaw || typeof pathsRaw !== "object" || Array.isArray(pathsRaw)) {
    throw new UsageError(`sparse 文件的 paths 须为对象：${filePath}`);
  }
  const paths: Record<string, Depth> = {};
  for (const [k, v] of Object.entries(pathsRaw as Record<string, unknown>)) {
    if (!isDepth(v)) throw new UsageError(`sparse 路径 ${k} 的 depth 非法：${String(v)}`);
    const norm = k.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!norm) throw new UsageError("sparse 路径不能为空");
    paths[norm] = v;
  }
  const spec: SparseSpec = { root, paths };
  const errs = specErrors(spec);
  if (errs.length > 0) throw new UsageError(`sparse 规则非法：${errs.join("；")}`);
  return spec;
}

export function loadBackupPolicyFile(filePath: string): BackupPolicy {
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError(`backupPolicy 文件须为 JSON 对象：${filePath}`);
  }
  const obj = raw as Record<string, unknown>;
  const asList = (name: string): string[] => {
    const val = obj[name];
    if (val === undefined) return [];
    if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
      throw new UsageError(`backupPolicy.${name} 须为字符串数组：${filePath}`);
    }
    return val.map((x) => x.trim()).filter(Boolean);
  };
  return {
    directories: asList("directories"),
    patterns: asList("patterns"),
    preserveDirectories: asList("preserveDirectories"),
  };
}

export function parsePreserveList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;，；\r\n]+/)
    .map((s) => s.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
}

export type GenericPrepareParams = {
  /** 目标 SVN URL（可选；已有 .svn 时不传则保持当前 URL）。 */
  url?: string;
  /** 用于日志展示的分支/目标名。 */
  branchLabel?: string;
  revision?: number;
  spec?: SparseSpec;
  policy?: BackupPolicy;
  /** 仅用于展示的规模说明。 */
  scaleLabel?: string;
};

/** 通用 SVN 工作副本准备：零项目假设，仅做 checkout / converge + switch|update + applySparse。 */
export async function prepareGenericWorkcopy(params: GenericPrepareParams, ctx: ToolRunContext): Promise<string[]> {
  const wc = path.resolve(ctx.cwd);
  const revision = params.revision;
  const pinned = revision === undefined ? [] : ["--ignore-externals", "-r", String(revision)];
  const spec = params.spec ?? FULL_SPARSE;
  const policy: BackupPolicy = params.policy ?? { directories: [], patterns: [], preserveDirectories: [] };
  const paths: PoolPaths = poolPaths(wc);
  const sc = sctx(ctx);
  const notes: string[] = [];
  const label = params.branchLabel || params.url || path.basename(wc);
  const revNote = revision === undefined ? "（HEAD）" : `@${revision}`;

  const isWc = existsSync(path.join(wc, ".svn"));
  if (!isWc) {
    const url = (params.url || "").trim().replace(/\/+$/, "");
    if (!url) throw new UsageError(`首次检出需要目标 SVN URL：${wc}`);
    mkdirSync(wc, { recursive: true });
    await sparseCheckout(sc, url, wc, spec, revision);
    notes.push(`首次检出 ${label}${revNote}${params.scaleLabel ? ` · ${params.scaleLabel}` : ""}`);
    return notes;
  }

  const info = await svnInfo(sc, wc);
  if (!info) throw new UsageError(`svn info 读不到工作副本：${wc}`);
  const target = (params.url || info.url).replace(/\/+$/, "");
  const slotStub: Slot = { id: path.basename(wc), path: wc, branch: label, url: info.url, revision: info.revision, phase: "ready", lease: null };
  const wcState: { switched?: boolean; incomplete?: boolean } = {};
  const converged = await converge(sc, paths, wc, slotStub, policy, new Date(), wcState);
  if (converged) notes.push(converged);

  const sameUrl = info.url.replace(/\/+$/, "") === target && !wcState.switched;
  if (sameUrl) {
    await svn(sc, ["update", "--accept", "postpone", ...pinned, wc], { wc, progress: "更新" });
    notes.push(`更新到 ${label}${revNote}`);
  } else {
    await svn(sc, ["switch", "--ignore-ancestry", "--accept", "postpone", ...pinned, target, wc], { wc, progress: "切换" });
    notes.push(`切换到 ${label}${revNote}`);
  }
  const sparseNotes = await applySparse(sc, wc, spec, revision);
  notes.push(...sparseNotes);
  return notes;
}

export type CliPrepareParams = {
  url?: string;
  svnRoot?: string;
  branch?: string;
  branchLabel?: string;
  revision?: number;
  sparseFile?: string;
  preserve?: string;
  backupPolicyFile?: string;
  scaleLabel?: string;
};

/** 通用 CLI 入口实现：完全零项目假设。 */
export async function prepareWorkcopyCli(params: CliPrepareParams, ctx: ToolRunContext): Promise<ToolRunResult> {
  const wc = path.resolve(ctx.cwd);
  const spec = params.sparseFile ? loadSparseFile(params.sparseFile) : FULL_SPARSE;
  const basePolicy: BackupPolicy = params.backupPolicyFile
    ? loadBackupPolicyFile(params.backupPolicyFile)
    : { directories: [], patterns: [], preserveDirectories: [] };
  const extraPreserve = parsePreserveList(params.preserve);
  const mergedPreserve = [...new Set([...basePolicy.preserveDirectories, ...extraPreserve])];
  const policy: BackupPolicy = {
    directories: basePolicy.directories,
    patterns: basePolicy.patterns,
    preserveDirectories: mergedPreserve,
  };

  let resolvedUrl = (params.url || "").trim().replace(/\/+$/, "");
  if (!resolvedUrl && params.branch) {
    if (params.svnRoot) {
      resolvedUrl = targetUrl(params.svnRoot, params.branch);
    } else if (existsSync(path.join(wc, ".svn"))) {
      const info = await svnInfo(sctx(ctx), wc);
      if (info) resolvedUrl = targetUrl(svnRootOf(info.url), params.branch);
    }
  }

  const label = params.branchLabel || params.branch || resolvedUrl || path.basename(wc);
  const revText = params.revision === undefined ? "（HEAD）" : `@${params.revision}`;
  const notes = await prepareGenericWorkcopy(
    {
      url: resolvedUrl || undefined,
      branchLabel: label,
      revision: params.revision,
      spec,
      policy,
      scaleLabel: params.scaleLabel,
    },
    ctx,
  );
  const detail = [
    `工作副本准备完成：${wc}`,
    `目标：${label}${revText}${params.scaleLabel ? ` · ${params.scaleLabel}` : ""}`,
    ...notes,
  ].join("\n");
  return {
    detail,
    code: 0,
    summary: `工作副本准备完成（${label}${params.scaleLabel ? `，${params.scaleLabel}` : ""}）`,
  };
}
