/**
 * FiLauncher 的 Relkit artifact-producer（relkit.project.json → artifactProducer）。
 *
 * stdin ：relkit.artifact-producer-input/2（schema / product / version / channel / target / outputDirectory）
 * stdout：relkit.artifact-set/1，且只能输出这一份 JSON；所有构建日志走 stderr。
 *
 * 只产 windows-amd64 一对制品：
 *   installer：Tauri NSIS setup.exe（首次安装与手动兜底）
 *   payload  ：NSIS 静默装到临时目录、去掉 uninstall.exe 后的目录树（IN_PLACE 自动更新用，payloadOf → installer）
 * payload 必须带本版本的 relkit-updater.exe（引擎跟版本走）。
 *
 * 发布信息（bootstrap、releaseCode、版本、渠道）经 FILAUNCHER_* 环境变量交给 build.rs 编进程序；
 * 引擎经 tauri --config 覆盖层的 externalBin 打进安装包。tauri.conf.json 不改，本地构建不接入更新。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readVersion } from "./version.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = join(ROOT, "launcher");
const SRC_TAURI = join(LAUNCHER, "src-tauri");
const PRODUCT = "filauncher";
const INPUT_SCHEMA = "relkit.artifact-producer-input/2";
const OUTPUT_SCHEMA = "relkit.artifact-set/1";
const TARGET = "windows-amd64";
const TRIPLE = "x86_64-pc-windows-msvc";
const ENGINE = "relkit-updater.exe";

export function releaseCode(version) {
  const match = /^(\d+\.\d+\.\d+)(?:-dev\.[1-9][0-9]*)?\+([1-9][0-9]*)$/.exec(version ?? "");
  if (!match) throw new Error(`版本 ${version} 应形如 x.y.z+N 或 x.y.z-dev.N+N（N 为正整数 releaseCode）`);
  const code = Number(match[2]);
  if (!Number.isSafeInteger(code)) throw new Error(`版本 ${version} 的 releaseCode 超出范围`);
  return { core: match[1], code };
}

export function validateInput(input) {
  if (input?.schema !== INPUT_SCHEMA) throw new Error(`输入 schema 应为 ${INPUT_SCHEMA}，实际 ${input?.schema}`);
  if (input.product !== PRODUCT) throw new Error(`product 应为 ${PRODUCT}，实际 ${input.product}`);
  if (input.target !== TARGET) throw new Error(`只支持 target ${TARGET}，实际 ${input.target}`);
  if (!["dev", "stable"].includes(input.channel)) throw new Error(`channel 应为 dev 或 stable，实际 ${input.channel}`);
  if (!input.outputDirectory) throw new Error("缺少 outputDirectory");
  return { ...releaseCode(input.version), version: input.version, channel: input.channel, outputDirectory: input.outputDirectory };
}

function changelogSection(markdown, heading) {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = markdown.match(new RegExp(`^##\\s+${escaped}\\s*$\\r?\\n([\\s\\S]*?)(?=^##\\s+|(?![\\s\\S]))`, "m"));
  return match?.[1]?.trim() || "";
}

export function changelogFor(markdown, version) {
  const exact = changelogSection(markdown, version);
  if (exact) return exact;
  const { core } = releaseCode(version);
  const byCore = changelogSection(markdown, core);
  if (byCore) return byCore;
  throw new Error(`CHANGELOG.md 没有 ${version}（或 ${core}）的更新说明`);
}

export function buildTauriOverlay({ core, localNsisExists = false }) {
  return {
    version: core,
    bundle: {
      externalBin: ["binaries/relkit-updater"],
      ...(localNsisExists ? { useLocalToolsDir: true } : {}),
    },
  };
}

/** 制品文件名不带空格和 `+`。 */
export function artifactNames({ core, code }) {
  const stem = `filauncher-${core}-${code}-${TARGET}`;
  return { installer: `${stem}-setup.exe`, payload: `${stem}.payload.zip` };
}

