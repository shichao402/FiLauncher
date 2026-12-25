/**
 * 统一工具 CLI 契约：
 *
 *   node dist/pack.mjs <tool> --project-root <p> [--dry-run] [--result-json <f>] [--<param-kebab> <value> ...]
 *
 * - 参数解析：kebab 转 camelCase；布尔 `--flag` 为 true、`--flag=false` 为 false；
 *   数组每项重复一次 flag；number 按数字解析。解析后再走 validateToolParams。
 * - 退出码：0 成功；1 工具失败；64 参数错（含工具抛出的 UsageError）；99 意外错误（程序缺陷）；130 被中断。
 * - `--result-json`：`{ detail, skipped?, choices?, summary?, pool?, disks? }`，失败时 detail 为失败原因；
 *   工具返回的附加字段（choices、summary/pool/disks 等）有值才写，失败时也照写。
 * - 进度：stdout 输出 `{"type":"progress","message":...,"percent"?:N}` 行。
 * - 取消：SIGTERM/SIGINT，或 stdin 读到一行 `{"type":"cancel"}`（Windows 上宿主进程通过 stdin 发送），
 *   中止信号传给工具，由工具结束自己启动的子进程树，然后写结果文件并以 130 退出。
 * - 超时由调用方 runner 统一负责，这里只给工具一个兜底上限（24 小时）。
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import type { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localDate } from "./time";
import type { ToolManifest, ToolRunContext, ToolRunResult, ToolsetManifest } from "./types";
import { validateToolParams } from "./validate";

export const EXIT = { OK: 0, FAIL: 1, USAGE: 64, UNEXPECTED: 99, INTERRUPTED: 130 } as const;

/** 兜底上限；setTimeout 超过 2^31-1 毫秒会立即触发，所以不能用 Infinity。 */
export const FALLBACK_TIMEOUT_MS = 24 * 60 * 60_000;

export class UsageError extends Error {}

export type ParsedArgv = {
  tool: ToolManifest;
  projectRoot: string;
  dryRun: boolean;
  resultJson?: string;
  params: Record<string, unknown>;
};

type RunFn = (toolId: string, params: Record<string, unknown> | undefined, ctx: ToolRunContext) => Promise<ToolRunResult>;

function usage(manifest: ToolsetManifest): string {
  const ids = manifest.tools.map((t) => t.id).join(" | ");
  return `用法：node dist/pack.mjs <${ids}> --project-root <目录> [--dry-run] [--result-json <文件>] [--<参数> <值> ...]`;
}

function kebabToCamel(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** 解析 argv；参数不合法时抛 UsageError。 */
export function parseArgv(manifest: ToolsetManifest, argv: string[]): ParsedArgv {
  const toolId = argv[0];
  if (!toolId || toolId.startsWith("-")) {
    throw new UsageError(`缺少工具名。${usage(manifest)}`);
  }
  const tool = manifest.tools.find((t) => t.id === toolId);
  if (!tool) {
    throw new UsageError(`${manifest.id} 没有工具 ${toolId}。${usage(manifest)}`);
  }
  const specs = new Map((tool.params ?? []).map((s) => [s.name, s]));
  const params: Record<string, unknown> = {};
  let projectRoot: string | undefined;
  let resultJson: string | undefined;
  let dryRun = false;

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      throw new UsageError(`多余的位置参数：${token}`);
    }
    const eq = token.indexOf("=");
    const name = token.slice(2, eq >= 0 ? eq : undefined);
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`--${name} 需要一个值`);
      }
      i += 1;
      return next;
    };
    const parseBool = (): boolean => {
      if (inline === undefined || inline === "true") return true;
      if (inline === "false") return false;
      throw new UsageError(`--${name} 只能是 --${name} 或 --${name}=false`);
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
      throw new UsageError(`${tool.id} 没有参数 --${name}`);
    }
    switch (spec.type) {
      case "boolean":
        params[key] = parseBool();
        break;
      case "number": {
        const raw = takeValue();
        const value = Number(raw);
        if (raw.trim() === "" || Number.isNaN(value)) {
          throw new UsageError(`--${name} 应为数字：${raw}`);
        }
        params[key] = value;
        break;
      }
      case "string[]": {
        const list = (params[key] as string[] | undefined) ?? [];
        list.push(takeValue());
        params[key] = list;
        break;
      }
      default:
        params[key] = takeValue();
    }
  }

  if (!projectRoot) {
    throw new UsageError(`缺少 --project-root。${usage(manifest)}`);
  }
  const { errors } = validateToolParams(tool, params);
  if (errors.length > 0) {
    throw new UsageError(errors.join("; "));
  }
  return { tool, projectRoot: path.resolve(projectRoot), dryRun, resultJson, params };
}

/** 参数解析失败时也尽量把原因写进结果文件。 */
function peekResultJson(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--result-json") return argv[i + 1];
    if (argv[i].startsWith("--result-json=")) return argv[i].slice("--result-json=".length);
  }
  return undefined;
}

type ResultFile = { detail: string; skipped?: boolean; choices?: unknown; summary?: string; pool?: unknown; disks?: unknown; target?: unknown; maintenance?: unknown; placement?: unknown; cleanupSlots?: unknown };

