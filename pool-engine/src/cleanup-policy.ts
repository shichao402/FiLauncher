/** 备份匹配纯函数；备份策略由工程准备工具提供，池引擎不再从 pool.toml 读取。 */
import path from "node:path";

export type BackupPolicy = { directories: string[]; patterns: string[]; preserveDirectories: string[] };

function normalizeRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
}

export function preserveMatcher(policy: BackupPolicy) {
  const entries = policy.preserveDirectories.map(normalizeRel).filter(Boolean);
  return (rel: string) => {
    const norm = normalizeRel(rel);
    return entries.some((entry) => norm === entry || norm.startsWith(`${entry}/`));
  };
}

export function preserveAncestorMatcher(policy: BackupPolicy) {
  const entries = policy.preserveDirectories.map(normalizeRel).filter((e) => e.includes("/"));
  return (rel: string) => {
    const norm = normalizeRel(rel);
    return entries.some((entry) => entry.startsWith(`${norm}/`));
  };
}

/** 只支持 * 和 ?，按字符匹配，不运行用户正则。 */
function matchesName(pattern: string, name: string): boolean {
  let i = 0, j = 0, star = -1, consumed = 0;
  while (j < name.length) {
    if (i < pattern.length && pattern[i] !== "*" && (pattern[i] === "?" || pattern[i] === name[j])) { i++; j++; }
    else if (pattern[i] === "*") { star = i++; consumed = j; }
    else if (star >= 0) { i = star + 1; j = ++consumed; }
    else return false;
  }
  while (pattern[i] === "*") i++;
  return i === pattern.length;
}

export function backupMatcher(policy: BackupPolicy) {
  const directories = policy.directories.map((p) => p.toLowerCase());
  const patterns = policy.patterns.map((p) => p.toLowerCase());
  const preserve = preserveMatcher(policy);
  const under = (file: string, dir: string) => file.startsWith(`${dir}/`);
  return {
    preserve,
    matches(file: string) {
      const rel = file.toLowerCase();
      return !preserve(rel) && directories.some((dir) => under(rel, dir)) && patterns.some((p) => matchesName(p, path.posix.basename(rel)));
    },
    mayContain(dir: string) {
      const rel = dir.toLowerCase();
      return !preserve(rel) && directories.some((p) => p === rel || under(p, rel) || under(rel, p));
    },
  };
}
