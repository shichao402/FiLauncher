from __future__ import annotations

import http.server
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset import cli, launcher_ctl


class _MockLauncherServer:
    """Local 127.0.0.1:0 ThreadingHTTPServer simulating FiLauncher's loopback HTTP API."""

    def __init__(self, token: str = "test-bearer-token-xyz") -> None:
        self.token = token
        self.requests: list[dict[str, Any]] = []
        self.task_polls: dict[str, int] = {}
        self.handlers: dict[tuple[str, str], Any] = {}
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), self._make_handler())
        self.port = self.server.server_address[1]
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def _make_handler(self):
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def _dispatch(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                raw_body = self.rfile.read(length).decode("utf-8") if length else ""
                body = json.loads(raw_body) if raw_body.strip() else {}
                host = self.headers.get("Host") or ""
                auth = self.headers.get("Authorization") or ""
                parent.requests.append({
                    "method": self.command,
                    "path": self.path,
                    "host": host,
                    "auth": auth,
                    "body": body,
                })

                expected_host = f"127.0.0.1:{parent.port}"
                if host != expected_host or auth != f"Bearer {parent.token}":
                    self._send_json(403, {"error": "本机访问校验失败"})
                    return

                path_no_query = self.path.split("?", 1)[0]
                handler = parent.handlers.get((self.command, self.path)) or parent.handlers.get((self.command, path_no_query))
                if handler is None:
                    self._send_json(404, {"error": f"未配置路由: {self.command} {self.path}", "errorCode": "REQUEST_REJECTED"})
                    return

                status, resp = handler(self.path, body)
                self._send_json(status, resp)

            def _send_json(self, status: int, data: Any) -> None:
                encoded = json.dumps(data, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            do_GET = _dispatch
            do_POST = _dispatch
            do_PATCH = _dispatch
            do_PUT = _dispatch
            do_DELETE = _dispatch

        return Handler

    def route(self, method: str, path: str, fn: Any) -> None:
        self.handlers[(method.upper(), path)] = fn

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def write_discovery(self, data_dir: Path, *, token: str | None = None, port: int | None = None) -> Path:
        data_dir.mkdir(parents=True, exist_ok=True)
        path = data_dir / "discovery.json"
        path.write_text(
            json.dumps({
                "port": self.port if port is None else port,
                "token": self.token if token is None else token,
                "pid": os.getpid(),
                "version": 1,
            }),
            encoding="utf-8",
        )
        return path


def _run_ctl(argv: list[str]) -> tuple[int, str, str]:
    out = io.StringIO()
    err = io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        rc = launcher_ctl.main(argv)
    return rc, out.getvalue(), err.getvalue()


class LauncherCtlTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name) / "FiLauncher"
        self.srv = _MockLauncherServer()
        self.srv.route("GET", "/api/health", lambda _p, _b: (200, {"ok": True, "name": "FiLauncher", "version": "0.9.0"}))
        self.srv.start()
        self.srv.write_discovery(self.data_dir)
        self._orig_poll = launcher_ctl.POLL_INTERVAL
        launcher_ctl.POLL_INTERVAL = 0.01

    def tearDown(self) -> None:
        launcher_ctl.POLL_INTERVAL = self._orig_poll
        self.srv.stop()
        self.tmp.cleanup()

    # ---------- Service discovery, loopback headers & auth ----------

    def test_health_sends_exact_loopback_headers_and_json_output(self) -> None:
        rc, out, err = _run_ctl(["--data-dir", str(self.data_dir), "health", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(err, "")
        payload = json.loads(out)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["name"], "FiLauncher")

        self.assertEqual(len(self.srv.requests), 1)
        req = self.srv.requests[0]
        self.assertEqual(req["method"], "GET")
        self.assertEqual(req["path"], "/api/health")
        self.assertEqual(req["host"], f"127.0.0.1:{self.srv.port}")
        self.assertEqual(req["auth"], f"Bearer {self.srv.token}")

    def test_missing_discovery_exits_10_with_structured_json(self) -> None:
        missing_dir = Path(self.tmp.name) / "nonexistent"
        rc, out, err = _run_ctl(["--data-dir", str(missing_dir), "health", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_NOT_RUNNING)
        self.assertEqual(err, "")
        payload = json.loads(out)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errorCode"], "LAUNCHER_NOT_RUNNING")

    def test_dev_flavor_resolves_dev_data_directory(self) -> None:
        with mock.patch.dict(os.environ, {"LOCALAPPDATA": self.tmp.name, "FILAUNCHER_DATA_DIR": ""}, clear=False):
            dev_path = launcher_ctl.resolve_discovery_path(flavor="dev")
            stable_path = launcher_ctl.resolve_discovery_path(flavor="stable")
        self.assertEqual(dev_path, Path(self.tmp.name) / "FiLauncher Dev Data" / "discovery.json")
        self.assertEqual(stable_path, Path(self.tmp.name) / "FiLauncher" / "discovery.json")

    def test_auth_failed_http_403_exits_11(self) -> None:
        self.srv.write_discovery(self.data_dir, token="wrong-token")
        rc, out, _err = _run_ctl(["health", "--data-dir", str(self.data_dir), "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_AUTH_FAILED)
        payload = json.loads(out)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errorCode"], "AUTH_FAILED")

    # ---------- list ----------

    def test_list_filters_client_side(self) -> None:
        cards = [
            {
                "id": "card-1",
                "name": "Trunk Full",
                "origin": "pool",
                "branch": "trunk",
                "workcopyType": "full",
                "linkName": "trunk-verify",
                "tags": ["verify", "nightly"],
                "inspection": {"state": "ready", "physicalPath": "G:/slots/s01"},
                "occupancy": {"state": "idle"},
            },
            {
                "id": "card-2",
                "name": "Local Tiny",
                "origin": "direct",
                "branch": "release_1",
                "workcopyType": "tiny",
                "tags": ["dev"],
                "root": "D:/wc/local",
                "inspection": {"state": "ready", "physicalPath": "D:/wc/local"},
                "occupancy": None,
            },
        ]
        self.srv.route("GET", "/api/projects", lambda _p, _b: (200, cards))

        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "list", "--branch", "trunk", "--type", "full", "--tag", "Verify", "--origin", "pool", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["count"], 1)
        self.assertEqual(data["projects"][0]["id"], "card-1")

    # ---------- resolve ----------

    def test_resolve_filters_and_print_paths(self) -> None:
        def handle_resolve(_p: str, body: dict[str, Any]):
            return 200, {
                "ok": True,
                "project": {"id": "card-trunk"},
                "workspace": {
                    "projectId": "card-trunk",
                    "name": "trunk-verify",
                    "origin": "pool",
                    "poolId": "main-pool",
                    "branch": "trunk",
                    "workcopyType": "full",
                    "linkName": "trunk-verify",
                    "state": "ready",
                    "workPath": "D:/Pool/work/trunk-verify",
                    "physicalPath": "G:/Slots/s05",
                    "recommendedProcessPath": "G:/Slots/s05",
                    "pathNote": "use physicalPath for processes",
                    "revision": 867933,
                    "dirty": False,
                    "svnUrl": "https://svn/trunk",
                    "slotId": "s05",
                    "subRepos": [],
                    "occupied": False,
                    "holds": {},
                    "tools": [{"id": "cmake-build", "label": "CMake"}],
                },
                "hold": {"holdId": "filauncher-agent:lv-1", "summary": "held"} if body.get("hold") else None,
                "candidates": [],
            }

        self.srv.route("POST", "/api/projects/resolve", handle_resolve)

        # Full filter payload + --hold
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "resolve",
            "--branch", "trunk",
            "--type", "full",
            "--tag", "verify",
            "--tag", "demo",
            "--pool", "main-pool",
            "--idle-only",
            "--prepare",
            "--hold",
            "--holder", "lv-1",
            "--owner-pid", "4321",
            "--label", "ci check",
            "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        data = json.loads(out)
        self.assertEqual(data["workspace"]["physicalPath"], "G:/Slots/s05")
        sent = self.srv.requests[-1]["body"]
        self.assertEqual(sent["branch"], "trunk")
        self.assertEqual(sent["workcopyType"], "full")
        self.assertEqual(sent["tags"], ["verify", "demo"])
        self.assertEqual(sent["poolId"], "main-pool")
        self.assertTrue(sent["idleOnly"])
        self.assertTrue(sent["autoPrepare"])
        self.assertTrue(sent["hold"])
        self.assertEqual(sent["holder"], "lv-1")
        self.assertEqual(sent["ownerPid"], 4321)
        self.assertEqual(sent["label"], "ci check")

        # --print-physical-path
        rc2, out2, _ = _run_ctl(["--data-dir", str(self.data_dir), "resolve", "--link", "trunk-verify", "--print-physical-path"])
        self.assertEqual(rc2, launcher_ctl.EXIT_OK)
        self.assertEqual(out2.strip(), "G:/Slots/s05")

        # --print-work-path
        rc3, out3, _ = _run_ctl(["--data-dir", str(self.data_dir), "resolve", "--link", "trunk-verify", "--print-work-path"])
        self.assertEqual(rc3, launcher_ctl.EXIT_OK)
        self.assertEqual(out3.strip(), "D:/Pool/work/trunk-verify")

    def test_resolve_target_revision_and_all_table_column(self) -> None:
        def handle_resolve(_p: str, body: dict[str, Any]):
            return 200, {
                "ok": True,
                "project": {"id": "c-near"},
                "workspace": {"projectId": "c-near", "revision": 891200},
                "hold": None,
                "candidates": [
                    {"projectId": "c-near", "name": "near", "branch": "trunk", "revision": 891200, "linkName": "s05", "workcopyType": "full", "state": "ready", "occupied": False},
                    {"projectId": "c-far", "name": "far", "branch": "trunk", "revision": 867933, "linkName": "s06", "workcopyType": "full", "state": "ready", "occupied": False},
                ],
            }

        self.srv.route("POST", "/api/projects/resolve", handle_resolve)
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "resolve",
            "--branch", "trunk",
            "--target-revision", "891263",
            "--all",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(self.srv.requests[-1]["body"]["targetRevision"], 891263)
        self.assertIn("REVISION", out)
        self.assertIn("891200", out)
        self.assertIn("867933", out)

    def test_resolve_error_codes_map_to_deterministic_exits(self) -> None:
        cases = [
            ("NO_MATCHING_WORKSPACE", launcher_ctl.EXIT_NO_MATCHING),
            ("WORKSPACE_BUSY", launcher_ctl.EXIT_BUSY),
            ("WORKSPACE_UNMOUNTED", launcher_ctl.EXIT_UNMOUNTED),
            ("WORKSPACE_DIRTY", launcher_ctl.EXIT_DIRTY),
            ("INSPECTION_BUSY", launcher_ctl.EXIT_BUSY),
            ("inspection_busy", launcher_ctl.EXIT_BUSY),
            ("TOOL_NOT_FOUND", launcher_ctl.EXIT_NO_MATCHING),
            ("TOOL_NOT_EXPOSED", launcher_ctl.EXIT_REQUEST_REJECTED),
            ("TOOL_NOT_ALLOWED", launcher_ctl.EXIT_REQUEST_REJECTED),
        ]
        for code, expected_exit in cases:
            with self.subTest(errorCode=code):
                self.srv.route(
                    "POST",
                    "/api/projects/resolve",
                    lambda _p, _b, c=code: (400, {"error": f"err {c}", "errorCode": c}),
                )
                rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "resolve", "--branch", "x", "--json"])
                self.assertEqual(rc, expected_exit)
                payload = json.loads(out)
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["errorCode"], code.upper())

    # ---------- tools, hold, unhold (by --id and --link) ----------

    def test_tools_hold_unhold_by_id_and_link(self) -> None:
        self.srv.route("POST", "/api/projects/resolve", lambda _p, b: (200, {
            "ok": True,
            "project": {"id": "card-99"},
            "workspace": {"projectId": "card-99", "linkName": b.get("linkName", "trunk-verify")},
        }))
        self.srv.route("GET", "/api/projects/card-99/tools", lambda _p, _b: (200, {
            "ok": True,
            "projectId": "card-99",
            "tools": [{"id": "cmake-build", "label": "CMake", "kind": "tool", "runMode": "captured", "mutex": ["build"]}],
        }))
        self.srv.route("POST", "/api/projects/card-99/hold", lambda _p, b: (200, {
            "ok": True,
            "holdId": f"filauncher-agent:{b['holder']}",
            "slot": "s02",
            "physicalPath": "G:/Slots/s02",
            "ttl": b.get("ttl", "30m"),
            "mode": b.get("mode", "exclusive"),
            "expiresAt": "2026-12-22T05:30:00Z",
            "ownerPid": b.get("ownerPid"),
            "label": b.get("label", ""),
            "summary": "已加保护",
        }))
        self.srv.route("POST", "/api/projects/card-99/unhold", lambda _p, b: (200, {
            "ok": True,
            "holdId": b.get("holdId") or f"filauncher-agent:{b.get('holder', '')}",
            "removed": True,
            "summary": "已释放保护",
        }))

        # tools via --link (default exposed only, and --all)
        rc_t, out_t, _ = _run_ctl(["--data-dir", str(self.data_dir), "tools", "--link", "trunk-verify", "--json"])
        self.assertEqual(rc_t, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out_t)["tools"][0]["id"], "cmake-build")
        self.assertTrue(self.srv.requests[-2]["body"].get("allowUnmounted"))
        self.assertEqual(self.srv.requests[-1]["path"], "/api/projects/card-99/tools")

        rc_ta, _out_ta, _ = _run_ctl(["--data-dir", str(self.data_dir), "tools", "--id", "card-99", "--all", "--json"])
        self.assertEqual(rc_ta, launcher_ctl.EXIT_OK)
        self.assertEqual(self.srv.requests[-1]["path"], "/api/projects/card-99/tools?all=true")

        # hold via --id with explicit --owner-pid
        rc_h1, out_h1, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "hold", "--id", "card-99", "--holder", "agent-a", "--owner-pid", "9001", "--label", "test", "--json",
        ])
        self.assertEqual(rc_h1, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out_h1)["holdId"], "filauncher-agent:agent-a")
        self.assertEqual(
            self.srv.requests[-1]["body"],
            {"holder": "agent-a", "ttl": "30m", "mode": "exclusive", "ownerPid": 9001, "label": "test"},
        )

        # hold via --link (pure TTL hold: no ownerPid sent when omitted)
        rc_h2, out_h2, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "hold", "--link", "trunk-verify", "--holder", "agent-b", "--ttl", "1h", "--mode", "attach", "--json",
        ])
        self.assertEqual(rc_h2, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out_h2)["holdId"], "filauncher-agent:agent-b")
        sent_h2 = self.srv.requests[-1]["body"]
        self.assertEqual(sent_h2, {"holder": "agent-b", "ttl": "1h", "mode": "attach"})
        self.assertNotIn("ownerPid", sent_h2)

        # unhold via --id + --hold-id
        rc_u1, out_u1, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "unhold", "--id", "card-99", "--hold-id", "filauncher-agent:agent-a", "--json",
        ])
        self.assertEqual(rc_u1, launcher_ctl.EXIT_OK)
        self.assertTrue(json.loads(out_u1)["removed"])
        self.assertEqual(self.srv.requests[-1]["body"], {"holdId": "filauncher-agent:agent-a"})

        # unhold via --link + --holder
        rc_u2, out_u2, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "unhold", "--link", "trunk-verify", "--holder", "agent-b", "--json",
        ])
        self.assertEqual(rc_u2, launcher_ctl.EXIT_OK)
        self.assertEqual(self.srv.requests[-1]["body"], {"holder": "agent-b"})

    # ---------- inspect ----------

    def test_inspect_polls_until_done_and_returns_workspace(self) -> None:
        polls = {"n": 0}
        self.srv.route("POST", "/api/projects/resolve", lambda _p, _b: (200, {
            "ok": True,
            "project": {"id": "card-5"},
            "workspace": {"projectId": "card-5", "state": "ready", "physicalPath": "G:/Slots/s05", "revision": 100},
        }))
        self.srv.route("POST", "/api/projects/card-5/inspect", lambda _p, _b: (200, {"taskId": "insp-1", "state": "queued"}))

        def get_task(_p: str, _b: dict[str, Any]):
            polls["n"] += 1
            if polls["n"] == 1:
                return 200, {"id": "insp-1", "state": "working", "message": "检查中"}
            return 200, {"id": "insp-1", "state": "succeeded", "message": "核验完成"}

        self.srv.route("GET", "/api/tasks/insp-1", get_task)

        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "inspect", "--link", "trunk-verify", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["workspace"]["revision"], 100)
        self.assertEqual(polls["n"], 2)

    # ---------- run (--wait done, --wait failed with log tail, --preview, invalid --param) ----------

    def test_run_wait_working_to_done_exits_0(self) -> None:
        polls = {"n": 0}
        self.srv.route("POST", "/api/projects/card-1/open", lambda _p, _b: (200, {
            "taskId": "task-ok",
            "state": "queued",
            "logId": "log-ok",
        }))

        def poll_ok(_p: str, _b: dict[str, Any]):
            polls["n"] += 1
            if polls["n"] == 1:
                return 200, {"id": "task-ok", "state": "working", "logId": "log-ok"}
            return 200, {"id": "task-ok", "state": "done", "message": "构建成功", "logId": "log-ok"}

        self.srv.route("GET", "/api/tasks/task-ok", poll_ok)
        self.srv.route("GET", "/api/logs/log-ok/content", lambda _p, _b: (200, {"text": "line 1\nBuild succeeded\n"}))

        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "run", "--id", "card-1", "--tool", "cmake-build",
            "--param", "config=Debug", "--param", "target=AppCore_Editor",
            "--wait", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        data = json.loads(out)
        self.assertTrue(data["ok"])
        self.assertEqual(data["state"], "done")
        self.assertEqual(data["logTail"], ["line 1", "Build succeeded"])
        open_req = next(r for r in self.srv.requests if r["path"] == "/api/projects/card-1/open")
        self.assertEqual(open_req["body"], {
            "appId": "cmake-build",
            "caller": "agent",
            "paramValues": {"config": "Debug", "target": "AppCore_Editor"},
        })

    def test_run_wait_working_to_failed_exits_30_with_log_tail_fallback(self) -> None:
        polls = {"n": 0}
        self.srv.route("POST", "/api/apps/unity-test/run", lambda _p, _b: (200, {
            "taskId": "task-fail",
            "state": "queued",
            "logId": "log-fail",
        }))

        def poll_fail(_p: str, _b: dict[str, Any]):
            polls["n"] += 1
            if polls["n"] == 1:
                return 200, {"id": "task-fail", "state": "working", "logId": "log-fail"}
            return 200, {"id": "task-fail", "state": "failed", "message": "测试失败 exit=1", "logId": "log-fail"}

        self.srv.route("GET", "/api/tasks/task-fail", poll_fail)
        # Simulate server returning tail lines from GET /api/logs/{logId} when /content is absent
        self.srv.route("GET", "/api/logs/log-fail", lambda _p, _b: (200, {"lines": ["[ERR] Assertion failed", "exit 1"]}))

        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "run", "--standalone", "--tool", "unity-test", "--param", "suite=smoke", "--wait", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_TOOL_FAILED)
        data = json.loads(out)
        self.assertFalse(data["ok"])
        self.assertEqual(data["errorCode"], "TOOL_FAILED")
        self.assertEqual(data["logTail"], ["[ERR] Assertion failed", "exit 1"])

    def test_run_preview_handles_async_and_sync_responses(self) -> None:
        # 1) Direct synchronous response
        self.srv.route("POST", "/api/projects/card-1/preview", lambda _p, b: (200, {
            "ok": True,
            "plan": {"argv": ["cmake", "--build", "--config", b["paramValues"]["config"]]},
        }))
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "run", "--id", "card-1", "--tool", "cmake-build", "--param", "config=Release", "--preview", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["plan"]["argv"][-1], "Release")

        # 2) Async task receipt (matches real FiLauncher domain.rs behavior)
        self.srv.route("POST", "/api/apps/my-tool/preview", lambda _p, _b: (200, {"taskId": "prev-1", "state": "queued"}))
        self.srv.route("GET", "/api/tasks/prev-1", lambda _p, _b: (200, {
            "id": "prev-1",
            "state": "succeeded",
            "result": {"result": {"argv": ["python", "script.py"]}},
        }))
        rc2, out2, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "run", "--standalone", "--tool", "my-tool", "--preview", "--json",
        ])
        self.assertEqual(rc2, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out2)["plan"]["argv"], ["python", "script.py"])

    def test_invalid_param_format_exits_2_without_network(self) -> None:
        rc, out, _ = _run_ctl([
            "--data-dir", str(Path(self.tmp.name) / "missing"),
            "run", "--standalone", "--tool", "x", "--param", "NO_EQUALS_SIGN", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_INVALID_PARAMS)
        payload = json.loads(out)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errorCode"], "INVALID_PARAMS")

    def test_run_wait_timeout_exits_31(self) -> None:
        self.srv.route("POST", "/api/apps/slow-tool/run", lambda _p, _b: (200, {"taskId": "task-slow", "state": "queued"}))
        self.srv.route("GET", "/api/tasks/task-slow", lambda _p, _b: (200, {"id": "task-slow", "state": "working"}))
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "run", "--standalone", "--tool", "slow-tool", "--wait", "--timeout", "0.05", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_WAIT_TIMEOUT)
        payload = json.loads(out)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["errorCode"], "WAIT_TIMEOUT")

    # ---------- catalog, describe, resolve flags, exec ----------

    def test_catalog_and_describe_queries(self) -> None:
        self.srv.route("POST", "/api/projects/resolve", lambda _p, _b: (200, {
            "ok": True,
            "project": {"id": "card-cat"},
            "workspace": {"projectId": "card-cat"},
        }))
        self.srv.route("GET", "/api/agent/catalog", lambda path, _b: (200, {
            "ok": True,
            "items": [{"id": "cmake-build", "kind": "tool", "category": "general", "label": "CMake 构建", "summary": "编译 CMake 目标"}],
            "hint": "Use describe <id>",
            "echoPath": path,
        }))
        self.srv.route("GET", "/api/agent/describe/cmake-build", lambda path, _b: (200, {
            "ok": True,
            "id": "cmake-build",
            "kind": "tool",
            "paramDefs": [{"name": "config", "required": True}],
            "echoPath": path,
        }))

        rc_c, out_c, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "catalog", "--link", "trunk-verify", "--q", "cmake", "--kind", "tool", "--json",
        ])
        self.assertEqual(rc_c, launcher_ctl.EXIT_OK)
        cat = json.loads(out_c)
        self.assertEqual(cat["items"][0]["id"], "cmake-build")
        self.assertIn("projectId=card-cat", cat["echoPath"])
        self.assertIn("q=cmake", cat["echoPath"])
        self.assertIn("kind=tool", cat["echoPath"])

        rc_d, out_d, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "describe", "cmake-build", "--id", "card-cat",
        ])
        self.assertEqual(rc_d, launcher_ctl.EXIT_OK)
        desc = json.loads(out_d)
        self.assertEqual(desc["id"], "cmake-build")
        self.assertIn("projectId=card-cat", desc["echoPath"])

    def test_resolve_require_clean_mode_attach_and_holder_self(self) -> None:
        self.srv.route("POST", "/api/projects/resolve", lambda _p, _b: (200, {
            "ok": True,
            "project": {"id": "card-1"},
            "workspace": {"projectId": "card-1", "physicalPath": "G:/Slots/s01", "dirty": False},
        }))
        rc, _out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "resolve", "--branch", "trunk", "--idle-only", "--require-clean", "--mode", "attach", "--holder", "self-1", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        sent = self.srv.requests[-1]["body"]
        self.assertTrue(sent["idleOnly"])
        self.assertTrue(sent["requireClean"])
        self.assertEqual(sent["mode"], "attach")
        self.assertEqual(sent["holder"], "self-1")
        self.assertNotIn("hold", sent)

    def test_run_standalone_sends_caller_agent(self) -> None:
        self.srv.route("POST", "/api/apps/unexposed-tool/run", lambda _p, _b: (
            400, {"error": "未对外部/Agent 开放", "errorCode": "TOOL_NOT_EXPOSED"},
        ))
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "run", "--standalone", "--tool", "unexposed-tool", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_REQUEST_REJECTED)
        self.assertEqual(json.loads(out)["errorCode"], "TOOL_NOT_EXPOSED")
        self.assertEqual(self.srv.requests[-1]["body"]["caller"], "agent")

    def test_exec_injects_fi_env_and_always_unholds(self) -> None:
        unholds: list[dict[str, Any]] = []
        self.srv.route("POST", "/api/projects/resolve", lambda _p, b: (200, {
            "ok": True,
            "project": {"id": "card-exec"},
            "workspace": {
                "projectId": "card-exec",
                "workPath": "D:/Pool/work/trunk-verify",
                "physicalPath": "G:/Slots/s05",
                "branch": "trunk",
                "revision": 867933,
                "linkName": "trunk-verify",
            },
            "hold": {"holdId": f"filauncher-agent:{b['holder']}"},
        }))
        self.srv.route("POST", "/api/projects/card-exec/unhold", lambda _p, b: (
            unholds.append(b) or (200, {"ok": True, "removed": True})
        ))

        env_out = Path(self.tmp.name) / "exec_env.json"
        script = (
            "import json, os, pathlib, sys; "
            "keys = ['FI_PROJECT_ID','FI_WORK_PATH','FI_PHYSICAL_PATH','FI_BRANCH','FI_REVISION','FI_LINK_NAME']; "
            "pathlib.Path(sys.argv[1]).write_text(json.dumps({k: os.environ.get(k) for k in keys}), encoding='utf-8'); "
            "sys.exit(int(sys.argv[2]))"
        )
        rc, _out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "exec", "--link", "trunk-verify", "--holder", "exec-test", "--ttl", "15m", "--mode", "attach",
            "--", sys.executable, "-c", script, str(env_out), "7",
        ])
        self.assertEqual(rc, 7)
        captured = json.loads(env_out.read_text(encoding="utf-8"))
        self.assertEqual(captured, {
            "FI_PROJECT_ID": "card-exec",
            "FI_WORK_PATH": "D:/Pool/work/trunk-verify",
            "FI_PHYSICAL_PATH": "G:/Slots/s05",
            "FI_BRANCH": "trunk",
            "FI_REVISION": "867933",
            "FI_LINK_NAME": "trunk-verify",
        })
        resolve_body = self.srv.requests[0]["body"]
        self.assertTrue(resolve_body["hold"])
        self.assertEqual(resolve_body["holder"], "exec-test")
        self.assertEqual(resolve_body["ttl"], "15m")
        self.assertEqual(resolve_body["mode"], "attach")
        self.assertEqual(resolve_body["ownerPid"], os.getpid())
        self.assertEqual(unholds, [{"holdId": "filauncher-agent:exec-test"}])

    def test_seat_commands_and_svn_ignore_changelist(self) -> None:
        cards = [
            {
                "id": "seat-a",
                "name": "seat-a",
                "linkName": "seat-a",
                "origin": "pool",
                "poolId": "lite",
                "branch": "trunk",
                "pinnedSlot": True,
                "claimable": True,
                "claim": None,
                "tags": ["dev"],
                "note": "",
                "inspection": {
                    "state": "ready",
                    "slotId": "s01",
                    "path": "D:/Pool/work/seat-a",
                    "physicalPath": "E:/Slots/s01",
                    "holds": {"filauncher-pin:seat-a": {}},
                },
            },
            {
                "id": "seat-b",
                "name": "seat-b",
                "linkName": "seat-b",
                "origin": "pool",
                "poolId": "lite",
                "branch": "trunk",
                "pinnedSlot": True,
                "claimable": True,
                "claim": {"summary": "回归验证", "owner": "bob", "tone": "warn"},
                "tags": ["qa"],
                "note": "",
                "inspection": {
                    "state": "ready",
                    "slotId": "s02",
                    "path": "D:/Pool/work/seat-b",
                    "physicalPath": "E:/Slots/s02",
                    "holds": {},
                },
            },
            {
                "id": "normal-c",
                "name": "normal-c",
                "linkName": "normal-c",
                "origin": "direct",
                "branch": "main",
                "claimable": False,
                "claim": None,
                "tags": [],
                "note": "",
                "inspection": {"state": "ready", "path": "D:/Work/c", "physicalPath": "D:/Work/c"},
            },
        ]

        def resolve_handler(_p: str, b: dict[str, Any]) -> tuple[int, dict[str, Any]]:
            if b.get("claimable") and b.get("unclaimedOnly"):
                return 200, {"ok": True, "workspace": {"projectId": "seat-a"}, "project": cards[0]}
            for c in cards:
                if c.get("linkName") == b.get("linkName") or c["id"] == b.get("id"):
                    return 200, {"ok": True, "workspace": {"projectId": c["id"], "claimable": c.get("claimable", False)}, "project": c}
            return 400, {"error": "not found", "errorCode": "NO_MATCHING_WORKSPACE"}

        self.srv.route("GET", "/api/projects", lambda _p, _b: (200, cards))
        self.srv.route("POST", "/api/projects/resolve", resolve_handler)
        self.srv.route("POST", "/api/projects/seat-a/claim", lambda _p, b: (
            200, {"ok": True, "claim": {"summary": b["summary"], "tone": b.get("tone", "warn")}, "project": {**cards[0], "claim": {"summary": b["summary"]}}},
        ))
        self.srv.route("POST", "/api/projects/seat-b/claim", lambda _p, _b: (
            400, {"error": "已被占位", "errorCode": "SEAT_OCCUPIED"},
        ))
        self.srv.route("PATCH", "/api/projects/seat-b/claim", lambda _p, b: (
            200, {"ok": True, "claim": {**(cards[1]["claim"] or {}), **b}, "project": {**cards[1], "claim": {**(cards[1]["claim"] or {}), **b}}},
        ))
        self.srv.route("POST", "/api/projects/seat-b/unclaim", lambda _p, b: (
            (400, {"error": "有未提交改动", "errorCode": "WORKSPACE_DIRTY"}) if not b.get("force") and b.get("checkDirty", True)
            else (200, {"ok": True, "wasClaimed": True, "project": {**cards[1], "claim": None}})
        ))
        self.srv.route("PATCH", "/api/projects/normal-c", lambda _p, b: (
            200, {**cards[2], "claimable": bool(b.get("claimable"))},
        ))

        # 1. seat list (default excludes non-claimable unclaimed normal-c)
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "seat", "list", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        payload = json.loads(out)
        self.assertEqual(payload["count"], 2)
        self.assertEqual([s["linkName"] for s in payload["seats"]], ["seat-a", "seat-b"])
        self.assertTrue(payload["seats"][0]["hasPinLock"])
        self.assertFalse(payload["seats"][1]["isIdle"])

        # 2. seat list --idle-only
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "seat", "list", "--idle-only", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual([s["linkName"] for s in json.loads(out)["seats"]], ["seat-a"])

        # 3. seat claim --auto
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "seat", "claim", "--auto", "--tag", "dev", "--summary", "新任务", "--detail", "详情", "--tone", "info", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["projectId"], "seat-a")
        resolve_req = next(r for r in self.srv.requests if r["path"] == "/api/projects/resolve")
        self.assertTrue(resolve_req["body"]["claimable"])
        self.assertTrue(resolve_req["body"]["unclaimedOnly"])
        self.assertTrue(resolve_req["body"]["idleOnly"])
        self.assertEqual(resolve_req["body"]["tags"], ["dev"])

        # 4. SEAT_OCCUPIED -> exit 21
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "seat", "claim", "--link", "seat-b", "--summary", "覆盖", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_BUSY)
        self.assertEqual(json.loads(out)["errorCode"], "SEAT_OCCUPIED")

        # 5. seat update
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "seat", "update", "--link", "seat-b", "--detail", "已提测", "--ref", "https://example.com/9", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["claim"]["detail"], "已提测")

        # 6. seat release dirty -> exit 23; --no-dirty-check -> ok
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "seat", "release", "--link", "seat-b", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_DIRTY)
        self.assertEqual(json.loads(out)["errorCode"], "WORKSPACE_DIRTY")
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "seat", "release", "--link", "seat-b", "--no-dirty-check", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertTrue(json.loads(out)["wasClaimed"])

        # 7. seat config --enable
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "seat", "config", "--link", "normal-c", "--enable", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertTrue(json.loads(out)["claimable"])

        # 8. resolve --claimable --unclaimed-only
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "resolve", "--claimable", "--unclaimed-only", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["workspace"]["projectId"], "seat-a")

        # 9. parse_svn_dirty_lines skips ignore & ignore-on-commit changelists
        sample = "\n".join([
            "M       AppCore/Foo.cpp",
            "--- Changelist 'ignore':",
            "M       Project/Assets/Plugins/X86_64/AppCore.stable",
            "--- Changelist 'IGNORE-ON-COMMIT':",
            "M       local.ini",
            "--- Changelist 'wip':",
            "A       AppCore/Bar.h",
        ])
        self.assertEqual(launcher_ctl.parse_svn_dirty_lines(sample), [
            "M       AppCore/Foo.cpp",
            "A       AppCore/Bar.h",
        ])

        localized = "\n".join([
            "M       AppCore/Foo.cpp",
            "--- 修改列表 'ignore':",
            "M       Project/Assets/Plugins/X86_64/GameCore.stable",
            "--- 修改列表 'IGNORE-ON-COMMIT':",
            "M       local.ini",
            "--- 修改列表 'wip':",
            "A       AppCore/Bar.h",
        ])
        self.assertEqual(launcher_ctl.parse_svn_dirty_lines(localized), [
            "M       AppCore/Foo.cpp",
            "A       AppCore/Bar.h",
        ])
        self.assertEqual(launcher_ctl.parse_svn_dirty_lines("--- 修改列表 'ignore'：\nM       foo/GameCore.stable\n"), [])
        self.assertEqual(launcher_ctl.parse_svn_dirty_lines("--- 修改列表 'ignore':\nM       foo/GameCore.stable\n"), [])

    def test_status_dirty_xml_and_story_seat_localized_changelists(self) -> None:
        import importlib.util
        import subprocess
        from unittest import mock
        from fitoolset import launcher as launcher_mod

        xml_only_ignored = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<status>"
            '<target path="wc"></target>'
            '<changelist name="ignore"><entry path="GameCore.stable"><wc-status item="modified" props="normal"/></entry></changelist>'
            '<changelist name="IGNORE-ON-COMMIT"><entry path="local.ini"><wc-status item="modified" props="normal"/></entry></changelist>'
            "</status>"
        )
        xml_with_wip = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<status>"
            '<target path="wc"></target>'
            '<changelist name="ignore"><entry path="GameCore.stable"><wc-status item="modified" props="normal"/></entry></changelist>'
            '<changelist name="wip"><entry path="Foo.cpp"><wc-status item="modified" props="normal"/></entry></changelist>'
            "</status>"
        )
        xml_with_target = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<status>"
            '<target path="wc"><entry path="Bar.h"><wc-status item="added" props="none"/></entry></target>'
            "</status>"
        )
        with mock.patch.object(launcher_mod, "run", return_value=subprocess.CompletedProcess([], 0, xml_only_ignored, "")):
            self.assertFalse(launcher_mod.status_dirty(mock.MagicMock(), Path("wc")))
        with mock.patch.object(launcher_mod, "run", return_value=subprocess.CompletedProcess([], 0, xml_with_wip, "")):
            self.assertTrue(launcher_mod.status_dirty(mock.MagicMock(), Path("wc")))
        with mock.patch.object(launcher_mod, "run", return_value=subprocess.CompletedProcess([], 0, xml_with_target, "")):
            self.assertTrue(launcher_mod.status_dirty(mock.MagicMock(), Path("wc")))

        story_seat_path = Path(__file__).resolve().parents[1] / "skills" / "filauncher" / "scripts" / "story_seat.py"
        spec = importlib.util.spec_from_file_location("story_seat_test_mod", story_seat_path)
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertEqual(mod._parse_svn_dirty_lines("--- 修改列表 'ignore':\nM       GameCore.stable\n"), [])
        self.assertEqual(
            mod._parse_svn_dirty_lines("--- 修改列表 'ignore':\nM       GameCore.stable\n--- 修改列表 'wip':\nM       Foo.cpp\n"),
            ["M       Foo.cpp"],
        )

    def test_vhdx_status_reset_and_audit(self) -> None:
        resolve_resp = {
            "ok": True,
            "workspace": {
                "projectId": "full-1",
                "origin": "pool",
                "poolId": "full",
                "slotId": "s05",
                "linkName": "trunk-verify",
                "vhdx": {"base": "b01", "child": "s05", "blockSizeMB": 1, "vhdxPath": "G:/vhdx/b01/verify-s05.vhdx"},
            },
        }
        admin_view = {
            "slots": [
                {
                    "id": "s05",
                    "branch": "trunk",
                    "state": "idle",
                    "path": "G:/slots/s05",
                    "vhdx": {"base": "b01", "child": "s05", "blockSizeMB": 1, "vhdxPath": "G:/vhdx/b01/verify-s05.vhdx"},
                }
            ],
            "vhdx": {
                "bases": [{"baseKey": "b01", "branch": "trunk", "chainDepth": 0, "childrenCount": 1, "label": "主干"}],
            },
        }
        self.srv.route("POST", "/api/projects/resolve", lambda _p, _b: (200, resolve_resp))
        self.srv.route("GET", "/api/pools/full/slots-admin", lambda _p, _b: (200, admin_view))
        self.srv.route("POST", "/api/projects/full-1/unhold", lambda _p, b: (200, {"ok": True, "holder": b.get("holder")}))

        def _handle_admin_post(_p: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
            action = body.get("action")
            if action == "vhdx-reset":
                return 200, {"ok": True, "summary": "已重置 s05", "view": admin_view}
            if action == "vhdx-audit":
                return 200, {"ok": True, "summary": "审计完成", "audit": {"batSummary": {"fileSizeGB": 1.5, "blockSizeMB": 1, "allocatedBlocks": 1536}}}
            return 400, {"error": f"unexpected action {action}"}

        self.srv.route("POST", "/api/pools/full/slots-admin", _handle_admin_post)

        # 1. status via --pool
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "status", "--pool", "full", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["poolId"], "full")

        # 2. status via --link
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "status", "--link", "trunk-verify", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        data = json.loads(out)
        self.assertEqual(data["slotId"], "s05")
        self.assertEqual(data["slot"]["id"], "s05")

        # 3. reset via --link --unhold --holder
        self.srv.requests.clear()
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir), "vhdx", "reset",
            "--link", "trunk-verify", "--unhold", "--holder", "agent-video", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        r_data = json.loads(out)
        self.assertTrue(r_data["unheld"])
        paths = [(r["method"], r["path"]) for r in self.srv.requests]
        self.assertIn(("POST", "/api/projects/full-1/unhold"), paths)
        reset_req = next(r for r in self.srv.requests if r["path"] == "/api/pools/full/slots-admin")
        self.assertEqual(reset_req["body"], {"action": "vhdx-reset", "slot": "s05"})

        # 4. reset via --link --holder (without --unhold passes holder to backend)
        self.srv.requests.clear()
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir), "vhdx", "reset",
            "--link", "trunk-verify", "--holder", "agent-video", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertFalse(json.loads(out)["unheld"])
        reset_req = next(r for r in self.srv.requests if r["path"] == "/api/pools/full/slots-admin")
        self.assertEqual(reset_req["body"], {"action": "vhdx-reset", "slot": "s05", "holder": "agent-video"})

        # 5. reset via --pool --slot
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "reset", "--pool", "full", "--slot", "s05", "--block-size-mb", "1", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["slotId"], "s05")

        # 6. reset missing target / --unhold without --holder
        rc, _, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "reset", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_INVALID_PARAMS)
        rc, _, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "reset", "--link", "trunk-verify", "--unhold", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_INVALID_PARAMS)
        rc, _, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "reset", "--pool", "full", "--slot", "s05", "--unhold", "--holder", "a", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_INVALID_PARAMS)

        # 7. audit default and --file-map
        self.srv.requests.clear()
        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "audit", "--link", "trunk-verify", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(json.loads(out)["audit"]["batSummary"]["fileSizeGB"], 1.5)
        audit_req = next(r for r in self.srv.requests if r["path"] == "/api/pools/full/slots-admin")
        self.assertEqual(audit_req["body"]["skipFileMap"], True)

        self.srv.requests.clear()
        rc, _, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "audit", "--pool", "full", "--slot", "s05", "--file-map", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        audit_req = next(r for r in self.srv.requests if r["path"] == "/api/pools/full/slots-admin")
        self.assertEqual(audit_req["body"]["skipFileMap"], False)

    # ---------- CLI routing via toolset.py launcher-ctl ----------

    def test_cli_run_cli_and_toolset_py_launcher_ctl_end_to_end(self) -> None:
        # In-process cli.run_cli routing (no --project-root required)
        out_buf = io.StringIO()
        with redirect_stdout(out_buf):
            rc = cli.run_cli(["launcher-ctl", "--data-dir", str(self.data_dir), "health", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertTrue(json.loads(out_buf.getvalue())["ok"])

        # Subprocess end-to-end: python toolset.py launcher-ctl health --json
        proc = subprocess.run(
            [sys.executable, str(ROOT / "toolset.py"), "launcher-ctl", "health", "--json"],
            cwd=str(ROOT),
            env={**os.environ, "FILAUNCHER_DATA_DIR": str(self.data_dir)},
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
        )
        self.assertEqual(proc.returncode, 0, msg=f"stderr={proc.stderr}")
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["version"], "0.9.0")

    def test_tool_source_status_and_sync(self) -> None:
        captured_bodies: list[dict] = []

        def handle_sync(_p, body):
            captured_bodies.append(dict(body or {}))
            return (200, {
                "ok": True,
                "status": "已更新：Already up to date.",
                "tools": [{"id": "osg-bundle-video"}, {"id": "osg-abru"}],
                "sync": {
                    "updated": ["osg-rider-config", "osg-abru"],
                    "added": ["osg-sync"],
                    "adopted": [],
                    "skipped": [{"id": "rider", "label": "Rider", "reason": "customized"}],
                },
            })

        self.srv.route("GET", "/api/tool-source", lambda _p, _b: (200, {
            "source": {"url": "git@example.com:team/OSGToolset.git"},
            "root": "C:\\FiLauncher\\tool-source",
            "synced": True,
            "tools": [
                {"id": "osg-bundle-video", "syncStatus": "changed"},
                {"id": "osg-abru", "syncStatus": "customized"},
            ],
        }))
        self.srv.route("POST", "/api/tool-source/sync", handle_sync)

        rc, out, _ = _run_ctl(["--data-dir", str(self.data_dir), "tool-source", "status", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        st = json.loads(out)
        self.assertTrue(st["ok"])
        self.assertTrue(st["synced"])
        self.assertEqual(len(st["tools"]), 2)

        rc, out_text, _ = _run_ctl(["--data-dir", str(self.data_dir), "tool-source", "status"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertIn("synced:  yes", out_text)
        self.assertIn("drifted: 1", out_text)
        self.assertIn("custom:  1", out_text)

        rc, out_sync, _ = _run_ctl(["--data-dir", str(self.data_dir), "tool-source", "sync", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        sy = json.loads(out_sync)
        self.assertTrue(sy["ok"])
        self.assertIn("已更新", sy["status"])

        rc, out_sync_text, _ = _run_ctl(["--data-dir", str(self.data_dir), "tool-source", "sync"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertIn("OK  已更新", out_sync_text)
        self.assertIn("updated: osg-rider-config, osg-abru", out_sync_text)
        self.assertIn("added:   osg-sync", out_sync_text)
        self.assertIn("skipped: rider (customized)", out_sync_text)

        rc, _, _ = _run_ctl(["--data-dir", str(self.data_dir), "tool-source", "sync", "--force", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        rc, _, _ = _run_ctl(["--data-dir", str(self.data_dir), "tool-source", "sync", "--no-apply", "--json"])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)

        self.assertEqual(captured_bodies[0], {"apply": True, "force": False})
        self.assertEqual(captured_bodies[1], {"apply": True, "force": False})
        self.assertEqual(captured_bodies[2], {"apply": True, "force": True})
        self.assertEqual(captured_bodies[3], {"apply": False, "force": False})

    def test_pool_shrink_cli(self) -> None:
        captured: list[dict] = []

        def handle_shrink(_p, body):
            captured.append(dict(body or {}))
            return (200, {
                "ok": True,
                "poolId": "full",
                "summary": "工程池「full」缩容 2 个槽位，重置 1 个空闲 VHDX 子盘，释放约 320.50 GiB",
                "shrunk": [{"slot": "s07", "branch": "trunk", "sizeBeforeGB": 80.5}],
                "reset": [{"slot": "s02", "branch": "OSPub_S2", "sizeBeforeGB": 240.0, "sizeAfterGB": 0.05}],
                "skipped": [{"slot": "s05", "branch": "trunk", "action": "shrink", "reason": "busy"}],
            })

        self.srv.route("POST", "/api/pools/full/shrink", handle_shrink)
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "pool", "shrink", "--pool", "full",
            "--branch", "trunk",
            "--default-keep", "1",
            "--keep", "trunk=4",
            "--keep", "feat=2",
            "--reset-over-gb", "120",
            "--dry-run",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        self.assertEqual(captured[0], {
            "branch": "trunk",
            "defaultKeep": 1,
            "keepByBranch": {"trunk": 4, "feat": 2},
            "resetOverGb": 120.0,
            "dryRun": True,
        })
        self.assertIn("缩容 2 个槽位", out)
        self.assertIn("shrink: s07", out)
        self.assertIn("reset:  s02", out)
        self.assertIn("skip:   s05", out)

    def test_vhdx_events_cli_filters_and_formats_table(self) -> None:
        self.srv.route("GET", "/api/vhdx/events", lambda path, _b: (200, {
            "ok": True,
            "totalMatched": 1,
            "limit": 10,
            "echoPath": path,
            "items": [{
                "ts": "2026-12-26T02:35:00.123+08:00",
                "action": "vhdx-slot-reset",
                "slot": "s05",
                "ok": True,
                "sizeBeforeGB": 12.5,
                "sizeAfterGB": 0.05,
                "durationMs": 4321,
                "summary": "已重置 VHDX 子盘 s05",
            }],
        }))

        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "vhdx", "events", "--limit", "10", "--action", "vhdx-slot-reset",
            "--slot", "s05", "--errors-only", "--q", "重置", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        data = json.loads(out)
        self.assertEqual(data["totalMatched"], 1)
        self.assertIn("limit=10", data["echoPath"])
        self.assertIn("action=vhdx-slot-reset", data["echoPath"])
        self.assertIn("slot=s05", data["echoPath"])
        self.assertIn("errorsOnly=true", data["echoPath"])

        rc_t, out_t, _ = _run_ctl(["--data-dir", str(self.data_dir), "vhdx", "events", "--limit", "10"])
        self.assertEqual(rc_t, launcher_ctl.EXIT_OK)
        self.assertIn("vhdx-slot-reset", out_t)
        self.assertIn("12.5->0.05G", out_t)
        self.assertIn("4321", out_t)

    def test_resolve_auto_expand_sends_params_and_preserves_expanded(self) -> None:
        self.srv.route("POST", "/api/projects/resolve", lambda _p, _b: (200, {
            "ok": True,
            "expanded": True,
            "project": {"id": "card-auto-1"},
            "workspace": {
                "projectId": "card-auto-1",
                "name": "trunk-auto-1",
                "linkName": "trunk-auto-1",
                "branch": "trunk",
                "physicalPath": "G:/Slots/s07",
                "workPath": "D:/Pool/work/trunk-auto-1",
                "state": "ready",
            },
            "hold": {"ok": True, "holdId": "filauncher-agent:h1", "holder": "h1"},
        }))
        rc, out, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "resolve", "--pool", "full", "--branch", "trunk", "--idle-only",
            "--auto-expand", "--max-branch-slots", "3", "--hold", "--holder", "h1", "--json",
        ])
        self.assertEqual(rc, launcher_ctl.EXIT_OK)
        sent = self.srv.requests[-1]["body"]
        self.assertEqual(sent["poolId"], "full")
        self.assertEqual(sent["branch"], "trunk")
        self.assertTrue(sent["idleOnly"])
        self.assertTrue(sent["autoExpand"])
        self.assertEqual(sent["maxBranchSlots"], 3)
        self.assertTrue(json.loads(out)["expanded"])

        rc_text, out_text, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "resolve", "--pool", "full", "--branch", "trunk", "--idle-only",
            "--auto-expand", "--max-branch-slots", "3",
        ])
        self.assertEqual(rc_text, launcher_ctl.EXIT_OK)
        self.assertIn("auto-expanded", out_text)

    def test_resolve_auto_expand_error_mapping_and_bounds(self) -> None:
        self.srv.route("POST", "/api/projects/resolve", lambda _p, _b: (
            409, {"error": "已达自动扩容上限", "errorCode": "SLOT_LIMIT_REACHED"},
        ))
        rc_limit, out_limit, _ = _run_ctl([
            "--data-dir", str(self.data_dir),
            "resolve", "--pool", "full", "--branch", "trunk", "--idle-only",
            "--auto-expand", "--max-branch-slots", "2", "--json",
        ])
        self.assertEqual(rc_limit, launcher_ctl.EXIT_BUSY)
        self.assertEqual(json.loads(out_limit)["errorCode"], "SLOT_LIMIT_REACHED")

        for bad in ("0", "99"):
            rc_bad, out_bad, _ = _run_ctl([
                "--data-dir", str(self.data_dir),
                "resolve", "--pool", "full", "--branch", "trunk",
                "--auto-expand", "--max-branch-slots", bad, "--json",
            ])
            self.assertEqual(rc_bad, launcher_ctl.EXIT_INVALID_PARAMS)
            self.assertEqual(json.loads(out_bad)["errorCode"], "INVALID_PARAMS")


if __name__ == "__main__":
    unittest.main()
