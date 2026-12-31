/**
 * 本机并排安装：把选中档（dev/stable）打成真正的 NSIS 安装包，再静默装到钉死的目录，
 * 并默认通过桌面 Explorer COM 脱离调用方进程树重新拉起新版并做健康验收。
 *
 * 流程（对应 release-dev-side-by-side skill 的「两档本地部署走同一条路」）：
 *   1. 读 launcher/release-manifest.json，选档；仓库里的 tauri.conf.json 始终是正式档。
 *   2. 构建期注入：给 build.rs 传数据目录名，给 tauri 传配置覆盖层（显示名/标识/图标）。
 *      覆盖层是临时文件，不写回 tauri.conf.json。
 *   3. 打 NSIS 安装包（不是散文件）。
 *   4. 结束目标目录里已有的进程并等待全部退出（文件被占用会导致覆盖安装失败）。
 *   5. 静默安装到钉死的目录：%LOCALAPPDATA%\<installDir>，/D 放最后且不加引号。
 *   6. 默认通过桌面 Explorer COM（IShellWindows::FindWindowSW(SWC_DESKTOP)）拉起新版，
 *      确保父进程是 explorer.exe（避免在终端/Agent 壳退出时被一并回收），并验收 /api/health。
 *   7. 无论成功失败，finally 里恢复正式档身份并清理临时覆盖层。
 *
 * 用法：node scripts/install-flavor.mjs dev|stable [--relaunch|--no-relaunch] [--background] [--launch-only]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = ROOT;
const REPO_ROOT = resolve(LAUNCHER, "..");
const SRC_TAURI = join(LAUNCHER, "src-tauri");
const MANIFEST = join(LAUNCHER, "release-manifest.json");
const TAURI_CONF = join(SRC_TAURI, "tauri.conf.json");
const OVERLAY = join(SRC_TAURI, "target", "dev-overlay.json");
const TARGET_TRIPLE = "x86_64-pc-windows-msvc";
const TARGET_PLATFORM = "windows-amd64";

const USAGE = "用法: node scripts/install-flavor.mjs dev|stable [--relaunch|--no-relaunch] [--background] [--launch-only]";

export function buildFlavorOverlay({ conf, spec, localNsisExists = false }) {
  const icons = (conf.bundle.icon || []).map(p =>
    spec.iconSuffix ? p.replace(/(\.(png|ico))$/, `${spec.iconSuffix}$1`) : p);
  return {
    productName: spec.displayName,
    identifier: spec.identifier,
    version: conf.version,
    bundle: {
      ...conf.bundle,
      icon: icons,
      externalBin: ["binaries/relkit-updater"],
      ...(localNsisExists ? { useLocalToolsDir: true } : {}),
    },
    app: {
      ...conf.app,
      windows: conf.app.windows.map(w => ({
        ...w,
        title: w.label === "palette" ? `${spec.displayName} 快速启动` : spec.displayName,
      })),
    },
  };
}

export function buildLocalBuildEnv({ baseEnv = process.env, flavor, dataDir, version, bootstrapPath }) {
  return {
    ...baseEnv,
    FILAUNCHER_FLAVOR: flavor,
    FILAUNCHER_DATA_DIRNAME: dataDir,
    FILAUNCHER_RELKIT_BOOTSTRAP: bootstrapPath,
    FILAUNCHER_RELEASE_CODE: "0",
    FILAUNCHER_RELEASE_VERSION: `${version}-local`,
    FILAUNCHER_RELEASE_CHANNEL: flavor,
  };
}

function validateBootstrapFile(path) {
  if (!existsSync(path)) throw new Error(`缺少 runtime bootstrap：${path}`);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  if (doc?.schema !== "relkit.runtime-bootstrap/2") {
    throw new Error(`${path} 的 schema 应为 relkit.runtime-bootstrap/2，实际 ${doc?.schema}`);
  }
  if (doc.product !== "filauncher") {
    throw new Error(`${path} 属于产品 ${doc.product}，不是 filauncher`);
  }
}

async function prepareLocalRelkit({ env }) {
  const offline = env.FILAUNCHER_RELKIT_OFFLINE === "1";
  const relkitCli = join(REPO_ROOT, ".relkit", "tools", "relkit.exe");
  const bootstrapPath = join(REPO_ROOT, ".relkit", "runtime-bootstrap.json");
  const python = env.PYTHON || "python";

  if (!(offline && existsSync(bootstrapPath))) {
    if (!(offline && existsSync(relkitCli))) {
      run(python, [join(REPO_ROOT, "scripts", "relkit_tool.py"), "--component", "cli", "--platform", TARGET_PLATFORM, "--out-name", "relkit.exe"], { cwd: REPO_ROOT, env });
    }
    mkdirSync(dirname(bootstrapPath), { recursive: true });
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        run(relkitCli, ["bootstrap", "build", "--project", join(REPO_ROOT, "relkit.project.json"), "--out", bootstrapPath], { cwd: REPO_ROOT, env });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 3) {
          log(`bootstrap build 第 ${attempt} 次失败，1 秒后重试…`);
          await sleep(1000);
        }
      }
    }
    if (lastErr) throw lastErr;
  }

  validateBootstrapFile(bootstrapPath);
  run(process.execPath, [join(REPO_ROOT, "scripts", "stage-relkit.mjs"), TARGET_TRIPLE], { cwd: REPO_ROOT, env });

  const stagedUpdater = join(SRC_TAURI, "binaries", `relkit-updater-${TARGET_TRIPLE}.exe`);
  if (!existsSync(stagedUpdater)) {
    throw new Error(`缺少已验签的更新引擎：${stagedUpdater}`);
  }
  return bootstrapPath;
}

function log(m) { process.stderr.write(`[install-flavor] ${m}\n`); }
function run(file, args, opts = {}) {
  log(`$ ${[file, ...args].join(" ")}`);
  const r = spawnSync(file, args, { cwd: LAUNCHER, stdio: "inherit", ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`命令失败(退出码 ${r.status ?? "无"}): ${file} ${args.join(" ")}`);
}

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

export function parseCliArgs(argv) {
  let flavor = null;
  let relaunchFlag = null;
  let background = false;
  let launchOnly = false;

  for (const arg of argv) {
    if (arg === "dev" || arg === "stable") {
      if (flavor !== null) throw new Error(`重复指定档位参数：${arg}（${USAGE}）`);
      flavor = arg;
    } else if (arg === "--relaunch") {
      if (relaunchFlag === false) throw new Error(`--relaunch 与 --no-relaunch 冲突（${USAGE}）`);
      relaunchFlag = true;
    } else if (arg === "--no-relaunch") {
      if (relaunchFlag === true) throw new Error(`--relaunch 与 --no-relaunch 冲突（${USAGE}）`);
      relaunchFlag = false;
    } else if (arg === "--background") {
      background = true;
    } else if (arg === "--launch-only") {
      launchOnly = true;
    } else {
      throw new Error(`未知参数：${arg}（${USAGE}）`);
    }
  }

  if (!flavor) throw new Error(USAGE);
  const relaunch = relaunchFlag === null ? true : relaunchFlag;
  if (launchOnly && !relaunch) {
    throw new Error(`--launch-only 与 --no-relaunch 冲突（${USAGE}）`);
  }
  return { flavor, relaunch, background, launchOnly };
}

/**
 * 构造通过桌面 Explorer COM（IShellWindows::FindWindowSW(SWC_DESKTOP)）拉起程序的 PowerShell 脚本。
 * 禁止使用 Start-Process 或进程内 Shell.Application.ShellExecute，否则 PPID 仍挂在当前 shell 下，
 * 调用方（如 Agent run_command）退出时会连同子进程树一起回收。
 */