/** cmd /s /c 会剥掉首尾引号；安装包路径单独加引号，/D 必须放最后且不能加引号。 */
export function nsisSilentCommand(installer, destination) {
  return `""${installer}" /S /D=${destination}"`;
}

export function readBootstrap(path) {
  if (!existsSync(path)) throw new Error(`缺少 runtime bootstrap：${path}（先用 relkit bootstrap build 生成）`);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  if (doc?.schema !== "relkit.runtime-bootstrap/2") throw new Error(`${path} 的 schema 应为 relkit.runtime-bootstrap/2，实际 ${doc?.schema}`);
  if (doc.product !== PRODUCT) throw new Error(`${path} 属于产品 ${doc.product}，不是 ${PRODUCT}`);
  return path;
}

function log(message) {
  process.stderr.write(`[relkit-producer] ${message}\n`);
}

function run(file, args, { cwd = ROOT, env = process.env } = {}) {
  log(`$ ${[file, ...args].join(" ")}`);
  const result = spawnSync(file, args, { cwd, env, stdio: ["ignore", 2, 2] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`命令失败（退出码 ${result.status}）：${file} ${args.join(" ")}`);
}

function single(dir, predicate, label) {
  const hits = existsSync(dir) ? readdirSync(dir).filter(predicate) : [];
  if (hits.length !== 1) throw new Error(`${dir} 下应恰有一个${label}，实际：${hits.join("、") || "无"}`);
  return join(dir, hits[0]);
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
}

async function describe(outputDirectory, name, fields) {
  const path = join(outputDirectory, name);
  return { ...fields, path: name, sha256: await sha256(path), size: statSync(path).size };
}

/** 部分 CI 环境只注入 BK_CI_BUILD_ID 而不注入 CI；两者任一即视为 CI。 */
export function isCi(env = process.env) {
  return Boolean(env.CI || env.BK_CI_BUILD_ID);
}

/**
 * 删除静默安装出来的临时目录。刚写出的 exe 常被杀毒软件短暂占用，删除会报 EPERM / EBUSY：
 * 先按 Node 自带的退避重试；仍删不掉只告警——制品已经产出，系统临时目录里留一份不影响发布。
 */
export function removeTree(path, { rm = rmSync, warn = log } = {}) {
  try {
    rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    return true;
  } catch (error) {
    warn(`临时目录未能删除，已跳过（不影响制品）：${path}：${error?.code ?? error?.message ?? error}`);
    return false;
  }
}

function installNsisForPayload(installer) {
  if (!isCi()) throw new Error("Windows payload 需要静默安装 NSIS（会改写 HKCU 安装记录），只允许在 CI 中运行（需要 CI 或 BK_CI_BUILD_ID）");
  const destination = mkdtempSync(join(tmpdir(), "filauncher-payload-"));
  log(`静默安装到 ${destination}`);
  const result = spawnSync(process.env.ComSpec ?? process.env.COMSPEC ?? "cmd.exe", ["/d", "/s", "/c", nsisSilentCommand(installer, destination)], {
    stdio: ["ignore", 2, 2],
    windowsVerbatimArguments: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`NSIS 静默安装失败，退出码 ${result.status ?? "无"}`);
  // uninstall.exe 属于安装器，不属于应用文件，交给 NSIS 自己维护。
  rmSync(join(destination, "uninstall.exe"), { force: true });
  return destination;
}

export async function produce(input) {
  const job = validateInput(input);
  if (process.platform !== "win32") throw new Error(`target ${TARGET} 必须在 Windows 上构建，当前是 ${process.platform}`);
  const pinned = readVersion(ROOT);
  if (pinned !== job.core) throw new Error(`版本不一致：relkit ${job.version}（核心 ${job.core}），VERSION.json ${pinned}`);
  const cli = process.env.RELKIT_CLI || join(ROOT, ".relkit", "tools", process.platform === "win32" ? "relkit.exe" : "relkit");
  if (!cli || !existsSync(cli)) throw new Error(`缺少 relkit CLI（RELKIT_CLI=${cli ?? ""}），CI 先用 scripts/relkit_tool.py 取回`);
  const bootstrap = readBootstrap(resolve(process.env.FILAUNCHER_RELKIT_BOOTSTRAP || join(ROOT, ".relkit", "runtime-bootstrap.json")));
  const changelog = changelogFor(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), job.version);

  // 引擎优先复用 stage-relkit.mjs 已验签并做过 proto 门禁的二进制，否则从旧目录回退拷贝。
  const stagedEngine = join(SRC_TAURI, "binaries", `relkit-updater-${TRIPLE}.exe`);
  if (!existsSync(stagedEngine)) {
    const fallbackEngine = join(ROOT, ".relkit", "components", "bin", ENGINE);
    if (!existsSync(fallbackEngine)) throw new Error(`缺少已验签的引擎 ${stagedEngine}（先执行 node scripts/stage-relkit.mjs ${TRIPLE}）`);
    mkdirSync(join(SRC_TAURI, "binaries"), { recursive: true });
    copyFileSync(fallbackEngine, stagedEngine);
  }

  const overlay = join(SRC_TAURI, "target", "relkit-overlay.json");
  mkdirSync(dirname(overlay), { recursive: true });
  const localNsisExists = existsSync(join(SRC_TAURI, "target", ".tauri", "NSIS"));
  writeFileSync(overlay, JSON.stringify(buildTauriOverlay({ core: job.core, localNsisExists }), null, 2));

  const env = {
    ...process.env,
    FILAUNCHER_RELKIT_BOOTSTRAP: bootstrap,
    FILAUNCHER_RELEASE_CODE: String(job.code),
    FILAUNCHER_RELEASE_VERSION: job.version,
    FILAUNCHER_RELEASE_CHANNEL: job.channel,
  };
  const bundleRoot = join(SRC_TAURI, "target", "release", "bundle");
  rmSync(bundleRoot, { recursive: true, force: true });
  log(`构建 FiLauncher ${job.version}（${job.channel} / ${TARGET}）`);
  run(process.execPath, ["scripts/prepare-runtime.mjs"], { cwd: LAUNCHER, env });
  run(process.execPath, [join(LAUNCHER, "node_modules", "@tauri-apps", "cli", "tauri.js"), "build", "--ci", "--bundles", "nsis", "--config", overlay], { cwd: LAUNCHER, env });

  mkdirSync(job.outputDirectory, { recursive: true });
  const names = artifactNames(job);
  const setup = single(join(bundleRoot, "nsis"), (name) => name.endsWith("-setup.exe"), " NSIS 安装包");
  copyFileSync(setup, join(job.outputDirectory, names.installer));
  const tree = installNsisForPayload(setup);
  try {
    if (!existsSync(join(tree, ENGINE))) throw new Error(`payload 缺少本版本引擎 ${ENGINE}（检查 externalBin 覆盖层）`);
    run(cli, ["payload", "build", "--tree", tree, "--out", join(job.outputDirectory, names.payload)]);
  } finally {
    removeTree(tree);
  }

  const selectors = { "os-arch": TARGET };
  const installerId = `installer-${TARGET}`;
  return {
    schema: OUTPUT_SCHEMA,
    product: PRODUCT,
    version: job.version,
    releaseCode: job.code,
    channel: job.channel,
    changelog,
    artifacts: [
      await describe(job.outputDirectory, names.installer, { id: installerId, kind: "installer", platform: TARGET, selectors }),
      await describe(job.outputDirectory, names.payload, { id: `payload-${TARGET}`, kind: "payload", platform: TARGET, selectors, relations: { payloadOf: installerId } }),
    ],
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const output = await produce(JSON.parse(await readStdin()));
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    log(`失败：${error?.stack ?? error}`);
    process.exitCode = 1;
  }
}
