"""O2（取消收尾）与 O3（进度帧）。"""

from __future__ import annotations

import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset.runtime import BuildProgress, ToolContext, run


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


class ProgressFrameTests(unittest.TestCase):
    def test_progress_frame_shape(self) -> None:
        ctx = ToolContext(project_root=ROOT)
        buf = io.StringIO()
        with redirect_stdout(buf):
            ctx.progress("构建 AppCore（Debug）", 0)
            ctx.progress("只有阶段")
            ctx.progress("越界", 150)
        frames = [json.loads(line) for line in buf.getvalue().splitlines()]
        self.assertEqual(frames[0], {"type": "progress", "message": "构建 AppCore（Debug）", "percent": 0})
        self.assertEqual(frames[1], {"type": "progress", "message": "只有阶段"})
        self.assertEqual(frames[2]["percent"], 100)
        self.assertEqual(ctx.log_lines, [])

    def test_build_progress_parse(self) -> None:
        bp = BuildProgress(lambda m, p: None)
        self.assertEqual(
            bp.parse(r"  AppCore.vcxproj -> D:\w\Build\Debug\AppCore.lib"),
            ("已完成 1 个项目（AppCore.vcxproj）", None),
        )
        self.assertEqual(bp.parse("  Tools/Foo.csproj -> /x/Foo.dll")[0], "已完成 2 个项目（Foo.csproj）")
        self.assertEqual(bp.parse("[ 45%] Building CXX object a.o"), ("构建中 45%", 45))
        self.assertEqual(bp.parse("[100%] Linking"), ("构建中 100%", 99))
        self.assertEqual(bp.parse("[12/40] Building CXX object b.o"), ("构建步骤 12/40", 30))
        self.assertIsNone(bp.parse("warning C4996: deprecated"))
        self.assertIsNone(bp.parse("Foo.vcxproj : error MSB3073"))

    def test_build_progress_throttle(self) -> None:
        clock = [0.0]
        out: list[tuple[str, int | None]] = []
        bp = BuildProgress(lambda m, p: out.append((m, p)), interval=1.0, now=lambda: clock[0])
        bp.line("[1/10] a")
        clock[0] = 0.5
        bp.line("[2/10] b")
        bp.line("noise")
        clock[0] = 1.2
        bp.line("[3/10] c")
        self.assertEqual(out, [("构建步骤 1/10", 10), ("构建步骤 3/10", 30)])

    def test_run_streams_lines_to_on_line(self) -> None:
        ctx = ToolContext(project_root=ROOT)
        seen: list[str] = []
        code = "print('[1/2] a'); print('[2/2] b', end='')"
        with redirect_stdout(io.StringIO()):
            result = run(ctx, [sys.executable, "-c", code], on_line=seen.append)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(seen, ["[1/2] a", "[2/2] b"])

    def test_run_keeps_multibyte_across_chunks(self) -> None:
        ctx = ToolContext(project_root=ROOT)
        seen: list[str] = []
        # 先写 4095 字节 + "构" 的首字节，强制跨 4096 块边界
        code = (
            "import sys,time; b='构建'.encode('utf-8'); w=sys.stdout.buffer;"
            "w.write(b'x'*4095 + b[:1]); w.flush(); time.sleep(0.2); w.write(b[1:] + b'\\n'); w.flush()"
        )
        with redirect_stdout(io.StringIO()):
            run(ctx, [sys.executable, "-c", code], on_line=seen.append)
        self.assertEqual(seen, ["x" * 4095 + "构建"])


