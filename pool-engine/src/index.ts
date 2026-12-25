/** workingCopyPool 入口；规格见 docs/pool-v2.md。 */
import { existsSync } from "node:fs";
import path from "node:path";
import { isCliEntry, main, UsageError } from "../shared/cli";
import type { ToolRunContext, ToolRunResult } from "../shared/types";
import { validateToolParams } from "../shared/validate";
import { branchUrl, CONFIG_FILE, hasSlotLimit, isBranchName, isTtl, loadConfig } from "./config";
import { manifest } from "./manifest";
import { abandonSlot, checkHoldId, claimSlotOnly, completeSlot, gc, holdSlot, openPool, planPlacement, poolView, reconcile, recover, releaseBranch, resolveLease, setSlotLink, unholdSlot } from "./pool";
import { validCopy } from "./placement";
import { candidates, occupied, peekPool, status } from "./queries";
import { readState } from "./state";
import {
  addSlot,
  addStorageRoot,
  assertSlotId,
  beginPurgeRetired,
  bindSlotVhdx,
  disksFree,
  editSlotVariables,
  finishPurgeRetired,
  forgetRetiredSlot,
  parseVars,
  removeSlot,
  removeStorageRoot,
  restoreRetiredSlot,
  setVhdxConfig,
  updateStorageRoot,
} from "./slots_admin";

export { manifest };

const byId = new Map(manifest.tools.map((t) => [t.id, t]));

