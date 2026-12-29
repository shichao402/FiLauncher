/**
 * 读取并校验 `<池根>/pool.toml`：规格见 docs/pool-v2.md。
 * 配置是唯一事实源；旧格式与未知字段一律拒绝，不做兼容。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse, TomlError } from "smol-toml";
import { UsageError } from "../shared/cli";

export type StorageRoot = { path: string; minFreeGiB: number };
export type VhdxConfig = {
  storeRoot: string;
  storeRoots: string[];
  baseBlockSizeMB: number;
  childBlockSizeMB: number;
  defaultBaseSizeGB: number;
  maintRoot: string;
};
export type AutoExpandConfig = {
  maxPerBranch: number | null;
  defaultKeep: number;
  keepByBranch: Record<string, number>;
  minBaseFreeGiB: number;
};
export type PoolConfig = {
  maxSlots: number | null;
  defaultTtl: string;
  svnRoot: string;
  projects: string[];
  branches: { pattern: string; listFrom: string[]; recentDays: number };
  aliases: Record<string, string>;
  tags: string[];
  patchRetentionDays: number;
  storage: { roots: StorageRoot[]; minFreeGiB: number };
  vhdx?: VhdxConfig;
  autoExpand?: AutoExpandConfig;
  variables: Record<string, string>;
};

export class ConfigError extends UsageError {}

export function hasSlotLimit(config: Pick<PoolConfig, "maxSlots">): config is { maxSlots: number } {
  return typeof config.maxSlots === "number" && config.maxSlots > 0;
}

export const CONFIG_FILE = "pool.toml";

const TOP_KEYS = new Set(["maxSlots", "defaultTtl", "svnRoot", "projects", "branches", "aliases", "tags", "patchRetentionDays", "storage", "vhdx", "autoExpand", "variables"]);
const BRANCH_KEYS = new Set(["pattern", "listFrom", "recentDays"]);
const STORAGE_KEYS = new Set(["roots", "minFreeGiB"]);
const ROOT_KEYS = new Set(["path", "minFreeGiB"]);
const VHDX_KEYS = new Set(["storeRoot", "storeRoots", "baseBlockSizeMB", "childBlockSizeMB", "defaultBaseSizeGB", "maintRoot"]);
const AUTO_EXPAND_KEYS = new Set(["maxPerBranch", "defaultKeep", "keepByBranch", "minBaseFreeGiB"]);

export const TTL_RE = /^(\d+)(m|h|d|w)$/;

export function isTtl(value: string): boolean {
  return value === "forever" || (TTL_RE.test(value) && Number(value.match(TTL_RE)![1]) > 0);
}

export function leaseUntil(ttl: string, now: Date): string {
  if (ttl === "forever") return "forever";
  const match = ttl.match(TTL_RE);
  if (!match || Number(match[1]) <= 0) throw new UsageError(`保留时长不合法：${ttl}`);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[match[2] as "m" | "h" | "d" | "w"];
  return new Date(now.getTime() + Number(match[1]) * unit).toISOString();
}

export function lineOf(text: string, section: string, key?: string): number | undefined {
  const lines = text.split(/\r?\n/);
  let current = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const header = line.match(/^\[\s*([^\]]+?)\s*\]/);
    if (header) {
      current = header[1];
      if (!key && current === section) return i + 1;
      continue;
    }
    if (!key) continue;
    if (current === section && new RegExp(`^["']?${escapeRe(key)}["']?\\s*=`).test(line)) return i + 1;
    if (current === "" && section && new RegExp(`^${escapeRe(section)}\\.${escapeRe(key)}\\s*=`).test(line)) return i + 1;
  }
  return undefined;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseConfig(text: string): PoolConfig {
  let raw: Record<string, unknown>;
  try {
    raw = parse(text) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof TomlError) {
      throw new ConfigError(`${CONFIG_FILE} 第 ${error.line} 行：${error.message.split("\n")[0]}`);
    }
    throw new ConfigError(`${CONFIG_FILE} 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const fail = (section: string, key: string | undefined, message: string): never => {
    const line = lineOf(text, section, key);
    const field = [section, key].filter(Boolean).join(".");
    throw new ConfigError(`${CONFIG_FILE}${line ? ` 第 ${line} 行` : ""} ${field}：${message}`);
  };

  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) fail("", key, "未知字段（0.2.0 断代后不接受旧格式）");
  }

  const int = (section: string, key: string, value: unknown, fallback: number | undefined, min: number): number => {
    if (value === undefined) {
      if (fallback === undefined) fail(section, undefined, `缺少 ${key}`);
      return fallback!;
    }
    const n = typeof value === "bigint" ? Number(value) : value;
    if (typeof n !== "number" || !Number.isInteger(n) || n < min) fail(section, key, `应为不小于 ${min} 的整数`);
    return n as number;
  };
  const str = (section: string, key: string, value: unknown, fallback?: string): string => {
    if (value === undefined) {
      if (fallback === undefined) fail(section, key, "缺少该字段");
      return fallback!;
    }
    if (typeof value !== "string" || value.trim() === "") fail(section, key, "应为非空字符串");
    return (value as string).trim();
  };
  const strList = (section: string, key: string, value: unknown): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
      fail(section, key, "应为非空字符串数组");
    }
    return (value as string[]).map((v) => v.trim());
  };
  const table = (key: string, allowed: Set<string>): Record<string, unknown> => {
    const value = raw[key];
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) fail("", key, `应为表（[${key}]）`);
    for (const k of Object.keys(value as object)) if (!allowed.has(k)) fail(key, k, "未知字段");
    return value as Record<string, unknown>;
  };

  let maxSlots: number | null = null;
  if (raw.maxSlots !== undefined) {
    const parsedMax = int("", "maxSlots", raw.maxSlots, undefined, 0);
    if (parsedMax > 99) fail("", "maxSlots", "不能超过 99");
    maxSlots = parsedMax > 0 ? parsedMax : null;
  }
  const defaultTtl = str("", "defaultTtl", raw.defaultTtl, "1d");
  if (!isTtl(defaultTtl)) fail("", "defaultTtl", "应为 30m、12h、1d、2w 或 forever");
  if (raw.svnRoot === undefined) fail("", undefined, "缺少 svnRoot");
  const svnRoot = str("", "svnRoot", raw.svnRoot).replace(/\/+$/, "");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(svnRoot)) fail("", "svnRoot", "应为仓库 URL");
  const projects = strList("", "projects", raw.projects);
  const patchRetentionDays = int("", "patchRetentionDays", raw.patchRetentionDays, 30, 1);

  const b = table("branches", BRANCH_KEYS);
  const pattern = str("branches", "pattern", b.pattern, "branches/{name}").replace(/^\/+|\/+$/g, "");
  if (!pattern.includes("{name}")) fail("branches", "pattern", "必须包含 {name}");
  const listFrom = strList("branches", "listFrom", b.listFrom).map((p) => p.replace(/^\/+|\/+$/g, ""));
  const recentDays = int("branches", "recentDays", b.recentDays, 30, 1);

  const a = table("aliases", new Set(Object.keys((raw.aliases as object) ?? {})));
  const aliases: Record<string, string> = {};
  for (const [name, value] of Object.entries(a)) {
    aliases[name] = str("aliases", name, value).replace(/^\/+|\/+$/g, "");
  }

  const tags = strList("", "tags", raw.tags);
  if (tags.length > 32 || tags.some((t) => t.length > 64 || /[\r\n]/.test(t))) fail("", "tags", "最多 32 个标签，每个不超过 64 字符且不含换行");

  for (const name of projects) {
    if (!isBranchName(name)) fail("", "projects", `分支名不合法：${name}`);
  }
  const storage = parseStorage(table("storage", STORAGE_KEYS), fail, int);
  const vhdx = raw.vhdx !== undefined ? parseVhdx(table("vhdx", VHDX_KEYS), fail, int, str) : undefined;
  const autoExpand = raw.autoExpand !== undefined ? parseAutoExpand(table("autoExpand", AUTO_EXPAND_KEYS), fail, int) : undefined;
  const variables = parseVariables(raw.variables, fail);

  return {
    maxSlots,
    defaultTtl,
    svnRoot,
    projects: [...new Set(projects)],
    branches: { pattern, listFrom, recentDays },
    aliases,
    tags,
    patchRetentionDays,
    storage,
    ...(vhdx ? { vhdx } : {}),
    ...(autoExpand ? { autoExpand } : {}),
    variables,
  };
}

function isPowerOfTwoMB(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= 256 && (n & (n - 1)) === 0;
}

function normalizeVhdxDir(dirRaw: string, key: string, fail: Fail): string {
  const trimmed = dirRaw.trim();
  if (!trimmed || !path.isAbsolute(trimmed) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(trimmed))) {
    fail("vhdx", key, `应为本机绝对目录：${dirRaw}`);
  }
  if (path.resolve(trimmed) === path.parse(path.resolve(trimmed)).root || /[\u0000-\u001f]/.test(trimmed)) {
    fail("vhdx", key, `不能使用盘根或含控制字符的目录：${dirRaw}`);
  }
  return path.normalize(trimmed).replace(/[\\/]+$/, "");
}

function parseVhdx(
  raw: Record<string, unknown>,
  fail: Fail,
  int: Int,
  str: (section: string, key: string, value: unknown, fallback?: string) => string,
): VhdxConfig {
  const collected: string[] = [];
  const seen = new Set<string>();
  const pushRoot = (candidate: string, key: string) => {
    const norm = normalizeVhdxDir(candidate, key, fail);
    const k = storageKey(norm);
    if (!seen.has(k)) {
      seen.add(k);
      collected.push(norm);
    }
  };
  if (raw.storeRoots !== undefined) {
    if (!Array.isArray(raw.storeRoots) || raw.storeRoots.length === 0) {
      fail("vhdx", "storeRoots", "应为非空字符串数组");
    }
    for (const item of raw.storeRoots) {
      if (typeof item !== "string" || !item.trim()) {
        fail("vhdx", "storeRoots", "每项应为非空目录字符串");
      }
      pushRoot(item, "storeRoots");
    }
  }
  if (raw.storeRoot !== undefined) {
    const storeRootRaw = str("vhdx", "storeRoot", raw.storeRoot);
    pushRoot(storeRootRaw, "storeRoot");
  }
  if (collected.length === 0) {
    fail("vhdx", "storeRoot", "缺少 storeRoot 或 storeRoots");
  }
  const storeRoot = collected[0];
  const baseBlockSizeMB = int("vhdx", "baseBlockSizeMB", raw.baseBlockSizeMB, 4, 1);
  if (!isPowerOfTwoMB(baseBlockSizeMB)) fail("vhdx", "baseBlockSizeMB", "应为 1..256 之间的 2 的幂");
  const childBlockSizeMB = int("vhdx", "childBlockSizeMB", raw.childBlockSizeMB, 1, 1);
  if (!isPowerOfTwoMB(childBlockSizeMB)) fail("vhdx", "childBlockSizeMB", "应为 1..256 之间的 2 的幂");
  const defaultBaseSizeGB = int("vhdx", "defaultBaseSizeGB", raw.defaultBaseSizeGB, 1400, 100);
  if (defaultBaseSizeGB > 65536) fail("vhdx", "defaultBaseSizeGB", "应为 100..65536 之间的整数");

  let maintRoot = path.join(storeRoot, ".maint");
  if (raw.maintRoot !== undefined) {
    maintRoot = normalizeVhdxDir(str("vhdx", "maintRoot", raw.maintRoot), "maintRoot", fail);
  }
  return { storeRoot, storeRoots: collected, baseBlockSizeMB, childBlockSizeMB, defaultBaseSizeGB, maintRoot };
}

function parseAutoExpand(raw: Record<string, unknown>, fail: Fail, int: Int): AutoExpandConfig {
  let maxPerBranch: number | null = null;
  if (raw.maxPerBranch !== undefined) {
    const parsed = int("autoExpand", "maxPerBranch", raw.maxPerBranch, undefined, 0);
    if (parsed > 99) fail("autoExpand", "maxPerBranch", "不能超过 99");
    maxPerBranch = parsed > 0 ? parsed : null;
  }
  const defaultKeep = int("autoExpand", "defaultKeep", raw.defaultKeep, 1, 0);
  if (defaultKeep > 99) fail("autoExpand", "defaultKeep", "不能超过 99");

  const keepByBranch: Record<string, number> = {};
  if (raw.keepByBranch !== undefined) {
    const val = raw.keepByBranch;
    if (!val || typeof val !== "object" || Array.isArray(val) || val instanceof Date) {
      fail("autoExpand", "keepByBranch", "应为表（{ trunk = 4 }）");
    }
    for (const [branch, count] of Object.entries(val as Record<string, unknown>)) {
      if (!isBranchName(branch)) fail("autoExpand", `keepByBranch.${branch}`, `分支名不合法：${branch}`);
      const n = typeof count === "bigint" ? Number(count) : count;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 99) {
        fail("autoExpand", `keepByBranch.${branch}`, "应为 0..99 之间的整数");
      }
      keepByBranch[branch] = n;
    }
  }

  const minBaseFreeGiB = int("autoExpand", "minBaseFreeGiB", raw.minBaseFreeGiB, 100, 0);
  if (minBaseFreeGiB > 10000) fail("autoExpand", "minBaseFreeGiB", "应为 0..10000 之间的整数");

  return { maxPerBranch, defaultKeep, keepByBranch, minBaseFreeGiB };
}

type Fail = (section: string, key: string | undefined, message: string) => never;
type Int = (section: string, key: string, value: unknown, fallback: number | undefined, min: number) => number;

/** [variables] 段：池级自定义变量，键为小写字母/数字/下划线，值须为单行字符串。 */
function parseVariables(raw: unknown, fail: Fail): Record<string, string> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw instanceof Date) fail("", "variables", "应为表（[variables]）");
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as object)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) fail("variables", key, "变量名只能是小写字母、数字和下划线，且以字母开头");
    if (typeof value !== "string" || /[\r\n\x00-\x1f]/.test(value) || value.length > 512) fail("variables", key, "变量值须为单行字符串，最长 512 字符");
    out[key] = value;
  }
  return out;
}

