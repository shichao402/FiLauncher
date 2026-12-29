import assert from "node:assert/strict";
import test from "node:test";
import { buildExplorerLaunchScript, parseCliArgs } from "./install-flavor.mjs";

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
