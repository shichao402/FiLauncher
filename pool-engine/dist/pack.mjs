// src/index.ts
import { existsSync as existsSync9 } from "node:fs";
import path15 from "node:path";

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
function displayTime(value, timezone = "Asia/Shanghai") {
  const date = value ? new Date(value) : /* @__PURE__ */ new Date();
  if (Number.isNaN(date.getTime())) {
    return value ?? "";
  }
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date).replace(/\//g, "-");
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
  for (const key2 of Object.keys(input)) {
    if (!known.has(key2)) {
      errors.push(`\u672A\u77E5\u53C2\u6570: ${key2}`);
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
  let dryRun2 = false;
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
      dryRun2 = parseBool();
      continue;
    }
    const key2 = kebabToCamel(name);
    const spec = specs.get(key2);
    if (!spec) {
      throw new UsageError(`${tool.id} \u6CA1\u6709\u53C2\u6570 --${name}`);
    }
    switch (spec.type) {
      case "boolean":
        params[key2] = parseBool();
        break;
      case "number": {
        const raw = takeValue();
        const value = Number(raw);
        if (raw.trim() === "" || Number.isNaN(value)) {
          throw new UsageError(`--${name} \u5E94\u4E3A\u6570\u5B57\uFF1A${raw}`);
        }
        params[key2] = value;
        break;
      }
      case "string[]": {
        const list = params[key2] ?? [];
        list.push(takeValue());
        params[key2] = list;
        break;
      }
      default:
        params[key2] = takeValue();
    }
  }
  if (!projectRoot) {
    throw new UsageError(`\u7F3A\u5C11 --project-root\u3002${usage(manifest2)}`);
  }
  const { errors } = validateToolParams(tool, params);
  if (errors.length > 0) {
    throw new UsageError(errors.join("; "));
  }
  return { tool, projectRoot: path.resolve(projectRoot), dryRun: dryRun2, resultJson, params };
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

// src/config.ts
import { existsSync, readFileSync, renameSync, writeFileSync as writeFileSync2 } from "node:fs";
import path2 from "node:path";

// node_modules/smol-toml/dist/error.js
function getLineColFromPtr(string, ptr) {
  let lines = string.slice(0, ptr).split(/\r?\n/);
  return [lines.length, lines.pop().length + 1];
}
function makeCodeBlock(string, line, column) {
  let lines = string.split(/\r?\n/);
  let codeblock = "";
  let numberLen = (Math.log10(line + 1) | 0) + 1;
  for (let i = line - 1; i <= line + 1; i++) {
    let l = lines[i - 1];
    if (!l)
      continue;
    codeblock += i.toString().padEnd(numberLen, " ");
    codeblock += ":  ";
    codeblock += l;
    codeblock += "\n";
    if (i === line) {
      codeblock += " ".repeat(numberLen + column + 2);
      codeblock += "^\n";
    }
  }
  return codeblock;
}
var TomlError = class _TomlError extends Error {
  line;
  column;
  codeblock;
  constructor(message, options) {
    const [line, column] = getLineColFromPtr(options.toml, options.ptr);
    const codeblock = makeCodeBlock(options.toml, line, column);
    super(`Invalid TOML document: ${message}

${codeblock}`, options);
    this.line = line;
    this.column = column;
    this.codeblock = codeblock;
  }
  /** @internal */
  static x(message, ctx, ptr) {
    throw new _TomlError(message, { toml: ctx.s, ptr: ptr ?? ctx.p });
  }
};

// node_modules/smol-toml/dist/primitive.js
function parseString(ctx) {
  let startPtr = ctx.p;
  let c = ctx.s.charCodeAt(ctx.p++);
  let first = c;
  let isLiteral = c === 39;
  let isMultiline = c === ctx.s.charCodeAt(ctx.p) && c === ctx.s.charCodeAt(ctx.p + 1);
  if (isMultiline) {
    if ((c = ctx.s.charCodeAt(ctx.p += 2)) === 10)
      ctx.p++;
    else if (c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10)
      ctx.p += 2;
  }
  let parsed = "";
  let sliceStart = ctx.p;
  let state = 0;
  for (; ctx.p < ctx.s.length; ctx.p++) {
    c = ctx.s.charCodeAt(ctx.p);
    if (isMultiline && (c === 10 || c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10)) {
      state = state && 3;
    } else if (c < 32 && c !== 9 || c === 127) {
      TomlError.x("control characters are not allowed in strings", ctx);
    } else if ((!state || state === 3) && c === first && (!isMultiline || ctx.s.charCodeAt(ctx.p + 1) === first && ctx.s.charCodeAt(ctx.p + 2) === first)) {
      if (isMultiline) {
        if (ctx.s.charCodeAt(ctx.p + 3) === first)
          ctx.p++;
        if (ctx.s.charCodeAt(ctx.p + 3) === first)
          ctx.p++;
      }
      if (!state) {
        let s = ctx.s.slice(sliceStart, ctx.p);
        parsed = parsed ? parsed + s : s;
      }
      ctx.p += isMultiline ? 3 : 1;
      return parsed;
    } else if (!state) {
      if (!isLiteral && c === 92) {
        parsed += ctx.s.slice(sliceStart, sliceStart = ctx.p);
        state = 1;
      }
    } else if (state === 1) {
      if (c === 120 || c === 117 || c === 85) {
        let errPtr = ctx.p++ - 1;
        let value = 0;
        let len = c === 120 ? 2 : c === 117 ? 4 : 8;
        for (let j = 0; j < len; j++, ctx.p++) {
          let hex = ctx.s.charCodeAt(ctx.p);
          let digit = (
            /* 0-9 */
            hex >= 48 && hex <= 57 ? hex - 48 : (
              /* A-F */
              hex >= 65 && hex <= 70 ? hex - 65 + 10 : (
                /* a-f */
                hex >= 97 && hex <= 102 ? hex - 97 + 10 : -1
              )
            )
          );
          if (digit < 0)
            TomlError.x("invalid non-hex character in unicode escape", ctx);
          value = value << 4 | digit;
        }
        if (value < 0 || value > 1114111 || value >= 55296 && value <= 57343) {
          TomlError.x("invalid unicode escape", ctx, errPtr);
        }
        parsed += String.fromCodePoint(value);
        sliceStart = ctx.p--;
        state = 0;
      } else if (isMultiline && (c === 32 || c === 9)) {
        state = 2;
      } else {
        if (c === 98)
          parsed += "\b";
        else if (c === 116)
          parsed += "	";
        else if (c === 110)
          parsed += "\n";
        else if (c === 102)
          parsed += "\f";
        else if (c === 114)
          parsed += "\r";
        else if (c === 101)
          parsed += "\x1B";
        else if (c === 34)
          parsed += '"';
        else if (c === 92)
          parsed += "\\";
        else
          TomlError.x("unrecognised escape sequence", ctx);
        sliceStart = ctx.p + 1;
        state = 0;
      }
    } else if (c !== 32 && c !== 9) {
      if (state === 2)
        TomlError.x("invalid escape: only line-ending whitespace may be escaped", ctx, sliceStart);
      state = !isLiteral && c === 92 ? 1 : 0;
      sliceStart = ctx.p;
    }
  }
  TomlError.x("unfinished string", ctx, startPtr);
}

// node_modules/smol-toml/dist/date.js
var DATE_TIME_RE = /^(\d{4}-\d{2}-\d{2})?[Tt ]?(?:(\d{2}):\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|z|[-+]\d{2}:\d{2})?$/i;
var TomlDate = class _TomlDate extends Date {
  #hasDate = false;
  #hasTime = false;
  #offset = null;
  constructor(date, fasttype, unsafeDelim) {
    let hasDate = true;
    let hasTime = true;
    let offset = "Z";
    let c;
    if (typeof date === "string") {
      if (fasttype)
        prep: {
          if (fasttype < 3) {
            if (+date.slice(11, 13) > 23) {
              date = "";
              break prep;
            }
            if (fasttype === 2) {
              offset = null;
              date += "Z";
            } else if ((c = date.charCodeAt(date.length - 1)) !== 90 && c !== 122) {
              offset = date.slice(date.length - 6);
            }
            if (unsafeDelim)
              date = date.slice(0, 10) + "T" + date.slice(11);
          } else if (fasttype === 4) {
            date = +date.slice(0, 2) > 23 ? "" : `0000-01-01T${date}Z`;
          }
          hasDate = fasttype !== 4;
          hasTime = fasttype !== 3;
        }
      else {
        let match = date.match(DATE_TIME_RE);
        if (match) {
          if (!match[1]) {
            hasDate = false;
            date = `0000-01-01T${date}`;
          }
          hasTime = !!match[2];
          hasTime && date[10] === " " && (date = date.replace(" ", "T"));
          if (match[2] && +match[2] > 23) {
            date = "";
          } else {
            offset = match[3] || null;
            if (!offset && hasTime)
              date += "Z";
          }
        } else {
          date = "";
        }
      }
    }
    super(date);
    if (!isNaN(this.getTime())) {
      this.#hasDate = hasDate;
      this.#hasTime = hasTime;
      this.#offset = offset;
    }
  }
  isDateTime() {
    return this.#hasDate && this.#hasTime;
  }
  isLocal() {
    return !this.#hasDate || !this.#hasTime || !this.#offset;
  }
  isDate() {
    return this.#hasDate && !this.#hasTime;
  }
  isTime() {
    return this.#hasTime && !this.#hasDate;
  }
  isValid() {
    return this.#hasDate || this.#hasTime;
  }
  toISOString() {
    let iso = super.toISOString();
    if (this.isDate())
      return iso.slice(0, 10);
    if (this.isTime())
      return iso.slice(11, 23);
    if (this.#offset === null)
      return iso.slice(0, -1);
    if (this.#offset === "Z" || this.#offset === "z")
      return iso;
    let offset = +this.#offset.slice(1, 3) * 60 + +this.#offset.slice(4, 6);
    offset = this.#offset[0] === "-" ? offset : -offset;
    let offsetDate = new Date(this.getTime() - offset * 6e4);
    return offsetDate.toISOString().slice(0, -1) + this.#offset;
  }
  static wrapAsOffsetDateTime(jsDate, offset = "Z") {
    let date = new _TomlDate(jsDate);
    date.#offset = offset;
    return date;
  }
  static wrapAsLocalDateTime(jsDate) {
    let date = new _TomlDate(jsDate);
    date.#offset = null;
    return date;
  }
  static wrapAsLocalDate(jsDate) {
    let date = new _TomlDate(jsDate);
    date.#hasTime = false;
    date.#offset = null;
    return date;
  }
  static wrapAsLocalTime(jsDate) {
    let date = new _TomlDate(jsDate);
    date.#hasDate = false;
    date.#offset = null;
    return date;
  }
};

// node_modules/smol-toml/dist/extract.js
function isDigit(char, base = 10) {
  return base === 16 ? char > 47 && char < 58 || char > 64 && char < 71 || char > 96 && char < 103 : char > 47 && char < 48 + base;
}
function isEndOfValue(char, delim) {
  return char === 32 || char === 9 || char === 10 || char === 13 || // Structure end or next value delimiter
  delim && (char === delim || char === 44) || // Comment
  char === 35;
}
function extractValue(ctx, end) {
  let errPtr = ctx.p;
  let c = ctx.s.charCodeAt(ctx.p);
  if (c === 91 || c === 123) {
    ctx.d-- || TomlError.x("document contains excessively nested structures. aborting.", ctx);
    let value = c === 91 ? parseArray(ctx) : parseInlineTable(ctx);
    ctx.d++;
    return value;
  }
  if (c === 34 || c === 39) {
    return parseString(ctx);
  }
  if (c === 116) {
    if (ctx.s.charCodeAt(++ctx.p) !== 114 || ctx.s.charCodeAt(++ctx.p) !== 117 || ctx.s.charCodeAt(++ctx.p) !== 101)
      TomlError.x("invalid value", ctx, errPtr);
    return ctx.p++, true;
  }
  if (c === 102) {
    if (ctx.s.charCodeAt(++ctx.p) !== 97 || ctx.s.charCodeAt(++ctx.p) !== 108 || ctx.s.charCodeAt(++ctx.p) !== 115 || ctx.s.charCodeAt(++ctx.p) !== 101)
      TomlError.x("invalid value", ctx, errPtr);
    return ctx.p++, false;
  }
  if (c === 43 || c === 45) {
    return parseNumber(ctx, ctx.p, ctx.s.charCodeAt(++ctx.p), 44 - c, end);
  }
  if (ctx.s.charCodeAt(ctx.p + 4) === 45 && ctx.s.charCodeAt(ctx.p + 7) === 45) {
    return parseDate(ctx, c, end);
  }
  if (ctx.s.charCodeAt(ctx.p + 2) === 58) {
    return parseTime(ctx, c, end);
  }
  return parseNumber(ctx, ctx.p, c, 0, end);
}
function parseNumber(ctx, startPtr, startChr, sign, endChr) {
  let c = startChr;
  let state = 0;
  let hasUnderscores = false;
  if (c === 105) {
    if (ctx.s.charCodeAt(++ctx.p) !== 110 || ctx.s.charCodeAt(++ctx.p) !== 102)
      TomlError.x("invalid value", ctx, startPtr);
    return ctx.p++, (sign || 1) / 0;
  }
  if (c === 110) {
    if (ctx.s.charCodeAt(++ctx.p) !== 97 || ctx.s.charCodeAt(++ctx.p) !== 110)
      TomlError.x("invalid value", ctx, startPtr);
    return ctx.p++, NaN;
  }
  if (c === 48) {
    if (++ctx.p >= ctx.s.length || isEndOfValue(c = ctx.s.charCodeAt(ctx.p), endChr))
      return ctx.bi === true ? 0n : 0;
    if (!sign) {
      if (c === 120)
        return parseIntegerBaseN(ctx, startPtr, 16, endChr);
      else if (c === 98)
        return parseIntegerBaseN(ctx, startPtr, 2, endChr);
      else if (c === 111)
        return parseIntegerBaseN(ctx, startPtr, 8, endChr);
    }
    if (c === 46)
      state = 2;
    else if (c === 101 || c === 69)
      state = 4;
    else
      TomlError.x("illegal leading zero", ctx, startPtr);
  } else if (!isDigit(c))
    TomlError.x("invalid value", ctx, startPtr);
  while (++ctx.p < ctx.s.length && (c = ctx.s.charCodeAt(ctx.p), !isEndOfValue(c, endChr))) {
    if (!state)
      state = 1;
    if (c === 95) {
      if (!(state & 1))
        TomlError.x("illegal underscore", ctx);
      state += 11;
      hasUnderscores = true;
    } else if (state === 1 && c === 46)
      state = 2;
    else if ((state === 1 || state === 3) && (c === 101 || c === 69))
      state = 4;
    else if (state === 4 && (c === 43 || c === 45)) {
      state = 6;
    } else if (!isDigit(c))
      TomlError.x(`illegal character in numeric literal`, ctx);
    else if (state > 9)
      state -= 11;
    else if (!(state & 1))
      state++;
  }
  if (!state) {
    let val = (startChr - 48) * (sign || 1);
    return ctx.bi === true ? BigInt(val) : val;
  }
  if (!(state & 1))
    TomlError.x("unfinished numeric value", ctx, startPtr);
  let str = ctx.s.slice(startPtr, ctx.p);
  if (hasUnderscores)
    str = str.replaceAll("_", "");
  return state > 1 ? parseFloat(str) : parseInteger(ctx, str, 10, startPtr);
}
function parseIntegerBaseN(ctx, startPtr, base, endChr) {
  let c, underscore = 1;
  while (++ctx.p < ctx.s.length && (c = ctx.s.charCodeAt(ctx.p), !isEndOfValue(c, endChr))) {
    if (c === 95) {
      if (underscore & 1)
        TomlError.x("illegal underscore", ctx);
      underscore = 3;
    } else if (!isDigit(c, base))
      TomlError.x(`illegal character in numeric literal`, ctx);
    else if (underscore & 1)
      underscore--;
  }
  if (underscore & 1)
    TomlError.x("unfinished numeric value", ctx);
  let str = ctx.s.slice(startPtr + 2, ctx.p);
  if (underscore)
    str = str.replaceAll("_", "");
  return parseInteger(ctx, str, base, startPtr);
}
function parseInteger(ctx, str, base, startPtr) {
  if (ctx.bi !== true)
    int: {
      let val = parseInt(str, base);
      if (!Number.isSafeInteger(val)) {
        if (ctx.bi)
          break int;
        TomlError.x("integer value cannot be represented losslessly", ctx, startPtr);
      }
      return val;
    }
  return base === 10 ? BigInt(str) : BigInt((base === 2 ? "0b" : base === 8 ? "0o" : "0x") + str);
}
function parseDate(ctx, c, endChr) {
  let startPtr = ctx.p++, unsafeSeparator;
  if (!isDigit(c) || !isDigit(ctx.s.charCodeAt(ctx.p++)) || !isDigit(ctx.s.charCodeAt(ctx.p++)) || !isDigit(ctx.s.charCodeAt(ctx.p++))) {
    return parseNumber(ctx, ctx.p = startPtr, c, 0, endChr);
  }
  ctx.p += 5;
  if (!isDigit(ctx.s.charCodeAt(ctx.p++)))
    TomlError.x("invalid date-time: date part is malformed", ctx, startPtr);
  if (ctx.p >= ctx.s.length || ((c = ctx.s.charCodeAt(ctx.p)) !== 32 || (unsafeSeparator = true, !isDigit(ctx.s.charCodeAt(ctx.p + 1)))) && c !== 84 && c !== 116) {
    let t2 = ctx.s.slice(startPtr, ctx.p);
    return readDate(ctx, t2, 3, false, startPtr);
  }
  if (ctx.s.charCodeAt(ctx.p += 3) !== 58)
    TomlError.x("invalid date-time: time part is malformed", ctx, startPtr);
  if (ctx.s.charCodeAt(ctx.p += 3) === 58)
    ctx.p += 3;
  if (ctx.s.charCodeAt(ctx.p) === 46)
    while (isDigit(ctx.s.charCodeAt(++ctx.p)))
      ;
  if (c = ctx.s.charCodeAt(ctx.p)) {
    if (c === 90 || c === 122) {
      let t2 = ctx.s.slice(startPtr, ++ctx.p);
      return readDate(ctx, t2, 1, unsafeSeparator, startPtr, "[+00:00]");
    }
    if (c === 43 || c === 45) {
      let t2 = ctx.s.slice(startPtr, ctx.p += 6);
      return readDate(ctx, t2, 1, unsafeSeparator, startPtr, !ctx.ld && "[" + ctx.s.slice(ctx.p - 6, ctx.p) + "]");
    }
  }
  let t = ctx.s.slice(startPtr, ctx.p);
  return readDate(ctx, t, 2, unsafeSeparator, startPtr);
}
function parseTime(ctx, c, endChr) {
  let start = ctx.p;
  if (!isDigit(c) || !isDigit(ctx.s.charCodeAt(++ctx.p))) {
    return parseNumber(ctx, --ctx.p, c, 0, endChr);
  }
  if (ctx.s.charCodeAt(ctx.p += 4) === 58)
    ctx.p += 3;
  if (ctx.s.charCodeAt(ctx.p) === 46)
    while (isDigit(ctx.s.charCodeAt(++ctx.p)))
      ;
  let t = ctx.s.slice(start, ctx.p);
  return readDate(ctx, t, 4, false, start);
}
function readDate(ctx, str, type, unsafeDelim, errPtr, temporalSuffix) {
  if (ctx.ld) {
    let date = new TomlDate(str, type, unsafeDelim);
    if (!date.isValid())
      TomlError.x("invalid date", ctx, errPtr);
    return date;
  }
  try {
    if (temporalSuffix)
      str += temporalSuffix;
    switch (type) {
      case 1:
        return Temporal.ZonedDateTime.from(str);
      case 2:
        return Temporal.PlainDateTime.from(str);
      case 3:
        return Temporal.PlainDate.from(str);
      case 4:
        return Temporal.PlainTime.from(str);
    }
  } catch (e) {
    TomlError.x(e instanceof Error ? e.message : "" + e, ctx, errPtr);
  }
}

// node_modules/smol-toml/dist/util.js
function skipComment(ctx) {
  for (; ctx.p < ctx.s.length; ctx.p++) {
    let c = ctx.s.charCodeAt(ctx.p);
    if (c === 10)
      break;
    if (c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10) {
      ctx.p++;
      break;
    }
    if (c < 32 && c !== 9 || c === 127) {
      TomlError.x("control characters are not allowed in comments", ctx);
    }
  }
}
function skipVoid(ctx, banNewLines, banComments) {
  let c;
  while (ctx.p < ctx.s.length) {
    while (ctx.p < ctx.s.length && ((c = ctx.s.charCodeAt(ctx.p)) === 32 || c === 9 || !banNewLines && (c === 10 || c === 13 && ctx.s.charCodeAt(ctx.p + 1) === 10)))
      ctx.p++;
    if (banComments || c !== 35)
      break;
    skipComment(ctx);
  }
}

// node_modules/smol-toml/dist/struct.js
function parseKey(ctx, end = 61) {
  let startPtr;
  let state = 0;
  let parsed = [];
  let sliceStart;
  let c = ctx.s.charCodeAt(startPtr = ctx.p);
  do {
    if (c === end) {
      if (!state)
        TomlError.x("unexpected end of key", ctx);
      if (state === 1)
        parsed.push(ctx.s.slice(sliceStart, ctx.p));
      return ctx.p++, parsed;
    } else if (c === 46) {
      if (!state)
        TomlError.x("illegal empty bare key", ctx);
      if (state === 1)
        parsed.push(ctx.s.slice(sliceStart, ctx.p));
      state = 0;
    } else if (!state && (c === 34 || c === 39)) {
      if (c === ctx.s.charCodeAt(ctx.p + 1) && c === ctx.s.charCodeAt(ctx.p + 2))
        TomlError.x("illegal quoted key: multiline strings are not allowed", ctx);
      parsed.push(parseString(ctx));
      state = 2;
      ctx.p--;
    } else if (c === 32 || c === 9) {
      if (state === 1) {
        parsed.push(ctx.s.slice(sliceStart, ctx.p));
        state = 2;
      }
    } else if (state === 2 || c < 48 && c !== 45 || c > 57 && c < 65 || c > 90 && c < 97 && c !== 95 || c > 122) {
      TomlError.x("illegal character in key", ctx);
    } else if (!state) {
      state = 1;
      sliceStart = ctx.p;
    }
  } while (c = ctx.s.charCodeAt(++ctx.p));
  TomlError.x("incomplete key-value: cannot find end of key", ctx, startPtr);
}
function parseInlineTable(ctx) {
  let startPtr = ctx.p++;
  let res = /* @__PURE__ */ Object.create(null);
  let seen = /* @__PURE__ */ new Set();
  let c;
  while (ctx.p < ctx.s.length) {
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p)) === 125) {
      ctx.p++;
      return res;
    }
    let k;
    let t = res;
    let hasOwn = false;
    let errPtr = ctx.p;
    let key2 = parseKey(ctx);
    for (let i = 0; i < key2.length; i++) {
      if (i)
        t = hasOwn ? t[k] : t[k] = /* @__PURE__ */ Object.create(null);
      k = key2[i];
      if ((hasOwn = Object.hasOwn(t, k)) && (typeof t[k] !== "object" || seen.has(t[k]))) {
        TomlError.x("trying to redefine an already defined value", ctx, errPtr);
      }
      let unsafe = k === "__proto__";
      if (ctx.uk && (unsafe || k === "constructor")) {
        t = ctx.uk !== 1 && TomlError.x("document contains an unsafe property", ctx, errPtr);
        break;
      }
      if (!hasOwn && unsafe) {
        Object.defineProperty(t, k, { enumerable: true, configurable: true, writable: true });
      }
    }
    if (hasOwn) {
      TomlError.x("trying to redefine an already defined value", ctx, errPtr);
    }
    skipVoid(ctx, true, true);
    let value = extractValue(
      ctx,
      125
      /* } */
    );
    if (t && typeof (t[k] = value) === "object")
      seen.add(value);
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p++)) === 125) {
      return res;
    }
    if (c !== 44)
      TomlError.x("expected comma or end of structure", ctx, ctx.p - 1);
  }
  TomlError.x("unfinished table", ctx, startPtr);
}
function parseArray(ctx) {
  let startPtr = ctx.p++;
  let res = [];
  let c;
  while (ctx.p < ctx.s.length) {
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p)) === 93) {
      ctx.p++;
      return res;
    }
    res.push(extractValue(
      ctx,
      93
      /* ] */
    ));
    skipVoid(ctx);
    if ((c = ctx.s.charCodeAt(ctx.p++)) === 93) {
      return res;
    }
    if (c !== 44)
      TomlError.x("expected comma or end of structure", ctx, ctx.p - 1);
  }
  TomlError.x("unfinished array", ctx, startPtr);
}

// node_modules/smol-toml/dist/parse.js
function peekTable(ctx, key2, table, meta, type) {
  let t = table;
  let m = meta;
  let k;
  let hasOwn = false;
  let state;
  for (let i = 0; i < key2.length; i++) {
    if (i) {
      t = hasOwn ? t[k] : t[k] = /* @__PURE__ */ Object.create(null);
      m = (state = m[k]).c;
      if (type === 0 && (state.t === 1 || state.t === 2)) {
        return null;
      }
      if (state.t === 2) {
        let l = t.length - 1;
        t = t[l];
        m = m[l].c;
      }
    }
    k = key2[i];
    if ((hasOwn = Object.hasOwn(t, k)) && m[k]?.t === 0 && m[k]?.d) {
      return null;
    }
    if (!hasOwn) {
      let unsafe = k === "__proto__";
      if (ctx.uk && (unsafe || k === "constructor"))
        return false;
      if (unsafe) {
        Object.defineProperty(t, k, { enumerable: true, configurable: true, writable: true });
        Object.defineProperty(m, k, { enumerable: true, configurable: true, writable: true });
      }
      m[k] = {
        t: i < key2.length - 1 && type === 2 ? 3 : type,
        d: false,
        i: 0,
        c: /* @__PURE__ */ Object.create(null)
      };
    }
  }
  state = m[k];
  if (state.t !== type && !(type === 1 && state.t === 3)) {
    return null;
  }
  if (type === 2) {
    if (!state.d) {
      state.d = true;
      t[k] = [];
    }
    t[k].push(t = /* @__PURE__ */ Object.create(null));
    state.c[state.i++] = state = { t: 1, d: false, i: 0, c: /* @__PURE__ */ Object.create(null) };
  }
  if (state.d) {
    return null;
  }
  state.d = true;
  if (type === 1) {
    t = hasOwn ? t[k] : t[k] = /* @__PURE__ */ Object.create(null);
  } else if (type === 0 && hasOwn) {
    return null;
  }
  return [k, t, state.c];
}
function validateTablePeek(ctx, peek, ptr) {
  if (peek === null || ctx.uk === 2)
    TomlError.x(peek === null ? "trying to redefine an already defined table or value" : "document contains an unsafe property", ctx, ptr);
}
function parse(toml, options = {}) {
  let ctx = {
    s: toml,
    p: 0,
    d: options.maxDepth ?? 1e3,
    bi: options.integersAsBigInt ?? false,
    ld: options.useLegacyDate ?? true,
    uk: options.unsafeKeyBehaviour === "throw" ? 2 : options.unsafeKeyBehaviour === "drop" ? 1 : 0
  };
  let res = /* @__PURE__ */ Object.create(null);
  let meta = /* @__PURE__ */ Object.create(null);
  let tmp;
  let skipping = false;
  let tbl = res;
  let m = meta;
  if (toml.charCodeAt(0) === 65279)
    ctx.p++;
  skipVoid(ctx);
  while (ctx.p < toml.length) {
    if (toml.charCodeAt(ctx.p) === 91) {
      let isTableArray = toml.charCodeAt(++ctx.p) === 91;
      tmp = ctx.p += +isTableArray;
      skipping = false;
      let k = parseKey(
        ctx,
        93
        /* ] */
      );
      if (isTableArray) {
        if (toml.charCodeAt(ctx.p) !== 93) {
          TomlError.x("expected end of table array declaration", ctx);
        }
        ctx.p++;
      }
      let p = peekTable(
        ctx,
        k,
        res,
        meta,
        isTableArray ? 2 : 1
        /* Type.EXPLICIT */
      );
      if (!p) {
        validateTablePeek(ctx, p, tmp);
        skipping = true;
      } else {
        m = p[2];
        tbl = p[1];
      }
    } else {
      tmp = ctx.p;
      let k = parseKey(ctx);
      let p = peekTable(
        ctx,
        k,
        tbl,
        m,
        0
        /* Type.DOTTED */
      );
      if (!p && !skipping)
        validateTablePeek(ctx, p, tmp);
      skipVoid(ctx, true, true);
      let v = extractValue(ctx, void 0);
      if (p && !skipping)
        p[1][p[0]] = v;
    }
    skipVoid(ctx, true);
    if (ctx.p < toml.length && (tmp = toml.charCodeAt(ctx.p)) !== 10 && (tmp !== 13 || toml.charCodeAt(ctx.p + 1) !== 10)) {
      TomlError.x("each key-value declaration must be followed by an end-of-line", ctx);
    }
    skipVoid(ctx);
  }
  return res;
}

// node_modules/smol-toml/dist/stringify.js
var HAS_WELLFORMED = !!"".isWellFormed;