export async function run(toolId: string, rawParams: Record<string, unknown> | undefined, ctx: ToolRunContext): Promise<ToolRunResult> {
  const tool = byId.get(toolId);
  if (!tool) throw new UsageError(`workingCopyPool 没有工具: ${toolId}`);
  const { params, errors } = validateToolParams(tool, rawParams);
  if (errors.length > 0) throw new UsageError(errors.join("; "));
  if (typeof params.branch === "string" && !isBranchName(params.branch)) throw new UsageError(`分支名不合法：${params.branch}`);
  const copy = typeof params.copy === "string" ? params.copy : undefined;
  if (copy !== undefined && (!validCopy(copy) || typeof params.branch !== "string")) throw new UsageError("--copy 需要合法的任务副本 ID 和分支");
  if (params.revision !== undefined && (!Number.isSafeInteger(params.revision) || Number(params.revision) < 1)) throw new UsageError("SVN 版本号必须是正整数");
  if (typeof params.ttl === "string" && params.ttl.trim() && params.ttl.trim() !== "forever" && !isTtl(params.ttl.trim())) {
    throw new UsageError(`ttl 不合法：${params.ttl}`);
  }
  if (toolId === "hold" || toolId === "unhold") checkHoldId(params.holdId);
  if (toolId === "hold" && !path.isAbsolute(String(params.expectedPath))) throw new UsageError(`expectedPath 必须是绝对路径：${params.expectedPath}`);
  if (toolId === "unhold" && params.confirmClosed !== true) throw new UsageError("解除保护前须确认用到该工作副本的应用已关闭（--confirm-closed）");
  if (ctx.dryRun) return { detail: dryRun(tool.displayName, toolId, params, ctx), code: 0 };

  switch (toolId) {
    case "candidates": {
      const result = await candidates(peekPool(ctx));
      return { detail: result.detail, code: 0, choices: result.choices };
    }
    case "occupied": {
      const result = occupied(peekPool(ctx));
      return { detail: result.detail, code: 0, choices: result.choices };
    }
    case "status": {
      if (params.reconcile === true) {
        const pool = openPool(ctx);
        const notes = await reconcile(pool);
        const result = await status(pool, { brief: params.brief === true });
        const detail = notes.length ? `${result.detail}\n校正：${notes.join("；")}` : result.detail;
        return { detail, code: 0, summary: result.summary, pool: result.pool };
      }
      const result = await status(peekPool(ctx), { brief: params.brief === true });
      return { detail: result.detail, code: 0, summary: result.summary, pool: result.pool };
    }
    case "plan": {
      const placement = await planPlacement(peekPool(ctx), { branch: String(params.branch),
        revision: params.revision === undefined ? undefined : Number(params.revision),
        copy: copy ?? (params.purpose === "copy" ? "new-copy" : undefined), preserveProjects: params.purpose === "maintain" });
      return { detail: placement.selected ? `拟使用 ${placement.selected.slot}` : placement.reason ?? "槽位不够，没有可用槽位", code: 0, placement };
    }
    case "claim":
      return runClaim(params, ctx);
    case "complete":
      return runComplete(params, ctx);
    case "abandon":
      return runAbandon(params, ctx);
    case "release": {
      const pool = openPool(ctx);
      const result = await releaseBranch(pool, String(params.branch), copy);
      return { detail: result.detail, code: 0, skipped: !result.released, summary: result.detail, pool: poolView(pool, readState(pool.paths)) };
    }
    case "hold": {
      const pool = openPool(ctx);
      const label = typeof params.label === "string" && params.label.trim() ? params.label.trim().slice(0, 200) : undefined;
      const ownerPid = typeof params.ownerPid === "number" ? params.ownerPid : undefined;
      const ttl = typeof params.ttl === "string" && params.ttl.trim() ? params.ttl.trim() : undefined;
      const rawMode = typeof params.mode === "string" && params.mode.trim() ? params.mode.trim() : undefined;
      if (rawMode !== undefined && rawMode !== "exclusive" && rawMode !== "attach") {
        throw new UsageError(`保护模式 mode 仅支持 exclusive 或 attach：${rawMode}`);
      }
      const result = await holdSlot(pool, String(params.branch), String(params.holdId), String(params.expectedPath), label, ownerPid, copy, ttl, rawMode);
      return { detail: result.detail, code: 0, summary: result.detail, pool: poolView(pool, readState(pool.paths)) };
    }
    case "unhold": {
      const pool = openPool(ctx);
      const result = await unholdSlot(pool, String(params.branch), String(params.holdId), params.confirmClosed === true, params.releaseLease === true, copy, params.clearLink === true);
      return { detail: result.detail, code: 0, skipped: !result.removed && !result.leaseReleased, summary: result.detail, pool: poolView(pool, readState(pool.paths)) };
    }
    case "set-link": {
      const pool = openPool(ctx);
      const linkName = typeof params.linkName === "string" ? params.linkName : undefined;
      const result = await setSlotLink(pool, String(params.branch), linkName, copy);
      return { detail: result.detail, code: 0, summary: result.detail, pool: poolView(pool, readState(pool.paths)) };
    }
    case "gc":
      return runGc(ctx);
    case "disk-free": {
      const disks = disksFree(openPool(ctx));
      return {
        detail: disks.map((d) => d.freeGiB === null
          ? `${d.root}：不可访问，下限 ${d.minFreeGiB} GiB${d.error ? `（${d.error}）` : ""}`
          : `${d.root}：总 ${d.totalGiB} GiB，已用 ${d.usedGiB} GiB（${d.usedPercent}%），剩余 ${d.freeGiB} GiB，下限 ${d.minFreeGiB} GiB（活跃 ${d.activeSlots} 槽${d.retiredSlots ? `，已剔除 ${d.retiredSlots} 槽` : ""}）`).join("\n"),
        code: 0,
        disks,
      };
    }
    case "slot-add":
    case "slot-remove":
    case "slot-restore":
    case "slot-forget":
    case "slot-edit": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      if (toolId !== "slot-add") assertSlotId(slot);
      const summary = toolId === "slot-add" ? await addSlot(pool)
        : toolId === "slot-remove" ? await removeSlot(pool, slot)
        : toolId === "slot-restore" ? await restoreRetiredSlot(pool, slot)
        : toolId === "slot-forget" ? await forgetRetiredSlot(pool, slot)
        : await editSlotVariables(pool, slot, parseVars(typeof params.vars === "string" ? params.vars : ""));
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "slot-bind-vhdx": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      assertSlotId(slot);
      const summary = params.clear === true
        ? await bindSlotVhdx(pool, slot, null)
        : await bindSlotVhdx(pool, slot, {
            base: String(params.base ?? ""),
            child: String(params.child ?? ""),
            vhdxPath: String(params.vhdxPath ?? ""),
            blockSizeMB: Number(params.blockSizeMb ?? 1),
          });
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "slot-purge-begin": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      assertSlotId(slot);
      const ownerPid = typeof params.ownerPid === "number" ? params.ownerPid : process.pid;
      const target = await beginPurgeRetired(pool, slot, ownerPid);
      const summary = `已锁定 ${target.id} 进入后台清理：${target.path}`;
      return { detail: summary, code: 0, summary, target, pool: poolView(pool, readState(pool.paths)) };
    }
    case "slot-purge-finish": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      assertSlotId(slot);
      const ok = params.ok === true;
      const err = typeof params.error === "string" ? params.error : undefined;
      const summary = await finishPurgeRetired(pool, slot, ok, err);
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "vhdx-config-set": {
      const pool = openPool(ctx);
      if (params.clear === true) {
        const summary = await setVhdxConfig(pool, null);
        return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
      }
      const rawRoots = typeof params.storeRoots === "string" ? params.storeRoots : "[]";
      let storeRoots: string[];
      try {
        const parsed = JSON.parse(rawRoots);
        if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
          throw new Error("须为字符串数组");
        }
        storeRoots = parsed;
      } catch {
        throw new UsageError("--store-roots 须为 JSON 字符串数组");
      }
      const summary = await setVhdxConfig(pool, {
        storeRoots,
        baseBlockSizeMB: params.baseBlockSizeMb === undefined ? undefined : Number(params.baseBlockSizeMb),
        childBlockSizeMB: params.childBlockSizeMb === undefined ? undefined : Number(params.childBlockSizeMb),
        defaultBaseSizeGB: params.defaultBaseSizeGb === undefined ? undefined : Number(params.defaultBaseSizeGb),
        createDirs: params.createDirs !== false,
      });
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "storage-add":
    case "storage-update":
    case "storage-remove": {
      const pool = openPool(ctx);
      const minFree = params.minFreeGib === undefined ? undefined : Number(params.minFreeGib);
      const createDir = params.createDir !== false;
      const summary = toolId === "storage-add"
        ? await addStorageRoot(pool, String(params.path ?? ""), minFree, createDir)
        : toolId === "storage-update"
          ? await updateStorageRoot(pool, String(params.oldPath ?? ""), String(params.path ?? ""), minFree, createDir)
          : await removeStorageRoot(pool, String(params.path ?? ""));
      return { detail: summary, code: 0, summary, disks: disksFree(pool), pool: poolView(pool, readState(pool.paths)) };
    }
    default:
      throw new UsageError(`未实现工具: ${toolId}`);
  }
}

