from __future__ import annotations

import json
import locale
import os
import re
import subprocess
import sys
import threading
import time
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Callable, Iterator, Sequence


TAIL_LINE_COUNT = 60

# 随 FiLauncher 一起发布的资源
TOOLSET_ROOT = Path(__file__).resolve().parents[1]
# 随 FiLauncher 从本仓库源码构建的工作副本池引擎（纯槽位管理）
POOL_ENGINE = TOOLSET_ROOT / "pool-engine" / "dist" / "pack.mjs"
# 独立的通用 SVN 工作副本准备工具（复用同一套 svn 能力库，不属于池 manifest）
SVN_WORKCOPY = TOOLSET_ROOT / "pool-engine" / "dist" / "svn-workcopy.mjs"


class ToolError(RuntimeError):
    def __init__(
        self,
        message: str,
        tail: Sequence[str] = (),
        exit_code: int = 1,
        *,
        code: str = "",
        retryable: bool = False,
        recoverable: bool = False,
        data: dict | None = None,
    ) -> None:
        super().__init__(message)
        self.tail = tuple(tail)
        self.exit_code = exit_code
        self.code = code
        self.retryable = retryable
        self.recoverable = recoverable
        self.data = dict(data) if data else None

    def to_error_dict(self) -> dict:
        out: dict = {
            "code": self.code or "EXEC_FAILED",
            "retryable": bool(self.retryable),
            "recoverable": bool(self.recoverable),
            "detail": str(self),
        }
        if self.data:
            out["data"] = self.data
        return out


@dataclass
class CommandResult:
    returncode: int
    stdout: str
    stderr: str
    tail: tuple[str, ...]


@dataclass
class ToolContext:
    project_root: Path
    dry_run: bool = False
    result_json: Path | None = None
    log_lines: list[str] = field(default_factory=list)
    result_extra: dict = field(default_factory=dict)
    pool_create_path: str = ""
    recover_lock: bool = False
    recover_lock_only: bool = False

    def log(self, text: str = "") -> None:
        self.log_lines.append(text)
        if len(self.log_lines) > 200:
            del self.log_lines[:-200]
        _echo(text)

    def progress(self, message: str, percent: int | None = None) -> None:
        """进度帧：stdout 单行 JSON，调用方（FiLauncher）解析后显示在任务日志里。"""
        frame: dict[str, object] = {"type": "progress", "message": message}
        if percent is not None:
            frame["percent"] = max(0, min(100, int(percent)))
        _echo(json.dumps(frame, ensure_ascii=False))

def _echo(text: str, *, flush: bool = True) -> None:
    stream = sys.stdout
    try:
        stream.write(text + "\n")
    except UnicodeEncodeError:
        encoding = stream.encoding or "utf-8"
        safe = text.encode(encoding, errors="replace").decode(encoding, errors="replace")
        stream.write(safe + "\n")
    if flush:
        stream.flush()

def decode_output(raw: bytes) -> str:
    encodings = ["utf-8", locale.getpreferredencoding(False), "gb18030", "latin-1"]
    for encoding in encodings:
        if not encoding:
            continue
        try:
            return raw.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode("utf-8", errors="replace")

def build_child_env() -> dict[str, str]:
    env = dict(os.environ)
    env.pop("VSCODE_NLS_CONFIG", None)
    if os.name == "nt":
        askpass = env.get("GIT_ASKPASS", "")
        if askpass.startswith("/") and not Path(askpass).exists():
            env.pop("GIT_ASKPASS", None)
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    env.setdefault("PYTHONUNBUFFERED", "1")
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GCM_INTERACTIVE"] = "never"
    return env


CHILD_ENV = build_child_env()


def format_command(command: Sequence[object]) -> str:
    return subprocess.list2cmdline([str(part) for part in command])


TERMINATE_GRACE_SECONDS = 3.0