// src/config.ts
var ConfigError = class extends UsageError {
};
function hasSlotLimit(config) {
  return typeof config.maxSlots === "number" && config.maxSlots > 0;
}
var CONFIG_FILE = "pool.toml";
var TOP_KEYS = /* @__PURE__ */ new Set(["maxSlots", "defaultTtl", "svnRoot", "projects", "branches", "aliases", "tags", "patchRetentionDays", "storage", "vhdx", "autoExpand", "variables"]);
var BRANCH_KEYS = /* @__PURE__ */ new Set(["pattern", "listFrom", "recentDays"]);
var STORAGE_KEYS = /* @__PURE__ */ new Set(["roots", "minFreeGiB"]);
var ROOT_KEYS = /* @__PURE__ */ new Set(["path", "minFreeGiB"]);
var VHDX_KEYS = /* @__PURE__ */ new Set(["storeRoot", "storeRoots", "baseBlockSizeMB", "childBlockSizeMB", "defaultBaseSizeGB", "maintRoot"]);
var AUTO_EXPAND_KEYS = /* @__PURE__ */ new Set(["maxPerBranch", "defaultKeep", "keepByBranch", "minBaseFreeGiB"]);
var TTL_RE = /^(\d+)(m|h|d|w)$/;
function isTtl(value) {
  return value === "forever" || TTL_RE.test(value) && Number(value.match(TTL_RE)[1]) > 0;
}
function leaseUntil(ttl, now) {
  if (ttl === "forever") return "forever";
  const match = ttl.match(TTL_RE);
  if (!match || Number(match[1]) <= 0) throw new UsageError(`\u4FDD\u7559\u65F6\u957F\u4E0D\u5408\u6CD5\uFF1A${ttl}`);
  const unit = { m: 6e4, h: 36e5, d: 864e5, w: 7 * 864e5 }[match[2]];
  return new Date(now.getTime() + Number(match[1]) * unit).toISOString();
}
function lineOf(text, section, key2) {
  const lines = text.split(/\r?\n/);
  let current = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const header = line.match(/^\[\s*([^\]]+?)\s*\]/);
    if (header) {
      current = header[1];
      if (!key2 && current === section) return i + 1;
      continue;
    }
    if (!key2) continue;
    if (current === section && new RegExp(`^["']?${escapeRe(key2)}["']?\\s*=`).test(line)) return i + 1;
    if (current === "" && section && new RegExp(`^${escapeRe(section)}\\.${escapeRe(key2)}\\s*=`).test(line)) return i + 1;
  }
  return void 0;
}
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function parseConfig(text) {
  let raw;
  try {
    raw = parse(text);
  } catch (error) {
    if (error instanceof TomlError) {
      throw new ConfigError(`${CONFIG_FILE} \u7B2C ${error.line} \u884C\uFF1A${error.message.split("\n")[0]}`);
    }
    throw new ConfigError(`${CONFIG_FILE} \u89E3\u6790\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
  }
  const fail = (section, key2, message) => {
    const line = lineOf(text, section, key2);
    const field = [section, key2].filter(Boolean).join(".");
    throw new ConfigError(`${CONFIG_FILE}${line ? ` \u7B2C ${line} \u884C` : ""} ${field}\uFF1A${message}`);
  };
  for (const key2 of Object.keys(raw)) {
    if (!TOP_KEYS.has(key2)) fail("", key2, "\u672A\u77E5\u5B57\u6BB5\uFF080.2.0 \u65AD\u4EE3\u540E\u4E0D\u63A5\u53D7\u65E7\u683C\u5F0F\uFF09");
  }
  const int = (section, key2, value, fallback, min) => {
    if (value === void 0) {
      if (fallback === void 0) fail(section, void 0, `\u7F3A\u5C11 ${key2}`);
      return fallback;
    }
    const n = typeof value === "bigint" ? Number(value) : value;
    if (typeof n !== "number" || !Number.isInteger(n) || n < min) fail(section, key2, `\u5E94\u4E3A\u4E0D\u5C0F\u4E8E ${min} \u7684\u6574\u6570`);
    return n;
  };
  const str = (section, key2, value, fallback) => {
    if (value === void 0) {
      if (fallback === void 0) fail(section, key2, "\u7F3A\u5C11\u8BE5\u5B57\u6BB5");
      return fallback;
    }
    if (typeof value !== "string" || value.trim() === "") fail(section, key2, "\u5E94\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32");
    return value.trim();
  };
  const strList = (section, key2, value) => {
    if (value === void 0) return [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
      fail(section, key2, "\u5E94\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32\u6570\u7EC4");
    }
    return value.map((v) => v.trim());
  };
  const table = (key2, allowed) => {
    const value = raw[key2];
    if (value === void 0) return {};
    if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date) fail("", key2, `\u5E94\u4E3A\u8868\uFF08[${key2}]\uFF09`);
    for (const k of Object.keys(value)) if (!allowed.has(k)) fail(key2, k, "\u672A\u77E5\u5B57\u6BB5");
    return value;
  };
  let maxSlots = null;
  if (raw.maxSlots !== void 0) {
    const parsedMax = int("", "maxSlots", raw.maxSlots, void 0, 0);
    if (parsedMax > 99) fail("", "maxSlots", "\u4E0D\u80FD\u8D85\u8FC7 99");
    maxSlots = parsedMax > 0 ? parsedMax : null;
  }
  const defaultTtl = str("", "defaultTtl", raw.defaultTtl, "1d");
  if (!isTtl(defaultTtl)) fail("", "defaultTtl", "\u5E94\u4E3A 30m\u300112h\u30011d\u30012w \u6216 forever");
  if (raw.svnRoot === void 0) fail("", void 0, "\u7F3A\u5C11 svnRoot");
  const svnRoot = str("", "svnRoot", raw.svnRoot).replace(/\/+$/, "");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(svnRoot)) fail("", "svnRoot", "\u5E94\u4E3A\u4ED3\u5E93 URL");
  const projects = strList("", "projects", raw.projects);
  const patchRetentionDays = int("", "patchRetentionDays", raw.patchRetentionDays, 30, 1);
  const b = table("branches", BRANCH_KEYS);
  const pattern = str("branches", "pattern", b.pattern, "branches/{name}").replace(/^\/+|\/+$/g, "");
  if (!pattern.includes("{name}")) fail("branches", "pattern", "\u5FC5\u987B\u5305\u542B {name}");
  const listFrom = strList("branches", "listFrom", b.listFrom).map((p) => p.replace(/^\/+|\/+$/g, ""));
  const recentDays = int("branches", "recentDays", b.recentDays, 30, 1);
  const a = table("aliases", new Set(Object.keys(raw.aliases ?? {})));
  const aliases = {};
  for (const [name, value] of Object.entries(a)) {
    aliases[name] = str("aliases", name, value).replace(/^\/+|\/+$/g, "");
  }
  const tags = strList("", "tags", raw.tags);
  if (tags.length > 32 || tags.some((t) => t.length > 64 || /[\r\n]/.test(t))) fail("", "tags", "\u6700\u591A 32 \u4E2A\u6807\u7B7E\uFF0C\u6BCF\u4E2A\u4E0D\u8D85\u8FC7 64 \u5B57\u7B26\u4E14\u4E0D\u542B\u6362\u884C");
  for (const name of projects) {
    if (!isBranchName(name)) fail("", "projects", `\u5206\u652F\u540D\u4E0D\u5408\u6CD5\uFF1A${name}`);
  }
  const storage = parseStorage(table("storage", STORAGE_KEYS), fail, int);
  const vhdx = raw.vhdx !== void 0 ? parseVhdx(table("vhdx", VHDX_KEYS), fail, int, str) : void 0;
  const autoExpand = raw.autoExpand !== void 0 ? parseAutoExpand(table("autoExpand", AUTO_EXPAND_KEYS), fail, int) : void 0;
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
    ...vhdx ? { vhdx } : {},
    ...autoExpand ? { autoExpand } : {},
    variables
  };
}
function isPowerOfTwoMB(n) {
  return Number.isInteger(n) && n >= 1 && n <= 256 && (n & n - 1) === 0;
}
function normalizeVhdxDir(dirRaw, key2, fail) {
  const trimmed = dirRaw.trim();
  if (!trimmed || !path2.isAbsolute(trimmed) || process.platform === "win32" && !/^[a-z]:[\\/]/i.test(trimmed)) {
    fail("vhdx", key2, `\u5E94\u4E3A\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55\uFF1A${dirRaw}`);
  }
  if (path2.resolve(trimmed) === path2.parse(path2.resolve(trimmed)).root || /[\u0000-\u001f]/.test(trimmed)) {
    fail("vhdx", key2, `\u4E0D\u80FD\u4F7F\u7528\u76D8\u6839\u6216\u542B\u63A7\u5236\u5B57\u7B26\u7684\u76EE\u5F55\uFF1A${dirRaw}`);
  }
  return path2.normalize(trimmed).replace(/[\\/]+$/, "");
}
function parseVhdx(raw, fail, int, str) {
  const collected = [];
  const seen = /* @__PURE__ */ new Set();
  const pushRoot = (candidate, key2) => {
    const norm = normalizeVhdxDir(candidate, key2, fail);
    const k = storageKey(norm);
    if (!seen.has(k)) {
      seen.add(k);
      collected.push(norm);
    }
  };
  if (raw.storeRoots !== void 0) {
    if (!Array.isArray(raw.storeRoots) || raw.storeRoots.length === 0) {
      fail("vhdx", "storeRoots", "\u5E94\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32\u6570\u7EC4");
    }
    for (const item of raw.storeRoots) {
      if (typeof item !== "string" || !item.trim()) {
        fail("vhdx", "storeRoots", "\u6BCF\u9879\u5E94\u4E3A\u975E\u7A7A\u76EE\u5F55\u5B57\u7B26\u4E32");
      }
      pushRoot(item, "storeRoots");
    }
  }
  if (raw.storeRoot !== void 0) {
    const storeRootRaw = str("vhdx", "storeRoot", raw.storeRoot);
    pushRoot(storeRootRaw, "storeRoot");
  }
  if (collected.length === 0) {
    fail("vhdx", "storeRoot", "\u7F3A\u5C11 storeRoot \u6216 storeRoots");
  }
  const storeRoot = collected[0];
  const baseBlockSizeMB = int("vhdx", "baseBlockSizeMB", raw.baseBlockSizeMB, 4, 1);
  if (!isPowerOfTwoMB(baseBlockSizeMB)) fail("vhdx", "baseBlockSizeMB", "\u5E94\u4E3A 1..256 \u4E4B\u95F4\u7684 2 \u7684\u5E42");
  const childBlockSizeMB = int("vhdx", "childBlockSizeMB", raw.childBlockSizeMB, 1, 1);
  if (!isPowerOfTwoMB(childBlockSizeMB)) fail("vhdx", "childBlockSizeMB", "\u5E94\u4E3A 1..256 \u4E4B\u95F4\u7684 2 \u7684\u5E42");
  const defaultBaseSizeGB = int("vhdx", "defaultBaseSizeGB", raw.defaultBaseSizeGB, 1400, 100);
  if (defaultBaseSizeGB > 65536) fail("vhdx", "defaultBaseSizeGB", "\u5E94\u4E3A 100..65536 \u4E4B\u95F4\u7684\u6574\u6570");
  let maintRoot = path2.join(storeRoot, ".maint");
  if (raw.maintRoot !== void 0) {
    maintRoot = normalizeVhdxDir(str("vhdx", "maintRoot", raw.maintRoot), "maintRoot", fail);
  }
  return { storeRoot, storeRoots: collected, baseBlockSizeMB, childBlockSizeMB, defaultBaseSizeGB, maintRoot };
}
function parseAutoExpand(raw, fail, int) {
  let maxPerBranch = null;
  if (raw.maxPerBranch !== void 0) {
    const parsed = int("autoExpand", "maxPerBranch", raw.maxPerBranch, void 0, 0);
    if (parsed > 99) fail("autoExpand", "maxPerBranch", "\u4E0D\u80FD\u8D85\u8FC7 99");
    maxPerBranch = parsed > 0 ? parsed : null;
  }
  const defaultKeep = int("autoExpand", "defaultKeep", raw.defaultKeep, 1, 0);
  if (defaultKeep > 99) fail("autoExpand", "defaultKeep", "\u4E0D\u80FD\u8D85\u8FC7 99");
  const keepByBranch = {};
  if (raw.keepByBranch !== void 0) {
    const val = raw.keepByBranch;
    if (!val || typeof val !== "object" || Array.isArray(val) || val instanceof Date) {
      fail("autoExpand", "keepByBranch", "\u5E94\u4E3A\u8868\uFF08{ trunk = 4 }\uFF09");
    }
    for (const [branch2, count] of Object.entries(val)) {
      if (!isBranchName(branch2)) fail("autoExpand", `keepByBranch.${branch2}`, `\u5206\u652F\u540D\u4E0D\u5408\u6CD5\uFF1A${branch2}`);
      const n = typeof count === "bigint" ? Number(count) : count;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 99) {
        fail("autoExpand", `keepByBranch.${branch2}`, "\u5E94\u4E3A 0..99 \u4E4B\u95F4\u7684\u6574\u6570");
      }
      keepByBranch[branch2] = n;
    }
  }
  const minBaseFreeGiB = int("autoExpand", "minBaseFreeGiB", raw.minBaseFreeGiB, 100, 0);
  if (minBaseFreeGiB > 1e4) fail("autoExpand", "minBaseFreeGiB", "\u5E94\u4E3A 0..10000 \u4E4B\u95F4\u7684\u6574\u6570");
  return { maxPerBranch, defaultKeep, keepByBranch, minBaseFreeGiB };
}
function parseVariables(raw, fail) {
  if (raw === void 0) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw instanceof Date) fail("", "variables", "\u5E94\u4E3A\u8868\uFF08[variables]\uFF09");
  const out = {};
  for (const [key2, value] of Object.entries(raw)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key2)) fail("variables", key2, "\u53D8\u91CF\u540D\u53EA\u80FD\u662F\u5C0F\u5199\u5B57\u6BCD\u3001\u6570\u5B57\u548C\u4E0B\u5212\u7EBF\uFF0C\u4E14\u4EE5\u5B57\u6BCD\u5F00\u5934");
    if (typeof value !== "string" || /[\r\n\x00-\x1f]/.test(value) || value.length > 512) fail("variables", key2, "\u53D8\u91CF\u503C\u987B\u4E3A\u5355\u884C\u5B57\u7B26\u4E32\uFF0C\u6700\u957F 512 \u5B57\u7B26");
    out[key2] = value;
  }
  return out;
}
function storageKey(p) {
  const normalized = path2.normalize(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function parseStorage(disk, fail, int) {
  const minFreeGiB = int("storage", "minFreeGiB", disk.minFreeGiB, 0, 0);
  if (disk.roots === void 0) fail("storage", void 0, "\u7F3A\u5C11 [storage].roots");
  if (!Array.isArray(disk.roots) || disk.roots.length === 0) fail("storage", "roots", "\u5E94\u4E3A\u975E\u7A7A\u6570\u7EC4");
  const roots = [];
  const seen = /* @__PURE__ */ new Map();
  for (const item of disk.roots) {
    let dir = item;
    let min = minFreeGiB;
    if (item && typeof item === "object" && !Array.isArray(item) && !(item instanceof Date)) {
      const entry = item;
      for (const k of Object.keys(entry)) if (!ROOT_KEYS.has(k)) fail("storage", "roots", `\u672A\u77E5\u5B57\u6BB5 ${k}`);
      dir = entry.path;
      if (entry.minFreeGiB !== void 0) {
        const n = typeof entry.minFreeGiB === "bigint" ? Number(entry.minFreeGiB) : entry.minFreeGiB;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 0) fail("storage", "roots", "minFreeGiB \u5E94\u4E3A\u4E0D\u5C0F\u4E8E 0 \u7684\u6574\u6570");
        min = n;
      }
    }
    if (typeof dir !== "string" || dir.trim() === "") fail("storage", "roots", "\u6BCF\u9879\u5E94\u4E3A\u76EE\u5F55\u5B57\u7B26\u4E32\u6216 { path, minFreeGiB }");
    const root = dir.trim();
    if (!path2.isAbsolute(root) || process.platform === "win32" && !/^[a-z]:[\\/]/i.test(root)) fail("storage", "roots", `\u5E94\u4E3A\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55\uFF1A${root}`);
    if (path2.resolve(root) === path2.parse(path2.resolve(root)).root || /[\u0000-\u001f]/.test(root)) fail("storage", "roots", `\u4E0D\u80FD\u4F7F\u7528\u76D8\u6839\u6216\u542B\u63A7\u5236\u5B57\u7B26\u7684\u76EE\u5F55\uFF1A${root}`);
    const value = { path: path2.normalize(root), minFreeGiB: min };
    const prev = seen.get(storageKey(root));
    if (prev) {
      if (prev.minFreeGiB !== min) fail("storage", "roots", `${root} \u91CD\u590D\u4E14\u4E0B\u9650\u4E0D\u540C`);
      continue;
    }
    seen.set(storageKey(root), value);
    roots.push(value);
  }
  return { roots, minFreeGiB };
}
function configPath(root) {
  return path2.join(root, CONFIG_FILE);
}
function loadConfig(root) {
  const file = configPath(root);
  if (!existsSync(file)) throw new ConfigError(`\u6C60\u6839 ${root} \u4E0B\u6CA1\u6709 ${CONFIG_FILE}`);
  return validateConfigForPool(root, parseConfig(readFileSync(file, "utf8")));
}
function validateConfigForPool(root, config) {
  const pool = storageKey(path2.resolve(root));
  for (const r of config.storage.roots) {
    const target = storageKey(path2.resolve(r.path));
    const relInPool = path2.relative(pool, target);
    if (relInPool === "" || relInPool !== ".." && !relInPool.startsWith(`..${path2.sep}`) && !path2.isAbsolute(relInPool)) {
      throw new ConfigError(`${CONFIG_FILE} storage.roots\uFF1A${r.path} \u5728\u6C60\u5B9A\u4E49\u76EE\u5F55 ${root} \u91CC\u9762`);
    }
    const relContainsPool = path2.relative(target, pool);
    if (relContainsPool === "" || relContainsPool !== ".." && !relContainsPool.startsWith(`..${path2.sep}`) && !path2.isAbsolute(relContainsPool)) {
      throw new ConfigError(`${CONFIG_FILE} storage.roots\uFF1A${r.path} \u4E0D\u80FD\u5305\u542B\u6C60\u5B9A\u4E49\u76EE\u5F55 ${root}`);
    }
  }
  if (config.vhdx) {
    const rootsToCheck = config.vhdx.storeRoots.length ? config.vhdx.storeRoots : [config.vhdx.storeRoot];
    for (const sr of rootsToCheck) {
      const storeKey = storageKey(path2.resolve(sr));
      const relInPool = path2.relative(pool, storeKey);
      if (relInPool === "" || relInPool !== ".." && !relInPool.startsWith(`..${path2.sep}`) && !path2.isAbsolute(relInPool)) {
        throw new ConfigError(`${CONFIG_FILE} vhdx.storeRoot\uFF1A${sr} \u4E0D\u80FD\u5728\u6C60\u5B9A\u4E49\u76EE\u5F55 ${root} \u91CC\u9762`);
      }
      const relContainsPool = path2.relative(storeKey, pool);
      if (relContainsPool === "" || relContainsPool !== ".." && !relContainsPool.startsWith(`..${path2.sep}`) && !path2.isAbsolute(relContainsPool)) {
        throw new ConfigError(`${CONFIG_FILE} vhdx.storeRoot\uFF1A${sr} \u4E0D\u80FD\u5305\u542B\u6C60\u5B9A\u4E49\u76EE\u5F55 ${root}`);
      }
    }
  }
  return config;
}
function tomlString(value) {
  return JSON.stringify(value);
}
function updateStorageConfigText(text, roots, minFreeGiB) {
  const hasBom = text.startsWith("\uFEFF");
  const body = hasBom ? text.slice(1) : text;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split(/\r?\n/);
  const block = [
    "[storage]",
    "roots = [",
    ...roots.map((r) => `  { path = ${tomlString(path2.normalize(r.path))}, minFreeGiB = ${r.minFreeGiB} },`),
    "]",
    `minFreeGiB = ${minFreeGiB}`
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
  let nextLines;
  if (start !== -1) {
    const hadTrailingBlank = end < lines.length && end > start && lines[end - 1].trim() === "";
    const replacement = hadTrailingBlank ? [...block, ""] : block;
    nextLines = [...lines.slice(0, start), ...replacement, ...lines.slice(end)];
  } else {
    const kept = [];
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
function saveStorageConfig(root, roots, minFreeGiB) {
  const file = configPath(root);
  if (!existsSync(file)) throw new ConfigError(`\u6C60\u6839 ${root} \u4E0B\u6CA1\u6709 ${CONFIG_FILE}`);
  const original = readFileSync(file, "utf8");
  const updated = updateStorageConfigText(original, roots, minFreeGiB);
  const parsed = validateConfigForPool(root, parseConfig(updated));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync2(tmp, updated, "utf8");
  renameSync(tmp, file);
  return parsed;
}
function updateVhdxConfigText(text, vhdx) {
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
  let nextLines;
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
    const block = [
      "[vhdx]",
      `storeRoot = ${tomlString(path2.normalize(roots[0]).replace(/[\\/]+$/, ""))}`,
      `storeRoots = [`,
      ...roots.map((r) => `  ${tomlString(path2.normalize(r).replace(/[\\/]+$/, ""))},`),
      `]`,
      `baseBlockSizeMB = ${vhdx.baseBlockSizeMB}`,
      `childBlockSizeMB = ${vhdx.childBlockSizeMB}`,
      `defaultBaseSizeGB = ${vhdx.defaultBaseSizeGB}`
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
function saveVhdxConfig(root, vhdx) {
  const file = configPath(root);
  if (!existsSync(file)) throw new ConfigError(`\u6C60\u6839 ${root} \u4E0B\u6CA1\u6709 ${CONFIG_FILE}`);
  const original = readFileSync(file, "utf8");
  const updated = updateVhdxConfigText(original, vhdx);
  const parsed = validateConfigForPool(root, parseConfig(updated));
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync2(tmp, updated, "utf8");
  renameSync(tmp, file);
  return parsed;
}
function isBranchName(name) {
  if (!name || name !== name.trim()) return false;
  if (/[\u0000-\u001f]/.test(name)) return false;
  if (name.startsWith("/") || name.includes("://")) return false;
  return !name.split("/").some((part) => part === "" || part === "." || part === "..");
}
function branchPath(config, name) {
  return config.aliases[name] ?? config.branches.pattern.replace("{name}", name);
}
function branchUrl(config, name) {
  return `${config.svnRoot}/${branchPath(config, name)}`;
}
function branchFromPath(config, repoPath) {
  const rel = repoPath.replace(/^\/+|\/+$/g, "");
  for (const [name, value] of Object.entries(config.aliases)) {
    if (value === rel) return name;
  }
  const [prefix, suffix] = config.branches.pattern.split("{name}");
  if (rel.length > prefix.length + suffix.length && rel.startsWith(prefix) && rel.endsWith(suffix)) {
    const name = rel.slice(prefix.length, rel.length - suffix.length);
    if (isBranchName(name)) return name;
  }
  return void 0;
}
function branchFromUrl(config, url) {
  const a = safeDecode(url).replace(/\/+$/, "");
  const root = safeDecode(config.svnRoot);
  if (!a.startsWith(`${root}/`)) return void 0;
  return branchFromPath(config, a.slice(root.length + 1));
}
function sameUrl(a, b) {
  return safeDecode(a).replace(/\/+$/, "") === safeDecode(b).replace(/\/+$/, "");
}
function safeDecode(url) {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

// src/manifest.ts
var branch = { name: "branch", type: "string", required: true, label: "\u5206\u652F" };
var copyParam = { name: "copy", type: "string", label: "\u4EFB\u52A1\u526F\u672C ID" };
var slotParam = { name: "slot", type: "string", required: true, label: "\u69FD\u4F4D ID" };
var revision = { name: "revision", type: "number", label: "SVN \u7248\u672C\u53F7", description: "\u53EF\u9009\uFF1B\u4E0D\u586B\u6309 HEAD" };
var candidates = {
  id: "candidates",
  displayName: "\u5019\u9009\u5206\u652F",
  description: "\u5F00\u5206\u652F\u7684\u5019\u9009\u9879\uFF1A\u6C60\u4E2D\u5DF2\u6709\u3001projects\u3001\u6700\u8FD1\u4F7F\u7528\u3001listFrom \u4E0B\u6700\u8FD1\u6709\u63D0\u4EA4\u7684\u5206\u652F",
  kind: "query",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true
};
var occupied = {
  id: "occupied",
  displayName: "\u5360\u7528\u4E2D\u7684\u5206\u652F",
  description: "\u91CA\u653E\u5206\u652F\u7684\u5019\u9009\u9879\uFF1A\u5F53\u524D\u6709\u6709\u6548\u79DF\u7EA6\u7684\u5206\u652F",
  kind: "query",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true
};
var status = {
  id: "status",
  displayName: "\u6C60\u72B6\u6001",
  description: "\u6BCF\u4E2A\u69FD\u4F4D\u7684\u5206\u652F\u3001\u72B6\u6001\u3001\u79DF\u7EA6\u3001\u7248\u672C\u3001\u5B9E\u9645\u5B58\u653E\u8DEF\u5F84\uFF1B\u52A0 --reconcile \u65F6\u5148\u6309\u78C1\u76D8 .svn \u6821\u6B63\u6C60\u5916\u6539\u52A8",
  kind: "query",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    { name: "brief", type: "boolean", default: false, label: "\u5FEB\u901F\u6A21\u5F0F" },
    { name: "reconcile", type: "boolean", default: false, label: "\u5BF9\u8D26\u78C1\u76D8\u4E8B\u5B9E" }
  ]
};
var plan = {
  id: "plan",
  displayName: "\u653E\u7F6E\u8BA1\u5212",
  description: "\u53EA\u8BFB\u56DE\u663E\u76EE\u6807\u4E0E\u5019\u9009\uFF0C\u4E0D\u5360\u69FD",
  kind: "query",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [branch, copyParam, { name: "purpose", type: "string", label: "\u7528\u9014\uFF08open/copy/maintain\uFF09" }, revision]
};
var claim = {
  id: "claim",
  displayName: "\u767B\u8BB0\u5360\u7528\u5206\u652F",
  description: "\u9009\u69FD\u5E76\u767B\u8BB0\uFF08\u5199 state/\u79DF\u7EA6/op\uFF09\uFF0C\u4E0D\u8DD1 svn\u3001\u4E0D\u5EFA\u76EE\u5F55\u3001\u4E0D\u5EFA\u94FE\u63A5\uFF1B\u69FD\u4F4D\u4E0D\u591F\u660E\u786E\u5931\u8D25\u3002\u767B\u8BB0\u540E\u7531\u7F16\u6392\u5C42\u8C03\u5DE5\u7A0B\u51C6\u5907\u5DE5\u5177\u8DD1 svn\uFF0C\u518D\u8C03 complete \u6536\u517B",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    branch,
    copyParam,
    { name: "linkName", type: "string", label: "\u72EC\u7ACB\u5165\u53E3\u94FE\u63A5\u540D", description: "\u53EF\u9009\uFF1B\u5199\u5165 work/<\u540D\u79F0> \u7A33\u5B9A\u5165\u53E3\uFF08\u4EC5\u9650 ASCII\uFF09" },
    { name: "pin", type: "boolean", label: "\u56FA\u5B9A\u72EC\u5360\u69FD\u4F4D", description: "\u53EF\u9009\uFF1B\u663E\u5F0F\u6307\u5B9A\u662F\u5426\u6302\u6301\u4E45\u9501\uFF0C\u7F3A\u7701\u65F6\u5BF9\u5E26 copy \u7684\u69FD\u4F4D\u4FDD\u6301\u517C\u5BB9" },
    { name: "pinHoldId", type: "string", label: "\u6301\u4E45\u9501 ID", description: "\u53EF\u9009\uFF1B\u56FA\u5B9A\u72EC\u5360\u65F6\u4F7F\u7528\u7684 holdId" },
    { name: "inplaceSlot", type: "string", label: "\u539F\u5730\u5207\u6362\u69FD\u4F4D ID", description: "\u53EF\u9009\uFF1B\u56FA\u5B9A\u72EC\u5360\u5361\u7247\u539F\u5730\u5207\u5206\u652F\u65F6\u6307\u5B9A\u81EA\u8EAB\u5F53\u524D\u69FD\u4F4D" },
    { name: "approvedSlot", type: "string", label: "\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D" },
    { name: "approvedPath", type: "string", label: "\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D\u8DEF\u5F84" },
    { name: "ttl", type: "string", label: "\u4FDD\u7559\u65F6\u957F" },
    { name: "tag", type: "string", label: "\u6807\u7B7E" },
    { name: "ownerPid", type: "number", label: "\u7F16\u6392\u8FDB\u7A0B PID", description: "op \u5C5E\u4E3B\uFF1B\u7F16\u6392\u5C42\u957F\u9A7B\u8FDB\u7A0B pid\uFF0C\u907F\u514D\u88AB gc \u6309 pidAlive \u8BEF\u56DE\u6536" },
    revision
  ]
};
var setLink = {
  id: "set-link",
  displayName: "\u4FEE\u6539\u69FD\u4F4D\u5165\u53E3\u94FE\u63A5\u540D",
  description: "\u539F\u5B50\u66F4\u65B0\u6307\u5B9A\u69FD\u4F4D\u7684\u7A33\u5B9A\u5165\u53E3\u94FE\u63A5\u540D\uFF08work/<\u540D\u79F0>\uFF09\u5E76\u6E05\u7406\u65E7\u94FE\u63A5",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    branch,
    copyParam,
    { name: "linkName", type: "string", label: "\u65B0\u5165\u53E3\u94FE\u63A5\u540D", description: "\u7559\u7A7A\u5B57\u7B26\u4E32\u8868\u793A\u6062\u590D\u9ED8\u8BA4" }
  ]
};
var complete = {
  id: "complete",
  displayName: "\u5B8C\u6210\u767B\u8BB0",
  description: "\u5DE5\u7A0B\u51C6\u5907\u5DE5\u5177\u8DD1\u5B8C svn \u540E\u6536\u517B\uFF1A\u6E05 op\u3001\u5C31\u7EEA\u3001\u56DE\u586B revision\u3001\u5EFA\u5206\u652F\u5165\u53E3\u4E0E\u5386\u53F2",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam, revision]
};
var abandon = {
  id: "abandon",
  displayName: "\u653E\u5F03\u767B\u8BB0",
  description: "\u5DE5\u7A0B\u51C6\u5907\u5DE5\u5177\u5931\u8D25\u65F6\u56DE\u6EDA\u767B\u8BB0\u7684 op\uFF08\u4FDD\u7559\u69FD\u4F4D\uFF09",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam]
};
var release = {
  id: "release",
  displayName: "\u91CA\u653E\u5206\u652F",
  description: "\u6E05\u9664\u79DF\u7EA6\uFF0C\u4E0D\u52A8\u6587\u4EF6",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [branch, copyParam]
};
var hold = {
  id: "hold",
  displayName: "\u4FDD\u62A4\u5DE5\u4F5C\u526F\u672C",
  description: "\u5916\u90E8\u5E94\u7528\u4F7F\u7528\u5DE5\u4F5C\u526F\u672C\u65F6\u52A0\u4FDD\u62A4",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    branch,
    { name: "holdId", type: "string", required: true, label: "\u6301\u6709\u8005 ID" },
    copyParam,
    { name: "expectedPath", type: "string", required: true, label: "\u786E\u8BA4\u7684\u76EE\u5F55" },
    { name: "ownerPid", type: "number", label: "\u5C5E\u4E3B\u8FDB\u7A0B PID" },
    { name: "ttl", type: "string", label: "\u79DF\u7EA6\u65F6\u957F", description: "\u53EF\u9009\uFF0C\u4F8B\u5982 30m\u30012h\uFF1B\u5230\u671F\u540E\u81EA\u52A8\u56DE\u6536" },
    { name: "mode", type: "string", label: "\u4FDD\u62A4\u6A21\u5F0F", description: "\u53EF\u9009\uFF1Aexclusive\uFF08\u72EC\u5360\uFF09\u6216 attach\uFF08\u534F\u4F5C\u9644\u7740\uFF09" },
    { name: "label", type: "string", label: "\u8BF4\u660E" }
  ]
};
var unhold = {
  id: "unhold",
  displayName: "\u89E3\u9664\u4FDD\u62A4",
  description: "\u89E3\u9664\u6307\u5B9A holdId \u7684\u4FDD\u62A4",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    branch,
    { name: "holdId", type: "string", required: true, label: "\u6301\u6709\u8005 ID" },
    copyParam,
    { name: "confirmClosed", type: "boolean", default: false, label: "\u5DF2\u5173\u95ED\u76F8\u5173\u5E94\u7528" },
    { name: "releaseLease", type: "boolean", default: false, label: "\u540C\u65F6\u91CA\u653E\u79DF\u7EA6" },
    { name: "clearLink", type: "boolean", default: false, label: "\u540C\u65F6\u6E05\u7406\u4E13\u5C5E\u5165\u53E3\u94FE\u63A5" }
  ]
};
var gc = {
  id: "gc",
  displayName: "\u6C60\u56DE\u6536",
  description: "\u63A8\u8FDB\u4E2D\u65AD\u6062\u590D\u3001\u6821\u6B63\u6C60\u5916\u6539\u52A8\u3001\u7F29\u5BB9\u3001\u6E05\u7406\u5931\u6548\u5165\u53E3\u4E0E\u8FC7\u671F\u5B58\u6863",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true
};
var slotVars = { name: "vars", type: "string", label: "\u69FD\u7EA7\u53D8\u91CF\uFF08JSON \u5BF9\u8C61\u5B57\u7B26\u4E32\uFF09" };
var diskFree = {
  id: "disk-free",
  displayName: "\u5B58\u50A8\u76EE\u5F55\u5269\u4F59\u7A7A\u95F4",
  description: "\u5217\u51FA [storage].roots \u6BCF\u4E2A\u76EE\u5F55\u7684\u5269\u4F59\u7A7A\u95F4\u4E0E\u4E0B\u9650\uFF1B\u53EA\u8BFB",
  kind: "query",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true
};
var slotAdd = {
  id: "slot-add",
  displayName: "\u65B0\u589E\u69FD\u4F4D",
  description: "\u6309 [storage].roots \u843D\u70B9\u51C6\u5165\u65B0\u589E\u4E00\u4E2A\u7A7A\u69FD\uFF0C\u53EA\u5199 state.json\uFF0C\u4E0D\u68C0\u51FA\u3001\u4E0D\u521B\u5EFA\u76EE\u5F55",
  kind: "action",
  idempotent: false,
  supportsDryRun: true,
  supportsResultJson: true
};
var slotRemove = {
  id: "slot-remove",
  displayName: "\u5254\u9664\u69FD\u4F4D",
  description: "\u9636\u6BB5 1 \u6807\u8BB0\u5220\u9664\uFF1A\u5C06\u7A7A\u95F2\u69FD\u4F4D\u5254\u9664\u51FA\u6C60\u5E76\u8F6C\u5165 retired \u6E05\u5355\uFF0C\u7269\u7406\u76EE\u5F55\u539F\u8DEF\u5F84\u4FDD\u7559\u4E0D\u52A8\uFF1B\u53D7\u4FDD\u62A4\u3001\u6709\u6548\u79DF\u7EA6\u3001\u4EFB\u52A1\u526F\u672C\u6216\u8FDB\u884C\u4E2D\u64CD\u4F5C\u7684\u69FD\u62D2\u7EDD\u5254\u9664",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam]
};
var slotRestore = {
  id: "slot-restore",
  displayName: "\u6062\u590D\u5DF2\u5254\u9664\u69FD\u4F4D",
  description: "\u5C06\u5C1A\u672A\u5F00\u59CB\u7269\u7406\u6E05\u7406\u7684 retired \u69FD\u4F4D\u539F\u6837\u6062\u590D\u56DE\u6C60",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam]
};
var slotForget = {
  id: "slot-forget",
  displayName: "\u79FB\u51FA\u5F85\u5220\u6E05\u5355",
  description: "\u5C06\u5DF2\u5254\u9664\u69FD\u4F4D\u4ECE state.retired \u79FB\u51FA\uFF0C\u7269\u7406\u76EE\u5F55\u4FDD\u7559\u4EA4\u7531\u7528\u6237\u81EA\u884C\u7BA1\u7406",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam]
};
var slotPurgeBegin = {
  id: "slot-purge-begin",
  displayName: "\u5F00\u59CB\u5F7B\u5E95\u5220\u9664\u9000\u5F79\u69FD\u4F4D",
  description: "\u9636\u6BB5 2 \u767B\u8BB0 purging \u72B6\u6001\u5E76\u8FD4\u56DE\u7ECF\u5B89\u5168\u6821\u9A8C\u7684\u7269\u7406\u76EE\u5F55\u8DEF\u5F84\uFF08\u5B9E\u9645\u5220\u9664\u5728\u6C60\u9501\u5916\u6267\u884C\uFF09",
  kind: "action",
  idempotent: false,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam, { name: "ownerPid", type: "number", label: "\u6E05\u7406\u8FDB\u7A0B PID" }]
};
var slotPurgeFinish = {
  id: "slot-purge-finish",
  displayName: "\u7ED3\u675F\u5F7B\u5E95\u5220\u9664\u9000\u5F79\u69FD\u4F4D",
  description: "\u9636\u6BB5 2 \u6E05\u7406\u5B8C\u6210\u540E\u56DE\u5199 state.retired\uFF08\u6210\u529F\u79FB\u9664\u8BB0\u5F55\uFF0C\u672A\u5B8C\u5219\u6807 failed \u53EF\u65AD\u70B9\u7EED\u5220\uFF09",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam, { name: "ok", type: "boolean", default: false, label: "\u662F\u5426\u5DF2\u5F7B\u5E95\u5220\u51C0" }, { name: "error", type: "string", label: "\u5931\u8D25\u6216\u4E2D\u65AD\u8BF4\u660E" }]
};
var slotEdit = {
  id: "slot-edit",
  displayName: "\u7F16\u8F91\u69FD\u4F4D\u53D8\u91CF",
  description: "\u8BBE\u7F6E\u69FD\u7EA7 variables\uFF08\u5982 bind_svn_branch\uFF09\uFF0C\u547D\u4EE4\u4E0E\u53C2\u6570\u53EF\u7528 {slot.xxx} \u5F15\u7528",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [slotParam, slotVars]
};
var slotBindVhdx = {
  id: "slot-bind-vhdx",
  displayName: "\u7ED1\u5B9A\u69FD\u4F4D VHDX \u5B50\u76D8",
  description: "\u5728 state.json \u4E2D\u8BB0\u5F55\u6216\u6E05\u9664\u69FD\u4F4D\u5173\u8054\u7684\u5DEE\u5206 VHDX \u5B50\u76D8\u5143\u4FE1\u606F",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    slotParam,
    { name: "base", type: "string", label: "\u9690\u85CF\u6BCD\u76D8\u952E\u540D" },
    { name: "child", type: "string", label: "\u5B50\u76D8\u540D\u79F0" },
    { name: "vhdxPath", type: "string", label: "\u5B50\u76D8\u6587\u4EF6\u7EDD\u5BF9\u8DEF\u5F84" },
    { name: "blockSizeMb", type: "number", label: "\u5B50\u76D8\u5757\u5927\u5C0F\uFF08MB\uFF09" },
    { name: "clear", type: "boolean", default: false, label: "\u6E05\u9664\u7ED1\u5B9A" }
  ]
};
var vhdxConfigSet = {
  id: "vhdx-config-set",
  displayName: "\u914D\u7F6E VHDX \u9690\u85CF\u6BCD\u76D8\u7B56\u7565",
  description: "\u542F\u7528\u3001\u4FEE\u6539\u6216\u5173\u95ED pool.toml \u7684 [vhdx] \u6BB5\uFF08\u652F\u6301\u591A\u6BCD\u76D8\u76EE\u5F55 storeRoots\uFF09",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    { name: "storeRoots", type: "string", label: "\u6BCD\u76D8\u76EE\u5F55\u5217\u8868\uFF08JSON \u5B57\u7B26\u4E32\u6570\u7EC4\uFF09" },
    { name: "baseBlockSizeMb", type: "number", label: "\u6BCD\u76D8\u5757\u5927\u5C0F\uFF08MB\uFF09" },
    { name: "childBlockSizeMb", type: "number", label: "\u5B50\u76D8\u5757\u5927\u5C0F\uFF08MB\uFF09" },
    { name: "defaultBaseSizeGb", type: "number", label: "\u9ED8\u8BA4\u6BCD\u76D8\u4E0A\u9650\uFF08GiB\uFF09" },
    { name: "createDirs", type: "boolean", default: true, label: "\u76EE\u5F55\u4E0D\u5B58\u5728\u65F6\u81EA\u52A8\u521B\u5EFA" },
    { name: "clear", type: "boolean", default: false, label: "\u5173\u95ED [vhdx]" }
  ]
};
var storageAdd = {
  id: "storage-add",
  displayName: "\u65B0\u589E\u5B58\u50A8\u76EE\u5F55",
  description: "\u5411 pool.toml \u7684 [storage].roots \u65B0\u589E\u4E00\u6761\u69FD\u4F4D\u5B58\u50A8\u76EE\u5F55\u914D\u7F6E\uFF08\u53EF\u9009\u81EA\u52A8\u521B\u5EFA\u76EE\u5F55\uFF09",
  kind: "action",
  idempotent: false,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    { name: "path", type: "string", required: true, label: "\u76EE\u5F55\u8DEF\u5F84" },
    { name: "minFreeGib", type: "number", label: "\u5B89\u5168\u4E0B\u9650\uFF08GiB\uFF09" },
    { name: "createDir", type: "boolean", default: true, label: "\u76EE\u5F55\u4E0D\u5B58\u5728\u65F6\u81EA\u52A8\u521B\u5EFA" }
  ]
};
var storageUpdate = {
  id: "storage-update",
  displayName: "\u4FEE\u6539\u5B58\u50A8\u76EE\u5F55",
  description: "\u4FEE\u6539 pool.toml \u7684 [storage].roots \u4E2D\u6307\u5B9A\u76EE\u5F55\u7684\u8DEF\u5F84\u6216\u5B89\u5168\u4E0B\u9650\uFF08\u6709\u69FD\u4F4D\u65F6\u53EA\u5141\u8BB8\u8C03\u6574\u4E0B\u9650\uFF09",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [
    { name: "oldPath", type: "string", required: true, label: "\u539F\u76EE\u5F55\u8DEF\u5F84" },
    { name: "path", type: "string", required: true, label: "\u65B0\u76EE\u5F55\u8DEF\u5F84" },
    { name: "minFreeGib", type: "number", label: "\u5B89\u5168\u4E0B\u9650\uFF08GiB\uFF09" },
    { name: "createDir", type: "boolean", default: true, label: "\u76EE\u5F55\u4E0D\u5B58\u5728\u65F6\u81EA\u52A8\u521B\u5EFA" }
  ]
};
var storageRemove = {
  id: "storage-remove",
  displayName: "\u79FB\u9664\u5B58\u50A8\u76EE\u5F55",
  description: "\u4ECE pool.toml \u7684 [storage].roots \u79FB\u9664\u65E0\u69FD\u4F4D\u5360\u7528\u7684\u5B58\u50A8\u76EE\u5F55\uFF08\u81F3\u5C11\u4FDD\u7559 1 \u4E2A\uFF0C\u4E0D\u5220\u7269\u7406\u6587\u4EF6\uFF09",
  kind: "action",
  idempotent: true,
  supportsDryRun: true,
  supportsResultJson: true,
  params: [{ name: "path", type: "string", required: true, label: "\u76EE\u5F55\u8DEF\u5F84" }]
};
var manifest = {
  id: "workingCopyPool",
  displayName: "\u5DE5\u4F5C\u526F\u672C\u6C60",
  schemaVersion: 1,
  runtime: "node",
  entry: "dist/pack.mjs",
  tools: [
    candidates,
    occupied,
    status,
    plan,
    claim,
    complete,
    abandon,
    release,
    hold,
    unhold,
    setLink,
    gc,
    diskFree,
    slotAdd,
    slotRemove,
    slotRestore,
    slotForget,
    slotPurgeBegin,
    slotPurgeFinish,
    slotEdit,
    slotBindVhdx,
    vhdxConfigSet,
    storageAdd,
    storageUpdate,
    storageRemove
  ]
};

// src/pool.ts
import { existsSync as existsSync6, lstatSync as lstatSync5, mkdirSync as mkdirSync7, readdirSync as readdirSync2, realpathSync as realpathSync5, rmdirSync, rmSync as rmSync4 } from "node:fs";
import path12 from "node:path";

// shared/occupants.ts
import { closeSync, existsSync as existsSync3, mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync as writeFileSync3 } from "node:fs";
import os2 from "node:os";
import path4 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";

// shared/exec.ts
import { spawn } from "node:child_process";
import { createWriteStream, existsSync as existsSync2, mkdirSync as mkdirSync2 } from "node:fs";
import path3 from "node:path";
import { StringDecoder } from "node:string_decoder";
var OUTPUT_TAIL_CHARS = 2e5;
var STRIP_ENV = /* @__PURE__ */ new Set(["VSCODE_NLS_CONFIG", "VSCODE_PID", "VSCODE_CWD", "VSCODE_NLS_CONFIG_JSON"]);
function buildChildEnv(base = process.env) {
  const env = { ...base };
  for (const key2 of STRIP_ENV) {
    delete env[key2];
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
    let cancelled = false;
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
      if (cancelled && !timedOut) {
        reject(new Error("\u5DF2\u53D6\u6D88"));
        return;
      }
      resolve({ stdout: out.text(), stderr: err.text(), code, timedOut, cancelled });
    };
    const onAbort = () => {
      cancelled = true;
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
      cancelled = true;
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
  mkdirSync2(path3.dirname(options.logFile), { recursive: true });
  const log = createWriteStream(options.logFile, { flags: "a" });
  log.write(`$ ${options.command} ${options.args.join(" ")}
cwd=${options.cwd}

`);
  const out = new OutputBuffer(options.fullStdout ? Infinity : OUTPUT_TAIL_CHARS);
  const err = new OutputBuffer(OUTPUT_TAIL_CHARS);
  let cancelled = false;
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
        cancelled,
        timedOut,
        stdoutTruncated: out.truncated
      });
    };
    const onAbort = () => {
      cancelled = true;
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
      cancelled = true;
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
      cancelled = true;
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
var PROTECTED_NAMES = /* @__PURE__ */ new Set([
  "explorer",
  "dwm",
  "csrss",
  "winlogon",
  "services",
  "lsass",
  "smss",
  "svchost",
  "system",
  "registry",
  "idle",
  "searchindexer",
  "msmpeng",
  "securityhealthservice",
  "sihost",
  "ctfmon",
  "runtimebroker",
  "startmenuexperiencehost",
  "shellexperiencehost",
  "textinputhost",
  "fontdrvhost",
  "conhost",
  "cursor",
  "code",
  "electron",
  "node",
  "powershell",
  "pwsh"
]);
var ALWAYS_RELEASE = /* @__PURE__ */ new Set([
  "unity",
  "unitycrashhandler64",
  "unitycrashhandler32",
  "unityshadercompiler",
  "unity.licensing.client",
  "tsvncache"
]);
var NEVER_FORCE_KILL = ["rider", "idea", "clion", "webstorm", "pycharm", "goland", "devenv"];
function helperScript() {
  const here = path4.dirname(fileURLToPath2(import.meta.url));
  const candidates3 = [path4.resolve(here, "../scripts/list-occupants.ps1"), path4.resolve(here, "scripts/list-occupants.ps1")];
  const found = candidates3.find((p) => existsSync3(p));
  if (!found) {
    throw new Error(`\u627E\u4E0D\u5230 ${candidates3[0]}`);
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
async function listMaintenanceOccupants(target, alias, abortSignal) {
  const result = await spawnCaptured({
    command: "powershell",
    args: [...occupantScriptArgs(helperScript(), target), "-StrictScan", ...alias ? ["-AliasTarget", alias] : []],
    timeoutMs: 6e4,
    abortSignal
  });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `\u5360\u7528\u68C0\u6D4B\u9000\u51FA\u7801 ${result.code}`);
  const rows = JSON.parse(result.stdout.trim());
  if (!Array.isArray(rows) || rows.some((item) => !item || !Number.isInteger(item.pid) || item.pid <= 0)) {
    throw new Error("\u5360\u7528\u68C0\u6D4B\u8FD4\u56DE\u65E0\u6548\u7ED3\u679C");
  }
  return rows.filter((row) => row.pid !== process.pid);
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
  const dir = mkdtempSync(path4.join(os2.tmpdir(), "fi-pool-occ-"));
  const listFile = path4.join(dir, "files.txt");
  writeFileSync3(listFile, `\uFEFF${files.join("\r\n")}\r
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
function isAlwaysRelease(item) {
  const base = path4.parse(item.name).name.toLowerCase();
  const full = item.name.toLowerCase();
  return [...ALWAYS_RELEASE].some((name) => base.includes(name) || full.includes(name));
}
function isNeverForceKill(item) {
  const base = path4.parse(item.name).name.toLowerCase();
  return NEVER_FORCE_KILL.some((name) => base.includes(name));
}
function isUnityEditorFamily(item) {
  const base = path4.parse(item.name).name.toLowerCase();
  const full = item.name.toLowerCase();
  return ["unity", "unitycrashhandler", "unityshadercompiler", "unity.licensing.client"].some(
    (name) => base.includes(name) || full.includes(name)
  );
}
function filterReleasable(occupants) {
  const self = /* @__PURE__ */ new Set([process.pid, process.ppid ?? 0]);
  const unique = /* @__PURE__ */ new Map();
  for (const item of occupants) {
    if (self.has(item.pid)) {
      continue;
    }
    const base = path4.parse(item.name).name.toLowerCase();
    if (PROTECTED_NAMES.has(base) && !isAlwaysRelease(item)) {
      continue;
    }
    if (item.source === "cmdline" && !isAlwaysRelease(item)) {
      continue;
    }
    unique.set(item.pid, item);
  }
  return [...unique.values()];
}
function parseTasklistCsv(stdout) {
  const found = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^"([^"]+)","(\d+)"/);
    if (!match) {
      continue;
    }
    const item = { pid: Number(match[2]), name: match[1], source: "process-name" };
    if (!Number.isFinite(item.pid) || item.pid <= 0) {
      continue;
    }
    if (isUnityEditorFamily(item)) {
      found.push(item);
    }
  }
  return found;
}
async function listUnityProcessesByName(abortSignal) {
  try {
    const result = await spawnCaptured({
      command: "tasklist",
      args: ["/FO", "CSV", "/NH"],
      timeoutMs: 15e3,
      abortSignal
    });
    return parseTasklistCsv(result.stdout || "");
  } catch (error) {
    if (error instanceof Error && error.message === "\u5DF2\u53D6\u6D88") {
      throw error;
    }
    return [];
  }
}
async function scanReleasable(target, abortSignal, extraFiles, includeUnityByName = true) {
  const occupants = await listOccupants(target, abortSignal, extraFiles);
  if (!includeUnityByName) {
    return filterReleasable(occupants);
  }
  const unity = await listUnityProcessesByName(abortSignal);
  return filterReleasable([...occupants, ...unity]);
}
function unityLockFiles(workspaceRoot) {
  return [
    path4.join(workspaceRoot, "Temp", "UnityLockfile"),
    path4.join(workspaceRoot, "Project", "Temp", "UnityLockfile")
  ].filter((file) => existsSync3(file));
}
async function taskkill(pid, force, abortSignal) {
  const args = force ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
  try {
    await spawnCaptured({
      command: "taskkill",
      args,
      timeoutMs: 15e3,
      abortSignal,
      ignoreOutput: true
    });
  } catch (error) {
    if (error instanceof Error && error.message === "\u5DF2\u53D6\u6D88") {
      throw error;
    }
  }
}
async function stillAlive(pid, abortSignal) {
  try {
    const result = await spawnCaptured({
      command: "tasklist",
      args: ["/FI", `PID eq ${pid}`, "/NH"],
      timeoutMs: 1e4,
      abortSignal
    });
    return (result.stdout || "").includes(String(pid));
  } catch (error) {
    if (error instanceof Error && error.message === "\u5DF2\u53D6\u6D88") {
      throw error;
    }
    return false;
  }
}
async function waitMs(ms, signal) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("\u5DF2\u53D6\u6D88"));
      },
      { once: true }
    );
  });
}
async function prepareExclusiveAccess(options) {
  const graceMs = options.graceMs ?? 2e4;
  const includeUnityByName = options.includeUnityByName !== false;
  const first = await scanReleasable(
    options.target,
    options.abortSignal,
    options.extraFiles,
    includeUnityByName
  );
  if (first.length > 0) {
    for (const item of first) {
      if (options.abortSignal?.aborted) {
        throw new Error("\u5DF2\u53D6\u6D88");
      }
      await taskkill(item.pid, false, options.abortSignal);
    }
    await waitMs(Math.min(graceMs, 2e4), options.abortSignal);
    const leftover = [];
    for (const item of await scanReleasable(
      options.target,
      options.abortSignal,
      options.extraFiles,
      includeUnityByName
    )) {
      if (await stillAlive(item.pid, options.abortSignal)) {
        leftover.push(item);
      }
    }
    for (const item of leftover) {
      if (options.abortSignal?.aborted) {
        throw new Error("\u5DF2\u53D6\u6D88");
      }
      if (isNeverForceKill(item)) {
        continue;
      }
      await taskkill(item.pid, true, options.abortSignal);
    }
    await waitMs(2e3, options.abortSignal);
  }
  const remaining = await scanReleasable(
    options.target,
    options.abortSignal,
    options.extraFiles,
    includeUnityByName
  );
  if (remaining.length > 0) {
    return { closed: first, remaining, remainingLocks: unityLockFiles(options.target) };
  }
  if (!includeUnityByName) {
    return { closed: first, remaining, remainingLocks: [] };
  }
  const remainingLocks = await clearStaleUnityLocks(options.target, options.lockWaitMs ?? 1e4, options.abortSignal);
  return { closed: first, remaining, remainingLocks };
}
async function clearStaleUnityLocks(workspaceRoot, waitMsMax, abortSignal) {
  const deadline = Date.now() + waitMsMax;
  while (true) {
    const locks = unityLockFiles(workspaceRoot);
    if (locks.length === 0) {
      return [];
    }
    const unityAlive = (await scanReleasable(workspaceRoot, abortSignal)).filter(isUnityEditorFamily);
    if (unityAlive.length === 0) {
      for (const file of locks) {
        try {
          unlinkSync(file);
        } catch {
        }
      }
      return unityLockFiles(workspaceRoot);
    }
    if (Date.now() >= deadline) {
      return locks;
    }
    await waitMs(500, abortSignal);
  }
}

