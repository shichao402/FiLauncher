// shared/cli.ts
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// shared/time.ts
function localDate(timezone, at = /* @__PURE__ */ new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(at);
  const year = parts.find((p) => p.type === "year")?.value;
  const month = parts.find((p) => p.type === "month")?.value;
  const day = parts.find((p) => p.type === "day")?.value;
  return `${year}-${month}-${day}`;
}

// shared/validate.ts
function validateToolParams(tool, raw, rawArgs) {
  const errors = [];
  const input = { ...raw ?? {} };
  const specs = tool.params ?? [];
  const known = new Set(specs.map((s) => s.name));
  if (rawArgs && rawArgs.length > 0 && !tool.allowRawArgs) {
    errors.push(`\u5DE5\u5177 ${tool.id} \u4E0D\u5141\u8BB8 raw args`);
  }
  for (const key of Object.keys(input)) {
    if (!known.has(key)) {
      errors.push(`\u672A\u77E5\u53C2\u6570: ${key}`);
    }
  }
  const params = {};
  for (const spec of specs) {
    const has = Object.prototype.hasOwnProperty.call(input, spec.name);
    let value = has ? input[spec.name] : spec.default;
    if (value === void 0 || value === null) {
      if (spec.required) {
        errors.push(`\u7F3A\u5C11\u5FC5\u586B\u53C2\u6570: ${spec.name}`);
      }
      continue;
    }
    const coerced = coerceParam(spec, value);
    if (coerced.error) {
      errors.push(coerced.error);
      continue;
    }
    params[spec.name] = coerced.value;
  }
  return { params, errors };
}
function coerceParam(spec, value) {
  switch (spec.type) {
    case "string":
      if (typeof value !== "string") {
        return { error: `${spec.name} \u5E94\u4E3A string` };
      }
      return { value };
    case "number":
      if (typeof value !== "number" || Number.isNaN(value)) {
        return { error: `${spec.name} \u5E94\u4E3A number` };
      }
      return { value };
    case "boolean":
      if (typeof value !== "boolean") {
        return { error: `${spec.name} \u5E94\u4E3A boolean` };
      }
      return { value };
    case "string[]":
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        return { error: `${spec.name} \u5E94\u4E3A string[]` };
      }
      return { value };
    case "enum": {
      if (typeof value !== "string") {
        return { error: `${spec.name} \u5E94\u4E3A\u679A\u4E3E\u5B57\u7B26\u4E32` };
      }
      if (spec.enum && !spec.enum.includes(value)) {
        return { error: `${spec.name} \u5FC5\u987B\u662F ${spec.enum.join("|")}` };
      }
      return { value };
    }
    default:
      return { error: `${spec.name} \u672A\u77E5\u7C7B\u578B` };
  }
}

// shared/cli.ts
var EXIT = { OK: 0, FAIL: 1, USAGE: 64, UNEXPECTED: 99, INTERRUPTED: 130 };
var FALLBACK_TIMEOUT_MS = 24 * 60 * 6e4;
var UsageError = class extends Error {
};
function usage(manifest2) {
  const ids = manifest2.tools.map((t) => t.id).join(" | ");
  return `\u7528\u6CD5\uFF1Anode dist/pack.mjs <${ids}> --project-root <\u76EE\u5F55> [--dry-run] [--result-json <\u6587\u4EF6>] [--<\u53C2\u6570> <\u503C> ...]`;
}
function kebabToCamel(name) {
  return name.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
}
function parseArgv(manifest2, argv) {
  const toolId = argv[0];
  if (!toolId || toolId.startsWith("-")) {
    throw new UsageError(`\u7F3A\u5C11\u5DE5\u5177\u540D\u3002${usage(manifest2)}`);
  }
  const tool = manifest2.tools.find((t) => t.id === toolId);
  if (!tool) {
    throw new UsageError(`${manifest2.id} \u6CA1\u6709\u5DE5\u5177 ${toolId}\u3002${usage(manifest2)}`);
  }
  const specs = new Map((tool.params ?? []).map((s) => [s.name, s]));
  const params = {};
  let projectRoot;
  let resultJson;
  let dryRun = false;
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      throw new UsageError(`\u591A\u4F59\u7684\u4F4D\u7F6E\u53C2\u6570\uFF1A${token}`);
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq >= 0 ? eq : void 0);
    const inline = eq >= 0 ? token.slice(eq + 1) : void 0;
    const takeValue = () => {
      if (inline !== void 0) return inline;
      const next = argv[i + 1];
      if (next === void 0 || next.startsWith("--")) {
        throw new UsageError(`--${name} \u9700\u8981\u4E00\u4E2A\u503C`);
      }
      i += 1;
      return next;
    };
    const parseBool = () => {
      if (inline === void 0 || inline === "true") return true;
      if (inline === "false") return false;
      throw new UsageError(`--${name} \u53EA\u80FD\u662F --${name} \u6216 --${name}=false`);
    };
    if (name === "project-root") {
      projectRoot = takeValue();
      continue;
    }
    if (name === "result-json") {
      resultJson = takeValue();
      continue;
    }
    if (name === "dry-run") {
      dryRun = parseBool();
      continue;
    }
    const key = kebabToCamel(name);
    const spec = specs.get(key);
    if (!spec) {
      throw new UsageError(`${tool.id} \u6CA1\u6709\u53C2\u6570 --${name}`);
    }
    switch (spec.type) {
      case "boolean":
        params[key] = parseBool();
        break;
      case "number": {
        const raw = takeValue();
        const value = Number(raw);
        if (raw.trim() === "" || Number.isNaN(value)) {
          throw new UsageError(`--${name} \u5E94\u4E3A\u6570\u5B57\uFF1A${raw}`);
        }
        params[key] = value;
        break;
      }
      case "string[]": {
        const list = params[key] ?? [];
        list.push(takeValue());
        params[key] = list;
        break;
      }
      default:
        params[key] = takeValue();
    }
  }
  if (!projectRoot) {
    throw new UsageError(`\u7F3A\u5C11 --project-root\u3002${usage(manifest2)}`);
  }
  const { errors } = validateToolParams(tool, params);
  if (errors.length > 0) {
    throw new UsageError(errors.join("; "));
  }
  return { tool, projectRoot: path.resolve(projectRoot), dryRun, resultJson, params };
}
function peekResultJson(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--result-json") return argv[i + 1];
    if (argv[i].startsWith("--result-json=")) return argv[i].slice("--result-json=".length);
  }
  return void 0;
}
function extras(result) {
  const out = {};
  if (result.choices !== void 0) out.choices = result.choices;
  if (result.summary !== void 0) out.summary = result.summary;
  if (result.pool !== void 0) out.pool = result.pool;
  if (result.disks !== void 0) out.disks = result.disks;
  if (result.target !== void 0) out.target = result.target;
  if (result.maintenance !== void 0) out.maintenance = result.maintenance;
  if (result.placement !== void 0) out.placement = result.placement;
  if (result.cleanupSlots !== void 0) out.cleanupSlots = result.cleanupSlots;
  return out;
}
function writeResult(file, value) {
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value)}
`, "utf8");
  } catch {
  }
}
function isUnexpected(error) {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError;
}
async function runCli(manifest2, run2, argv, io = {}) {
  const out = io.out ?? ((line) => process.stdout.write(`${line}
`));
  const err = io.err ?? ((line) => process.stderr.write(`${line}