@unittest.skipIf(os.name == "nt", "POSIX 信号路径")
class CancelTests(unittest.TestCase):
    def test_interrupt_in_stream_kills_child(self) -> None:
        ctx = ToolContext(project_root=ROOT)
        pids: list[int] = []

        def on_line(line: str) -> None:
            pids.append(int(line))
            raise KeyboardInterrupt

        child = "import os,sys,time; print(os.getpid(), flush=True); time.sleep(60)"
        started = time.monotonic()
        with redirect_stdout(io.StringIO()):
            with self.assertRaises(KeyboardInterrupt):
                run(ctx, [sys.executable, "-c", child], on_line=on_line)
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(len(pids), 1)
        self.assertFalse(_alive(pids[0]))

    def test_sigterm_writes_result_and_returns_130(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pid_file = Path(tmp) / "child.pid"
            result_json = Path(tmp) / "result.json"
            script = textwrap.dedent(
                f"""
                import sys
                sys.path.insert(0, {str(ROOT)!r})
                from fitoolset import cli, tools
                from fitoolset.runtime import run

                def cmd_sleep(ctx, _args):
                    code = "import os,time; open({str(pid_file)!r},'w').write(str(os.getpid())); time.sleep(60)"
                    run(ctx, [sys.executable, "-c", code])
                    return "不该到这里"

                tools.TOOLS["sleep"] = cmd_sleep
                cli.TOOLS["sleep"] = cmd_sleep
                raise SystemExit(cli.run_cli(["sleep", "--project-root", {tmp!r}, "--result-json", {str(result_json)!r}]))
                """
            )
            proc = subprocess.Popen(
                [sys.executable, "-c", script],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            deadline = time.monotonic() + 15
            while not (pid_file.exists() and pid_file.read_text()):
                if time.monotonic() > deadline or proc.poll() is not None:
                    proc.kill()
                    self.fail(f"子进程未就绪: {proc.stderr.read().decode() if proc.stderr else ''}")
                time.sleep(0.05)
            grandchild = int(pid_file.read_text())

            proc.send_signal(signal.SIGTERM)
            code = proc.wait(timeout=15)
            stderr = proc.stderr.read().decode() if proc.stderr else ""

            self.assertEqual(code, 130, stderr)
            payload = json.loads(result_json.read_text(encoding="utf-8"))
            self.assertFalse(payload["ok"])
            self.assertEqual(payload["summary"], "已取消")
            self.assertEqual(payload["exitCode"], 130)
            self.assertFalse(_alive(grandchild))
            self.assertIn("已取消", stderr)


class StdinCancelTests(unittest.TestCase):
    """调用方往 stdin 写 `{"type":"cancel"}`；Windows 上只能走这条路，所以不跳过 nt。"""

    def test_is_cancel_line(self) -> None:
        from fitoolset.cli import is_cancel_line

        self.assertTrue(is_cancel_line('{"type":"cancel"}\n'))
        self.assertTrue(is_cancel_line('  {"type": "cancel"}\r\n'))
        self.assertFalse(is_cancel_line('{"type":"progress"}'))
        self.assertFalse(is_cancel_line("cancel"))
        self.assertFalse(is_cancel_line("{oops"))
        self.assertFalse(is_cancel_line("[1]"))

    def test_watch_cancel_line_reads_until_cancel(self) -> None:
        from fitoolset.cli import watch_cancel_line

        hits: list[int] = []
        thread = watch_cancel_line(io.StringIO('noise\n{"type":"x"}\n{"type":"cancel"}\n{"type":"cancel"}\n'), lambda: hits.append(1))
        assert thread is not None
        thread.join(timeout=5)
        self.assertEqual(hits, [1])

    def test_stdin_cancel_writes_result_and_returns_130(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pid_file = Path(tmp) / "child.pid"
            stdin_file = Path(tmp) / "child.stdin"
            result_json = Path(tmp) / "result.json"
            # 孙进程先读自己的 stdin（应为 DEVNULL，立刻读到空），再挂住等被结束
            grandchild = (
                "import os,sys,time;"
                f"open({str(stdin_file)!r},'w').write(repr(sys.stdin.read()));"
                f"open({str(pid_file)!r},'w').write(str(os.getpid()));"
                "time.sleep(60)"
            )
            script = textwrap.dedent(
                f"""
                import sys
                sys.path.insert(0, {str(ROOT)!r})
                from fitoolset import cli, tools
                from fitoolset.runtime import run

                def cmd_sleep(ctx, _args):
                    run(ctx, [sys.executable, "-c", {grandchild!r}])
                    return "不该到这里"

                tools.TOOLS["sleep"] = cmd_sleep
                cli.TOOLS["sleep"] = cmd_sleep
                raise SystemExit(cli.run_cli(["sleep", "--project-root", {tmp!r}, "--result-json", {str(result_json)!r}]))
                """
            )
            proc = subprocess.Popen(
                [sys.executable, "-c", script],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            assert proc.stdin is not None
            deadline = time.monotonic() + 15
            while not (pid_file.exists() and pid_file.read_text()):
                if time.monotonic() > deadline or proc.poll() is not None:
                    proc.kill()
                    self.fail(f"子进程未就绪: {proc.stderr.read().decode() if proc.stderr else ''}")
                time.sleep(0.05)
            grandchild_pid = int(pid_file.read_text())

            started = time.monotonic()
            proc.stdin.write(b'{"type":"cancel"}\n')
            proc.stdin.flush()
            code = proc.wait(timeout=15)
            elapsed = time.monotonic() - started
            stderr = proc.stderr.read().decode() if proc.stderr else ""

            self.assertEqual(code, 130, stderr)
            self.assertLess(elapsed, 8, "应在调用方的取消宽限期内收尾")
            payload = json.loads(result_json.read_text(encoding="utf-8"))
            self.assertEqual(payload["summary"], "已取消")
            self.assertEqual(payload["exitCode"], 130)
            self.assertEqual(stdin_file.read_text(), "''", "孙进程不应继承取消管道")
            if os.name != "nt":
                self.assertFalse(_alive(grandchild_pid))


if __name__ == "__main__":
    unittest.main()
