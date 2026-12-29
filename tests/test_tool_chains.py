"""原子工具（cmake-build / schema-gen / app-workcopy 新增动作）、工具链执行与 tool-source 契约回归测试。"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset import launcher, tools
from fitoolset.runtime import CommandResult, ToolContext, ToolError


class AtomicToolsAndChainsTests(unittest.TestCase):
    def test_cmake_build_runs_targets_in_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            build_dir = root / "AppCore" / "Build" / "build_win"
            build_dir.mkdir(parents=True)
            calls: list[list[str]] = []

            def fake_run(ctx, command, **kwargs):  # noqa: ANN001
                calls.append([str(part) for part in command])
                return CommandResult(0, "", "", ())

            ctx = ToolContext(project_root=root, dry_run=False)
            with (
                mock.patch("fitoolset.tools.require_tools"),
                mock.patch("fitoolset.tools.run", side_effect=fake_run),
            ):
                summary = tools.cmd_cmake_build(
                    ctx,
                    {
                        "buildDir": "AppCore/Build/build_win",
                        "config": "Debug",
                        "target": "CoreModule,GraphModule,NetModule",
                    },
                )
            self.assertIn("CoreModule", summary)
            self.assertEqual(len(calls), 3)
            self.assertEqual(calls[0][-2:], ["--target", "CoreModule"])
            self.assertEqual(calls[1][-2:], ["--target", "GraphModule"])
            self.assertEqual(calls[2][-2:], ["--target", "NetModule"])

    def test_cmake_build_missing_build_dir_raises(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ctx = ToolContext(project_root=Path(tmp), dry_run=False)
            with mock.patch("fitoolset.tools.require_tools"):
                with self.assertRaises(ToolError) as cm:
                    tools.cmd_cmake_build(ctx, {"buildDir": "AppCore/Build/build_win"})
            self.assertIn("不存在", str(cm.exception))

    def test_svn_tool_revert_and_add_and_error_classification(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".svn").mkdir()
            (root / "AppCore" / "GeneratedFiles").mkdir(parents=True)
            calls: list[list[str]] = []

            def fake_run(ctx, command, **kwargs):  # noqa: ANN001
                calls.append([str(x) for x in command])
                return CommandResult(0, "", "", ())

            ctx = ToolContext(project_root=root, dry_run=False)
            with (
                mock.patch("fitoolset.tools.require_tools"),
                mock.patch("fitoolset.tools.run", side_effect=fake_run),
            ):
                s_add = tools.cmd_svn_tool(ctx, {"action": "add", "paths": "AppCore/GeneratedFiles"})
                self.assertIn("SVN add 完成", s_add)
                s_rev = tools.cmd_svn_tool(ctx, {"action": "revert", "paths": "AppCore/GeneratedFiles"})
                self.assertIn("SVN revert", s_rev)
                self.assertIn("AppCore/GeneratedFiles", s_rev)
            self.assertEqual(calls[0][0:3], ["svn", "--non-interactive", "add"])
            self.assertEqual(calls[1][0:3], ["svn", "--non-interactive", "revert"])

            # 标准错误码分类
            self.assertEqual(tools._classify_svn_error("svn: E155004: Working copy locked")[0], "SVN_WC_LOCKED")
            self.assertEqual(tools._classify_svn_error("svn: E720032: Access is denied")[0], "FILE_LOCK")
            self.assertEqual(tools._classify_svn_error("svn: E170013: Unable to connect to a repository")[0], "NET_TRANSIENT")

    def test_svn_tool_unlock_vs_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".svn").mkdir()
            calls: list[list[str]] = []

            def fake_run(ctx, command, **kwargs):  # noqa: ANN001
                calls.append([str(x) for x in command])
                return CommandResult(0, "", "", ())

            ctx = ToolContext(project_root=root, dry_run=False)
            with (
                mock.patch("fitoolset.tools.require_tools"),
                mock.patch("fitoolset.tools.run", side_effect=fake_run),
            ):
                s_unlock = tools.cmd_svn_tool(ctx, {"action": "unlock"})
                self.assertIn("轻量解锁", s_unlock)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0][:3], ["svn", "--non-interactive", "cleanup"])
                self.assertNotIn("--vacuum-pristines", calls[0])

                calls.clear()
                s_cleanup = tools.cmd_svn_tool(ctx, {"action": "cleanup"})
                self.assertIn("vacuum-pristines", s_cleanup)
                self.assertEqual(len(calls), 2)
                self.assertEqual(calls[0][:3], ["svn", "--non-interactive", "cleanup"])
                self.assertNotIn("--vacuum-pristines", calls[0])
                self.assertIn("--vacuum-pristines", calls[1])

    def test_providers_and_workcopy_type_context(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cmake_dir = root / "AppCore" / "cmake"
            presets_dir = cmake_dir / "presets"
            presets_dir.mkdir(parents=True)
            (presets_dir / "base.json").write_text(
                json.dumps({"version": 4, "configurePresets": [{"name": "win_vs", "displayName": "Win VS"}]}),
                encoding="utf-8",
            )
            (cmake_dir / "CMakePresets.json").write_text(
                json.dumps({"version": 4, "include": ["presets/base.json"], "configurePresets": [{"name": "hidden_one", "hidden": True}]}),
                encoding="utf-8",
            )
            ctx = ToolContext(project_root=root, dry_run=False)
            raw = tools.cmd_provider_cmake_presets(ctx, {"searchDir": "AppCore/cmake"})
            parsed = json.loads(raw)
            self.assertEqual([o["value"] for o in parsed["options"]], ["win_vs"])

            # workcopy.type 与 pool.Tags 实时变量推断（仅基于显式 tag）
            pool_dir = root / "Pool-Lite"
            pool_dir.mkdir()
            (pool_dir / "pool.toml").write_text('tags = ["lite", "fast"]\n', encoding="utf-8")
            vars_lite = launcher.launch_variables(
                {"runtime": {}},
                project={"id": "p1", "origin": "pool", "poolRoot": str(pool_dir), "branch": "main"},
                projectRoot=str(root),
            )
            self.assertEqual(vars_lite["workcopy.type"], "tiny")
            self.assertEqual(vars_lite["pool.Tags"], "lite,fast")

    def test_preview_chain_renders_every_atomic_step(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            settings = {
                "runtime": {"python": sys.executable, "toolsetRoot": str(ROOT)},
                "apps": [
                    {
                        "id": "svn-tool",
                        "label": "SVN 工具",
                        "kind": "tool",
                        "command": "{python} {toolsetRoot}/toolset.py svn-tool --project-root {projectRoot}",
                        "params": "--action {action} --revision {revision}",
                        "cwd": "{projectRoot}",
                        "runMode": "captured",
                        "paramDefs": [
                            {"name": "action", "required": True, "default": "cleanup"},
                            {"name": "revision", "required": False},
                        ],
                    },
                    {
                        "id": "cmake-build",
                        "label": "CMake 构建",
                        "kind": "tool",
                        "command": "{python} {toolsetRoot}/toolset.py cmake-build --project-root {projectRoot}",
                        "params": "--build-dir {buildDir} --config {config} --target {target}",
                        "cwd": "{projectRoot}",
                        "runMode": "captured",
                        "paramDefs": [
                            {"name": "buildDir", "required": True, "default": "AppCore/Build/build_win"},
                            {"name": "config", "required": True, "default": "Debug"},
                            {"name": "target", "required": False},
                        ],
                    },
                ],
                "pools": [],
            }
            project = {
                "id": "local-1",
                "origin": "local",
                "root": str(root),
                "branch": "trunk",
                "name": "LocalTrunk",
            }
            steps = [
                {
                    "id": "svn-tool",
                    "literal": {"action": "update"},
                    "use": {"revision": "revision"},
                    "outerParams": {"revision": "12345"},
                    "chainPath": ["app-build-all", "app-sync"],
                },
                {
                    "id": "cmake-build",
                    "literal": {"buildDir": "AppCore/Build/build_win", "target": "AppCore_Editor"},
                    "use": {"config": "config"},
                    "outerParams": {"config": "Release"},
                    "chainPath": ["app-build-all"],
                },
            ]
            ctx = ToolContext(project_root=root, dry_run=True)
            preview = launcher.preview_chain(
                ctx,
                settings,
                None,
                steps,
                project_root=str(root),
            )
            self.assertTrue(preview["chain"])
            self.assertEqual(len(preview["steps"]), 2)
            self.assertEqual(preview["steps"][0]["chainPath"], ["app-build-all", "app-sync"])
            self.assertIn("--action update", preview["steps"][0]["commandLine"])
            self.assertIn("--revision 12345", preview["steps"][0]["commandLine"])
            self.assertIn("--config Release", preview["steps"][1]["commandLine"])
            self.assertIn("--target AppCore_Editor", preview["steps"][1]["commandLine"])
            self.assertIn("[1/2] SVN 工具", preview["commandLine"])
            self.assertIn("[2/2] CMake 构建", preview["commandLine"])

    def test_builtin_tools_catalog_valid_and_acyclic(self) -> None:
        source_root = ROOT / "builtin-tools"
        manifests: dict[str, dict] = {}
        for entry in sorted(source_root.iterdir()):
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            cfg = entry / "tool.json"
            if not cfg.is_file():
                continue
            manifests[entry.name] = json.loads(cfg.read_text(encoding="utf-8"))

        expected_builtin = {
            "card-switch-branch",
            "card-update",
            "cmake-build",
            "git-tool",
            "pool-shrink",
            "provider-cmake-presets",
            "provider-git-branches",
            "provider-svn-branches",
            "rider",
            "svn-tool",
        }
        self.assertEqual(set(manifests.keys()), expected_builtin)

        for tid, cfg in manifests.items():
            self.assertEqual(cfg.get("category"), "general", f"内置工具 {tid} 分类应为 general")
            self.assertFalse(cfg.get("conflictProcesses"), f"内置工具 {tid} 不应默认配置 conflictProcesses")
            for pdef in cfg.get("paramDefs") or []:
                prov = str(pdef.get("provider") or "").strip()
                if prov:
                    self.assertIn(prov, manifests, f"工具 {tid} 引用了不存在的 provider {prov}")
                    self.assertEqual(manifests[prov].get("kind"), "provider")
            kind = cfg.get("kind", "provider" if cfg.get("helper") else "tool")
            if kind == "chain":
                steps = cfg.get("steps") or []
                self.assertTrue(len(steps) > 0, f"工具链 {tid} steps 不能为空")
                for step in steps:
                    sid = step if isinstance(step, str) else step.get("id", "")
                    self.assertIn(sid, manifests, f"工具链 {tid} 引用了不存在的步骤 {sid}")
                    target_kind = manifests[sid].get("kind", "provider" if manifests[sid].get("helper") else "tool")
                    self.assertNotEqual(target_kind, "provider")
            else:
                self.assertTrue(str(cfg.get("command") or "").strip(), f"原子工具 {tid} 缺少 command")

        def check_cycle(node: str, stack: list[str]) -> None:
            self.assertNotIn(node, stack, f"builtin-tools 存在循环引用：{stack + [node]}")
            cfg = manifests[node]
            if cfg.get("kind") != "chain":
                return
            for step in cfg.get("steps") or []:
                sid = step if isinstance(step, str) else step["id"]
                check_cycle(sid, [*stack, node])

        for tid in manifests:
            check_cycle(tid, [])

    def test_infer_workcopy_type_is_pure_tag_based(self) -> None:
        from fitoolset import launcher

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            any_dir = root / "AnyProject"
            (any_dir / "UnityEngine").mkdir(parents=True)
            (any_dir / "AppCore").mkdir(parents=True)
            # 通用平台绝不探测业务目录特征，无 tag 时返回空串
            self.assertEqual(launcher._infer_workcopy_type(None, [], str(any_dir)), "")
            self.assertEqual(launcher._infer_workcopy_type(None, ["lite"], str(any_dir)), "tiny")
            self.assertEqual(launcher._infer_workcopy_type(None, ["full"], str(any_dir)), "full")
            self.assertEqual(launcher._infer_workcopy_type({"id": "tiny-pool"}, [], str(any_dir)), "tiny")


if __name__ == "__main__":
    unittest.main()