`));
  const signals = io.signals === void 0 ? process : io.signals;
  const now = io.now ?? (() => /* @__PURE__ */ new Date());
  let parsed;
  try {
    parsed = parseArgv(manifest2, argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeResult(peekResultJson(argv), { detail: message });
    err(message);
    return error instanceof UsageError ? EXIT.USAGE : EXIT.UNEXPECTED;
  }
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  signals?.on("SIGTERM", onSignal);
  signals?.on("SIGINT", onSignal);
  const stopStdin = io.stdin ? watchCancelLine(io.stdin, onSignal) : () => {
  };
  const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const logFile = path.join(io.logDir ?? path.join(os.tmpdir(), "fi-working-copy-pool"), `${manifest2.id}-${parsed.tool.id}-${stamp}-${process.pid}.log`);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const ctx = {
    cwd: parsed.projectRoot,
    workspacePath: parsed.projectRoot,
    timeoutMs: io.timeoutMs ?? FALLBACK_TIMEOUT_MS,
    logFile,
    abortSignal: controller.signal,
    dryRun: parsed.dryRun,
    resultJsonPath: parsed.resultJson,
    localDate: localDate(timezone, now()),
    onProgress: (message, percent) => {
      const frame = { type: "progress", message };
      if (typeof percent === "number" && Number.isFinite(percent)) frame.percent = Math.max(0, Math.min(100, percent));
      out(JSON.stringify(frame));
    }
  };
  try {
    if (!parsed.dryRun) out(`\u65E5\u5FD7\uFF1A${logFile}`);
    const result = await run2(parsed.tool.id, parsed.params, ctx);
    if (controller.signal.aborted) {
      writeResult(parsed.resultJson, { detail: "\u5DF2\u53D6\u6D88" });
      err("\u5DF2\u53D6\u6D88");
      return EXIT.INTERRUPTED;
    }
    if (result.code !== 0) {
      const detail = result.detail || `${parsed.tool.displayName} \u9000\u51FA\u7801 ${result.code}`;
      writeResult(parsed.resultJson, { detail, ...extras(result) });
      err(detail);
      return EXIT.FAIL;
    }
    writeResult(parsed.resultJson, { detail: result.detail, ...result.skipped ? { skipped: true } : {}, ...extras(result) });
    out(result.detail);
    return EXIT.OK;
  } catch (error) {
    if (controller.signal.aborted) {
      writeResult(parsed.resultJson, { detail: "\u5DF2\u53D6\u6D88" });
      err("\u5DF2\u53D6\u6D88");
      return EXIT.INTERRUPTED;
    }
    const message = error instanceof Error ? error.message : String(error);
    writeResult(parsed.resultJson, { detail: message });
    if (error instanceof UsageError) {
      err(message);
      return EXIT.USAGE;
    }
    if (isUnexpected(error)) {
      err(error instanceof Error && error.stack ? error.stack : message);
      return EXIT.UNEXPECTED;
    }
    err(message);
    return EXIT.FAIL;
  } finally {
    signals?.off("SIGTERM", onSignal);
    signals?.off("SIGINT", onSignal);
    stopStdin();
  }
}
function isCancelLine(line) {
  const text = line.trim();
  if (!text.startsWith("{")) return false;
  try {
    const value = JSON.parse(text);
    return value?.type === "cancel";
  } catch {
    return false;
  }
}
function watchCancelLine(input, onCancel) {
  let buf = "";
  const onData = (chunk) => {
    buf += String(chunk);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (isCancelLine(line)) onCancel();
    }
    if (buf.length > 4096) buf = buf.slice(-4096);
  };
  const onEnd = () => {
    if (isCancelLine(buf)) onCancel();
    buf = "";
  };
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", () => {
  });
  return () => {
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
  };
}
function isCliEntry(moduleUrl) {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
async function main(manifest2, run2) {
  const code = await runCli(manifest2, run2, process.argv.slice(2), { stdin: process.stdin.isTTY ? null : process.stdin });
  process.stdout.write("", () => process.exit(code));
}

// src/prepare.ts
import { existsSync as existsSync5, mkdirSync as mkdirSync6, readFileSync } from "node:fs";
import path12 from "node:path";

// src/cleanup.ts
import { constants, copyFileSync, lstatSync, mkdirSync as mkdirSync5, mkdtempSync as mkdtempSync2, readdirSync, realpathSync as realpathSync2, renameSync, rmSync as rmSync2, unlinkSync as unlinkSync2, writeFileSync as writeFileSync3 } from "node:fs";
import os3 from "node:os";
import path11 from "node:path";

// shared/svn-archive.ts
import { existsSync, mkdirSync as mkdirSync2 } from "node:fs";
import path2 from "node:path";
function archiveStamp(now) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}
function createArchiveDir(root, now) {
  const base = path2.join(root, archiveStamp(now));
  let dir = base;
  for (let i = 2; existsSync(dir); i++) dir = `${base}_${i}`;
  mkdirSync2(dir, { recursive: true });
  return dir;
}

// shared/svn-status.ts
import path3 from "node:path";
function parseStatusItems(xml) {
  const out = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match;
  while (match = re.exec(xml)) {
    const p = /\bpath="([^"]*)"/.exec(match[1])?.[1];
    const wc = /<wc-status\b([^>]*)>([\s\S]*?)<\/wc-status>|<wc-status\b([^>]*)\/>/.exec(match[2]);
    if (p === void 0 || !wc) continue;
    const attrs = wc[1] ?? wc[3] ?? "";
    const body = wc[2] ?? "";
    const get = (name) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];
    out.push({
      path: decodeXml(p).replace(/\\/g, "/"),
      item: get("item") ?? "normal",
      props: get("props") ?? "none",
      treeConflicted: get("tree-conflicted") === "true",
      wcLocked: get("wc-locked") === "true",
      switched: get("switched") === "true",
      copied: get("copied") === "true",
      locked: /<lock>/.test(body)
    });
  }
  return out;
}
var SvnStatusXmlStream = class {
  buf = "";
  items = [];
  push(chunk) {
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
      if (afterTag !== void 0 && !/[\s>]/.test(afterTag)) {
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
  finish() {
    if (this.buf.includes("</entry>")) {
      for (const item of parseStatusItems(this.buf)) {
        this.items.push(item);
      }
    }
    this.buf = "";
    return this.items;
  }
};
function relativeTo(wc, p, cwd) {
  const resolved = Boolean(cwd) && !path3.isAbsolute(p);
  const norm = (resolved ? path3.resolve(cwd, p) : p).replace(/\\/g, "/");
  const root = (resolved ? path3.resolve(wc) : wc).replace(/\\/g, "/").replace(/\/+$/, "");
  const fold = (s) => process.platform === "win32" ? s.toLowerCase() : s;
  if (fold(norm) === fold(root)) return ".";
  if (fold(norm).startsWith(`${fold(root)}/`)) return norm.slice(root.length + 1);
  return norm;
}
function decodeXml(value) {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function isSvnUpdateItemLine(line) {
  const match = /^([ADUCGER ]{4}) (\S.*)$/.exec(line);
  return match !== null && match[1].trim() !== "";
}
function createUpdateProgress(options) {
  const intervalMs = options.intervalMs ?? 1e3;
  const now = options.now ?? Date.now;
  let count = 0;
  let lastAt = -Infinity;
  const describe = () => {
    if (options.total > 0) {
      return {
        message: `\u66F4\u65B0\u6587\u4EF6 ${count}/${options.total}`,
        percent: Math.min(99, Math.floor(count / options.total * 100))
      };
    }
    return { message: `\u66F4\u65B0\u6587\u4EF6 ${count}`, percent: null };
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
      options.emit(`\u66F4\u65B0\u5B8C\u6210\uFF0C\u5171 ${count} \u4E2A\u6761\u76EE`, 100);
    },
    count: () => count
  };
}

// src/archive.ts
import path9 from "node:path";

// src/state.ts
import path4 from "node:path";
function poolPaths(root) {
  const meta = path4.join(root, ".pool");
  return {
    root,
    work: path4.join(root, "work"),
    patches: path4.join(root, "patches"),
    meta,
    state: path4.join(meta, "state.json"),
    lock: path4.join(meta, "lock"),
    cache: path4.join(meta, "cache"),
    history: path4.join(meta, "history.jsonl")
  };
}
function branchDirName(branch) {
  return branch.replace(/[\\/:*?"<>|\s]/g, "_");
}
var LOCK_STALE_MS = 5 * 6e4;

// src/svn.ts
import { existsSync as existsSync4 } from "node:fs";
import path8 from "node:path";

// shared/exec.ts
import { spawn } from "node:child_process";
import { createWriteStream, existsSync as existsSync2, mkdirSync as mkdirSync3 } from "node:fs";
import path5 from "node:path";
import { StringDecoder } from "node:string_decoder";
var OUTPUT_TAIL_CHARS = 2e5;
var STRIP_ENV = /* @__PURE__ */ new Set(["VSCODE_NLS_CONFIG", "VSCODE_PID", "VSCODE_CWD", "VSCODE_NLS_CONFIG_JSON"]);
function buildChildEnv(base = process.env) {
  const env = { ...base };
  for (const key of STRIP_ENV) {
    delete env[key];
  }
  if (process.platform === "win32" && env.GIT_ASKPASS?.startsWith("/") && !existsSync2(env.GIT_ASKPASS)) {
    delete env.GIT_ASKPASS;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.PYTHONUTF8 = "1";
  env.PYTHONIOENCODING = "utf-8";
  env.SVN_NON_INTERACTIVE = "1";
  return env;
}
function killTree(proc, force) {
  if (!proc.pid) {
    return;
  }
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(proc.pid), "/T", ...force ? ["/F"] : []], {
      windowsHide: true,
      stdio: "ignore"
    });
    return;
  }
  const signal = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-proc.pid, signal);
  } catch (error) {
    if (error.code === "ESRCH") {
      return;
    }
    try {
      proc.kill(signal);
    } catch {
    }
  }
}
function spawnCaptured(options) {
  const { command, args, timeoutMs, abortSignal, ignoreOutput } = options;
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new Error("\u5DF2\u53D6\u6D88"));
      return;
    }
    const out = new OutputBuffer(Infinity);
    const err = new OutputBuffer(Infinity);
    let settled = false;
    let timedOut = false;
    let cancelled2 = false;
    let timer;
    let forceTimer;
    const proc = spawn(command, args, {
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ignoreOutput ? "ignore" : ["ignore", "pipe", "pipe"]
    });
    const forceKill = () => killTree(proc, true);
    const finish = (code) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (forceTimer) {
        clearTimeout(forceTimer);
      }
      abortSignal?.removeEventListener("abort", onAbort);
      if (cancelled2 && !timedOut) {
        reject(new Error("\u5DF2\u53D6\u6D88"));
        return;
      }
      resolve({ stdout: out.text(), stderr: err.text(), code, timedOut, cancelled: cancelled2 });
    };
    const onAbort = () => {
      cancelled2 = true;
      forceKill();
    };
    if (!ignoreOutput) {
      proc.stdout?.setEncoding("utf8");
      proc.stderr?.setEncoding("utf8");
      proc.stdout?.on("data", (chunk) => out.push(chunk));
      proc.stderr?.on("data", (chunk) => err.push(chunk));
    }
    proc.on("error", () => finish(1));
    proc.on("close", (code) => finish(code));
    timer = setTimeout(() => {
      timedOut = true;
      cancelled2 = true;
      forceKill();
      forceTimer = setTimeout(() => {
        if (!settled) {
          finish(1);
        }
      }, 3e3);
    }, timeoutMs);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    if (abortSignal?.aborted) {
      onAbort();
    }
  });
}
function runCommand(options) {
  mkdirSync3(path5.dirname(options.logFile), { recursive: true });
  const log = createWriteStream(options.logFile, { flags: "a" });
  log.write(`$ ${options.command} ${options.args.join(" ")}