function storageKey(p: string): string {
  const normalized = path.normalize(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function parseStorage(disk: Record<string, unknown>, fail: Fail, int: Int): PoolConfig["storage"] {
  const minFreeGiB = int("storage", "minFreeGiB", disk.minFreeGiB, 0, 0);
  if (disk.roots === undefined) fail("storage", undefined, "缺少 [storage].roots");
  if (!Array.isArray(disk.roots) || disk.roots.length === 0) fail("storage", "roots", "应为非空数组");
  const roots: StorageRoot[] = [];
  const seen = new Map<string, StorageRoot>();
  for (const item of disk.roots as unknown[]) {
    let dir: unknown = item;
    let min = minFreeGiB;
    if (item && typeof item === "object" && !Array.isArray(item) && !(item instanceof Date)) {
      const entry = item as Record<string, unknown>;
      for (const k of Object.keys(entry)) if (!ROOT_KEYS.has(k)) fail("storage", "roots", `未知字段 ${k}`);
      dir = entry.path;
      if (entry.minFreeGiB !== undefined) {
        const n = typeof entry.minFreeGiB === "bigint" ? Number(entry.minFreeGiB) : entry.minFreeGiB;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 0) fail("storage", "roots", "minFreeGiB 应为不小于 0 的整数");
        min = n as number;
      }
    }
    if (typeof dir !== "string" || dir.trim() === "") fail("storage", "roots", "每项应为目录字符串或 { path, minFreeGiB }");
    const root = (dir as string).trim();
    if (!path.isAbsolute(root) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(root))) fail("storage", "roots", `应为本机绝对目录：${root}`);
    if (path.resolve(root) === path.parse(path.resolve(root)).root || /[\u0000-\u001f]/.test(root)) fail("storage", "roots", `不能使用盘根或含控制字符的目录：${root}`);
    const value: StorageRoot = { path: path.normalize(root), minFreeGiB: min };
    const prev = seen.get(storageKey(root));
    if (prev) {
      if (prev.minFreeGiB !== min) fail("storage", "roots", `${root} 重复且下限不同`);
      continue;
    }
    seen.set(storageKey(root), value);
    roots.push(value);
  }
  return { roots, minFreeGiB };
}

