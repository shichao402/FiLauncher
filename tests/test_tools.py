from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset import cli, tools
from fitoolset.runtime import CommandResult, ToolContext, ToolError, write_result_json
from fitoolset.tools import TOOLS


class ToolsetTests(unittest.TestCase):
    def test_cli_exposes_every_tool(self) -> None:
        from fitoolset.cli import build_parser
        choices = next(a.choices for a in build_parser()._actions if a.dest == "tool")
        self.assertEqual(set(choices), set(TOOLS.keys()))
        self.assertNotIn("launcher-request", TOOLS)
        self.assertNotIn("pool-maintain", TOOLS)
        self.assertNotIn("doctor", TOOLS)
        self.assertIn("svn-tool", TOOLS)
        self.assertIn("git-tool", TOOLS)
        self.assertIn("cmake-build", TOOLS)
        self.assertNotIn("rider-config", TOOLS)
        self.assertIn("card-update", TOOLS)
        self.assertIn("card-switch-branch", TOOLS)
        self.assertIn("provider-svn-branches", TOOLS)
        self.assertIn("provider-git-branches", TOOLS)
        self.assertIn("provider-cmake-presets", TOOLS)
        self.assertFalse(any(name.startswith("app-custom-") for name in TOOLS))
        self.assertNotIn("cmake-generate", TOOLS)
        self.assertNotIn("provider-cmake-targets", TOOLS)
        self.assertEqual(
            set(TOOLS.keys()),
            {
                "svn-tool", "git-tool", "cmake-build",
                "card-update", "card-switch-branch", "pool-shrink",
                "provider-svn-branches", "provider-git-branches", "provider-cmake-presets",
                "schedule-run", "open-program", "launcher-action",
            },
        )

    def test_legacy_rider_config_cli_reports_migration_message(self) -> None:
        import io
        from contextlib import redirect_stderr

        buf = io.StringIO()
        with redirect_stderr(buf):
            rc = cli.run_cli(["rider-config", "--project-root", "."])
        self.assertEqual(rc, 64)
        self.assertIn("内置工具 rider-config 已移除", buf.getvalue())

    def test_pool_shrink_tool_calls_loopback_api(self) -> None:
        captured: list[tuple[str, str, dict]] = []

        def fake_api(method: str, route: str, body: dict | None = None, timeout: float = 30.0):  # noqa: ARG001
            captured.append((method, route, dict(body or {})))
            if method == "GET" and route == "/api/settings":
                return {"pools": [{"id": "full"}, {"id": "lite"}]}
            return {"ok": True, "summary": f"{route} ok", "errors": []}

        with mock.patch("fitoolset.tools._launcher_api_request", side_effect=fake_api):
            ctx = ToolContext(project_root=ROOT, dry_run=False)
            out_single = TOOLS["pool-shrink"](ctx, {"pool": "full", "branch": "trunk", "defaultKeep": "2", "resetOverGb": "120", "preview": True})
            self.assertIn("/api/pools/full/shrink ok", out_single)
            self.assertEqual(captured[0], ("POST", "/api/pools/full/shrink", {
                "branch": "trunk", "defaultKeep": 2, "resetOverGb": 120.0, "dryRun": True,
            }))

            captured.clear()
            out_all = TOOLS["pool-shrink"](ctx, {"resetIdle": True})
            self.assertIn("/api/pools/full/shrink ok", out_all)
            self.assertIn("/api/pools/lite/shrink ok", out_all)
            self.assertEqual(captured[0][0], "GET")
            self.assertEqual(captured[1], ("POST", "/api/pools/full/shrink", {"resetIdle": True}))
            self.assertEqual(captured[2], ("POST", "/api/pools/lite/shrink", {"resetIdle": True}))

    @unittest.skipUnless(os.name == "nt", "Windows only (patches os.name to 'nt' for VHDX path logic)")
    def test_vhdx_create_child_checks_min_base_free_gib(self) -> None:
        from collections import namedtuple
        from fitoolset import launcher

        Usage = namedtuple("Usage", ["total", "used", "free"])
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pool_dir = root / "pool"
            pool_dir.mkdir()
            (pool_dir / "pool.toml").write_text(
                'svnRoot = "http://svn.example.com/repo"\n'
                '[storage]\nroots = ["' + str(root / "slots").replace("\\", "/") + '"]\n'
                '[vhdx]\nstoreRoot = "' + str(root / "vhdx").replace("\\", "/") + '"\n'
                '[autoExpand]\nminBaseFreeGiB = 100\n',
                encoding="utf-8",
            )
            base_dir = root / "vhdx" / "b01"
            base_dir.mkdir(parents=True)
            slot_dir = root / "slots" / "s01"
            project = {"id": "c1", "origin": "pool", "poolId": "full", "poolRoot": str(pool_dir), "branch": "trunk"}
            pool_calls: list[str] = []

            def fake_pool_call(_ctx, _s, _p, tool, _args):
                pool_calls.append(tool)
                return {"pool": {"slots": [{"id": "s01", "branch": "trunk", "path": str(slot_dir), "phase": "switching", "op": {"kind": "create"}}]}}

            def fake_pool_run(_ctx, _s, _r, tool, _args):
                pool_calls.append(tool)
                return {}

            with mock.patch("fitoolset.launcher.os.name", "nt"), \
                 mock.patch("fitoolset.launcher.pool_status", return_value={"slots": []}), \
                 mock.patch("fitoolset.launcher.pool_call", side_effect=fake_pool_call), \
                 mock.patch("fitoolset.launcher.pool_run", side_effect=fake_pool_run), \
                 mock.patch("fitoolset.launcher._vhdx_base_store", return_value=("b01", base_dir)), \
                 mock.patch("fitoolset.launcher.shutil.disk_usage", return_value=Usage(500 * 1024**3, 460 * 1024**3, 40 * 1024**3)), \
                 mock.patch("fitoolset.launcher.vhdx_mod.create_child") as create_mock:
                with self.assertRaises(ToolError) as cm:
                    launcher.ensure_slot(ToolContext(project_root=pool_dir), {}, project)
                self.assertEqual(cm.exception.code, "DISK_SPACE_LOW")
                self.assertIn("abandon", pool_calls)
                create_mock.assert_not_called()

    def test_svn_tool_revert_with_rules_file_and_paths(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".svn").mkdir()
            gen = root / "generated" / "out"
            gen.mkdir(parents=True)
            (gen / "a.py").write_text("# gen\n", encoding="utf-8")
            rules_file = root / "rules.toml"
            rules_file.write_text(
                'version = 1\n[categories]\ngenerated = ["generated/out"]\nart = ["assets/art"]\n',
                encoding="utf-8",
            )
            calls: list[list[str]] = []

            def fake_run(ctx, command, **kwargs):  # noqa: ANN001
                calls.append([str(part) for part in command])
                return mock.Mock(returncode=1 if "info" in command else 0, stdout="", stderr="", tail=())

            ctx = ToolContext(project_root=root, dry_run=False)
            with mock.patch("fitoolset.tools.require_tools"), mock.patch("fitoolset.tools.run", side_effect=fake_run):
                summary = TOOLS["svn-tool"](ctx, {"action": "revert", "rule": "generated", "rulesFile": str(rules_file)})
            self.assertIn("generated/out", summary)
            self.assertTrue(any("revert" in call and "-R" in call for call in calls))

            ctx_dry = ToolContext(project_root=root, dry_run=True)
            with mock.patch("fitoolset.tools.require_tools"):
                skip_summary = TOOLS["svn-tool"](ctx_dry, {"action": "revert", "rule": "art", "rulesFile": str(rules_file)})
            self.assertIn("assets/art", skip_summary)

            with mock.patch("fitoolset.tools.require_tools"):
                with self.assertRaises(ToolError):
                    TOOLS["svn-tool"](ctx_dry, {"action": "revert", "rule": "generated"})

    def test_git_tool_pull_status_sync_and_clean(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".git").mkdir()
            calls: list[list[str]] = []

            def fake_run(ctx, command, **kwargs):  # noqa: ANN001
                calls.append([str(part) for part in command])
                return CommandResult(0, "## main\n M README.md\n", "", ())

            ctx = ToolContext(project_root=root)
            with mock.patch("fitoolset.tools.require_tools"), mock.patch("fitoolset.tools.run", side_effect=fake_run):
                out_st = TOOLS["git-tool"](ctx, {"action": "status"})
                out_pull = TOOLS["git-tool"](ctx, {"action": "pull", "rebase": True})
                out_clean = TOOLS["git-tool"](ctx, {"action": "clean"})
                out_sync = TOOLS["git-tool"](ctx, {"action": "sync", "branch": "main", "url": "https://example.com/repo.git"})

            self.assertIn("1 条改动", out_st)
            self.assertIn("Git pull 完成", out_pull)
            self.assertIn("clean", out_clean)
            self.assertIn("main", out_sync)
            self.assertTrue(any("--rebase" in c for c in calls))
            self.assertTrue(any(c[-2:] == ["clean", "-fd"] for c in calls))
            # 保留本机 credential.helper（由子进程环境 GIT_TERMINAL_PROMPT=0 + GCM_INTERACTIVE=never 禁弹窗）
            self.assertTrue(all("credential.helper=" not in c for c in calls))
            from fitoolset.runtime import build_child_env
            with mock.patch.dict(os.environ, {"GIT_ASKPASS": "/bin/echo"}, clear=False):
                env = build_child_env()
            self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")
            self.assertEqual(env["GCM_INTERACTIVE"], "never")
            if os.name == "nt":
                self.assertNotIn("GIT_ASKPASS", env)

    def test_git_tool_sync_clones_when_dir_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "new_clone"
            calls: list[list[str]] = []

            def fake_run(ctx, command, **kwargs):  # noqa: ANN001
                calls.append([str(part) for part in command])
                return CommandResult(0, "", "", ())

            ctx = ToolContext(project_root=target)
            with mock.patch("fitoolset.tools.require_tools"), mock.patch("fitoolset.tools.run", side_effect=fake_run):
                out = TOOLS["git-tool"](ctx, {"action": "sync", "url": "https://example.com/demo.git", "branch": "dev"})

            self.assertIn("Git clone 完成", out)
            self.assertEqual(calls[0][0], "git")
            self.assertIn("clone", calls[0])
            self.assertIn("https://example.com/demo.git", calls[0])
            self.assertTrue(any("dev" in c for c in calls))

    def test_tool_specs_drive_cli_root_validation_and_legacy_sets_removed(self) -> None:
        from fitoolset import cli, launcher, tools

        self.assertFalse(hasattr(tools, "OPTIONAL_ROOT_TOOLS"))
        self.assertFalse(hasattr(tools, "ALLOW_MISSING_ROOT_TOOLS"))
        self.assertFalse(hasattr(launcher, "APP_IDS"))
        self.assertEqual(set(tools.TOOL_SPECS.keys()), set(tools.TOOLS.keys()))
        self.assertEqual(tools.TOOL_SPECS["schedule-run"].root, "optional")
        self.assertEqual(tools.TOOL_SPECS["git-tool"].root, "allow_missing")
        self.assertEqual(tools.TOOL_SPECS["cmake-build"].root, "required")

        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "does-not-exist")
            # required 策略：缺 --project-root 或路径不存在均返回 64
            self.assertEqual(cli.run_cli(["cmake-build", "--dry-run"]), 64)
            self.assertEqual(cli.run_cli(["cmake-build", "--project-root", missing, "--dry-run"]), 64)
            # allow_missing 策略：路径不存在仍放行进入工具处理器
            seen: list[Path] = []
            with mock.patch.dict(cli.TOOLS, {"git-tool": lambda ctx, _args: (seen.append(ctx.project_root), "ok")[1]}):
                self.assertEqual(cli.run_cli(["git-tool", "--project-root", missing, "--dry-run"]), 0)
            self.assertEqual(seen, [Path(missing).resolve()])
            # optional 策略：省略 --project-root 放行进入工具处理器
            seen.clear()
            with mock.patch.dict(cli.TOOLS, {"schedule-run": lambda ctx, _args: (seen.append(ctx.project_root), "ok")[1]}):
                self.assertEqual(cli.run_cli(["schedule-run", "--dry-run"]), 0)
            self.assertEqual(len(seen), 1)

    def test_lock_hint_extraction_filters_ssh_and_svn_tmp(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wc_str = str(root).replace("\\", "/")
            locked_file = f"{wc_str}/Project/Assets/Plugins/AppCore.dll"
            svn_err = (
                f"svn: E720005: Can't move '{wc_str}/.svn/tmp/svn-1234' to '{locked_file}': "
                "Access is denied."
            )
            files = tools._extract_locked_files(svn_err, root)
            self.assertEqual(files, [locked_file])

            git_err = f"fatal: Unable to create '{root}/.git/index.lock': File exists."
            gfiles = tools._extract_locked_files(git_err, root)
            self.assertEqual(gfiles, [str(root / ".git" / "index.lock").replace("\\", "/")])

            ctx = ToolContext(project_root=root, dry_run=False)
            tools._attach_lock_hint(ctx, "git@github.com: Permission denied (publickey).", root)
            self.assertNotIn("lockHint", ctx.result_extra)

            tools._attach_lock_hint(ctx, svn_err, root)
            self.assertEqual(ctx.result_extra["lockHint"]["files"], [locked_file])
            self.assertTrue(ctx.result_extra["lockHint"]["needsRecovery"])

    def test_svn_tool_lock_recovery_and_hint_on_access_denied(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            wc = Path(tmp)
            (wc / ".svn").mkdir()
            calls: list[list[str]] = []

            def fake_run(_ctx, argv, **_kwargs):
                calls.append(list(argv))
                if "update" in argv:
                    msg = f"svn: E720005: Can't open file '{wc}/Project/AppCore.dll': Access is denied."
                    return mock.Mock(returncode=1, stdout="", tail=[msg])
                return mock.Mock(returncode=0, stdout="", tail=[])

            # 1) recover_lock_only：只跑 cleanup，不跑 update
            ctx_only = ToolContext(project_root=wc, dry_run=False, recover_lock_only=True)
            with mock.patch("fitoolset.tools.require_tools"), mock.patch("fitoolset.tools.run", side_effect=fake_run):
                msg = tools.cmd_svn_tool(ctx_only, {"action": "update"})
            self.assertIn("解锁恢复", msg)
            self.assertEqual(len(calls), 1)
            self.assertIn("cleanup", calls[0])

            # 2) 普通 update 撞 E720005：写 lockHint 且绝不盲目追加 cleanup
            calls.clear()
            ctx_fail = ToolContext(project_root=wc, dry_run=False)
            with mock.patch("fitoolset.tools.require_tools"), mock.patch("fitoolset.tools.run", side_effect=fake_run):
                with self.assertRaises(ToolError):
                    tools.cmd_svn_tool(ctx_fail, {"action": "update"})
            self.assertEqual(len(calls), 1)
            self.assertIn("update", calls[0])
            self.assertIn("lockHint", ctx_fail.result_extra)
            self.assertEqual(
                ctx_fail.result_extra["lockHint"]["files"],
                [str(wc / "Project" / "AppCore.dll").replace("\\", "/")],
            )

            # 3) FILAUNCHER_RECOVER_LOCK=1 重试：先 cleanup 再 update
            calls.clear()
            ctx_retry = ToolContext(project_root=wc, dry_run=False)
            with mock.patch.dict(os.environ, {"FILAUNCHER_RECOVER_LOCK": "1"}):
                with mock.patch("fitoolset.tools.require_tools"), mock.patch("fitoolset.tools.run", side_effect=lambda _c, a, **_k: (calls.append(list(a)), mock.Mock(returncode=0, stdout="", tail=[]))[1]):
                    tools.cmd_svn_tool(ctx_retry, {"action": "update"})
            self.assertEqual(len(calls), 2)
            self.assertIn("cleanup", calls[0])
            self.assertIn("update", calls[1])

    def test_git_tool_lock_recovery_and_cli_result_json_lock_hint(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            (repo / ".git").mkdir(parents=True)
            index_lock = repo / ".git" / "index.lock"
            index_lock.write_text("locked", encoding="utf-8")

            # FILAUNCHER_RECOVER_LOCK_ONLY=1 移除 index.lock 后立即返回
            ctx_only = ToolContext(project_root=repo, dry_run=False, recover_lock_only=True)
            res = tools.cmd_git_tool(ctx_only, {"action": "pull"})
            self.assertIn("index.lock", res)
            self.assertFalse(index_lock.exists())

            # cli.run_cli 在 ToolError 时把 ctx.result_extra["lockHint"] 透传进 --result-json
            result_json = Path(tmp) / "result.json"

            def fail_with_hint(ctx, _args):
                ctx.result_extra["lockHint"] = {"files": [str(index_lock)], "needsRecovery": True}
                raise ToolError("git locked", exit_code=1)

            with mock.patch.dict(cli.TOOLS, {"git-tool": fail_with_hint}):
                code = cli.run_cli(["git-tool", "--project-root", str(repo), "--result-json", str(result_json)])
            self.assertEqual(code, 1)
            payload = json.loads(result_json.read_text(encoding="utf-8"))
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["lockHint"]["files"], [str(index_lock)])
            self.assertTrue(payload["lockHint"]["needsRecovery"])

    def test_card_update_and_switch_branch_talk_to_launcher_loopback_api(self) -> None:
        import http.server
        import threading

        captured: list[tuple[str, str, str, dict]] = []
        token = "secret-token-123"

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def _handle(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                auth = self.headers.get("Authorization") or ""
                captured.append((self.command, self.path, auth, body))
                if auth != f"Bearer {token}":
                    self.send_response(403)
                    self.end_headers()
                    self.wfile.write(json.dumps({"error": "本机访问校验失败"}).encode("utf-8"))
                    return
                if self.command == "PATCH":
                    resp = {"id": "card-1", "name": body.get("name", "卡1"), "note": body.get("note", "")}
                elif self.path.endswith("/sync-branch"):
                    resp = {"ok": True, "branch": "App_2026", "project": {"id": "card-1", "name": "App_2026"}, "summary": "已同步至 App_2026"}
                else:
                    resp = {"ok": True, "skipped": False, "branch": body.get("branch", ""), "project": {"id": "card-1", "name": body.get("branch", "")}}
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(resp, ensure_ascii=False).encode("utf-8"))

            do_PATCH = _handle
            do_POST = _handle

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                data_dir = Path(tmp)
                (data_dir / "discovery.json").write_text(
                    json.dumps({"port": port, "token": token, "pid": os.getpid(), "version": 1}),
                    encoding="utf-8",
                )
                env = {"FILAUNCHER_DATA_DIR": str(data_dir), "FILAUNCHER_TASK_ID": "task-parent-9"}
                with mock.patch.dict(os.environ, env):
                    rc = cli.run_cli([
                        "card-update", "--project-id", "card-1",
                        "--name", "主干调试", "--note", "协议分支 dev",
                        "--meta-key", "proto", "--meta-label", "协议", "--meta-value", "dev", "--meta-tone", "ok",
                    ])
                    self.assertEqual(rc, 0)

                    rc2 = cli.run_cli([
                        "card-switch-branch", "--project-id", "card-1",
                        "--action", "prepare-target", "--branch", "App_2026", "--type", "full", "--rename", "auto",
                    ])
                    self.assertEqual(rc2, 0)

                    rc3 = cli.run_cli([
                        "card-switch-branch", "--project-id", "card-1", "--action", "sync",
                    ])
                    self.assertEqual(rc3, 0)

                self.assertEqual(len(captured), 3)
                self.assertEqual(captured[0][0], "PATCH")
                self.assertEqual(captured[0][1], "/api/projects/card-1")
                self.assertEqual(captured[0][3]["parentTaskId"], "task-parent-9")
                self.assertEqual(captured[0][3]["meta"]["proto"]["value"], "dev")
                self.assertEqual(captured[1][0], "POST")
                self.assertEqual(captured[1][1], "/api/projects/card-1/switch-branch")
                self.assertEqual(captured[1][3]["mode"], "prepare-target")
                self.assertEqual(captured[1][3]["workcopyType"], "full")
                self.assertEqual(captured[1][3]["parentTaskId"], "task-parent-9")
                self.assertEqual(captured[2][1], "/api/projects/card-1/sync-branch")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
