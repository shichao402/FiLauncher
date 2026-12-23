/**
 * 本机并排安装：把选中档（dev/stable）打成真正的 NSIS 安装包，再静默装到钉死的目录。
 *
 * 流程（对应 release-dev-side-by-side skill 的「两档本地部署走同一条路」）：
 *   1. 读 launcher/release-manifest.json，选档；仓库里的 tauri.conf.json 始终是正式档。
 *   2. 构建期注入：给 build.rs 传数据目录名，给 tauri 传配置覆盖层（显示名/标识/图标）。
 *      覆盖层是临时文件，不写回 tauri.conf.json。
 *   3. 打 NSIS 安装包（不是散文件）。
 *   4. 结束目标目录里已有的进程（文件被占用会导致覆盖安装失败）。
 *   5. 静默安装到钉死的目录：%LOCALAPPDATA%\<installDir>，/D 放最后且不加引号。
 *   6. 无论成功失败，finally 里恢复正式档身份并清理临时覆盖层。
 *
 * 用法：node scripts/install-flavor.mjs dev|stable
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = ROOT;
const SRC_TAURI = join(LAUNCHER, "src-tauri");
const MANIFEST = join(LAUNCHER, "release-manifest.json");
const TAURI_CONF = join(SRC_TAURI, "tauri.conf.json");
const OVERLAY = join(SRC_TAURI, "target", "dev-overlay.json");

function log(m) { process.stderr.write(`[install-flavor] ${m}\n`); }
function run(file, args, opts = {}) {
  log(`$ ${[file, ...args].join(" ")}`);
  const r = spawnSync(file, args, { cwd: LAUNCHER, stdio: "inherit", ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`命令失败(退出码 ${r.status ?? "无"}): ${file} ${args.join(" ")}`);
}

function main() {
  const flavor = process.argv[2];
  if (!["dev", "stable"].includes(flavor)) throw new Error("用法: node scripts/install-flavor.mjs dev|stable");
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8"));
  const spec = manifest.flavors[flavor];
  if (!spec) throw new Error(`清单缺少档位 ${flavor}`);

  const installRoot = process.env[manifest.installRootEnv];
  if (!installRoot) throw new Error(`环境变量 ${manifest.installRootEnv} 未设置`);
  const destination = join(installRoot, spec.installDir);
  log(`档位=${flavor} 显示名=${spec.displayName} 目标目录=${destination}`);

  // 覆盖层：显示名、identifier、图标只在这里注入，绝不写回 tauri.conf.json。
  const icons = (conf.bundle.icon || []).map(p =>
    spec.iconSuffix ? p.replace(/(\.(png|ico))$/, `${spec.iconSuffix}$1`) : p);
  const overlay = {
    productName: spec.displayName,
    identifier: spec.identifier,
    version: conf.version,
    bundle: { ...conf.bundle, icon: icons },
    app: { ...conf.app, windows: conf.app.windows.map(w => ({
      ...w, title: w.label === "palette" ? `${spec.displayName} 快速启动` : spec.displayName,
    })) },
  };
  mkdirSync(dirname(OVERLAY), { recursive: true });
  writeFileSync(OVERLAY, JSON.stringify(overlay, null, 2));

  const env = {
    ...process.env,
    FILAUNCHER_FLAVOR: flavor,
    FILAUNCHER_DATA_DIRNAME: spec.dataDir,
    // 本地构建不接更新：不注入任何 FILAUNCHER_RELEASE_* 变量，build.rs 会写空 bootstrap。
  };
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

    // 3) 结束目标目录里已有的进程，避免文件占用导致覆盖安装失败。
    // 用 CIM 按可执行文件路径精确匹配，进程名带空格也能正确命中，且不误伤另一档。
    // 目录前缀后必须补反斜杠：stable 目录名是 dev 目录名的前缀，'...FiLauncher*' 会连 'FiLauncher Dev' 一起命中。
    log(`结束目标目录里已有的进程: ${destination}`);
    const ps = `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${destination.replace(/'/g, "''")}\\*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
    const kill = spawnSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "inherit" });
    if (kill.error) throw kill.error;
    if (kill.status !== 0) throw new Error(`结束目标目录里的进程失败，退出码 ${kill.status}`);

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
    const exe = join(destination, "FiLauncher.exe");
    if (!existsSync(exe)) throw new Error(`安装后未找到 ${exe}`);
    if (!existsSync(join(destination, "uninstall.exe"))) throw new Error("安装后没有卸载入口");
    log(`完成: ${destination}\\FiLauncher.exe（卸载登记名 ${spec.displayName}）`);
  } finally {
    // 6) 恢复正式档身份：删掉临时覆盖层。仓库里的 tauri.conf.json 从未被改动。
    rmSync(OVERLAY, { force: true });
    log("已清理临时覆盖层，仓库配置保持正式档");
  }
}

try { main(); } catch (e) { log(`失败: ${e.stack || e}`); process.exitCode = 1; }