export function configPath(root: string): string {
  return path.join(root, CONFIG_FILE);
}

export function loadConfig(root: string): PoolConfig {
  const file = configPath(root);
  if (!existsSync(file)) throw new ConfigError(`池根 ${root} 下没有 ${CONFIG_FILE}`);
  return validateConfigForPool(root, parseConfig(readFileSync(file, "utf8")));
}

function validateConfigForPool(root: string, config: PoolConfig): PoolConfig {
  const pool = storageKey(path.resolve(root));
  for (const r of config.storage.roots) {
    const target = storageKey(path.resolve(r.path));
    const relInPool = path.relative(pool, target);
    if (relInPool === "" || (relInPool !== ".." && !relInPool.startsWith(`..${path.sep}`) && !path.isAbsolute(relInPool))) {
      throw new ConfigError(`${CONFIG_FILE} storage.roots：${r.path} 在池定义目录 ${root} 里面`);
    }
    const relContainsPool = path.relative(target, pool);
    if (relContainsPool === "" || (relContainsPool !== ".." && !relContainsPool.startsWith(`..${path.sep}`) && !path.isAbsolute(relContainsPool))) {
      throw new ConfigError(`${CONFIG_FILE} storage.roots：${r.path} 不能包含池定义目录 ${root}`);
    }
  }
  if (config.vhdx) {
    const rootsToCheck = config.vhdx.storeRoots.length ? config.vhdx.storeRoots : [config.vhdx.storeRoot];
    for (const sr of rootsToCheck) {
      const storeKey = storageKey(path.resolve(sr));
      const relInPool = path.relative(pool, storeKey);
      if (relInPool === "" || (relInPool !== ".." && !relInPool.startsWith(`..${path.sep}`) && !path.isAbsolute(relInPool))) {
        throw new ConfigError(`${CONFIG_FILE} vhdx.storeRoot：${sr} 不能在池定义目录 ${root} 里面`);
      }
      const relContainsPool = path.relative(storeKey, pool);
      if (relContainsPool === "" || (relContainsPool !== ".." && !relContainsPool.startsWith(`..${path.sep}`) && !path.isAbsolute(relContainsPool))) {
        throw new ConfigError(`${CONFIG_FILE} vhdx.storeRoot：${sr} 不能包含池定义目录 ${root}`);
      }
    }
  }
  return config;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** 仅替换 pool.toml 的 [storage] 段，完整保留注释、换行风格与其他配置段。 */
export function updateStorageConfigText(text: string, roots: StorageRoot[], minFreeGiB: number): string {
  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);

  const block: string[] = [
    "[storage]",
    "roots = [",
    ...roots.map((r) => `  { path = ${tomlString(path.normalize(r.path))}, minFreeGiB = ${r.minFreeGiB} },`),
    "]",
    `minFreeGiB = ${minFreeGiB}`,
  ];

  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const header = trimmed.match(/^\[\s*([^\]]+?)\s*\]/);
    if (!header) continue;
    if (start === -1) {
      if (header[1] === "storage") start = i;
    } else {
      end = i;
      break;
    }
  }

  let nextLines: string[];
  if (start !== -1) {
    // 保留段尾空行（如果下一个 section 前原本有空行）
    const hadTrailingBlank = end < lines.length && end > start && lines[end - 1].trim() === "";
    const replacement = hadTrailingBlank ? [...block, ""] : block;
    nextLines = [...lines.slice(0, start), ...replacement, ...lines.slice(end)];
  } else {
    // 处理点分写法 storage.roots / storage.minFreeGiB（若存在，剥离顶层 storage.* 后追加 [storage] 段）
    const kept: string[] = [];
    let inTop = true;
    let skippingArray = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[\s*[^\]]+\s*\]/.test(trimmed)) inTop = false;
      if (skippingArray) {
        if (trimmed.includes("]")) skippingArray = false;
        continue;
      }
      if (inTop && /^storage\.(roots|minFreeGiB)\s*=/.test(trimmed)) {
        if (trimmed.includes("[") && !trimmed.includes("]")) skippingArray = true;
        continue;
      }
      kept.push(line);
    }
    while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
    nextLines = kept.length > 0 ? [...kept, "", ...block, ""] : [...block, ""];
  }

  let out = nextLines.join(eol);
  if (!out.endsWith(eol)) out += eol;
  return (hasBom ? "\uFEFF" : "") + out;
}

