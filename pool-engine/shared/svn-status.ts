import { existsSync } from "node:fs";
import path from "node:path";

export type SvnStatusEntry = {
  path: string;
  wcItem: string;
  reposItem?: string;
  wcLocked?: boolean;
};

const LOCAL_WRITE_ITEMS = new Set([
  "modified",
  "added",
  "deleted",
  "replaced",
  "conflicted",
  "missing",
  "incomplete",
  "obstructed",
]);

const INCOMING_WRITE_ITEMS = new Set(["modified", "added", "deleted", "replaced"]);

const LOCK_PRONE_EXT = new Set([
  ".dll",
  ".exe",
  ".pdb",
  ".mdb",
  ".so",
  ".dylib",
  ".lib",
  ".sys",
  ".ocx",
  ".pyd",
  ".node",
  ".unity3d",
  ".resource",
  ".bundle",
  ".pak",
  ".dat",
  ".db",
  ".sqlite",
  ".lock",
]);

/** Restart Manager 单次会话不宜塞太多路径；超出时优先二进制/锁文件。 */
export const MAX_LOCK_PROBE_FILES = 2048;

export function parseSvnStatusXml(xml: string): SvnStatusEntry[] {
  const entries: SvnStatusEntry[] = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const pathAttr = /(?:^|\s)path="([^"]*)"/i.exec(match[1]);
    if (!pathAttr) {
      continue;
    }
    const body = match[2];
    const wc = /<wc-status\b([^>]*)>/i.exec(body);
    const repos = /<repos-status\b([^>]*)>/i.exec(body);
    const wcItem = attr(wc?.[1], "item") ?? "none";
    const reposItem = attr(repos?.[1], "item");
    const wcLocked = attr(wc?.[1], "wc-locked") === "true";
    entries.push({
      path: decodeXml(pathAttr[1]),
      wcItem,
      ...(reposItem ? { reposItem } : {}),
      ...(wcLocked ? { wcLocked: true } : {}),
    });
  }
  return entries;
}

function attr(source: string | undefined, name: string): string | undefined {
  if (!source) {
    return undefined;
  }
  return new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i").exec(source)?.[1];
}

/** `svn status --xml` 的单个条目（工作副本侧）。path 为 svn 输出原样，正斜杠。 */
export type StatusItem = {
  path: string;
  item: string;
  props: string;
  treeConflicted: boolean;
  wcLocked: boolean;
  switched: boolean;
  /** 带历史的添加（`A +`），树冲突 delete×edit 的本地一侧就是这种。 */
  copied: boolean;
  /** 本工作副本持有 svn lock 令牌（外部锁）。 */
  locked: boolean;
};

export function parseStatusItems(xml: string): StatusItem[] {
  const out: StatusItem[] = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml))) {
    const p = /\bpath="([^"]*)"/.exec(match[1])?.[1];
    const wc = /<wc-status\b([^>]*)>([\s\S]*?)<\/wc-status>|<wc-status\b([^>]*)\/>/.exec(match[2]);
    if (p === undefined || !wc) continue;
    const attrs = wc[1] ?? wc[3] ?? "";
    const body = wc[2] ?? "";
    const get = (name: string): string | undefined => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];
    out.push({
      path: decodeXml(p).replace(/\\/g, "/"),
      item: get("item") ?? "normal",
      props: get("props") ?? "none",
      treeConflicted: get("tree-conflicted") === "true",
      wcLocked: get("wc-locked") === "true",
      switched: get("switched") === "true",
      copied: get("copied") === "true",
      locked: /<lock>/.test(body),
    });
  }
  return out;
}

/**
 * 增量流式解析 `svn status --xml` 输出，避免超大工作副本（>512 MiB XML）
 * 撑爆 V8 字符串上限导致 `RangeError: Invalid string length`。
 */
export class SvnStatusXmlStream {
  private buf = "";
  private readonly items: StatusItem[] = [];

