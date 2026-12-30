"""Thin Agent CLI client (`launcher-ctl`) for FiLauncher's local/remote HTTP API.

Pure Python standard library only (zero third-party dependencies) so it works
with any Python 3.11+ including FiLauncher's bundled Python runtime.

Usage:
    python -m fitoolset.launcher_ctl <subcommand> [options]
    python toolset.py launcher-ctl <subcommand> [options]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

# Deterministic exit codes
EXIT_OK = 0
EXIT_INVALID_PARAMS = 2
EXIT_NOT_RUNNING = 10
EXIT_AUTH_FAILED = 11
EXIT_NO_MATCHING = 20
EXIT_BUSY = 21
EXIT_UNMOUNTED = 22
EXIT_DIRTY = 23
EXIT_TOOL_FAILED = 30
EXIT_WAIT_TIMEOUT = 31
EXIT_REQUEST_REJECTED = 40

POLL_INTERVAL = 0.5
DEFAULT_HTTP_TIMEOUT = 60.0
DEFAULT_PREPARE_TIMEOUT = 1800.0
DEFAULT_INSPECT_TIMEOUT = 120.0
DEFAULT_RUN_TIMEOUT = 1800.0
DEFAULT_LOG_TAIL_BYTES = 32768
DEFAULT_LOG_TAIL_LINES = 80

ERROR_CODE_TO_EXIT: dict[str, int] = {
    "INVALID_PARAMS": EXIT_INVALID_PARAMS,
    "LAUNCHER_NOT_RUNNING": EXIT_NOT_RUNNING,
    "AUTH_FAILED": EXIT_AUTH_FAILED,
    "NO_MATCHING_WORKSPACE": EXIT_NO_MATCHING,
    "PROJECT_NOT_FOUND": EXIT_NO_MATCHING,
    "TOOL_NOT_FOUND": EXIT_NO_MATCHING,
    "REMOTE_NOT_FOUND": EXIT_NO_MATCHING,
    "WORKSPACE_BUSY": EXIT_BUSY,
    "SLOT_LIMIT_REACHED": EXIT_BUSY,
    "SEAT_OCCUPIED": EXIT_BUSY,
    "INSPECTION_BUSY": EXIT_BUSY,
    "WORKSPACE_UNMOUNTED": EXIT_UNMOUNTED,
    "WORKSPACE_DIRTY": EXIT_DIRTY,
    "TOOL_FAILED": EXIT_TOOL_FAILED,
    "EXPAND_FAILED": EXIT_TOOL_FAILED,
    "WAIT_TIMEOUT": EXIT_WAIT_TIMEOUT,
    "TOOL_NOT_ALLOWED": EXIT_REQUEST_REJECTED,
    "TOOL_NOT_EXPOSED": EXIT_REQUEST_REJECTED,
    "NOT_CLAIMED": EXIT_REQUEST_REJECTED,
    "HOLD_FAILED": EXIT_REQUEST_REJECTED,
    "REQUEST_REJECTED": EXIT_REQUEST_REJECTED,
}

_TERMINAL_SUCCESS_STATES = {"done", "succeeded"}
_ACTIVE_TASK_STATES = {"queued", "working", ""}
_DIRECT_ORIGINS = {"direct", "local", "git"}
_REMOTE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
_TOKEN_MASK = "***"


class CtlError(Exception):
    """Structured CLI error mapped to a deterministic exit code and errorCode."""

    def __init__(
        self,
        message: str,
        error_code: str = "REQUEST_REJECTED",
        exit_code: int = EXIT_REQUEST_REJECTED,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.error_code = error_code
        self.exit_code = exit_code
        self.extra = extra or {}


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Disable HTTP redirects on loopback API requests."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001, ANN201
        return None


class _CtlArgumentParser(argparse.ArgumentParser):
    """ArgumentParser that raises CtlError instead of exiting directly."""

    def error(self, message: str) -> None:
        raise CtlError(message, error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)


def default_owner_pid() -> int:
    """Return parent PID if valid (>0), otherwise current PID."""
    ppid = os.getppid()
    return ppid if isinstance(ppid, int) and ppid > 0 else os.getpid()


def resolve_discovery_path(data_dir: str = "", flavor: str = "stable") -> Path:
    """Locate FiLauncher's discovery.json from CLI flag, env var, or LocalAppData."""
    explicit = (data_dir or "").strip()
    if explicit:
        return Path(explicit) / "discovery.json"
    env_dir = os.environ.get("FILAUNCHER_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir) / "discovery.json"
    dirname = "FiLauncher Dev Data" if flavor == "dev" else "FiLauncher"
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    base = Path(local_app_data) if local_app_data else Path.home()
    return base / dirname / "discovery.json"


def load_discovery(path: Path) -> tuple[int, str]:
    """Read and validate (port, token) from discovery.json."""
    if not path.is_file():
        raise CtlError(
            f"FiLauncher 未运行或未找到发现文件：{path}",
            error_code="LAUNCHER_NOT_RUNNING",
            exit_code=EXIT_NOT_RUNNING,
        )
    try:
        raw = path.read_text(encoding="utf-8-sig")
        info = json.loads(raw)
    except (OSError, ValueError) as exc:
        raise CtlError(
            f"无法读取 discovery.json（{path}）：{exc}",
            error_code="LAUNCHER_NOT_RUNNING",
            exit_code=EXIT_NOT_RUNNING,
        ) from exc
    if not isinstance(info, dict):
        raise CtlError(
            f"discovery.json 格式无效：{path}",
            error_code="LAUNCHER_NOT_RUNNING",
            exit_code=EXIT_NOT_RUNNING,
        )
    port = info.get("port")
    token = str(info.get("token") or "").strip()
    if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535) or not token:
        raise CtlError(
            f"discovery.json 缺少有效的 port 或 token：{path}",
            error_code="LAUNCHER_NOT_RUNNING",
            exit_code=EXIT_NOT_RUNNING,
        )
    return port, token