/** 校验并原子写回 pool.toml 的 [storage] 段，返回重新解析后的 PoolConfig。 */
export function saveStorageConfig(root: string, roots: StorageRoot[], minFreeGiB: number): PoolConfig {
  const file = configPath(root);
  if (!existsSync(file)) throw new ConfigError(`池根 ${root} 下没有 ${CONFIG_FILE}`);
  const original = readFileSync(file, "utf8");
  const updated = updateStorageConfigText(original, roots, minFreeGiB);
  const parsed = validateConfigForPool(root, parseConfig(updated));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, updated, "utf8");
  renameSync(tmp, file);
  return parsed;
}

/** 仅替换/追加/移除 pool.toml 的 [vhdx] 段，完整保留注释、换行风格与其他配置段。 */
export function updateVhdxConfigText(text: string, vhdx: VhdxConfig | null): string {
  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);

  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const header = trimmed.match(/^\[\s*([^\]]+?)\s*\]/);
    if (!header) continue;
    if (start === -1) {
      if (header[1] === "vhdx") start = i;
    } else {
      end = i;
      break;
    }
  }

  let nextLines: string[];
  if (vhdx === null) {
    if (start !== -1) {
      const before = lines.slice(0, start);
      while (before.length > 0 && before[before.length - 1].trim() === "") before.pop();
      const after = lines.slice(end);
      nextLines = after.length > 0 ? [...before, "", ...after] : before;
    } else {
      nextLines = lines;
    }
  } else {
    const roots = vhdx.storeRoots.length ? vhdx.storeRoots : [vhdx.storeRoot];
    const block: string[] = [
      "[vhdx]",
      `storeRoot = ${tomlString(path.normalize(roots[0]).replace(/[\\/]+$/, ""))}`,
      `storeRoots = [`,
      ...roots.map((r) => `  ${tomlString(path.normalize(r).replace(/[\\/]+$/, ""))},`),
      `]`,
      `baseBlockSizeMB = ${vhdx.baseBlockSizeMB}`,
      `childBlockSizeMB = ${vhdx.childBlockSizeMB}`,
      `defaultBaseSizeGB = ${vhdx.defaultBaseSizeGB}`,
    ];
    if (start !== -1) {
      const hadTrailingBlank = end < lines.length && end > start && lines[end - 1].trim() === "";
      const replacement = hadTrailingBlank ? [...block, ""] : block;
      nextLines = [...lines.slice(0, start), ...replacement, ...lines.slice(end)];
    } else {
      const kept = [...lines];
      while (kept.length > 0 && kept[kept.length - 1].trim() === "") kept.pop();
      nextLines = kept.length > 0 ? [...kept, "", ...block, ""] : [...block, ""];
    }
  }

  let out = nextLines.join(eol);
  if (!out.endsWith(eol)) out += eol;
  return (hasBom ? "\uFEFF" : "") + out;
}

