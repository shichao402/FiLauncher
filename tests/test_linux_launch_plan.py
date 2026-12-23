from __future__ import annotations

import os
import shlex
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from fitoolset import launcher
from fitoolset.launcher import INTERPRETERS, launch_plan, perform, track_for
from fitoolset.runtime import ToolContext, ToolError


class _FakePosixOs:
    """Proxy for os that presents name='posix' only to launcher.py without breaking stdlib pathlib on Windows."""

    def __init__(self, *, is_exec: bool, environ: dict[str, str] | None = None) -> None:
        self.name = "posix"
        self._is_exec = is_exec
        self._environ = environ

    @property
    def environ(self) -> dict[str, str]:
        return os.environ if self._environ is None else self._environ

    def access(self, path: os.PathLike[str] | str, mode: int) -> bool:
        return self._is_exec if mode == os.X_OK else os.access(path, mode)

    def __getattr__(self, item: str):
        return getattr(os, item)


def _posix_patches(*, is_exec: bool = False, platform: str | None = None, environ: dict[str, str] | None = None) -> ExitStack:
    stack = ExitStack()
    stack.enter_context(patch.object(launcher, "os", _FakePosixOs(is_exec=is_exec, environ=environ)))
    if platform is not None:
        stack.enter_context(patch.object(launcher.sys, "platform", platform))
    return stack