export function buildExplorerLaunchScript() {
  return [
    "$ErrorActionPreference='Stop'",
    "$exe=$env:FILAUNCHER_LAUNCH_EXE",
    "$argsStr=[string]$env:FILAUNCHER_LAUNCH_ARGS",
    "$cwd=$env:FILAUNCHER_LAUNCH_CWD",
    "if ([string]::IsNullOrWhiteSpace($exe)) { throw '缺少 FILAUNCHER_LAUNCH_EXE' }",
    "$type=[Type]::GetTypeFromCLSID([Guid]'9BA05972-F6A8-11CF-A442-00A0C90A8F39')",
    "if (-not $type) { throw '无法取得 CLSID_ShellWindows' }",
    "$shellWindows=[Activator]::CreateInstance($type)",
    "$hwnd=0",
    "$desktop=$shellWindows.FindWindowSW(0, 0, 8, [ref]$hwnd, 1)",
    "if (-not $desktop -or -not $desktop.Document -or -not $desktop.Document.Application) { throw '无法取得桌面 Explorer COM 实例' }",
    "$desktop.Document.Application.ShellExecute($exe, $argsStr, $cwd, 'open', 1)",
  ].join("; ");
}

function launchDetachedViaExplorer(exe, args, cwd) {
  const script = buildExplorerLaunchScript();
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: {
      ...process.env,
      FILAUNCHER_LAUNCH_EXE: exe,
      FILAUNCHER_LAUNCH_ARGS: args,
      FILAUNCHER_LAUNCH_CWD: cwd,
    },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const detail = (r.stderr || r.stdout || "").trim();
    throw new Error(`通过桌面 Explorer COM 拉起失败（退出码 ${r.status ?? "无"}）${detail ? `: ${detail}` : ""}`);
  }
}