  push(chunk: string): void {
    if (!chunk) return;
    this.buf += chunk;
    let searchFrom = 0;
    while (true) {
      const start = this.buf.indexOf("<entry", searchFrom);
      if (start < 0) {
        this.buf = this.buf.length > 6 ? this.buf.slice(this.buf.length - 6) : this.buf;
        return;
      }
      const afterTag = this.buf[start + 6];
      if (afterTag !== undefined && !/[\s>]/.test(afterTag)) {
        searchFrom = start + 6;
        continue;
      }
      const end = this.buf.indexOf("</entry>", start);
      if (end < 0) {
        if (start > 0) this.buf = this.buf.slice(start);
        return;
      }
      const block = this.buf.slice(start, end + 8);
      for (const item of parseStatusItems(block)) {
        this.items.push(item);
      }
      searchFrom = end + 8;
      if (searchFrom >= this.buf.length) {
        this.buf = "";
        return;
      }
    }
  }

  finish(): StatusItem[] {
    if (this.buf.includes("</entry>")) {
      for (const item of parseStatusItems(this.buf)) {
        this.items.push(item);
      }
    }
    this.buf = "";
    return this.items;
  }
}

/** svn 输出的路径（绝对，或在 cwd 之下时相对 cwd）转成相对工作副本根、正斜杠；根本身为 "."。 */
export function relativeTo(wc: string, p: string, cwd?: string): string {
  const resolved = Boolean(cwd) && !path.isAbsolute(p);
  const norm = (resolved ? path.resolve(cwd!, p) : p).replace(/\\/g, "/");
  // 相对路径 resolve 后带盘符（win32），根目录也同样 resolve 才能比较
  const root = (resolved ? path.resolve(wc) : wc).replace(/\\/g, "/").replace(/\/+$/, "");
  const fold = (s: string): string => (process.platform === "win32" ? s.toLowerCase() : s);
  if (fold(norm) === fold(root)) return ".";
  if (fold(norm).startsWith(`${fold(root)}/`)) return norm.slice(root.length + 1);
  return norm;
}

