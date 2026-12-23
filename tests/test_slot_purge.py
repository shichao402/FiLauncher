import os
import shutil
import stat
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

from fitoolset.launcher import safe_purge_directory
from fitoolset.runtime import ToolContext, ToolError


class SafePurgeDirectoryTests(unittest.TestCase):
    def test_purges_nested_and_readonly_files_without_touching_junction_target(self) -> None:
        base = Path(tempfile.mkdtemp(prefix="fi-purge-test-"))
        try:
            target = base / "s09"
            (target / "a" / "b" / "c").mkdir(parents=True)
            for i in range(25):
                f = target / "a" / "b" / f"file_{i}.txt"
                f.write_text(f"payload-{i}", encoding="utf-8")
                if i % 3 == 0:
                    os.chmod(f, stat.S_IREAD)
            ro_leaf = target / "a" / "b" / "c" / "readonly.bin"
            ro_leaf.write_bytes(b"123456")
            os.chmod(ro_leaf, stat.S_IREAD)

            outside = base / "outside"
            outside.mkdir()
            sentinel = outside / "must_stay.txt"
            sentinel.write_text("do-not-delete", encoding="utf-8")

            if os.name == "nt":
                subprocess.run(
                    ["cmd", "/c", "mklink", "/J", str(target / "linked_ext"), str(outside)],
                    check=True,
                    capture_output=True,
                )
            else:
                os.symlink(outside, target / "linked_ext")

            ctx = ToolContext(project_root=base)
            report = safe_purge_directory(ctx, target, cancel_event=threading.Event(), max_workers=4, progress_interval=999)
            self.assertTrue(report["removed"])
            self.assertFalse(report["canceled"])
            self.assertFalse(target.exists())
            self.assertGreaterEqual(report["files"], 26)
            self.assertTrue(sentinel.exists(), "Junction/symlink target content MUST remain untouched")
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "do-not-delete")
        finally:
            shutil.rmtree(base, ignore_errors=True)

    def test_honors_cancel_event_cleanly(self) -> None:
        base = Path(tempfile.mkdtemp(prefix="fi-purge-cancel-"))
        try:
            target = base / "s10"
            target.mkdir()
            (target / "f.txt").write_text("x", encoding="utf-8")
            cancel = threading.Event()
            cancel.set()
            ctx = ToolContext(project_root=base)
            report = safe_purge_directory(ctx, target, cancel_event=cancel, max_workers=2)
            self.assertTrue(report["canceled"])
            self.assertFalse(report["removed"])
            self.assertTrue(target.exists())
        finally:
            shutil.rmtree(base, ignore_errors=True)

    def test_refuses_to_purge_symlink_root(self) -> None:
        base = Path(tempfile.mkdtemp(prefix="fi-purge-root-"))
        try:
            real = base / "real"
            real.mkdir()
            (real / "keep.txt").write_text("ok", encoding="utf-8")
            link = base / "s11"
            if os.name == "nt":
                subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(real)], check=True, capture_output=True)
            else:
                os.symlink(real, link)
            ctx = ToolContext(project_root=base)
            with self.assertRaises(ToolError):
                safe_purge_directory(ctx, link, cancel_event=threading.Event())
            self.assertTrue((real / "keep.txt").exists())
        finally:
            if os.name == "nt" and (base / "s11").exists():
                subprocess.run(["cmd", "/c", "rmdir", str(base / "s11")], capture_output=True)
            shutil.rmtree(base, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
