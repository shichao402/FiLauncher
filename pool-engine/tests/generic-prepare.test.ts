import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadBackupPolicyFile, loadSparseFile, parsePreserveList, prepareWorkcopyCli, targetUrl } from "../src/prepare";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTemp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fi-generic-prepare-"));
  tempDirs.push(dir);
  return dir;
}

describe("generic svn-workcopy helpers", () => {
  it("builds standard trunk/branch URLs without project assumptions", () => {
    expect(targetUrl("http://svn.example/repo/", "trunk")).toBe("http://svn.example/repo/trunk");
    expect(targetUrl("http://svn.example/repo", "release-1.0")).toBe("http://svn.example/repo/branches/release-1.0");
    expect(targetUrl("http://svn.example/repo", "branches/feat-a")).toBe("http://svn.example/repo/branches/feat-a");
  });

  it("loads sparse JSON specs and rejects invalid depths or nested exclusions", () => {
    const dir = makeTemp();
    const okPath = path.join(dir, "sparse.json");
    writeFileSync(okPath, JSON.stringify({ root: "files", paths: { src: "infinity", "docs\\tmp": "exclude" } }), "utf8");
    expect(loadSparseFile(okPath)).toEqual({
      root: "files",
      paths: { src: "infinity", "docs/tmp": "exclude" },
    });

    const badPath = path.join(dir, "bad.json");
    writeFileSync(badPath, JSON.stringify({ root: "infinity", paths: { a: "exclude", "a/b": "infinity" } }), "utf8");
    expect(() => loadSparseFile(badPath)).toThrow(/已排除/);
  });

  it("loads backup policy JSON and parses preserve list", () => {
    const dir = makeTemp();
    const policyPath = path.join(dir, "policy.json");
    writeFileSync(policyPath, JSON.stringify({
      directories: ["src"],
      patterns: ["*.ts"],
      preserveDirectories: ["local-notes"],
    }), "utf8");
    expect(loadBackupPolicyFile(policyPath)).toEqual({
      directories: ["src"],
      patterns: ["*.ts"],
      preserveDirectories: ["local-notes"],
    });
    expect(parsePreserveList("a\\b, c/d; e")).toEqual(["a/b", "c/d", "e"]);
  });

  it("rejects first checkout when neither url nor svnRoot is provided", async () => {
    const dir = makeTemp();
    const wc = path.join(dir, "empty-wc");
    mkdirSync(wc, { recursive: true });
    await expect(
      prepareWorkcopyCli(
        { branch: "trunk" },
        {
          cwd: wc,
          workspacePath: wc,
          timeoutMs: 5000,
          logFile: path.join(dir, "t.log"),
          abortSignal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/URL/);
  });
});
