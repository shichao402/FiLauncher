/** 放置策略：命中 > 回收空闲非工程槽 > 复用空闲工程槽 > 新建槽位；同类空闲槽按分支接近度、修订距离与 LRU 排序。 */
import path from "node:path";
import { branchUrl, hasSlotLimit, type PoolConfig } from "./config";
import { isIdle, isProject, nextSlotId, slotDir, type PoolPaths, type PoolState, type Slot } from "./state";
import { assertStorageParent, selectSlotPath } from "./storage";

export type PlacementOption = {
  mode: "hit" | "switch" | "create";
  slot: string;
  path: string;
  fromBranch?: string;
  fromCopy?: string;
  reason?: string;
};
export type PlacementPlan = { branch: string; revision?: number; selected: PlacementOption | null; candidates: PlacementOption[]; reason?: string };
export type Destination = { branch: string; copy?: string; revision?: number; preserveProjects?: boolean; approvedSlot?: string; approvedPath?: string };
export const taskHoldId = (copy: string) => `filauncher-task:${copy}`;
export const validCopy = (copy: string) => /^[a-z0-9]{8,32}$/.test(copy);
export const sameCopy = (slot: Slot, branch: string, copy?: string) => slot.branch === branch && slot.copy === copy;
export const targetsCopy = (slot: Slot, branch: string, copy?: string) => slot.op?.target === branch && slot.op?.copy === copy;
export const matchingSlot = (state: PoolState, { branch, copy }: Destination) => state.slots.find((s) => sameCopy(s, branch, copy) && !s.op && s.phase === "ready");

export function switchCandidates(state: PoolState, config: PoolConfig, target: Destination, now: Date, excluded: ReadonlySet<string> = new Set()) {
  return state.slots.filter((s) => isIdle(s, now) && !s.op && !excluded.has(s.id)
    && (!isProject(s, config) || (!target.preserveProjects && !(target.copy && s.branch === target.branch))));
}

/** 从分支名提取 YYYYMMDD / YYYY-MM-DD / YYYY_MM_DD 日期（返回 UTC 天数），无合理日期返回 null。 */
export function extractBranchDateDay(branch: string): number | null {
  const m = /(?:^|[^\d])(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?:[^\d]|$)/.exec(branch);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return Math.floor(ms / 86_400_000);
}

/** 将分支名拆成去除日期段后的小写词元，用于衡量分支系列/前缀亲缘度。 */
function branchTokens(branch: string): string[] {
  const cleaned = branch.replace(/(?:^|[^\d])20\d{2}[-_]?\d{2}[-_]?\d{2}(?=[^\d]|$)/g, " ");
  return cleaned.toLowerCase().split(/[/_\-.\s]+/).filter(Boolean);
}

/** 结合公共前缀与词元重叠度计算 [0, 1] 亲缘分：前缀段匹配权重更高（如 Release_S2_* 之间高度同源）。 */
export function branchTokenSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a.toLowerCase() === b.toLowerCase()) return 1;
  const ta = branchTokens(a), tb = branchTokens(b);
  if (!ta.length || !tb.length) return 0;
  let prefix = 0;
  const minLen = Math.min(ta.length, tb.length);
  while (prefix < minLen && ta[prefix] === tb[prefix]) prefix += 1;
  const setB = new Set(tb);
  const shared = ta.filter((t) => setB.has(t)).length;
  const jaccard = shared / new Set([...ta, ...tb]).size;
  const prefixRatio = prefix / Math.max(ta.length, tb.length);
  return Math.min(1, prefixRatio * 0.65 + jaccard * 0.35);
}

type SwitchScore = {
  /** 主排序分：越小越接近目标分支，svn switch 增量越少。 */
  distance: number;
  /** 修订号距离（未指定 revision 或槽位无 revision 时为 Infinity）。 */
  revDiff: number;
  /** 最近使用时间戳（越小代表越久未使用，LRU 优先被换出）。 */
  lastUsedMs: number;
  /** 给人看的简短推荐说明。 */
  reason: string;
};

