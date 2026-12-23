import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  artifactNames,
  buildTauriOverlay,
  changelogFor,
  isCi,
  nsisSilentCommand,
  releaseCode,
  removeTree,
  validateInput,
} from "./relkit_producer.mjs";
import { computeRelease } from "./relkit-version.mjs";
import { checkVersion, readVersion } from "./version.mjs";

const input = { schema: "relkit.artifact-producer-input/2", product: "filauncher", version: "0.1.0+1", channel: "dev", target: "windows-amd64", outputDirectory: "out" };

test("releaseCode 支持 stable (+N) 和 dev (-dev.N+N)，并校验格式", () => {
  assert.deepEqual(releaseCode("0.1.0+12"), { core: "0.1.0", code: 12 });
  assert.deepEqual(releaseCode("0.1.0-dev.12+12"), { core: "0.1.0", code: 12 });
  assert.throws(() => releaseCode("0.1.0"));
  assert.throws(() => releaseCode("0.1.0+0"));
  assert.throws(() => releaseCode("0.1.0-dev.0+0"));
});

test("输入只接受 filauncher / windows-amd64 / dev|stable", () => {
  assert.equal(validateInput(input).code, 1);
  assert.equal(validateInput({ ...input, version: "0.1.0-dev.5+5" }).code, 5);
  assert.throws(() => validateInput({ ...input, product: "loom" }));
  assert.throws(() => validateInput({ ...input, target: "darwin-arm64" }));
  assert.throws(() => validateInput({ ...input, channel: "beta" }));
  assert.throws(() => validateInput({ ...input, schema: "relkit.artifact-producer-input/1" }));
});

test("制品名不含 + 和空格", () => {
  assert.deepEqual(artifactNames({ core: "0.1.1", code: 3 }), {
    installer: "filauncher-0.1.1-3-windows-amd64-setup.exe",
    payload: "filauncher-0.1.1-3-windows-amd64.payload.zip",
  });
});

test("changelog 支持精确版本匹配并回退到 semver 核心段落", () => {
  const md = "## 0.1.1+2\n\n- 二\n\n## 0.1.0\n\n- 首发\n";
  assert.equal(changelogFor(md, "0.1.1+2"), "- 二");
  assert.equal(changelogFor(md, "0.1.0+5"), "- 首发");
  assert.equal(changelogFor(md, "0.1.0-dev.5+5"), "- 首发");
  assert.throws(() => changelogFor(md, "0.2.0+1"));
});

test("tauri 覆盖层仅在本地离线 NSIS 预置存在时开启 useLocalToolsDir", () => {
  assert.deepEqual(buildTauriOverlay({ core: "0.1.0", localNsisExists: false }), {
    version: "0.1.0",
    bundle: { externalBin: ["binaries/relkit-updater"] },
  });
  assert.deepEqual(buildTauriOverlay({ core: "0.1.0", localNsisExists: true }), {
    version: "0.1.0",
    bundle: { externalBin: ["binaries/relkit-updater"], useLocalToolsDir: true },
  });
});

test("仓库所有清单版本与 VERSION.json 一致且 CHANGELOG 有说明", () => {
  const root = new URL("..", import.meta.url);
  const { version, drift } = checkVersion();
  assert.deepEqual(drift, []);
  assert.equal(version, readVersion());
  assert.ok(changelogFor(readFileSync(new URL("CHANGELOG.md", root), "utf8"), `${version}+1`));
});

test("computeRelease 按渠道生成 ADR 0025 版本号并校验 stable tag", () => {
  assert.deepEqual(
    computeRelease({ channel: "stable", tag: "v0.1.0", baseVersion: "0.1.0", code: "7" }),
    { channel: "stable", code: 7, semver: "0.1.0", version: "0.1.0+7" },
  );
  assert.throws(() => computeRelease({ channel: "stable", tag: "v0.2.0", baseVersion: "0.1.0", code: "7" }));
  assert.deepEqual(
    computeRelease({ channel: "dev", tag: "main", baseVersion: "0.1.0", code: "8" }),
    { channel: "dev", code: 8, semver: "0.1.0", version: "0.1.0-dev.8+8" },
  );
});

test("NSIS 静默安装命令：安装包加引号，/D 在最后且不加引号", () => {
  assert.equal(nsisSilentCommand("C:\\a b\\setup.exe", "C:\\t mp\\x"), '""C:\\a b\\setup.exe" /S /D=C:\\t mp\\x"');
});

test("只注入 BK_CI_BUILD_ID 也视为 CI", () => {
  assert.equal(isCi({ BK_CI_BUILD_ID: "b-1" }), true);
  assert.equal(isCi({ CI: "true" }), true);
  assert.equal(isCi({}), false);
});

test("临时目录清理带重试，删不掉只告警不让发布失败", () => {
  const calls = [];
  assert.equal(removeTree("T", { rm: (path, options) => calls.push([path, options]), warn: () => assert.fail("不应告警") }), true);
  assert.deepEqual(calls, [["T", { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }]]);
  const warnings = [];
  const locked = () => { throw Object.assign(new Error("EPERM, Permission denied"), { code: "EPERM" }); };
  assert.equal(removeTree("C:\\tmp\\filauncher-payload-x", { rm: locked, warn: (m) => warnings.push(m) }), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EPERM/);
});