function stopInstalledProcesses(destination) {
  // 用 CIM 按可执行文件路径精确匹配，进程名带空格也能正确命中，且不误伤另一档。
  // 目录前缀后必须补反斜杠：stable 目录名是 dev 目录名的前缀，'...FiLauncher*' 会连 'FiLauncher Dev' 一起命中。
  log(`结束目标目录里已有的进程: ${destination}`);
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$prefix=$env:FILAUNCHER_STOP_DIR.TrimEnd('\\') + '\\*'",
    "$procs=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like $prefix })",
    "foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }",
    "$deadline=(Get-Date).AddSeconds(5)",
    "while ((Get-Date) -lt $deadline) {",
    "  $alive=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like $prefix })",
    "  if ($alive.Count -eq 0) { exit 0 }",
    "  Start-Sleep -Milliseconds 200",
    "}",
    "throw ('仍有进程未退出: ' + (($alive | ForEach-Object { \"$($_.Name)($($_.ProcessId))\" }) -join ', '))",
  ].join("\n");
  const kill = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], {
    stdio: "inherit",
    env: { ...process.env, FILAUNCHER_STOP_DIR: destination },
  });
  if (kill.error) throw kill.error;
  if (kill.status !== 0) throw new Error(`结束目标目录里的进程失败，退出码 ${kill.status}`);
}

export function readDiscovery(discoveryPath) {
  if (!existsSync(discoveryPath)) return null;
  try {
    const doc = JSON.parse(readFileSync(discoveryPath, "utf8"));
    if (
      typeof doc?.port === "number" &&
      Number.isInteger(doc.port) &&
      doc.port > 0 &&
      typeof doc?.token === "string" &&
      doc.token.length > 0
    ) {
      return {
        pid: typeof doc.pid === "number" ? doc.pid : null,
        port: doc.port,
        token: doc.token,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function probeHealth({ port, token }, timeoutMs = 2000) {
  return new Promise(resolvePromise => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/health",
        method: "GET",
        timeout: timeoutMs,
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
        },
      },
      res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            resolvePromise({ ok: false, error: `HTTP ${res.statusCode}` });
            return;
          }
          try {
            const json = JSON.parse(body);
            resolvePromise(json?.ok === true ? { ok: true, data: json } : { ok: false, error: `ok=${json?.ok}` });
          } catch (e) {
            resolvePromise({ ok: false, error: e.message });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", err => {
      resolvePromise({ ok: false, error: err.message });
    });
    req.end();
  });
}