// shared/svn-run.ts
import { appendFileSync, mkdirSync as mkdirSync3 } from "node:fs";
import path5 from "node:path";
var SVN_WC_WRITE = /* @__PURE__ */ new Set(["update", "up", "revert", "commit", "ci", "switch", "sw", "merge", "checkout", "co", "add", "delete", "rm", "copy", "cp", "move", "mv", "resolve"]);
var INTERRUPT_CLEANUP_MS = 6e3;
var SVN_GRACEFUL_MS = 1e3;
function appendLog(logFile, line) {
  try {
    mkdirSync3(path5.dirname(logFile), { recursive: true });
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

// src/archive.ts
import { copyFileSync, lstatSync as lstatSync2, mkdirSync as mkdirSync5, mkdtempSync as mkdtempSync2, readlinkSync, realpathSync as realpathSync2, renameSync as renameSync3, rmSync as rmSync2, statSync as statSync2, symlinkSync, unlinkSync as unlinkSync3, writeFileSync as writeFileSync5 } from "node:fs";
import path9 from "node:path";

// src/state.ts
import { appendFileSync as appendFileSync2, closeSync as closeSync2, existsSync as existsSync4, lstatSync, mkdirSync as mkdirSync4, openSync as openSync2, readFileSync as readFileSync2, renameSync as renameSync2, statSync, unlinkSync as unlinkSync2, writeFileSync as writeFileSync4, writeSync } from "node:fs";
import path6 from "node:path";
function poolPaths(root) {
  const meta = path6.join(root, ".pool");
  return {
    root,
    work: path6.join(root, "work"),
    patches: path6.join(root, "patches"),
    meta,
    state: path6.join(meta, "state.json"),
    lock: path6.join(meta, "lock"),
    cache: path6.join(meta, "cache"),
    history: path6.join(meta, "history.jsonl")
  };
}
function slotDir(paths, value) {
  const slot = typeof value === "string" ? readState(paths).slots.find((s) => s.id === value) : value;
  if (!slot) throw new Error(`\u69FD\u4F4D ${value} \u4E0D\u5728\u72B6\u6001\u6587\u4EF6\u91CC`);
  if (!/^s\d{2,3}$/.test(slot.id)) throw new Error(`\u69FD\u4F4D\u7F16\u53F7\u4E0D\u5408\u6CD5\uFF1A${slot.id}`);
  if (typeof slot.path !== "string" || !path6.isAbsolute(slot.path) || path6.basename(path6.normalize(slot.path)) !== slot.id || process.platform === "win32" && !/^[a-z]:[\\/]/i.test(slot.path) || /[\u0000-\u001f]/.test(slot.path)) {
    throw new Error(`\u69FD\u4F4D ${slot.id} \u7684 path \u5FC5\u987B\u662F\u4EE5\u69FD\u4F4D\u7F16\u53F7\u7ED3\u5C3E\u7684\u672C\u673A\u7EDD\u5BF9\u76EE\u5F55`);
  }
  return path6.normalize(slot.path);
}
function branchDirName(branch2) {
  return branch2.replace(/[\\/:*?"<>|\s]/g, "_");
}
var LINK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
var LINK_NAME_ERROR = "\u5165\u53E3\u76EE\u5F55\u540D\u4EC5\u652F\u6301 ASCII \u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF(_)\u3001\u8FDE\u5B57\u7B26(-)\u548C\u70B9(.)\uFF0C\u4E14\u987B\u4EE5\u5B57\u6BCD\u6216\u6570\u5B57\u5F00\u5934\u3001\u4E0D\u80FD\u4EE5\u70B9\u7ED3\u5C3E";
function validLinkName(name) {
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 120 && !trimmed.endsWith(".") && LINK_NAME_RE.test(trimmed);
}
function slotLinkName(slot) {
  const custom = slot.linkName?.trim();
  if (custom) return custom;
  if (slot.copy) return "";
  return slot.branch || "";
}
function workLink(paths, name) {
  return path6.join(paths.work, branchDirName(name));
}
function slotLink(paths, slot) {
  const name = slotLinkName(slot);
  return name ? workLink(paths, name) : null;
}
function ensureLayout(paths) {
  for (const dir of [paths.work, paths.patches, paths.meta, paths.cache]) mkdirSync4(dir, { recursive: true });
  if (!existsSync4(paths.state)) writeJsonAtomic(paths.state, { version: 2, slots: [] });
}
function readState(paths) {
  if (!existsSync4(paths.state)) return { version: 2, slots: [] };
  const value = JSON.parse(readFileSync2(paths.state, "utf8"));
  if (value?.version !== 2 || !Array.isArray(value.slots)) throw new Error(`${paths.state} \u4E0D\u662F v2 \u72B6\u6001\uFF080.2.0 \u65AD\u4EE3\u540E\u4E0D\u63A5\u53D7\u65E7\u683C\u5F0F\uFF09`);
  const ids = /* @__PURE__ */ new Set();
  const locations = /* @__PURE__ */ new Set();
  for (const slot of value.slots) {
    if ([slot.copy, slot.op?.copy].some((id) => id !== void 0 && !/^[a-z0-9]{8,32}$/.test(id))) {
      throw new Error(`${paths.state} \u526F\u672C ID \u4E0D\u5408\u6CD5\uFF1A${slot.id}`);
    }
    if ([slot.linkName, slot.op?.linkName].some((name) => name !== void 0 && !validLinkName(name))) {
      throw new Error(`${paths.state} \u5165\u53E3\u94FE\u63A5\u540D\u4E0D\u5408\u6CD5\uFF1A${slot.id}`);
    }
    const wc = slotDir(paths, slot);
    const location = process.platform === "win32" ? wc.toLowerCase() : wc;
    if (ids.has(slot.id) || locations.has(location)) throw new Error(`${paths.state} \u5B58\u5728\u91CD\u590D\u69FD\u4F4D\u6216\u76EE\u5F55\uFF1A${slot.id}`);
    ids.add(slot.id);
    locations.add(location);
  }
  if (value.retired !== void 0) {
    if (!Array.isArray(value.retired)) throw new Error(`${paths.state} retired \u5B57\u6BB5\u987B\u4E3A\u6570\u7EC4`);
    for (const item of value.retired) {
      const wc = slotDir(paths, item);
      const location = process.platform === "win32" ? wc.toLowerCase() : wc;
      if (ids.has(item.id) || locations.has(location)) throw new Error(`${paths.state} \u5B58\u5728\u91CD\u590D\u69FD\u4F4D\u6216\u76EE\u5F55\uFF1A${item.id}`);
      ids.add(item.id);
      locations.add(location);
    }
  }
  return value;
}
function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync4(tmp, `${JSON.stringify(value, null, 2)}
`, "utf8");
  renameSync2(tmp, file);
}
function pidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
var LOCK_STALE_MS = 5 * 6e4;
var LOCK_WAIT_MS = 15e3;
function isStaleLock(file, now = Date.now()) {
  let info;
  try {
    info = JSON.parse(readFileSync2(file, "utf8"));
  } catch {
    try {
      return now - statSync(file).mtimeMs > 1e4;
    } catch {
      return true;
    }
  }
  if (!pidAlive(info?.pid)) return true;
  const at = Date.parse(info?.at ?? "");
  return Number.isFinite(at) && now - at > LOCK_STALE_MS;
}
function tryLock(file) {
  try {
    const fd = openSync2(file, "wx");
    writeSync(fd, JSON.stringify({ pid: process.pid, at: (/* @__PURE__ */ new Date()).toISOString() }));
    closeSync2(fd);
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}
async function acquireLock(file, waitMs2 = LOCK_WAIT_MS) {
  const deadline = Date.now() + waitMs2;
  while (true) {
    if (tryLock(file)) {
      return () => {
        try {
          unlinkSync2(file);
        } catch {
        }
      };
    }
    if (isStaleLock(file)) {
      try {
        unlinkSync2(file);
      } catch {
      }
      continue;
    }
    if (Date.now() >= deadline) {
      let holder = "";
      try {
        holder = readFileSync2(file, "utf8");
      } catch {
      }
      throw new Error(`\u6C60\u72B6\u6001\u9501\u88AB\u5360\u7528\u8D85\u8FC7 ${Math.round(waitMs2 / 1e3)} \u79D2\uFF1A${holder || file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function mutate(paths, fn) {
  const release2 = await acquireLock(paths.lock);
  try {
    const state = readState(paths);
    const result = fn(state);
    writeJsonAtomic(paths.state, state);
    return result;
  } finally {
    release2();
  }
}
function leaseActive(lease, now) {
  if (!lease) return false;
  if (lease.until === "forever") return true;
  const until = Date.parse(lease.until);
  return Number.isFinite(until) && until > now.getTime();
}
function isHeld(slot) {
  return Boolean(slot.holds) && Object.keys(slot.holds).length > 0;
}
function isIdle(slot, now) {
  return slot.phase === "ready" && !leaseActive(slot.lease, now) && !isHeld(slot);
}
function isProject(slot, config) {
  return !slot.copy && !!slot.branch && config.projects.includes(slot.branch);
}
function isInterrupted(slot) {
  return Boolean(slot.op) && !pidAlive(slot.op.pid);
}
function laterLease(a, b) {
  if (!a) return b;
  if (a.until === "forever" || b.until === "forever") return { until: "forever", tag: b.tag ?? a.tag };
  return Date.parse(a.until) >= Date.parse(b.until) ? { until: a.until, tag: b.tag ?? a.tag } : { until: b.until, tag: b.tag ?? a.tag };
}
function entryExists(p) {
  try {
    lstatSync(p);
    return true;
  } catch (error) {
    return error.code !== "ENOENT";
  }
}
function nextSlotId(state, storageRoots) {
  const used = /* @__PURE__ */ new Set([
    ...state.slots.map((s) => s.id),
    ...(state.retired ?? []).map((r) => r.id)
  ]);
  for (let i = 1; i < 1e3; i++) {
    const id = `s${String(i).padStart(2, "0")}`;
    if (used.has(id)) continue;
    if (storageRoots?.some((root) => entryExists(path6.join(root, id)))) continue;
    return id;
  }
  throw new Error("\u69FD\u4F4D\u53F7\u7528\u5B8C");
}
function appendHistory(paths, entry) {
  try {
    appendFileSync2(paths.history, `${JSON.stringify(entry)}
`, "utf8");
  } catch {
  }
}
function recentBranches(paths, limit = 20) {
  if (!existsSync4(paths.history)) return [];
  const lines = readFileSync2(paths.history, "utf8").split(/\r?\n/).filter(Boolean);
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.action !== "acquire" || !entry.branch || seen.has(entry.branch)) continue;
      seen.add(entry.branch);
      out.push(entry.branch);
    } catch {
    }
  }
  return out;
}

// src/svn.ts
import { existsSync as existsSync5 } from "node:fs";
import path8 from "node:path";

// shared/svn-status.ts
import path7 from "node:path";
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
  const resolved = Boolean(cwd) && !path7.isAbsolute(p);
  const norm = (resolved ? path7.resolve(cwd, p) : p).replace(/\\/g, "/");
  const root = (resolved ? path7.resolve(wc) : wc).replace(/\\/g, "/").replace(/\/+$/, "");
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

// src/sparse.ts
var FULL_SPARSE = { root: "infinity", paths: {} };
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
    const key2 = opt.slice(0, opt.indexOf("=") + 1);
    const hasSame = out.some((a) => a.startsWith(opt.split("=").slice(0, 2).join("=") + "="));
    if (!hasSame && !out.includes(opt) && key2) out.push(opt);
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
      const note = options.wc && existsSync5(path8.join(options.wc, ".svn")) ? await cleanupAfterInterrupt(runArgs, { cwd: options.wc, logFile: ctx.logFile }) : "";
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
      if (options.wc && existsSync5(path8.join(options.wc, ".svn"))) {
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
    if (options.wc && existsSync5(path8.join(options.wc, ".svn")) && SVN_WC_WRITE.has(subcmd) && !isWcLockedError(combined) && !isAccessDeniedError(combined)) {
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
var VERSIONED_CHANGE = /* @__PURE__ */ new Set(["modified", "added", "deleted", "replaced", "missing"]);
function summarizeStatus(items) {
  const versioned = [];
  const unversioned = [];
  const conflicted = [];
  const tree = [];
  const obstructed = [];
  const locks = [];
  let incomplete = false;
  let switched = false;
  let wcLocked = false;
  for (const it of items) {
    if (it.item === "conflicted" || it.props === "conflicted") conflicted.push(it.path);
    if (it.treeConflicted) tree.push(it.path);
    if (it.item === "obstructed") obstructed.push(it.path);
    if (it.locked) locks.push(it.path);
    if (it.item === "incomplete") incomplete = true;
    if (it.switched) switched = true;
    if (it.wcLocked) wcLocked = true;
    if (it.item === "unversioned") unversioned.push(it);
    else if (VERSIONED_CHANGE.has(it.item) || it.props === "modified") versioned.push(it);
  }
  const list = (xs) => xs.slice(0, 5).join("\u3001") + (xs.length > 5 ? ` \u7B49 ${xs.length} \u4E2A` : "");
  const problems = [];
  if (conflicted.length) problems.push(`\u51B2\u7A81\uFF1A${list(conflicted)}`);
  if (tree.length) problems.push(`\u6811\u51B2\u7A81\uFF1A${list(tree)}`);
  if (obstructed.length) problems.push(`\u8DEF\u5F84\u88AB\u963B\u788D\uFF1A${list(obstructed)}`);
  if (locks.length) problems.push(`\u6301\u6709 svn \u9501\uFF1A${list(locks)}`);
  return { versioned, unversioned, problems, incomplete, switched, wcLocked };
}
async function svnStatusItems(ctx, args, options = {}) {
  const stream = new SvnStatusXmlStream();
  await svn(ctx, args, { ...options, onLine: (line) => stream.push(line + "\n") });
  return stream.finish();
}
async function svnStatus(ctx, wc, timeoutMs) {
  const items = await svnStatusItems(ctx, ["status", "--xml", wc], { timeoutMs: timeoutMs ?? Math.min(ctx.timeoutMs, 10 * 6e4) });
  return summarizeStatus(items.map((it) => ({ ...it, path: relTo(wc, it.path, ctx.cwd) })));
}
async function hasLocalOnlyContents(ctx, wc) {
  const items = await svnStatusItems(ctx, ["status", "--xml", "--no-ignore", wc], { timeoutMs: Math.min(ctx.timeoutMs, 10 * 6e4) });
  return items.some(({ item }) => ["unversioned", "ignored", "added", "replaced", "external"].includes(item));
}
function abs(wc, rel) {
  return rel ? path8.join(wc, ...rel.split("/")) : wc;
}
var DEPTH_LABEL = { exclude: "\u6392\u9664", empty: "\u7A7A\u58F3", files: "\u68C0\u51FA", immediates: "\u5C55\u5F00", infinity: "\u68C0\u51FA" };
var protectedUpdateArgs = (revision2) => revision2 === void 0 ? [] : ["--ignore-externals", "-r", String(revision2)];
async function setDepth(ctx, wc, depth, rels, revision2) {
  for (let i = 0; i < rels.length; i += 50) {
    const batch = rels.slice(i, i + 50).map((rel) => abs(wc, rel));
    await svn(ctx, ["update", ...protectedUpdateArgs(revision2), "--set-depth", depth, ...batch], { wc, progress: DEPTH_LABEL[depth] });
  }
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
async function syncMissingDirFiles(ctx, wc, rel, dirUrl, presentFiles, revision2) {
  const revArgs = revision2 === void 0 ? [] : ["-r", String(revision2)];
  const targetUrl = revision2 === void 0 ? dirUrl : `${dirUrl}@${revision2}`;
  const result = await svn(ctx, ["list", "--xml", ...revArgs, targetUrl], { allowFail: true, timeoutMs: Math.min(ctx.timeoutMs, 6e4) });
  if (result.code !== 0) return 0;
  const missingRels = parseListXml(result.stdout).filter((entry) => entry.kind === "file" && entry.name && !entry.name.includes("/")).map((entry) => joinRel(rel, entry.name)).filter((fileRel) => !presentFiles.has(fileRel));
  if (!missingRels.length) return 0;
  for (let i = 0; i < missingRels.length; i += 50) {
    const batch = missingRels.slice(i, i + 50).map((fileRel) => `${abs(wc, fileRel)}@`);
    await svn(ctx, ["update", ...protectedUpdateArgs(revision2), ...batch], { wc, progress: "\u8865\u9F50\u6587\u4EF6" });
  }
  return missingRels.length;
}
async function applySparse(ctx, wc, spec, revision2) {
  const plan2 = new SparsePlan(spec);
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
    if (!plan2.satisfied(rel, depth, level.self.depth)) {
      const target = plan2.wcDepth(rel, depth);
      const wouldPruneChildren = level.children.size > 0 && (target === "files" || target === "empty" && plan2.hasDescendants(rel));
      if (wouldPruneChildren) {
        if (target === "files" && level.self.depth === "empty" && level.self.url) {
          const added = await syncMissingDirFiles(ctx, wc, rel, level.self.url, level.files, revision2);
          if (added > 0) notes.push(`${rel || "(\u6839)"} \u8865\u9F50\u9876\u5C42\u6587\u4EF6\uFF08${added} \u4E2A\uFF09`);
        }
      } else {
        await setDepth(ctx, wc, target, [rel], revision2);
        notes.push(`${rel || "(\u6839)"} \u8BBE\u4E3A ${target}`);
        level = await readLevel(rel);
        if (!level?.self) return;
      }
    }
    if (!plan2.hasDescendants(rel)) return;
    const buckets = /* @__PURE__ */ new Map();
    const push = (d, child) => void buckets.set(d, [...buckets.get(d) ?? [], child]);
    const recurse = [];
    const needed = new Set(plan2.neededChildren(rel).map((name) => joinRel(rel, name)));
    const shellParent = depth !== "infinity";
    for (const [child, entry] of level.children) {
      let d = plan2.depthOf(child, depth);
      if (shellParent && !needed.has(child) && !(child in spec.paths) && depth !== "immediates") d = "exclude";
      if (d === "exclude") {
        if (entry.depth !== "exclude") push("exclude", child);
        continue;
      }
      if (plan2.hasDescendants(child)) {
        recurse.push([child, d]);
        continue;
      }
      if (entry.depth !== d) push(d, child);
    }
    const toAdd = [];
    for (const child of needed) {
      if (level.children.has(child)) continue;
      const d = plan2.depthOf(child, depth);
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
      await setDepth(ctx, wc, d, items, revision2);
      notes.push(`${DEPTH_LABEL[d]}\uFF08${d}\uFF09${items.join("\u3001")}`);
    }
    for (const [child, d] of toAdd) {
      await setDepth(ctx, wc, plan2.wcDepth(child, d), [child], revision2);
      if (!existsSync5(abs(wc, child))) {
        missing2.push(child);
        continue;
      }
      if (plan2.hasDescendants(child)) recurse.push([child, d]);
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
function linkExists(link) {
  try {
    lstatSync2(link);
    return true;
  } catch {
    return false;
  }
}
function isLink(link) {
  try {
    return lstatSync2(link).isSymbolicLink() || process.platform === "win32" && isJunction(link);
  } catch {
    return false;
  }
}
function isJunction(link) {
  try {
    readlinkSync(link);
    return true;
  } catch {
    return false;
  }
}
function linkTarget(link) {
  try {
    return path9.resolve(path9.dirname(link), readlinkSync(link));
  } catch {
    return void 0;
  }
}
function removeLink(link) {
  if (!linkExists(link)) return;
  if (!isLink(link)) throw new Error(`${link} \u4E0D\u662F\u94FE\u63A5\uFF0C\u6C60\u5B50\u4E0D\u5220\u9664\u5B83`);
  try {
    unlinkSync3(link);
  } catch (error) {
    if (process.platform !== "win32") throw error;
    rmSync2(link, { force: true });
  }
}
function createLink(target, link) {
  if (linkExists(link)) {
    if (isLink(link) && samePath(linkTarget(link), target)) return;
    removeLink(link);
  }
  mkdirSync5(path9.dirname(link), { recursive: true });
  symlinkSync(path9.resolve(target), link, process.platform === "win32" ? "junction" : "dir");
}
function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => {
    const r = path9.resolve(p).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

// src/cleanup.ts
import { constants, copyFileSync as copyFileSync2, lstatSync as lstatSync3, mkdirSync as mkdirSync6, mkdtempSync as mkdtempSync3, readdirSync, realpathSync as realpathSync3, renameSync as renameSync4, rmSync as rmSync3, unlinkSync as unlinkSync4, writeFileSync as writeFileSync6 } from "node:fs";
import path10 from "node:path";

// src/cleanup-policy.ts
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

// src/cleanup.ts
function missing(error) {
  return error.code === "ENOENT";
}
function inside(wc, rel, allowLeafLink = false) {
  let current = wc;
  let stat = lstatSync3(wc);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(realpathSync3(wc), wc)) throw new Error(`\u69FD\u4F4D\u4E0D\u662F\u72EC\u7ACB\u7684\u7269\u7406\u76EE\u5F55\uFF1A${wc}`);
  if (rel === ".") return stat;
  const parts = rel.split("/");
  for (const [i, part] of parts.entries()) {
    current = path10.join(current, part);
    try {
      stat = lstatSync3(current);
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

// src/storage.ts
import { lstatSync as lstatSync4, realpathSync as realpathSync4, statfsSync, statSync as statSync3 } from "node:fs";
import path11 from "node:path";
var GIB = 1024 ** 3;
function inspectStorage(root) {
  const physical2 = realpathSync4(root);
  const stat = statSync3(physical2);
  if (!stat.isDirectory()) throw new Error("\u4E0D\u662F\u76EE\u5F55");
  const fs = statfsSync(physical2);
  const bsize = Number(fs.bsize);
  const totalGiB = Number(fs.blocks) * bsize / GIB;
  const freeGiB = Number(fs.bavail) * bsize / GIB;
  const usedGiB = Math.max(0, totalGiB - freeGiB);
  return { root: physical2, volume: String(stat.dev), totalGiB, usedGiB, freeGiB };
}
function assertStorageParent(wc) {
  try {
    if (!statSync3(path11.dirname(wc)).isDirectory()) throw new Error("\u4E0D\u662F\u76EE\u5F55");
  } catch (error) {
    throw new Error(`\u69FD\u4F4D\u5B58\u50A8\u76EE\u5F55\u4E0D\u53EF\u8BBF\u95EE\uFF1A${path11.dirname(wc)}\uFF1B\u4FDD\u7559\u69FD\u4F4D\u8BB0\u5F55\uFF0C\u8BF7\u68C0\u67E5\u78C1\u76D8\u6302\u8F7D\uFF08${error instanceof Error ? error.message : String(error)}\uFF09`);
  }
}
function key(p) {
  const normalized = path11.resolve(p);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function physical(p) {
  try {
    return realpathSync4(p);
  } catch {
    return path11.resolve(p);
  }
}
function contains(parent, child) {
  const rel = path11.relative(key(parent), key(child));
  return rel === "" || !rel.startsWith(`..${path11.sep}`) && rel !== ".." && !path11.isAbsolute(rel);
}
function existsEntry(p) {
  try {
    lstatSync4(p);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
function rootOf(storage, wc) {
  const parent = path11.dirname(wc);
  const lexical = key(parent);
  const real = key(physical(parent));
  return storage.roots.find((r) => key(r.path) === lexical || key(physical(r.path)) === real);
}
function minFreeFor(storage, wc) {
  return rootOf(storage, wc)?.minFreeGiB ?? storage.minFreeGiB;
}
function selectSlotPath(paths, state, id, storage, inspect = inspectStorage) {
  if (!storage.roots.length) throw new Error(`\u6CA1\u6709\u914D\u7F6E\u69FD\u4F4D\u5B58\u50A8\u76EE\u5F55\uFF08${id}\uFF09\uFF1A\u8BF7\u5728 [storage].roots \u5217\u51FA\u5141\u8BB8\u653E\u69FD\u4F4D\u7684\u76EE\u5F55`);
  const notes = [];
  const candidates3 = [];
  const occupied3 = [
    ...state.slots.map((s) => physical(slotDir(paths, s))),
    ...(state.retired ?? []).map((r) => physical(r.path))
  ];
  const protectedDirs = [paths.meta, paths.work, paths.patches].map(physical);
  const physicalPool = physical(paths.root);
  const reservations = /* @__PURE__ */ new Map();
  for (const slot of state.slots) {
    try {
      const wc = slotDir(paths, slot);
      const isPendingEmpty = !slot.branch && !existsEntry(wc);
      if (slot.op?.kind !== "create" && !isPendingEmpty) continue;
      const disk = inspect(path11.dirname(wc));
      reservations.set(disk.volume, (reservations.get(disk.volume) ?? 0) + minFreeFor(storage, wc));
    } catch {
    }
  }
  const seen = /* @__PURE__ */ new Set();
  for (const root of storage.roots) {
    try {
      const disk = inspect(root.path);
      if (!Number.isFinite(disk.freeGiB) || disk.freeGiB < 0) throw new Error("\u65E0\u6CD5\u8BFB\u53D6\u6709\u6548\u7684\u5269\u4F59\u7A7A\u95F4");
      const wc = path11.join(disk.root, id);
      if (seen.has(key(wc))) continue;
      seen.add(key(wc));
      if (contains(physicalPool, wc) || contains(wc, physicalPool) || protectedDirs.some((p) => contains(p, wc) || contains(wc, p))) {
        throw new Error("\u4E0D\u80FD\u628A\u69FD\u4F4D\u653E\u8FDB\u6C60\u5B9A\u4E49\u76EE\u5F55\uFF08\u914D\u7F6E\u3001\u5165\u53E3\u6216\u5B58\u6863\uFF09");
      }
      if (occupied3.some((p) => contains(p, wc) || contains(wc, p))) throw new Error("\u4E0E\u5DF2\u6709\u69FD\u4F4D\u8DEF\u5F84\u91CD\u53E0");
      if (existsEntry(wc)) throw new Error(`\u5DF2\u6709 ${id} \u76EE\u5F55\u6216\u94FE\u63A5\uFF0C\u4E0D\u8986\u76D6`);
      const available = disk.freeGiB - (reservations.get(disk.volume) ?? 0);
      if (available < root.minFreeGiB) {
        throw new Error(`\u5269\u4F59 ${disk.freeGiB.toFixed(1)} GiB\uFF0C\u6263\u9664\u5F85\u68C0\u51FA/\u65B0\u5EFA\u9884\u7559\u540E ${available.toFixed(1)} GiB\uFF0C\u8981\u6C42\u81F3\u5C11 ${root.minFreeGiB} GiB`);
      }
      candidates3.push({ ...disk, wc, available });
    } catch (error) {
      notes.push(`${root.path}\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
  }
  candidates3.sort((a, b) => b.available - a.available);
  if (!candidates3.length) throw new Error(`\u6CA1\u6709\u53EF\u7528\u7684\u69FD\u4F4D\u5B58\u50A8\u76EE\u5F55\uFF08${id}\uFF09\uFF1A
${notes.join("\n")}
\u8BF7\u68C0\u67E5 [storage].roots \u4E0E\u5404\u76EE\u5F55\u7684 minFreeGiB\uFF1B\u4E0D\u4F1A\u81EA\u52A8\u56DE\u9000\u5230\u672A\u914D\u7F6E\u7684\u78C1\u76D8`);
  return candidates3[0].wc;
}

// src/placement.ts
var taskHoldId = (copy) => `filauncher-task:${copy}`;
var validCopy = (copy) => /^[a-z0-9]{8,32}$/.test(copy);
var sameCopy = (slot, branch2, copy) => slot.branch === branch2 && slot.copy === copy;
var targetsCopy = (slot, branch2, copy) => slot.op?.target === branch2 && slot.op?.copy === copy;
var matchingSlot = (state, { branch: branch2, copy }) => state.slots.find((s) => sameCopy(s, branch2, copy) && !s.op && s.phase === "ready");
function switchCandidates(state, config, target, now, excluded = /* @__PURE__ */ new Set()) {
  return state.slots.filter((s) => isIdle(s, now) && !s.op && !excluded.has(s.id) && (!isProject(s, config) || !target.preserveProjects && !(target.copy && s.branch === target.branch)));
}
function extractBranchDateDay(branch2) {
  const m = /(?:^|[^\d])(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?:[^\d]|$)/.exec(branch2);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return Math.floor(ms / 864e5);
}
function branchTokens(branch2) {
  const cleaned = branch2.replace(/(?:^|[^\d])20\d{2}[-_]?\d{2}[-_]?\d{2}(?=[^\d]|$)/g, " ");
  return cleaned.toLowerCase().split(/[/_\-.\s]+/).filter(Boolean);
}
function branchTokenSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a.toLowerCase() === b.toLowerCase()) return 1;
  const ta = branchTokens(a), tb = branchTokens(b);
  if (!ta.length || !tb.length) return 0;
  let prefix = 0;
  const minLen = Math.min(ta.length, tb.length);
  while (prefix < minLen && ta[prefix] === tb[prefix]) prefix += 1;
  const setB = new Set(tb);
  const shared = ta.filter((t) => setB.has(t)).length;
  const jaccard = shared / (/* @__PURE__ */ new Set([...ta, ...tb])).size;
  const prefixRatio = prefix / Math.max(ta.length, tb.length);
  return Math.min(1, prefixRatio * 0.65 + jaccard * 0.35);
}
function scoreSwitchSlot(slot, target, projectSlot) {
  const from = slot.branch || "";
  const to = target.branch || "";
  const parsedUsed = slot.lastUsed ? Date.parse(slot.lastUsed) : NaN;
  const lastUsedMs = Number.isFinite(parsedUsed) ? parsedUsed : 0;
  const revDiff = target.revision !== void 0 && typeof slot.revision === "number" ? Math.abs(slot.revision - target.revision) : Number.POSITIVE_INFINITY;
  const poolPrefix = projectSlot ? "\u5DE5\u7A0B\u7A7A\u95F2\u69FD" : "\u95F2\u7F6E\u975E\u5DE5\u7A0B\u69FD";
  if (!from) {
    return { distance: 1e4, revDiff, lastUsedMs, reason: `${poolPrefix}\uFF08\u7A7A\u5206\u652F\uFF0C\u53EF\u76F4\u63A5\u5207\u6362\uFF09` };
  }
  if (from === to) {
    const revNote = Number.isFinite(revDiff) ? `\uFF0C\u4FEE\u8BA2\u5DEE ${revDiff}` : "";
    return { distance: 0, revDiff, lastUsedMs, reason: `${poolPrefix}\uFF08\u540C\u5206\u652F${revNote}\uFF09` };
  }
  const sim = branchTokenSimilarity(from, to);
  const dayFrom = extractBranchDateDay(from);
  const dayTo = extractBranchDateDay(to);
  if (dayFrom !== null && dayTo !== null) {
    const days = Math.abs(dayFrom - dayTo);
    const distance2 = days + Math.round((1 - sim) * 60);
    const series = sim >= 0.6 ? "\u540C\u7CFB\u5217\u5206\u652F\uFF0C" : "";
    return { distance: distance2, revDiff, lastUsedMs, reason: `${poolPrefix}\uFF08${series}\u65E5\u671F\u5DEE ${days} \u5929\uFF09` };
  }
  if (Number.isFinite(revDiff)) {
    const distance2 = 200 + revDiff / 1e3 + (1 - sim) * 50;
    return { distance: distance2, revDiff, lastUsedMs, reason: `${poolPrefix}\uFF08\u4FEE\u8BA2\u5DEE ${revDiff}\uFF09` };
  }
  const distance = 500 + (1 - sim) * 100;
  const detail = sim >= 0.4 ? "\u540D\u79F0\u6700\u63A5\u8FD1" : slot.lastUsed ? "\u6309\u7A7A\u95F2/\u6700\u4E45\u672A\u7528" : "\u7A7A\u95F2\u53EF\u5207\u6362";
  return { distance, revDiff, lastUsedMs, reason: `${poolPrefix}\uFF08${detail}\uFF09` };
}
function rankPlacement(paths, state, config, target, now, excluded = /* @__PURE__ */ new Set()) {
  const hit = matchingSlot(state, target);
  if (hit) {
    const option = { mode: "hit", slot: hit.id, path: slotDir(paths, hit), reason: "\u6C60\u4E2D\u5DF2\u5C31\u7EEA" };
    if (target.approvedSlot !== void 0 && option.slot !== target.approvedSlot) {
      throw new Error(`\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D ${target.approvedSlot} \u4E0D\u518D\u53EF\u7528\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4`);
    }
    if (target.approvedPath !== void 0 && option.path !== target.approvedPath) {
      throw new Error("\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D\u8DEF\u5F84\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4");
    }
    return { branch: target.branch, ...target.revision === void 0 ? {} : { revision: target.revision }, selected: option, candidates: [option] };
  }
  const vhdxMode = Boolean(config.vhdx);
  const ranked = [];
  let reason;
  for (const s of switchCandidates(state, config, target, now, excluded)) {
    const wc = slotDir(paths, s);
    try {
      assertStorageParent(wc);
    } catch {
      continue;
    }
    const projectSlot = isProject(s, config);
    const score = scoreSwitchSlot(s, target, projectSlot);
    const tier = vhdxMode ? !s.branch ? -1 : projectSlot ? 2 : 1 : projectSlot ? 1 : 0;
    ranked.push({
      tier,
      score,
      option: { mode: "switch", slot: s.id, path: wc, fromBranch: s.branch, fromCopy: s.copy, reason: score.reason }
    });
  }
  if (!hasSlotLimit(config) || state.slots.length < config.maxSlots) {
    const id = nextSlotId(state);
    try {
      const createReason = vhdxMode ? "\u65B0\u5EFA VHDX \u5DEE\u5206\u69FD\u4F4D\uFF08\u4ECE\u9690\u85CF\u6BCD\u76D8\u79D2\u5EFA\uFF09" : "\u65B0\u5EFA\u7A7A\u69FD\u4F4D\uFF08\u9700\u5168\u91CF\u68C0\u51FA\uFF09";
      ranked.push({
        tier: vhdxMode ? 0 : 2,
        score: { distance: Number.POSITIVE_INFINITY, revDiff: Number.POSITIVE_INFINITY, lastUsedMs: 0, reason: createReason },
        option: { mode: "create", slot: id, path: selectSlotPath(paths, state, id, config.storage), reason: createReason }
      });
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  ranked.sort((a, b) => a.tier - b.tier || a.score.distance - b.score.distance || a.score.revDiff - b.score.revDiff || a.score.lastUsedMs - b.score.lastUsedMs || a.option.slot.localeCompare(b.option.slot));
  const candidates3 = ranked.map((r) => r.option);
  let selected = candidates3[0] ?? null;
  if (target.approvedSlot !== void 0) {
    const approved = candidates3.find((c) => c.slot === target.approvedSlot) ?? null;
    if (!approved) {
      throw new Error(`\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D ${target.approvedSlot} \u4E0D\u518D\u53EF\u7528\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4`);
    }
    if (target.approvedPath !== void 0 && approved.path !== target.approvedPath) {
      throw new Error("\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D\u8DEF\u5F84\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4");
    }
    selected = approved;
  } else if (target.approvedPath !== void 0 && selected && selected.path !== target.approvedPath) {
    throw new Error("\u5DF2\u6279\u51C6\u7684\u69FD\u4F4D\u8DEF\u5F84\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4");
  }
  return { branch: target.branch, ...target.revision === void 0 ? {} : { revision: target.revision }, selected, candidates: candidates3, ...reason && !selected ? { reason } : {} };
}

// src/pool.ts
var EMPTY_BACKUP = { directories: [], patterns: [], preserveDirectories: [] };
function openPool(ctx, now = () => /* @__PURE__ */ new Date()) {
  const root = path12.resolve(ctx.cwd);
  const config = loadConfig(root);
  const paths = poolPaths(root);
  ensureLayout(paths);
  return { root, paths, config, ctx, now };
}
function svnCtx(pool) {
  return { ...pool.ctx, cwd: pool.root };
}
function stage(pool, message) {
  pool.ctx.onProgress?.(message, null);
  appendLog(pool.ctx.logFile, `[workingCopyPool] ${message}`);
}
function timeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
function fmtTime(iso) {
  if (!iso) return "";
  if (iso === "forever") return "\u6C38\u4E45";
  return displayTime(iso, timeZone()).slice(5, 16);
}
function describeLease(lease, now) {
  if (!leaseActive(lease, now)) return "";
  const until = lease.until === "forever" ? "\u6C38\u4E45" : `\u5230 ${fmtTime(lease.until)}`;
  return `${until}${lease.tag ? `\uFF08${lease.tag}\uFF09` : ""}`;
}
function slotState(slot, now) {
  if (slot.op && !pidAlive(slot.op.pid)) return "interrupted";
  if (slot.phase === "switching") return "switching";
  if (slot.phase === "retiring") return "retiring";
  if (isHeld(slot)) return "held";
  if (leaseActive(slot.lease, now)) return "occupied";
  return "idle";
}
function isHoldExpired(hold2, now) {
  if (!hold2.expiresAt) return false;
  const ts = Date.parse(hold2.expiresAt);
  return Number.isFinite(ts) && ts <= now.getTime();
}
function holdList(slot, now) {
  return Object.entries(slot.holds ?? {}).filter(([, hold2]) => !now || !isHoldExpired(hold2, now)).map(([id, hold2]) => ({ id, ...hold2 })).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}
function isPersistentSessionHold(id, hold2) {
  if (id.startsWith("filauncher-task:") || id.startsWith("filauncher-pin:")) return true;
  if (hold2.pid || hold2.expiresAt) return false;
  return id.startsWith("filauncher:") && !id.startsWith("filauncher:run:") && !id.startsWith("filauncher:op:") && !id.startsWith("filauncher:schedule:");
}
function dropDeadHolds(state, note = "", now = /* @__PURE__ */ new Date()) {
  const removed = [];
  for (const slot of state.slots) {
    if (!slot.holds) continue;
    const kept = {};
    for (const [id, hold2] of Object.entries(slot.holds)) {
      if (isPersistentSessionHold(id, hold2)) {
        kept[id] = hold2;
        continue;
      }
      if (isHoldExpired(hold2, now)) {
        removed.push(`${slot.id} \u7684 ${id}${note ? `\uFF08${note}\uFF09` : ""}\uFF1A\u79DF\u7EA6\u5DF2\u8FC7\u671F`);
        continue;
      }
      if (hold2.pid) {
        if (pidAlive(hold2.pid)) kept[id] = hold2;
        else removed.push(`${slot.id} \u7684 ${id}${note ? `\uFF08${note}\uFF09` : ""}\uFF1A\u5C5E\u4E3B\u5DF2\u9000\u51FA`);
      } else if (hold2.expiresAt) {
        kept[id] = hold2;
      } else {
        removed.push(`${slot.id} \u7684 ${id}${note ? `\uFF08${note}\uFF09` : ""}\uFF1A\u5C5E\u4E3B\u5DF2\u9000\u51FA`);
      }
    }
    slot.holds = Object.keys(kept).length ? kept : void 0;
  }
  return removed;
}
function holdNames(slot) {
  const list = Array.isArray(slot.holds) ? slot.holds : holdList(slot);
  return list.map((h) => h.label ? `${h.label}\uFF08${h.id}\uFF09` : h.id).join("\u3001");
}
function viewSlots(pool, state) {
  const now = pool.now();
  return state.slots.map((slot) => ({
    id: slot.id,
    branch: slot.branch,
    copy: slot.copy ?? null,
    linkName: slot.linkName ?? null,
    url: slot.url ?? "",
    revision: typeof slot.revision === "number" ? slot.revision : null,
    state: slotState(slot, now),
    phase: slot.phase,
    lease: leaseActive(slot.lease, now) ? slot.lease : null,
    lastUsed: slot.lastUsed ?? null,
    path: slotDir(pool.paths, slot),
    link: slot.branch ? slotLink(pool.paths, slot) : null,
    target: slot.op?.target ?? null,
    holds: holdList(slot, now),
    variables: { ...slot.variables ?? {} },
    vhdx: slot.vhdx ? { ...slot.vhdx } : null
  }));
}
function viewRetired(state) {
  return (state.retired ?? []).map((item) => {
    const purgingAlive = item.status === "purging" && pidAlive(item.purgePid);
    const status3 = item.status === "purging" && !purgingAlive ? "failed" : item.status;
    const lastError = item.status === "purging" && !purgingAlive ? item.lastError || "\u4E0A\u6B21\u540E\u53F0\u6E05\u7406\u5DF2\u4E2D\u65AD\uFF0C\u53EF\u7EE7\u7EED\u6E05\u7406" : item.lastError ?? null;
    return {
      id: item.id,
      path: item.path,
      branch: item.branch || "",
      removedAt: item.removedAt,
      status: status3,
      exists: existsSync6(item.path),
      lastError,
      vhdx: item.vhdx ? { ...item.vhdx } : null
    };
  });
}
function poolView(pool, state) {
  return {
    root: pool.root,
    maxSlots: pool.config.maxSlots ?? null,
    projects: pool.config.projects,
    tags: pool.config.tags,
    storage: pool.config.storage,
    vhdx: pool.config.vhdx ?? null,
    autoExpand: pool.config.autoExpand ?? null,
    variables: { ...pool.config.variables },
    slots: viewSlots(pool, state),
    retired: viewRetired(state)
  };
}
var STATE_TEXT = {
  occupied: "\u5360\u7528",
  held: "\u4FDD\u62A4\u4E2D",
  idle: "\u7A7A\u95F2",
  switching: "\u5207\u6362\u4E2D",
  retiring: "\u5220\u9664\u4E2D",
  interrupted: "\u4E2D\u65AD\u5F85\u6062\u590D"
};
function describeSlot(view, now) {
  const parts = [`${view.id} ${view.branch || "(\u672A\u5B9A)"}`, STATE_TEXT[view.state]];
  if (view.holds.length) parts.push(`\u6301\u6709\u8005 ${holdNames(view)}`);
  if (view.lease) parts.push(`\u79DF\u7EA6${describeLease(view.lease, now)}`);
  if (view.target && (view.state === "switching" || view.state === "interrupted")) parts.push(`\u2192 ${view.target}`);
  if (view.lastUsed) parts.push(`\u6700\u540E\u4F7F\u7528 ${fmtTime(view.lastUsed)}`);
  return parts.join("\uFF0C");
}
async function releaseSlotOccupants(pool, wc) {
  if (pool.maintenance || pool.passive || process.platform !== "win32" || !existsSync6(wc)) return void 0;
  stage(pool, `\u91CA\u653E ${path12.basename(wc)} \u7684\u5360\u7528`);
  const prepared = await prepareExclusiveAccess({ target: wc, abortSignal: pool.ctx.abortSignal, includeUnityByName: false });
  if (prepared.remaining.length > 0) throw new Error(`\u65E0\u6CD5\u91CA\u653E\u5360\u7528\uFF1A${prepared.remaining.map((o) => `${o.name}(${o.pid})`).join(", ")}\uFF0C\u8BF7\u5148\u5173\u95ED\u540E\u518D\u8BD5`);
  return prepared.closed.length ? `\u5DF2\u5173\u95ED ${prepared.closed.map((o) => `${o.name}(${o.pid})`).join(", ")}` : void 0;
}
async function dropLink(pool, link, wc, notes) {
  try {
    removeLink(link);
  } catch (error) {
    if (pool.maintenance || pool.passive || process.platform !== "win32") throw error;
    const released = await releaseSlotOccupants(pool, wc);
    if (released) notes.push(released);
    removeLink(link);
  }
}
var MaintenanceBusy = class extends Error {
};
async function assertMaintenanceIdle(pool, slot, wc) {
  if (!pool.maintenance && !pool.passive || !existsSync6(wc)) return;
  const signal = pool.ctx.abortSignal;
  try {
    if (process.platform === "win32") {
      const app = await listMaintenanceOccupants(wc, slot.branch ? slotLink(pool.paths, slot) ?? "" : "", signal);
      if (app.length) throw new MaintenanceBusy(`${slot.id} \u6709\u8FDB\u7A0B\u5360\u7528\uFF1A${app.map((o) => `${o.name}(${o.pid})`).join("\u3001")}`);
    } else if (await svnBusy(wc, signal)) throw new MaintenanceBusy(`${slot.id} \u6709 SVN \u8FDB\u7A0B\u5360\u7528`);
  } catch (error) {
    if (signal.aborted) throw new Cancelled("\u5DF2\u53D6\u6D88");
    if (error instanceof MaintenanceBusy) throw error;
    throw new MaintenanceBusy(`${slot.id} \u65E0\u6CD5\u786E\u8BA4\u8FDB\u7A0B\u5360\u7528\uFF1A${error instanceof Error ? error.message : String(error)}`);
  }
}
async function assertMaintenanceCanRetire(pool, slot, wc) {
  assertNoPreservedForRemoval(pool, slot, wc);
  if (!pool.maintenance && !slot.copy || !existsSync6(wc)) return;
  const hasLocal = existsSync6(path12.join(wc, ".svn")) ? await hasLocalOnlyContents(svnCtx(pool), wc) : readdirSync2(wc).length > 0;
  if (hasLocal) throw new MaintenanceBusy(`${slot.id} \u542B\u672A\u7EB3\u7BA1\u5185\u5BB9\uFF0C\u4E0D\u5220\u9664`);
}
function assertNoPreservedForRemoval(pool, slot, wc) {
  const keep = presentPreserved(wc, EMPTY_BACKUP);
  if (keep.length) throw new MaintenanceBusy(`${slot.id} \u542B\u539F\u5730\u4FDD\u7559\u76EE\u5F55 ${keep.join("\u3001")}\uFF0C\u8BF7\u5148\u624B\u52A8\u8FC1\u8D70\u518D\u56DE\u6536`);
}
function restoreLink(pool, slot) {
  const link = slot.branch ? slotLink(pool.paths, slot) : null;
  if (!link) return;
  try {
    createLink(slotDir(pool.paths, slot), link);
  } catch (error) {
    appendLog(pool.ctx.logFile, `[workingCopyPool] \u6062\u590D\u94FE\u63A5\u5931\u8D25 ${slotLinkName(slot)}: ${String(error)}`);
  }
}
function findSlot(state, id) {
  const slot = state.slots.find((s) => s.id === id);
  if (!slot) throw new Error(`\u69FD\u4F4D ${id} \u4E0D\u5728\u72B6\u6001\u6587\u4EF6\u91CC\uFF08\u88AB\u5176\u4ED6\u8FDB\u7A0B\u5220\u4E86\uFF1F\uFF09`);
  return slot;
}
function ourOp(slot) {
  return slot.op?.pid === process.pid;
}
async function recover(pool) {
  const claimed = await mutate(pool.paths, (state) => {
    const out = [];
    for (const slot of state.slots) {
      if (!isInterrupted(slot) || pool.maintenance && (isHeld(slot) || leaseActive(slot.lease, pool.now()))) continue;
      out.push({ id: slot.id, op: { ...slot.op }, branch: slot.branch });
      slot.op = { ...slot.op, pid: process.pid, at: pool.now().toISOString() };
    }
    return out;
  });
  const notes = [];
  for (const item of claimed) {
    try {
      notes.push(await recoverSlot(pool, item.id, item.op, item.branch));
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      if (error instanceof MaintenanceBusy) {
        await mutate(pool.paths, (state) => {
          const slot = state.slots.find((s) => s.id === item.id);
          if (slot && ourOp(slot)) slot.op = item.op;
        });
        notes.push(`\u8DF3\u8FC7\u4E2D\u65AD\u6062\u590D\uFF1A${error.message}`);
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      await mutate(pool.paths, (state) => {
        const slot = state.slots.find((s) => s.id === item.id);
        if (slot && ourOp(slot)) slot.op = void 0;
      });
      notes.push(`${item.id} \u4E2D\u65AD\u6062\u590D\u5931\u8D25\uFF1A${message}`);
    }
  }
  notes.push(...await reconcile(pool));
  return notes;
}
async function recoverSlot(pool, id, op, branch2) {
  const slot = findSlot(readState(pool.paths), id);
  const wc = slotDir(pool.paths, slot);
  assertStorageParent(wc);
  if (op.kind === "create" && !op.created && existsSync6(wc)) throw new Error(`\u65B0\u5EFA\u76EE\u5F55\u6240\u6709\u6743\u672A\u786E\u8BA4\uFF1A${wc}`);
  const sctx = svnCtx(pool);
  const removeSlot2 = async (why) => {
    assertNoPreservedForRemoval(pool, slot, wc);
    if (existsSync6(wc)) rmSync4(wc, { recursive: true, force: true, maxRetries: 3 });
    await mutate(pool.paths, (state) => {
      state.slots = state.slots.filter((s) => s.id !== id);
    });
    return `${id} ${why}\uFF0C\u5DF2\u5220\u9664\u69FD\u4F4D`;
  };
  await assertMaintenanceIdle(pool, slot, wc);
  if (op.kind === "delete") {
    await assertMaintenanceCanRetire(pool, slot, wc);
    return removeSlot2("\u5220\u9664\u4E2D\u65AD");
  }
  if (!existsSync6(path12.join(wc, ".svn"))) return removeSlot2(op.kind === "create" ? "\u65B0\u5EFA\u4E2D\u65AD" : "\u5DE5\u4F5C\u526F\u672C\u7F3A\u5931");
  if (await svnBusy(wc, pool.ctx.abortSignal)) {
    await mutate(pool.paths, (state) => {
      const current = state.slots.find((s) => s.id === id);
      if (current && ourOp(current)) current.op = op;
    });
    return `${id} \u6709 svn \u8FDB\u7A0B\u6B63\u5728\u64CD\u4F5C\uFF0C\u6682\u4E0D\u6062\u590D`;
  }
  let info = await svnInfo(sctx, wc);
  const st0 = info ? await svnStatus(sctx, wc).catch(() => void 0) : void 0;
  if (!info || !st0 || st0.wcLocked) {
    stage(pool, `${id} svn cleanup`);
    await svn(sctx, ["cleanup", wc], { allowFail: true });
    info = await svnInfo(sctx, wc);
  }
  if (!info) {
    if (op.kind === "create") return removeSlot2("\u65B0\u5EFA\u4E2D\u65AD");
    throw new Error("\u8BFB\u4E0D\u51FA svn info");
  }
  const st = await svnStatus(sctx, wc);
  const actual = branchFromUrl(pool.config, info.url) ?? "";
  const target = op.kind === "create" || op.kind === "switch" ? op.target : branch2;
  const complete2 = Boolean(target) && sameUrl(info.url, branchUrl(pool.config, target)) && !st.incomplete && !st.wcLocked;
  if (complete2 && op.kind === "create" && !isFullCheckout(FULL_SPARSE)) await applySparse(sctx, wc, FULL_SPARSE);
  const done = await mutate(pool.paths, (state) => {
    const current = findSlot(state, id);
    if (!ourOp(current)) return false;
    current.url = info.url;
    current.revision = info.revision;
    current.branch = complete2 ? target : st.incomplete ? "" : actual;
    if (complete2 && (op.kind === "create" || op.kind === "switch")) {
      current.copy = op.copy;
      current.linkName = op.linkName;
    }
    current.phase = "ready";
    current.op = void 0;
    return true;
  });
  if (!done) return `${id} \u5DF2\u88AB\u5176\u4ED6\u8FDB\u7A0B\u63A5\u624B`;
  const fresh = findSlot(readState(pool.paths), id);
  if (fresh.branch) restoreLink(pool, fresh);
  return complete2 ? `${id} \u4E2D\u65AD\u524D\u5DF2\u5B8C\u6210 ${target}\uFF0C\u5DF2\u8865\u5EFA\u5165\u53E3` : `${id} \u4E2D\u65AD\u65F6\u672A\u5B8C\u6210\uFF0C\u4E0B\u6B21\u5360\u7528\u65F6\u91CD\u65B0\u5207\u6362`;
}
function missingDir(wc) {
  try {
    lstatSync5(wc);
    return false;
  } catch (error) {
    return error.code === "ENOENT";
  }
}
async function reconcile(pool) {
  const notes = [];
  notes.push(...await mutate(pool.paths, (state) => dropDeadHolds(state, "", pool.now())));
  const sctx = svnCtx(pool);
  const list = readState(pool.paths).slots.filter((s) => s.phase === "ready" && !s.op);
  for (const seen of list) {
    const wc = slotDir(pool.paths, seen);
    const name = `${seen.id} ${seen.branch || "(\u672A\u5B9A)"}`;
    const same = (slot) => Boolean(slot) && slot.phase === "ready" && !slot.op && slot.branch === seen.branch && slot.copy === seen.copy && slot.url === seen.url;
    try {
      assertStorageParent(wc);
    } catch (error) {
      notes.push(`${name}\uFF1A${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (missingDir(wc)) {
      const result2 = await mutate(pool.paths, (state) => {
        const slot = state.slots.find((s) => s.id === seen.id);
        if (!same(slot)) return "";
        if (isHeld(slot)) return `${name}\uFF1A\u76EE\u5F55\u4E0D\u5B58\u5728\uFF0C\u4ECD\u53D7\u4FDD\u62A4`;
        state.slots = state.slots.filter((s) => s.id !== seen.id);
        return `${name}\uFF1A\u76EE\u5F55\u5DF2\u4E0D\u5B58\u5728\uFF0C\u5DF2\u79FB\u9664\u69FD\u4F4D\u8BB0\u5F55`;
      });
      if (result2) notes.push(result2);
      continue;
    }
    if (!seen.branch || !existsSync6(path12.join(wc, ".svn"))) continue;
    let info;
    try {
      info = await svnInfo(sctx, wc);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      info = void 0;
    }
    if (!info) continue;
    if (sameUrl(info.url, seen.url) || sameUrl(info.url, branchUrl(pool.config, seen.branch))) {
      if (typeof info.revision === "number" && info.revision !== seen.revision) {
        await mutate(pool.paths, (state) => {
          const slot = state.slots.find((s) => s.id === seen.id);
          if (!same(slot)) return;
          slot.revision = info.revision;
        });
      }
      continue;
    }
    const url = info.url;
    const actual = branchFromUrl(pool.config, url) ?? "";
    let st;
    try {
      st = await svnStatus(sctx, wc);
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      st = void 0;
    }
    const incomplete = !st || st.incomplete || st.wcLocked;
    if (!seen.linkName) {
      const oldLink = slotLink(pool.paths, seen);
      if (oldLink) {
        try {
          if (linkExists(oldLink) && samePath(linkTarget(oldLink), wc)) removeLink(oldLink);
        } catch (error) {
          notes.push(`${seen.id}\uFF1A\u5220\u9664\u65E7\u5165\u53E3\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const result = await mutate(pool.paths, (state) => {
      const slot = state.slots.find((s) => s.id === seen.id);
      if (!same(slot)) return "";
      const other = actual ? state.slots.find((s) => s.id !== seen.id && (sameCopy(s, actual, seen.copy) || targetsCopy(s, actual, seen.copy))) : void 0;
      slot.url = url;
      slot.revision = info.revision;
      if (incomplete) {
        slot.branch = "";
        slot.lease = null;
        return `${name}\uFF1A\u5DE5\u4F5C\u526F\u672C\u672A\u5B8C\u6210\uFF08incomplete/wc-lock\uFF09\uFF0C\u5DF2\u8BB0\u4E3A\u672A\u5B9A\u7B49\u5F85\u91CD\u65B0\u51C6\u5907`;
      }
      if (other) {
        slot.branch = "";
        return `${name}\uFF1A\u88AB\u6C60\u5916\u5207\u6362\u5230 ${actual}\uFF0C\u4E0E ${other.id} \u91CD\u590D\uFF0C\u8BB0\u4E3A\u672A\u5B9A`;
      }
      slot.branch = actual;
      return `${name}\uFF1A\u88AB\u6C60\u5916\u5207\u6362\u5230 ${actual || url}\uFF0C\u5DF2\u6309\u5B9E\u9645\u8BB0\u5F55`;
    });
    if (result) notes.push(result);
  }
  notes.push(...syncLinks(pool));
  return notes;
}
function claimSlot(state, { branch: branch2, copy }, lease, now, selected, ownerPid = process.pid) {
  const existing = matchingSlot(state, { branch: branch2, copy });
  if (existing) {
    if (lease) existing.lease = laterLease(leaseActive(existing.lease, now) ? existing.lease : null, lease);
    existing.lastUsed = now.toISOString();
    return { kind: "hit", slot: { ...existing } };
  }
  const moving = state.slots.find((s) => s.op && (targetsCopy(s, branch2, copy) || sameCopy(s, branch2, copy)) && pidAlive(s.op.pid));
  if (moving) return { kind: "busy", slot: { ...moving } };
  const op = (kind, from) => ({ kind, target: branch2, copy, pid: ownerPid, at: now.toISOString(), lease, from });
  if (selected?.mode === "switch") {
    const slot = findSlot(state, selected.slot);
    slot.phase = "switching";
    slot.op = op("switch", slot.branch);
    return { kind: "switch", slot: { ...slot } };
  }
  if (selected?.mode === "create") {
    const slot = { id: selected.slot, path: selected.path, branch: "", url: "", phase: "switching", lease: null, op: op("create") };
    state.slots.push(slot);
    return { kind: "create", slot: { ...slot } };
  }
  return { kind: "full", slots: state.slots.map((s) => ({ ...s })) };
}
function describeFull(pool, slots) {
  const now = pool.now();
  const lines = viewSlots(pool, { version: 2, slots }).map((v) => `  ${describeSlot(v, now)}`);
  if (hasSlotLimit(pool.config)) {
    return `\u69FD\u4F4D\u4E0D\u591F\uFF08${slots.length}/${pool.config.maxSlots}\uFF09\uFF0C\u6CA1\u6709\u53EF\u7528\u69FD\u4F4D\uFF1A
${lines.join("\n")}
\u53EF\u4EE5\u91CA\u653E\u4E00\u4E2A\u5206\u652F\u3001\u7B49\u79DF\u7EA6\u5230\u671F\uFF0C\u6216\u79FB\u9664/\u8C03\u5927 pool.toml \u7684 maxSlots`;
  }
  return `\u69FD\u4F4D\u4E0D\u591F\uFF08\u5F53\u524D ${slots.length} \u4E2A\u69FD\u4F4D\uFF0C\u6CA1\u6709\u53EF\u7528\u7A7A\u95F2\u69FD\u4E14\u5B58\u50A8\u76EE\u5F55\u7A7A\u95F4\u4E0D\u8DB3\uFF09\uFF1A
${lines.join("\n")}
\u53EF\u4EE5\u91CA\u653E\u4E00\u4E2A\u5206\u652F\u3001\u7B49\u79DF\u7EA6\u5230\u671F\uFF0C\u6216\u6DFB\u52A0\u5B58\u50A8\u76EE\u5F55 / \u91CA\u653E\u78C1\u76D8\u7A7A\u95F4`;
}
async function planPlacement(pool, target) {
  return rankPlacement(pool.paths, readState(pool.paths), pool.config, target, pool.now());
}
function pinSlotHold(slot, wc, holdId, label, at) {
  slot.holds = { ...slot.holds, [holdId]: { at: at.toISOString(), path: wc, label } };
}
function linkKey(name) {
  const dir = branchDirName(name);
  return process.platform === "win32" ? dir.toLowerCase() : dir;
}
function checkLinkCollision(state, excludeSlotId, desiredName) {
  if (!desiredName) return;
  const key2 = linkKey(desiredName);
  const conflict = state.slots.find((s) => {
    if (s.id === excludeSlotId) return false;
    const activeName = s.op?.target ? slotLinkName({ branch: s.op.target, copy: s.op.copy, linkName: s.op.linkName }) : slotLinkName(s);
    return Boolean(activeName) && linkKey(activeName) === key2;
  });
  if (conflict) {
    throw new Error(`\u5165\u53E3\u540D ${branchDirName(desiredName)} \u5DF2\u88AB\u69FD\u4F4D ${conflict.id} \u5360\u7528\uFF0C\u8BF7\u6362\u4E00\u4E2A\u540D\u79F0`);
  }
}
async function claimSlotOnly(pool, branch2, lease, ownerPid, options = {}) {
  if (!isBranchName(branch2)) throw new UsageError(`\u5206\u652F\u540D\u4E0D\u5408\u6CD5\uFF1A${branch2}`);
  const cleanLinkName = typeof options.linkName === "string" && options.linkName.trim() ? options.linkName.trim() : void 0;
  if (cleanLinkName !== void 0 && !validLinkName(cleanLinkName)) throw new UsageError(`${LINK_NAME_ERROR}\uFF1A${options.linkName}`);
  const pinHoldId = typeof options.pinHoldId === "string" && options.pinHoldId.trim() ? checkHoldId(options.pinHoldId.trim()) : void 0;
  const expectedUrl = branchUrl(pool.config, branch2);
  const copy = options.copy;
  const target = { branch: branch2, copy, revision: options.revision, preserveProjects: pool.maintenance, approvedSlot: options.approvedSlot, approvedPath: options.approvedPath };
  const notes = [];
  const shouldPin = options.pin !== void 0 ? options.pin : Boolean(copy);
  const effectivePinHoldId = shouldPin ? pinHoldId ?? (copy ? taskHoldId(copy) : void 0) : void 0;
  const pinLabel = effectivePinHoldId?.startsWith("filauncher-pin:") ? "FiLauncher \u56FA\u5B9A\u72EC\u5360" : "FiLauncher \u4EFB\u52A1\u526F\u672C";
  for (; ; ) {
    const now = pool.now();
    let chosen;
    let previousLinkForHit = null;
    const claim2 = await mutate(pool.paths, (state) => {
      if (options.inplaceSlot) {
        const own = state.slots.find((s) => s.id === options.inplaceSlot);
        if (!own) throw new Error(`\u6307\u5B9A\u539F\u5730\u5207\u6362\u7684\u69FD\u4F4D ${options.inplaceSlot} \u4E0D\u5B58\u5728`);
        if (own.op && pidAlive(own.op.pid)) return { kind: "busy", slot: own };
        if (own.phase !== "ready") throw new Error(`\u69FD\u4F4D ${own.id} \u5F53\u524D\u72B6\u6001\u672A\u5C31\u7EEA\uFF08${own.phase}\uFF09`);
        if ((own.copy ?? void 0) !== (copy ?? void 0)) {
          throw new Error(`\u69FD\u4F4D ${own.id} \u4E0D\u5C5E\u4E8E\u5F53\u524D\u5361\u7247\u5B9E\u4F8B\uFF0C\u5DF2\u62D2\u7EDD\u539F\u5730\u5207\u6362`);
        }
        const desiredLinkName = slotLinkName({ branch: branch2, copy, linkName: cleanLinkName });
        checkLinkCollision(state, own.id, desiredLinkName);
        if (own.branch === branch2) {
          previousLinkForHit = slotLink(pool.paths, own);
          if (options.linkName !== void 0) own.linkName = cleanLinkName;
          if (lease) own.lease = laterLease(leaseActive(own.lease, now) ? own.lease : null, lease);
          own.lastUsed = now.toISOString();
          if (effectivePinHoldId) pinSlotHold(own, slotDir(pool.paths, own), effectivePinHoldId, pinLabel, now);
          return { kind: "hit", slot: { ...own } };
        }
        const fromBranch = own.branch;
        const fromLinkName = own.linkName;
        own.phase = "switching";
        own.op = {
          kind: "switch",
          target: branch2,
          copy,
          linkName: cleanLinkName,
          pin: options.pin,
          pinHoldId: effectivePinHoldId,
          pid: ownerPid,
          at: now.toISOString(),
          lease,
          from: fromBranch,
          fromLinkName
        };
        return { kind: "switch", slot: { ...own } };
      }
      const existing = matchingSlot(state, target);
      const busy = state.slots.find((s) => s.op && (targetsCopy(s, branch2, copy) || sameCopy(s, branch2, copy)) && pidAlive(s.op.pid));
      if (busy) return { kind: "busy", slot: busy };
      const plan2 = chosen = rankPlacement(pool.paths, state, pool.config, target, now, /* @__PURE__ */ new Set());
      if (plan2.selected) {
        const desiredLinkName = slotLinkName({ branch: branch2, copy, linkName: cleanLinkName });
        checkLinkCollision(state, plan2.selected.mode === "create" ? void 0 : plan2.selected.slot, desiredLinkName);
      }
      const claimed = claimSlot(state, target, lease, now, plan2.selected, ownerPid);
      if (claimed.kind === "hit") {
        const hitSlot = findSlot(state, claimed.slot.id);
        previousLinkForHit = slotLink(pool.paths, hitSlot);
        if (options.linkName !== void 0) hitSlot.linkName = cleanLinkName;
        if (effectivePinHoldId) pinSlotHold(hitSlot, slotDir(pool.paths, hitSlot), effectivePinHoldId, pinLabel, now);
        claimed.slot = { ...hitSlot };
      }
      if (existing && claimed.kind !== "hit") return void 0;
      return claimed;
    });
    if (!claim2) continue;
    if (claim2.kind === "full") throw new Error(`${chosen?.reason ?? describeFull(pool, claim2.slots)}${notes.length ? `\uFF1B${notes.join("\uFF1B")}` : ""}`);
    if (claim2.kind === "busy") throw new Error(`${branch2} \u6B63\u5728 ${claim2.slot.id} \u4E0A\u88AB\u53E6\u4E00\u4E2A\u4EFB\u52A1\u5904\u7406\uFF0C\u7A0D\u540E\u518D\u8BD5`);
    if (claim2.kind === "hit") {
      const wc2 = slotDir(pool.paths, claim2.slot);
      const nextLink2 = slotLink(pool.paths, claim2.slot);
      if (previousLinkForHit && previousLinkForHit !== nextLink2) {
        try {
          if (linkExists(previousLinkForHit) && samePath(linkTarget(previousLinkForHit), wc2)) removeLink(previousLinkForHit);
        } catch {
        }
      }
      restoreLink(pool, claim2.slot);
      if (lease) appendHistory(pool.paths, { at: now.toISOString(), action: "acquire", branch: branch2, slot: claim2.slot.id });
      return { slot: claim2.slot.id, branch: branch2, mode: "hit", notes, path: wc2, link: nextLink2 ?? "", url: expectedUrl, ownerPid };
    }
    const wc = slotDir(pool.paths, claim2.slot);
    const previousLink = claim2.kind === "switch" ? slotLink(pool.paths, { branch: claim2.slot.op?.from ?? claim2.slot.branch, copy: claim2.slot.copy, linkName: claim2.slot.op?.fromLinkName ?? claim2.slot.linkName }) : null;
    await mutate(pool.paths, (state) => {
      const slot = findSlot(state, claim2.slot.id);
      if (!slot.op || slot.op.pid !== ownerPid) throw new Error(`${claim2.slot.id} \u767B\u8BB0\u64CD\u4F5C\u5DF2\u88AB\u5176\u4ED6\u8FDB\u7A0B\u63A5\u624B`);
      const fromLinkName = slot.op.fromLinkName ?? slot.linkName;
      slot.branch = branch2;
      slot.url = expectedUrl;
      slot.copy = copy;
      slot.linkName = cleanLinkName;
      slot.lease = lease;
      slot.op = {
        ...slot.op,
        target: branch2,
        copy,
        linkName: cleanLinkName,
        pin: options.pin,
        pinHoldId: effectivePinHoldId,
        fromLinkName,
        pid: ownerPid,
        at: now.toISOString(),
        prepared: true
      };
    });
    const nextLink = slotLink(pool.paths, { branch: branch2, copy, linkName: cleanLinkName });
    if (previousLink && previousLink !== nextLink) {
      try {
        if (linkExists(previousLink) && samePath(linkTarget(previousLink), wc)) removeLink(previousLink);
      } catch {
      }
    }
    return { slot: claim2.slot.id, branch: branch2, mode: claim2.kind, notes, path: wc, link: nextLink ?? "", url: expectedUrl, ownerPid };
  }
}
async function completeSlot(pool, slotId, revision2) {
  const done = pool.now();
  await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`\u69FD\u4F4D ${slotId} \u4E0D\u5B58\u5728`);
    if (!slot.op || !slot.op.prepared) throw new Error(`${slotId} \u6CA1\u6709\u5F85\u5B8C\u6210\u7684\u767B\u8BB0\u64CD\u4F5C`);
    slot.phase = "ready";
    if (revision2 !== void 0) slot.revision = revision2;
    slot.lastUsed = done.toISOString();
    const shouldPin = slot.op.pin !== void 0 ? slot.op.pin : Boolean(slot.copy);
    if (shouldPin) {
      const holdId = slot.op.pinHoldId || (slot.copy ? taskHoldId(slot.copy) : "");
      if (holdId) {
        const label = holdId.startsWith("filauncher-pin:") ? "FiLauncher \u56FA\u5B9A\u72EC\u5360" : "FiLauncher \u4EFB\u52A1\u526F\u672C";
        pinSlotHold(slot, slotDir(pool.paths, slot), holdId, label, done);
      }
    }
    slot.op = void 0;
  });
  const fresh = findSlot(readState(pool.paths), slotId);
  const wc = slotDir(pool.paths, fresh);
  mkdirSync7(wc, { recursive: true });
  const link = slotLink(pool.paths, fresh);
  if (link) createLink(wc, link);
  appendHistory(pool.paths, { at: done.toISOString(), action: "prepare", branch: fresh.branch, copy: fresh.copy, slot: slotId });
  return { slot: slotId, branch: fresh.branch, path: wc, link: link ?? "" };
}
async function abandonSlot(pool, slotId) {
  const before = readState(pool.paths).slots.find((s) => s.id === slotId);
  if (!before || !before.op?.prepared) return;
  const from = before.op.from;
  const fromLinkName = before.op.fromLinkName;
  const wc = slotDir(pool.paths, before);
  let diskDiverged = false;
  let diskUrl = "";
  let diskRev;
  if (before.op.kind === "switch" && from && existsSync6(path12.join(wc, ".svn"))) {
    const info = await svnInfo(svnCtx(pool), wc).catch(() => void 0);
    if (info && !sameUrl(info.url, branchUrl(pool.config, from))) {
      diskDiverged = true;
      diskUrl = info.url;
      diskRev = info.revision;
    }
  }
  await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot || !slot.op?.prepared) return;
    const hasPersistentPin = Boolean(slot.holds) && Object.keys(slot.holds).some((id) => id.startsWith("filauncher-task:") || id.startsWith("filauncher-pin:"));
    if (slot.copy && !hasPersistentPin) slot.copy = void 0;
    slot.lease = null;
    if (diskDiverged) {
      slot.branch = "";
      slot.linkName = void 0;
      slot.url = diskUrl;
      if (diskRev !== void 0) slot.revision = diskRev;
    } else if (slot.op.kind === "create") {
      slot.branch = "";
      slot.linkName = void 0;
      slot.url = "";
    } else if (from) {
      slot.branch = from;
      slot.linkName = fromLinkName;
      slot.url = branchUrl(pool.config, from);
    }
    slot.op = void 0;
    slot.phase = "ready";
  });
  if (diskDiverged && from) {
    const oldLink = slotLink(pool.paths, { branch: from, copy: before.copy, linkName: fromLinkName });
    if (oldLink) {
      try {
        if (linkExists(oldLink) && samePath(linkTarget(oldLink), wc)) removeLink(oldLink);
      } catch {
      }
    }
  } else if (!diskDiverged && before.op.kind === "switch" && from) {
    const restored = readState(pool.paths).slots.find((s) => s.id === slotId);
    if (restored && restored.branch === from) restoreLink(pool, restored);
  }
}
async function setSlotLink(pool, branch2, linkName, copy) {
  const cleanLinkName = typeof linkName === "string" && linkName.trim() ? linkName.trim() : void 0;
  if (cleanLinkName !== void 0 && !validLinkName(cleanLinkName)) {
    throw new UsageError(`${LINK_NAME_ERROR}\uFF1A${linkName}`);
  }
  const updated = await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => sameCopy(s, branch2, copy));
    if (!slot) throw new Error(`${branch2} \u4E0D\u5728\u6C60\u91CC\uFF0C\u65E0\u6CD5\u4FEE\u6539\u5165\u53E3\u94FE\u63A5`);
    if (slot.op || slot.phase !== "ready") throw new Error(`${branch2}\uFF08${slot.id}\uFF09\u672A\u5C31\u7EEA\uFF0C\u6682\u4E0D\u80FD\u4FEE\u6539\u5165\u53E3\u94FE\u63A5`);
    const desired = slotLinkName({ branch: slot.branch, copy: slot.copy, linkName: cleanLinkName });
    checkLinkCollision(state, slot.id, desired);
    const oldLink = slotLink(pool.paths, slot);
    slot.linkName = cleanLinkName;
    const newLink = slotLink(pool.paths, slot);
    return { id: slot.id, wc: slotDir(pool.paths, slot), oldLink, newLink, linkName: slot.linkName ?? null };
  });
  if (updated.oldLink && updated.oldLink !== updated.newLink) {
    try {
      if (linkExists(updated.oldLink) && samePath(linkTarget(updated.oldLink), updated.wc)) removeLink(updated.oldLink);
    } catch (error) {
      throw new Error(`\u5220\u9664\u65E7\u5165\u53E3 ${updated.oldLink} \u5931\u8D25\uFF08\u53EF\u80FD\u6709\u7A0B\u5E8F\u6B63\u5728\u5360\u7528\uFF09\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (updated.newLink && existsSync6(updated.wc)) {
    createLink(updated.wc, updated.newLink);
  }
  const detail = updated.newLink ? `${updated.id} \u5165\u53E3\u5DF2\u66F4\u65B0\u4E3A ${updated.newLink}` : `${updated.id} \u5DF2\u79FB\u9664\u5165\u53E3\u94FE\u63A5`;
  return { slot: updated.id, link: updated.newLink ?? "", linkName: updated.linkName, detail };
}
async function releaseBranch(pool, branch2, copy) {
  const now = pool.now();
  const result = await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => sameCopy(s, branch2, copy));
    if (!slot) return { released: false, detail: `${branch2} \u4E0D\u5728\u6C60\u91CC` };
    const held = isHeld(slot) ? `\uFF1B\u4ECD\u6709\u6301\u6709\u4FDD\u62A4\uFF08${holdNames(slot)}\uFF09\uFF0C\u69FD\u4F4D\u4E0D\u4F1A\u88AB\u5207\u6362\u6216\u56DE\u6536` : "";
    if (!leaseActive(slot.lease, now)) {
      slot.lease = null;
      return { released: false, slot: slot.id, detail: `${branch2}\uFF08${slot.id}\uFF09\u6CA1\u6709\u6709\u6548\u79DF\u7EA6${held}` };
    }
    slot.lease = null;
    return { released: true, slot: slot.id, detail: `\u5DF2\u91CA\u653E ${branch2}\uFF08${slot.id}\uFF09\uFF0C\u5DE5\u4F5C\u526F\u672C\u7559\u5728\u539F\u5206\u652F${held}` };
  });
  if (result.released) appendHistory(pool.paths, { at: now.toISOString(), action: "release", branch: branch2, slot: result.slot });
  return result;
}
function checkHoldId(value) {
  const id = typeof value === "string" ? value : "";
  if (!id || id !== id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new UsageError(`holdId \u4E0D\u5408\u6CD5\uFF1A${JSON.stringify(value)}`);
  }
  return id;
}
function realPath(p) {
  try {
    return realpathSync5.native(p);
  } catch {
    return void 0;
  }
}
async function holdSlot(pool, branch2, holdId, expectedPath, label, ownerPid, copy, ttl, mode) {
  if (!path12.isAbsolute(expectedPath)) throw new UsageError(`expectedPath \u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84\uFF1A${expectedPath}`);
  const cleanTtl = typeof ttl === "string" && ttl.trim() ? ttl.trim() : void 0;
  if (cleanTtl !== void 0 && (cleanTtl === "forever" || !isTtl(cleanTtl))) {
    throw new UsageError(`\u4FDD\u62A4\u79DF\u7EA6 ttl \u4E0D\u5408\u6CD5\uFF08\u793A\u4F8B\uFF1A30m\u30012h\uFF09\uFF1A${ttl}`);
  }
  if (mode !== void 0 && mode !== "exclusive" && mode !== "attach") {
    throw new UsageError(`\u4FDD\u62A4\u6A21\u5F0F mode \u4EC5\u652F\u6301 exclusive \u6216 attach\uFF1A${mode}`);
  }
  const ids = new Set(readState(pool.paths).slots.filter((s) => sameCopy(s, branch2, copy)).map((s) => s.id));
  if (ids.size) await reconcile(pool);
  const now = pool.now();
  const expiresAt = cleanTtl ? leaseUntil(cleanTtl, now) : void 0;
  return mutate(pool.paths, (state) => {
    dropDeadHolds(state, `${branch2}\uFF08${holdId}\uFF09`, now);
    const slot = state.slots.find((s) => sameCopy(s, branch2, copy));
    if (!slot) throw new Error(`${branch2} \u4E0D\u5728\u6C60\u91CC\uFF0C\u8BF7\u5148\u5360\u7528\uFF08acquire\uFF09\u518D\u4FDD\u62A4`);
    if (slot.op || slot.phase !== "ready") throw new Error(`${branch2}\uFF08${slot.id}\uFF09\u672A\u5C31\u7EEA\uFF0C\u4E0D\u80FD\u4FDD\u62A4`);
    const wc = slotDir(pool.paths, slot);
    const actual = realPath(wc);
    if (!actual) throw new Error(`${branch2}\uFF08${slot.id}\uFF09\u7684\u5B9E\u9645\u76EE\u5F55\u4E0D\u5B58\u5728\uFF1A${wc}`);
    if (!samePath(actual, realPath(expectedPath) ?? expectedPath)) throw new Error(`${branch2} \u73B0\u5728\u4F4D\u4E8E ${slot.id}\uFF08${actual}\uFF09\uFF0C\u4E0E\u8C03\u7528\u65B9\u786E\u8BA4\u7684 ${expectedPath} \u4E0D\u4E00\u81F4\uFF0C\u672A\u52A0\u4FDD\u62A4`);
    const holds = slot.holds ?? {};
    const renewed = Object.prototype.hasOwnProperty.call(holds, holdId);
    holds[holdId] = {
      at: now.toISOString(),
      path: actual,
      ...ownerPid ? { pid: ownerPid } : {},
      ...expiresAt ? { expiresAt } : {},
      ...mode ? { mode } : {},
      ...label ? { label } : {}
    };
    slot.holds = holds;
    slot.lastUsed = now.toISOString();
    return {
      slot: slot.id,
      renewed,
      holders: Object.keys(holds).length,
      detail: `${renewed ? "\u5DF2\u5237\u65B0" : "\u5DF2\u5EFA\u7ACB"} ${branch2}\uFF08${slot.id}\uFF09\u7684\u4FDD\u62A4 ${holdId}\uFF1B\u5F53\u524D ${Object.keys(holds).length} \u4E2A\u6301\u6709\u8005`
    };
  });
}
async function unholdSlot(pool, branch2, holdId, confirmClosed, releaseLease, copy, clearLink = false) {
  if (!confirmClosed) throw new UsageError("\u89E3\u9664\u4FDD\u62A4\u524D\u987B\u786E\u8BA4\u7528\u5230\u8BE5\u5DE5\u4F5C\u526F\u672C\u7684\u5E94\u7528\u5DF2\u5173\u95ED\uFF08--confirm-closed\uFF09");
  const now = pool.now();
  let removedLinkPath = null;
  let removedLinkWc = "";
  const result = await mutate(pool.paths, (state) => {
    const has = (s) => Boolean(s.holds) && Object.prototype.hasOwnProperty.call(s.holds, holdId);
    const exact = (s) => sameCopy(s, branch2, copy);
    const slot = state.slots.find((s) => exact(s) && has(s)) ?? state.slots.find((s) => s.copy === copy && has(s)) ?? state.slots.find(exact);
    if (copy && state.slots.some((s) => s.op && pidAlive(s.op.pid) && (exact(s) || targetsCopy(s, branch2, copy)))) throw new Error("\u4EFB\u52A1\u526F\u672C\u6709\u8FDB\u884C\u4E2D\u64CD\u4F5C\uFF0C\u6682\u4E0D\u80FD\u89E3\u9664\u4FDD\u62A4");
    if (!slot) return { removed: false, leaseReleased: false, holders: 0, detail: `${branch2} \u4E0D\u5728\u6C60\u91CC\uFF0C\u65E0\u9700\u89E3\u9664` };
    const label = slot.branch === branch2 ? branch2 : `${branch2}\uFF08\u73B0\u4E3A ${slot.branch || "\u672A\u5B9A"}\uFF09`;
    const holds = slot.holds ?? {};
    const removed = Object.prototype.hasOwnProperty.call(holds, holdId);
    if (removed) delete holds[holdId];
    slot.holds = Object.keys(holds).length ? holds : void 0;
    const leaseReleased = releaseLease && leaseActive(slot.lease, now);
    if (releaseLease) slot.lease = null;
    if (clearLink && slot.linkName) {
      removedLinkPath = slotLink(pool.paths, slot);
      removedLinkWc = slotDir(pool.paths, slot);
      slot.linkName = void 0;
    }
    const holders = Object.keys(holds).length;
    if (clearLink && holders === 0 && !leaseActive(slot.lease, now) && slot.copy) {
      slot.copy = void 0;
    }
    const parts = [removed ? `\u5DF2\u89E3\u9664 ${label}\uFF08${slot.id}\uFF09\u7684\u4FDD\u62A4 ${holdId}` : `${label}\uFF08${slot.id}\uFF09\u4E0A\u6CA1\u6709 ${holdId} \u7684\u4FDD\u62A4`];
    if (releaseLease) parts.push(leaseReleased ? "\u5DF2\u91CA\u653E\u79DF\u7EA6" : "\u6CA1\u6709\u6709\u6548\u79DF\u7EA6");
    parts.push(holders ? `\u4ECD\u6709 ${holders} \u4E2A\u6301\u6709\u8005\uFF08${holdNames(slot)}\uFF09\uFF0C\u7EE7\u7EED\u53D7\u4FDD\u62A4` : "\u69FD\u4F4D\u5DF2\u4E0D\u53D7\u4FDD\u62A4");
    return { slot: slot.id, removed, leaseReleased, holders, detail: parts.join("\uFF1B") };
  });
  if (removedLinkPath && removedLinkWc) {
    try {
      if (linkExists(removedLinkPath) && samePath(linkTarget(removedLinkPath), removedLinkWc)) removeLink(removedLinkPath);
    } catch {
    }
  }
  if (result.leaseReleased) appendHistory(pool.paths, { at: now.toISOString(), action: "release", branch: branch2, slot: result.slot });
  if (result.slot) await syncSlotRevisionFromDisk(pool, result.slot);
  return result;
}
async function syncSlotRevisionFromDisk(pool, slotId) {
  const seen = readState(pool.paths).slots.find((s) => s.id === slotId);
  if (!seen || seen.phase !== "ready" || seen.op || !seen.branch) return;
  const wc = slotDir(pool.paths, seen);
  if (!existsSync6(path12.join(wc, ".svn"))) return;
  let info;
  try {
    info = await svnInfo(svnCtx(pool), wc);
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    return;
  }
  if (!info || typeof info.revision !== "number" || info.revision === seen.revision) return;
  if (!sameUrl(info.url, seen.url) && !sameUrl(info.url, branchUrl(pool.config, seen.branch))) return;
  await mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot || slot.phase !== "ready" || slot.op || slot.branch !== seen.branch || slot.copy !== seen.copy) return;
    slot.revision = info.revision;
  });
}
async function gc2(pool) {
  const report = { recovered: await recover(pool), retired: [], pendingShrink: [], links: [], patches: 0, errors: [] };
  await shrinkSlots(pool, report);
  report.links = syncLinks(pool);
  report.patches = prunePatches(pool);
  return report;
}
async function shrinkSlots(pool, report) {
  if (!hasSlotLimit(pool.config)) return;
  const maxSlots = pool.config.maxSlots;
  const tried = /* @__PURE__ */ new Set();
  for (; ; ) {
    const now = pool.now();
    const pick = await mutate(pool.paths, (state) => {
      if (state.slots.length <= maxSlots) return void 0;
      const idle = state.slots.filter((s) => isIdle(s, now) && !s.op && !tried.has(s.id) && (!pool.maintenance || !isProject(s, pool.config))).sort((a, b) => Number(isProject(a, pool.config)) - Number(isProject(b, pool.config)) || (a.lastUsed ?? "").localeCompare(b.lastUsed ?? "") || b.id.localeCompare(a.id));
      if (idle.length === 0) return { none: state.slots.length - maxSlots };
      const slot = idle[0];
      slot.phase = "retiring";
      slot.op = { kind: "delete", pid: process.pid, at: now.toISOString(), from: slot.branch };
      return { slot: { ...slot } };
    });
    if (!pick) break;
    if ("none" in pick) {
      report.pendingShrink.push(`\u8FD8\u9700\u7F29\u51CF ${pick.none} \u4E2A\u69FD\u4F4D\uFF0C\u7B49\u79DF\u7EA6\u7ED3\u675F\u6216\u4FDD\u62A4\u89E3\u9664\u540E\u518D\u56DE\u6536`);
      break;
    }
    tried.add(pick.slot.id);
    try {
      report.retired.push(await retireSlot(pool, pick.slot));
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      if (error instanceof MaintenanceBusy) report.pendingShrink.push(error.message);
      else report.errors.push(`${pick.slot.id} \u5220\u9664\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
async function retireSlot(pool, claimed) {
  const wc = slotDir(pool.paths, claimed);
  const notes = [];
  const back = async () => {
    await mutate(pool.paths, (state) => {
      const slot = findSlot(state, claimed.id);
      Object.assign(slot, { phase: "ready", op: void 0 });
    });
    restoreLink(pool, findSlot(readState(pool.paths), claimed.id));
  };
  try {
    assertStorageParent(wc);
    await assertMaintenanceIdle(pool, claimed, wc);
    assertNoPreservedForRemoval(pool, claimed, wc);
    await assertMaintenanceCanRetire(pool, claimed, wc);
    const claimedLink = claimed.branch ? slotLink(pool.paths, claimed) : null;
    if (claimedLink) {
      if (linkExists(claimedLink) && samePath(linkTarget(claimedLink), wc)) await dropLink(pool, claimedLink, wc, notes);
    }
    const released = await releaseSlotOccupants(pool, wc);
    if (released) notes.push(released);
    assertNoPreservedForRemoval(pool, claimed, wc);
    stage(pool, `\u5220\u9664\u69FD\u4F4D ${claimed.id}`);
    rmSync4(wc, { recursive: true, force: true, maxRetries: 3 });
    await mutate(pool.paths, (state) => {
      state.slots = state.slots.filter((s) => s.id !== claimed.id);
    });
    return `\u5DF2\u5220\u9664 ${claimed.id}\uFF08${claimed.branch || "\u672A\u5B9A"}\uFF09${notes.length ? `\uFF1A${notes.join("\uFF1B")}` : ""}`;
  } catch (error) {
    await back();
    throw error;
  }
}
function syncLinks(pool) {
  const state = readState(pool.paths);
  const notes = [];
  const wanted = /* @__PURE__ */ new Map();
  for (const slot of state.slots) {
    if (!slot.branch || slot.op || slot.phase !== "ready") continue;
    const rawName = slotLinkName(slot);
    if (!rawName) continue;
    const dir = slotDir(pool.paths, slot);
    if (existsSync6(dir)) {
      const name = branchDirName(rawName);
      if (wanted.has(name)) {
        notes.push(`\u5165\u53E3\u540D work/${name} \u5B58\u5728\u91CD\u590D\u69FD\u4F4D\uFF0C\u8DF3\u8FC7 ${slot.id}`);
        continue;
      }
      wanted.set(name, dir);
    }
  }
  const busyDirs = new Set(state.slots.filter((s) => s.op).map((s) => slotDir(pool.paths, s)));
  if (existsSync6(pool.paths.work)) {
    for (const name of readdirSync2(pool.paths.work)) {
      const link = path12.join(pool.paths.work, name);
      if (!isLink(link)) continue;
      const target = linkTarget(link);
      const want = wanted.get(name);
      if (want && samePath(target, want)) continue;
      if (!want && target && [...busyDirs].some((d) => samePath(d, target))) continue;
      try {
        removeLink(link);
        notes.push(`\u5220\u9664\u5931\u6548\u5165\u53E3 work/${name}`);
      } catch (error) {
        notes.push(`\u5220\u9664\u5165\u53E3 work/${name} \u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  for (const [name, dir] of wanted) {
    const link = path12.join(pool.paths.work, name);
    if (isLink(link) && samePath(linkTarget(link), dir)) continue;
    if (!existsSync6(dir)) continue;
    try {
      createLink(dir, link);
      notes.push(`\u8865\u5EFA\u5165\u53E3 work/${name}`);
    } catch (error) {
      notes.push(`\u8865\u5EFA\u5165\u53E3 work/${name} \u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const legacyBranch = path12.join(pool.paths.root, "branch");
  if (existsSync6(legacyBranch) && !isLink(legacyBranch)) {
    const knownSlotDirs = [
      ...state.slots.map((s) => slotDir(pool.paths, s)),
      ...(state.retired ?? []).map((r) => slotDir(pool.paths, r))
    ];
    try {
      for (const name of readdirSync2(legacyBranch)) {
        const entryPath = path12.join(legacyBranch, name);
        if (!isLink(entryPath)) continue;
        const target = linkTarget(entryPath);
        if (!target || knownSlotDirs.some((d) => samePath(d, target))) {
          try {
            removeLink(entryPath);
            notes.push(`\u6E05\u7406\u65E7\u5165\u53E3 branch/${name}`);
          } catch (error) {
            notes.push(`\u6E05\u7406\u65E7\u5165\u53E3 branch/${name} \u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (readdirSync2(legacyBranch).length === 0) {
        try {
          rmdirSync(legacyBranch);
        } catch {
        }
      }
    } catch (error) {
      notes.push(`\u626B\u63CF\u65E7\u5165\u53E3\u76EE\u5F55 branch \u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return notes;
}
function prunePatches(pool) {
  const cutoff = pool.now().getTime() - pool.config.patchRetentionDays * 864e5;
  let removed = 0;
  if (!existsSync6(pool.paths.patches)) return 0;
  const prune = (dir, allowCopy) => {
    try {
      const folder = lstatSync5(dir);
      if (!folder.isDirectory() || folder.isSymbolicLink()) return;
      for (const name of readdirSync2(dir)) {
        const entry = path12.join(dir, name);
        if (/^\d{8}-\d{6}(?:_\d+)?$/.test(name)) {
          const stat = lstatSync5(entry);
          if (stat.isDirectory() && !stat.isSymbolicLink() && stat.mtimeMs < cutoff) {
            rmSync4(entry, { recursive: true, force: true });
            removed += 1;
          }
        } else if (allowCopy && /^[a-z0-9]{8,32}$/.test(name)) prune(entry, false);
      }
      if (!readdirSync2(dir).length) rmdirSync(dir);
    } catch {
    }
  };
  for (const branch2 of readdirSync2(pool.paths.patches)) prune(path12.join(pool.paths.patches, branch2), true);
  return removed;
}
function resolveLease(pool, ttl, tag) {
  const value = typeof ttl === "string" && ttl.trim() ? ttl.trim() : pool.config.defaultTtl;
  const lease = { until: leaseUntil(value, pool.now()) };
  if (typeof tag === "string" && tag.trim()) lease.tag = tag.trim();
  return lease;
}

// src/queries.ts
import { existsSync as existsSync7, mkdirSync as mkdirSync8, readFileSync as readFileSync3, writeFileSync as writeFileSync7 } from "node:fs";
import path13 from "node:path";
var LIST_CACHE_MS = 10 * 6e4;
var LIST_TIMEOUT_MS = 1e4;
var STATUS_BUDGET_MS = 12e3;
function peekPool(ctx, now = () => /* @__PURE__ */ new Date()) {
  const root = path13.resolve(ctx.cwd);
  return { root, paths: poolPaths(root), config: loadConfig(root), ctx, now };
}
function readOnlyCtx(pool, timeoutMs) {
  return { cwd: pool.root, timeoutMs, logFile: pool.ctx.logFile, abortSignal: pool.ctx.abortSignal };
}
function parseListXml2(xml) {
  const out = [];
  for (const m of xml.matchAll(/<entry\b[^>]*kind="dir"[^>]*>([\s\S]*?)<\/entry>/g)) {
    const name = /<name>([\s\S]*?)<\/name>/.exec(m[1])?.[1];
    const date = /<date>([\s\S]*?)<\/date>/.exec(m[1])?.[1];
    if (name) out.push({ name: unescape(name), date: date ?? "" });
  }
  return out;
}
function unescape(text) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function cacheFile(pool) {
  return path13.join(pool.paths.cache, "list-from.json");
}
var LIST_CACHE_VERSION = 2;
function listCacheKey(config) {
  return JSON.stringify([LIST_CACHE_VERSION, config.svnRoot, config.branches.listFrom, config.branches.pattern, config.aliases]);
}
function readCache(pool) {
  try {
    const value = JSON.parse(readFileSync3(cacheFile(pool), "utf8"));
    if (value.key !== listCacheKey(pool.config) || !Array.isArray(value.entries)) return void 0;
    return value;
  } catch {
    return void 0;
  }
}
function writeCache(pool, entries) {
  try {
    mkdirSync8(pool.paths.cache, { recursive: true });
    const value = { at: pool.now().toISOString(), key: listCacheKey(pool.config), entries };
    writeFileSync7(cacheFile(pool), `${JSON.stringify(value, null, 2)}
`, "utf8");
  } catch {
  }
}
async function listRemoteBranches(pool) {
  const dirs = pool.config.branches.listFrom;
  if (dirs.length === 0 || !existsSync7(path13.join(pool.root, "pool.toml"))) return { entries: [], cached: false };
  const cache = readCache(pool);
  if (cache && pool.now().getTime() - Date.parse(cache.at) < LIST_CACHE_MS) return { entries: cache.entries, cached: true };
  const ctx = readOnlyCtx(pool, LIST_TIMEOUT_MS);
  const entries = [];
  const suffix = pool.config.branches.pattern.split("{name}")[1] ?? "";
  try {
    for (const dir of dirs) {
      const result = await svn(ctx, ["ls", "--xml", `${pool.config.svnRoot}/${dir}`]);
      for (const item of parseListXml2(result.stdout)) {
        const branch2 = branchFromPath(pool.config, `${dir}/${item.name}${suffix}`);
        if (branch2) entries.push({ branch: branch2, date: item.date });
      }
    }
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    const message = error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error);
    if (cache) return { entries: cache.entries, cached: true, error: `\u8FDC\u7AEF\u5217\u4E0D\u51FA\uFF08${message}\uFF09\uFF0C\u7528 ${fmtTime(cache.at)} \u7684\u7F13\u5B58` };
    return { entries: [], cached: false, error: `\u8FDC\u7AEF\u5217\u4E0D\u51FA\uFF1A${message}` };
  }
  entries.sort((a, b) => b.date.localeCompare(a.date));
  writeCache(pool, entries);
  return { entries, cached: false };
}
function slotHint(view, now) {
  const parts = [];
  switch (view.state) {
    case "occupied":
      parts.push(`\u5DF2\u5360\u7528${describeLease(view.lease, now)}`);
      break;
    case "held":
      parts.push(`\u53D7\u4FDD\u62A4\uFF08${view.holds.map((h) => h.label ?? h.id).join("\u3001")}\uFF09`);
      if (view.lease) parts.push(`\u5DF2\u5360\u7528${describeLease(view.lease, now)}`);
      break;
    case "idle":
      parts.push("\u5C31\u7EEA");
      break;
    case "switching":
      parts.push("\u5207\u6362\u4E2D");
      break;
    case "retiring":
      parts.push("\u5220\u9664\u4E2D");
      break;
    case "interrupted":
      parts.push("\u4E2D\u65AD\u5F85\u6062\u590D");
      break;
  }
  return parts.join("\uFF0C");
}
function missHint(state, config, now) {
  const idle = state.slots.filter((s) => isIdle(s, now) && !s.op);
  if (idle.some((s) => !isProject(s, config))) return "\u9700\u5207\u6362\uFF08\u56DE\u6536\u7A7A\u95F2\u69FD\uFF09";
  if (idle.length > 0) return "\u9700\u5207\u6362\uFF08\u5C06\u6362\u51FA\u7A7A\u95F2\u5DE5\u7A0B\u69FD\uFF09";
  if (!hasSlotLimit(config) || state.slots.length < config.maxSlots) return "\u9700\u65B0\u5EFA\u69FD\u4F4D";
  return "\u6C60\u6EE1\uFF0C\u9700\u5148\u91CA\u653E";
}
function mergeCandidates(input) {
  const { views, state, config, recent, remote, remoteError, now } = input;
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  const push = (choice) => {
    if (!choice.value || seen.has(choice.value)) return;
    seen.add(choice.value);
    out.push(choice);
  };
  const miss = missHint(state, config, now);
  const known = new Set(remote.map((r) => r.branch));
  const unchecked = remoteError ? "\uFF08\u8FDC\u7AEF\u4E0D\u53EF\u8FBE\uFF0C\u672A\u6838\u5BF9\uFF09" : "";
  for (const view of views) if (view.branch) push({ value: view.branch, hint: slotHint(view, now) });
  for (const branch2 of config.projects) push({ value: branch2, hint: `\u5DE5\u7A0B\u6E05\u5355\uFF0C${miss}` });
  for (const branch2 of recent) {
    const gone = !remoteError && remote.length > 0 && config.branches.listFrom.length > 0 && !known.has(branch2) && !config.aliases[branch2];
    push({ value: branch2, hint: `\u6700\u8FD1\u4F7F\u7528\uFF0C${miss}${gone ? "\uFF08listFrom \u4E0B\u6CA1\u627E\u5230\uFF0C\u53EF\u80FD\u5DF2\u5220\u9664\uFF09" : unchecked}` });
  }
  const cutoff = now.getTime() - config.branches.recentDays * 864e5;
  const older = [];
  for (const item of remote) {
    const at = Date.parse(item.date);
    if (Number.isFinite(at) && at < cutoff) {
      older.push(item);
      continue;
    }
    push({ value: item.branch, hint: `${item.date ? `\u6700\u8FD1\u63D0\u4EA4 ${fmtTime(item.date)}\uFF0C` : ""}${miss}` });
  }
  for (const item of older) {
    push({ value: item.branch, hint: `${item.date ? `\u8F83\u65E9\u63D0\u4EA4 ${fmtTime(item.date)}\uFF0C` : "\u8F83\u65E9\u5206\u652F\uFF0C"}${miss}` });
  }
  return out;
}
async function candidates2(pool) {
  const now = pool.now();
  const state = readState(pool.paths);
  const views = poolView(pool, state).slots;
  const remote = await listRemoteBranches(pool);
  const choices = mergeCandidates({
    views,
    state,
    config: pool.config,
    recent: recentBranches(pool.paths, 20),
    remote: remote.entries,
    remoteError: remote.error,
    now
  });
  const lines = [`${choices.length} \u4E2A\u5019\u9009\u5206\u652F${remote.cached ? "\uFF08\u8FDC\u7AEF\u5217\u8868\u6765\u81EA\u7F13\u5B58\uFF09" : ""}`];
  if (remote.error) lines.push(remote.error);
  return { choices, detail: lines.join("\n") };
}
function occupiedChoices(state, now) {
  return state.slots.filter((s) => s.branch && leaseActive(s.lease, now)).map((s) => ({ value: s.branch, hint: `${s.id}\uFF0C${describeLease(s.lease, now)}` }));
}
function occupied2(pool) {
  const choices = occupiedChoices(readState(pool.paths), pool.now());
  return { choices, detail: choices.length ? `${choices.length} \u4E2A\u5206\u652F\u88AB\u5360\u7528` : "\u6CA1\u6709\u88AB\u5360\u7528\u7684\u5206\u652F" };
}
async function status2(pool, options = {}) {
  const now = pool.now();
  const state = readState(pool.paths);
  const view = poolView(pool, state);
  const deadline = Date.now() + STATUS_BUDGET_MS;
  const changes = /* @__PURE__ */ new Map();
  let skipped = 0;
  for (const slot of options.brief ? [] : view.slots) {
    const left = deadline - Date.now();
    if (left < 500 || slot.state === "switching" || slot.state === "retiring" || !existsSync7(path13.join(slot.path, ".svn"))) {
      if (left < 500) skipped += 1;
      changes.set(slot.id, null);
      continue;
    }
    try {
      const st = await svnStatus(readOnlyCtx(pool, left), slot.path, left);
      changes.set(slot.id, { versioned: st.versioned.length, unversioned: st.unversioned.length, problems: st.problems });
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      changes.set(slot.id, null);
    }
  }
  const lines = view.slots.map((v) => {
    const c = changes.get(v.id);
    const text = c ? c.versioned || c.unversioned ? `\uFF0C\u6539\u52A8 ${c.versioned} / \u672A\u7EB3\u7BA1 ${c.unversioned}` : "\uFF0C\u65E0\u6539\u52A8" : "";
    return `${describeSlot(v, now)}${text}
  \u5B9E\u9645\u76EE\u5F55\uFF1A${v.path}`;
  });
  const count = (s) => view.slots.filter((v) => v.state === s).length;
  const countLabel = typeof view.maxSlots === "number" && view.maxSlots > 0 ? `${view.slots.length}/${view.maxSlots}` : `${view.slots.length}`;
  const summary = `${countLabel} \u4E2A\u69FD\u4F4D\uFF1A\u5360\u7528 ${count("occupied")}\uFF0C\u7A7A\u95F2 ${count("idle")}${count("held") ? `\uFF0C\u4FDD\u62A4 ${count("held")}` : ""}${count("interrupted") ? `\uFF0C\u4E2D\u65AD ${count("interrupted")}` : ""}`;
  const unmounted = view.projects.filter((b) => !view.slots.some((v) => v.branch === b));
  if (unmounted.length) lines.push(`\u5DE5\u7A0B\u672A\u6302\u69FD\uFF1A${unmounted.join("\u3001")}\uFF08\u6253\u5F00\u65F6\u6309\u9700\u5206\u914D\uFF09`);
  if (skipped) lines.push(`${skipped} \u4E2A\u69FD\u4F4D\u8D85\u51FA\u7EDF\u8BA1\u65F6\u95F4\uFF0C\u672A\u8BFB\u6539\u52A8`);
  return {
    summary,
    detail: [summary, ...lines].join("\n"),
    pool: { ...view, slots: view.slots.map((v) => ({ ...v, changes: changes.get(v.id) ?? null })) }
  };
}

// src/slots_admin.ts
import { existsSync as existsSync8, lstatSync as lstatSync6, mkdirSync as mkdirSync9, realpathSync as realpathSync6, statSync as statSync4 } from "node:fs";
import path14 from "node:path";
function pathKey(p) {
  const norm = path14.resolve(p);
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}
function realKey(p) {
  try {
    return pathKey(realpathSync6(p));
  } catch {
    return pathKey(p);
  }
}
function disksFree(pool) {
  let activeByRoot = /* @__PURE__ */ new Map();
  let retiredByRoot = /* @__PURE__ */ new Map();
  try {
    const state = readState(pool.paths);
    const matchKey = (slotPath) => {
      const matched = rootOf(pool.config.storage, slotPath);
      return matched ? pathKey(matched.path) : void 0;
    };
    for (const s of state.slots) {
      const k = matchKey(s.path);
      if (k) activeByRoot.set(k, (activeByRoot.get(k) ?? 0) + 1);
    }
    for (const r of state.retired ?? []) {
      const k = matchKey(r.path);
      if (k) retiredByRoot.set(k, (retiredByRoot.get(k) ?? 0) + 1);
    }
  } catch {
    activeByRoot = /* @__PURE__ */ new Map();
    retiredByRoot = /* @__PURE__ */ new Map();
  }
  return pool.config.storage.roots.map((root) => {
    const k = pathKey(root.path);
    const activeSlots = activeByRoot.get(k) ?? 0;
    const retiredSlots = retiredByRoot.get(k) ?? 0;
    try {
      const info = inspectStorage(root.path);
      const totalGiB = Number(info.totalGiB.toFixed(1));
      const freeGiB = Number(info.freeGiB.toFixed(1));
      const usedGiB = Number(Math.max(0, info.usedGiB).toFixed(1));
      const availableGiB = Number(Math.max(0, info.freeGiB - root.minFreeGiB).toFixed(1));
      const usedPercent = info.totalGiB > 0 ? Number((info.usedGiB / info.totalGiB * 100).toFixed(1)) : 0;
      return {
        root: root.path,
        minFreeGiB: root.minFreeGiB,
        totalGiB,
        usedGiB,
        freeGiB,
        availableGiB,
        usedPercent,
        activeSlots,
        retiredSlots
      };
    } catch (error) {
      return {
        root: root.path,
        minFreeGiB: root.minFreeGiB,
        totalGiB: null,
        usedGiB: null,
        freeGiB: null,
        availableGiB: null,
        usedPercent: null,
        activeSlots,
        retiredSlots,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
}
async function addSlot(pool) {
  return mutate(pool.paths, (state) => {
    const id = nextSlotId(state, pool.config.storage.roots.map((r) => r.path));
    if (hasSlotLimit(pool.config) && state.slots.length >= pool.config.maxSlots) {
      throw new Error(`\u5DF2\u8FBE maxSlots=${pool.config.maxSlots}\uFF0C\u4E0D\u80FD\u65B0\u589E\u69FD\u4F4D\uFF1B\u53EF\u5148\u5254\u9664\u69FD\u4F4D\uFF0C\u6216\u79FB\u9664/\u8C03\u9AD8 pool.toml \u7684 maxSlots`);
    }
    const wc = selectSlotPath(pool.paths, state, id, pool.config.storage);
    const slot = { id, path: wc, branch: "", url: "", phase: "ready", variables: {} };
    state.slots.push(slot);
    return `${id} \u843D\u70B9 ${wc}\uFF08\u7A7A\u95F2\uFF0C\u5F85\u7EF4\u62A4\u5DE5\u5177\u5BF9\u9F50\u5206\u652F\uFF09`;
  });
}
async function removeSlot(pool, slotId) {
  return mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`\u69FD\u4F4D ${slotId} \u4E0D\u5B58\u5728`);
    if (slot.op) throw new Error(`\u69FD\u4F4D ${slotId} \u6B63\u5728\u88AB\u53E6\u4E00\u4E2A\u4EFB\u52A1\u5904\u7406`);
    if (isHeld(slot)) throw new Error(`\u69FD\u4F4D ${slotId} \u53D7\u4FDD\u62A4\uFF0C\u4E0D\u80FD\u5254\u9664`);
    if (slot.copy) throw new Error(`\u69FD\u4F4D ${slotId} \u662F\u4EFB\u52A1\u526F\u672C\uFF0C\u8BF7\u5148\u7ED3\u675F\u4EFB\u52A1`);
    if (leaseActive(slot.lease, pool.now())) throw new Error(`\u69FD\u4F4D ${slotId} \u88AB\u5360\u7528\uFF0C\u8BF7\u5148\u6536\u5DE5\u91CA\u653E\u79DF\u7EA6`);
    const wc = slotDir(pool.paths, slot);
    const link = slot.branch ? slotLink(pool.paths, slot) : null;
    if (link) {
      if (linkExists(link) && samePath(linkTarget(link), wc)) {
        try {
          removeLink(link);
        } catch {
        }
      }
    }
    state.slots = state.slots.filter((s) => s.id !== slotId);
    if (!existsSync8(wc)) {
      return `\u5DF2\u79FB\u9664\u7A7A\u69FD ${slotId}\uFF08\u7269\u7406\u76EE\u5F55 ${wc} \u5C1A\u672A\u521B\u5EFA\uFF0C\u65E0\u6587\u4EF6\u6B8B\u7559\uFF09`;
    }
    const retired = {
      id: slot.id,
      path: wc,
      branch: slot.branch || "",
      removedAt: pool.now().toISOString(),
      status: "kept",
      ...slot.vhdx ? { vhdx: { ...slot.vhdx } } : {}
    };
    state.retired = [...state.retired ?? [], retired];
    return `\u5DF2\u6807\u8BB0\u5220\u9664\u5E76\u5C06 ${slotId} \u5254\u9664\u51FA\u6C60\uFF08\u539F\u76EE\u5F55 ${wc} \u4FDD\u7559\u4E0D\u52A8\uFF0C\u4E0D\u518D\u7531\u6C60\u7BA1\u7406\uFF09`;
  });
}
async function restoreRetiredSlot(pool, slotId) {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) throw new Error(`\u5DF2\u5254\u9664\u6E05\u5355\u91CC\u6CA1\u6709\u69FD\u4F4D ${slotId}`);
    if (entry.status === "purging" && pidAlive(entry.purgePid)) {
      throw new Error(`\u69FD\u4F4D ${slotId} \u6B63\u5728\u540E\u53F0\u5F7B\u5E95\u5220\u9664\uFF0C\u65E0\u6CD5\u6062\u590D`);
    }
    if (entry.status === "failed") {
      throw new Error(`\u69FD\u4F4D ${slotId} \u5DF2\u5F00\u59CB\u90E8\u5206\u6E05\u7406\uFF0C\u76EE\u5F55\u53EF\u80FD\u5DF2\u4E0D\u5B8C\u6574\uFF0C\u4E0D\u80FD\u76F4\u63A5\u6062\u590D\u56DE\u6C60`);
    }
    if (!existsSync8(entry.path)) {
      throw new Error(`\u76EE\u5F55 ${entry.path} \u5DF2\u4E0D\u5B58\u5728\uFF0C\u65E0\u6CD5\u6062\u590D`);
    }
    if (hasSlotLimit(pool.config) && state.slots.length >= pool.config.maxSlots) {
      throw new Error(`\u5F53\u524D\u6D3B\u8DC3\u69FD\u4F4D\u5DF2\u8FBE maxSlots=${pool.config.maxSlots}\uFF0C\u8BF7\u5148\u817E\u51FA\u540D\u989D\u518D\u6062\u590D`);
    }
    state.retired = list.filter((r) => r.id !== slotId);
    if (state.retired.length === 0) delete state.retired;
    const restored = {
      id: entry.id,
      path: entry.path,
      branch: entry.branch || "",
      url: "",
      phase: "ready",
      variables: {},
      ...entry.vhdx ? { vhdx: { ...entry.vhdx } } : {}
    };
    state.slots.push(restored);
    return `\u5DF2\u5C06 ${slotId}\uFF08${entry.path}\uFF09\u6062\u590D\u56DE\u6C60`;
  });
}
async function forgetRetiredSlot(pool, slotId) {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) throw new Error(`\u5DF2\u5254\u9664\u6E05\u5355\u91CC\u6CA1\u6709\u69FD\u4F4D ${slotId}`);
    if (entry.status === "purging" && pidAlive(entry.purgePid)) {
      throw new Error(`\u69FD\u4F4D ${slotId} \u6B63\u5728\u540E\u53F0\u5F7B\u5E95\u5220\u9664\uFF0C\u8BF7\u5148\u53D6\u6D88\u4EFB\u52A1\u518D\u79FB\u51FA\u6E05\u5355`);
    }
    state.retired = list.filter((r) => r.id !== slotId);
    if (state.retired.length === 0) delete state.retired;
    return `\u5DF2\u5C06 ${slotId} \u79FB\u51FA\u5F85\u5220\u6E05\u5355\uFF0C\u7269\u7406\u76EE\u5F55 ${entry.path} \u4FDD\u7559\u7531\u4F60\u81EA\u884C\u7BA1\u7406`;
  });
}
function assertSafePurgePath(pool, slotId, targetPath) {
  const normalized = path14.normalize(targetPath);
  if (!path14.isAbsolute(normalized) || path14.basename(normalized) !== slotId) {
    throw new Error(`\u5F85\u6E05\u7406\u8DEF\u5F84\u4E0D\u5408\u6CD5\uFF1A${targetPath}`);
  }
  const parsedRoot = path14.parse(path14.resolve(normalized)).root;
  if (pathKey(normalized) === pathKey(parsedRoot) || pathKey(normalized) === pathKey(pool.root)) {
    throw new Error(`\u62D2\u7EDD\u6E05\u7406\u6839\u76EE\u5F55\u6216\u6C60\u5B9A\u4E49\u76EE\u5F55\uFF1A${targetPath}`);
  }
  const parent = path14.dirname(normalized);
  const matched = pool.config.storage.roots.some((r) => pathKey(r.path) === pathKey(parent) || realKey(r.path) === realKey(parent));
  if (!matched) {
    throw new Error(`\u8DEF\u5F84 ${targetPath} \u4E0D\u5728\u6C60\u914D\u7F6E [storage].roots \u8303\u56F4\u5185\uFF0C\u62D2\u7EDD\u5220\u9664`);
  }
  if (existsSync8(normalized)) {
    const st = lstatSync6(normalized);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`\u76EE\u6807 ${targetPath} \u4E0D\u662F\u666E\u901A\u5B9E\u4F53\u76EE\u5F55\uFF0C\u62D2\u7EDD\u5220\u9664`);
    }
  }
  return normalized;
}
async function beginPurgeRetired(pool, slotId, ownerPid) {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) throw new Error(`\u69FD\u4F4D ${slotId} \u4E0D\u5728\u5DF2\u5254\u9664\u6E05\u5355\u91CC\uFF0C\u8BF7\u5148\u6267\u884C\u300C\u5254\u9664\u51FA\u6C60\u300D\u6807\u8BB0\u5220\u9664`);
    if (entry.status === "purging" && pidAlive(entry.purgePid)) {
      throw new Error(`\u69FD\u4F4D ${slotId} \u6B63\u5728\u540E\u53F0\u6E05\u7406\u4E2D\uFF08PID ${entry.purgePid}\uFF09\uFF0C\u8BF7\u52FF\u91CD\u590D\u542F\u52A8`);
    }
    const safePath = assertSafePurgePath(pool, slotId, entry.path);
    entry.status = "purging";
    entry.purgePid = ownerPid;
    delete entry.lastError;
    return { id: entry.id, path: safePath, branch: entry.branch || "", vhdx: entry.vhdx ? { ...entry.vhdx } : null };
  });
}
async function bindSlotVhdx(pool, slotId, meta) {
  return mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`\u69FD\u4F4D ${slotId} \u4E0D\u5B58\u5728`);
    if (meta === null) {
      delete slot.vhdx;
      return `\u69FD\u4F4D ${slotId} \u5DF2\u6E05\u9664 VHDX \u5B50\u76D8\u7ED1\u5B9A`;
    }
    if (!meta.base.trim() || !meta.child.trim() || !meta.vhdxPath.trim()) {
      throw new Error("VHDX \u5143\u4FE1\u606F\u7F3A\u5C11 base / child / vhdxPath");
    }
    if (!Number.isInteger(meta.blockSizeMB) || meta.blockSizeMB < 1 || meta.blockSizeMB > 256) {
      throw new Error(`VHDX blockSizeMB \u4E0D\u5408\u6CD5\uFF1A${meta.blockSizeMB}`);
    }
    slot.vhdx = {
      base: meta.base.trim(),
      child: meta.child.trim(),
      vhdxPath: meta.vhdxPath.trim(),
      blockSizeMB: meta.blockSizeMB
    };
    return `\u69FD\u4F4D ${slotId} \u5DF2\u7ED1\u5B9A VHDX \u5B50\u76D8 ${slot.vhdx.base}/${slot.vhdx.child}\uFF08${slot.vhdx.blockSizeMB}MB\uFF09`;
  });
}
function isUnderDir(filePath, dirPath) {
  const rel = path14.relative(path14.resolve(dirPath), path14.resolve(filePath));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path14.sep}`) && !path14.isAbsolute(rel);
}
async function setVhdxConfig(pool, next) {
  const release2 = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const state = readState(pool.paths);
    const bound = [
      ...state.slots.filter((s) => s.vhdx).map((s) => ({ id: s.id, vhdxPath: s.vhdx.vhdxPath })),
      ...(state.retired ?? []).filter((r) => r.vhdx).map((r) => ({ id: r.id, vhdxPath: r.vhdx.vhdxPath }))
    ];
    if (next === null) {
      if (bound.length > 0) {
        throw new Error(`\u4ECD\u6709 ${bound.length} \u4E2A\u69FD\u4F4D\u7ED1\u5B9A\u5728\u5DEE\u5206 VHDX \u4E0A\uFF08${bound.map((b) => b.id).join("\u3001")}\uFF09\uFF0C\u8BF7\u5148\u8F6C\u56DE\u7269\u7406\u76EE\u5F55\u6216\u6E05\u7406\u540E\u518D\u5173\u95ED [vhdx]`);
      }
      pool.config = saveVhdxConfig(pool.root, null);
      return "\u5DF2\u5173\u95ED\u5DE5\u7A0B\u6C60 [vhdx] \u914D\u7F6E\uFF08\u78C1\u76D8\u4E0A\u5DF2\u6709\u6BCD\u76D8\u6587\u4EF6\u4FDD\u7559\u4E0D\u52A8\uFF09";
    }
    const deduped = [];
    const seen = /* @__PURE__ */ new Set();
    for (const raw of next.storeRoots) {
      const trimmed = String(raw || "").trim();
      if (!trimmed) continue;
      if (!path14.isAbsolute(trimmed) || process.platform === "win32" && !/^[a-z]:[\\/]/i.test(trimmed)) {
        throw new Error(`\u6BCD\u76D8\u76EE\u5F55\u5E94\u4E3A\u672C\u673A\u7EDD\u5BF9\u8DEF\u5F84\uFF1A${trimmed}`);
      }
      const norm = path14.normalize(trimmed).replace(/[\\/]+$/, "");
      const k = pathKey(norm);
      if (!seen.has(k)) {
        seen.add(k);
        deduped.push(norm);
      }
    }
    if (deduped.length === 0) {
      throw new Error("\u81F3\u5C11\u9700\u8981\u914D\u7F6E\u4E00\u4E2A VHDX \u6BCD\u76D8\u76EE\u5F55");
    }
    const prevRoots = current.vhdx?.storeRoots ?? (current.vhdx ? [current.vhdx.storeRoot] : []);
    for (const prev of prevRoots) {
      const stillPresent = deduped.some((r) => pathKey(r) === pathKey(prev));
      if (!stillPresent) {
        const using = bound.filter((b) => isUnderDir(b.vhdxPath, prev));
        if (using.length > 0) {
          throw new Error(`\u6BCD\u76D8\u76EE\u5F55 ${prev} \u4E0B\u4ECD\u6709\u69FD\u4F4D\u7ED1\u5B9A\uFF08${using.map((b) => b.id).join("\u3001")}\uFF09\uFF0C\u4E0D\u80FD\u79FB\u9664`);
        }
      }
    }
    if (next.createDirs !== false) {
      for (const dir of deduped) {
        ensureStorageDir(dir, true);
      }
    }
    const cfg = {
      storeRoot: deduped[0],
      storeRoots: deduped,
      baseBlockSizeMB: next.baseBlockSizeMB ?? current.vhdx?.baseBlockSizeMB ?? 4,
      childBlockSizeMB: next.childBlockSizeMB ?? current.vhdx?.childBlockSizeMB ?? 1,
      defaultBaseSizeGB: next.defaultBaseSizeGB ?? current.vhdx?.defaultBaseSizeGB ?? 1400,
      maintRoot: path14.join(deduped[0], ".maint")
    };
    pool.config = saveVhdxConfig(pool.root, cfg);
    return `\u5DF2\u66F4\u65B0 [vhdx] \u914D\u7F6E\uFF08${deduped.length} \u4E2A\u6BCD\u76D8\u76EE\u5F55\uFF0C\u6BCD\u76D8\u5757 ${cfg.baseBlockSizeMB}MB\uFF0C\u5B50\u76D8\u5757 ${cfg.childBlockSizeMB}MB\uFF0C\u9ED8\u8BA4\u4E0A\u9650 ${cfg.defaultBaseSizeGB} GiB\uFF09`;
  } finally {
    release2();
  }
}
async function finishPurgeRetired(pool, slotId, ok, errorMessage) {
  return mutate(pool.paths, (state) => {
    const list = state.retired ?? [];
    const entry = list.find((r) => r.id === slotId);
    if (!entry) return `\u69FD\u4F4D ${slotId} \u5DF2\u4E0D\u5728\u5F85\u5220\u6E05\u5355`;
    if (ok) {
      state.retired = list.filter((r) => r.id !== slotId);
      if (state.retired.length === 0) delete state.retired;
      return `\u5DF2\u5F7B\u5E95\u5220\u9664 ${slotId}\uFF08${entry.path}\uFF09\u5E76\u79FB\u51FA\u6E05\u5355`;
    }
    entry.status = "failed";
    delete entry.purgePid;
    entry.lastError = (errorMessage || "\u6E05\u7406\u672A\u5B8C\u6210\uFF0C\u53EF\u7A0D\u540E\u7EE7\u7EED\u6E05\u7406").slice(0, 500);
    return `\u69FD\u4F4D ${slotId} \u6E05\u7406\u672A\u5B8C\u5168\u7ED3\u675F\uFF1A${entry.lastError}`;
  });
}
async function editSlotVariables(pool, slotId, vars) {
  for (const [key2, value] of Object.entries(vars)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key2)) throw new Error(`\u53D8\u91CF\u540D\u4E0D\u5408\u6CD5\uFF1A${key2}\uFF08\u987B\u4E3A\u5C0F\u5199\u5B57\u6BCD\u3001\u6570\u5B57\u3001\u4E0B\u5212\u7EBF\uFF0C\u4E14\u4EE5\u5B57\u6BCD\u5F00\u5934\uFF09`);
    if (typeof value !== "string" || /[\r\n\x00-\x1f]/.test(value) || value.length > 512) {
      throw new Error(`\u53D8\u91CF ${key2} \u7684\u503C\u987B\u4E3A\u5355\u884C\u5B57\u7B26\u4E32\uFF0C\u6700\u957F 512 \u5B57\u7B26`);
    }
  }
  return mutate(pool.paths, (state) => {
    const slot = state.slots.find((s) => s.id === slotId);
    if (!slot) throw new Error(`\u69FD\u4F4D ${slotId} \u4E0D\u5B58\u5728`);
    slot.variables = { ...vars };
    return `\u69FD\u4F4D ${slotId} \u53D8\u91CF\u5DF2\u66F4\u65B0\uFF08${Object.keys(vars).length} \u9879\uFF09`;
  });
}
function containsPath(parent, child) {
  const rel = path14.relative(pathKey(parent), pathKey(child));
  return rel === "" || rel !== ".." && !rel.startsWith(`..${path14.sep}`) && !path14.isAbsolute(rel);
}
function normalizeStorageInput(rawPath, rawMinFree, fallbackMinFree) {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("\u5B58\u50A8\u76EE\u5F55\u8DEF\u5F84\u4E0D\u80FD\u4E3A\u7A7A");
  if (/[\u0000-\u001f]/.test(trimmed)) throw new Error(`\u5B58\u50A8\u76EE\u5F55\u8DEF\u5F84\u542B\u975E\u6CD5\u63A7\u5236\u5B57\u7B26\uFF1A${trimmed}`);
  if (!path14.isAbsolute(trimmed) || process.platform === "win32" && !/^[a-z]:[\\/]/i.test(trimmed)) {
    throw new Error(`\u5B58\u50A8\u76EE\u5F55\u5FC5\u987B\u4E3A\u672C\u673A\u7EDD\u5BF9\u8DEF\u5F84\uFF1A${trimmed}`);
  }
  const resolved = path14.resolve(trimmed);
  const driveRoot = path14.parse(resolved).root;
  if (pathKey(resolved) === pathKey(driveRoot)) {
    throw new Error(`\u4E0D\u80FD\u76F4\u63A5\u4F7F\u7528\u78C1\u76D8\u6839\u76EE\u5F55\u4F5C\u4E3A\u5B58\u50A8\u76EE\u5F55\uFF1A${trimmed}`);
  }
  const cleaned = path14.normalize(trimmed).replace(/[\\/]+$/, "");
  const minFreeGiB = rawMinFree === void 0 ? fallbackMinFree : rawMinFree;
  if (!Number.isInteger(minFreeGiB) || minFreeGiB < 0) {
    throw new Error("\u5B89\u5168\u4E0B\u9650\uFF08minFreeGiB\uFF09\u5FC5\u987B\u4E3A\u4E0D\u5C0F\u4E8E 0 \u7684\u6574\u6570");
  }
  return { path: cleaned, minFreeGiB };
}
function assertNoStorageOverlap(poolRoot, candidate, others) {
  if (containsPath(poolRoot, candidate) || containsPath(candidate, poolRoot)) {
    throw new Error(`\u5B58\u50A8\u76EE\u5F55 ${candidate} \u4E0D\u80FD\u4E0E\u6C60\u5B9A\u4E49\u76EE\u5F55 ${poolRoot} \u91CD\u53E0`);
  }
  for (const other of others) {
    if (pathKey(other.path) === pathKey(candidate) || realKey(other.path) === realKey(candidate) || containsPath(other.path, candidate) || containsPath(candidate, other.path)) {
      throw new Error(`\u5B58\u50A8\u76EE\u5F55 ${candidate} \u4E0E\u5DF2\u6709\u76EE\u5F55 ${other.path} \u91CD\u590D\u6216\u5B58\u5728\u7236\u5B50\u5D4C\u5957`);
    }
  }
}
function ensureStorageDir(dir, createDir) {
  if (existsSync8(dir)) {
    if (!statSync4(dir).isDirectory()) throw new Error(`\u8DEF\u5F84\u5DF2\u5B58\u5728\u4F46\u4E0D\u662F\u76EE\u5F55\uFF1A${dir}`);
    return;
  }
  if (!createDir) return;
  const driveRoot = path14.parse(path14.resolve(dir)).root;
  if (!existsSync8(driveRoot)) {
    throw new Error(`\u78C1\u76D8 ${driveRoot} \u4E0D\u5B58\u5728\u6216\u672A\u6302\u8F7D\uFF0C\u65E0\u6CD5\u521B\u5EFA\u76EE\u5F55 ${dir}`);
  }
  mkdirSync9(dir, { recursive: true });
}
function countSlotsUnderRoot(state, storage, targetRoot) {
  const k = pathKey(targetRoot);
  const rk = realKey(targetRoot);
  const belongs = (slotPath) => {
    const matched = rootOf(storage, slotPath);
    if (matched) return pathKey(matched.path) === k || realKey(matched.path) === rk;
    const parent = path14.dirname(slotPath);
    return pathKey(parent) === k || realKey(parent) === rk;
  };
  let active = 0;
  let retired = 0;
  for (const s of state.slots) if (belongs(s.path)) active += 1;
  for (const r of state.retired ?? []) if (belongs(r.path)) retired += 1;
  return { active, retired };
}
async function addStorageRoot(pool, rawPath, minFreeGiB, createDir = true) {
  const release2 = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const entry = normalizeStorageInput(rawPath, minFreeGiB, current.storage.minFreeGiB);
    assertNoStorageOverlap(pool.root, entry.path, current.storage.roots);
    ensureStorageDir(entry.path, createDir);
    const nextRoots = [...current.storage.roots, entry];
    pool.config = saveStorageConfig(pool.root, nextRoots, current.storage.minFreeGiB);
    return `\u5DF2\u6DFB\u52A0\u5B58\u50A8\u76EE\u5F55 ${entry.path}\uFF08\u4E0B\u9650 ${entry.minFreeGiB} GiB\uFF09`;
  } finally {
    release2();
  }
}
async function updateStorageRoot(pool, oldPath, newPath, minFreeGiB, createDir = true) {
  const release2 = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const oldKey = pathKey(oldPath);
    const index = current.storage.roots.findIndex((r) => pathKey(r.path) === oldKey || realKey(r.path) === realKey(oldPath));
    if (index < 0) throw new Error(`\u627E\u4E0D\u5230\u8981\u4FEE\u6539\u7684\u5B58\u50A8\u76EE\u5F55\uFF1A${oldPath}`);
    const prev = current.storage.roots[index];
    const next = normalizeStorageInput(newPath, minFreeGiB, prev.minFreeGiB);
    const others = current.storage.roots.filter((_, i) => i !== index);
    assertNoStorageOverlap(pool.root, next.path, others);
    const pathChanged = pathKey(prev.path) !== pathKey(next.path);
    if (pathChanged) {
      const state = readState(pool.paths);
      const usage2 = countSlotsUnderRoot(state, current.storage, prev.path);
      if (usage2.active > 0 || usage2.retired > 0) {
        const parts = [
          usage2.active ? `${usage2.active} \u4E2A\u6D3B\u8DC3\u69FD\u4F4D` : "",
          usage2.retired ? `${usage2.retired} \u4E2A\u5DF2\u5254\u9664\u69FD\u4F4D` : ""
        ].filter(Boolean).join("\u3001");
        throw new Error(`\u5B58\u50A8\u76EE\u5F55 ${prev.path} \u4E0B\u4ECD\u6709 ${parts}\uFF0C\u4FEE\u6539\u8DEF\u5F84\u4E0D\u4F1A\u81EA\u52A8\u642C\u8FC1\u7269\u7406\u6587\u4EF6\uFF1B\u53EF\u4EC5\u8C03\u6574\u5B89\u5168\u4E0B\u9650\uFF0C\u6216\u5148\u5904\u7406\u8FD9\u4E9B\u69FD\u4F4D\u540E\u518D\u6539\u8DEF\u5F84`);
      }
      ensureStorageDir(next.path, createDir);
    }
    const nextRoots = current.storage.roots.map((r, i) => i === index ? next : r);
    pool.config = saveStorageConfig(pool.root, nextRoots, current.storage.minFreeGiB);
    return pathChanged ? `\u5DF2\u66F4\u65B0\u5B58\u50A8\u76EE\u5F55\uFF1A${prev.path} \u2192 ${next.path}\uFF08\u4E0B\u9650 ${next.minFreeGiB} GiB\uFF09` : `\u5DF2\u66F4\u65B0 ${next.path} \u7684\u5B89\u5168\u4E0B\u9650\u4E3A ${next.minFreeGiB} GiB`;
  } finally {
    release2();
  }
}
async function removeStorageRoot(pool, targetPath) {
  const release2 = await acquireLock(pool.paths.lock);
  try {
    const current = loadConfig(pool.root);
    const targetKey = pathKey(targetPath);
    const index = current.storage.roots.findIndex((r) => pathKey(r.path) === targetKey || realKey(r.path) === realKey(targetPath));
    if (index < 0) throw new Error(`\u627E\u4E0D\u5230\u8981\u79FB\u9664\u7684\u5B58\u50A8\u76EE\u5F55\uFF1A${targetPath}`);
    if (current.storage.roots.length <= 1) {
      throw new Error("\u5DE5\u7A0B\u6C60\u81F3\u5C11\u9700\u8981\u4FDD\u7559\u4E00\u4E2A\u5B58\u50A8\u76EE\u5F55\uFF1B\u8BF7\u5148\u6DFB\u52A0\u65B0\u7684\u5B58\u50A8\u76EE\u5F55\uFF0C\u518D\u79FB\u9664\u6B64\u9879");
    }
    const target = current.storage.roots[index];
    const state = readState(pool.paths);
    const usage2 = countSlotsUnderRoot(state, current.storage, target.path);
    if (usage2.active > 0 || usage2.retired > 0) {
      const parts = [
        usage2.active ? `${usage2.active} \u4E2A\u6D3B\u8DC3\u69FD\u4F4D` : "",
        usage2.retired ? `${usage2.retired} \u4E2A\u5DF2\u5254\u9664\u69FD\u4F4D` : ""
      ].filter(Boolean).join("\u3001");
      throw new Error(`\u5B58\u50A8\u76EE\u5F55 ${target.path} \u4E0B\u4ECD\u6709 ${parts}\uFF0C\u4E0D\u80FD\u79FB\u9664\uFF1B\u8BF7\u5148\u5254\u9664\u5E76\u6E05\u7406\u6216\u79FB\u51FA\u6E05\u5355\u540E\u518D\u79FB\u9664`);
    }
    const nextRoots = current.storage.roots.filter((_, i) => i !== index);
    pool.config = saveStorageConfig(pool.root, nextRoots, current.storage.minFreeGiB);
    return `\u5DF2\u4ECE\u914D\u7F6E\u79FB\u9664\u5B58\u50A8\u76EE\u5F55 ${target.path}\uFF08\u78C1\u76D8\u7269\u7406\u76EE\u5F55\u4FDD\u7559\u4E0D\u52A8\uFF09`;
  } finally {
    release2();
  }
}
function assertSlotId(id) {
  if (!/^s\d{2,3}$/.test(id)) throw new Error(`\u69FD\u4F4D\u7F16\u53F7\u4E0D\u5408\u6CD5\uFF1A${id}`);
}
function parseVars(raw) {
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("--vars \u987B\u4E3A JSON \u5BF9\u8C61\u5B57\u7B26\u4E32");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--vars \u987B\u4E3A JSON \u5BF9\u8C61\u5B57\u7B26\u4E32");
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== "string") throw new Error(`\u53D8\u91CF ${k} \u7684\u503C\u987B\u4E3A\u5B57\u7B26\u4E32`);
    out[k] = v;
  }
  return out;
}

// src/index.ts
var byId = new Map(manifest.tools.map((t) => [t.id, t]));
async function run(toolId, rawParams, ctx) {
  const tool = byId.get(toolId);
  if (!tool) throw new UsageError(`workingCopyPool \u6CA1\u6709\u5DE5\u5177: ${toolId}`);
  const { params, errors } = validateToolParams(tool, rawParams);
  if (errors.length > 0) throw new UsageError(errors.join("; "));
  if (typeof params.branch === "string" && !isBranchName(params.branch)) throw new UsageError(`\u5206\u652F\u540D\u4E0D\u5408\u6CD5\uFF1A${params.branch}`);
  const copy = typeof params.copy === "string" ? params.copy : void 0;
  if (copy !== void 0 && (!validCopy(copy) || typeof params.branch !== "string")) throw new UsageError("--copy \u9700\u8981\u5408\u6CD5\u7684\u4EFB\u52A1\u526F\u672C ID \u548C\u5206\u652F");
  if (params.revision !== void 0 && (!Number.isSafeInteger(params.revision) || Number(params.revision) < 1)) throw new UsageError("SVN \u7248\u672C\u53F7\u5FC5\u987B\u662F\u6B63\u6574\u6570");
  if (typeof params.ttl === "string" && params.ttl.trim() && params.ttl.trim() !== "forever" && !isTtl(params.ttl.trim())) {
    throw new UsageError(`ttl \u4E0D\u5408\u6CD5\uFF1A${params.ttl}`);
  }
  if (toolId === "hold" || toolId === "unhold") checkHoldId(params.holdId);
  if (toolId === "hold" && !path15.isAbsolute(String(params.expectedPath))) throw new UsageError(`expectedPath \u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84\uFF1A${params.expectedPath}`);
  if (toolId === "unhold" && params.confirmClosed !== true) throw new UsageError("\u89E3\u9664\u4FDD\u62A4\u524D\u987B\u786E\u8BA4\u7528\u5230\u8BE5\u5DE5\u4F5C\u526F\u672C\u7684\u5E94\u7528\u5DF2\u5173\u95ED\uFF08--confirm-closed\uFF09");
  if (ctx.dryRun) return { detail: dryRun(tool.displayName, toolId, params, ctx), code: 0 };
  switch (toolId) {
    case "candidates": {
      const result = await candidates2(peekPool(ctx));
      return { detail: result.detail, code: 0, choices: result.choices };
    }
    case "occupied": {
      const result = occupied2(peekPool(ctx));
      return { detail: result.detail, code: 0, choices: result.choices };
    }
    case "status": {
      if (params.reconcile === true) {
        const pool = openPool(ctx);
        const notes = await reconcile(pool);
        const result2 = await status2(pool, { brief: params.brief === true });
        const detail = notes.length ? `${result2.detail}