function scoreSwitchSlot(slot: Slot, target: Destination, projectSlot: boolean): SwitchScore {
  const from = slot.branch || "";
  const to = target.branch || "";
  const parsedUsed = slot.lastUsed ? Date.parse(slot.lastUsed) : NaN;
  const lastUsedMs = Number.isFinite(parsedUsed) ? parsedUsed : 0;
  const revDiff = target.revision !== undefined && typeof slot.revision === "number"
    ? Math.abs(slot.revision - target.revision)
    : Number.POSITIVE_INFINITY;
  const poolPrefix = projectSlot ? "工程空闲槽" : "闲置非工程槽";

  if (!from) {
    return { distance: 10_000, revDiff, lastUsedMs, reason: `${poolPrefix}（空分支，可直接切换）` };
  }
  if (from === to) {
    const revNote = Number.isFinite(revDiff) ? `，修订差 ${revDiff}` : "";
    return { distance: 0, revDiff, lastUsedMs, reason: `${poolPrefix}（同分支${revNote}）` };
  }
  const sim = branchTokenSimilarity(from, to);
  const dayFrom = extractBranchDateDay(from);
  const dayTo = extractBranchDateDay(to);
  if (dayFrom !== null && dayTo !== null) {
    const days = Math.abs(dayFrom - dayTo);
    // 同系列分支折合 60 天亲缘奖励，避免跨大版本但日期略近的槽压过同系列近分支。
    const distance = days + Math.round((1 - sim) * 60);
    const series = sim >= 0.6 ? "同系列分支，" : "";
    return { distance, revDiff, lastUsedMs, reason: `${poolPrefix}（${series}日期差 ${days} 天）` };
  }
  if (Number.isFinite(revDiff)) {
    // 无双边日期时按修订距离主排序（每 1000 个修订折合约 1 天量级，加上名称亲缘修正）。
    const distance = 200 + revDiff / 1000 + (1 - sim) * 50;
    return { distance, revDiff, lastUsedMs, reason: `${poolPrefix}（修订差 ${revDiff}）` };
  }
  // 至少一方没有日期（例如 trunk vs 分支）：词元相似度高者优先，其次优先最近修订号（离 HEAD 更近）。
  const distance = 500 + (1 - sim) * 100;
  const detail = sim >= 0.4 ? "名称最接近" : slot.lastUsed ? "按空闲/最久未用" : "空闲可切换";
  return { distance, revDiff, lastUsedMs, reason: `${poolPrefix}（${detail}）` };
}

export function rankPlacement(paths: PoolPaths, state: PoolState, config: PoolConfig, target: Destination, now: Date, excluded: ReadonlySet<string> = new Set()): PlacementPlan {
  const hit = matchingSlot(state, target);
  if (hit) {
    const option: PlacementOption = { mode: "hit", slot: hit.id, path: slotDir(paths, hit), reason: "池中已就绪" };
    if (target.approvedSlot !== undefined && option.slot !== target.approvedSlot) {
      throw new Error(`已批准的槽位 ${target.approvedSlot} 不再可用，请重新确认`);
    }
    if (target.approvedPath !== undefined && option.path !== target.approvedPath) {
      throw new Error("已批准的槽位路径已变化，请重新确认");
    }
    return { branch: target.branch, ...(target.revision === undefined ? {} : { revision: target.revision }), selected: option, candidates: [option] };
  }
  const vhdxMode = Boolean(config.vhdx);
  type Ranked = { option: PlacementOption; tier: number; score: SwitchScore };
  const ranked: Ranked[] = [];
  let reason: string | undefined;
  for (const s of switchCandidates(state, config, target, now, excluded)) {
    const wc = slotDir(paths, s);
    try { assertStorageParent(wc); } catch { continue; }
    const projectSlot = isProject(s, config);
    const score = scoreSwitchSlot(s, target, projectSlot);
    // VHDX 模式下优先复用空槽(-1)与新建差分槽(0)，仅在受限/满槽时回落复用已有分支的空闲槽(1/2)。
    // 物理模式下保持：非工程空闲槽(0) > 工程空闲槽(1) > 新建空槽(2)。
    const tier = vhdxMode ? (!s.branch ? -1 : projectSlot ? 2 : 1) : (projectSlot ? 1 : 0);
    ranked.push({
      tier,
      score,
      option: { mode: "switch", slot: s.id, path: wc, fromBranch: s.branch, fromCopy: s.copy, reason: score.reason },
    });
  }
  if (!hasSlotLimit(config) || state.slots.length < config.maxSlots) {
    const id = nextSlotId(state);
    try {
      const createReason = vhdxMode ? "新建 VHDX 差分槽位（从隐藏母盘秒建）" : "新建空槽位（需全量检出）";
      ranked.push({
        tier: vhdxMode ? 0 : 2,
        score: { distance: Number.POSITIVE_INFINITY, revDiff: Number.POSITIVE_INFINITY, lastUsedMs: 0, reason: createReason },
        option: { mode: "create", slot: id, path: selectSlotPath(paths, state, id, config.storage), reason: createReason },
      });
    } catch (error) { reason = error instanceof Error ? error.message : String(error); }
  }
  ranked.sort((a, b) => a.tier - b.tier
    || a.score.distance - b.score.distance
    || a.score.revDiff - b.score.revDiff
    || a.score.lastUsedMs - b.score.lastUsedMs
    || a.option.slot.localeCompare(b.option.slot));
  const candidates = ranked.map((r) => r.option);
  let selected = candidates[0] ?? null;
  if (target.approvedSlot !== undefined) {
    const approved = candidates.find((c) => c.slot === target.approvedSlot) ?? null;
    if (!approved) {
      throw new Error(`已批准的槽位 ${target.approvedSlot} 不再可用，请重新确认`);
    }
    if (target.approvedPath !== undefined && approved.path !== target.approvedPath) {
      throw new Error("已批准的槽位路径已变化，请重新确认");
    }
    selected = approved;
  } else if (target.approvedPath !== undefined && selected && selected.path !== target.approvedPath) {
    throw new Error("已批准的槽位路径已变化，请重新确认");
  }
  return { branch: target.branch, ...(target.revision === undefined ? {} : { revision: target.revision }), selected, candidates, ...(reason && !selected ? { reason } : {}) };
}

export function pegUrl(config: PoolConfig, branch: string, revision?: number): string {
  const url = branchUrl(config, branch);
  return revision === undefined ? url : `${url}@${revision}`;
}