function queryProcessInfo(pid) {
  if (!pid) return null;
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$env:FILAUNCHER_QUERY_PID)",
    "if (-not $p) { exit 0 }",
    "$parent=Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$p.ParentProcessId)",
    "[pscustomobject]@{ pid=$p.ProcessId; ppid=$p.ParentProcessId; parentName=$(if ($parent) { $parent.Name } else { $null }); sessionId=$p.SessionId; path=$p.ExecutablePath } | ConvertTo-Json -Compress",
  ].join("\n");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    env: { ...process.env, FILAUNCHER_QUERY_PID: String(pid) },
  });
  if (r.error || r.status !== 0 || !r.stdout.trim()) return null;
  try {
    return JSON.parse(r.stdout.trim());
  } catch {
    return null;
  }
}

async function waitForHealthyLaunch({ discoveryPath, prevToken, requireFreshToken, timeoutMs = 15000, intervalMs = 300 }) {
  const deadline = Date.now() + timeoutMs;
  let lastReason = "尚未生成 discovery.json";
  while (Date.now() < deadline) {
    const disc = readDiscovery(discoveryPath);
    if (!disc) {
      lastReason = "尚未生成有效 discovery.json";
    } else if (requireFreshToken && prevToken && disc.token === prevToken) {
      lastReason = "等待新实例刷新 discovery.json";
    } else {
      const health = await probeHealth(disc);
      if (health.ok) {
        return { disc, health: health.data };
      }
      lastReason = `健康探针未就绪（${health.error}）`;
    }
    await sleep(intervalMs);
  }
  throw new Error(`启动后 ${Math.round(timeoutMs / 1000)} 秒内未通过健康检查（${lastReason}）`);
}