export function decodeXml(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function relativeFromStatusPath(entryPath: string): string {
  return entryPath.replace(/\//g, path.sep);
}

/** revert / cleanup 会改写的本地脏路径。 */
export function revertWriteRelatives(entries: SvnStatusEntry[]): string[] {
  const found = new Set<string>();
  for (const entry of entries) {
    if (LOCAL_WRITE_ITEMS.has(entry.wcItem)) {
      found.add(relativeFromStatusPath(entry.path));
    }
  }
  return [...found];
}

/**
 * 完成 update 后可能被改写的路径：远端有差异的条目。
 * 本地-only 修改通常不会被 update 覆盖，除非随后走 revert。
 */
export function updateWriteRelatives(entries: SvnStatusEntry[], includeRevertLocal: boolean): string[] {
  const found = new Set<string>();
  for (const entry of entries) {
    if (entry.reposItem && INCOMING_WRITE_ITEMS.has(entry.reposItem)) {
      found.add(relativeFromStatusPath(entry.path));
      continue;
    }
    if (includeRevertLocal && LOCAL_WRITE_ITEMS.has(entry.wcItem)) {
      found.add(relativeFromStatusPath(entry.path));
    }
  }
  return [...found];
}

export function prioritizeLockTargets(rels: string[]): string[] {
  const lockProne: string[] = [];
  const rest: string[] = [];
  for (const rel of rels) {
    if (isLockProne(rel)) {
      lockProne.push(rel);
    } else {
      rest.push(rel);
    }
  }
  return [...lockProne, ...rest].slice(0, MAX_LOCK_PROBE_FILES);
}

export function isLockProne(rel: string): boolean {
  return LOCK_PRONE_EXT.has(path.extname(rel).toLowerCase());
}

export function svnMetadataPaths(workingCopy: string): string[] {
  return [
    path.join(workingCopy, ".svn", "wc.db"),
    path.join(workingCopy, ".svn", "lock"),
    path.join(workingCopy, "Temp", "UnityLockfile"),
    path.join(workingCopy, "Project", "Temp", "UnityLockfile"),
  ];
}

export function resolveWriteTargets(workingCopy: string, relatives: string[]): string[] {
  const abs = new Set<string>();
  for (const rel of prioritizeLockTargets(relatives)) {
    const file = path.resolve(workingCopy, rel);
    abs.add(file);
    if (!existsSync(file)) {
      abs.add(path.dirname(file));
    }
  }
  for (const extra of svnMetadataPaths(workingCopy)) {
    abs.add(extra);
  }
  abs.add(path.resolve(workingCopy));
  return [...abs];
}

export function isSvnLockError(text: string): boolean {
  const blob = text || "";
  if (/E720032|E720005|E720033|E155004|E200031/.test(blob)) {
    return true;
  }
  return (
    /being used by another process/i.test(blob) ||
    /另一个程序正在使用此文件/.test(blob) ||
    /进程无法访问/.test(blob) ||
    /Access is denied/i.test(blob) ||
    /工作副本被锁定/.test(blob) ||
    /working copy .*locked/i.test(blob)
  );
}

/** svn update 输出里抓冲突路径：前 4 列状态位（文本、属性、锁、树）任一为 C。 */
export function conflictedRelativesFromUpdateOutput(stdout: string): string[] {
  const found: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([ADUCGERB ]{4}) (\S.*)$/.exec(line);
    if (match && match[1].includes("C")) {
      found.push(match[2].trim());
    }
  }
  return [...new Set(found)];
}

/**
 * svn update 输出里的单个条目行：前 4 列是状态位（A/D/U/C/G/E/R 或空格，且不全为空格），
 * 第 5 列空格，后面是路径。"Updating '.':"、"Updated to revision"、"At revision" 都不算。
 */
export function isSvnUpdateItemLine(line: string): boolean {
  const match = /^([ADUCGER ]{4}) (\S.*)$/.exec(line);
  return match !== null && match[1].trim() !== "";
}

/**
 * svn update 进度计数：每识别一个条目行加 1，最多每 intervalMs 推一次进度；
 * total 是 status -u 预估的远端变更数，>0 时给出百分比（封顶 99，完成由 finish 报 100）。
 */
export function createUpdateProgress(options: {
  total: number;
  emit: (message: string, percent?: number | null) => void;
  intervalMs?: number;
  now?: () => number;
}): { line: (line: string) => void; finish: () => void; count: () => number } {
  const intervalMs = options.intervalMs ?? 1000;
  const now = options.now ?? Date.now;
  let count = 0;
  let lastAt = -Infinity;
  const describe = (): { message: string; percent: number | null } => {
    if (options.total > 0) {
      return {
        message: `更新文件 ${count}/${options.total}`,
        percent: Math.min(99, Math.floor((count / options.total) * 100)),
      };
    }
    return { message: `更新文件 ${count}`, percent: null };
  };
  return {
    line: (line) => {
      if (!isSvnUpdateItemLine(line)) return;
      count += 1;
      const at = now();
      if (at - lastAt < intervalMs) return;
      lastAt = at;
      const { message, percent } = describe();
      options.emit(message, percent);
    },
    finish: () => {
      options.emit(`更新完成，共 ${count} 个条目`, 100);
    },
    count: () => count,
  };
}

export function pathsFromSvnError(text: string): string[] {
  const found = new Set<string>();
  const quoted = /'((?:[A-Za-z]:)?[^']*[\\/][^']+)'|"((?:[A-Za-z]:)?[^"]*[\\/][^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(text))) {
    const value = match[1] ?? match[2] ?? "";
    if (value) {
      found.add(value);
    }
  }
  return [...found];
}