async function runClaim(params: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolRunResult> {
  const pool = openPool(ctx);
  const branch = String(params.branch);
  const copy = typeof params.copy === "string" ? params.copy : undefined;
  const pin = typeof params.pin === "boolean" ? params.pin : undefined;
  const pinHoldId = typeof params.pinHoldId === "string" && params.pinHoldId.trim() ? params.pinHoldId.trim() : undefined;
  const linkName = typeof params.linkName === "string" ? params.linkName : undefined;
  const inplaceSlot = typeof params.inplaceSlot === "string" && params.inplaceSlot.trim() ? params.inplaceSlot.trim() : undefined;
  const lease = (pin ?? Boolean(copy)) ? null : resolveLease(pool, params.ttl, params.tag);
  const ownerPid = typeof params.ownerPid === "number" ? params.ownerPid : process.pid;
  const recovered = await recover(pool);
  const outcome = await claimSlotOnly(pool, branch, lease, ownerPid, {
    copy,
    linkName,
    pin,
    pinHoldId,
    inplaceSlot,
    revision: params.revision === undefined ? undefined : Number(params.revision),
    approvedSlot: typeof params.approvedSlot === "string" && params.approvedSlot ? params.approvedSlot : undefined,
    approvedPath: typeof params.approvedPath === "string" && params.approvedPath ? params.approvedPath : undefined,
  });
  const view = poolView(pool, readState(pool.paths));
  const summary = `${outcome.branch} 登记（${outcome.slot}，${outcome.mode === "hit" ? "已在池中" : outcome.mode === "switch" ? "切换" : "新建"}）`;
  const lines = [summary, `入口：${outcome.link || "（无独立入口）"}`, `实际目录：${outcome.path}`];
  if (outcome.notes.length) lines.push(...outcome.notes);
  if (recovered.length) lines.push(`恢复与校正：${recovered.join("；")}`);
  return { detail: lines.join("\n"), code: 0, summary, pool: view };
}

async function runComplete(params: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolRunResult> {
  const pool = openPool(ctx);
  const result = await completeSlot(pool, String(params.slot), params.revision === undefined ? undefined : Number(params.revision));
  const summary = `${result.slot} 就绪（${result.branch}）`;
  return { detail: [summary, `入口：${result.link || "（任务副本无入口）"}`, `实际目录：${result.path}`].join("\n"),
    code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
}

async function runAbandon(params: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolRunResult> {
  const pool = openPool(ctx);
  await abandonSlot(pool, String(params.slot));
  const summary = `${String(params.slot)} 已放弃登记`;
  return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
}

async function runGc(ctx: ToolRunContext): Promise<ToolRunResult> {
  const pool = openPool(ctx);
  const report = await gc(pool);
  const lines: string[] = [];
  const section = (title: string, items: string[]): void => {
    if (items.length) lines.push(`${title}：`, ...items.map((s) => `  ${s}`));
  };
  section("恢复与校正", report.recovered);
  section("已回收", report.retired);
  section("待缩容", report.pendingShrink);
  section("入口", report.links);
  section("失败", report.errors);
  if (report.patches) lines.push(`删除过期存档 ${report.patches} 个`);
  const summary = `回收 ${report.retired.length}，待缩容 ${report.pendingShrink.length ? "有" : "无"}${report.errors.length ? `，失败 ${report.errors.length}` : ""}`;
  return { detail: [summary, ...lines].join("\n"), code: report.errors.length ? 1 : 0, summary, pool: poolView(pool, readState(pool.paths)) };
}

function dryRun(displayName: string, toolId: string, params: Record<string, unknown>, ctx: ToolRunContext): string {
  const head = `dry-run: ${displayName} ${JSON.stringify(params)}`;
  const root = path.resolve(ctx.cwd);
  if (!existsSync(path.join(root, CONFIG_FILE))) return head;
  const config = loadConfig(root);
  const limitText = hasSlotLimit(config) ? `最多 ${config.maxSlots} 个槽位` : "槽位不限数量（按存储空间准入）";
  const lines = [head, `池根 ${root}，${limitText}${config.tags.length ? `，标签 ${config.tags.join("、")}` : ""}`];
  if (toolId === "claim") {
    lines.push(`新槽位候选目录：${config.storage.roots.map((r) => `${r.path}（至少 ${r.minFreeGiB} GiB）`).join("、")}`);
    lines.push("现有槽位不搬迁；池定义目录里不放槽位");
  }
  if (toolId === "claim") {
    lines.push(`分支 URL：${branchUrl(config, String(params.branch))}${params.revision === undefined ? "" : `@${Number(params.revision)}`}`);
    lines.push(`保留：${typeof params.ttl === "string" && params.ttl ? params.ttl : config.defaultTtl}${params.tag ? `，标签 ${params.tag}` : ""}`);
  } else if (toolId === "complete" || toolId === "abandon") {
    lines.push(`按登记参数收养或放弃槽位 ${params.slot ?? ""}`);
  } else if (toolId === "gc") {
    lines.push(`${hasSlotLimit(config) ? `超过 ${config.maxSlots} 个槽位时回收空闲槽位` : "不按槽数上限自动缩容"}；删除 ${config.patchRetentionDays} 天前的存档`);
  } else if (toolId === "hold") {
    lines.push(`确认 ${params.branch} 的实际目录是 ${params.expectedPath} 后，以 ${params.holdId} 加保护`);
  } else if (toolId === "unhold") {
    lines.push(`解除 ${params.branch} 上 ${params.holdId} 的保护${params.releaseLease === true ? "，并释放租约" : ""}`);
  }
  return lines.join("\n");
}

if (isCliEntry(import.meta.url)) {
  await main(manifest, run);
}