class LinuxLaunchPlanTests(unittest.TestCase):
    def test_interpreters_include_unix_names(self) -> None:
        for name in ("bash", "sh", "zsh", "python", "python3", "node"):
            self.assertIn(name, INTERPRETERS)
            self.assertEqual(track_for({}, Path(f"/usr/bin/{name}"), "exe"), "")

    def test_posix_extensionless_executable(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            binary = Path(temp) / "mytool"
            binary.write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
            with _posix_patches(is_exec=True):
                plan = launch_plan(
                    {"command": f'"{binary}" --arg "a b" --note "it\'s"', "cwd": "{projectRoot}"},
                    {"projectRoot": temp},
                )
            expected_argv = [str(binary), "--arg", "a b", "--note", "it's"]
            self.assertEqual(plan["kind"], "exe")
            self.assertEqual(plan["argv"], expected_argv)
            self.assertEqual(plan["commandLine"], shlex.join(expected_argv))
            self.assertEqual(plan["track"], str(binary))

    def test_posix_executable_sh_runs_directly(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / "build.sh"
            script.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
            with _posix_patches(is_exec=True):
                plan = launch_plan(
                    {"command": f'"{script}" {{projectRoot}}', "cwd": "{projectRoot}"},
                    {"projectRoot": temp},
                )
            expected_argv = [str(script), temp]
            self.assertEqual(plan["kind"], "exe")
            self.assertEqual(plan["argv"], expected_argv)
            self.assertEqual(plan["commandLine"], shlex.join(expected_argv))
            self.assertEqual(plan["track"], str(script))

    def test_posix_non_executable_sh_uses_bin_sh(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / "helper.sh"
            script.write_text("echo ok\n", encoding="utf-8")
            with _posix_patches(is_exec=False):
                plan = launch_plan(
                    {"command": f'"{script}" --flag "hello world"', "cwd": "{projectRoot}"},
                    {"projectRoot": temp},
                )
            expected_argv = ["/bin/sh", str(script), "--flag", "hello world"]
            self.assertEqual(plan["kind"], "shell")
            self.assertEqual(plan["argv"], expected_argv)
            self.assertEqual(plan["commandLine"], shlex.join(expected_argv))
            self.assertEqual(plan["track"], "")

    def test_posix_python_script_uses_python_variable(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / "tool.py"
            script.write_text("print('ok')\n", encoding="utf-8")
            for is_exec in (False, True):
                with self.subTest(is_exec=is_exec):
                    with _posix_patches(is_exec=is_exec):
                        plan = launch_plan(
                            {"command": f'"{script}" {{projectRoot}}', "cwd": "{projectRoot}"},
                            {"projectRoot": temp, "python": "/usr/bin/python3"},
                        )
                    expected_argv = ["/usr/bin/python3", str(script), temp]
                    self.assertEqual(plan["kind"], "python")
                    self.assertEqual(plan["argv"], expected_argv)
                    self.assertEqual(plan["commandLine"], shlex.join(expected_argv))
                    self.assertEqual(plan["track"], "")

    def test_posix_non_executable_unknown_file_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            for name in ("README.txt", "data"):
                target = Path(temp) / name
                target.write_text("plain text\n", encoding="utf-8")
                with self.subTest(name=name):
                    with _posix_patches(is_exec=False):
                        with self.assertRaises(ToolError) as caught:
                            launch_plan({"command": f'"{target}"', "cwd": "{projectRoot}"}, {"projectRoot": temp})
                    self.assertEqual(caught.exception.exit_code, 10)

    def test_posix_sh_interpreter_entry_not_tracked(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            fake_sh = Path(temp) / "bash"
            fake_sh.write_text("#!/bin/sh\n", encoding="utf-8")
            with _posix_patches(is_exec=True):
                plan = launch_plan(
                    {"command": f'"{fake_sh}" -c "echo ok"', "cwd": "{projectRoot}"},
                    {"projectRoot": temp},
                )
            self.assertEqual(plan["kind"], "exe")
            self.assertEqual(plan["track"], "")

    def test_open_directory_headless_posix_raises_clear_error(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            ctx = ToolContext(project_root=Path(temp))
            req = {
                "action": "directory",
                "settings": {},
                "project": {"id": "p1", "origin": "local", "root": temp},
            }
            env = {k: v for k, v in os.environ.items() if k not in ("DISPLAY", "WAYLAND_DISPLAY")}
            with (
                _posix_patches(platform="linux", environ=env),
                patch.object(launcher.shutil, "which", return_value="/usr/bin/xdg-open"),
            ):
                with self.assertRaises(ToolError) as caught:
                    perform(ctx, req)
            self.assertEqual(caught.exception.exit_code, 10)
            self.assertIn("打开目录", str(caught.exception))

    def test_open_directory_posix_without_xdg_open_raises_error(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            ctx = ToolContext(project_root=Path(temp))
            req = {
                "action": "directory",
                "settings": {},
                "project": {"id": "p1", "origin": "local", "root": temp},
            }
            with (
                _posix_patches(platform="linux", environ={"DISPLAY": ":0"}),
                patch.object(launcher.shutil, "which", return_value=None),
            ):
                with self.assertRaises(ToolError) as caught:
                    perform(ctx, req)
            self.assertEqual(caught.exception.exit_code, 10)

    def test_open_directory_posix_with_display_uses_xdg_open(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            ctx = ToolContext(project_root=Path(temp))
            req = {
                "action": "directory",
                "settings": {},
                "project": {"id": "p1", "origin": "local", "root": temp},
            }
            with (
                _posix_patches(platform="linux", environ={"DISPLAY": ":0"}),
                patch.object(launcher.shutil, "which", return_value="/usr/bin/xdg-open"),
                patch.object(launcher, "inspect_project", return_value={"state": "ready"}),
            ):
                res = perform(ctx, req)
            self.assertTrue(res["deferredLaunch"])
            self.assertEqual(res["plan"]["argv"], ["/usr/bin/xdg-open", temp])

    def test_open_directory_macos_uses_open(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            ctx = ToolContext(project_root=Path(temp))
            req = {
                "action": "directory",
                "settings": {},
                "project": {"id": "p1", "origin": "local", "root": temp},
            }
            with (
                _posix_patches(platform="darwin"),
                patch.object(launcher.shutil, "which", return_value="/usr/bin/open"),
                patch.object(launcher, "inspect_project", return_value={"state": "ready"}),
            ):
                res = perform(ctx, req)
            self.assertTrue(res["deferredLaunch"])
            self.assertEqual(res["plan"]["argv"], ["/usr/bin/open", temp])

    @unittest.skipUnless(os.name == "nt", "Windows behavior check")
    def test_windows_launch_plan_unchanged(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            script = Path(temp) / "run.sh"
            script.write_text("echo nope\n", encoding="utf-8")
            with self.assertRaises(ToolError):
                launch_plan({"command": str(script), "cwd": "{projectRoot}"}, {"projectRoot": temp})
            plan = launch_plan(
                {"command": f'"{sys.executable}" --x "a b"', "cwd": "{projectRoot}"},
                {"projectRoot": temp},
            )
            self.assertEqual(plan["kind"], "exe")
            self.assertEqual(plan["argv"], [sys.executable, "--x", "a b"])


if __name__ == "__main__":
    unittest.main()
