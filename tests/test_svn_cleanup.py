from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from fitoolset.runtime import CommandResult, ToolContext, ToolError
from fitoolset.tools import cmd_svn_tool

OK = CommandResult(0, "", "", ())


class SvnToolTests(unittest.TestCase):
    def test_cleanup_runs_cleanup_then_vacuum_on_project_root(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            (wc / ".svn").mkdir()
            calls = []

            def fake_run(ctx, command, **kwargs):
                calls.append(list(command))
                return OK

            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run", side_effect=fake_run):
                out = cmd_svn_tool(ToolContext(project_root=wc), {"action": "cleanup"})

            self.assertEqual(calls, [
                ["svn", "--non-interactive", "cleanup", str(wc)],
                ["svn", "--non-interactive", "cleanup", "--vacuum-pristines", str(wc)],
            ])
            self.assertIn(str(wc), out)
            self.assertIn("完成", out)

    def test_cleanup_errors_when_not_svn_workcopy(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run") as run_mock:
                with self.assertRaises(ToolError) as caught:
                    cmd_svn_tool(ToolContext(project_root=wc), {"action": "cleanup"})
            self.assertEqual(caught.exception.exit_code, 64)
            self.assertIn(".svn", str(caught.exception))
            run_mock.assert_not_called()

    def test_cleanup_failure_stops_before_vacuum(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            (wc / ".svn").mkdir()
            calls = []

            def fake_run(ctx, command, **kwargs):
                calls.append(list(command))
                return CommandResult(1, "", "", ("E155004 已锁定",))

            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run", side_effect=fake_run):
                with self.assertRaises(ToolError) as caught:
                    cmd_svn_tool(ToolContext(project_root=wc), {"action": "cleanup"})

            self.assertEqual(len(calls), 1)
            self.assertNotIn("--vacuum-pristines", calls[0])
            self.assertIn("E155004", str(caught.exception))

    def test_vacuum_failure_reports_error(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            (wc / ".svn").mkdir()
            calls = []

            def fake_run(ctx, command, **kwargs):
                calls.append(list(command))
                if "--vacuum-pristines" in command:
                    return CommandResult(2, "", "", ("磁盘空间不足",))
                return OK

            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run", side_effect=fake_run):
                with self.assertRaises(ToolError) as caught:
                    cmd_svn_tool(ToolContext(project_root=wc), {"action": "cleanup"})

            self.assertEqual(len(calls), 2)
            self.assertIn("磁盘空间不足", str(caught.exception))

    def test_cleanup_dry_run_skips_svn_execution(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run") as run_mock:
                out = cmd_svn_tool(ToolContext(project_root=wc, dry_run=True), {"action": "cleanup"})

            self.assertIn("dry-run", out)
            self.assertIn("vacuum-pristines", out)
            run_mock.assert_not_called()

    def test_update_switch_checkout_and_status(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            (wc / ".svn").mkdir()
            calls = []

            def fake_run(ctx, command, **kwargs):
                calls.append(list(command))
                return CommandResult(0, "M file.txt\n", "", ())

            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run", side_effect=fake_run):
                out_up = cmd_svn_tool(ToolContext(project_root=wc), {"action": "update", "revision": "12345"})
                out_sw = cmd_svn_tool(ToolContext(project_root=wc), {"action": "switch", "url": "http://svn/repo/branches/b1"})
                out_st = cmd_svn_tool(ToolContext(project_root=wc), {"action": "status"})

            self.assertIn("@12345", out_up)
            self.assertIn("http://svn/repo/branches/b1", out_sw)
            self.assertIn("1 条改动", out_st)
            self.assertEqual(calls[0][:3], ["svn", "--non-interactive", "update"])
            self.assertIn("-r", calls[0])
            self.assertIn("12345", calls[0])
            self.assertEqual(calls[1][:3], ["svn", "--non-interactive", "switch"])
            self.assertIn("http://svn/repo/branches/b1", calls[1])
            self.assertEqual(calls[2][:3], ["svn", "--non-interactive", "status"])

            new_dir = wc / "fresh_co"
            with patch("fitoolset.tools.require_tools"), patch("fitoolset.tools.run", return_value=OK) as co_run:
                out_co = cmd_svn_tool(ToolContext(project_root=new_dir), {"action": "checkout", "url": "http://svn/repo/trunk"})
            self.assertIn("checkout", out_co)
            self.assertIn("http://svn/repo/trunk", co_run.call_args.args[1])

    def test_rejects_unknown_action_or_missing_url(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            (wc / ".svn").mkdir()
            with patch("fitoolset.tools.require_tools"):
                with self.assertRaises(ToolError):
                    cmd_svn_tool(ToolContext(project_root=wc), {"action": "unknown"})
                with self.assertRaises(ToolError):
                    cmd_svn_tool(ToolContext(project_root=wc), {"action": "switch"})
                with self.assertRaises(ToolError):
                    cmd_svn_tool(ToolContext(project_root=wc), {"action": "checkout"})

    def test_switch_retries_with_cleanup_and_skelta_on_e120106(self):
        with tempfile.TemporaryDirectory() as temp:
            wc = Path(temp)
            (wc / ".svn").mkdir()
            calls = []

            def fake_run(ctx, command, **kwargs):
                calls.append(list(command))
                if len(calls) == 1:
                    return CommandResult(
                        1,
                        "",
                        "svn: E120106: ra_serf: The server sent a truncated HTTP response body.",
                        ("svn: E120106: ra_serf: The server sent a truncated HTTP response body.",),
                    )
                return OK

            with patch("fitoolset.tools.require_tools"), \
                    patch("fitoolset.tools.run", side_effect=fake_run), \
                    patch("fitoolset.tools.time.sleep"):
                out = cmd_svn_tool(ToolContext(project_root=wc), {"action": "switch", "url": "http://svn/repo/branches/b1"})

            self.assertIn("SVN switch 完成", out)
            self.assertEqual(len(calls), 3)
            self.assertEqual(calls[0][2], "switch")
            self.assertEqual(calls[1][2], "cleanup")
            self.assertEqual(calls[2][2], "switch")
            self.assertIn("--config-option=servers:global:http-bulk-updates=no", calls[2])


if __name__ == "__main__":
    unittest.main()
