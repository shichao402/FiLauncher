/**
 * 通用 SVN 工作副本准备 CLI（零项目假设，不留池引擎 manifest 内）：
 *
 *   node dist/svn-workcopy.mjs prepare --project-root <工作副本> [--url <url> | --svn-root <root> --branch <name>]
 *     [--revision <rev>] [--sparse-file <json>] [--preserve <dir1,dir2>] [--backup-policy-file <json>]
 *     [--branch-label <label>] [--scale-label <label>]
 */
import { isCliEntry, main, UsageError } from "../shared/cli";
import type { ToolManifest, ToolRunContext, ToolRunResult, ToolsetManifest } from "../shared/types";
import { validateToolParams } from "../shared/validate";
import { prepareWorkcopyCli } from "./prepare";

const manifest: ToolsetManifest = {
  id: "svnWorkcopy",
  displayName: "通用 SVN 工作副本准备",
  schemaVersion: 1,
  runtime: "node",
  entry: "dist/svn-workcopy.mjs",
  tools: [{
    id: "prepare",
    displayName: "工作副本准备",
    description: "零项目假设的通用 SVN 工作副本准备：收敛本地改动（备份/还原/丢弃）、switch 或 update 到目标 URL/分支、按可选 sparse JSON 文件应用稀疏规则，无 .svn 时首次 checkout",
    kind: "action",
    idempotent: true,
    supportsDryRun: true,
    supportsResultJson: true,
    params: [
      { name: "url", type: "string", label: "目标 SVN URL", description: "可选；优先于 svnRoot + branch" },
      { name: "svnRoot", type: "string", label: "SVN 根 URL", description: "可选；配合 branch 拼装目标 URL" },
      { name: "branch", type: "string", label: "分支名", description: "可选；如 trunk 或分支名" },
      { name: "revision", type: "number", label: "SVN 版本号", description: "可选；不填按 HEAD" },
      { name: "sparseFile", type: "string", label: "稀疏规则 JSON 文件", description: "可选；格式 { root, paths }" },
      { name: "preserve", type: "string", label: "原地保留目录", description: "可选；逗号分隔的相对目录列表" },
      { name: "backupPolicyFile", type: "string", label: "备份策略 JSON 文件", description: "可选；格式 { directories, patterns, preserveDirectories }" },
      { name: "branchLabel", type: "string", label: "分支显示标签", description: "可选；仅用于日志展示" },
      { name: "scaleLabel", type: "string", label: "规模显示标签", description: "可选；仅用于日志展示" },
    ],
  } satisfies ToolManifest],
};

export { manifest };

const byId = new Map(manifest.tools.map((t) => [t.id, t]));

async function run(toolId: string, rawParams: Record<string, unknown> | undefined, ctx: ToolRunContext): Promise<ToolRunResult> {
  const tool = byId.get(toolId);
  if (!tool) throw new UsageError(`svnWorkcopy 没有工具: ${toolId}`);
  const { params, errors } = validateToolParams(tool, rawParams);
  if (errors.length > 0) throw new UsageError(errors.join("; "));
  if (ctx.dryRun) return { detail: `dry-run: 通用工作副本准备 ${JSON.stringify(params)}`, code: 0 };
  const str = (k: string) => (typeof params[k] === "string" && (params[k] as string).trim() ? (params[k] as string).trim() : undefined);
  return prepareWorkcopyCli(
    {
      url: str("url"),
      svnRoot: str("svnRoot"),
      branch: str("branch"),
      branchLabel: str("branchLabel"),
      revision: params.revision === undefined ? undefined : Number(params.revision),
      sparseFile: str("sparseFile"),
      preserve: str("preserve"),
      backupPolicyFile: str("backupPolicyFile"),
      scaleLabel: str("scaleLabel"),
    },
    ctx,
  );
}

if (isCliEntry(import.meta.url)) {
  await main(manifest, run);
}
