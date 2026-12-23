"""Explicit project-level environment setup; never run during a tool task."""
from __future__ import annotations
import hashlib
import subprocess
import venv
from pathlib import Path

root=Path(__file__).resolve().parents[1]
venv_dir=root/'.venv'
venv.EnvBuilder(with_pip=True).create(venv_dir)
python=venv_dir/'Scripts/python.exe'
if not python.exists():python=venv_dir/'bin/python'
subprocess.run([str(python),'-m','pip','install','-r',str(root/'requirements.txt')],check=True)
(venv_dir/'.deps-ok').write_text(hashlib.sha256((root/'requirements.txt').read_bytes()).hexdigest(),encoding='utf-8')
print('运行时就绪，请在 Launcher 设置中选择：'+str(python))
