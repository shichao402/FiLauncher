from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset import launcher
from fitoolset.runtime import CommandResult, ToolContext, ToolError


class PoolHooksTests(unittest.TestCase):
    def test_default_prepare_hook_invokes_generic_svn_workcopy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool_dir = Path(tmp) / "pool"
            pool_dir.mkdir()
            (pool_dir / "pool.toml").write_text('svnRoot = "http://svn.example/repo"\n', encoding="utf-8")
            physical = Path(tmp) / "slots" / "s01"
            project = {"id": "p1", "poolRoot": str(pool_dir), "branch": "trunk"}
            settings = {"runtime": {"node": "node"}, "pools": [{"id": "pool-a", "root": str(pool_dir)}], "apps": []}
            ctx = ToolContext(project_root=pool_dir)
            with patch("fitoolset.launcher.SVN_WORKCOPY") as entry, \
                 patch("fitoolset.launcher.run", return_value=CommandResult(0, "", "", ())) as fake:
                entry.is_file.return_value = True
                launcher._run_pool_prepare_hook(ctx, settings, project, settings["pools"][0], None, {"url": ""}, physical, revision=42)
            argv = fake.call_args.args[1]
            self.assertEqual(argv[2], "prepare")
            self.assertIn("--project-root", argv)
            self.assertIn(str(physical), argv)
            self.assertIn("--svn-root", argv)
            self.assertIn("http://svn.example/repo", argv)
            self.assertIn("--branch", argv)
            self.assertIn("trunk", argv)
            self.assertIn("--revision", argv)
            self.assertIn("42", argv)

    def test_default_prepare_hook_prefers_slot_url(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool_dir = Path(tmp) / "pool"
            pool_dir.mkdir()
            physical = Path(tmp) / "slots" / "s01"
            project = {"id": "p1", "poolRoot": str(pool_dir), "branch": "feat-1"}
            settings = {"runtime": {"node": "node"}, "pools": [{"id": "pool-a", "root": str(pool_dir)}], "apps": []}
            ctx = ToolContext(project_root=pool_dir)
            with patch("fitoolset.launcher.SVN_WORKCOPY") as entry, \
                 patch("fitoolset.launcher.run", return_value=CommandResult(0, "", "", ())) as fake:
                entry.is_file.return_value = True
                launcher._run_pool_prepare_hook(
                    ctx, settings, project, settings["pools"][0], None,
                    {"url": "http://svn.example/repo/branches/feat-1"}, physical,
                )
            argv = fake.call_args.args[1]
            self.assertIn("--url", argv)
            self.assertIn("http://svn.example/repo/branches/feat-1", argv)
            self.assertNotIn("--svn-root", argv)

    def test_configured_prepare_tool_runs_custom_profile(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool_dir = Path(tmp) / "pool"
            pool_dir.mkdir()
            physical = Path(tmp) / "slots" / "s01"
            physical.mkdir(parents=True)
            pool_cfg = {"id": "pool-a", "root": str(pool_dir), "prepareTool": "custom-prep"}
            settings = {
                "runtime": {"python": sys.executable, "node": "node", "toolsetRoot": str(ROOT)},
                "pools": [pool_cfg],
                "apps": [{
                    "id": "custom-prep",
                    "label": "Custom Prepare",
                    "kind": "tool",
                    "command": "{python} prep.py --project-root {projectRoot} --branch {branch}",
                    "params": "--revision {revision}",
                    "cwd": "{projectRoot}",
                    "runMode": "captured",
                }],
            }
            project = {"id": "p1", "poolRoot": str(pool_dir), "branch": "trunk"}
            ctx = ToolContext(project_root=pool_dir)
            with patch("fitoolset.launcher.run_captured_plan", return_value=0) as fake_run:
                launcher._run_pool_prepare_hook(ctx, settings, project, pool_cfg, None, None, physical, revision=99)
            plan = fake_run.call_args.args[1]
            self.assertIn("--revision", plan["argv"])
            self.assertIn("99", plan["argv"])

    def test_missing_prepare_tool_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool_dir = Path(tmp) / "pool"
            pool_dir.mkdir()
            pool_cfg = {"id": "pool-a", "root": str(pool_dir), "prepareTool": "missing-prep"}
            settings = {"runtime": {}, "pools": [pool_cfg], "apps": []}
            project = {"id": "p1", "poolRoot": str(pool_dir), "branch": "trunk"}
            ctx = ToolContext(project_root=pool_dir)
            with self.assertRaises(ToolError):
                launcher._run_pool_prepare_hook(ctx, settings, project, pool_cfg, None, None, pool_dir / "s01")

    def test_post_mount_hooks_run_in_order_and_skip_unknown(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool_dir = Path(tmp) / "pool"
            physical = Path(tmp) / "slots" / "s01"
            pool_dir.mkdir()
            physical.mkdir(parents=True)
            pool_cfg = {"id": "pool-a", "root": str(pool_dir), "postMountTools": ["hook-a", "unknown-hook", "hook-b"]}
            settings = {
                "runtime": {"python": sys.executable, "node": "node", "toolsetRoot": str(ROOT)},
                "pools": [pool_cfg],
                "apps": [
                    {"id": "hook-a", "label": "Hook A", "kind": "tool", "command": "{python} a.py", "params": "", "cwd": "{projectRoot}", "runMode": "captured"},
                    {"id": "hook-b", "label": "Hook B", "kind": "tool", "command": "{python} b.py", "params": "", "cwd": "{projectRoot}", "runMode": "captured"},
                ],
            }
            project = {"id": "p1", "poolRoot": str(pool_dir), "branch": "trunk"}
            ctx = ToolContext(project_root=pool_dir)
            with patch("fitoolset.launcher.run_captured_plan", return_value=0) as fake_run:
                ran = launcher._run_post_mount_hooks(ctx, settings, project, pool_cfg, None, None, physical)
            self.assertEqual(ran, ["Hook A", "Hook B"])
            self.assertEqual(fake_run.call_count, 2)
            self.assertTrue(any("unknown-hook" in line for line in ctx.log_lines))

    def test_post_mount_hooks_warn_and_continue_on_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pool_dir = Path(tmp) / "pool"
            physical = Path(tmp) / "slots" / "s01"
            pool_dir.mkdir()
            physical.mkdir(parents=True)
            pool_cfg = {"id": "pool-a", "root": str(pool_dir), "postMountTools": ["hook-a", "hook-b"]}
            settings = {
                "runtime": {"python": sys.executable, "node": "node", "toolsetRoot": str(ROOT)},
                "pools": [pool_cfg],
                "apps": [
                    {"id": "hook-a", "label": "Hook A", "kind": "tool", "command": "{python} a.py", "params": "", "cwd": "{projectRoot}", "runMode": "captured"},
                    {"id": "hook-b", "label": "Hook B", "kind": "tool", "command": "{python} b.py", "params": "", "cwd": "{projectRoot}", "runMode": "captured"},
                ],
            }
            project = {"id": "p1", "poolRoot": str(pool_dir), "branch": "trunk"}
            ctx = ToolContext(project_root=pool_dir)
            with patch("fitoolset.launcher.run_captured_plan", side_effect=[ToolError("boom"), 0]) as fake_run:
                ran = launcher._run_post_mount_hooks(ctx, settings, project, pool_cfg, None, None, physical)
            self.assertEqual(ran, ["Hook B"])
            self.assertEqual(fake_run.call_count, 2)
            self.assertTrue(any("[WARN]" in line and "Hook A" in line and "boom" in line for line in ctx.log_lines))


if __name__ == "__main__":
    unittest.main()
