/**
 * 通用 Git 能力底座（零项目假设）：统一的子进程调用、分支对齐、clone/fetch/checkout/pull/clean/status。
 *
 * 保留本机已配置的 credential.helper 以复用已缓存的 HTTPS/SSH 凭据，并通过子进程环境
 * GIT_TERMINAL_PROMPT=0 与 GCM_INTERACTIVE=never 禁止交互凭据弹窗，复用统一的取消信号与日志协议；
 * 既可直接被通用 git-tool 使用，也可由上层外部工具源复用。
 */
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { UsageError } from "../shared/cli";
import { runCommand } from "../shared/exec";
import type { ToolRunContext } from "../shared/types";

export type GitCtx = Pick<ToolRunContext, "cwd" | "timeoutMs" | "logFile" | "abortSignal" | "onProgress">;

export class GitError extends Error {}

export async function runGit(
  ctx: GitCtx,
  cwd: string,
  args: string[],
  options: { allowFail?: boolean; progress?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (ctx.abortSignal.aborted) throw new GitError("已取消");
  const result = await runCommand({
    command: "git",
    args,
    cwd,
    timeoutMs: ctx.timeoutMs,
    logFile: ctx.logFile,
    abortSignal: ctx.abortSignal,
    onStdoutLine: options.progress
      ? (line) => {
          if (line.trim()) ctx.onProgress?.(`${options.progress}：${line.trim()}`, null);
        }
      : undefined,
  }).done;
  if (result.cancelled) throw new GitError("已取消");
  if (!options.allowFail && result.code !== 0) {
    throw new GitError(
      (result.stderr || result.stdout).trim().split("\n").slice(-1)[0] || `git ${args[0]} 退出码 ${result.code}`,
    );
  }
  return result;
}

/** 引用是否存在的只读查询（本地分支 / 远程分支）。 */
export async function hasGitRef(ctx: GitCtx, cwd: string, ref: string): Promise<boolean> {
  const r = await runGit(ctx, cwd, ["show-ref", "--verify", "--quiet", ref], { allowFail: true });
  return r.code === 0;
}

/** 对齐到目标 git 分支：cleanReset 时强对齐远端最新提交（远程缺失时优先回退 fallbackBranch）；普通模式优先保留本地分支。 */
export async function alignGitBranch(
  ctx: GitCtx,
  cwd: string,
  branch: string,
  options: { recurseSubmodules?: boolean; createIfMissing?: boolean; cleanReset?: boolean; fallbackBranch?: string } = {},
): Promise<string[]> {
  const sub = options.recurseSubmodules ? ["--recurse-submodules"] : [];
  const notes: string[] = [];
  if (options.cleanReset) {
    if (await hasGitRef(ctx, cwd, `refs/remotes/origin/${branch}`)) {
      await runGit(ctx, cwd, ["checkout", "-f", "-B", branch, `origin/${branch}`, ...sub, "--"], { progress: `git checkout ${branch}` });
      notes.push(`已强制对齐到 origin/${branch}`);
    } else if (options.fallbackBranch && await hasGitRef(ctx, cwd, `refs/remotes/origin/${options.fallbackBranch}`)) {
      const fb = options.fallbackBranch;
      await runGit(ctx, cwd, ["checkout", "-f", "-B", fb, `origin/${fb}`, ...sub, "--"], { progress: `git checkout ${fb}` });
      notes.push(`远程无 ${branch}，已回退对齐到 origin/${fb}`);
    } else if (await hasGitRef(ctx, cwd, `refs/heads/${branch}`)) {
      await runGit(ctx, cwd, ["checkout", "-f", branch, ...sub, "--"], { progress: `git checkout ${branch}` });
      notes.push(`强制切到本地分支 ${branch}`);
    } else if (options.createIfMissing !== false) {
      await runGit(ctx, cwd, ["checkout", "-f", "-b", branch, ...sub, "--"], { progress: `git checkout ${branch}` });
      notes.push(`远程无 ${branch}，从当前 HEAD 新建本地分支 ${branch}`);
    } else {
      throw new UsageError(`找不到本地或远程分支：${branch}`);
    }
    return notes;
  }
  if (await hasGitRef(ctx, cwd, `refs/heads/${branch}`)) {
    await runGit(ctx, cwd, ["checkout", branch, ...sub, "--"], { progress: `git checkout ${branch}` });
    notes.push(`切到本地分支 ${branch}`);
  } else if (await hasGitRef(ctx, cwd, `refs/remotes/origin/${branch}`)) {
    await runGit(ctx, cwd, ["checkout", "-B", branch, `origin/${branch}`, ...sub, "--"], { progress: `git checkout ${branch}` });
    notes.push(`从 origin/${branch} 建立 ${branch}`);
  } else if (options.fallbackBranch && await hasGitRef(ctx, cwd, `refs/remotes/origin/${options.fallbackBranch}`)) {
    const fb = options.fallbackBranch;
    await runGit(ctx, cwd, ["checkout", "-B", fb, `origin/${fb}`, ...sub, "--"], { progress: `git checkout ${fb}` });
    notes.push(`远程无 ${branch}，回退到 origin/${fb}`);
  } else if (options.createIfMissing !== false) {
    await runGit(ctx, cwd, ["checkout", "-b", branch, ...sub, "--"], { progress: `git checkout ${branch}` });
    notes.push(`远程无 ${branch}，从当前 HEAD 新建本地分支 ${branch}`);
  } else {
    throw new UsageError(`找不到本地或远程分支：${branch}`);
  }
  return notes;
}

export type SyncGitRepoParams = {
  /** 目标本地目录绝对路径。 */
  dir: string;
  /** 可选：目录不存在时首次 clone 的远端地址。 */
  url?: string;
  /** 可选：目标分支名；留空时保持当前分支。 */
  branch?: string;
  /** 远程不存在目标分支时的回退分支名（例如 master）。 */
  fallbackBranch?: string;
  /** 是否递归处理子模块（默认 false）。 */
  recurseSubmodules?: boolean;
  /** 远程无目标分支时是否从当前 HEAD 新建（默认 true）。 */
  createIfMissing?: boolean;
  /** 是否先彻底清空本地改动与未跟踪文件并强制对齐到 origin/<branch>（默认 false）。 */
  cleanReset?: boolean;
  /** 对齐后是否执行 pull --ff-only（默认 false）。 */
  pull?: boolean;
  /** 日志标签（默认取目录名）。 */
  label?: string;
};

/**
 * 通用 Git 仓同步：目录不存在时（且给定 url）首次 clone；已存在且是 git 仓时 fetch + 可选分支对齐 + 可选 pull。
 * 已存在但不是 git 仓时拒绝覆盖，保护用户本地文件。
 */
export async function syncGitRepo(params: SyncGitRepoParams, ctx: GitCtx): Promise<string[]> {
  const dir = path.resolve(params.dir);
  const label = params.label || path.basename(dir);
  const sub = params.recurseSubmodules ? ["--recurse-submodules"] : [];
  const notes: string[] = [];
  let freshlyCloned = false;

  if (!existsSync(dir)) {
    const url = (params.url || "").trim().replace(/\/+$/, "");
    if (!url) throw new UsageError(`目录不存在且未提供远端地址 --url：${dir}`);
    const parent = path.dirname(dir);
    mkdirSync(parent, { recursive: true });
    await runGit(ctx, parent, ["clone", ...sub, "--progress", url, path.basename(dir)], {
      progress: `git clone ${label}`,
    });
    freshlyCloned = true;
    notes.push(`首次 clone 到 ${dir}`);
  } else if (!existsSync(path.join(dir, ".git"))) {
    throw new UsageError(`${label} 已存在但不是 git 工作副本（缺少 .git），已停止以免覆盖：${dir}`);
  }

  const hasSubmodules = params.recurseSubmodules && existsSync(path.join(dir, ".gitmodules"));
  if (params.cleanReset && !freshlyCloned) {
    await runGit(ctx, dir, ["reset", "--hard", "HEAD"], { progress: `git reset ${label}` });
    await runGit(ctx, dir, ["clean", "-fdx"], { progress: `git clean ${label}` });
    if (hasSubmodules) {
      await runGit(ctx, dir, ["submodule", "foreach", "--recursive", "git reset --hard HEAD"], { allowFail: true });
      await runGit(ctx, dir, ["submodule", "foreach", "--recursive", "git clean -fdx"], { allowFail: true });
    }
    notes.push(`已清理 ${label} 本地改动与未跟踪文件`);
  }

  await runGit(ctx, dir, ["fetch", "origin", "--prune", ...sub, "--progress"], { progress: `git fetch ${label}` });
  if (params.branch) {
    notes.push(...(await alignGitBranch(ctx, dir, params.branch, {
      recurseSubmodules: params.recurseSubmodules,
      createIfMissing: params.createIfMissing,
      cleanReset: params.cleanReset,
      fallbackBranch: params.fallbackBranch,
    })));
  }
  if (params.cleanReset && params.recurseSubmodules && existsSync(path.join(dir, ".gitmodules"))) {
    await runGit(ctx, dir, ["submodule", "update", "--init", "--recursive", "--force"], { allowFail: true });
  }
  if (params.pull && !params.cleanReset) {
    await runGit(ctx, dir, ["pull", "--ff-only", ...sub], { allowFail: true, progress: `git pull ${label}` });
    notes.push("已尝试 fast-forward pull");
  }
  return notes;
}
