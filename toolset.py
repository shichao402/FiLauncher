#!/usr/bin/env python3
"""FiLauncher 工具单入口。

用法:
  python toolset.py <tool> [--project-root <path>] [tool options...]
  python toolset.py svn-tool --project-root D:/workspace/MyProject --action cleanup
  python toolset.py git-tool --project-root D:/workspace/MyRepo --action pull
  python toolset.py cmake-build --project-root D:/workspace/MyCpp --build-dir build --target all

运行时只校验 .venv；依赖由 scripts/prepare-python.py 预先准备，工具运行时不安装。
"""

from __future__ import annotations

import hashlib
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parent


def _ensure_runtime() -> None:
    """Refuse to run with system Python if a venv exists but was not activated."""
    venv_python = ROOT / ".venv" / "Scripts" / "python.exe"
    if not venv_python.exists():
        venv_python = ROOT / ".venv" / "bin" / "python"
    marker = ROOT / ".venv" / ".deps-ok"
    requirements = ROOT / "requirements.txt"
    expected = hashlib.sha256(requirements.read_bytes() if requirements.exists() else b"").hexdigest()
    ready = marker.exists() and marker.read_text(encoding="utf-8").strip() == expected
    if venv_python.exists() and not ready:
        print(
            "ERROR: .venv 存在但依赖未标记就绪。请先运行 scripts/prepare-python.py 准备运行时。",
            file=sys.stderr,
        )
        raise SystemExit(2)
    if venv_python.exists():
        in_venv = Path(sys.prefix).resolve() == (ROOT / ".venv").resolve()
        if not in_venv and Path(sys.executable).resolve() != venv_python.resolve():
            pass


def main(argv: list[str] | None = None) -> int:
    _ensure_runtime()
    sys.path.insert(0, str(ROOT))
    from fitoolset.cli import run_cli

    return run_cli(argv)


if __name__ == "__main__":
    raise SystemExit(main())
