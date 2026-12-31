import assert from "node:assert/strict";
import test from "node:test";
import { buildExplorerLaunchScript, buildFlavorOverlay, buildLocalBuildEnv, parseCliArgs } from "./install-flavor.mjs";

test("parseCliArgs accepts stable/dev defaults and valid flags", () => {
  assert.deepEqual(parseCliArgs(["stable"]), {
    flavor: "stable",
    relaunch: true,
    background: false,
    launchOnly: false,
  });
  assert.deepEqual(parseCliArgs(["dev", "--no-relaunch"]), {
    flavor: "dev",
    relaunch: false,
    background: false,
    launchOnly: false,
  });
  assert.deepEqual(parseCliArgs(["--relaunch", "--background", "stable"]), {
    flavor: "stable",
    relaunch: true,
    background: true,
    launchOnly: false,
  });
  assert.deepEqual(parseCliArgs(["stable", "--launch-only", "--background"]), {
    flavor: "stable",
    relaunch: true,
    background: true,
    launchOnly: true,
  });
});

test("parseCliArgs rejects missing, duplicate, unknown, and conflicting options", () => {
  assert.throws(() => parseCliArgs([]));
  assert.throws(() => parseCliArgs(["beta"]));
  assert.throws(() => parseCliArgs(["stable", "dev"]));
  assert.throws(() => parseCliArgs(["stable", "--unknown"]));
  assert.throws(() => parseCliArgs(["stable", "--relaunch", "--no-relaunch"]));
  assert.throws(() => parseCliArgs(["stable", "--launch-only", "--no-relaunch"]));
});

test("buildExplorerLaunchScript uses desktop ShellWindows COM instead of Start-Process", () => {
  const script = buildExplorerLaunchScript();
  assert.match(script, /9BA05972-F6A8-11CF-A442-00A0C90A8F39/);
  assert.match(script, /FindWindowSW/);
  assert.match(script, /ShellExecute/);
  assert.match(script, /FILAUNCHER_LAUNCH_EXE/);
  assert.match(script, /FILAUNCHER_LAUNCH_ARGS/);
  assert.match(script, /FILAUNCHER_LAUNCH_CWD/);
  assert.doesNotMatch(script, /Start-Process/);
});

test("buildFlavorOverlay injects externalBin, icon suffix, window titles, and optional local NSIS", () => {
  const conf = {
    version: "0.4.0",
    bundle: { icon: ["icons/icon.png", "icons/icon.ico"] },
    app: { windows: [{ label: "main", title: "FiLauncher" }, { label: "palette", title: "FiLauncher 快速启动" }] },
  };
  const devSpec = { displayName: "FiLauncher Dev", identifier: "com.firoyang.filauncher.dev", iconSuffix: "-dev" };
  const overlay = buildFlavorOverlay({ conf, spec: devSpec, localNsisExists: true });
  assert.equal(overlay.productName, "FiLauncher Dev");
  assert.equal(overlay.identifier, "com.firoyang.filauncher.dev");
  assert.deepEqual(overlay.bundle.icon, ["icons/icon-dev.png", "icons/icon-dev.ico"]);
  assert.deepEqual(overlay.bundle.externalBin, ["binaries/relkit-updater"]);
  assert.equal(overlay.bundle.useLocalToolsDir, true);
  assert.deepEqual(overlay.app.windows.map(w => w.title), ["FiLauncher Dev", "FiLauncher Dev 快速启动"]);

  const stableSpec = { displayName: "FiLauncher", identifier: "com.firoyang.filauncher", iconSuffix: "" };
  const stableOverlay = buildFlavorOverlay({ conf, spec: stableSpec, localNsisExists: false });
  assert.deepEqual(stableOverlay.bundle.externalBin, ["binaries/relkit-updater"]);
  assert.equal("useLocalToolsDir" in stableOverlay.bundle, false);
});

test("buildLocalBuildEnv injects relkit bootstrap with release code 0", () => {
  const env = buildLocalBuildEnv({
    baseEnv: { KEEP: "1" },
    flavor: "stable",
    dataDir: "FiLauncher",
    version: "0.4.0",
    bootstrapPath: "D:/repo/.relkit/runtime-bootstrap.json",
  });
  assert.equal(env.KEEP, "1");
  assert.equal(env.FILAUNCHER_FLAVOR, "stable");
  assert.equal(env.FILAUNCHER_DATA_DIRNAME, "FiLauncher");
  assert.equal(env.FILAUNCHER_RELKIT_BOOTSTRAP, "D:/repo/.relkit/runtime-bootstrap.json");
  assert.equal(env.FILAUNCHER_RELEASE_CODE, "0");
  assert.equal(env.FILAUNCHER_RELEASE_VERSION, "0.4.0-local");
  assert.equal(env.FILAUNCHER_RELEASE_CHANNEL, "stable");
});