cwd=${options.cwd}

`);
  const out = new OutputBuffer(options.fullStdout ? Infinity : OUTPUT_TAIL_CHARS);
  const err = new OutputBuffer(OUTPUT_TAIL_CHARS);
  let cancelled2 = false;
  let timedOut = false;
  let proc;
  let settled = false;
  let timer;
  let forceTimer;
  const gracefulMs = options.gracefulMs ?? 15e3;
  const forceKill = () => {
    if (proc) killTree(proc, true);
  };
  const softKill = () => {
    if (!proc?.pid) {
      return;
    }
    if (options.cancelStdin && proc.stdin?.writable) {
      proc.stdin.end(options.cancelStdin + "\n");
    }
    killTree(proc, false);
    if (forceTimer) {
      clearTimeout(forceTimer);
    }
    forceTimer = setTimeout(() => {
      if (!settled) {
        log.write("\n[pool-engine] graceful wait elapsed, force kill\n");
        forceKill();
      }
    }, gracefulMs);
  };
  const done = new Promise((resolve) => {
    const finish = (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (forceTimer) {
        clearTimeout(forceTimer);
      }
      options.abortSignal?.removeEventListener("abort", onAbort);
      log.end();
      resolve({
        code,
        signal,
        stdout: out.text(),
        stderr: err.text(),
        cancelled: cancelled2,
        timedOut,
        stdoutTruncated: out.truncated
      });
    };
    const onAbort = () => {
      cancelled2 = true;
      softKill();
    };
    const env = buildChildEnv(options.env ?? process.env);
    proc = spawn(options.command, options.args, {
      cwd: options.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      env,
      stdio: [options.cancelStdin ? "pipe" : "ignore", "pipe", "pipe"]
    });
    proc.stdin?.on("error", () => {
    });
    if (options.lowPriority && proc.pid && process.platform === "win32") {
      spawn(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          `try { (Get-Process -Id ${proc.pid}).PriorityClass = 'BelowNormal' } catch {}`
        ],
        { windowsHide: true, stdio: "ignore" }
      );
    }
    let pendingLine = "";
    const emitLines = (text, flush) => {
      if (!options.onStdoutLine) return;
      const parts = (pendingLine + text).split(/\r?\n/);
      pendingLine = flush ? "" : parts.pop() ?? "";
      for (const line of parts) {
        if (line) options.onStdoutLine(line);
      }
    };
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    const onStdout = (text, flush) => {
      out.push(text);
      emitLines(text, flush);
    };
    proc.stdout?.on("data", (chunk) => {
      log.write(chunk);
      onStdout(outDecoder.write(chunk), false);
    });
    proc.stderr?.on("data", (chunk) => {
      log.write(chunk);
      err.push(errDecoder.write(chunk));
    });
    proc.on("error", (error) => {
      const message = `${error.message}
`;
      err.push(message);
      log.write(message);
      finish(1, null);
    });
    proc.on("close", (code, signal) => {
      onStdout(outDecoder.end(), true);
      err.push(errDecoder.end());
      finish(code, signal);
    });
    timer = setTimeout(() => {
      timedOut = true;
      cancelled2 = true;
      softKill();
    }, options.timeoutMs);
    if (options.abortSignal?.aborted) {
      onAbort();
    } else {
      options.abortSignal?.addEventListener("abort", onAbort, { once: true });
    }
  });
  return {
    cancel: () => {
      cancelled2 = true;
      softKill();
    },
    done
  };
}
var MAX_SAFE_BUFFER_CHARS = 128 * 1024 * 1024;
var OutputBuffer = class {
  chunks = [];
  size = 0;
  effectiveLimit;
  truncated = false;
  constructor(limit) {
    this.effectiveLimit = Math.min(limit, MAX_SAFE_BUFFER_CHARS);
  }
  push(text) {
    if (!text) return;
    this.chunks.push(text);
    this.size += text.length;
    if (this.size > this.effectiveLimit * 2 || this.size > MAX_SAFE_BUFFER_CHARS) {
      this.compact();
    }
  }
  text() {
    this.compact();
    if (this.chunks.length > 1) this.chunks = [this.chunks.join("")];
    return this.chunks[0] ?? "";
  }
  compact() {
    if (this.size <= this.effectiveLimit) return;
    let drop = this.size - this.effectiveLimit;
    let startIdx = 0;
    while (startIdx < this.chunks.length && drop >= this.chunks[startIdx].length) {
      drop -= this.chunks[startIdx].length;
      startIdx += 1;
    }
    const tailChunks = startIdx > 0 ? this.chunks.slice(startIdx) : this.chunks;
    if (tailChunks.length > 0 && drop > 0) {
      tailChunks[0] = tailChunks[0].slice(drop);
    }
    const kept = tailChunks.length > 1 ? tailChunks.join("") : tailChunks[0] ?? "";
    this.chunks = kept ? [kept] : [];
    this.size = kept.length;
    this.truncated = true;
  }
};

// shared/occupants.ts
import { closeSync, existsSync as existsSync3, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync as writeFileSync2 } from "node:fs";
import os2 from "node:os";
import path6 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function helperScript() {
  const here = path6.dirname(fileURLToPath2(import.meta.url));
  const candidates = [path6.resolve(here, "../scripts/list-occupants.ps1"), path6.resolve(here, "scripts/list-occupants.ps1")];
  const found = candidates.find((p) => existsSync3(p));
  if (!found) {
    throw new Error(`\u627E\u4E0D\u5230 ${candidates[0]}`);
  }
  return found;
}
async function listOccupants(target, abortSignal, extraFiles) {
  const script = helperScript();
  const prepared = writeFileList(extraFiles);
  try {
    const result = await spawnCaptured({
      command: "powershell",
      args: occupantScriptArgs(script, target, prepared?.listFile),
      timeoutMs: 6e4,
      abortSignal
    });
    return parseOccupantJson(result.stdout);
  } catch (error) {
    if (error instanceof Error && error.message === "\u5DF2\u53D6\u6D88") {
      throw error;
    }
    return [];
  } finally {
    prepared?.cleanup();
  }
}
function occupantScriptArgs(script, target, listFile) {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Target", target];
  if (listFile) {
    args.push("-FileList", listFile);
  }
  return args;
}
function writeFileList(extraFiles) {
  const files = [...new Set((extraFiles ?? []).filter((item) => item && existsSync3(item)))];
  if (files.length === 0) {
    return void 0;
  }
  const dir = mkdtempSync(path6.join(os2.tmpdir(), "fi-pool-occ-"));
  const listFile = path6.join(dir, "files.txt");
  writeFileSync2(listFile, `\uFEFF${files.join("\r\n")}\r
`, "utf8");
  return {
    listFile,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
      }
    }
  };
}
function parseOccupantJson(stdout) {
  const raw = (stdout || "").trim();
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((item) => Number.isFinite(item.pid) && item.pid > 0);
  } catch {
    return [];
  }
}

// shared/svn-run.ts
import { appendFileSync, mkdirSync as mkdirSync4 } from "node:fs";
import path7 from "node:path";
var SVN_WC_WRITE = /* @__PURE__ */ new Set(["update", "up", "revert", "commit", "ci", "switch", "sw", "merge", "checkout", "co", "add", "delete", "rm", "copy", "cp", "move", "mv", "resolve"]);
var INTERRUPT_CLEANUP_MS = 6e3;
var SVN_GRACEFUL_MS = 1e3;
function appendLog(logFile, line) {
  try {
    mkdirSync4(path7.dirname(logFile), { recursive: true });
    appendFileSync(logFile, `${line}