def resolve_remotes_path() -> Path:
    """Locate saved remote endpoints config file (overridable via FILAUNCHER_REMOTES_FILE)."""
    override = os.environ.get("FILAUNCHER_REMOTES_FILE", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        appdata = os.environ.get("APPDATA", "").strip()
        base = Path(appdata) if appdata else (Path.home() / "AppData" / "Roaming")
        return base / "FiLauncher" / "remotes.json"
    xdg_config = os.environ.get("XDG_CONFIG_HOME", "").strip()
    base = Path(xdg_config) if xdg_config else (Path.home() / ".config")
    return base / "filauncher" / "remotes.json"


def _normalize_base_url(raw_url: str) -> str:
    """Validate and normalize an HTTP(S) remote base URL (no query/fragment/credentials)."""
    text = (raw_url or "").strip()
    if not text:
        raise CtlError("远端 URL 不能为空", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    parsed = urllib.parse.urlsplit(text)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        raise CtlError(
            f"无效的远端 URL（仅支持 http:// 或 https://）：{text}",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    if parsed.username or parsed.password:
        raise CtlError(
            "远端 URL 不能包含用户名或密码，请使用 --token / FILAUNCHER_TOKEN",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    if parsed.query or parsed.fragment:
        raise CtlError(
            "远端 URL 不能包含查询参数或片段（严禁通过 URL 传递 token，请使用 --token / FILAUNCHER_TOKEN）",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    try:
        _ = parsed.port
    except ValueError as exc:
        raise CtlError(f"远端 URL 端口无效：{text}", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS) from exc
    path = parsed.path.rstrip("/")
    return f"{scheme}://{parsed.netloc}{path}"


def _mask_token(token: str) -> str:
    return _TOKEN_MASK if token else ""


def load_remotes(path: Path | None = None) -> dict[str, dict[str, str]]:
    """Load saved remotes map {name: {url, token}} from remotes.json."""
    target = resolve_remotes_path() if path is None else path
    if not target.is_file():
        return {}
    try:
        raw = target.read_text(encoding="utf-8-sig")
        data = json.loads(raw) if raw.strip() else {}
    except (OSError, ValueError) as exc:
        raise CtlError(
            f"无法读取远端配置文件（{target}）：{exc}",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        ) from exc
    if not isinstance(data, dict):
        raise CtlError(
            f"远端配置文件格式无效：{target}",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    entries = data.get("remotes")
    if entries is None:
        return {}
    if not isinstance(entries, dict):
        raise CtlError(
            f"远端配置文件 remotes 字段必须为对象：{target}",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    out: dict[str, dict[str, str]] = {}
    for name, item in entries.items():
        if isinstance(name, str) and isinstance(item, dict):
            url = str(item.get("url") or "").strip()
            token = str(item.get("token") or "").strip()
            if url:
                out[name] = {"url": url, "token": token}
    return out


def save_remotes(remotes: dict[str, dict[str, str]], path: Path | None = None) -> Path:
    """Persist remotes map to remotes.json atomically with 0o600 permissions on POSIX."""
    target = resolve_remotes_path() if path is None else path
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({"version": 1, "remotes": remotes}, ensure_ascii=False, indent=2) + "\n"
    encoded = payload.encode("utf-8")

    fd, tmp_name = tempfile.mkstemp(prefix=".remotes-", suffix=".tmp", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        if os.name != "nt":
            try:
                os.fchmod(fd, 0o600)
            except (AttributeError, OSError):
                pass
        with os.fdopen(fd, "wb") as fh:
            fh.write(encoded)
        if os.name != "nt":
            os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, target)
        if os.name != "nt":
            os.chmod(target, 0o600)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return target


def map_error_code_to_exit(error_code: str, http_status: int | None = None) -> tuple[str, int]:
    """Map an API errorCode (and optional HTTP status) to (normalizedCode, exitCode)."""
    if http_status in (401, 403):
        return "AUTH_FAILED", EXIT_AUTH_FAILED
    raw = (error_code or "").strip()
    upper = raw.upper()
    if upper in ERROR_CODE_TO_EXIT:
        return upper, ERROR_CODE_TO_EXIT[upper]
    return (raw or "REQUEST_REJECTED"), EXIT_REQUEST_REJECTED


class LauncherClient:
    """Thin local/remote HTTP client for FiLauncher (no proxies, no redirects)."""

    def __init__(
        self,
        *,
        data_dir: str = "",
        flavor: str = "stable",
        url: str = "",
        token: str = "",
        remote: str = "",
        default_timeout: float = DEFAULT_HTTP_TIMEOUT,
    ) -> None:
        self.data_dir = data_dir
        self.flavor = flavor
        self.explicit_url = (url or "").strip()
        self.explicit_token = (token or "").strip()
        self.explicit_remote = (remote or "").strip()
        self.default_timeout = default_timeout
        self._base_url: str | None = None
        self._port: int | None = None
        self._token: str | None = None
        self._host_header: str | None = None
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            _NoRedirectHandler(),
        )

    @property
    def port(self) -> int:
        self._ensure_target()
        assert self._port is not None
        return self._port

    @property
    def endpoint(self) -> str:
        self._ensure_target()
        assert self._base_url is not None
        return self._base_url

    def _ensure_target(self) -> tuple[str, str, str | None]:
        if self._base_url is not None and self._token is not None:
            return self._base_url, self._token, self._host_header

        cli_url = self.explicit_url
        cli_remote = self.explicit_remote
        cli_token = self.explicit_token
        if cli_url and cli_remote:
            raise CtlError(
                "--url/--endpoint 与 --remote 不能同时指定",
                error_code="INVALID_PARAMS",
                exit_code=EXIT_INVALID_PARAMS,
            )

        env_url = os.environ.get("FILAUNCHER_URL", "").strip()
        env_remote = os.environ.get("FILAUNCHER_REMOTE", "").strip()
        env_token = os.environ.get("FILAUNCHER_TOKEN", "").strip()

        chosen_url = cli_url
        chosen_remote = cli_remote
        if not chosen_url and not chosen_remote:
            if env_url:
                chosen_url = env_url
            elif env_remote:
                chosen_remote = env_remote

        if chosen_url:
            base_url = _normalize_base_url(chosen_url)
            token = cli_token or env_token
            if not token:
                raise CtlError(
                    "使用远端 --url / FILAUNCHER_URL 时必须提供 --token 或 FILAUNCHER_TOKEN",
                    error_code="AUTH_FAILED",
                    exit_code=EXIT_AUTH_FAILED,
                )
            parsed = urllib.parse.urlsplit(base_url)
            port = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80)
            self._base_url = base_url
            self._port = port
            self._token = token
            # Let urllib compute the natural Host header for remote URLs.
            self._host_header = None
            return self._base_url, self._token, self._host_header

        if chosen_remote:
            remotes = load_remotes()
            entry = remotes.get(chosen_remote)
            if entry is None:
                raise CtlError(
                    f"未找到名为 '{chosen_remote}' 的远端配置（可用 launcher-ctl remotes list 查看）",
                    error_code="REMOTE_NOT_FOUND",
                    exit_code=EXIT_NO_MATCHING,
                )
            base_url = _normalize_base_url(entry["url"])
            token = cli_token or env_token or entry.get("token", "").strip()
            if not token:
                raise CtlError(
                    f"远端 '{chosen_remote}' 缺少认证 token，请使用 --token / FILAUNCHER_TOKEN 或重新添加",
                    error_code="AUTH_FAILED",
                    exit_code=EXIT_AUTH_FAILED,
                )
            parsed = urllib.parse.urlsplit(base_url)
            port = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80)
            self._base_url = base_url
            self._port = port
            self._token = token
            self._host_header = None
            return self._base_url, self._token, self._host_header

        path = resolve_discovery_path(self.data_dir, self.flavor)
        port, token = load_discovery(path)
        self._port = port
        self._token = token
        self._base_url = f"http://127.0.0.1:{port}"
        self._host_header = f"127.0.0.1:{port}"
        return self._base_url, self._token, self._host_header

    def request(
        self,
        method: str,
        route: str,
        payload: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        base_url, token, host_header = self._ensure_target()
        upper_method = method.upper()
        url = f"{base_url}{route}"
        headers: dict[str, str] = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }
        if host_header is not None:
            headers["Host"] = host_header
        body: bytes | None = None
        if payload is not None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"

        req = urllib.request.Request(url, data=body, method=upper_method, headers=headers)
        effective_timeout = self.default_timeout if timeout is None else timeout
        try:
            with self._opener.open(req, timeout=effective_timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            raw_err = ""
            try:
                raw_err = exc.read().decode("utf-8", errors="replace")
            except OSError:
                pass
            err_msg = f"FiLauncher API 返回 HTTP {exc.code}"
            err_code = ""
            try:
                err_obj = json.loads(raw_err) if raw_err.strip() else {}
                if isinstance(err_obj, dict):
                    if err_obj.get("error"):
                        err_msg = str(err_obj["error"])
                    if err_obj.get("errorCode"):
                        err_code = str(err_obj["errorCode"])
            except ValueError:
                if raw_err.strip():
                    err_msg = f"{err_msg}: {raw_err.strip()[:240]}"
            norm_code, exit_code = map_error_code_to_exit(err_code, http_status=exc.code)
            raise CtlError(err_msg, error_code=norm_code, exit_code=exit_code) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise CtlError(
                f"无法连接 FiLauncher 服务（{base_url}）：{exc}",
                error_code="LAUNCHER_NOT_RUNNING",
                exit_code=EXIT_NOT_RUNNING,
            ) from exc

        if not raw.strip():
            return {}
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise CtlError(
                f"FiLauncher API 返回了非法 JSON：{exc}",
                error_code="REQUEST_REJECTED",
                exit_code=EXIT_REQUEST_REJECTED,
            ) from exc


def parse_params(raw_params: list[str] | None) -> dict[str, str]:
    """Parse repeatable --param KEY=VALUE arguments into a dict."""
    out: dict[str, str] = {}
    for item in raw_params or []:
        if "=" not in item:
            raise CtlError(
                f"无效的 --param 参数（缺少 '='，应为 KEY=VALUE）：{item}",
                error_code="INVALID_PARAMS",
                exit_code=EXIT_INVALID_PARAMS,
            )
        key, value = item.split("=", 1)
        key = key.strip()
        if not key:
            raise CtlError(
                f"无效的 --param 参数（参数名不能为空）：{item}",
                error_code="INVALID_PARAMS",
                exit_code=EXIT_INVALID_PARAMS,
            )
        out[key] = value
    return out


def validate_positive_int(value: int, flag_name: str) -> int:
    if isinstance(value, bool) or value <= 0:
        raise CtlError(
            f"{flag_name} 必须是正整数，当前为：{value}",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    return value


def validate_positive_float(value: float, flag_name: str) -> float:
    if value <= 0:
        raise CtlError(
            f"{flag_name} 必须大于 0，当前为：{value}",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    return value


def resolve_project_id(client: LauncherClient, project_id: str | None, link_name: str | None) -> str:
    """Resolve target project ID from --id directly or via /api/projects/resolve for --link."""
    pid = (project_id or "").strip()
    if pid:
        return pid
    link = (link_name or "").strip()
    if not link:
        raise CtlError("请指定目标工程：--id <projectId> 或 --link <linkName>", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    resp = client.request(
        "POST",
        "/api/projects/resolve",
        {"linkName": link, "allowUnmounted": True},
    )
    if isinstance(resp, dict):
        ws = resp.get("workspace")
        if isinstance(ws, dict) and str(ws.get("projectId") or "").strip():
            return str(ws["projectId"]).strip()
        proj = resp.get("project")
        if isinstance(proj, dict) and str(proj.get("id") or "").strip():
            return str(proj["id"]).strip()
    raise CtlError(
        f"未找到入口名为 {link} 的工程卡片",
        error_code="NO_MATCHING_WORKSPACE",
        exit_code=EXIT_NO_MATCHING,
    )


def poll_task(
    client: LauncherClient,
    task_id: str,
    *,
    timeout: float,
    poll_interval: float | None = None,
) -> dict[str, Any]:
    """Poll GET /api/tasks/{taskId} until a terminal state or timeout."""
    interval = POLL_INTERVAL if poll_interval is None else poll_interval
    deadline = time.monotonic() + timeout
    route = f"/api/tasks/{urllib.parse.quote(task_id, safe='')}"
    while True:
        task = client.request("GET", route)
        if not isinstance(task, dict):
            task = {"id": task_id, "state": "failed", "message": "任务状态响应无效"}
        state = str(task.get("state") or "").strip().lower()
        if state not in _ACTIVE_TASK_STATES:
            return task
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise CtlError(
                f"等待任务 {task_id} 完成超时（{timeout:g}s，最后状态：{state or 'unknown'}）",
                error_code="WAIT_TIMEOUT",
                exit_code=EXIT_WAIT_TIMEOUT,
            )
        time.sleep(min(interval, max(0.01, remaining)))


def _extract_tail_from_log_payload(data: Any, max_lines: int) -> list[str] | None:
    if not isinstance(data, dict):
        return None
    if isinstance(data.get("text"), str):
        return data["text"].splitlines()[-max_lines:]
    if isinstance(data.get("lines"), list):
        return [str(x) for x in data["lines"][-max_lines:]]
    if isinstance(data.get("tail"), list):
        return [str(x) for x in data["tail"][-max_lines:]]
    return None


def fetch_log_tail(
    client: LauncherClient,
    log_id: str | None,
    task: dict[str, Any],
    *,
    max_lines: int = DEFAULT_LOG_TAIL_LINES,
) -> list[str]:
    """Best-effort fetch of tail log lines via /api/logs/{logId}/content or /api/logs/{logId}."""
    if log_id:
        quoted = urllib.parse.quote(str(log_id), safe="")
        try:
            content = client.request(
                "GET",
                f"/api/logs/{quoted}/content?tailBytes={DEFAULT_LOG_TAIL_BYTES}",
                timeout=10.0,
            )
            extracted = _extract_tail_from_log_payload(content, max_lines)
            if extracted is not None:
                return extracted
        except CtlError:
            pass
        try:
            meta = client.request("GET", f"/api/logs/{quoted}", timeout=10.0)
            extracted = _extract_tail_from_log_payload(meta, max_lines)
            if extracted is not None:
                return extracted
        except CtlError:
            pass
    lines = task.get("lines")
    if isinstance(lines, list) and lines:
        return [str(x) for x in lines[-max_lines:]]
    return []


# ---------- Human formatting helpers ----------


def _print_json(data: Any) -> None:
    sys.stdout.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
    sys.stdout.flush()


def _format_table(headers: list[str], rows: list[list[str]]) -> str:
    widths = [len(h) for h in headers]
    for row in rows:
        for idx, cell in enumerate(row):
            if idx < len(widths):
                widths[idx] = max(widths[idx], len(cell))
    lines = [
        "  ".join(h.ljust(widths[i]) for i, h in enumerate(headers)).rstrip(),
        "  ".join("-" * widths[i] for i in range(len(headers))).rstrip(),
    ]
    for row in rows:
        padded = [row[i].ljust(widths[i]) if i < len(row) else "".ljust(widths[i]) for i in range(len(headers))]
        lines.append("  ".join(padded).rstrip())
    return "\n".join(lines)


def _format_workspace_human(ws: dict[str, Any], hold: dict[str, Any] | None = None) -> str:
    lines = [
        f"projectId:              {ws.get('projectId', '')}",
        f"name:                   {ws.get('name', '')}",
        f"origin:                 {ws.get('origin', '')}",
        f"poolId:                 {ws.get('poolId', '')}",
        f"branch:                 {ws.get('branch', '')}",
        f"workcopyType:           {ws.get('workcopyType', '')}",
        f"linkName:               {ws.get('linkName', '')}",
        f"state:                  {ws.get('state', '')}",
        f"workPath:               {ws.get('workPath', '')}",
        f"physicalPath:           {ws.get('physicalPath', '')}",
        f"recommendedProcessPath: {ws.get('recommendedProcessPath', '')}",
        f"slotId:                 {ws.get('slotId', '')}",
        f"revision:               {ws.get('revision', '')}",
        f"dirty:                  {ws.get('dirty', '')}",
        f"occupied:               {ws.get('occupied', False)}",
        f"claimable:              {ws.get('claimable', False)}",
    ]
    vhdx_meta = ws.get("vhdx")
    if isinstance(vhdx_meta, dict) and vhdx_meta:
        lines.append(
            f"VHDX:                   {vhdx_meta.get('base', '')}/{vhdx_meta.get('child', '')} "
            f"({vhdx_meta.get('blockSizeMB', '')}MB) -> {vhdx_meta.get('vhdxPath', '')}"
        )
    claim = ws.get("claim")
    if isinstance(claim, dict) and claim.get("summary"):
        owner_suffix = f" ({claim['owner']})" if claim.get("owner") else ""
        lines.append(f"claim:                  {claim.get('summary', '')}{owner_suffix}")
        if claim.get("detail"):
            lines.append(f"claimDetail:            {claim['detail']}")
        if claim.get("ref"):
            lines.append(f"claimRef:               {claim['ref']}")
    holds = ws.get("holds")
    if isinstance(holds, dict) and holds:
        lines.append(f"holds:                  {', '.join(sorted(holds.keys()))}")
    tools = ws.get("tools")
    if isinstance(tools, list) and tools:
        tool_ids = [str(t.get("id", "")) for t in tools if isinstance(t, dict) and t.get("id")]
        lines.append(f"tools:                  {', '.join(tool_ids)}")
    if ws.get("pathNote"):
        lines.append(f"pathNote:               {ws['pathNote']}")
    if isinstance(hold, dict) and hold:
        lines.append(f"holdId:                 {hold.get('holdId', '')}")
        if hold.get("summary"):
            lines.append(f"holdSummary:            {hold['summary']}")
    return "\n".join(lines)


# ---------- Subcommand handlers ----------


def _cmd_health(client: LauncherClient, args: argparse.Namespace) -> int:
    data = client.request("GET", "/api/health")
    if args.as_json:
        _print_json(data)
    else:
        info = data if isinstance(data, dict) else {}
        name = str(info.get("name") or "FiLauncher")
        version = str(info.get("version") or "")
        header = f"OK  {name}"
        if version:
            header += f" {version}"
        header += f" ({client.endpoint})"
        print(header)
        if info.get("platform"):
            print(f"platform:     {info['platform']}")
        if info.get("mode"):
            print(f"mode:         {info['mode']}")
        if info.get("hostname"):
            print(f"hostname:     {info['hostname']}")
        caps = info.get("capabilities")
        if isinstance(caps, dict) and caps:
            enabled = [str(k) for k, v in caps.items() if v is True]
            disabled = [str(k) for k, v in caps.items() if v is False]
            parts: list[str] = []
            if enabled:
                parts.append("on=" + ",".join(enabled))
            if disabled:
                parts.append("off=" + ",".join(disabled))
            if parts:
                print(f"capabilities: {'  '.join(parts)}")
    return EXIT_OK


def _cmd_remotes_list(_client: LauncherClient, args: argparse.Namespace) -> int:
    path = resolve_remotes_path()
    remotes = load_remotes(path)
    items = [
        {
            "name": name,
            "url": info["url"],
            "token": _mask_token(info.get("token", "")),
            "hasToken": bool(info.get("token", "")),
        }
        for name, info in sorted(remotes.items())
    ]
    if args.as_json:
        _print_json({"ok": True, "file": str(path), "remotes": items})
    else:
        if not items:
            print("(无已保存的远端)")
            return EXIT_OK
        rows = [[item["name"], item["url"], item["token"] or "(none)"] for item in items]
        print(_format_table(["NAME", "URL", "TOKEN"], rows))
    return EXIT_OK


def _cmd_remotes_add(_client: LauncherClient, args: argparse.Namespace) -> int:
    name = (args.name or "").strip()
    if not _REMOTE_NAME_RE.match(name):
        raise CtlError(
            f"无效的远端名称 '{name}'（仅支持 1-64 位字母、数字、'.'、'_'、'-'）",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    raw_url = (args.url or "").strip()
    if not raw_url:
        raise CtlError("remotes add 必须指定 --url <url>", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    base_url = _normalize_base_url(raw_url)

    token_env = (args.token_env or "").strip()
    token_stdin = bool(args.token_stdin)
    explicit_token = (args.token or "").strip()
    sources = sum([bool(explicit_token), bool(token_env), token_stdin])
    if sources > 1:
        raise CtlError(
            "--token、--token-env 与 --token-stdin 只能指定其一",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    if explicit_token:
        token = explicit_token
    elif token_env:
        token = os.environ.get(token_env, "").strip()
        if not token:
            raise CtlError(
                f"环境变量 {token_env} 未设置或为空",
                error_code="INVALID_PARAMS",
                exit_code=EXIT_INVALID_PARAMS,
            )
    elif token_stdin:
        token = sys.stdin.read().strip()
        if not token:
            raise CtlError("从 stdin 读取的 token 为空", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    else:
        token = os.environ.get("FILAUNCHER_TOKEN", "").strip()
    if not token:
        raise CtlError(
            "remotes add 需要提供认证 token（--token / --token-env / --token-stdin 或 FILAUNCHER_TOKEN）",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )

    path = resolve_remotes_path()
    remotes = load_remotes(path)
    existed = name in remotes
    remotes[name] = {"url": base_url, "token": token}
    save_remotes(remotes, path)

    if args.as_json:
        _print_json({
            "ok": True,
            "action": "updated" if existed else "added",
            "name": name,
            "url": base_url,
            "hasToken": True,
            "file": str(path),
        })
    else:
        verb = "已更新" if existed else "已添加"
        print(f"{verb}远端 {name}: {base_url} (token={_mask_token(token)})")
    return EXIT_OK


def _cmd_remotes_remove(_client: LauncherClient, args: argparse.Namespace) -> int:
    name = (args.name or "").strip()
    if not name:
        raise CtlError("remotes remove 必须指定 <name>", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    path = resolve_remotes_path()
    remotes = load_remotes(path)
    if name not in remotes:
        raise CtlError(
            f"未找到名为 '{name}' 的远端配置",
            error_code="REMOTE_NOT_FOUND",
            exit_code=EXIT_NO_MATCHING,
        )
    del remotes[name]
    save_remotes(remotes, path)
    if args.as_json:
        _print_json({"ok": True, "removed": True, "name": name, "file": str(path)})
    else:
        print(f"已移除远端 {name}")
    return EXIT_OK


def _card_matches_filters(
    card: dict[str, Any],
    *,
    branch: str = "",
    wc_type: str = "",
    tags: list[str] | None = None,
    origin: str = "",
    pool: str = "",
    claimable_only: bool = False,
    unclaimed_only: bool = False,
) -> bool:
    insp = card.get("inspection") if isinstance(card.get("inspection"), dict) else {}
    if branch:
        c_branch = str(card.get("branch") or insp.get("branch") or "")
        if c_branch != branch:
            return False
    if pool:
        if str(card.get("poolId") or "").strip().lower() != pool.strip().lower():
            return False
    if wc_type:
        c_type = str(card.get("workcopyType") or "").strip().lower()
        if c_type != wc_type.strip().lower():
            return False
    if tags:
        card_tags: set[str] = set()
        for field in ("tags", "poolTags"):
            vals = card.get(field)
            if isinstance(vals, list):
                for item in vals:
                    if isinstance(item, str) and item.strip():
                        card_tags.add(item.strip().lower())
        for req_tag in tags:
            if req_tag.strip().lower() not in card_tags:
                return False
    if origin:
        want = origin.strip().lower()
        raw_origin = str(card.get("origin") or "").strip().lower()
        if want == "pool":
            if raw_origin in _DIRECT_ORIGINS:
                return False
        elif want == "direct":
            if raw_origin not in _DIRECT_ORIGINS:
                return False
        elif raw_origin != want:
            return False
    if claimable_only and not bool(card.get("claimable")):
        return False
    if unclaimed_only and isinstance(card.get("claim"), dict) and str(card["claim"].get("summary") or "").strip():
        return False
    return True


def _cmd_list(client: LauncherClient, args: argparse.Namespace) -> int:
    raw = client.request("GET", "/api/projects")
    projects = raw if isinstance(raw, list) else []
    filtered = [
        p for p in projects
        if isinstance(p, dict)
        and _card_matches_filters(
            p,
            branch=args.branch or "",
            wc_type=args.workcopy_type or "",
            tags=args.tags,
            origin=args.origin or "",
            claimable_only=bool(args.claimable),
            unclaimed_only=bool(args.unclaimed_only),
        )
    ]
    if args.as_json:
        _print_json({"ok": True, "count": len(filtered), "projects": filtered})
    else:
        if not filtered:
            print("(无匹配工程)")
            return EXIT_OK
        rows: list[list[str]] = []
        for card in filtered:
            insp = card.get("inspection") if isinstance(card.get("inspection"), dict) else {}
            occ = card.get("occupancy") if isinstance(card.get("occupancy"), dict) else {}
            occupied = "yes" if occ.get("state") == "active" else "no"
            path = str(insp.get("physicalPath") or card.get("root") or insp.get("path") or "")
            rows.append([
                str(card.get("id") or ""),
                str(card.get("name") or ""),
                str(card.get("origin") or ""),
                str(card.get("branch") or insp.get("branch") or ""),
                str(card.get("linkName") or insp.get("linkName") or ""),
                str(card.get("workcopyType") or ""),
                str(insp.get("state") or ""),
                occupied,
                path,
            ])
        print(_format_table(["ID", "NAME", "ORIGIN", "BRANCH", "LINK", "TYPE", "STATE", "OCCUPIED", "PHYSICAL_PATH"], rows))
    return EXIT_OK


def _cmd_resolve(client: LauncherClient, args: argparse.Namespace) -> int:
    if args.print_work_path and args.print_physical_path:
        raise CtlError(
            "--print-work-path 与 --print-physical-path 不能同时指定",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    if args.hold and not (args.holder or "").strip():
        raise CtlError(
            "使用 --hold 时必须同时指定 --holder",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    if args.owner_pid is not None:
        validate_positive_int(args.owner_pid, "--owner-pid")
    if args.timeout is not None:
        validate_positive_float(args.timeout, "--timeout")

    payload: dict[str, Any] = {}
    if args.id:
        payload["id"] = args.id.strip()
    if args.link:
        payload["linkName"] = args.link.strip()
    if args.branch:
        payload["branch"] = args.branch.strip()
    if args.workcopy_type:
        payload["workcopyType"] = args.workcopy_type.strip()
    if args.tags:
        payload["tags"] = [t.strip() for t in args.tags if t.strip()]
    if args.pool:
        payload["poolId"] = args.pool.strip()
    if args.name:
        payload["name"] = args.name.strip()
    if args.origin:
        payload["origin"] = args.origin.strip()
    if args.idle_only:
        payload["idleOnly"] = True
    if args.claimable:
        payload["claimable"] = True
    if args.unclaimed_only:
        payload["unclaimedOnly"] = True
    if args.require_clean:
        payload["requireClean"] = True
    if args.mode:
        payload["mode"] = args.mode
    if args.allow_unmounted:
        payload["allowUnmounted"] = True
    if args.prepare:
        payload["autoPrepare"] = True
    if args.max_branch_slots is not None:
        if not (1 <= args.max_branch_slots <= 16):
            raise CtlError(
                "--max-branch-slots 须为 1..16 之间的整数",
                error_code="INVALID_PARAMS",
                exit_code=EXIT_INVALID_PARAMS,
            )
        payload["maxBranchSlots"] = args.max_branch_slots
    if args.auto_expand:
        payload["autoExpand"] = True
    if args.hold:
        payload["hold"] = True
        payload["holder"] = args.holder.strip()
        payload["ttl"] = (args.ttl or "30m").strip()
        if args.owner_pid is not None:
            payload["ownerPid"] = args.owner_pid
        if args.label:
            payload["label"] = args.label
    else:
        if args.holder:
            payload["holder"] = args.holder.strip()
        if args.owner_pid is not None:
            payload["ownerPid"] = args.owner_pid
        if args.label:
            payload["label"] = args.label
    if args.all:
        payload["all"] = True
    if args.target_revision is not None:
        validate_positive_int(args.target_revision, "--target-revision")
        payload["targetRevision"] = args.target_revision

    http_timeout = args.timeout if args.timeout is not None else (
        DEFAULT_PREPARE_TIMEOUT if (args.prepare or args.auto_expand) else DEFAULT_HTTP_TIMEOUT
    )
    data = client.request("POST", "/api/projects/resolve", payload, timeout=http_timeout)
    ws = data.get("workspace") if isinstance(data, dict) and isinstance(data.get("workspace"), dict) else {}

    if args.print_physical_path:
        path = str(ws.get("physicalPath") or ws.get("recommendedProcessPath") or "").strip()
        if not path:
            raise CtlError(
                "匹配的工程当前没有可用的 physicalPath（可能尚未挂槽）",
                error_code="WORKSPACE_UNMOUNTED",
                exit_code=EXIT_UNMOUNTED,
            )
        print(path)
        return EXIT_OK

    if args.print_work_path:
        path = str(ws.get("workPath") or "").strip()
        if not path:
            raise CtlError(
                "匹配的工程当前没有可用的 workPath（可能尚未挂槽）",
                error_code="WORKSPACE_UNMOUNTED",
                exit_code=EXIT_UNMOUNTED,
            )
        print(path)
        return EXIT_OK

    if args.as_json:
        _print_json(data)
    elif args.all and isinstance(data, dict) and isinstance(data.get("candidates"), list):
        rows = [
            [
                str(c.get("projectId") or ""),
                str(c.get("name") or ""),
                str(c.get("branch") or ""),
                "" if c.get("revision") is None else str(c.get("revision")),
                str(c.get("linkName") or ""),
                str(c.get("workcopyType") or ""),
                str(c.get("state") or ""),
                "yes" if c.get("occupied") else "no",
            ]
            for c in data["candidates"]
            if isinstance(c, dict)
        ]
        print(_format_table(["PROJECT_ID", "NAME", "BRANCH", "REVISION", "LINK", "TYPE", "STATE", "OCCUPIED"], rows))
    else:
        hold_info = data.get("hold") if isinstance(data, dict) and isinstance(data.get("hold"), dict) else None
        text = _format_workspace_human(ws, hold=hold_info)
        if isinstance(data, dict) and data.get("expanded") is True:
            text += "\nexpanded:               true (auto-expanded)"
        print(text)
    return EXIT_OK


def _cmd_inspect(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("inspect 需要指定 --id 或 --link", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    timeout = validate_positive_float(args.timeout, "--timeout")
    project_id = resolve_project_id(client, args.id, args.link)
    receipt = client.request("POST", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/inspect", {})
    task: dict[str, Any]
    if isinstance(receipt, dict) and receipt.get("taskId"):
        task = poll_task(client, str(receipt["taskId"]), timeout=timeout)
    elif isinstance(receipt, dict):
        task = receipt
    else:
        task = {"state": "succeeded"}

    state = str(task.get("state") or "").strip().lower()
    if state and state not in _TERMINAL_SUCCESS_STATES:
        raise CtlError(
            str(task.get("message") or f"核验任务失败（state={state}）"),
            error_code="TOOL_FAILED",
            exit_code=EXIT_TOOL_FAILED,
        )

    workspace: dict[str, Any] = {}
    project: dict[str, Any] = {}
    try:
        resolved = client.request("POST", "/api/projects/resolve", {"id": project_id, "allowUnmounted": True})
        if isinstance(resolved, dict):
            if isinstance(resolved.get("workspace"), dict):
                workspace = resolved["workspace"]
            if isinstance(resolved.get("project"), dict):
                project = resolved["project"]
    except CtlError:
        pass

    result_obj = {
        "ok": True,
        "projectId": project_id,
        "task": task,
        "workspace": workspace,
        "project": project,
    }
    if args.as_json:
        _print_json(result_obj)
    else:
        if workspace:
            print(_format_workspace_human(workspace))
        else:
            print(f"OK  inspect {project_id}: {task.get('message') or task.get('state') or 'done'}")
    return EXIT_OK


def _cmd_tools(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("tools 需要指定 --id 或 --link", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    project_id = resolve_project_id(client, args.id, args.link)
    suffix = "?all=true" if args.all else ""
    data = client.request("GET", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/tools{suffix}")
    if args.as_json:
        _print_json(data)
    else:
        tools = data.get("tools") if isinstance(data, dict) and isinstance(data.get("tools"), list) else []
        if not tools:
            print(f"(工程 {project_id} 无可用工具)")
            return EXIT_OK
        rows: list[list[str]] = []
        for tool in tools:
            if not isinstance(tool, dict):
                continue
            mutex = tool.get("mutex")
            mutex_str = ",".join(str(x) for x in mutex) if isinstance(mutex, list) else str(mutex or "")
            pdefs = tool.get("paramDefs")
            params_str = ",".join(
                str(d.get("name", "")) for d in pdefs if isinstance(d, dict) and d.get("name")
            ) if isinstance(pdefs, list) else ""
            rows.append([
                str(tool.get("id") or ""),
                str(tool.get("label") or ""),
                str(tool.get("kind") or "tool"),
                str(tool.get("runMode") or ""),
                mutex_str,
                params_str,
            ])
        print(_format_table(["ID", "LABEL", "KIND", "RUN_MODE", "MUTEX", "PARAMS"], rows))
    return EXIT_OK


def _cmd_hold(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("hold 需要指定 --id 或 --link", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    holder = (args.holder or "").strip()
    if not holder:
        raise CtlError("hold 必须指定 --holder", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    payload: dict[str, Any] = {
        "holder": holder,
        "ttl": (args.ttl or "30m").strip(),
        "mode": args.mode or "exclusive",
    }
    if args.owner_pid is not None:
        payload["ownerPid"] = validate_positive_int(args.owner_pid, "--owner-pid")
    if args.label:
        payload["label"] = args.label
    project_id = resolve_project_id(client, args.id, args.link)
    data = client.request("POST", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/hold", payload)
    if args.as_json:
        _print_json(data)
    else:
        if isinstance(data, dict):
            print(f"holdId:       {data.get('holdId', '')}")
            print(f"physicalPath: {data.get('physicalPath', '')}")
            print(f"mode:         {data.get('mode', payload['mode'])}")
            print(f"ttl:          {data.get('ttl', payload['ttl'])}")
            if data.get("expiresAt"):
                print(f"expiresAt:    {data['expiresAt']}")
            if data.get("ownerPid") is not None:
                print(f"ownerPid:     {data['ownerPid']}")
            if data.get("slot"):
                print(f"slot:         {data['slot']}")
            if data.get("direct"):
                print("direct:       true")
            if data.get("summary"):
                print(f"summary:      {data['summary']}")
        else:
            print("OK")
    return EXIT_OK


def _cmd_unhold(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("unhold 需要指定 --id 或 --link", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    holder = (args.holder or "").strip()
    hold_id = (args.hold_id or "").strip()
    if not holder and not hold_id:
        raise CtlError("unhold 必须指定 --holder 或 --hold-id", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    project_id = resolve_project_id(client, args.id, args.link)
    payload: dict[str, Any] = {}
    if hold_id:
        payload["holdId"] = hold_id
    if holder:
        payload["holder"] = holder
    data = client.request("POST", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/unhold", payload)
    if args.as_json:
        _print_json(data)
    else:
        if isinstance(data, dict):
            print(f"holdId:  {data.get('holdId', '')}")
            print(f"removed: {data.get('removed', False)}")
            if data.get("summary"):
                print(f"summary: {data['summary']}")
        else:
            print("OK")
    return EXIT_OK


def _cmd_run(client: LauncherClient, args: argparse.Namespace) -> int:
    tool_id = (args.tool or "").strip()
    if not tool_id:
        raise CtlError("run 必须指定 --tool <toolId>", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    has_target = bool((args.id or "").strip() or (args.link or "").strip())
    if not args.standalone and not has_target:
        raise CtlError(
            "run 必须指定目标工程（--id / --link）或使用 --standalone",
            error_code="INVALID_PARAMS",
            exit_code=EXIT_INVALID_PARAMS,
        )
    param_values = parse_params(args.params)
    timeout = validate_positive_float(args.timeout, "--timeout")

    project_id = resolve_project_id(client, args.id, args.link) if has_target else ""
    if args.standalone:
        suffix = "preview" if args.preview else "run"
        route = f"/api/apps/{urllib.parse.quote(tool_id, safe='')}/{suffix}"
        payload: dict[str, Any] = {"caller": "agent"}
        if project_id:
            payload["projectId"] = project_id
        if (args.project_root or "").strip():
            payload["projectRoot"] = args.project_root.strip()
        if param_values:
            payload["paramValues"] = param_values
    else:
        suffix = "preview" if args.preview else "open"
        route = f"/api/projects/{urllib.parse.quote(project_id, safe='')}/{suffix}"
        payload = {"appId": tool_id, "caller": "agent"}
        if param_values:
            payload["paramValues"] = param_values

    receipt = client.request("POST", route, payload)

    if args.preview:
        # Real FiLauncher preview endpoints return an async task receipt;
        # lightweight mocks may return the launch plan synchronously.
        if isinstance(receipt, dict) and receipt.get("taskId") and str(receipt.get("state") or "").lower() in _ACTIVE_TASK_STATES:
            task = poll_task(client, str(receipt["taskId"]), timeout=timeout)
            state = str(task.get("state") or "").strip().lower()
            if state not in _TERMINAL_SUCCESS_STATES:
                raise CtlError(
                    str(task.get("message") or f"预览失败（state={state}）"),
                    error_code="TOOL_FAILED",
                    exit_code=EXIT_TOOL_FAILED,
                )
            plan = task.get("result")
            if isinstance(plan, dict) and isinstance(plan.get("result"), dict):
                plan = plan["result"]
            out = {"ok": True, "taskId": receipt["taskId"], "plan": plan, "task": task}
        else:
            out = receipt if isinstance(receipt, dict) else {"ok": True, "plan": receipt}
        if args.as_json:
            _print_json(out)
        else:
            _print_json(out)
        return EXIT_OK

    if not args.wait:
        if args.as_json:
            _print_json(receipt)
        else:
            if isinstance(receipt, dict):
                print(f"taskId:  {receipt.get('taskId', '')}")
                print(f"state:   {receipt.get('state', '')}")
                if receipt.get("logId"):
                    print(f"logId:   {receipt['logId']}")
            else:
                print("OK")
        return EXIT_OK

    # --wait mode
    task_id = str(receipt.get("taskId") or "") if isinstance(receipt, dict) else ""
    if task_id:
        task = poll_task(client, task_id, timeout=timeout)
    elif isinstance(receipt, dict):
        task = receipt
    else:
        task = {"state": "failed", "message": "未返回 taskId"}

    state_raw = str(task.get("state") or "")
    state = state_raw.strip().lower()
    succeeded = state in _TERMINAL_SUCCESS_STATES
    log_id = task.get("logId") or (receipt.get("logId") if isinstance(receipt, dict) else None)
    log_tail = fetch_log_tail(client, str(log_id) if log_id else None, task)

    out_payload: dict[str, Any] = {
        "ok": succeeded,
        "taskId": task_id,
        "state": state_raw,
        "message": str(task.get("message") or ""),
        "logId": log_id,
        "logTail": log_tail,
        "task": task,
    }
    if not succeeded:
        out_payload["error"] = str(task.get("message") or f"工具执行失败（state={state_raw or 'unknown'}）")
        out_payload["errorCode"] = "TOOL_FAILED"

    if args.as_json:
        _print_json(out_payload)
    else:
        stream = sys.stdout if succeeded else sys.stderr
        print(f"state:   {state_raw}", file=stream)
        if task_id:
            print(f"taskId:  {task_id}", file=stream)
        if out_payload["message"]:
            print(f"message: {out_payload['message']}", file=stream)
        if log_id:
            print(f"logId:   {log_id}", file=stream)
        if log_tail:
            print("--- log tail ---", file=stream)
            for line in log_tail:
                print(line, file=stream)

    return EXIT_OK if succeeded else EXIT_TOOL_FAILED


def _cmd_catalog(client: LauncherClient, args: argparse.Namespace) -> int:
    params: dict[str, str] = {}
    if (args.id or "").strip() or (args.link or "").strip():
        params["projectId"] = resolve_project_id(client, args.id, args.link)
    if (args.q or "").strip():
        params["q"] = args.q.strip()
    if (args.kind or "").strip():
        params["kind"] = args.kind.strip()
    qs = urllib.parse.urlencode(params)
    route = f"/api/agent/catalog?{qs}" if qs else "/api/agent/catalog"
    data = client.request("GET", route)
    if args.as_json:
        _print_json(data)
    else:
        items = data.get("items") if isinstance(data, dict) and isinstance(data.get("items"), list) else []
        if not items:
            print("(无匹配能力)")
            return EXIT_OK
        rows = [
            [
                str(it.get("id") or ""),
                str(it.get("kind") or ""),
                str(it.get("category") or ""),
                str(it.get("label") or ""),
                str(it.get("summary") or ""),
            ]
            for it in items
            if isinstance(it, dict)
        ]
        print(_format_table(["ID", "KIND", "CATEGORY", "LABEL", "SUMMARY"], rows))
        if isinstance(data, dict) and data.get("hint"):
            print(f"\n{data['hint']}")
    return EXIT_OK


def _cmd_describe(client: LauncherClient, args: argparse.Namespace) -> int:
    target_id = (args.target_id or "").strip()
    if not target_id:
        raise CtlError("describe 必须指定目标 ID", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    params: dict[str, str] = {}
    if (args.id or "").strip() or (args.link or "").strip():
        params["projectId"] = resolve_project_id(client, args.id, args.link)
    qs = urllib.parse.urlencode(params)
    quoted = urllib.parse.quote(target_id, safe="")
    route = f"/api/agent/describe/{quoted}?{qs}" if qs else f"/api/agent/describe/{quoted}"
    data = client.request("GET", route)
    _print_json(data)
    return EXIT_OK


def _cmd_exec(client: LauncherClient, args: argparse.Namespace) -> int:
    cmd = list(args.exec_cmd or [])
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        raise CtlError("exec 必须在 -- 后指定要执行的命令", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    holder = (args.holder or "").strip() or f"exec-{os.getpid()}"
    resolve_payload: dict[str, Any] = {
        "hold": True,
        "holder": holder,
        "ownerPid": os.getpid(),
        "ttl": (args.ttl or "30m").strip(),
        "mode": args.mode or "exclusive",
    }
    if args.id:
        resolve_payload["id"] = args.id.strip()
    if args.link:
        resolve_payload["linkName"] = args.link.strip()
    if args.branch:
        resolve_payload["branch"] = args.branch.strip()
    if args.workcopy_type:
        resolve_payload["workcopyType"] = args.workcopy_type.strip()
    if args.tags:
        resolve_payload["tags"] = [t.strip() for t in args.tags if t.strip()]
    if args.pool:
        resolve_payload["poolId"] = args.pool.strip()
    if args.idle_only:
        resolve_payload["idleOnly"] = True
    if args.require_clean:
        resolve_payload["requireClean"] = True
    if args.prepare:
        resolve_payload["autoPrepare"] = True
    if args.max_branch_slots is not None:
        if not (1 <= args.max_branch_slots <= 16):
            raise CtlError(
                "--max-branch-slots 须为 1..16 之间的整数",
                error_code="INVALID_PARAMS",
                exit_code=EXIT_INVALID_PARAMS,
            )
        resolve_payload["maxBranchSlots"] = args.max_branch_slots
    if args.auto_expand:
        resolve_payload["autoExpand"] = True
    if args.label:
        resolve_payload["label"] = args.label

    http_timeout = DEFAULT_PREPARE_TIMEOUT if (args.prepare or args.auto_expand) else DEFAULT_HTTP_TIMEOUT
    resolved = client.request("POST", "/api/projects/resolve", resolve_payload, timeout=http_timeout)
    ws = resolved.get("workspace") if isinstance(resolved, dict) and isinstance(resolved.get("workspace"), dict) else {}
    hold_info = resolved.get("hold") if isinstance(resolved, dict) and isinstance(resolved.get("hold"), dict) else {}
    project_id = str(ws.get("projectId") or "")
    hold_id = str(hold_info.get("holdId") or "")

    env = os.environ.copy()
    env["FI_PROJECT_ID"] = project_id
    env["FI_WORK_PATH"] = str(ws.get("workPath") or "")
    env["FI_PHYSICAL_PATH"] = str(ws.get("physicalPath") or ws.get("recommendedProcessPath") or "")
    env["FI_BRANCH"] = str(ws.get("branch") or "")
    env["FI_REVISION"] = "" if ws.get("revision") is None else str(ws.get("revision"))
    env["FI_LINK_NAME"] = str(ws.get("linkName") or "")

    try:
        proc = subprocess.run(cmd, env=env)
        return int(proc.returncode)
    finally:
        if project_id and hold_id:
            try:
                client.request(
                    "POST",
                    f"/api/projects/{urllib.parse.quote(project_id, safe='')}/unhold",
                    {"holdId": hold_id},
                    timeout=15.0,
                )
            except CtlError:
                pass


def _parse_svn_changelist_header(trimmed: str) -> str | None:
    """Match `svn status -q` changelist header across locales (e.g. Changelist / 修改列表 / 变更列表)."""
    if not trimmed.startswith("--- "):
        return None
    rest = trimmed[4:]
    if not (rest.endswith(":") or rest.endswith("：")):
        return None
    without_colon = rest[:-1]
    if not without_colon.endswith("'"):
        return None
    without_closing_quote = without_colon[:-1]
    open_quote = without_closing_quote.find("'")
    if open_quote < 0:
        return None
    label = without_closing_quote[:open_quote].strip()
    if not label:
        return None
    return without_closing_quote[open_quote + 1 :].strip()


def parse_svn_dirty_lines(stdout: str) -> list[str]:
    """Parse `svn status -q` output, ignoring `ignore` / `ignore-on-commit` changelists."""
    lines: list[str] = []
    in_ignored_changelist = False
    for raw in stdout.splitlines():
        trimmed = raw.strip()
        if not trimmed:
            continue
        header_name = _parse_svn_changelist_header(trimmed)
        if header_name is not None:
            in_ignored_changelist = header_name.lower() in ("ignore", "ignore-on-commit")
            continue
        if in_ignored_changelist:
            continue
        lines.append(trimmed)
    return lines


def _check_workspace_dirty(physical_path: str, timeout: float = 30.0) -> tuple[bool | None, list[str]]:
    if not physical_path or not Path(physical_path).is_dir():
        return None, []
    root = Path(physical_path)
    if (root / ".svn").is_dir():
        try:
            proc = subprocess.run(
                ["svn", "status", "-q", physical_path],
                capture_output=True,
                text=True,
                timeout=timeout,
                encoding="utf-8",
                errors="replace",
                env={**os.environ, "LC_ALL": "C", "LANG": "C", "LANGUAGE": "en"},
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return None, []
        if proc.returncode != 0:
            return None, []
        lines = parse_svn_dirty_lines(proc.stdout)
        return bool(lines), lines[:20]
    if (root / ".git").exists():
        try:
            proc = subprocess.run(
                ["git", "-C", physical_path, "status", "--porcelain"],
                capture_output=True,
                text=True,
                timeout=timeout,
                encoding="utf-8",
                errors="replace",
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return None, []
        if proc.returncode != 0:
            return None, []
        lines = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
        return bool(lines), lines[:20]
    return None, []


def _seat_view(card: dict[str, Any], *, check_dirty: bool = False) -> dict[str, Any]:
    insp = card.get("inspection") if isinstance(card.get("inspection"), dict) else {}
    holds_obj = insp.get("holds") if isinstance(insp.get("holds"), dict) else {}
    hold_ids = list(holds_obj.keys())
    card_id = str(card.get("id") or "")
    origin = str(card.get("origin") or "")
    phys = str(insp.get("physicalPath") or card.get("root") or "")
    work_path = str(insp.get("path") or card.get("root") or "")
    raw_claim = card.get("claim")
    claim = raw_claim if isinstance(raw_claim, dict) and str(raw_claim.get("summary") or "").strip() else None
    claimed = claim is not None
    dirty = insp.get("dirty")
    dirty_sample: list[str] = []
    if check_dirty:
        vcs_dirty, dirty_sample = _check_workspace_dirty(phys)
        if vcs_dirty is not None:
            dirty = vcs_dirty

    return {
        "projectId": card_id,
        "linkName": str(card.get("linkName") or insp.get("linkName") or ""),
        "name": str(card.get("name") or ""),
        "origin": "direct" if origin in _DIRECT_ORIGINS else "pool",
        "poolId": str(card.get("poolId") or ""),
        "branch": str(card.get("branch") or insp.get("branch") or ""),
        "slotId": str(insp.get("slotId") or ""),
        "state": str(insp.get("state") or ""),
        "workPath": work_path,
        "physicalPath": phys,
        "pinnedSlot": bool(card.get("pinnedSlot")),
        "hasPinLock": f"filauncher-pin:{card_id}" in hold_ids,
        "claimable": bool(card.get("claimable")),
        "claimed": claimed,
        "isIdle": not claimed,
        "claim": claim,
        "tags": list(card.get("tags") or []) if isinstance(card.get("tags"), list) else [],
        "note": str(card.get("note") or ""),
        "dirty": dirty,
        "dirtySample": dirty_sample,
        "agentHolds": [h for h in hold_ids if h.startswith("filauncher-agent:")],
    }


def _find_seat_card(projects: list[dict[str, Any]], *, project_id: str = "", link: str = "") -> dict[str, Any]:
    if project_id:
        for p in projects:
            if str(p.get("id") or "") == project_id:
                return p
        raise CtlError(f"未找到工程卡片：{project_id}", error_code="NO_MATCHING_WORKSPACE", exit_code=EXIT_NO_MATCHING)
    needle = link.strip().lower()
    if not needle:
        raise CtlError("请指定目标席位：--link <linkName> 或 --id <projectId>", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    for p in projects:
        if str(p.get("linkName") or "").strip().lower() == needle:
            return p
    for p in projects:
        if str(p.get("id") or "").strip().lower() == needle or str(p.get("name") or "").strip().lower() == needle:
            return p
    raise CtlError(f"未找到席位/卡片：{link}", error_code="NO_MATCHING_WORKSPACE", exit_code=EXIT_NO_MATCHING)


def _format_seats_human(seats: list[dict[str, Any]]) -> str:
    if not seats:
        return "(无匹配席位)"
    rows: list[list[str]] = []
    for s in seats:
        claim = s.get("claim")
        claim_text = str(claim.get("summary") or "") if isinstance(claim, dict) else "空闲"
        if isinstance(claim, dict) and claim.get("owner"):
            claim_text = f"{claim_text} ({claim['owner']})"
        dirty_text = "-" if s.get("dirty") is None else ("dirty" if s.get("dirty") else "clean")
        rows.append([
            str(s.get("linkName") or s.get("name") or ""),
            str(s.get("branch") or ""),
            "yes" if s.get("claimable") else "no",
            claim_text,
            "yes" if s.get("hasPinLock") else "no",
            dirty_text,
            str(s.get("slotId") or s.get("origin") or ""),
            str(s.get("physicalPath") or ""),
        ])
    return _format_table(["LINK", "BRANCH", "CLAIMABLE", "CLAIM", "PIN", "VCS", "SLOT", "PHYSICAL_PATH"], rows)


def _cmd_seat_list(client: LauncherClient, args: argparse.Namespace) -> int:
    raw = client.request("GET", "/api/projects")
    projects = [p for p in (raw if isinstance(raw, list) else []) if isinstance(p, dict)]
    if (args.id or "").strip() or (args.link or "").strip():
        cards = [_find_seat_card(projects, project_id=(args.id or "").strip(), link=(args.link or "").strip())]
    else:
        cards = [
            p for p in projects
            if (args.all or bool(p.get("claimable")) or (isinstance(p.get("claim"), dict) and str(p["claim"].get("summary") or "").strip()))
            and _card_matches_filters(
                p,
                branch=args.branch or "",
                tags=args.tags,
                pool=args.pool or "",
                unclaimed_only=bool(args.idle_only),
            )
        ]
        cards.sort(key=lambda p: str(p.get("linkName") or p.get("name") or "").lower())
    seats = [_seat_view(c, check_dirty=bool(args.check_dirty)) for c in cards]
    if args.as_json:
        _print_json({"ok": True, "count": len(seats), "seats": seats})
    else:
        print(_format_seats_human(seats))
    return EXIT_OK


def _cmd_seat_claim(client: LauncherClient, args: argparse.Namespace) -> int:
    summary = (args.summary or "").strip()
    if not summary:
        raise CtlError("claim 必须指定非空 --summary <text>", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    has_target = bool((args.id or "").strip() or (args.link or "").strip())
    if args.auto and has_target:
        raise CtlError("--auto 与 --id / --link 不能同时指定", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    if not args.auto and not has_target:
        raise CtlError("请指定目标席位（--link / --id）或使用 --auto 自动选择空闲席位", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)

    if args.auto:
        resolve_payload: dict[str, Any] = {
            "claimable": True,
            "unclaimedOnly": True,
            "idleOnly": True,
            "allowUnmounted": True,
        }
        if args.branch:
            resolve_payload["branch"] = args.branch.strip()
        if args.pool:
            resolve_payload["poolId"] = args.pool.strip()
        if args.tags:
            resolve_payload["tags"] = [t.strip() for t in args.tags if t.strip()]
        resolved = client.request("POST", "/api/projects/resolve", resolve_payload)
        ws = resolved.get("workspace") if isinstance(resolved, dict) and isinstance(resolved.get("workspace"), dict) else {}
        project_id = str(ws.get("projectId") or "").strip()
        if not project_id:
            proj = resolved.get("project") if isinstance(resolved, dict) and isinstance(resolved.get("project"), dict) else {}
            project_id = str(proj.get("id") or "").strip()
        if not project_id:
            raise CtlError("未找到可用的空闲席位", error_code="SEAT_OCCUPIED", exit_code=EXIT_BUSY)
    else:
        project_id = resolve_project_id(client, args.id, args.link)

    payload: dict[str, Any] = {"summary": summary}
    if args.detail is not None:
        payload["detail"] = args.detail
    if args.ref is not None:
        payload["ref"] = args.ref
    if args.owner is not None:
        payload["owner"] = args.owner
    if args.tone:
        payload["tone"] = args.tone
    if args.force:
        payload["force"] = True
    if args.no_dirty_check:
        payload["checkDirty"] = False

    data = client.request("POST", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/claim", payload)
    proj_obj = data.get("project") if isinstance(data, dict) and isinstance(data.get("project"), dict) else {}
    seat = _seat_view(proj_obj) if proj_obj else {}
    if args.as_json:
        _print_json({"ok": True, "action": "claim", "projectId": project_id, "claim": data.get("claim"), "seat": seat})
    else:
        print(_format_seats_human([seat]) if seat else f"OK  claimed {project_id}")
    return EXIT_OK


def _cmd_seat_update(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("update 需要指定 --link 或 --id", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    payload: dict[str, Any] = {}
    if args.summary is not None:
        payload["summary"] = args.summary
    if args.detail is not None:
        payload["detail"] = args.detail
    if args.ref is not None:
        payload["ref"] = args.ref
    if args.owner is not None:
        payload["owner"] = args.owner
    if args.tone:
        payload["tone"] = args.tone
    if not payload:
        raise CtlError("至少提供一个待更新字段（--summary / --detail / --ref / --owner / --tone）", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    project_id = resolve_project_id(client, args.id, args.link)
    data = client.request("PATCH", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/claim", payload)
    proj_obj = data.get("project") if isinstance(data, dict) and isinstance(data.get("project"), dict) else {}
    seat = _seat_view(proj_obj) if proj_obj else {}
    if args.as_json:
        _print_json({"ok": True, "action": "update", "projectId": project_id, "claim": data.get("claim"), "seat": seat})
    else:
        print(_format_seats_human([seat]) if seat else f"OK  updated {project_id}")
    return EXIT_OK


def _cmd_seat_release(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("release 需要指定 --link 或 --id", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    payload: dict[str, Any] = {}
    if args.force:
        payload["force"] = True
    if args.no_dirty_check:
        payload["checkDirty"] = False
    project_id = resolve_project_id(client, args.id, args.link)
    data = client.request("POST", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/unclaim", payload)
    proj_obj = data.get("project") if isinstance(data, dict) and isinstance(data.get("project"), dict) else {}
    seat = _seat_view(proj_obj) if proj_obj else {}
    if args.as_json:
        _print_json({"ok": True, "action": "release", "projectId": project_id, "wasClaimed": bool(data.get("wasClaimed")), "seat": seat})
    else:
        print(_format_seats_human([seat]) if seat else f"OK  released {project_id}")
    return EXIT_OK


def _cmd_seat_config(client: LauncherClient, args: argparse.Namespace) -> int:
    if not (args.id or "").strip() and not (args.link or "").strip():
        raise CtlError("config 需要指定 --link 或 --id", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    if bool(args.enable) == bool(args.disable):
        raise CtlError("config 必须指定 --enable 或 --disable（二选一）", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    claimable = bool(args.enable)
    project_id = resolve_project_id(client, args.id, args.link)
    data = client.request("PATCH", f"/api/projects/{urllib.parse.quote(project_id, safe='')}", {"claimable": claimable})
    seat = _seat_view(data) if isinstance(data, dict) else {}
    if args.as_json:
        _print_json({"ok": True, "action": "config", "projectId": project_id, "claimable": claimable, "seat": seat})
    else:
        state_text = "启用" if claimable else "停用"
        print(f"OK  已{state_text}席位 {seat.get('linkName') or seat.get('name') or project_id}")
    return EXIT_OK


def _resolve_vhdx_target(
    client: LauncherClient,
    *,
    pool_id: str,
    slot_id: str,
    project_id: str,
    link_name: str,
    require_slot: bool = True,
) -> tuple[str, str, str, dict[str, Any] | None]:
    p_id = (pool_id or "").strip()
    s_id = (slot_id or "").strip()
    proj_id = (project_id or "").strip()
    link = (link_name or "").strip()

    if link or proj_id:
        payload: dict[str, Any] = {"allowUnmounted": False}
        if proj_id:
            payload["id"] = proj_id
        else:
            payload["linkName"] = link
        resolved = client.request("POST", "/api/projects/resolve", payload)
        ws = resolved.get("workspace") if isinstance(resolved, dict) and isinstance(resolved.get("workspace"), dict) else {}
        if str(ws.get("origin") or "") != "pool" or not str(ws.get("poolId") or "").strip():
            raise CtlError("目标工程不是池化工程，无 VHDX 子盘", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
        res_pool = str(ws.get("poolId") or "").strip()
        res_slot = str(ws.get("slotId") or "").strip()
        res_proj = str(ws.get("projectId") or proj_id).strip()
        if p_id and p_id != res_pool:
            raise CtlError(f"--pool {p_id} 与解析结果 {res_pool} 冲突", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
        if s_id and res_slot and s_id != res_slot:
            raise CtlError(f"--slot {s_id} 与解析结果 {res_slot} 冲突", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
        final_slot = res_slot or s_id
        if require_slot and not final_slot:
            raise CtlError("目标工程尚未挂槽，无法定位 VHDX 子盘", error_code="WORKSPACE_UNMOUNTED", exit_code=EXIT_UNMOUNTED)
        return res_pool, final_slot, res_proj, ws

    if not p_id:
        raise CtlError("请指定 --link / --id，或指定 --pool（配合 --slot）", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    if require_slot and not s_id:
        raise CtlError("使用 --pool 时必须同时指定 --slot", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    return p_id, s_id, "", None


def _cmd_vhdx_status(client: LauncherClient, args: argparse.Namespace) -> int:
    pool_id, slot_id, _proj_id, _ws = _resolve_vhdx_target(
        client,
        pool_id=args.pool,
        slot_id=args.slot,
        project_id=args.id,
        link_name=args.link,
        require_slot=False,
    )
    data = client.request("GET", f"/api/pools/{urllib.parse.quote(pool_id, safe='')}/slots-admin", timeout=30.0)
    slots = data.get("slots") if isinstance(data, dict) and isinstance(data.get("slots"), list) else []
    target_slot = next((s for s in slots if isinstance(s, dict) and str(s.get("id") or "") == slot_id), None) if slot_id else None
    vhdx_view = data.get("vhdx") if isinstance(data, dict) else None
    if args.as_json:
        _print_json({
            "ok": True,
            "poolId": pool_id,
            "slotId": slot_id or None,
            "slot": target_slot,
            "slots": slots,
            "vhdx": vhdx_view,
        })
    else:
        print(f"Pool: {pool_id}")
        bases = vhdx_view.get("bases") if isinstance(vhdx_view, dict) and isinstance(vhdx_view.get("bases"), list) else []
        if bases:
            base_rows = [
                [
                    str(b.get("baseKey") or ""),
                    str(b.get("branch") or ""),
                    str(b.get("chainDepth") if b.get("chainDepth") is not None else 0),
                    str(b.get("childrenCount") if b.get("childrenCount") is not None else 0),
                    str(b.get("label") or ""),
                ]
                for b in bases
                if isinstance(b, dict)
            ]
            print("母盘:")
            print(_format_table(["BASE", "BRANCH", "DEPTH", "CHILDREN", "LABEL"], base_rows))
        slot_rows: list[list[str]] = []
        for s in slots:
            if not isinstance(s, dict):
                continue
            if slot_id and str(s.get("id") or "") != slot_id:
                continue
            vm = s.get("vhdx") if isinstance(s.get("vhdx"), dict) else {}
            slot_rows.append([
                str(s.get("id") or ""),
                str(s.get("branch") or ""),
                str(s.get("state") or s.get("phase") or ""),
                f"{vm.get('base', '-')}/{vm.get('child', '-')}" if vm else "-",
                f"{vm.get('blockSizeMB', '')}MB" if vm else "-",
                str(s.get("path") or ""),
            ])
        print("槽位:")
        print(_format_table(["SLOT", "BRANCH", "STATE", "VHDX", "BLOCK", "PATH"], slot_rows))
    return EXIT_OK


def _cmd_vhdx_reset(client: LauncherClient, args: argparse.Namespace) -> int:
    timeout = validate_positive_float(args.timeout, "--timeout")
    holder = (args.holder or "").strip()
    if args.unhold and not holder:
        raise CtlError("使用 --unhold 时必须同时指定 --holder", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)
    if args.block_size_mb is not None:
        validate_positive_int(args.block_size_mb, "--block-size-mb")

    pool_id, slot_id, project_id, _ws = _resolve_vhdx_target(
        client,
        pool_id=args.pool,
        slot_id=args.slot,
        project_id=args.id,
        link_name=args.link,
        require_slot=True,
    )
    if args.unhold and not project_id:
        raise CtlError("使用 --unhold 时必须通过 --link 或 --id 指定工程卡片", error_code="INVALID_PARAMS", exit_code=EXIT_INVALID_PARAMS)

    unheld = False
    if args.unhold:
        client.request("POST", f"/api/projects/{urllib.parse.quote(project_id, safe='')}/unhold", {"holder": holder})
        unheld = True

    payload: dict[str, Any] = {"action": "vhdx-reset", "slot": slot_id}
    if args.block_size_mb is not None:
        payload["blockSizeMB"] = args.block_size_mb
    if holder and not args.unhold:
        payload["holder"] = holder

    data = client.request(
        "POST",
        f"/api/pools/{urllib.parse.quote(pool_id, safe='')}/slots-admin",
        payload,
        timeout=timeout,
    )
    view = data.get("view") if isinstance(data, dict) and isinstance(data.get("view"), dict) else {}
    slots = view.get("slots") if isinstance(view.get("slots"), list) else []
    updated_slot = next((s for s in slots if isinstance(s, dict) and str(s.get("id") or "") == slot_id), None)
    summary = str(data.get("summary") or f"已重置 VHDX 子盘 {slot_id}") if isinstance(data, dict) else f"已重置 VHDX 子盘 {slot_id}"
    if args.as_json:
        _print_json({
            "ok": True,
            "action": "reset",
            "poolId": pool_id,
            "slotId": slot_id,
            "projectId": project_id or None,
            "unheld": unheld,
            "summary": summary,
            "slot": updated_slot,
            "vhdx": view.get("vhdx"),
        })
    else:
        print(f"OK  {summary}" + (f" (unheld={holder})" if unheld else ""))
    return EXIT_OK


def _cmd_vhdx_audit(client: LauncherClient, args: argparse.Namespace) -> int:
    timeout = validate_positive_float(args.timeout, "--timeout")
    pool_id, slot_id, _project_id, _ws = _resolve_vhdx_target(
        client,
        pool_id=args.pool,
        slot_id=args.slot,
        project_id=args.id,
        link_name=args.link,
        require_slot=True,
    )
    payload: dict[str, Any] = {
        "action": "vhdx-audit",
        "slot": slot_id,
        "skipFileMap": not bool(args.file_map),
    }
    data = client.request(
        "POST",
        f"/api/pools/{urllib.parse.quote(pool_id, safe='')}/slots-admin",
        payload,
        timeout=timeout,
    )
    audit = data.get("audit") if isinstance(data, dict) else None
    summary = str(data.get("summary") or f"完成 {slot_id} VHDX 空间审计") if isinstance(data, dict) else f"完成 {slot_id} VHDX 空间审计"
    if args.as_json:
        _print_json({
            "ok": True,
            "action": "audit",
            "poolId": pool_id,
            "slotId": slot_id,
            "summary": summary,
            "audit": audit,
        })
    else:
        print(f"OK  {summary}")
        bat = audit.get("batSummary") if isinstance(audit, dict) and isinstance(audit.get("batSummary"), dict) else {}
        if bat:
            print(
                f"    fileSize={bat.get('fileSizeGB', '?')} GiB, "
                f"blockSize={bat.get('blockSizeMB', '?')} MB, "
                f"allocatedBlocks={bat.get('allocatedBlocks', '?')}"
            )
    return EXIT_OK


def _cmd_vhdx_events(client: LauncherClient, args: argparse.Namespace) -> int:
    pool_id = args.pool or ""
    slot_id = args.slot or ""
    if args.link or args.id:
        resolved_pool, resolved_slot, _project_id, _ws = _resolve_vhdx_target(
            client,
            pool_id=pool_id,
            slot_id=slot_id,
            project_id=args.id,
            link_name=args.link,
            require_slot=False,
        )
        pool_id = pool_id or resolved_pool
        slot_id = slot_id or resolved_slot
    params: dict[str, str] = {"limit": str(max(1, min(500, int(args.limit))))}
    if args.action:
        params["action"] = str(args.action)
    if pool_id:
        params["poolId"] = str(pool_id)
    if slot_id:
        params["slot"] = str(slot_id)
    if args.base:
        params["baseKey"] = str(args.base)
    if args.errors_only:
        params["errorsOnly"] = "true"
    if args.q:
        params["q"] = str(args.q)
    qs = urllib.parse.urlencode(params)
    data = client.request("GET", f"/api/vhdx/events?{qs}", timeout=30.0)
    items = data.get("items") if isinstance(data, dict) and isinstance(data.get("items"), list) else []
    if args.as_json:
        _print_json({
            "ok": True,
            "action": "events",
            **(data if isinstance(data, dict) else {"items": items}),
        })
        return EXIT_OK
    if not items:
        print("暂无匹配的 VHDX 审计事件。")
        return EXIT_OK
    print(f"{'TIME':<23} | {'ACTION':<24} | {'TARGET':<12} | {'OK':<4} | {'SIZE':<14} | {'MS':<7} | SUMMARY")
    for it in items:
        if not isinstance(it, dict):
            continue
        ts = str(it.get("ts") or "")[:23]
        act = str(it.get("action") or "")[:24]
        target = str(it.get("slot") or it.get("baseKey") or it.get("poolId") or "-")[:12]
        ok_s = "OK" if it.get("ok") else "FAIL"
        sb = it.get("sizeBeforeGB")
        sa = it.get("sizeAfterGB")
        if sb is not None and sa is not None:
            size_s = f"{sb}->{sa}G"
        elif sb is not None:
            size_s = f"{sb}G"
        elif sa is not None:
            size_s = f"{sa}G"
        else:
            size_s = "-"
        ms = it.get("durationMs")
        ms_s = str(ms) if ms is not None else "-"
        summary = str(it.get("summary") or it.get("error") or "").replace("\r", " ").replace("\n", " ")
        print(f"{ts:<23} | {act:<24} | {target:<12} | {ok_s:<4} | {size_s:<14} | {ms_s:<7} | {summary}")
    return EXIT_OK


def _cmd_pool_shrink(client: LauncherClient, args: argparse.Namespace) -> int:
    pool_id = str(args.pool or "").strip()
    if not pool_id:
        raise CliError("请指定 --pool <poolId>", exit_code=EXIT_BAD_ARGS)
    payload: dict[str, Any] = {}
    if args.branch:
        payload["branch"] = str(args.branch).strip()
    if args.default_keep is not None:
        if not (0 <= args.default_keep <= 99):
            raise CliError("--default-keep 须为 0..99 的整数", exit_code=EXIT_BAD_ARGS)
        payload["defaultKeep"] = int(args.default_keep)
    if args.keep:
        keep_map: dict[str, int] = {}
        for item in args.keep:
            raw = str(item or "").strip()
            if "=" not in raw:
                raise CliError(f"--keep 格式应为 branch=N：{raw}", exit_code=EXIT_BAD_ARGS)
            br, val_s = raw.split("=", 1)
            br = br.strip()
            if not br:
                raise CliError(f"--keep 缺少分支名：{raw}", exit_code=EXIT_BAD_ARGS)
            try:
                val = int(val_s.strip())
            except ValueError as exc:
                raise CliError(f"--keep 数量须为整数：{raw}", exit_code=EXIT_BAD_ARGS) from exc
            if not (0 <= val <= 99):
                raise CliError(f"--keep 数量须为 0..99：{raw}", exit_code=EXIT_BAD_ARGS)
            keep_map[br] = val
        payload["keepByBranch"] = keep_map
    if args.reset_idle:
        payload["resetIdle"] = True
    if args.reset_over_gb is not None:
        if args.reset_over_gb <= 0:
            raise CliError("--reset-over-gb 须为正数", exit_code=EXIT_BAD_ARGS)
        payload["resetOverGb"] = float(args.reset_over_gb)
    if args.dry_run:
        payload["dryRun"] = True
    timeout = validate_positive_float(args.timeout, "--timeout")
    route = f"/api/pools/{urllib.parse.quote(pool_id, safe='')}/shrink"
    data = client.request("POST", route, payload, timeout=timeout)
    if args.as_json:
        _print_json({"ok": bool(data.get("ok", True)), **data})
    else:
        print(str(data.get("summary") or "完成"))
        for item in data.get("shrunk") or []:
            if isinstance(item, dict):
                print(f"  shrink: {item.get('slot')} ({item.get('branch')}, {item.get('sizeBeforeGB') or '-'} GiB)")
        for item in data.get("reset") or []:
            if isinstance(item, dict):
                print(f"  reset:  {item.get('slot')} ({item.get('branch')}, {item.get('sizeBeforeGB') or '-'} -> {item.get('sizeAfterGB') or '-'} GiB)")
        for item in data.get("skipped") or []:
            if isinstance(item, dict):
                print(f"  skip:   {item.get('slot')} ({item.get('branch')}, {item.get('action')}/{item.get('reason')})")
    return EXIT_OK if data.get("ok", True) else EXIT_FAIL


def _cmd_tool_source_status(client: LauncherClient, args: argparse.Namespace) -> int:
    data = client.request("GET", "/api/tool-source", timeout=30.0)
    if args.as_json:
        payload = {"ok": True, **(data if isinstance(data, dict) else {"data": data})}
        _print_json(payload)
    else:
        src = data.get("source") if isinstance(data, dict) and isinstance(data.get("source"), dict) else {}
        tools = data.get("tools") if isinstance(data, dict) and isinstance(data.get("tools"), list) else []
        builtin = data.get("builtinTools") if isinstance(data, dict) and isinstance(data.get("builtinTools"), list) else []
        all_tools = [*builtin, *tools]
        drifted = sum(1 for t in all_tools if isinstance(t, dict) and t.get("syncStatus") == "changed")
        customized = sum(1 for t in all_tools if isinstance(t, dict) and t.get("syncStatus") == "customized")
        synced = bool(data.get("synced")) if isinstance(data, dict) else False
        print(f"url:     {src.get('url') or '-'}")
        print(f"root:    {data.get('root') or '-'}" if isinstance(data, dict) else "root:    -")
        print(f"synced:  {'yes' if synced else 'no'}")
        print(f"tools:   {len(tools)}")
        if drifted:
            print(f"drifted: {drifted}")
        if customized:
            print(f"custom:  {customized}")
    return EXIT_OK


def _cmd_tool_source_sync(client: LauncherClient, args: argparse.Namespace) -> int:
    timeout = validate_positive_float(args.timeout, "--timeout")
    body = {
        "apply": bool(getattr(args, "apply", True)),
        "force": bool(getattr(args, "force", False)),
    }
    data = client.request("POST", "/api/tool-source/sync", body, timeout=timeout)
    if args.as_json:
        payload = {"ok": True, **(data if isinstance(data, dict) else {"data": data})}
        _print_json(payload)
    else:
        status = str(data.get("status") or "同步完成") if isinstance(data, dict) else "同步完成"
        tools = data.get("tools") if isinstance(data, dict) and isinstance(data.get("tools"), list) else []
        print(f"OK  {status} (tools={len(tools)})")
        sync = data.get("sync") if isinstance(data, dict) and isinstance(data.get("sync"), dict) else {}
        updated = sync.get("updated") or []
        added = sync.get("added") or []
        adopted = sync.get("adopted") or []
        skipped = sync.get("skipped") or []
        if updated:
            print(f"updated: {', '.join(str(x) for x in updated)}")
        if added:
            print(f"added:   {', '.join(str(x) for x in added)}")
        if adopted:
            print(f"adopted: {', '.join(str(x) for x in adopted)}")
        if skipped:
            parts = [
                f"{s.get('id')} ({s.get('reason')})" if isinstance(s, dict) else str(s)
                for s in skipped
            ]
            print(f"skipped: {', '.join(parts)}")
    return EXIT_OK


# ---------- Argument parser ----------


def _add_common_options(parser: argparse.ArgumentParser, *, is_subparser: bool) -> None:
    if is_subparser:
        parser.add_argument("--json", dest="as_json", action="store_true", default=argparse.SUPPRESS, help="输出机器可读 JSON 到 stdout")
        parser.add_argument("--data-dir", dest="data_dir", default=argparse.SUPPRESS, help="FiLauncher 数据目录（含 discovery.json）")
        parser.add_argument(
            "--flavor",
            dest="flavor",
            choices=("stable", "dev"),
            default=argparse.SUPPRESS,
            help="FiLauncher 安装档位：stable（默认）或 dev",
        )
        parser.add_argument("--url", "--endpoint", dest="url", default=argparse.SUPPRESS, help="远端 filauncherd 地址（环境变量 FILAUNCHER_URL）")
        parser.add_argument("--token", dest="token", default=argparse.SUPPRESS, help="远端认证 Bearer token（环境变量 FILAUNCHER_TOKEN）")
        parser.add_argument("--remote", dest="remote", default=argparse.SUPPRESS, help="已保存的远端名称（环境变量 FILAUNCHER_REMOTE）")
    else:
        parser.add_argument("--json", dest="as_json", action="store_true", default=False, help="输出机器可读 JSON 到 stdout")
        parser.add_argument("--data-dir", dest="data_dir", default="", help="FiLauncher 数据目录（含 discovery.json）")
        parser.add_argument(
            "--flavor",
            dest="flavor",
            choices=("stable", "dev"),
            default="stable",
            help="FiLauncher 安装档位：stable（默认）或 dev",
        )
        parser.add_argument("--url", "--endpoint", dest="url", default="", help="远端 filauncherd 地址（环境变量 FILAUNCHER_URL）")
        parser.add_argument("--token", dest="token", default="", help="远端认证 Bearer token（环境变量 FILAUNCHER_TOKEN）")
        parser.add_argument("--remote", dest="remote", default="", help="已保存的远端名称（环境变量 FILAUNCHER_REMOTE）")


def build_parser() -> argparse.ArgumentParser:
    parser = _CtlArgumentParser(
        prog="launcher-ctl",
        description="FiLauncher 本机 HTTP 瘦客户端（纯标准库，面向 Agent / 自动化脚本集成）",
    )
    _add_common_options(parser, is_subparser=False)
    sub = parser.add_subparsers(dest="command", metavar="<subcommand>")

    # health
    p_health = sub.add_parser("health", help="检查 FiLauncher 本机服务健康状态")
    _add_common_options(p_health, is_subparser=True)
    p_health.set_defaults(handler=_cmd_health)

    # list
    p_list = sub.add_parser("list", help="列出工程卡片（支持客户端筛选）")
    _add_common_options(p_list, is_subparser=True)
    p_list.add_argument("--branch", default="", help="按分支精确筛选")
    p_list.add_argument("--type", dest="workcopy_type", default="", help="按工作副本类型筛选（tiny / full）")
    p_list.add_argument("--tag", dest="tags", action="append", default=[], help="按标签筛选（可重复）")
    p_list.add_argument("--origin", default="", help="按来源筛选（pool / direct）")
    p_list.add_argument("--claimable", action="store_true", help="仅显示可认领席位卡片")
    p_list.add_argument("--unclaimed-only", action="store_true", help="仅显示当前未占位的卡片")
    p_list.set_defaults(handler=_cmd_list)

    # resolve
    p_resolve = sub.add_parser("resolve", help="按意图解析工程卡片并返回工作副本路径与工具清单")
    _add_common_options(p_resolve, is_subparser=True)
    p_resolve.add_argument("--id", default="", help="工程卡片 UUID")
    p_resolve.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_resolve.add_argument("--branch", default="", help="目标分支名")
    p_resolve.add_argument("--type", dest="workcopy_type", default="", help="工作副本类型（tiny / full）")
    p_resolve.add_argument("--tag", dest="tags", action="append", default=[], help="标签筛选（可重复）")
    p_resolve.add_argument("--pool", default="", help="工程池 ID")
    p_resolve.add_argument("--name", default="", help="卡片显示名称")
    p_resolve.add_argument("--origin", default="", help="来源（pool / direct）")
    p_resolve.add_argument("--idle-only", action="store_true", help="仅匹配当前空闲无占用的工程")
    p_resolve.add_argument("--claimable", action="store_true", help="仅匹配可认领席位卡片")
    p_resolve.add_argument("--unclaimed-only", action="store_true", help="仅匹配当前未占位的席位")
    p_resolve.add_argument("--require-clean", action="store_true", help="要求工作副本 clean（dirty=true 返回 exit 23）")
    p_resolve.add_argument("--mode", choices=("exclusive", "attach"), default="exclusive", help="占用模式：exclusive（默认）或 attach（协作附着）")
    p_resolve.add_argument("--allow-unmounted", action="store_true", help="允许返回未挂槽工程")
    p_resolve.add_argument("--prepare", action="store_true", help="未挂槽时同步自动挂槽（autoPrepare=true）")
    p_resolve.add_argument("--auto-expand", dest="auto_expand", action="store_true", help="无空闲槽时自动扩容派生新槽位/VHDX差分盘")
    p_resolve.add_argument("--max-branch-slots", dest="max_branch_slots", type=int, default=None, help="同池同分支自动扩容槽位上限（默认 4，范围 1..16）")
    p_resolve.add_argument("--hold", action="store_true", help="解析后立即加 Agent 保护（需配合 --holder）")
    p_resolve.add_argument("--holder", default="", help="Agent 保护持有者标识（配合 --idle-only 可忽略自身锁）")
    p_resolve.add_argument("--ttl", default="30m", help="保护租约时长（默认 30m，支持 1m..8h）")
    p_resolve.add_argument("--owner-pid", type=int, default=None, help="可选属主 PID（不传则仅用 TTL 租约，避免短命 shell PID 误回收）")
    p_resolve.add_argument("--label", default="", help="保护说明标签")
    p_resolve.add_argument("--all", action="store_true", help="只读返回全部匹配候选")
    p_resolve.add_argument("--target-revision", dest="target_revision", type=int, default=None, help="目标 SVN 版本号（优先选 revision 最接近的空闲槽位）")
    p_resolve.add_argument("--print-work-path", action="store_true", help="仅打印 workPath 纯路径字符串")
    p_resolve.add_argument("--print-physical-path", action="store_true", help="仅打印 physicalPath 纯路径字符串")
    p_resolve.add_argument("--timeout", type=float, default=None, help="HTTP 请求超时（秒）")
    p_resolve.set_defaults(handler=_cmd_resolve)

    # inspect
    p_inspect = sub.add_parser("inspect", help="触发工程核验并等待完成后返回最新工作区信息")
    _add_common_options(p_inspect, is_subparser=True)
    p_inspect.add_argument("--id", default="", help="工程卡片 UUID")
    p_inspect.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_inspect.add_argument("--timeout", type=float, default=DEFAULT_INSPECT_TIMEOUT, help="等待超时秒数（默认 120）")
    p_inspect.set_defaults(handler=_cmd_inspect)

    # tools
    p_tools = sub.add_parser("tools", help="查询目标工程可用的已配置工具清单")
    _add_common_options(p_tools, is_subparser=True)
    p_tools.add_argument("--id", default="", help="工程卡片 UUID")
    p_tools.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_tools.add_argument("--all", action="store_true", help="包含未开启 exposeToAgent 的工具")
    p_tools.set_defaults(handler=_cmd_tools)

    # catalog
    p_cat = sub.add_parser("catalog", help="L1 简要能力目录（引擎原语 + 已开放工具）")
    _add_common_options(p_cat, is_subparser=True)
    p_cat.add_argument("--id", default="", help="按工程卡片 UUID 限定工具范围")
    p_cat.add_argument("--link", default="", help="按稳定入口名限定工具范围")
    p_cat.add_argument("--q", default="", help="关键词模糊筛选")
    p_cat.add_argument("--kind", choices=("engine", "tool"), default="", help="仅看 engine 或 tool")
    p_cat.set_defaults(handler=_cmd_catalog)

    # describe
    p_desc = sub.add_parser("describe", help="L2 详细用法说明（参数 Schema、示例、错误码）")
    _add_common_options(p_desc, is_subparser=True)
    p_desc.add_argument("target_id", help="引擎原语 ID 或工具 ID")
    p_desc.add_argument("--id", default="", help="工程卡片 UUID（用于示例填充）")
    p_desc.add_argument("--link", default="", help="稳定入口名（用于示例填充）")
    p_desc.set_defaults(handler=_cmd_describe)

    # hold
    p_hold = sub.add_parser("hold", help="为工程槽位添加 TTL 租约 / 可选 PID 绑定的 Agent 保护")
    _add_common_options(p_hold, is_subparser=True)
    p_hold.add_argument("--id", default="", help="工程卡片 UUID")
    p_hold.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_hold.add_argument("--holder", default="", help="Agent 持有者标识（必填）")
    p_hold.add_argument("--ttl", default="30m", help="租约时长（默认 30m，支持 1m..8h）")
    p_hold.add_argument("--mode", choices=("exclusive", "attach"), default="exclusive", help="保护模式：exclusive（默认）或 attach")
    p_hold.add_argument("--owner-pid", type=int, default=None, help="可选属主 PID（不传则仅用 TTL 租约）")
    p_hold.add_argument("--label", default="", help="保护说明标签")
    p_hold.set_defaults(handler=_cmd_hold)

    # exec
    p_exec = sub.add_parser("exec", help="作用域执行命令：resolve → hold(PID+TTL) → 执行 → finally unhold")
    _add_common_options(p_exec, is_subparser=True)
    p_exec.add_argument("--id", default="", help="工程卡片 UUID")
    p_exec.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_exec.add_argument("--branch", default="", help="目标分支名")
    p_exec.add_argument("--type", dest="workcopy_type", default="", help="工作副本类型（tiny / full）")
    p_exec.add_argument("--tag", dest="tags", action="append", default=[], help="标签筛选（可重复）")
    p_exec.add_argument("--pool", default="", help="工程池 ID")
    p_exec.add_argument("--idle-only", action="store_true", help="仅匹配当前空闲无占用的工程")
    p_exec.add_argument("--require-clean", action="store_true", help="要求工作副本 clean")
    p_exec.add_argument("--prepare", action="store_true", help="未挂槽时同步自动挂槽")
    p_exec.add_argument("--auto-expand", dest="auto_expand", action="store_true", help="无空闲槽时自动扩容派生新槽位/VHDX差分盘")
    p_exec.add_argument("--max-branch-slots", dest="max_branch_slots", type=int, default=None, help="同池同分支自动扩容槽位上限（默认 4，范围 1..16）")
    p_exec.add_argument("--mode", choices=("exclusive", "attach"), default="exclusive", help="保护模式")
    p_exec.add_argument("--ttl", default="30m", help="租约时长（默认 30m）")
    p_exec.add_argument("--holder", default="", help="持有者标识（默认 exec-<pid>）")
    p_exec.add_argument("--label", default="", help="保护说明标签")
    p_exec.add_argument("exec_cmd", nargs=argparse.REMAINDER, help="-- 后跟要执行的命令及参数")
    p_exec.set_defaults(handler=_cmd_exec)

    # unhold
    p_unhold = sub.add_parser("unhold", help="解除工程槽位的 Agent 保护")
    _add_common_options(p_unhold, is_subparser=True)
    p_unhold.add_argument("--id", default="", help="工程卡片 UUID")
    p_unhold.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_unhold.add_argument("--holder", default="", help="Agent 持有者标识")
    p_unhold.add_argument("--hold-id", dest="hold_id", default="", help="完整保护 ID（filauncher-agent:...）")
    p_unhold.set_defaults(handler=_cmd_unhold)

    # run
    p_run = sub.add_parser("run", help="在指定工程或独立模式下运行/预览已配置工具")
    _add_common_options(p_run, is_subparser=True)
    p_run.add_argument("--id", default="", help="工程卡片 UUID")
    p_run.add_argument("--link", default="", help="稳定入口名（linkName）")
    p_run.add_argument("--standalone", action="store_true", help="脱离卡片按钮约束，经 /api/apps/{tool}/run 执行")
    p_run.add_argument("--project-root", dest="project_root", default="", help="独立模式可选目标绝对路径")
    p_run.add_argument("--tool", default="", help="工具 ID（必填）")
    p_run.add_argument("--param", dest="params", action="append", default=[], metavar="KEY=VALUE", help="工具参数（可重复）")
    p_run.add_argument("--preview", action="store_true", help="仅预览启动计划，不实际执行")
    p_run.add_argument("--wait", action="store_true", help="轮询等待任务结束并附带日志尾部")
    p_run.add_argument("--timeout", type=float, default=DEFAULT_RUN_TIMEOUT, help="等待超时秒数（默认 1800）")
    p_run.set_defaults(handler=_cmd_run)

    # seat
    p_seat = sub.add_parser("seat", help="通用席位认领与占位描述管理")
    _add_common_options(p_seat, is_subparser=True)
    seat_sub = p_seat.add_subparsers(dest="seat_command", metavar="<action>")

    p_seat_list = seat_sub.add_parser("list", help="列出可认领或已占位的席位")
    _add_common_options(p_seat_list, is_subparser=True)
    p_seat_list.add_argument("--link", default="", help="指定稳定入口名")
    p_seat_list.add_argument("--id", default="", help="指定工程卡片 UUID")
    p_seat_list.add_argument("--tag", dest="tags", action="append", default=[], help="按标签筛选（可重复）")
    p_seat_list.add_argument("--pool", default="", help="按工程池 ID 筛选")
    p_seat_list.add_argument("--branch", default="", help="按分支名筛选")
    p_seat_list.add_argument("--idle-only", action="store_true", help="仅显示未占位的空闲席位")
    p_seat_list.add_argument("--all", action="store_true", help="包含非 claimable 且未占位的全部卡片")
    p_seat_list.add_argument("--check-dirty", action="store_true", help="本地检测 SVN/Git 是否有未提交改动")
    p_seat_list.set_defaults(handler=_cmd_seat_list)

    p_seat_claim = seat_sub.add_parser("claim", help="占位认领席位")
    _add_common_options(p_seat_claim, is_subparser=True)
    p_seat_claim.add_argument("--link", default="", help="目标稳定入口名")
    p_seat_claim.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_seat_claim.add_argument("--auto", action="store_true", help="自动挑选符合条件的空闲席位")
    p_seat_claim.add_argument("--tag", dest="tags", action="append", default=[], help="配合 --auto 按标签筛选（可重复）")
    p_seat_claim.add_argument("--pool", default="", help="配合 --auto 按工程池筛选")
    p_seat_claim.add_argument("--branch", default="", help="配合 --auto 按分支筛选")
    p_seat_claim.add_argument("--summary", required=True, help="占位简述（必填）")
    p_seat_claim.add_argument("--detail", default=None, help="补充说明（可选）")
    p_seat_claim.add_argument("--ref", default=None, help="外部引用或链接（可选）")
    p_seat_claim.add_argument("--owner", default=None, help="占有人标识（可选）")
    p_seat_claim.add_argument("--tone", choices=("warn", "info", "ok", "error"), default="", help="徽章语气（默认 warn）")
    p_seat_claim.add_argument("--force", action="store_true", help="强制接管或忽略脏检查")
    p_seat_claim.add_argument("--no-dirty-check", action="store_true", help="跳过 VCS 未提交改动检查")
    p_seat_claim.set_defaults(handler=_cmd_seat_claim)

    p_seat_update = seat_sub.add_parser("update", help="更新当前席位的占位描述")
    _add_common_options(p_seat_update, is_subparser=True)
    p_seat_update.add_argument("--link", default="", help="目标稳定入口名")
    p_seat_update.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_seat_update.add_argument("--summary", default=None, help="新的占位简述")
    p_seat_update.add_argument("--detail", default=None, help="新的补充说明（传空串清空）")
    p_seat_update.add_argument("--ref", default=None, help="新的外部引用（传空串清空）")
    p_seat_update.add_argument("--owner", default=None, help="新的占有人标识（传空串清空）")
    p_seat_update.add_argument("--tone", choices=("warn", "info", "ok", "error"), default="", help="新的徽章语气")
    p_seat_update.set_defaults(handler=_cmd_seat_update)

    p_seat_release = seat_sub.add_parser("release", help="释放席位占位（保留槽位与持久锁）")
    _add_common_options(p_seat_release, is_subparser=True)
    p_seat_release.add_argument("--link", default="", help="目标稳定入口名")
    p_seat_release.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_seat_release.add_argument("--force", action="store_true", help="强制带脏释放")
    p_seat_release.add_argument("--no-dirty-check", action="store_true", help="跳过 VCS 未提交改动检查")
    p_seat_release.set_defaults(handler=_cmd_seat_release)

    p_seat_config = seat_sub.add_parser("config", help="启用或停用卡片的可认领席位属性")
    _add_common_options(p_seat_config, is_subparser=True)
    p_seat_config.add_argument("--link", default="", help="目标稳定入口名")
    p_seat_config.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_seat_config.add_argument("--enable", action="store_true", help="启用可认领席位")
    p_seat_config.add_argument("--disable", action="store_true", help="停用可认领席位")
    p_seat_config.set_defaults(handler=_cmd_seat_config)

    # vhdx
    p_vhdx = sub.add_parser("vhdx", help="管理工程池差分 VHDX 子盘（状态/重置/空间审计）")
    _add_common_options(p_vhdx, is_subparser=True)
    vhdx_sub = p_vhdx.add_subparsers(dest="vhdx_command", metavar="<action>")

    p_vhdx_status = vhdx_sub.add_parser("status", help="查看池内 VHDX 母盘与子盘状态")
    _add_common_options(p_vhdx_status, is_subparser=True)
    p_vhdx_status.add_argument("--pool", default="", help="工程池 ID")
    p_vhdx_status.add_argument("--slot", default="", help="限定槽位 ID（如 s05）")
    p_vhdx_status.add_argument("--link", default="", help="目标稳定入口名（linkName）")
    p_vhdx_status.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_vhdx_status.set_defaults(handler=_cmd_vhdx_status)

    p_vhdx_reset = vhdx_sub.add_parser("reset", help="秒级重置 VHDX 子盘回干净母盘")
    _add_common_options(p_vhdx_reset, is_subparser=True)
    p_vhdx_reset.add_argument("--pool", default="", help="工程池 ID")
    p_vhdx_reset.add_argument("--slot", default="", help="槽位 ID（如 s05）")
    p_vhdx_reset.add_argument("--link", default="", help="目标稳定入口名（linkName）")
    p_vhdx_reset.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_vhdx_reset.add_argument("--holder", default="", help="Agent 保护持有者标识")
    p_vhdx_reset.add_argument("--unhold", action="store_true", help="重置前先解除指定 --holder 的 Agent 锁")
    p_vhdx_reset.add_argument("--block-size-mb", dest="block_size_mb", type=int, default=None, help="可选子盘块大小（MB）")
    p_vhdx_reset.add_argument("--timeout", type=float, default=180.0, help="HTTP 超时秒数（默认 180）")
    p_vhdx_reset.set_defaults(handler=_cmd_vhdx_reset)

    p_vhdx_audit = vhdx_sub.add_parser("audit", help="审计 VHDX 子盘空间占用")
    _add_common_options(p_vhdx_audit, is_subparser=True)
    p_vhdx_audit.add_argument("--pool", default="", help="工程池 ID")
    p_vhdx_audit.add_argument("--slot", default="", help="槽位 ID（如 s05）")
    p_vhdx_audit.add_argument("--link", default="", help="目标稳定入口名（linkName）")
    p_vhdx_audit.add_argument("--id", default="", help="目标工程卡片 UUID")
    p_vhdx_audit.add_argument("--file-map", dest="file_map", action="store_true", help="包含物理块文件归因映射（较慢）")
    p_vhdx_audit.add_argument("--timeout", type=float, default=180.0, help="HTTP 超时秒数（默认 180）")
    p_vhdx_audit.set_defaults(handler=_cmd_vhdx_audit)

    p_vhdx_events = vhdx_sub.add_parser("events", help="查看 VHDX 审计事件日志")
    _add_common_options(p_vhdx_events, is_subparser=True)
    p_vhdx_events.add_argument("--limit", type=int, default=50, help="返回条数上限（默认 50，最大 500）")
    p_vhdx_events.add_argument("--action", default="", help="按动作过滤（逗号分隔，如 vhdx-slot-reset,vhdx-reconcile-mounts）")
    p_vhdx_events.add_argument("--pool", default="", help="按工程池 ID 过滤")
    p_vhdx_events.add_argument("--slot", default="", help="按槽位 ID 过滤")
    p_vhdx_events.add_argument("--base", default="", help="按母盘 key 过滤")
    p_vhdx_events.add_argument("--link", default="", help="目标稳定入口名（自动解析 pool/slot）")
    p_vhdx_events.add_argument("--id", default="", help="目标工程卡片 UUID（自动解析 pool/slot）")
    p_vhdx_events.add_argument("--errors-only", dest="errors_only", action="store_true", help="仅显示失败事件")
    p_vhdx_events.add_argument("--q", default="", help="关键词模糊过滤")
    p_vhdx_events.set_defaults(handler=_cmd_vhdx_events)

    # pool
    p_pool = sub.add_parser("pool", help="工程池管理与弹性缩容维护")
    _add_common_options(p_pool, is_subparser=True)
    pool_sub = p_pool.add_subparsers(dest="pool_command", metavar="<action>")

    p_pool_shrink = pool_sub.add_parser("shrink", help="按 [autoExpand] 默认保留数量缩容超限空闲自动扩容槽，并可选 Reset 空闲 VHDX 子盘")
    _add_common_options(p_pool_shrink, is_subparser=True)
    p_pool_shrink.add_argument("--pool", required=True, help="工程池 ID")
    p_pool_shrink.add_argument("--branch", default="", help="仅处理指定分支")
    p_pool_shrink.add_argument("--default-keep", dest="default_keep", type=int, default=None, help="覆盖默认保留数量（0..99）")
    p_pool_shrink.add_argument("--keep", action="append", default=[], help="按分支覆盖保留数量，格式 branch=N（可重复）")
    p_pool_shrink.add_argument("--reset-idle", dest="reset_idle", action="store_true", help="Reset 保留的空闲 VHDX 子盘")
    p_pool_shrink.add_argument("--reset-over-gb", dest="reset_over_gb", type=float, default=None, help="仅 Reset 体积超过指定 GiB 的保留空闲 VHDX 子盘")
    p_pool_shrink.add_argument("--dry-run", dest="dry_run", action="store_true", help="仅预览计划，不实际执行销毁或重置")
    p_pool_shrink.add_argument("--timeout", type=float, default=1800.0, help="HTTP 超时秒数（默认 1800）")
    p_pool_shrink.set_defaults(handler=_cmd_pool_shrink)

    # tool-source
    p_ts = sub.add_parser("tool-source", help="查询或同步外部工具源 git 仓库")
    _add_common_options(p_ts, is_subparser=True)
    ts_sub = p_ts.add_subparsers(dest="tool_source_command", metavar="<action>")

    p_ts_status = ts_sub.add_parser("status", help="查看外部工具源配置与已同步工具数量")
    _add_common_options(p_ts_status, is_subparser=True)
    p_ts_status.set_defaults(handler=_cmd_tool_source_status)

    p_ts_sync = ts_sub.add_parser("sync", help="拉取并同步外部工具源 git 仓库到本地缓存")
    _add_common_options(p_ts_sync, is_subparser=True)
    p_ts_sync.add_argument("--timeout", type=float, default=120.0, help="HTTP 超时秒数（默认 120）")
    p_ts_sync.add_argument("--force", action="store_true", default=False, help="强制用工具源覆盖已手工修改或未追踪基准的已导入工具")
    p_ts_sync.add_argument("--no-apply", dest="apply", action="store_false", default=True, help="仅拉取 git 缓存，不自动更新 settings.json")
    p_ts_sync.set_defaults(handler=_cmd_tool_source_sync)

    # remotes
    p_remotes = sub.add_parser("remotes", help="管理已保存的远端 filauncherd 节点")
    _add_common_options(p_remotes, is_subparser=True)
    remotes_sub = p_remotes.add_subparsers(dest="remotes_command", metavar="<action>")

    p_rem_list = remotes_sub.add_parser("list", help="列出已保存的远端（隐藏 token）")
    _add_common_options(p_rem_list, is_subparser=True)
    p_rem_list.set_defaults(handler=_cmd_remotes_list)

    p_rem_add = remotes_sub.add_parser("add", help="添加或更新远端节点配置")
    _add_common_options(p_rem_add, is_subparser=True)
    p_rem_add.add_argument("name", help="远端名称")
    p_rem_add.add_argument("--token-env", dest="token_env", default="", help="从指定环境变量读取 token")
    p_rem_add.add_argument("--token-stdin", dest="token_stdin", action="store_true", help="从标准输入读取 token")
    p_rem_add.set_defaults(handler=_cmd_remotes_add)

    p_rem_remove = remotes_sub.add_parser("remove", help="移除已保存的远端节点")
    _add_common_options(p_rem_remove, is_subparser=True)
    p_rem_remove.add_argument("name", help="远端名称")
    p_rem_remove.set_defaults(handler=_cmd_remotes_remove)

    return parser


def _emit_error(exc: CtlError, as_json: bool) -> int:
    if as_json:
        payload: dict[str, Any] = {
            "ok": False,
            "error": exc.message,
            "errorCode": exc.error_code,
        }
        if exc.extra:
            payload.update(exc.extra)
        _print_json(payload)
    else:
        print(f"ERROR [{exc.error_code}]: {exc.message}", file=sys.stderr)
    return exc.exit_code


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    want_json = "--json" in raw_argv
    parser = build_parser()
    try:
        args = parser.parse_args(raw_argv)
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 0
        return code
    except CtlError as exc:
        return _emit_error(exc, want_json)

    as_json = bool(getattr(args, "as_json", False))
    handler = getattr(args, "handler", None)
    if handler is None:
        return _emit_error(
            CtlError("请指定子命令（health / list / resolve / inspect / tools / catalog / describe / hold / unhold / exec / run / seat / vhdx / tool-source / remotes）", "INVALID_PARAMS", EXIT_INVALID_PARAMS),
            as_json,
        )

    client = LauncherClient(
        data_dir=args.data_dir,
        flavor=args.flavor,
        url=getattr(args, "url", ""),
        token=getattr(args, "token", ""),
        remote=getattr(args, "remote", ""),
    )
    try:
        return int(handler(client, args))
    except CtlError as exc:
        return _emit_error(exc, as_json)
    except KeyboardInterrupt:
        return _emit_error(CtlError("已取消", error_code="TOOL_FAILED", exit_code=130), as_json)


if __name__ == "__main__":
    raise SystemExit(main())