def terminate_tree(proc: subprocess.Popen) -> None:
    """结束 proc 及其子进程。Windows 走 taskkill /T /F；POSIX 先 TERM，宽限后 KILL。

    POSIX 不另开进程组：调用方以进程组方式发信号，cmake/msbuild 通常已一并收到；
    这里兜住直接子进程，保证本进程退出前不留下它。
    """
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
        except OSError:
            proc.kill()
    else:
        try:
            proc.terminate()
        except ProcessLookupError:
            return
    try:
        proc.wait(timeout=TERMINATE_GRACE_SECONDS)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


# 正在运行的子进程；stdin 取消线程（cli.watch_cancel_line）据此结束它们，让主线程从阻塞读里返回
_ACTIVE: dict[subprocess.Popen, bool] = {}
_ACTIVE_LOCK = threading.Lock()
CANCEL_EVENT = threading.Event()


def terminate_active() -> None:
    """结束所有正在运行的子进程树（可从其他线程调用）。"""
    CANCEL_EVENT.set()
    with _ACTIVE_LOCK:
        procs = list(_ACTIVE.items())
    for proc, stdin_cancel in procs:
        try:
            if stdin_cancel and proc.stdin and proc.poll() is None:
                try:
                    proc.stdin.write(b'{"type":"cancel"}\n')
                    proc.stdin.flush()
                    proc.wait(timeout=8)
                except (OSError, subprocess.TimeoutExpired):
                    terminate_tree(proc)
            else:
                terminate_tree(proc)
        except Exception:  # noqa: BLE001 - 取消路径上尽力而为
            pass


@contextmanager
def _terminate_on_abort(proc: subprocess.Popen, stdin_cancel: bool = False) -> Iterator[None]:
    with _ACTIVE_LOCK:
        _ACTIVE[proc] = stdin_cancel
    try:
        yield
    except BaseException:
        terminate_tree(proc)
        raise
    finally:
        with _ACTIVE_LOCK:
            _ACTIVE.pop(proc, None)


# MSBuild：`  Foo.vcxproj -> D:\...\Foo.lib`；make：`[ 45%] ...`；ninja：`[12/40] ...`
_MSBUILD_DONE = re.compile(r"^\s*(\S+?\.(?:vcxproj|csproj))\s+->\s+\S")
_MAKE_PERCENT = re.compile(r"^\[\s*(\d{1,3})%\]")
_NINJA_STEP = re.compile(r"^\[(\d+)/(\d+)\]")


