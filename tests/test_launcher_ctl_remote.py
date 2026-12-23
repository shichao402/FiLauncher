from __future__ import annotations

import http.server
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path, PosixPath, WindowsPath
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset import launcher_ctl


class _MockRemoteServer:
    def __init__(self, token: str = "remote-secret-token-9876") -> None:
        self.token = token
        self.requests: list[dict[str, Any]] = []
        self.health_payload: dict[str, Any] = {
            "ok": True,
            "name": "FiLauncher",
            "version": "1.2.3",
            "platform": "linux",
            "mode": "headless",
            "hostname": "build-node-01",
            "capabilities": {
                "desktop": False,
                "guiLaunch": False,
                "openDirectory": False,
                "palette": False,
                "updater": False,
                "depsInstall": True,
                "occupancy": False,
            },
        }
        self.redirect_target: str | None = None
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def _make_handler(self):
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:
                parent.requests.append({
                    "method": "GET",
                    "path": self.path,
                    "host": self.headers.get("Host") or "",
                    "auth": self.headers.get("Authorization") or "",
                })
                if self.path == "/redirect":
                    self.send_response(302)
                    self.send_header("Location", parent.redirect_target or "/api/health")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if self.path == "/unauth":
                    self._send_json(401, {"error": "unauthorized"})
                    return
                if self.headers.get("Authorization") != f"Bearer {parent.token}":
                    self._send_json(403, {"error": "forbidden"})
                    return
                if self.path == "/api/health":
                    self._send_json(200, parent.health_payload)
                    return
                self._send_json(404, {"error": "not found", "errorCode": "REQUEST_REJECTED"})

            def _send_json(self, status: int, data: Any) -> None:
                encoded = json.dumps(data, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        return Handler

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def _run_ctl(argv: list[str], *, stdin_text: str | None = None) -> tuple[int, str, str]:
    out = io.StringIO()
    err = io.StringIO()
    if stdin_text is not None:
        with mock.patch.object(sys, "stdin", io.StringIO(stdin_text)), redirect_stdout(out), redirect_stderr(err):
            rc = launcher_ctl.main(argv)
    else:
        with redirect_stdout(out), redirect_stderr(err):
            rc = launcher_ctl.main(argv)
    return rc, out.getvalue(), err.getvalue()


class LauncherCtlRemoteTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.remotes_file = Path(self.tmp.name) / "remotes.json"
        self.srv = _MockRemoteServer()
        self.srv.start()
        self.base_url = f"http://127.0.0.1:{self.srv.port}"
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "FILAUNCHER_REMOTES_FILE": str(self.remotes_file),
                "FILAUNCHER_URL": "",
                "FILAUNCHER_TOKEN": "",
                "FILAUNCHER_REMOTE": "",
            },
            clear=False,
        )
        self.env_patch.start()

    def tearDown(self) -> None:
        self.env_patch.stop()
        self.srv.stop()
        self.tmp.cleanup()

    def test_url_and_token_before_and_after_subcommand(self) -> None:
        for argv in (
            ["--url", self.base_url, "--token", self.srv.token, "health", "--json"],
            ["health", "--endpoint", self.base_url, "--token", self.srv.token, "--json"],
        ):
            self.srv.requests.clear()
            rc, out, err = _run_ctl(argv)
            self.assertEqual(rc, 0, msg=err)
            payload = json.loads(out)
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["platform"], "linux")
            self.assertEqual(payload["mode"], "headless")
            self.assertEqual(payload["hostname"], "build-node-01")
            self.assertIn("depsInstall", payload["capabilities"])
            self.assertEqual(len(self.srv.requests), 1)
            req = self.srv.requests[0]
            self.assertEqual(req["path"], "/api/health")
            self.assertNotIn("token", req["path"])
            self.assertEqual(req["auth"], f"Bearer {self.srv.token}")
            self.assertEqual(req["host"], f"127.0.0.1:{self.srv.port}")

    def test_health_human_output_surfaces_new_fields(self) -> None:
        rc, out, err = _run_ctl(["--url", self.base_url, "--token", self.srv.token, "health"])
        self.assertEqual(rc, 0, msg=err)
        self.assertIn("FiLauncher 1.2.3", out)
        self.assertIn(self.base_url, out)
        self.assertIn("platform:     linux", out)
        self.assertIn("mode:         headless", out)
        self.assertIn("hostname:     build-node-01", out)
        self.assertIn("capabilities:", out)
        self.assertIn("on=depsInstall", out)
        self.assertIn("off=", out)
        self.assertIn("desktop", out)

    def test_env_vars_url_and_token(self) -> None:
        with mock.patch.dict(os.environ, {"FILAUNCHER_URL": self.base_url, "FILAUNCHER_TOKEN": self.srv.token}):
            rc, out, err = _run_ctl(["health", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertTrue(json.loads(out)["ok"])
        self.assertEqual(self.srv.requests[-1]["auth"], f"Bearer {self.srv.token}")

    def test_natural_host_header_sent_for_remote_url(self) -> None:
        url = f"http://localhost:{self.srv.port}"
        rc, _out, err = _run_ctl(["--url", url, "--token", self.srv.token, "health", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertEqual(self.srv.requests[-1]["host"], f"localhost:{self.srv.port}")

    def test_redirects_are_disabled(self) -> None:
        client = launcher_ctl.LauncherClient(url=self.base_url, token=self.srv.token)
        with self.assertRaises(launcher_ctl.CtlError) as caught:
            client.request("GET", "/redirect")
        self.assertEqual(caught.exception.exit_code, launcher_ctl.EXIT_REQUEST_REJECTED)
        self.assertEqual(len(self.srv.requests), 1)
        self.assertEqual(self.srv.requests[0]["path"], "/redirect")

    def test_http_401_and_403_map_to_auth_failed(self) -> None:
        client_401 = launcher_ctl.LauncherClient(url=self.base_url, token=self.srv.token)
        with self.assertRaises(launcher_ctl.CtlError) as caught:
            client_401.request("GET", "/unauth")
        self.assertEqual(caught.exception.exit_code, launcher_ctl.EXIT_AUTH_FAILED)
        self.assertEqual(caught.exception.error_code, "AUTH_FAILED")

        rc, out, _err = _run_ctl(["--url", self.base_url, "--token", "wrong-token", "health", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_AUTH_FAILED)
        self.assertEqual(json.loads(out)["errorCode"], "AUTH_FAILED")

    def test_rejects_token_in_url_query_and_missing_token(self) -> None:
        rc, out, _err = _run_ctl(["--url", f"{self.base_url}?token=leak", "--token", "abc", "health", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_INVALID_PARAMS)
        self.assertEqual(json.loads(out)["errorCode"], "INVALID_PARAMS")

        rc2, out2, _err2 = _run_ctl(["--url", self.base_url, "health", "--json"])
        self.assertEqual(rc2, launcher_ctl.EXIT_AUTH_FAILED)
        self.assertEqual(json.loads(out2)["errorCode"], "AUTH_FAILED")

        rc3, out3, _err3 = _run_ctl(["--url", self.base_url, "--remote", "lab", "health", "--json"])
        self.assertEqual(rc3, launcher_ctl.EXIT_INVALID_PARAMS)
        self.assertEqual(json.loads(out3)["errorCode"], "INVALID_PARAMS")

    def test_remotes_add_list_use_and_remove_masks_token(self) -> None:
        rc, out, err = _run_ctl(
            ["remotes", "add", "lab-linux", "--url", f"{self.base_url}/", "--token", self.srv.token, "--json"]
        )
        self.assertEqual(rc, 0, msg=err)
        self.assertNotIn(self.srv.token, out)
        self.assertTrue(self.remotes_file.is_file())
        saved = json.loads(self.remotes_file.read_text(encoding="utf-8"))
        self.assertEqual(saved["remotes"]["lab-linux"]["url"], self.base_url)
        self.assertEqual(saved["remotes"]["lab-linux"]["token"], self.srv.token)

        # list JSON & human must mask token
        rc, out_json, err = _run_ctl(["remotes", "list", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertNotIn(self.srv.token, out_json)
        listed = json.loads(out_json)
        self.assertEqual(listed["remotes"][0]["name"], "lab-linux")
        self.assertEqual(listed["remotes"][0]["token"], "***")
        self.assertTrue(listed["remotes"][0]["hasToken"])

        rc, out_txt, err = _run_ctl(["remotes", "list"])
        self.assertEqual(rc, 0, msg=err)
        self.assertIn("lab-linux", out_txt)
        self.assertIn(self.base_url, out_txt)
        self.assertIn("***", out_txt)
        self.assertNotIn(self.srv.token, out_txt)

        # use saved remote via --remote flag and FILAUNCHER_REMOTE env
        rc, out, err = _run_ctl(["--remote", "lab-linux", "health", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertTrue(json.loads(out)["ok"])
        self.assertEqual(self.srv.requests[-1]["auth"], f"Bearer {self.srv.token}")

        with mock.patch.dict(os.environ, {"FILAUNCHER_REMOTE": "lab-linux"}):
            rc, out, err = _run_ctl(["health", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertTrue(json.loads(out)["ok"])

        # CLI --url wins over env FILAUNCHER_REMOTE
        with mock.patch.dict(os.environ, {"FILAUNCHER_REMOTE": "does-not-exist", "FILAUNCHER_TOKEN": self.srv.token}):
            rc, out, err = _run_ctl(["--url", self.base_url, "health", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertTrue(json.loads(out)["ok"])

        # remove remote
        rc, out, err = _run_ctl(["remotes", "remove", "lab-linux", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertTrue(json.loads(out)["removed"])

        # remove missing remote exits 20
        rc, out, _err = _run_ctl(["remotes", "remove", "lab-linux", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_NO_MATCHING)
        self.assertEqual(json.loads(out)["errorCode"], "REMOTE_NOT_FOUND")

    def test_remotes_add_token_env_and_stdin(self) -> None:
        with mock.patch.dict(os.environ, {"MY_NODE_TOKEN": "env-tok-1"}):
            rc, out, err = _run_ctl(
                ["remotes", "add", "node-env", "--url", self.base_url, "--token-env", "MY_NODE_TOKEN"]
            )
        self.assertEqual(rc, 0, msg=err)
        self.assertNotIn("env-tok-1", out)

        rc, out, err = _run_ctl(
            ["remotes", "add", "node-stdin", "--url", self.base_url, "--token-stdin"],
            stdin_text="stdin-tok-2\n",
        )
        self.assertEqual(rc, 0, msg=err)
        self.assertNotIn("stdin-tok-2", out)

        saved = launcher_ctl.load_remotes(self.remotes_file)
        self.assertEqual(saved["node-env"]["token"], "env-tok-1")
        self.assertEqual(saved["node-stdin"]["token"], "stdin-tok-2")

    def test_remotes_path_defaults_and_posix_chmod_0600(self) -> None:
        native_path = WindowsPath if os.name == "nt" else PosixPath
        with mock.patch.dict(os.environ, {"FILAUNCHER_REMOTES_FILE": "", "XDG_CONFIG_HOME": ""}, clear=False):
            with (
                mock.patch.object(launcher_ctl.os, "name", "posix"),
                mock.patch.object(launcher_ctl, "Path", native_path),
            ):
                path = launcher_ctl.resolve_remotes_path()
                self.assertEqual(path, native_path.home() / ".config" / "filauncher" / "remotes.json")
            with (
                mock.patch.object(launcher_ctl.os, "name", "nt"),
                mock.patch.object(launcher_ctl, "Path", native_path),
                mock.patch.dict(os.environ, {"APPDATA": r"C:\Users\demo\AppData\Roaming"}, clear=False),
            ):
                path = launcher_ctl.resolve_remotes_path()
                self.assertEqual(path, native_path(r"C:\Users\demo\AppData\Roaming") / "FiLauncher" / "remotes.json")

        target = native_path(self.tmp.name) / "posix-remotes.json"
        chmod_calls: list[tuple[Any, int]] = []
        with (
            mock.patch.object(launcher_ctl.os, "name", "posix"),
            mock.patch.object(launcher_ctl, "Path", native_path),
            mock.patch.object(launcher_ctl.os, "chmod", side_effect=lambda p, m: chmod_calls.append((p, m))),
        ):
            launcher_ctl.save_remotes({"a": {"url": self.base_url, "token": "tok"}}, target)
        self.assertTrue(any(native_path(p) == target and mode == 0o600 for p, mode in chmod_calls))

    def test_default_loopback_discovery_still_works(self) -> None:
        data_dir = Path(self.tmp.name) / "data"
        data_dir.mkdir()
        (data_dir / "discovery.json").write_text(
            json.dumps({"port": self.srv.port, "token": self.srv.token, "pid": os.getpid(), "version": 1}),
            encoding="utf-8",
        )
        rc, out, err = _run_ctl(["--data-dir", str(data_dir), "health", "--json"])
        self.assertEqual(rc, 0, msg=err)
        self.assertTrue(json.loads(out)["ok"])
        self.assertEqual(self.srv.requests[-1]["host"], f"127.0.0.1:{self.srv.port}")
        self.assertEqual(self.srv.requests[-1]["auth"], f"Bearer {self.srv.token}")


if __name__ == "__main__":
    unittest.main()