`, "utf8");
  } catch {
  }
}
async function cleanupAfterInterrupt(args, options) {
  if (!SVN_WC_WRITE.has(args[0] ?? "")) return "";
  const result = await runCommand({
    command: "svn",
    args: ["cleanup", "--non-interactive"],
    cwd: options.cwd,
    timeoutMs: INTERRUPT_CLEANUP_MS,
    logFile: options.logFile,
    gracefulMs: SVN_GRACEFUL_MS
  }).done;
  const ok = !result.cancelled && result.code === 0;
  appendLog(options.logFile, `[pool-engine] \u4E2D\u65AD\u540E svn cleanup ${ok ? "\u5B8C\u6210" : `\u5931\u8D25 code=${result.code} timedOut=${result.timedOut}`}`);
  return ok ? "\uFF08\u5DF2 svn cleanup\uFF09" : "\uFF08svn cleanup \u672A\u5B8C\u6210\uFF0C\u4E0B\u6B21\u8FD0\u884C\u524D\u9700\u624B\u52A8 cleanup\uFF09";
}
function tailLines(text, count = 8) {
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-count).join("\n");
}

// src/sparse.ts
var DEPTHS = ["exclude", "empty", "files", "immediates", "infinity"];
var FULL_SPARSE = { root: "infinity", paths: {} };
function isDepth(value) {
  return typeof value === "string" && DEPTHS.includes(value);
}
function isFullCheckout(spec) {
  return spec.root === "infinity" && Object.keys(spec.paths).length === 0;
}
function parentOf(rel) {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}
function joinRel(parent, name) {
  return parent ? `${parent}/${name}` : name;
}
function specErrors(spec) {
  const errors = [];
  for (const rel of Object.keys(spec.paths)) {
    for (let p = parentOf(rel); p; p = parentOf(p)) {
      if (spec.paths[p] === "exclude") {
        errors.push(`${rel} \u5728\u5DF2\u6392\u9664\u7684 ${p} \u4E4B\u4E0B`);
        break;
      }
    }
  }
  return errors;
}
var SparsePlan = class {
  constructor(spec) {
    this.spec = spec;
    for (const rel of Object.keys(spec.paths)) {
      for (let p = parentOf(rel); ; p = parentOf(p)) {
        this.ancestors.add(p);
        if (!p) break;
      }
    }
  }
  ancestors = /* @__PURE__ */ new Set();
  /** 下面还有列出的路径。 */
  hasDescendants(rel) {
    return this.ancestors.has(rel);
  }
  /** 有效 depth：列出的取列出值，否则从父目录有效 depth 继承（根取 root）。 */
  depthOf(rel, parentDepth) {
    if (!rel) return this.spec.root;
    const own = this.spec.paths[rel];
    if (own) return own;
    const parent = parentDepth ?? this.depthOf(parentOf(rel));
    return parent === "infinity" ? "infinity" : "empty";
  }
  /**
   * 这个目录在工作副本里该设的 depth：infinity 且下面还有列出的路径时用 immediates 展开，
   * 子目录再逐个设置；其余就是有效 depth。
   */
  wcDepth(rel, depth) {
    return depth === "infinity" && this.hasDescendants(rel) ? "immediates" : depth;
  }
  /** 目录当前 depth 是否已满足规划（infinity 展开节点 immediates 或 infinity 都算满足）。 */
  satisfied(rel, depth, current) {
    if (depth === "infinity" && this.hasDescendants(rel)) return current === "immediates" || current === "infinity";
    return current === depth;
  }
  /**
   * 父目录有效 depth 不是 infinity 时，需要显式带下来的直接子目录名（列出的或其祖先），
   * 不含 exclude（不在磁盘上即满足）。
   */
  neededChildren(rel) {
    const out = /* @__PURE__ */ new Set();
    const prefix = rel ? `${rel}/` : "";
    const consider = (p) => {
      if (!p.startsWith(prefix) || p === rel) return;
      const name = p.slice(prefix.length).split("/")[0];
      const child = joinRel(rel, name);
      if (child === p && this.spec.paths[p] === "exclude") return;
      out.add(name);
    };
    for (const p of Object.keys(this.spec.paths)) consider(p);
    return [...out].sort();
  }
};

// src/svn.ts
var SvnError = class extends Error {
  constructor(message, output) {
    super(message);
    this.output = output;
  }
};
var Cancelled = class extends Error {
};
var SVN_RETRYABLE_CMDS = /* @__PURE__ */ new Set(["update", "up", "switch", "sw", "checkout", "co"]);
var DEFAULT_RETRY_BACKOFF_MS = [2e3, 5e3, 1e4];
var SKELTA_CONFIG_OPTIONS = [
  "--config-option=servers:global:http-bulk-updates=no",
  "--config-option=servers:global:http-timeout=300"
];
function isTransientSvnError(text) {
  return /E12010[4568]|E120171|E175002|E175012|E730053|E730054|E730060|truncated HTTP response body|unexpectedly closed the connection|connection reset by peer|connection timed out/i.test(text);
}
function isWcLockedError(text) {
  return /E155004|working copy .* locked/i.test(text);
}
function isAccessDeniedError(text) {
  return /E720005|E155009|拒绝访问|Access is denied|being used by another process/i.test(text);
}
function withSkeltaFallback(args) {
  const out = [...args];
  for (const opt of SKELTA_CONFIG_OPTIONS) {
    const key = opt.slice(0, opt.indexOf("=") + 1);
    const hasSame = out.some((a) => a.startsWith(opt.split("=").slice(0, 2).join("=") + "="));
    if (!hasSame && !out.includes(opt) && key) out.push(opt);
  }
  return out;
}
function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Cancelled("\u5DF2\u53D6\u6D88"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Cancelled("\u5DF2\u53D6\u6D88"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
async function svn(ctx, args, options = {}) {
  if (ctx.abortSignal.aborted) throw new Cancelled("\u5DF2\u53D6\u6D88");
  const subcmd = args[0] ?? "";
  const maxRetries = options.retryTransient === false || options.retryTransient === 0 ? 0 : typeof options.retryTransient === "number" ? Math.max(0, Math.floor(options.retryTransient)) : SVN_RETRYABLE_CMDS.has(subcmd) ? 3 : 0;
  const backoffs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  for (let attempt = 0; ; attempt += 1) {
    if (ctx.abortSignal.aborted) throw new Cancelled("\u5DF2\u53D6\u6D88");
    const runArgs = attempt === 0 ? args : withSkeltaFallback(args);
    const counter = options.progress ? createUpdateProgress({ total: 0, emit: (message, percent) => ctx.onProgress?.(`${options.progress}\uFF1A${message}`, percent) }) : void 0;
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
      fullStdout: !options.onLine && !counter
    }).done;
    if (result.cancelled) {
      const note = options.wc && existsSync4(path8.join(options.wc, ".svn")) ? await cleanupAfterInterrupt(runArgs, { cwd: options.wc, logFile: ctx.logFile }) : "";
      if (result.timedOut && !ctx.abortSignal.aborted) throw new SvnError(`svn ${subcmd} \u8D85\u65F6${note}`, result.stderr);
      throw new Cancelled(`\u5DF2\u53D6\u6D88${note}`);
    }
    const combined = `${result.stdout}