class BuildProgress:
    """把构建输出行折算成 progress 帧；按 interval 节流，百分比上限 99（收尾由调用方报 100）。"""

    def __init__(
        self,
        emit: Callable[[str, int | None], None],
        *,
        interval: float = 1.0,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        self._emit = emit
        self._interval = interval
        self._now = now
        self._last = float("-inf")
        self.projects = 0

    def parse(self, line: str) -> tuple[str, int | None] | None:
        m = _MSBUILD_DONE.match(line)
        if m:
            self.projects += 1
            name = Path(m.group(1).replace("\\", "/")).name
            return f"已完成 {self.projects} 个项目（{name}）", None
        m = _MAKE_PERCENT.match(line)
        if m:
            return f"构建中 {m.group(1)}%", min(99, int(m.group(1)))
        m = _NINJA_STEP.match(line)
        if m:
            done, total = int(m.group(1)), int(m.group(2))
            if total > 0:
                return f"构建步骤 {done}/{total}", min(99, done * 100 // total)
        return None

    def line(self, line: str) -> None:
        parsed = self.parse(line)
        if parsed is None:
            return
        t = self._now()
        if t - self._last < self._interval:
            return
        self._last = t
        self._emit(*parsed)


def run(
    ctx: ToolContext,
    command: Sequence[object],
    *,
    cwd: Path | None = None,
    capture: bool = False,
    allow_fail: bool = False,
    fail_markers: Sequence[str] = (),
    on_line: Callable[[str], None] | None = None,
    extra_env: dict[str, str] | None = None,
    cancel_via_stdin: bool = False,
) -> CommandResult:
    work = cwd or ctx.project_root
    printable = format_command(command)
    argv = [str(part) for part in command]
    env = {**CHILD_ENV, **extra_env} if extra_env else CHILD_ENV
    ctx.log(f"[RUN] ({work}) {printable}")
    if ctx.dry_run:
        ctx.log("[DRY-RUN] skipped")
        return CommandResult(0, "", "", ())

    try:
        if capture:
            proc = subprocess.Popen(
                argv,
                cwd=str(work),
                env=env,
                # 不继承 stdin：那是调用方发取消指令的管道，不能被 cmake/msbuild 读走
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            with _terminate_on_abort(proc):
                raw_out, raw_err = proc.communicate()
            stdout = decode_output(raw_out or b"")
            stderr = decode_output(raw_err or b"")
            if stdout:
                ctx.log(stdout.rstrip())
            if stderr:
                ctx.log(stderr.rstrip())
            combined = (stdout + "\n" + stderr).splitlines()
            tail = tuple(combined[-TAIL_LINE_COUNT:])
            result = CommandResult(proc.returncode, stdout, stderr, tail)
        else:
            proc = subprocess.Popen(
                argv,
                cwd=str(work),
                env=env,
                # 不继承 stdin：那是调用方发取消指令的管道，不能被 cmake/msbuild 读走
                stdin=subprocess.PIPE if cancel_via_stdin else subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            assert proc.stdout is not None
            lines: deque[str] = deque(maxlen=TAIL_LINE_COUNT)

            def _emit(line: str) -> None:
                lines.append(line)
                _echo(line, flush=False)
                ctx.log_lines.append(line)
                if len(ctx.log_lines) > 200:
                    del ctx.log_lines[:-200]
                if on_line is not None:
                    on_line(line)

            with proc.stdout, _terminate_on_abort(proc, cancel_via_stdin):
                buffer = b""
                while True:
                    # read1：有多少读多少；64KB 块吞吐更高，单块内写完再 flush 一次，避免百万行频繁 syscall
                    chunk = proc.stdout.read1(65536)
                    if not chunk:
                        break
                    buffer += chunk
                    wrote = False
                    while b"\n" in buffer:
                        raw, buffer = buffer.split(b"\n", 1)
                        _emit(decode_output(raw).rstrip("\r"))
                        wrote = True
                    if wrote:
                        sys.stdout.flush()
                if buffer:
                    _emit(decode_output(buffer).rstrip("\r"))
                    sys.stdout.flush()
                code = proc.wait()
            if proc.stdin:
                proc.stdin.close()
            result = CommandResult(code, "\n".join(lines), "", tuple(lines))
    except FileNotFoundError as exc:
        raise ToolError(f"找不到命令: {argv[0]}", exit_code=10) from exc

    if not allow_fail and result.returncode != 0:
        raise ToolError(
            f"命令失败 exit={result.returncode}: {printable}",
            tail=result.tail,
            exit_code=result.returncode or 1,
        )
    for marker in fail_markers:
        hay = result.stdout + "\n" + result.stderr
        if marker in hay:
            raise ToolError(
                f"输出命中失败标记 {marker!r}: {printable}",
                tail=result.tail,
                exit_code=1,
            )
    return result


def write_result_json(
    path: Path,
    *,
    ok: bool,
    summary: str,
    detail: str = "",
    skipped: bool = False,
    exit_code: int = 0,
    extra: dict | None = None,
) -> None:
    payload = {
        "ok": ok,
        "summary": summary,
        "detail": detail or summary,
        "skipped": skipped,
        "exitCode": exit_code,
        "finishedAt": datetime.now().isoformat(timespec="seconds"),
    }
    if extra:
        payload.update(extra)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