/** 校验并原子写回或移除 pool.toml 的 [vhdx] 段，返回重新解析后的 PoolConfig。 */
export function saveVhdxConfig(root: string, vhdx: VhdxConfig | null): PoolConfig {
  const file = configPath(root);
  if (!existsSync(file)) throw new ConfigError(`池根 ${root} 下没有 ${CONFIG_FILE}`);
  const original = readFileSync(file, "utf8");
  const updated = updateVhdxConfigText(original, vhdx);
  const parsed = validateConfigForPool(root, parseConfig(updated));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, updated, "utf8");
  renameSync(tmp, file);
  return parsed;
}

export function isBranchName(name: string): boolean {
  if (!name || name !== name.trim()) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(name)) return false;
  if (name.startsWith("/") || name.includes("://")) return false;
  return !name.split("/").some((part) => part === "" || part === "." || part === "..");
}

export function branchPath(config: PoolConfig, name: string): string {
  return config.aliases[name] ?? config.branches.pattern.replace("{name}", name);
}

export function branchUrl(config: PoolConfig, name: string): string {
  return `${config.svnRoot}/${branchPath(config, name)}`;
}

export function branchFromPath(config: PoolConfig, repoPath: string): string | undefined {
  const rel = repoPath.replace(/^\/+|\/+$/g, "");
  for (const [name, value] of Object.entries(config.aliases)) {
    if (value === rel) return name;
  }
  const [prefix, suffix] = config.branches.pattern.split("{name}");
  if (rel.length > prefix.length + suffix.length && rel.startsWith(prefix) && rel.endsWith(suffix)) {
    const name = rel.slice(prefix.length, rel.length - suffix.length);
    if (isBranchName(name)) return name;
  }
  return undefined;
}

export function branchFromUrl(config: PoolConfig, url: string): string | undefined {
  const a = safeDecode(url).replace(/\/+$/, "");
  const root = safeDecode(config.svnRoot);
  if (!a.startsWith(`${root}/`)) return undefined;
  return branchFromPath(config, a.slice(root.length + 1));
}

export function sameUrl(a: string, b: string): boolean {
  return safeDecode(a).replace(/\/+$/, "") === safeDecode(b).replace(/\/+$/, "");
}

function safeDecode(url: string): string {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}