${result.stderr}`;
    if (result.code === 0 && !(SVN_WC_WRITE.has(subcmd) && combined.includes("svn: E"))) {
      if (counter) counter.finish();
      return result;
    }
    if (attempt < maxRetries && isTransientSvnError(combined)) {
      const errCode = /E\d{6}/.exec(combined)?.[0] ?? "\u7F51\u7EDC\u4E2D\u65AD";
      if (options.wc && existsSync4(path8.join(options.wc, ".svn"))) {
        ctx.onProgress?.(`${options.progress || `svn ${subcmd}`}\uFF1A\u547D\u4E2D ${errCode}\uFF0C\u6B63\u5728\u81EA\u52A8 cleanup \u89E3\u9501\u2026`, null);
        const clean = await runCommand({
          command: "svn",
          args: ["cleanup", options.wc, "--non-interactive"],
          cwd: ctx.cwd,
          timeoutMs: Math.min(options.timeoutMs ?? ctx.timeoutMs, 5 * 6e4),
          logFile: ctx.logFile,
          abortSignal: ctx.abortSignal,
          gracefulMs: SVN_GRACEFUL_MS
        }).done;
        if (clean.cancelled) throw new Cancelled("\u5DF2\u53D6\u6D88");
        appendLog(ctx.logFile, `[pool-engine] \u65AD\u6D41\u91CD\u8BD5\u524D svn cleanup code=${clean.code}`);
      }
      const nextAttempt = attempt + 1;
      const delay = backoffs[Math.min(attempt, backoffs.length - 1)] ?? 2e3;
      const note = `${options.progress || `svn ${subcmd}`}\uFF1A\u7F51\u7EDC\u65AD\u6D41\uFF08${errCode}\uFF09\uFF0C\u5207\u6362\u5206\u7247\u4F20\u8F93\u8FDB\u884C\u7B2C ${nextAttempt}/${maxRetries} \u6B21\u7EED\u4F20`;
      ctx.onProgress?.(note, null);
      appendLog(ctx.logFile, `[pool-engine] ${note}\uFF08\u7B49\u5F85 ${delay}ms\uFF09`);
      await sleepAbortable(delay, ctx.abortSignal);
      continue;
    }
    if (options.allowFail) return result;
    let lockNote = "";
    if (options.wc && existsSync4(path8.join(options.wc, ".svn")) && SVN_WC_WRITE.has(subcmd) && !isWcLockedError(combined) && !isAccessDeniedError(combined)) {
      lockNote = await cleanupAfterInterrupt(runArgs, { cwd: options.wc, logFile: ctx.logFile });
    }
    const baseMsg = tailLines(result.stderr || result.stdout) || `svn ${subcmd} \u9000\u51FA\u7801 ${result.code}`;
    throw new SvnError(`${baseMsg}${lockNote}`, combined);
  }
}
function unescapeXml(text) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function parseInfoXml(xml) {
  const out = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match;
  while (match = re.exec(xml)) {
    const attrs = match[1];
    const body = match[2];
    const attr = (name) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];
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
      lastChangedRev: commit ? Number(commit) : void 0,
      ...relativeUrl ? { relativeUrl: unescapeXml(relativeUrl) } : {},
      ...repositoryRoot ? { repositoryRoot: unescapeXml(repositoryRoot) } : {}
    });
  }
  return out;
}
async function svnInfo(ctx, target, extra = []) {
  const result = await svn(ctx, ["info", "--xml", ...extra, target], { allowFail: true, timeoutMs: Math.min(ctx.timeoutMs, 6e4) });
  if (result.code !== 0) return void 0;
  return parseInfoXml(result.stdout)[0];
}
var relTo = relativeTo;
async function svnStatusItems(ctx, args, options = {}) {
  const stream = new SvnStatusXmlStream();
  await svn(ctx, args, { ...options, onLine: (line) => stream.push(line + "\n") });
  return stream.finish();
}
function abs(wc, rel) {
  return rel ? path8.join(wc, ...rel.split("/")) : wc;
}
var DEPTH_LABEL = { exclude: "\u6392\u9664", empty: "\u7A7A\u58F3", files: "\u68C0\u51FA", immediates: "\u5C55\u5F00", infinity: "\u68C0\u51FA" };
var protectedUpdateArgs = (revision) => revision === void 0 ? [] : ["--ignore-externals", "-r", String(revision)];
async function setDepth(ctx, wc, depth, rels, revision) {
  for (let i = 0; i < rels.length; i += 50) {
    const batch = rels.slice(i, i + 50).map((rel) => abs(wc, rel));
    await svn(ctx, ["update", ...protectedUpdateArgs(revision), "--set-depth", depth, ...batch], { wc, progress: DEPTH_LABEL[depth] });
  }
}
async function sparseCheckout(ctx, url, wc, spec, revision) {
  const pinned = revision === void 0 ? [] : ["-r", String(revision)];
  if (isFullCheckout(spec)) {
    await svn(ctx, ["checkout", ...pinned, url, wc], { wc, progress: "\u68C0\u51FA" });
    return;
  }
  const plan = new SparsePlan(spec);
  await svn(ctx, ["checkout", "--depth", plan.wcDepth("", spec.root), ...pinned, url, wc], { wc, progress: "\u68C0\u51FA" });
  await applySparse(ctx, wc, spec, revision);
}
function parseListXml(xml) {
  const out = [];
  const re = /<entry\b([^>]*)>([\s\S]*?)<\/entry>/g;
  let match;
  while (match = re.exec(xml)) {
    const kind = /\bkind="([^"]*)"/.exec(match[1])?.[1] ?? "";
    const name = /<name>([\s\S]*?)<\/name>/.exec(match[2])?.[1];
    if (name !== void 0) out.push({ name: unescapeXml(name), kind });
  }
  return out;
}
async function syncMissingDirFiles(ctx, wc, rel, dirUrl, presentFiles, revision) {
  const revArgs = revision === void 0 ? [] : ["-r", String(revision)];
  const targetUrl2 = revision === void 0 ? dirUrl : `${dirUrl}@${revision}`;
  const result = await svn(ctx, ["list", "--xml", ...revArgs, targetUrl2], { allowFail: true, timeoutMs: Math.min(ctx.timeoutMs, 6e4) });
  if (result.code !== 0) return 0;
  const missingRels = parseListXml(result.stdout).filter((entry) => entry.kind === "file" && entry.name && !entry.name.includes("/")).map((entry) => joinRel(rel, entry.name)).filter((fileRel) => !presentFiles.has(fileRel));
  if (!missingRels.length) return 0;
  for (let i = 0; i < missingRels.length; i += 50) {
    const batch = missingRels.slice(i, i + 50).map((fileRel) => `${abs(wc, fileRel)}@`);
    await svn(ctx, ["update", ...protectedUpdateArgs(revision), ...batch], { wc, progress: "\u8865\u9F50\u6587\u4EF6" });
  }
  return missingRels.length;
}
async function applySparse(ctx, wc, spec, revision) {
  const plan = new SparsePlan(spec);
  const notes = [];
  const missing2 = [];
  const readLevel = async (rel) => {
    const result = await svn(ctx, ["info", "--xml", "--depth", "immediates", abs(wc, rel)], { allowFail: true });
    if (result.code !== 0) return void 0;
    const children = /* @__PURE__ */ new Map();
    const files = /* @__PURE__ */ new Set();
    let self;
    for (const entry of parseInfoXml(result.stdout)) {
      const r = relTo(wc, entry.path, ctx.cwd);
      if (r === (rel || ".")) self = entry;
      else if (entry.kind === "dir") children.set(r, entry);
      else if (entry.kind === "file") files.add(r);
    }
    return { self, children, files };
  };
  const walk = async (rel, depth) => {
    let level = await readLevel(rel);
    if (!level?.self) return;
    if (!plan.satisfied(rel, depth, level.self.depth)) {
      const target = plan.wcDepth(rel, depth);
      const wouldPruneChildren = level.children.size > 0 && (target === "files" || target === "empty" && plan.hasDescendants(rel));
      if (wouldPruneChildren) {
        if (target === "files" && level.self.depth === "empty" && level.self.url) {
          const added = await syncMissingDirFiles(ctx, wc, rel, level.self.url, level.files, revision);
          if (added > 0) notes.push(`${rel || "(\u6839)"} \u8865\u9F50\u9876\u5C42\u6587\u4EF6\uFF08${added} \u4E2A\uFF09`);
        }
      } else {
        await setDepth(ctx, wc, target, [rel], revision);
        notes.push(`${rel || "(\u6839)"} \u8BBE\u4E3A ${target}`);
        level = await readLevel(rel);
        if (!level?.self) return;
      }
    }
    if (!plan.hasDescendants(rel)) return;
    const buckets = /* @__PURE__ */ new Map();
    const push = (d, child) => void buckets.set(d, [...buckets.get(d) ?? [], child]);
    const recurse = [];
    const needed = new Set(plan.neededChildren(rel).map((name) => joinRel(rel, name)));
    const shellParent = depth !== "infinity";
    for (const [child, entry] of level.children) {
      let d = plan.depthOf(child, depth);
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
    const toAdd = [];
    for (const child of needed) {
      if (level.children.has(child)) continue;
      const d = plan.depthOf(child, depth);
      if (d === "exclude") continue;
      if (depth === "infinity" || depth === "immediates" || level.self.depth === "infinity" || level.self.depth === "immediates") {
        missing2.push(child);
        continue;
      }
      toAdd.push([child, d]);
    }
    const order = ["exclude", "empty", "files", "immediates", "infinity"];
    for (const d of order) {
      const items = buckets.get(d);
      if (!items?.length) continue;
      await setDepth(ctx, wc, d, items, revision);
      notes.push(`${DEPTH_LABEL[d]}\uFF08${d}\uFF09${items.join("\u3001")}`);
    }
    for (const [child, d] of toAdd) {
      await setDepth(ctx, wc, plan.wcDepth(child, d), [child], revision);
      if (!existsSync4(abs(wc, child))) {
        missing2.push(child);
        continue;
      }
      if (plan.hasDescendants(child)) recurse.push([child, d]);
      else notes.push(`${DEPTH_LABEL[d]}\uFF08${d}\uFF09${child}`);
    }
    for (const [child, d] of recurse) await walk(child, d);
  };
  await walk("", spec.root);
  if (missing2.length) notes.push(`\u5206\u652F\u4E0A\u6CA1\u6709\uFF0C\u5DF2\u8DF3\u8FC7\uFF1A${missing2.join("\u3001")}`);
  return notes;
}
async function svnBusy(wc, abortSignal) {
  if (process.platform === "win32") {
    const list = await listOccupants(wc, abortSignal);
    return list.some((item) => /(^|[\\/])svn(\.exe)?$/i.test(item.name) || /^svn/i.test(path8.parse(item.name).name));
  }
  try {
    const result = await spawnCaptured({ command: "ps", args: ["-Ao", "pid=,command="], timeoutMs: 1e4, abortSignal });
    const needle = path8.resolve(wc);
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

// src/archive.ts
function archiveRootFor(paths, branch, copy) {
  return path9.join(paths.patches, branchDirName(branch || "_unknown"), ...copy ? [copy] : []);
}
function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => {
    const r = path9.resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

// src/cleanup-policy.ts
import path10 from "node:path";
function normalizeRel(rel) {
  return rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
}
function preserveMatcher(policy) {
  const entries = policy.preserveDirectories.map(normalizeRel).filter(Boolean);
  return (rel) => {
    const norm = normalizeRel(rel);
    return entries.some((entry) => norm === entry || norm.startsWith(`${entry}/`));
  };
}
function preserveAncestorMatcher(policy) {
  const entries = policy.preserveDirectories.map(normalizeRel).filter((e) => e.includes("/"));
  return (rel) => {
    const norm = normalizeRel(rel);
    return entries.some((entry) => entry.startsWith(`${norm}/`));
  };
}
function matchesName(pattern, name) {
  let i = 0, j = 0, star = -1, consumed = 0;
  while (j < name.length) {
    if (i < pattern.length && pattern[i] !== "*" && (pattern[i] === "?" || pattern[i] === name[j])) {
      i++;
      j++;
    } else if (pattern[i] === "*") {
      star = i++;
      consumed = j;
    } else if (star >= 0) {
      i = star + 1;
      j = ++consumed;
    } else return false;
  }
  while (pattern[i] === "*") i++;
  return i === pattern.length;
}
function backupMatcher(policy) {
  const directories = policy.directories.map((p) => p.toLowerCase());
  const patterns = policy.patterns.map((p) => p.toLowerCase());
  const preserve = preserveMatcher(policy);
  const under = (file, dir) => file.startsWith(`${dir}/`);
  return {
    preserve,
    matches(file) {
      const rel = file.toLowerCase();
      return !preserve(rel) && directories.some((dir) => under(rel, dir)) && patterns.some((p) => matchesName(p, path10.posix.basename(rel)));
    },
    mayContain(dir) {
      const rel = dir.toLowerCase();
      return !preserve(rel) && directories.some((p) => p === rel || under(p, rel) || under(rel, p));
    }
  };
}

// src/cleanup.ts
function cancelled(ctx) {
  if (ctx.abortSignal.aborted) throw new Cancelled("\u5DF2\u53D6\u6D88");
}
function relative(wc, raw, cwd) {
  const rel = relativeTo(wc, raw, cwd);
  if (rel === ".") return rel;
  if (!rel || /[:\x00-\x1f]/.test(rel) || rel.split("/").some((piece) => !piece || piece === "." || piece === ".." || piece.toLowerCase() === ".svn")) {
    throw new Error(`SVN \u8FD4\u56DE\u4E86\u4E0D\u5B89\u5168\u7684\u69FD\u4F4D\u8DEF\u5F84\uFF1A${raw}`);
  }
  return rel;
}
function missing(error) {
  return error.code === "ENOENT";
}
function inside(wc, rel, allowLeafLink = false) {
  let current = wc;
  let stat = lstatSync(wc);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync2(wc), wc)) throw new Error(`\u69FD\u4F4D\u4E0D\u662F\u72EC\u7ACB\u7684\u7269\u7406\u76EE\u5F55\uFF1A${wc}`);
  if (rel === ".") return stat;
  const parts = rel.split("/");
  for (const [i, part] of parts.entries()) {
    current = path11.join(current, part);
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (missing(error)) return void 0;
      throw error;
    }
    if (stat.isSymbolicLink() && !(allowLeafLink && i === parts.length - 1)) throw new Error(`\u4E0D\u4F1A\u7A7F\u8FC7\u69FD\u4F4D\u5185\u7684\u6587\u4EF6\u6216\u76EE\u5F55\u94FE\u63A5\uFF1A${rel}`);
  }
  return stat;
}
function presentPreserved(wc, policy) {
  if (!policy.preserveDirectories.length) return [];
  try {
    inside(wc, ".");
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const topLevel = policy.preserveDirectories.filter((p) => !p.replace(/\\/g, "/").includes("/"));
  const nested = policy.preserveDirectories.filter((p) => p.replace(/\\/g, "/").includes("/"));
  const found = [];
  if (topLevel.length) {
    const topMatcher = preserveMatcher({ directories: [], patterns: [], preserveDirectories: topLevel });
    found.push(...readdirSync(wc).filter(topMatcher));
  }
  for (const rel of nested) {
    const normalized = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    try {
      if (inside(wc, normalized)?.isDirectory()) found.push(normalized);
    } catch {
    }
  }
  return found;
}
async function changes(ctx, wc) {
  const items = await svnStatusItems(ctx, ["status", "--xml", "--no-ignore", `${wc}@`]);
  return items.map((x) => ({ ...x, path: relative(wc, x.path, ctx.cwd) }));
}
function changed(item) {
  return !["normal", "none"].includes(item.item) || !["normal", "none"].includes(item.props) || item.treeConflicted;
}
var VOLUME_SYSTEM_ROOTS = /* @__PURE__ */ new Set(["system volume information", "$recycle.bin"]);
function isVolumeSystemRoot(rel) {
  const first = rel.split("/")[0]?.toLowerCase() ?? "";
  return VOLUME_SYSTEM_ROOTS.has(first);
}
function localOnly(item) {
  return (item.item === "unversioned" || item.item === "ignored") && item.props === "none" && !item.treeConflicted && !item.switched && !item.locked && !item.wcLocked;
}
function inventory(status, policy, wc) {
  const matcher = backupMatcher(policy);
  const preserveAncestor = preserveAncestorMatcher(policy);
  const keep = presentPreserved(wc, policy);
  const backup = /* @__PURE__ */ new Map();
  const discard = [];
  const walk = (rel, state) => {
    if (matcher.preserve(rel)) return;
    const stat = inside(wc, rel, true);
    if (!stat) return;
    if (stat.isDirectory() && !stat.isSymbolicLink() && (matcher.mayContain(rel) || preserveAncestor(rel))) {
      for (const entry of readdirSync(path11.join(wc, rel))) walk(`${rel}/${entry}`, state);
    } else if (matcher.matches(rel) && !stat.isDirectory()) {
      if (stat.isFile()) backup.set(rel, { path: rel, state, file: true });
      else discard.push({ path: rel, state });
    } else discard.push({ path: rel, state });
  };
  for (const item of status) {
    const rel = item.path;
    if (isVolumeSystemRoot(rel)) continue;
    if (item.item === "incomplete" && ["normal", "none"].includes(item.props) && !item.treeConflicted) continue;
    if (!changed(item) || matcher.preserve(rel) || preserveAncestor(rel)) continue;
    const state = item.treeConflicted ? "tree-conflict" : item.props === "conflicted" ? "conflicted" : item.item;
    if (localOnly(item)) walk(rel, state);
    else if (matcher.matches(rel) && !inside(wc, rel)?.isDirectory()) {
      const stat = inside(wc, rel);
      if (stat && !stat.isFile()) discard.push({ path: rel, state });
      else backup.set(rel, { path: rel, state, file: !!stat });
    } else discard.push({ path: rel, state });
  }
  return { preserve: keep, backup: [...backup.values()], discard };
}
function deletionRoots(status, preserve, preserveAncestor = () => false) {
  const targets = status.filter((item) => !isVolumeSystemRoot(item.path) && !preserve(item.path) && !preserveAncestor(item.path) && (localOnly(item) || ["added", "replaced"].includes(item.item))).map((item) => item.path).sort((a, b) => a.length - b.length);
  const roots = /* @__PURE__ */ new Set();
  for (const rel of targets) {
    if (rel === ".") throw new Error("\u4E0D\u80FD\u5C06\u69FD\u4F4D\u6839\u52A0\u5165\u6E05\u7406\u6E05\u5355");
    let parent = path11.posix.dirname(rel);
    while (parent !== "." && !roots.has(parent)) parent = path11.posix.dirname(parent);
    if (parent !== ".") continue;
    roots.add(rel);
  }
  return [...roots];
}
async function converge(ctx, paths, wc, slot, policy, now, out) {
  cancelled(ctx);
  let status = await changes(ctx, wc);
  let cleanedLock = false;
  if (status.some((item) => item.wcLocked)) {
    if (await svnBusy(wc, ctx.abortSignal)) {
      throw new Error(`\u5DE5\u4F5C\u526F\u672C\u4ECD\u6709\u6D3B\u8DC3 svn \u8FDB\u7A0B\u6301\u9501\uFF0C\u5DF2\u505C\u6B62\uFF1A${wc}`);
    }
    ctx.onProgress?.("\u68C0\u6D4B\u5230\u5DE5\u4F5C\u526F\u672C\u6B8B\u7559\u9501\uFF0C\u6B63\u5728\u81EA\u52A8 svn cleanup \u89E3\u9501\u2026", null);
    await svn(ctx, ["cleanup", wc], { wc, timeoutMs: Math.min(ctx.timeoutMs, 10 * 6e4) });
    cleanedLock = true;
    status = await changes(ctx, wc);
  }
  if (out) {
    out.switched = status.some((item) => item.switched);
    out.incomplete = status.some((item) => item.item === "incomplete");
  }
  const { preserve, backup, discard } = inventory(status, policy, wc);
  const lockPrefix = cleanedLock ? "\u5DF2\u81EA\u52A8\u6E05\u7406\u6B8B\u7559\u9501\uFF1B" : "";
  const keepNote = preserve.length ? `\uFF1B\u539F\u5730\u4FDD\u7559 ${preserve.join("\u3001")}` : "";
  if (!backup.length && !discard.length) return `${lockPrefix}${keepNote.slice(1)}`.replace(/；$/, "");
  let archive;
  if (backup.length) {
    const root = archiveRootFor(paths, slot.branch, slot.copy);
    for (let p = root; ; p = path11.dirname(p)) {
      try {
        const st = lstatSync(p);
        if (!st.isDirectory() || st.isSymbolicLink() || !samePath(realpathSync2(p), p)) throw new Error(`\u5907\u4EFD\u76EE\u5F55\u4E0D\u662F\u72EC\u7ACB\u7684\u7269\u7406\u76EE\u5F55\uFF1A${p}`);
        break;
      } catch (error) {
        if (!missing(error) || path11.dirname(p) === p) throw error;
      }
    }
    archive = createArchiveDir(root, now);
    if (!samePath(realpathSync2(archive), archive)) throw new Error(`\u5907\u4EFD\u76EE\u5F55\u7ECF\u8FC7\u94FE\u63A5\uFF1A${archive}`);
    for (const entry of backup) {
      cancelled(ctx);
      if (!entry.file) continue;
      if (!inside(wc, entry.path)?.isFile()) throw new Error(`\u5907\u4EFD\u6587\u4EF6\u6D88\u5931\uFF1A${entry.path}`);
      const dest = path11.join(archive, "files", entry.path);
      mkdirSync5(path11.dirname(dest), { recursive: true });
      copyFileSync(path11.join(wc, entry.path), dest, constants.COPYFILE_EXCL);
    }
    writeFileSync3(path11.join(archive, "backup.pending"), JSON.stringify({ branch: slot.branch, url: slot.url, copy: slot.copy, slot: slot.id, entries: backup }, null, 2));
    renameSync(path11.join(archive, "backup.pending"), path11.join(archive, "backup.json"));
  }
  cancelled(ctx);
  const versioned = status.filter((item) => changed(item) && !localOnly(item) && !isVolumeSystemRoot(item.path));
  if (versioned.length > 0) {
    const rootChanged = versioned.some((item) => item.path === ".");
    const rawChildren = versioned.filter((item) => item.path !== ".").map((item) => item.path).sort((a, b) => a.length - b.length);
    const childRoots = /* @__PURE__ */ new Set();
    for (const rel of rawChildren) {
      let parent = path11.posix.dirname(rel);
      let covered = false;
      while (parent !== ".") {
        if (childRoots.has(parent)) {
          covered = true;
          break;
        }
        parent = path11.posix.dirname(parent);
      }
      if (!covered) childRoots.add(rel);
    }
    if (childRoots.size > 0) {
      const tmpDir = mkdtempSync2(path11.join(os3.tmpdir(), "fi-svn-revert-"));
      const targetsFile = path11.join(tmpDir, "targets.txt");
      try {
        const lines = [...childRoots].map((rel) => `${path11.join(wc, rel)}@`);
        writeFileSync3(targetsFile, lines.join("\n") + "\n", "utf8");
        await svn(ctx, ["revert", "-R", "--targets", targetsFile], { wc });
      } finally {
        rmSync2(tmpDir, { recursive: true, force: true });
      }
    }
    if (rootChanged) {
      await svn(ctx, ["revert", "--depth", "empty", `${wc}@`], { wc });
    }
  }
  const preserveFn = preserveMatcher(policy);
  const preserveAncestorFn = preserveAncestorMatcher(policy);
  const afterRevert = await changes(ctx, wc);
  for (const rel of deletionRoots(afterRevert, preserveFn, preserveAncestorFn)) {
    cancelled(ctx);
    const stat = inside(wc, rel, true);
    if (!stat) continue;
    const target = path11.join(wc, rel);
    if (stat.isSymbolicLink()) unlinkSync2(target);
    else rmSync2(target, { recursive: stat.isDirectory(), force: true, maxRetries: 3 });
  }
  return `${lockPrefix}\u672C\u5730\u6539\u52A8\u5DF2\u6536\u655B\uFF1A\u5907\u4EFD ${backup.length} \u9879\uFF0C\u4E22\u5F03 ${discard.length} \u9879${keepNote}${archive ? `\uFF1B\u5907\u4EFD\u5728 ${archive}` : ""}`;
}

// src/prepare.ts
function svnRootOf(url) {
  const clean = url.replace(/\/+$/, "");
  const marker = /\/(trunk|branches\/[^/]+)$/.exec(clean);
  if (!marker) throw new UsageError(`\u65E0\u6CD5\u4ECE\u5DE5\u4F5C\u526F\u672C URL \u53CD\u63A8 SVN \u6839\uFF1A${url}`);
  return clean.slice(0, marker.index);
}
function targetUrl(svnRoot, branch) {
  const cleanRoot = svnRoot.replace(/\/+$/, "");
  const cleanBranch = branch.replace(/^\/+|\/+$/g, "");
  if (cleanBranch === "trunk") return `${cleanRoot}/trunk`;
  if (cleanBranch.startsWith("branches/")) return `${cleanRoot}/${cleanBranch}`;
  return `${cleanRoot}/branches/${cleanBranch}`;
}
function sctx(ctx) {
  return { cwd: ctx.cwd, timeoutMs: ctx.timeoutMs, logFile: ctx.logFile, abortSignal: ctx.abortSignal, onProgress: ctx.onProgress };
}
function loadSparseFile(filePath) {
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError(`sparse \u6587\u4EF6\u987B\u4E3A JSON \u5BF9\u8C61\uFF1A${filePath}`);
  }
  const obj = raw;
  const root = obj.root ?? "infinity";
  if (!isDepth(root) || root === "exclude") {
    throw new UsageError(`sparse \u6587\u4EF6\u7684 root \u5FC5\u987B\u662F empty/files/immediates/infinity\uFF1A${String(root)}`);
  }
  const pathsRaw = obj.paths ?? {};
  if (!pathsRaw || typeof pathsRaw !== "object" || Array.isArray(pathsRaw)) {
    throw new UsageError(`sparse \u6587\u4EF6\u7684 paths \u987B\u4E3A\u5BF9\u8C61\uFF1A${filePath}`);
  }
  const paths = {};
  for (const [k, v] of Object.entries(pathsRaw)) {
    if (!isDepth(v)) throw new UsageError(`sparse \u8DEF\u5F84 ${k} \u7684 depth \u975E\u6CD5\uFF1A${String(v)}`);
    const norm = k.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!norm) throw new UsageError("sparse \u8DEF\u5F84\u4E0D\u80FD\u4E3A\u7A7A");
    paths[norm] = v;
  }
  const spec = { root, paths };
  const errs = specErrors(spec);
  if (errs.length > 0) throw new UsageError(`sparse \u89C4\u5219\u975E\u6CD5\uFF1A${errs.join("\uFF1B")}`);
  return spec;
}
function loadBackupPolicyFile(filePath) {
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UsageError(`backupPolicy \u6587\u4EF6\u987B\u4E3A JSON \u5BF9\u8C61\uFF1A${filePath}`);
  }
  const obj = raw;
  const asList = (name) => {
    const val = obj[name];
    if (val === void 0) return [];
    if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
      throw new UsageError(`backupPolicy.${name} \u987B\u4E3A\u5B57\u7B26\u4E32\u6570\u7EC4\uFF1A${filePath}`);
    }
    return val.map((x) => x.trim()).filter(Boolean);
  };
  return {
    directories: asList("directories"),
    patterns: asList("patterns"),
    preserveDirectories: asList("preserveDirectories")
  };
}
function parsePreserveList(raw) {
  if (!raw) return [];
  return raw.split(/[,;，；\r\n]+/).map((s) => s.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")).filter(Boolean);
}
async function prepareGenericWorkcopy(params, ctx) {
  const wc = path12.resolve(ctx.cwd);
  const revision = params.revision;
  const pinned = revision === void 0 ? [] : ["--ignore-externals", "-r", String(revision)];
  const spec = params.spec ?? FULL_SPARSE;
  const policy = params.policy ?? { directories: [], patterns: [], preserveDirectories: [] };
  const paths = poolPaths(wc);
  const sc = sctx(ctx);
  const notes = [];
  const label = params.branchLabel || params.url || path12.basename(wc);
  const revNote = revision === void 0 ? "\uFF08HEAD\uFF09" : `@${revision}`;
  const isWc = existsSync5(path12.join(wc, ".svn"));
  if (!isWc) {
    const url = (params.url || "").trim().replace(/\/+$/, "");
    if (!url) throw new UsageError(`\u9996\u6B21\u68C0\u51FA\u9700\u8981\u76EE\u6807 SVN URL\uFF1A${wc}`);
    mkdirSync6(wc, { recursive: true });
    await sparseCheckout(sc, url, wc, spec, revision);
    notes.push(`\u9996\u6B21\u68C0\u51FA ${label}${revNote}${params.scaleLabel ? ` \xB7 ${params.scaleLabel}` : ""}`);
    return notes;
  }
  const info = await svnInfo(sc, wc);
  if (!info) throw new UsageError(`svn info \u8BFB\u4E0D\u5230\u5DE5\u4F5C\u526F\u672C\uFF1A${wc}`);
  const target = (params.url || info.url).replace(/\/+$/, "");
  const slotStub = { id: path12.basename(wc), path: wc, branch: label, url: info.url, revision: info.revision, phase: "ready", lease: null };
  const wcState = {};
  const converged = await converge(sc, paths, wc, slotStub, policy, /* @__PURE__ */ new Date(), wcState);
  if (converged) notes.push(converged);
  const sameUrl = info.url.replace(/\/+$/, "") === target && !wcState.switched;
  if (sameUrl) {
    await svn(sc, ["update", "--accept", "postpone", ...pinned, wc], { wc, progress: "\u66F4\u65B0" });
    notes.push(`\u66F4\u65B0\u5230 ${label}${revNote}`);
  } else {
    await svn(sc, ["switch", "--ignore-ancestry", "--accept", "postpone", ...pinned, target, wc], { wc, progress: "\u5207\u6362" });
    notes.push(`\u5207\u6362\u5230 ${label}${revNote}`);
  }
  const sparseNotes = await applySparse(sc, wc, spec, revision);
  notes.push(...sparseNotes);
  return notes;
}
async function prepareWorkcopyCli(params, ctx) {
  const wc = path12.resolve(ctx.cwd);
  const spec = params.sparseFile ? loadSparseFile(params.sparseFile) : FULL_SPARSE;
  const basePolicy = params.backupPolicyFile ? loadBackupPolicyFile(params.backupPolicyFile) : { directories: [], patterns: [], preserveDirectories: [] };
  const extraPreserve = parsePreserveList(params.preserve);
  const mergedPreserve = [.../* @__PURE__ */ new Set([...basePolicy.preserveDirectories, ...extraPreserve])];
  const policy = {
    directories: basePolicy.directories,
    patterns: basePolicy.patterns,
    preserveDirectories: mergedPreserve
  };
  let resolvedUrl = (params.url || "").trim().replace(/\/+$/, "");
  if (!resolvedUrl && params.branch) {
    if (params.svnRoot) {
      resolvedUrl = targetUrl(params.svnRoot, params.branch);
    } else if (existsSync5(path12.join(wc, ".svn"))) {
      const info = await svnInfo(sctx(ctx), wc);
      if (info) resolvedUrl = targetUrl(svnRootOf(info.url), params.branch);
    }
  }
  const label = params.branchLabel || params.branch || resolvedUrl || path12.basename(wc);
  const revText = params.revision === void 0 ? "\uFF08HEAD\uFF09" : `@${params.revision}`;
  const notes = await prepareGenericWorkcopy(
    {
      url: resolvedUrl || void 0,
      branchLabel: label,
      revision: params.revision,
      spec,
      policy,
      scaleLabel: params.scaleLabel
    },
    ctx
  );
  const detail = [
    `\u5DE5\u4F5C\u526F\u672C\u51C6\u5907\u5B8C\u6210\uFF1A${wc}`,
    `\u76EE\u6807\uFF1A${label}${revText}${params.scaleLabel ? ` \xB7 ${params.scaleLabel}` : ""}`,
    ...notes
  ].join("\n");
  return {
    detail,
    code: 0,
    summary: `\u5DE5\u4F5C\u526F\u672C\u51C6\u5907\u5B8C\u6210\uFF08${label}${params.scaleLabel ? `\uFF0C${params.scaleLabel}` : ""}\uFF09`
  };
}

// src/svn-workcopy.ts
var manifest = {
  id: "svnWorkcopy",
  displayName: "\u901A\u7528 SVN \u5DE5\u4F5C\u526F\u672C\u51C6\u5907",
  schemaVersion: 1,
  runtime: "node",
  entry: "dist/svn-workcopy.mjs",
  tools: [{
    id: "prepare",
    displayName: "\u5DE5\u4F5C\u526F\u672C\u51C6\u5907",
    description: "\u96F6\u9879\u76EE\u5047\u8BBE\u7684\u901A\u7528 SVN \u5DE5\u4F5C\u526F\u672C\u51C6\u5907\uFF1A\u6536\u655B\u672C\u5730\u6539\u52A8\uFF08\u5907\u4EFD/\u8FD8\u539F/\u4E22\u5F03\uFF09\u3001switch \u6216 update \u5230\u76EE\u6807 URL/\u5206\u652F\u3001\u6309\u53EF\u9009 sparse JSON \u6587\u4EF6\u5E94\u7528\u7A00\u758F\u89C4\u5219\uFF0C\u65E0 .svn \u65F6\u9996\u6B21 checkout",
    kind: "action",
    idempotent: true,
    supportsDryRun: true,
    supportsResultJson: true,
    params: [
      { name: "url", type: "string", label: "\u76EE\u6807 SVN URL", description: "\u53EF\u9009\uFF1B\u4F18\u5148\u4E8E svnRoot + branch" },
      { name: "svnRoot", type: "string", label: "SVN \u6839 URL", description: "\u53EF\u9009\uFF1B\u914D\u5408 branch \u62FC\u88C5\u76EE\u6807 URL" },
      { name: "branch", type: "string", label: "\u5206\u652F\u540D", description: "\u53EF\u9009\uFF1B\u5982 trunk \u6216\u5206\u652F\u540D" },
      { name: "revision", type: "number", label: "SVN \u7248\u672C\u53F7", description: "\u53EF\u9009\uFF1B\u4E0D\u586B\u6309 HEAD" },
      { name: "sparseFile", type: "string", label: "\u7A00\u758F\u89C4\u5219 JSON \u6587\u4EF6", description: "\u53EF\u9009\uFF1B\u683C\u5F0F { root, paths }" },
      { name: "preserve", type: "string", label: "\u539F\u5730\u4FDD\u7559\u76EE\u5F55", description: "\u53EF\u9009\uFF1B\u9017\u53F7\u5206\u9694\u7684\u76F8\u5BF9\u76EE\u5F55\u5217\u8868" },
      { name: "backupPolicyFile", type: "string", label: "\u5907\u4EFD\u7B56\u7565 JSON \u6587\u4EF6", description: "\u53EF\u9009\uFF1B\u683C\u5F0F { directories, patterns, preserveDirectories }" },
      { name: "branchLabel", type: "string", label: "\u5206\u652F\u663E\u793A\u6807\u7B7E", description: "\u53EF\u9009\uFF1B\u4EC5\u7528\u4E8E\u65E5\u5FD7\u5C55\u793A" },
      { name: "scaleLabel", type: "string", label: "\u89C4\u6A21\u663E\u793A\u6807\u7B7E", description: "\u53EF\u9009\uFF1B\u4EC5\u7528\u4E8E\u65E5\u5FD7\u5C55\u793A" }
    ]
  }]
};
var byId = new Map(manifest.tools.map((t) => [t.id, t]));
async function run(toolId, rawParams, ctx) {
  const tool = byId.get(toolId);
  if (!tool) throw new UsageError(`svnWorkcopy \u6CA1\u6709\u5DE5\u5177: ${toolId}`);
  const { params, errors } = validateToolParams(tool, rawParams);
  if (errors.length > 0) throw new UsageError(errors.join("; "));
  if (ctx.dryRun) return { detail: `dry-run: \u901A\u7528\u5DE5\u4F5C\u526F\u672C\u51C6\u5907 ${JSON.stringify(params)}`, code: 0 };
  const str = (k) => typeof params[k] === "string" && params[k].trim() ? params[k].trim() : void 0;
  return prepareWorkcopyCli(
    {
      url: str("url"),
      svnRoot: str("svnRoot"),
      branch: str("branch"),
      branchLabel: str("branchLabel"),
      revision: params.revision === void 0 ? void 0 : Number(params.revision),
      sparseFile: str("sparseFile"),
      preserve: str("preserve"),
      backupPolicyFile: str("backupPolicyFile"),
      scaleLabel: str("scaleLabel")
    },
    ctx
  );
}
if (isCliEntry(import.meta.url)) {
  await main(manifest, run);
}
export {
  manifest
};