\u6821\u6B63\uFF1A${notes.join("\uFF1B")}` : result2.detail;
        return { detail, code: 0, summary: result2.summary, pool: result2.pool };
      }
      const result = await status2(peekPool(ctx), { brief: params.brief === true });
      return { detail: result.detail, code: 0, summary: result.summary, pool: result.pool };
    }
    case "plan": {
      const placement = await planPlacement(peekPool(ctx), {
        branch: String(params.branch),
        revision: params.revision === void 0 ? void 0 : Number(params.revision),
        copy: copy ?? (params.purpose === "copy" ? "new-copy" : void 0),
        preserveProjects: params.purpose === "maintain"
      });
      return { detail: placement.selected ? `\u62DF\u4F7F\u7528 ${placement.selected.slot}` : placement.reason ?? "\u69FD\u4F4D\u4E0D\u591F\uFF0C\u6CA1\u6709\u53EF\u7528\u69FD\u4F4D", code: 0, placement };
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
      const label = typeof params.label === "string" && params.label.trim() ? params.label.trim().slice(0, 200) : void 0;
      const ownerPid = typeof params.ownerPid === "number" ? params.ownerPid : void 0;
      const ttl = typeof params.ttl === "string" && params.ttl.trim() ? params.ttl.trim() : void 0;
      const rawMode = typeof params.mode === "string" && params.mode.trim() ? params.mode.trim() : void 0;
      if (rawMode !== void 0 && rawMode !== "exclusive" && rawMode !== "attach") {
        throw new UsageError(`\u4FDD\u62A4\u6A21\u5F0F mode \u4EC5\u652F\u6301 exclusive \u6216 attach\uFF1A${rawMode}`);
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
      const linkName = typeof params.linkName === "string" ? params.linkName : void 0;
      const result = await setSlotLink(pool, String(params.branch), linkName, copy);
      return { detail: result.detail, code: 0, summary: result.detail, pool: poolView(pool, readState(pool.paths)) };
    }
    case "gc":
      return runGc(ctx);
    case "disk-free": {
      const disks = disksFree(openPool(ctx));
      return {
        detail: disks.map((d) => d.freeGiB === null ? `${d.root}\uFF1A\u4E0D\u53EF\u8BBF\u95EE\uFF0C\u4E0B\u9650 ${d.minFreeGiB} GiB${d.error ? `\uFF08${d.error}\uFF09` : ""}` : `${d.root}\uFF1A\u603B ${d.totalGiB} GiB\uFF0C\u5DF2\u7528 ${d.usedGiB} GiB\uFF08${d.usedPercent}%\uFF09\uFF0C\u5269\u4F59 ${d.freeGiB} GiB\uFF0C\u4E0B\u9650 ${d.minFreeGiB} GiB\uFF08\u6D3B\u8DC3 ${d.activeSlots} \u69FD${d.retiredSlots ? `\uFF0C\u5DF2\u5254\u9664 ${d.retiredSlots} \u69FD` : ""}\uFF09`).join("\n"),
        code: 0,
        disks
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
      const summary = toolId === "slot-add" ? await addSlot(pool) : toolId === "slot-remove" ? await removeSlot(pool, slot) : toolId === "slot-restore" ? await restoreRetiredSlot(pool, slot) : toolId === "slot-forget" ? await forgetRetiredSlot(pool, slot) : await editSlotVariables(pool, slot, parseVars(typeof params.vars === "string" ? params.vars : ""));
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "slot-bind-vhdx": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      assertSlotId(slot);
      const summary = params.clear === true ? await bindSlotVhdx(pool, slot, null) : await bindSlotVhdx(pool, slot, {
        base: String(params.base ?? ""),
        child: String(params.child ?? ""),
        vhdxPath: String(params.vhdxPath ?? ""),
        blockSizeMB: Number(params.blockSizeMb ?? 1)
      });
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "slot-purge-begin": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      assertSlotId(slot);
      const ownerPid = typeof params.ownerPid === "number" ? params.ownerPid : process.pid;
      const target = await beginPurgeRetired(pool, slot, ownerPid);
      const summary = `\u5DF2\u9501\u5B9A ${target.id} \u8FDB\u5165\u540E\u53F0\u6E05\u7406\uFF1A${target.path}`;
      return { detail: summary, code: 0, summary, target, pool: poolView(pool, readState(pool.paths)) };
    }
    case "slot-purge-finish": {
      const pool = openPool(ctx);
      const slot = String(params.slot ?? "");
      assertSlotId(slot);
      const ok = params.ok === true;
      const err = typeof params.error === "string" ? params.error : void 0;
      const summary = await finishPurgeRetired(pool, slot, ok, err);
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "vhdx-config-set": {
      const pool = openPool(ctx);
      if (params.clear === true) {
        const summary2 = await setVhdxConfig(pool, null);
        return { detail: summary2, code: 0, summary: summary2, pool: poolView(pool, readState(pool.paths)) };
      }
      const rawRoots = typeof params.storeRoots === "string" ? params.storeRoots : "[]";
      let storeRoots;
      try {
        const parsed = JSON.parse(rawRoots);
        if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
          throw new Error("\u987B\u4E3A\u5B57\u7B26\u4E32\u6570\u7EC4");
        }
        storeRoots = parsed;
      } catch {
        throw new UsageError("--store-roots \u987B\u4E3A JSON \u5B57\u7B26\u4E32\u6570\u7EC4");
      }
      const summary = await setVhdxConfig(pool, {
        storeRoots,
        baseBlockSizeMB: params.baseBlockSizeMb === void 0 ? void 0 : Number(params.baseBlockSizeMb),
        childBlockSizeMB: params.childBlockSizeMb === void 0 ? void 0 : Number(params.childBlockSizeMb),
        defaultBaseSizeGB: params.defaultBaseSizeGb === void 0 ? void 0 : Number(params.defaultBaseSizeGb),
        createDirs: params.createDirs !== false
      });
      return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
    }
    case "storage-add":
    case "storage-update":
    case "storage-remove": {
      const pool = openPool(ctx);
      const minFree = params.minFreeGib === void 0 ? void 0 : Number(params.minFreeGib);
      const createDir = params.createDir !== false;
      const summary = toolId === "storage-add" ? await addStorageRoot(pool, String(params.path ?? ""), minFree, createDir) : toolId === "storage-update" ? await updateStorageRoot(pool, String(params.oldPath ?? ""), String(params.path ?? ""), minFree, createDir) : await removeStorageRoot(pool, String(params.path ?? ""));
      return { detail: summary, code: 0, summary, disks: disksFree(pool), pool: poolView(pool, readState(pool.paths)) };
    }
    default:
      throw new UsageError(`\u672A\u5B9E\u73B0\u5DE5\u5177: ${toolId}`);
  }
}
async function runClaim(params, ctx) {
  const pool = openPool(ctx);
  const branch2 = String(params.branch);
  const copy = typeof params.copy === "string" ? params.copy : void 0;
  const pin = typeof params.pin === "boolean" ? params.pin : void 0;
  const pinHoldId = typeof params.pinHoldId === "string" && params.pinHoldId.trim() ? params.pinHoldId.trim() : void 0;
  const linkName = typeof params.linkName === "string" ? params.linkName : void 0;
  const inplaceSlot = typeof params.inplaceSlot === "string" && params.inplaceSlot.trim() ? params.inplaceSlot.trim() : void 0;
  const lease = pin ?? Boolean(copy) ? null : resolveLease(pool, params.ttl, params.tag);
  const ownerPid = typeof params.ownerPid === "number" ? params.ownerPid : process.pid;
  const recovered = await recover(pool);
  const outcome = await claimSlotOnly(pool, branch2, lease, ownerPid, {
    copy,
    linkName,
    pin,
    pinHoldId,
    inplaceSlot,
    revision: params.revision === void 0 ? void 0 : Number(params.revision),
    approvedSlot: typeof params.approvedSlot === "string" && params.approvedSlot ? params.approvedSlot : void 0,
    approvedPath: typeof params.approvedPath === "string" && params.approvedPath ? params.approvedPath : void 0
  });
  const view = poolView(pool, readState(pool.paths));
  const summary = `${outcome.branch} \u767B\u8BB0\uFF08${outcome.slot}\uFF0C${outcome.mode === "hit" ? "\u5DF2\u5728\u6C60\u4E2D" : outcome.mode === "switch" ? "\u5207\u6362" : "\u65B0\u5EFA"}\uFF09`;
  const lines = [summary, `\u5165\u53E3\uFF1A${outcome.link || "\uFF08\u65E0\u72EC\u7ACB\u5165\u53E3\uFF09"}`, `\u5B9E\u9645\u76EE\u5F55\uFF1A${outcome.path}`];
  if (outcome.notes.length) lines.push(...outcome.notes);
  if (recovered.length) lines.push(`\u6062\u590D\u4E0E\u6821\u6B63\uFF1A${recovered.join("\uFF1B")}`);
  return { detail: lines.join("\n"), code: 0, summary, pool: view };
}
async function runComplete(params, ctx) {
  const pool = openPool(ctx);
  const result = await completeSlot(pool, String(params.slot), params.revision === void 0 ? void 0 : Number(params.revision));
  const summary = `${result.slot} \u5C31\u7EEA\uFF08${result.branch}\uFF09`;
  return {
    detail: [summary, `\u5165\u53E3\uFF1A${result.link || "\uFF08\u4EFB\u52A1\u526F\u672C\u65E0\u5165\u53E3\uFF09"}`, `\u5B9E\u9645\u76EE\u5F55\uFF1A${result.path}`].join("\n"),
    code: 0,
    summary,
    pool: poolView(pool, readState(pool.paths))
  };
}
async function runAbandon(params, ctx) {
  const pool = openPool(ctx);
  await abandonSlot(pool, String(params.slot));
  const summary = `${String(params.slot)} \u5DF2\u653E\u5F03\u767B\u8BB0`;
  return { detail: summary, code: 0, summary, pool: poolView(pool, readState(pool.paths)) };
}
async function runGc(ctx) {
  const pool = openPool(ctx);
  const report = await gc2(pool);
  const lines = [];
  const section = (title, items) => {
    if (items.length) lines.push(`${title}\uFF1A`, ...items.map((s) => `  ${s}`));
  };
  section("\u6062\u590D\u4E0E\u6821\u6B63", report.recovered);
  section("\u5DF2\u56DE\u6536", report.retired);
  section("\u5F85\u7F29\u5BB9", report.pendingShrink);
  section("\u5165\u53E3", report.links);
  section("\u5931\u8D25", report.errors);
  if (report.patches) lines.push(`\u5220\u9664\u8FC7\u671F\u5B58\u6863 ${report.patches} \u4E2A`);
  const summary = `\u56DE\u6536 ${report.retired.length}\uFF0C\u5F85\u7F29\u5BB9 ${report.pendingShrink.length ? "\u6709" : "\u65E0"}${report.errors.length ? `\uFF0C\u5931\u8D25 ${report.errors.length}` : ""}`;
  return { detail: [summary, ...lines].join("\n"), code: report.errors.length ? 1 : 0, summary, pool: poolView(pool, readState(pool.paths)) };
}
function dryRun(displayName, toolId, params, ctx) {
  const head = `dry-run: ${displayName} ${JSON.stringify(params)}`;
  const root = path15.resolve(ctx.cwd);
  if (!existsSync9(path15.join(root, CONFIG_FILE))) return head;
  const config = loadConfig(root);
  const limitText = hasSlotLimit(config) ? `\u6700\u591A ${config.maxSlots} \u4E2A\u69FD\u4F4D` : "\u69FD\u4F4D\u4E0D\u9650\u6570\u91CF\uFF08\u6309\u5B58\u50A8\u7A7A\u95F4\u51C6\u5165\uFF09";
  const lines = [head, `\u6C60\u6839 ${root}\uFF0C${limitText}${config.tags.length ? `\uFF0C\u6807\u7B7E ${config.tags.join("\u3001")}` : ""}`];
  if (toolId === "claim") {
    lines.push(`\u65B0\u69FD\u4F4D\u5019\u9009\u76EE\u5F55\uFF1A${config.storage.roots.map((r) => `${r.path}\uFF08\u81F3\u5C11 ${r.minFreeGiB} GiB\uFF09`).join("\u3001")}`);
    lines.push("\u73B0\u6709\u69FD\u4F4D\u4E0D\u642C\u8FC1\uFF1B\u6C60\u5B9A\u4E49\u76EE\u5F55\u91CC\u4E0D\u653E\u69FD\u4F4D");
  }
  if (toolId === "claim") {
    lines.push(`\u5206\u652F URL\uFF1A${branchUrl(config, String(params.branch))}${params.revision === void 0 ? "" : `@${Number(params.revision)}`}`);
    lines.push(`\u4FDD\u7559\uFF1A${typeof params.ttl === "string" && params.ttl ? params.ttl : config.defaultTtl}${params.tag ? `\uFF0C\u6807\u7B7E ${params.tag}` : ""}`);
  } else if (toolId === "complete" || toolId === "abandon") {
    lines.push(`\u6309\u767B\u8BB0\u53C2\u6570\u6536\u517B\u6216\u653E\u5F03\u69FD\u4F4D ${params.slot ?? ""}`);
  } else if (toolId === "gc") {
    lines.push(`${hasSlotLimit(config) ? `\u8D85\u8FC7 ${config.maxSlots} \u4E2A\u69FD\u4F4D\u65F6\u56DE\u6536\u7A7A\u95F2\u69FD\u4F4D` : "\u4E0D\u6309\u69FD\u6570\u4E0A\u9650\u81EA\u52A8\u7F29\u5BB9"}\uFF1B\u5220\u9664 ${config.patchRetentionDays} \u5929\u524D\u7684\u5B58\u6863`);
  } else if (toolId === "hold") {
    lines.push(`\u786E\u8BA4 ${params.branch} \u7684\u5B9E\u9645\u76EE\u5F55\u662F ${params.expectedPath} \u540E\uFF0C\u4EE5 ${params.holdId} \u52A0\u4FDD\u62A4`);
  } else if (toolId === "unhold") {
    lines.push(`\u89E3\u9664 ${params.branch} \u4E0A ${params.holdId} \u7684\u4FDD\u62A4${params.releaseLease === true ? "\uFF0C\u5E76\u91CA\u653E\u79DF\u7EA6" : ""}`);
  }
  return lines.join("\n");
}
if (isCliEntry(import.meta.url)) {
  await main(manifest, run);
}
export {
  manifest,
  run
};