/** 只挑出工具给了值的附加字段。 */
function extras(result: ToolRunResult): Omit<ResultFile, "detail" | "skipped"> {
  const out: Omit<ResultFile, "detail" | "skipped"> = {};
  if (result.choices !== undefined) out.choices = result.choices;
  if (result.summary !== undefined) out.summary = result.summary;
  if (result.pool !== undefined) out.pool = result.pool;
  if (result.disks !== undefined) out.disks = result.disks;
  if (result.target !== undefined) out.target = result.target;
  if (result.maintenance !== undefined) out.maintenance = result.maintenance;
  if (result.placement !== undefined) out.placement = result.placement;
  if (result.cleanupSlots !== undefined) out.cleanupSlots = result.cleanupSlots;
  return out;
}

function writeResult(file: string | undefined, value: ResultFile): void {
  if (!file) return;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value)}\n`, "utf8");
  } catch {
    // 结果文件写不了不影响退出码；agent 会退回 stdout/stderr
  }
}

function isUnexpected(error: unknown): boolean {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError;
}

export type CliIo = {
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** 订阅中断信号的对象，默认 process；测试传 EventEmitter。 */
  signals?: { on: (event: string, fn: () => void) => unknown; off: (event: string, fn: () => void) => unknown } | null;
  /** 读取取消指令的输入流；默认不读（测试与被 import 时），`main` 传 process.stdin。 */
  stdin?: Readable | null;
  logDir?: string;
  timeoutMs?: number;
  now?: () => Date;
};

export async function runCli(manifest: ToolsetManifest, run: RunFn, argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const signals = io.signals === undefined ? process : io.signals;
  const now = io.now ?? (() => new Date());

  let parsed: ParsedArgv;
  try {
    parsed = parseArgv(manifest, argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeResult(peekResultJson(argv), { detail: message });
    err(message);
    return error instanceof UsageError ? EXIT.USAGE : EXIT.UNEXPECTED;
  }

  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  signals?.on("SIGTERM", onSignal);
  signals?.on("SIGINT", onSignal);
  const stopStdin = io.stdin ? watchCancelLine(io.stdin, onSignal) : () => {};

  const stamp = now().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
  const logFile = path.join(io.logDir ?? path.join(os.tmpdir(), "fi-working-copy-pool"), `${manifest.id}-${parsed.tool.id}-${stamp}-${process.pid}.log`);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const ctx: ToolRunContext = {
    cwd: parsed.projectRoot,
    workspacePath: parsed.projectRoot,
    timeoutMs: io.timeoutMs ?? FALLBACK_TIMEOUT_MS,
    logFile,
    abortSignal: controller.signal,
    dryRun: parsed.dryRun,
    resultJsonPath: parsed.resultJson,
    localDate: localDate(timezone, now()),
    onProgress: (message, percent) => {
      const frame: Record<string, unknown> = { type: "progress", message };
      if (typeof percent === "number" && Number.isFinite(percent)) frame.percent = Math.max(0, Math.min(100, percent));
      out(JSON.stringify(frame));
    },
  };

  try {
    if (!parsed.dryRun) out(`日志：${logFile}`);
    const result = await run(parsed.tool.id, parsed.params, ctx);
    if (controller.signal.aborted) {
      writeResult(parsed.resultJson, { detail: "已取消" });
      err("已取消");
      return EXIT.INTERRUPTED;
    }
    if (result.code !== 0) {
      const detail = result.detail || `${parsed.tool.displayName} 退出码 ${result.code}`;
      writeResult(parsed.resultJson, { detail, ...extras(result) });
      err(detail);
      return EXIT.FAIL;
    }
    writeResult(parsed.resultJson, { detail: result.detail, ...(result.skipped ? { skipped: true } : {}), ...extras(result) });
    out(result.detail);
    return EXIT.OK;
  } catch (error) {
    if (controller.signal.aborted) {
      writeResult(parsed.resultJson, { detail: "已取消" });
      err("已取消");
      return EXIT.INTERRUPTED;
    }
    const message = error instanceof Error ? error.message : String(error);
    writeResult(parsed.resultJson, { detail: message });
    if (error instanceof UsageError) {
      // 工具运行中才发现的配置/参数错误（如 workingCopyPool 的 pool.toml 校验）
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

/** 是否为取消指令行：`{"type":"cancel"}`，前后空白与 \r 忽略。 */
export function isCancelLine(line: string): boolean {
  const text = line.trim();
  if (!text.startsWith("{")) return false;
  try {
    const value = JSON.parse(text) as { type?: unknown };
    return value?.type === "cancel";
  } catch {
    return false;
  }
}

/** 逐行读 stdin，读到取消指令就回调；返回停止函数（移除监听并让出 stdin，不拖住退出）。 */
export function watchCancelLine(input: Readable, onCancel: () => void): () => void {
  let buf = "";
  const onData = (chunk: Buffer | string): void => {
    buf += String(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (isCancelLine(line)) onCancel();
    }
    if (buf.length > 4096) buf = buf.slice(-4096);
  };
  const onEnd = (): void => {
    if (isCancelLine(buf)) onCancel();
    buf = "";
  };
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", () => {});
  return () => {
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
  };
}

/** 当前模块是否作为 `node dist/pack.mjs` 直接运行（被 import 时为 false）。 */
export function isCliEntry(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

/** 包入口调用：跑完 CLI 后等 stdout 刷完再退出，避免残留句柄让进程挂住。 */
export async function main(manifest: ToolsetManifest, run: RunFn): Promise<void> {
  const code = await runCli(manifest, run, process.argv.slice(2), { stdin: process.stdin.isTTY ? null : process.stdin });
  process.stdout.write("", () => process.exit(code));
}