async function relaunchAndVerify({ exe, destination, discoveryPath, background, prevToken, requireFreshToken }) {
  const args = background ? "--background" : "";
  log(`通过桌面 Explorer COM 拉起: ${exe}${args ? ` ${args}` : ""}`);
  launchDetachedViaExplorer(exe, args, destination);
  const { disc, health } = await waitForHealthyLaunch({
    discoveryPath,
    prevToken,
    requireFreshToken,
  });
  const info = queryProcessInfo(disc.pid);
  const procText = info
    ? `PID=${info.pid} PPID=${info.ppid}(${info.parentName ?? "unknown"}) SessionId=${info.sessionId}`
    : `PID=${disc.pid ?? "unknown"}`;
  log(`健康检查通过: http://127.0.0.1:${disc.port}/api/health version=${health.version} mode=${health.mode} | ${procText}`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8"));
  const spec = manifest.flavors[opts.flavor];
  if (!spec) throw new Error(`清单缺少档位 ${opts.flavor}`);

  const installRoot = process.env[manifest.installRootEnv];
  if (!installRoot) throw new Error(`环境变量 ${manifest.installRootEnv} 未设置`);
  const destination = join(installRoot, spec.installDir);
  const exe = join(destination, "FiLauncher.exe");
  const discoveryPath = join(installRoot, spec.dataDir, "discovery.json");

  if (opts.launchOnly) {
    if (!existsSync(exe)) throw new Error(`未找到已安装的程序：${exe}`);
    await relaunchAndVerify({
      exe,
      destination,
      discoveryPath,
      background: opts.background,
      prevToken: null,
      requireFreshToken: false,
    });
    return;
  }

  log(`档位=${opts.flavor} 显示名=${spec.displayName} 目标目录=${destination}`);

  // 准备 Relkit runtime bootstrap 与已验签引擎（支持 FILAUNCHER_RELKIT_OFFLINE=1 离线复用）。
  const bootstrapPath = await prepareLocalRelkit({ env: process.env });

  // 覆盖层：显示名、identifier、图标与 externalBin 只在这里注入，绝不写回 tauri.conf.json。
  const localNsisExists = existsSync(join(SRC_TAURI, "target", ".tauri", "NSIS"));
  const overlay = buildFlavorOverlay({ conf, spec, localNsisExists });
  mkdirSync(dirname(OVERLAY), { recursive: true });
  writeFileSync(OVERLAY, JSON.stringify(overlay, null, 2));

  const env = buildLocalBuildEnv({
    baseEnv: process.env,
    flavor: opts.flavor,
    dataDir: spec.dataDir,
    version: conf.version,
    bootstrapPath,
  });
  try {
    // 1) 前端产物（本地构建特有；CI producer 已单独做，二者共用同一条 tauri build 路径）。
    const tauriCli = join(LAUNCHER, "node_modules", "@tauri-apps", "cli", "tauri.js");
    if (!existsSync(tauriCli)) throw new Error("缺少 tauri CLI，请先 npm install");
    run(process.execPath, [join(LAUNCHER, "scripts", "prepare-runtime.mjs")], { env });
    run(process.execPath, ["node_modules/vite/bin/vite.js", "build"], { env });
    // 2) 打真正的 NSIS 安装包（注入覆盖层）。
    const bundleDir = join(SRC_TAURI, "target", "release", "bundle", "nsis");
    rmSync(bundleDir, { recursive: true, force: true });
    run(process.execPath, [tauriCli, "build", "--bundles", "nsis", "--config", OVERLAY], { env });

    const setups = existsSync(bundleDir)
      ? readdirSync(bundleDir).filter(n => n.endsWith("-setup.exe")) : [];
    if (setups.length !== 1) throw new Error(`期望恰有一个安装包，实际: ${setups.join("、") || "无"}`);
    const installer = join(bundleDir, setups[0]);
    log(`安装包: ${installer}`);

    // 3) 停旧前记录 discovery token，便于启动后确认是新实例而非旧文件残留。
    const prevToken = readDiscovery(discoveryPath)?.token ?? null;
    stopInstalledProcesses(destination);

    // 4) 静默安装到钉死目录：/D 放最后、不加引号（NSIS 约定）。
    const cmd = `""${installer}" /S /D=${destination}"`;
    log(`静默安装: ${cmd}`);
    const inst = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmd], {
      stdio: "inherit", windowsVerbatimArguments: true,
    });
    if (inst.error) throw inst.error;
    if (inst.status !== 0) throw new Error(`静默安装失败，退出码 ${inst.status}`);

    // 5) 验收：目标目录出现 exe 和卸载入口。主 exe 名来自 Cargo 二进制名，
    // 与显示名无关（productName 只影响安装包名/快捷方式/卸载登记名）。
    if (!existsSync(exe)) throw new Error(`安装后未找到 ${exe}`);
    if (!existsSync(join(destination, "relkit-updater.exe"))) throw new Error("安装后未找到 relkit-updater.exe");
    if (!existsSync(join(destination, "uninstall.exe"))) throw new Error("安装后没有卸载入口");
    log(`完成: ${exe}（卸载登记名 ${spec.displayName}）`);

    // 6) 默认通过桌面 Explorer COM 拉起新版并验收健康状态。
    if (opts.relaunch) {
      await relaunchAndVerify({
        exe,
        destination,
        discoveryPath,
        background: opts.background,
        prevToken,
        requireFreshToken: true,
      });
    } else {
      log("已指定 --no-relaunch，跳过自动拉起");
    }
  } finally {
    // 7) 恢复正式档身份：删掉临时覆盖层。仓库里的 tauri.conf.json 从未被改动。
    rmSync(OVERLAY, { force: true });
    log("已清理临时覆盖层，仓库配置保持正式档");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    log(`失败: ${e.stack || e}`);
    process.exitCode = 1;
  });
}
