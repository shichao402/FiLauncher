"""Generic Windows Differencing VHDX backend for FiLauncher.

Zero business/project hardcoding. Pure-Python manifest/query helpers import
cleanly on non-Windows platforms; Windows disk operations fail with
``UNSUPPORTED_PLATFORM`` when invoked outside Windows.
"""

from __future__ import annotations

import argparse
from collections import Counter
from contextlib import contextmanager
import ctypes
import datetime as dt
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from ctypes import wintypes
from pathlib import Path
from typing import Any, Callable, Iterator, Sequence

if os.name == "nt":
    import msvcrt
else:
    import fcntl

_STORE_LOCK_TLS = threading.local()


@contextmanager
def _store_lock(store: Path, timeout_sec: float = 120.0) -> Iterator[None]:
    """Cross-process + thread-reentrant advisory lock for a VHDX base store manifest."""
    key = os.path.normcase(os.path.abspath(str(store)))
    held: dict[str, int] = getattr(_STORE_LOCK_TLS, "held", None)
    if held is None:
        held = {}
        _STORE_LOCK_TLS.held = held
    if held.get(key, 0) > 0:
        held[key] += 1
        try:
            yield
        finally:
            held[key] -= 1
            if held[key] <= 0:
                held.pop(key, None)
        return

    store.mkdir(parents=True, exist_ok=True)
    lock_path = store / ".manifest.lock"
    fh = open(lock_path, "a+b")
    acquired = False
    deadline = time.monotonic() + max(1.0, timeout_sec)
    try:
        while True:
            try:
                if os.name == "nt":
                    fh.seek(0)
                    if fh.tell() == 0 and os.fstat(fh.fileno()).st_size == 0:
                        fh.write(b"0")
                        fh.flush()
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise VhdxError(
                        f"Timed out waiting for VHDX store lock: {store}",
                        exit_code=21,
                        code="STORE_LOCK_TIMEOUT",
                    )
                time.sleep(0.1)
        held[key] = 1
        try:
            yield
        finally:
            held.pop(key, None)
    finally:
        if acquired:
            try:
                if os.name == "nt":
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        try:
            fh.close()
        except OSError:
            pass

DEFAULT_BASE_BLOCK_SIZE_MB = 4
DEFAULT_CHILD_BLOCK_SIZE_MB = 1
MANIFEST_NAME = "manifest.json"
NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
BASE_KEY_RE = re.compile(r"^b(\d{2,})$", re.IGNORECASE)
DRIVE_RE = re.compile(r"^([a-zA-Z]):?\\?$")
IGNORED_CHANGELISTS = {"ignore", "ignore-on-commit"}

# Microsoft VHDX Spec constants
VIRTUAL_STORAGE_TYPE_DEVICE_VHDX = 3
VIRTUAL_STORAGE_TYPE_VENDOR_MICROSOFT = uuid.UUID("EC984AEC-A0F9-47E9-901F-71415A66345B")
CREATE_VIRTUAL_DISK_VERSION_2 = 2
VHDX_BAT_GUID = uuid.UUID("2DC27766-F623-4200-9D64-115E9BFD4A08").bytes_le
VHDX_META_GUID = uuid.UUID("8B7CA206-4790-4B9A-B8FE-575F050F886E").bytes_le
VHDX_FP_GUID = uuid.UUID("CAA16737-FA36-4D43-B3B6-33F0AA44E76B").bytes_le
VHDX_VDS_GUID = uuid.UUID("2FA54224-CD1B-4876-B211-5DBED83BF4B8").bytes_le
FSCTL_GET_RETRIEVAL_POINTERS = 0x00090073


class VhdxError(Exception):
    def __init__(self, message: str, exit_code: int = 1, code: str = "ERROR", data: dict[str, Any] | None = None):
        super().__init__(message)
        self.message = message
        self.exit_code = exit_code
        self.code = code
        self.data = data or {}


def _require_windows() -> None:
    if os.name != "nt":
        raise VhdxError("VHDX is only supported on Windows", exit_code=12, code="UNSUPPORTED_PLATFORM")


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def is_drive_spec(spec: str) -> str | None:
    m = DRIVE_RE.match(spec.strip())
    return m.group(1).upper() if m else None


def norm_mount(spec: str | None) -> str:
    if not spec:
        return ""
    letter = is_drive_spec(spec)
    if letter:
        return f"{letter}:\\".lower()
    return os.path.normcase(os.path.abspath(spec).rstrip("\\/"))


def find_ps() -> str:
    for exe in ("pwsh", "powershell"):
        found = shutil.which(exe)
        if found:
            return found
    raise VhdxError("Neither pwsh nor powershell found in PATH", exit_code=10, code="NO_SHELL")


def run_ps(script: str, timeout: int = 300) -> str:
    _require_windows()
    ps = find_ps()
    full = "$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n" + script
    proc = subprocess.run(
        [ps, "-NoProfile", "-NonInteractive", "-Command", full],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=0x08000000,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise VhdxError(f"PowerShell failed (exit={proc.returncode}): {detail}", exit_code=30, code="PS_FAILED")
    return proc.stdout


def run_diskpart(lines: list[str], timeout: int = 1800) -> str:
    _require_windows()
    fd, script_path = tempfile.mkstemp(prefix="fi-vhdx-dp-", suffix=".txt")
    try:
        with os.fdopen(fd, "w", encoding="ascii") as fh:
            fh.write("\n".join(lines) + "\n")
        proc = subprocess.run(
            ["diskpart.exe", "/s", script_path],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=0x08000000,
        )
        out = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
        if proc.returncode != 0:
            raise VhdxError(f"diskpart failed (exit={proc.returncode}): {out}", exit_code=30, code="DISKPART_FAILED")
        return out
    finally:
        try:
            os.unlink(script_path)
        except OSError:
            pass


# ---- Win32 virtdisk.dll VHDX creation ----

if os.name == "nt":
    class _GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", wintypes.DWORD),
            ("Data2", wintypes.WORD),
            ("Data3", wintypes.WORD),
            ("Data4", ctypes.c_ubyte * 8),
        ]

        @classmethod
        def from_uuid(cls, value: uuid.UUID) -> "_GUID":
            raw = value.bytes_le
            d1, d2, d3 = struct.unpack_from("<IHH", raw, 0)
            d4 = (ctypes.c_ubyte * 8).from_buffer_copy(raw[8:16])
            return cls(d1, d2, d3, d4)

    class _VIRTUAL_STORAGE_TYPE(ctypes.Structure):
        _fields_ = [("DeviceId", wintypes.ULONG), ("VendorId", _GUID)]

    class _CREATE_VHD_PARAM_V2(ctypes.Structure):
        _fields_ = [
            ("UniqueId", _GUID),
            ("MaximumSize", ctypes.c_uint64),
            ("BlockSizeInBytes", wintypes.ULONG),
            ("SectorSizeInBytes", wintypes.ULONG),
            ("PhysicalSectorSizeInBytes", wintypes.ULONG),
            ("ParentPath", wintypes.LPCWSTR),
            ("SourcePath", wintypes.LPCWSTR),
            ("OpenFlags", wintypes.ULONG),
            ("ParentVirtualStorageType", _VIRTUAL_STORAGE_TYPE),
            ("SourceVirtualStorageType", _VIRTUAL_STORAGE_TYPE),
            ("ResiliencyGuid", _GUID),
        ]

    class _CREATE_VIRTUAL_DISK_PARAMETERS(ctypes.Structure):
        _fields_ = [("Version", wintypes.ULONG), ("Version2", _CREATE_VHD_PARAM_V2)]


def create_vhdx_virtdisk(
    vhdx_path: str,
    max_size_bytes: int | None,
    parent_path: str | None,
    block_size_mb: int,
) -> tuple[bool, str]:
    _require_windows()
    virtdisk = ctypes.WinDLL("virtdisk.dll")
    kernel32 = ctypes.WinDLL("kernel32.dll")
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    virtdisk.CreateVirtualDisk.argtypes = [
        ctypes.POINTER(_VIRTUAL_STORAGE_TYPE),
        wintypes.LPCWSTR,
        wintypes.ULONG,
        ctypes.c_void_p,
        wintypes.ULONG,
        wintypes.ULONG,
        ctypes.POINTER(_CREATE_VIRTUAL_DISK_PARAMETERS),
        ctypes.c_void_p,
        ctypes.POINTER(wintypes.HANDLE),
    ]
    virtdisk.CreateVirtualDisk.restype = wintypes.DWORD

    vst = _VIRTUAL_STORAGE_TYPE()
    vst.DeviceId = VIRTUAL_STORAGE_TYPE_DEVICE_VHDX
    vst.VendorId = _GUID.from_uuid(VIRTUAL_STORAGE_TYPE_VENDOR_MICROSOFT)

    params = _CREATE_VIRTUAL_DISK_PARAMETERS()
    params.Version = CREATE_VIRTUAL_DISK_VERSION_2
    v2 = params.Version2
    v2.BlockSizeInBytes = int(block_size_mb) * 1024 * 1024 if block_size_mb > 0 else 0
    v2.SectorSizeInBytes = 512
    v2.PhysicalSectorSizeInBytes = 4096

    if parent_path:
        v2.MaximumSize = 0
        v2.ParentPath = parent_path
        v2.ParentVirtualStorageType = vst
    else:
        if not max_size_bytes or max_size_bytes <= 0:
            raise ValueError("max_size_bytes required for non-differencing VHDX")
        v2.MaximumSize = int(max_size_bytes)

    handle = wintypes.HANDLE()
    rc = virtdisk.CreateVirtualDisk(
        ctypes.byref(vst),
        vhdx_path,
        0,
        None,
        0,
        0,
        ctypes.byref(params),
        None,
        ctypes.byref(handle),
    )
    if rc != 0:
        raise RuntimeError(f"CreateVirtualDisk failed with Win32 error {rc}")
    if handle.value:
        kernel32.CloseHandle(handle)
    return True, f"virtdisk:{block_size_mb}MB"


def create_base_vhdx(vhdx_path: str, size_gb: int, block_size_mb: int = DEFAULT_BASE_BLOCK_SIZE_MB) -> str:
    _require_windows()
    if block_size_mb > 0:
        try:
            _, method = create_vhdx_virtdisk(
                vhdx_path=vhdx_path,
                max_size_bytes=int(size_gb) * 1024 * 1024 * 1024,
                parent_path=None,
                block_size_mb=block_size_mb,
            )
            return method
        except Exception as exc:
            print(f"[warn] virtdisk.dll base creation failed ({exc}), falling back to diskpart", file=sys.stderr)
    max_mb = int(size_gb) * 1024
    run_diskpart([f'create vdisk file="{vhdx_path}" maximum={max_mb} type=expandable'])
    return "diskpart:32MB-default"


def create_differencing(
    vhdx_path: str,
    parent_path: str,
    block_size_mb: int = DEFAULT_CHILD_BLOCK_SIZE_MB,
) -> tuple[float, str]:
    _require_windows()
    if os.path.exists(vhdx_path):
        raise VhdxError(f"Target VHDX already exists: {vhdx_path}", exit_code=21, code="VHDX_EXISTS")
    if not os.path.isfile(parent_path):
        raise VhdxError(f"Parent VHDX does not exist: {parent_path}", exit_code=20, code="PARENT_MISSING")
    t0 = time.monotonic()
    method = "diskpart:default"
    if block_size_mb > 0:
        candidates = [int(block_size_mb)]
        if int(block_size_mb) != 4:
            candidates.append(4)
        for cand_mb in candidates:
            try:
                _, method = create_vhdx_virtdisk(
                    vhdx_path=vhdx_path,
                    max_size_bytes=None,
                    parent_path=parent_path,
                    block_size_mb=cand_mb,
                )
                return round((time.monotonic() - t0) * 1000.0, 1), method
            except Exception as exc:
                print(f"[warn] virtdisk.dll differencing creation ({cand_mb}MB) failed ({exc})", file=sys.stderr)
                if os.path.exists(vhdx_path):
                    try:
                        os.unlink(vhdx_path)
                    except OSError:
                        pass
    run_diskpart([f'create vdisk file="{vhdx_path}" parent="{parent_path}"'])
    return round((time.monotonic() - t0) * 1000.0, 1), method


def set_readonly(path: str, readonly: bool) -> None:
    _require_windows()
    if not os.path.exists(path):
        return
    flag = "+R" if readonly else "-R"
    proc = subprocess.run(["attrib.exe", flag, path], capture_output=True, text=True, creationflags=0x08000000)
    if proc.returncode != 0:
        raise VhdxError(f"attrib {flag} failed for {path}: {(proc.stderr or proc.stdout).strip()}", code="ATTRIB_FAILED")


def is_readonly(path: str) -> bool:
    if not path or not os.path.exists(path):
        return False
    if os.name == "nt":
        try:
            attrs = ctypes.windll.kernel32.GetFileAttributesW(str(path))
            return attrs != 0xFFFFFFFF and bool(attrs & 0x1)
        except Exception:
            return False
    return not os.access(path, os.W_OK)


def pick_free_drive_letter() -> str:
    script = """
$used = @(Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object { [string]$_.DriveLetter })
$cands = @('V','W','X','Y','Z','U','T','S','R','Q','P','O','N','M','L','K','J','I','H') | Where-Object { $used -notcontains $_ }
if ($cands.Count -eq 0) { throw 'No free drive letters available' }
Write-Output $cands[0]
"""
    letter = run_ps(script).strip().splitlines()[-1].strip().upper()
    if not letter or len(letter) != 1:
        raise VhdxError("Could not determine a free drive letter", code="NO_DRIVE_LETTER")
    return letter


# ---- Manifest helpers (pure Python, cross-platform) ----

def manifest_path(store: Path) -> Path:
    return store / MANIFEST_NAME


def load_manifest(store: Path) -> dict[str, Any]:
    mp = manifest_path(store)
    if not mp.is_file():
        raise VhdxError(f"Store manifest not found: {mp}", exit_code=20, code="STORE_NOT_INITIALIZED")
    with mp.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def save_manifest(store: Path, data: dict[str, Any]) -> None:
    store.mkdir(parents=True, exist_ok=True)
    mp = manifest_path(store)
    tmp = store / (MANIFEST_NAME + ".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, mp)


def _vhdx_size_mb(vhdx_path: str) -> float | None:
    if not vhdx_path or not os.path.isfile(vhdx_path):
        return None
    try:
        return round(os.path.getsize(vhdx_path) / (1024 * 1024), 2)
    except OSError:
        return None


def _record_child_size(ch: dict[str, Any], stage: str, note: str = "") -> dict[str, Any] | None:
    size_mb = _vhdx_size_mb(ch.get("vhdx") or "")
    if size_mb is None:
        return None
    history = ch.setdefault("sizeHistory", [])
    prev_mb = float(history[-1]["sizeMB"]) if history else size_mb
    entry: dict[str, Any] = {
        "at": utc_now(),
        "stage": stage,
        "sizeMB": size_mb,
        "deltaMB": round(size_mb - prev_mb, 2) if history else 0.0,
    }
    if note:
        entry["note"] = note
    history.append(entry)
    if len(history) > 100:
        del history[:-100]
    return entry


def _clean_stale_cmake_cache(mount_path: str | None, stale_cmake_relpaths: tuple[str, ...] = ()) -> dict[str, Any]:
    if not mount_path or not stale_cmake_relpaths:
        return {"cleaned": False}
    cleaned_items: list[dict[str, str]] = []
    for rel in stale_cmake_relpaths:
        parts = [p for p in rel.replace("\\", "/").split("/") if p]
        build_dir = os.path.join(mount_path, *parts)
        cache_path = os.path.join(build_dir, "CMakeCache.txt")
        if not os.path.isfile(cache_path):
            continue
        recorded_home = ""
        recorded_cache_dir = ""
        try:
            with open(cache_path, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("CMAKE_HOME_DIRECTORY:INTERNAL="):
                        recorded_home = line.split("=", 1)[1].strip()
                    elif line.startswith("CMAKE_CACHEFILE_DIR:INTERNAL="):
                        recorded_cache_dir = line.split("=", 1)[1].strip()
                    if recorded_home and recorded_cache_dir:
                        break
        except OSError:
            continue
        if not recorded_cache_dir and not recorded_home:
            continue
        target_rec = recorded_cache_dir or recorded_home
        expected = build_dir if recorded_cache_dir else os.path.dirname(build_dir)
        rec_norm = os.path.normcase(os.path.abspath(target_rec.replace("\\", os.sep).replace("/", os.sep)))
        exp_norm = os.path.normcase(os.path.abspath(expected.replace("\\", os.sep).replace("/", os.sep)))
        if rec_norm == exp_norm:
            continue
        # Only verify cache file directory mismatch directly when recorded_cache_dir is present;
        # when only CMAKE_HOME_DIRECTORY is present, check mount prefix parity.
        if not recorded_cache_dir:
            mount_norm = os.path.normcase(os.path.abspath(mount_path)).rstrip("\\/") + os.sep
            if rec_norm.startswith(mount_norm):
                continue
        try:
            os.unlink(cache_path)
            cf_dir = os.path.join(build_dir, "CMakeFiles")
            if os.path.isdir(cf_dir):
                shutil.rmtree(cf_dir)
            cleaned_items.append({"rel": rel, "oldPath": target_rec, "expectedPath": expected})
        except OSError:
            pass
    if cleaned_items:
        return {"cleaned": True, "items": cleaned_items}
    return {"cleaned": False}


def _parse_iso_ts(ts: str | None) -> float | None:
    if not ts:
        return None
    s = ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.timestamp()
    except ValueError:
        return None


# ---- Live VHDX querying & mount/unmount ----

def list_live_vhdx(paths: list[str]) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    existing = [p for p in paths if p and os.path.exists(p)]
    for p in paths:
        if not p:
            continue
        exists = os.path.exists(p)
        size_mb = round(os.path.getsize(p) / (1024 * 1024), 2) if exists else None
        result[p] = {"exists": exists, "sizeMB": size_mb, "attached": False, "diskNumber": None, "accessPaths": []}
    if not existing or os.name != "nt":
        return result

    arr = ", ".join(ps_quote(p) for p in existing)
    script = f"""
$items = @()
foreach ($p in @({arr})) {{
    $img = Get-DiskImage -ImagePath $p -ErrorAction SilentlyContinue
    $attached = [bool]($img -and $img.Attached)
    $diskNum = $null
    $accessPaths = @()
    if ($attached) {{
        $d = $img | Get-Disk -ErrorAction SilentlyContinue
        if ($d) {{
            $diskNum = [int]$d.Number
            $part = Get-Partition -DiskNumber $d.Number -ErrorAction SilentlyContinue |
                Where-Object {{ $_.Type -eq 'Basic' -or ($_.Type -ne 'Reserved' -and $_.Size -gt 100MB) }} |
                Select-Object -First 1
            if ($part -and $part.AccessPaths) {{
                $accessPaths = @($part.AccessPaths | Where-Object {{ $_ -notlike '\\\\?\\Volume*' }})
            }}
        }}
    }}
    $items += [PSCustomObject]@{{
        path = $p
        attached = $attached
        diskNumber = $diskNum
        accessPaths = $accessPaths
    }}
}}
ConvertTo-Json -InputObject $items -Depth 4 -Compress
"""
    raw = run_ps(script).strip()
    if raw:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            parsed = [parsed]
        for entry in parsed:
            p = entry["path"]
            if p in result:
                result[p]["attached"] = bool(entry.get("attached"))
                result[p]["diskNumber"] = entry.get("diskNumber")
                result[p]["accessPaths"] = entry.get("accessPaths") or []
    return result


def mount_vhdx(vhdx_path: str, mount_spec: str) -> str:
    _require_windows()
    if not os.path.isfile(vhdx_path):
        raise VhdxError(f"VHDX file does not exist: {vhdx_path}", exit_code=20, code="VHDX_MISSING")
    letter = is_drive_spec(mount_spec)
    if letter:
        target = f"{letter}:\\"
        script = f"""
$img = Get-DiskImage -ImagePath {ps_quote(vhdx_path)} -ErrorAction SilentlyContinue
if (-not ($img -and $img.Attached)) {{
    $img = Mount-DiskImage -ImagePath {ps_quote(vhdx_path)} -NoDriveLetter -PassThru
}}
$d = $img | Get-Disk
if ($d.IsOffline) {{ Set-Disk -Number $d.Number -IsOffline $false }}
$d = Get-Disk -Number $d.Number
if ($d.IsReadOnly) {{ Set-Disk -Number $d.Number -IsReadOnly $false }}
Start-Sleep -Milliseconds 250
$part = $null
for ($i = 0; $i -lt 30; $i++) {{
    $part = Get-Partition -DiskNumber $d.Number -ErrorAction SilentlyContinue |
        Where-Object {{ $_.Type -eq 'Basic' -or ($_.Type -ne 'Reserved' -and $_.Size -gt 100MB) }} |
        Select-Object -First 1
    if ($part) {{ break }}
    Start-Sleep -Milliseconds 150
}}
if (-not $part) {{ throw "Timed out waiting for Basic partition on disk $($d.Number)" }}
Set-Partition -InputObject $part -NewDriveLetter {ps_quote(letter)} | Out-Null
for ($i = 0; $i -lt 50; $i++) {{
    if (Test-Path -LiteralPath {ps_quote(target)}) {{ break }}
    Start-Sleep -Milliseconds 100
}}
if (-not (Test-Path -LiteralPath {ps_quote(target)})) {{ throw "Mounted path not accessible: {target}" }}
Write-Output {ps_quote(target)}
"""
        return run_ps(script).strip().splitlines()[-1].strip()

    folder = os.path.abspath(mount_spec).rstrip("\\")
    is_dangling = (not os.path.exists(folder)) and os.path.lexists(folder)
    if os.path.exists(folder):
        if not os.path.isdir(folder):
            raise VhdxError(f"Mount target exists and is not a directory: {folder}", exit_code=21, code="MOUNT_NOT_DIR")
        if os.listdir(folder):
            live = list_live_vhdx([vhdx_path]).get(vhdx_path) or {}
            mapped = {norm_mount(ap) for ap in (live.get("accessPaths") or []) if ap}
            if live.get("attached") and norm_mount(folder) in mapped:
                return folder
            raise VhdxError(f"NTFS folder mount target is not empty: {folder}", exit_code=21, code="MOUNT_NOT_EMPTY")
    elif not is_dangling:
        os.makedirs(folder, exist_ok=True)

    is_dangling_ps = "$true" if is_dangling else "$false"
    script = f"""
$img = Get-DiskImage -ImagePath {ps_quote(vhdx_path)} -ErrorAction SilentlyContinue
if (-not ($img -and $img.Attached)) {{
    $img = Mount-DiskImage -ImagePath {ps_quote(vhdx_path)} -NoDriveLetter -PassThru
}}
$d = $img | Get-Disk
if ($d.IsOffline) {{ Set-Disk -Number $d.Number -IsOffline $false }}
$d = Get-Disk -Number $d.Number
if ($d.IsReadOnly) {{ Set-Disk -Number $d.Number -IsReadOnly $false }}
Start-Sleep -Milliseconds 250
$part = $null
for ($i = 0; $i -lt 30; $i++) {{
    $part = Get-Partition -DiskNumber $d.Number -ErrorAction SilentlyContinue |
        Where-Object {{ $_.Type -eq 'Basic' -or ($_.Type -ne 'Reserved' -and $_.Size -gt 100MB) }} |
        Select-Object -First 1
    if ($part) {{ break }}
    Start-Sleep -Milliseconds 150
}}
if (-not $part) {{ throw "Timed out waiting for Basic partition on disk $($d.Number)" }}
$folderNorm = ({ps_quote(folder)}).TrimEnd('\\')
if ($part.AccessPaths) {{
    foreach ($ap in @($part.AccessPaths)) {{
        if ($ap -notlike '\\\\?\\Volume*' -and $ap -notmatch '^[A-Za-z]:\\\\?$') {{
            if (-not $ap.TrimEnd('\\').Equals($folderNorm, [System.StringComparison]::OrdinalIgnoreCase)) {{
                Remove-PartitionAccessPath -DiskNumber $d.Number -PartitionNumber $part.PartitionNumber -AccessPath $ap -ErrorAction SilentlyContinue
            }}
        }}
    }}
}}
$part = Get-Partition -DiskNumber $d.Number -PartitionNumber $part.PartitionNumber
$alreadyMapped = $false
if ($part.AccessPaths) {{
    foreach ($ap in $part.AccessPaths) {{
        if ($ap.TrimEnd('\\').Equals($folderNorm, [System.StringComparison]::OrdinalIgnoreCase)) {{
            $alreadyMapped = $true
            break
        }}
    }}
}}
if (-not $alreadyMapped) {{
    $isDangling = {is_dangling_ps}
    if ($isDangling -or -not (Test-Path -LiteralPath $folderNorm)) {{
        mountvol "$folderNorm" /D 2>$null | Out-Null
        if (-not (Test-Path -LiteralPath $folderNorm)) {{
            $dangling = Get-Item -LiteralPath $folderNorm -Force -ErrorAction SilentlyContinue
            if ($dangling) {{
                cmd /c "rmdir `"$folderNorm`"" 2>nul | Out-Null
            }}
            if (-not (Test-Path -LiteralPath $folderNorm)) {{
                New-Item -ItemType Directory -Force -Path $folderNorm | Out-Null
            }}
        }}
    }}
    Add-PartitionAccessPath -DiskNumber $d.Number -PartitionNumber $part.PartitionNumber -AccessPath $folderNorm | Out-Null
}}
$part = Get-Partition -DiskNumber $d.Number -PartitionNumber $part.PartitionNumber
if ($part.AccessPaths) {{
    foreach ($ap in @($part.AccessPaths)) {{
        if ($ap -notlike '\\\\?\\Volume*' -and $ap -notmatch '^[A-Za-z]:\\\\?$') {{
            if (-not $ap.TrimEnd('\\').Equals($folderNorm, [System.StringComparison]::OrdinalIgnoreCase)) {{
                Remove-PartitionAccessPath -DiskNumber $d.Number -PartitionNumber $part.PartitionNumber -AccessPath $ap -ErrorAction SilentlyContinue
            }}
        }}
    }}
}}
for ($i = 0; $i -lt 50; $i++) {{
    if (Test-Path -LiteralPath $folderNorm) {{ break }}
    Start-Sleep -Milliseconds 100
}}
if (-not (Test-Path -LiteralPath $folderNorm)) {{ throw "Mounted folder not accessible: $folderNorm" }}
Write-Output $folderNorm
"""
    return run_ps(script).strip().splitlines()[-1].strip()


def unmount_vhdx(vhdx_path: str, mount_hint: str | None = None, force: bool = False) -> bool:
    _require_windows()
    if not os.path.exists(vhdx_path):
        return False
    hint_val = mount_hint or ""
    script = f"""
$img = Get-DiskImage -ImagePath {ps_quote(vhdx_path)} -ErrorAction SilentlyContinue
if (-not ($img -and $img.Attached)) {{
    Write-Output 'NOT_ATTACHED'
    exit 0
}}
$d = $img | Get-Disk -ErrorAction SilentlyContinue
if ($d) {{
    $part = Get-Partition -DiskNumber $d.Number -ErrorAction SilentlyContinue |
        Where-Object {{ $_.Type -eq 'Basic' -or ($_.Type -ne 'Reserved' -and $_.Size -gt 100MB) }} |
        Select-Object -First 1
    if ($part) {{
        $vol = $part | Get-Volume -ErrorAction SilentlyContinue
        if ($vol) {{
            Write-VolumeCache -InputObject $vol -ErrorAction SilentlyContinue
        }}
        $toRemove = @()
        if ($part.AccessPaths) {{
            foreach ($ap in $part.AccessPaths) {{
                if ($ap -notlike '\\\\?\\Volume*' -and $ap -notmatch '^[A-Za-z]:\\\\?$') {{
                    $toRemove += $ap
                }}
            }}
        }}
        $hint = {ps_quote(hint_val)}
        if ($hint -and $hint -notmatch '^[A-Za-z]:\\\\?$') {{
            $hintNorm = $hint.TrimEnd('\\') + '\\'
            if ($toRemove -notcontains $hintNorm -and $toRemove -notcontains $hint.TrimEnd('\\')) {{
                $toRemove += $hint.TrimEnd('\\')
            }}
        }}
        foreach ($ap in $toRemove) {{
            Remove-PartitionAccessPath -DiskNumber $d.Number -PartitionNumber $part.PartitionNumber -AccessPath $ap -ErrorAction SilentlyContinue
        }}
    }}
}}
Dismount-DiskImage -ImagePath {ps_quote(vhdx_path)} -ErrorAction Stop | Out-Null
Write-Output 'DISMOUNTED'
"""
    out = run_ps(script).strip()
    time.sleep(0.25)
    return "DISMOUNTED" in out


# ---- High-level store operations ----

def store_status(store: Path) -> dict[str, Any]:
    m = load_manifest(store)
    paths = [m["base"]] + list(m.get("dailyChain") or [])
    for ch in (m.get("children") or {}).values():
        paths.append(ch["vhdx"])
    if m.get("pendingDaily"):
        paths.append(m["pendingDaily"]["vhdx"])
    info = list_live_vhdx(list(dict.fromkeys(paths)))
    return {
        "ok": True,
        "store": str(store),
        "blockSizeMB": m.get("blockSizeMB"),
        "base": {**info.get(m["base"], {}), "readonly": is_readonly(m["base"]), "path": m["base"]},
        "dailyChain": [{**info.get(p, {}), "path": p} for p in (m.get("dailyChain") or [])],
        "chainDepth": len(m.get("dailyChain") or []),
        "head": m["head"],
        "pendingDaily": m.get("pendingDaily"),
        "children": {
            name: {**meta, "live": info.get(meta["vhdx"], {})}
            for name, meta in (m.get("children") or {}).items()
        },
    }


def _normalize_store_roots(store_roots: Path | str | Sequence[Path | str]) -> list[Path]:
    if isinstance(store_roots, (str, Path)):
        raw_list = [store_roots]
    else:
        raw_list = list(store_roots)
    out: list[Path] = []
    seen: set[str] = set()
    for item in raw_list:
        s = str(item or "").strip()
        if not s:
            continue
        p = Path(os.path.normpath(s))
        key = os.path.normcase(str(p))
        if key not in seen:
            seen.add(key)
            out.append(p)
    return out


def _normalize_patterns(patterns: Sequence[str] | None) -> list[str]:
    if not patterns:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for raw in patterns:
        p = str(raw or "").strip()
        if not p:
            continue
        k = p.lower()
        if k not in seen:
            seen.add(k)
            out.append(p)
    return out


def _normalize_tags(tags: Sequence[str] | None) -> list[str]:
    if not tags:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for raw in tags:
        t = str(raw or "").strip()
        if not t:
            continue
        k = t.lower()
        if k not in seen:
            seen.add(k)
            out.append(t)
    return out


def next_base_key(store_roots: Path | str | Sequence[Path | str]) -> str:
    used: set[int] = set()
    for root in _normalize_store_roots(store_roots):
        if not root.is_dir():
            continue
        for entry in root.iterdir():
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            m = BASE_KEY_RE.match(entry.name)
            if m:
                used.add(int(m.group(1)))
    idx = 1
    while idx in used:
        idx += 1
    return f"b{idx:02d}"


def reparent_vhdx(child_vhdx: str, new_parent_path: str) -> None:
    _require_windows()
    if not os.path.isfile(child_vhdx):
        raise VhdxError(f"Child VHDX does not exist: {child_vhdx}", exit_code=20, code="CHILD_MISSING")
    if not os.path.isfile(new_parent_path):
        raise VhdxError(f"New parent VHDX does not exist: {new_parent_path}", exit_code=20, code="PARENT_MISSING")

    class _OPEN_VIRTUAL_DISK_PARAM_V2(ctypes.Structure):
        _fields_ = [
            ("GetInfoOnly", wintypes.BOOL),
            ("ReadOnly", wintypes.BOOL),
            ("ResiliencyGuid", _GUID),
        ]

    class _OPEN_VIRTUAL_DISK_PARAMETERS(ctypes.Structure):
        _fields_ = [("Version", wintypes.ULONG), ("Version2", _OPEN_VIRTUAL_DISK_PARAM_V2)]

    class _SET_VIRTUAL_DISK_INFO_PARENT_PATH(ctypes.Structure):
        _fields_ = [("Version", wintypes.ULONG), ("ParentFilePath", wintypes.LPCWSTR)]

    virtdisk = ctypes.WinDLL("virtdisk.dll")
    kernel32 = ctypes.WinDLL("kernel32.dll")
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    virtdisk.OpenVirtualDisk.argtypes = [
        ctypes.POINTER(_VIRTUAL_STORAGE_TYPE),
        wintypes.LPCWSTR,
        wintypes.ULONG,
        wintypes.ULONG,
        ctypes.POINTER(_OPEN_VIRTUAL_DISK_PARAMETERS),
        ctypes.POINTER(wintypes.HANDLE),
    ]
    virtdisk.OpenVirtualDisk.restype = wintypes.DWORD

    virtdisk.SetVirtualDiskInformation.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(_SET_VIRTUAL_DISK_INFO_PARENT_PATH),
    ]
    virtdisk.SetVirtualDiskInformation.restype = wintypes.DWORD

    vst = _VIRTUAL_STORAGE_TYPE()
    vst.DeviceId = VIRTUAL_STORAGE_TYPE_DEVICE_VHDX
    vst.VendorId = _GUID.from_uuid(VIRTUAL_STORAGE_TYPE_VENDOR_MICROSOFT)

    open_params = _OPEN_VIRTUAL_DISK_PARAMETERS()
    open_params.Version = 2  # OPEN_VIRTUAL_DISK_VERSION_2
    open_params.Version2.GetInfoOnly = False
    open_params.Version2.ReadOnly = False

    was_ro = is_readonly(child_vhdx)
    if was_ro:
        set_readonly(child_vhdx, False)
    handle = wintypes.HANDLE()
    try:
        rc = virtdisk.OpenVirtualDisk(
            ctypes.byref(vst),
            child_vhdx,
            0,  # VIRTUAL_DISK_ACCESS_NONE (required with VERSION_2)
            0x00000001,  # OPEN_VIRTUAL_DISK_FLAG_NO_PARENTS
            ctypes.byref(open_params),
            ctypes.byref(handle),
        )
        if rc != 0:
            raise VhdxError(f"OpenVirtualDisk failed for {child_vhdx} (Win32 error {rc})", exit_code=30, code="REPARENT_FAILED")
        try:
            set_info = _SET_VIRTUAL_DISK_INFO_PARENT_PATH()
            set_info.Version = 1  # SET_VIRTUAL_DISK_INFO_PARENT_PATH
            set_info.ParentFilePath = new_parent_path
            rc2 = virtdisk.SetVirtualDiskInformation(handle, ctypes.byref(set_info))
            if rc2 != 0:
                raise VhdxError(
                    f"SetVirtualDiskInformation failed for {child_vhdx} -> {new_parent_path} (Win32 error {rc2})",
                    exit_code=30,
                    code="REPARENT_FAILED",
                )
        finally:
            if handle.value:
                kernel32.CloseHandle(handle)
    finally:
        if was_ro:
            try:
                set_readonly(child_vhdx, True)
            except Exception:
                pass


def list_bases(store_root: Path | str | Sequence[Path | str]) -> list[dict[str, Any]]:
    roots = _normalize_store_roots(store_root)
    items: list[dict[str, Any]] = []
    for root in roots:
        if not root.is_dir():
            continue
        for entry in sorted(root.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            mp = manifest_path(entry)
            if not mp.is_file():
                continue
            try:
                m = load_manifest(entry)
            except Exception:
                continue
            base_path = str(m.get("base") or "")
            base_size_mb = _vhdx_size_mb(base_path)
            chain = list(m.get("dailyChain") or [])
            children_raw = m.get("children") or {}
            children_summary = []
            for cname, cmeta in sorted(children_raw.items()):
                csize = _vhdx_size_mb(cmeta.get("vhdx") or "")
                children_summary.append({
                    "name": cname,
                    "vhdx": cmeta.get("vhdx"),
                    "mount": cmeta.get("mount"),
                    "createMethod": cmeta.get("createMethod"),
                    "sizeGB": round(csize / 1024.0, 2) if csize is not None else None,
                    "createdAt": cmeta.get("createdAt"),
                    "note": cmeta.get("note") or "",
                })
            items.append({
                "baseKey": entry.name,
                "label": str(m.get("label") or ""),
                "tags": list(m.get("tags") or []),
                "note": str(m.get("note") or ""),
                "branch": m.get("branch") or "",
                "matchPatterns": list(m.get("matchPatterns") or []),
                "storeRoot": str(root),
                "storeDir": str(entry),
                "basePath": base_path,
                "baseSizeGB": round(base_size_mb / 1024.0, 2) if base_size_mb is not None else None,
                "readonly": is_readonly(base_path),
                "head": m.get("head"),
                "chainDepth": len(chain),
                "dailyChain": chain,
                "childrenCount": len(children_summary),
                "children": children_summary,
                "pendingDaily": m.get("pendingDaily"),
                "blockSizeMB": m.get("blockSizeMB"),
                "createdAt": m.get("createdAt"),
            })
    return items


def _run_robocopy_monitored(
    src: str,
    dst: str,
    *,
    label: str,
    size_probe_path: str | None = None,
    progress_cb: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
    report_interval: float = 3.0,
) -> int:
    t0 = time.monotonic()
    last_report = t0
    cmd = [
        "robocopy.exe",
        src,
        dst,
        "/E",
        "/COPY:DAT",
        "/DCOPY:T",
        "/MT:16",
        "/R:1",
        "/W:1",
        "/NFL",
        "/NDL",
        "/NP",
        "/XD",
        "System Volume Information",
        "$RECYCLE.BIN",
    ]
    fd, log_path = tempfile.mkstemp(prefix="fi-vhdx-rc-", suffix=".log")
    log_fh = os.fdopen(fd, "wb")
    popen_kwargs: dict[str, Any] = {"creationflags": 0x08000000} if os.name == "nt" else {}
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=log_fh,
            stderr=subprocess.STDOUT,
            **popen_kwargs,
        )
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                try:
                    subprocess.run(
                        ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        **popen_kwargs,
                    )
                except Exception:
                    proc.kill()
                proc.wait(timeout=10)
                raise VhdxError(f"操作已取消：{label}", exit_code=130, code="CANCELED")
            now_t = time.monotonic()
            if progress_cb is not None and now_t - last_report >= report_interval:
                last_report = now_t
                elapsed = now_t - t0
                size_hint = ""
                if size_probe_path and os.path.exists(size_probe_path):
                    try:
                        gb = os.path.getsize(size_probe_path) / (1024 ** 3)
                        size_hint = f"，已写入 {gb:.1f} GiB"
                    except OSError:
                        pass
                progress_cb(f"{label}进行中（已用 {elapsed:.0f}s{size_hint}）")
            time.sleep(0.5)
        proc.wait()
        log_fh.close()
        if proc.returncode >= 8:
            tail = ""
            try:
                with open(log_path, "rb") as rf:
                    rf.seek(0, os.SEEK_END)
                    size = rf.tell()
                    rf.seek(max(0, size - 8192))
                    tail = rf.read().decode("utf-8", errors="replace").strip()[-1000:]
            except OSError:
                pass
            raise VhdxError(f"robocopy failed (exit={proc.returncode}): {tail}", exit_code=30, code="ROBOCOPY_FAILED")
        return proc.returncode
    finally:
        try:
            if not log_fh.closed:
                log_fh.close()
        except OSError:
            pass
        try:
            os.unlink(log_path)
        except OSError:
            pass


def init_base(
    store: Path,
    from_dir: str,
    size_gb: int = 1400,
    block_size_mb: int = DEFAULT_BASE_BLOCK_SIZE_MB,
    label: str = "FI_VHDX_BASE",
    allow_dirty: bool = False,
    dry_run: bool = False,
    branch: str = "",
    match_patterns: Sequence[str] | None = None,
    display_label: str = "",
    tags: Sequence[str] | None = None,
    note: str = "",
    progress_cb: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    src = os.path.abspath(from_dir)
    if not os.path.isdir(src):
        raise VhdxError(f"Source directory does not exist: {src}", exit_code=20, code="SOURCE_MISSING")
    base_vhdx = str(store / "base.vhdx")
    tmp_vhdx = str(store / "base.tmp.vhdx")
    if os.path.exists(base_vhdx):
        raise VhdxError(f"base.vhdx already exists: {base_vhdx}", exit_code=21, code="BASE_EXISTS")
    if os.path.isdir(os.path.join(src, ".svn")) and not allow_dirty:
        proc = subprocess.run(["svn", "--non-interactive", "status", "--xml", src], capture_output=True, text=True)
        if proc.returncode == 0 and proc.stdout:
            root = ET.fromstring(proc.stdout)
            dirty = []
            for target in root.findall("target"):
                for entry in target.findall("entry"):
                    wc_st = entry.find("wc-status")
                    if wc_st is not None and wc_st.attrib.get("item") in ("modified", "added", "deleted", "replaced", "conflicted"):
                        dirty.append(entry.attrib.get("path", ""))
            if dirty:
                raise VhdxError(
                    f"Source working copy has {len(dirty)} uncommitted change(s). Revert/backup first or pass --allow-dirty.",
                    exit_code=23,
                    code="SOURCE_DIRTY",
                    data={"count": len(dirty), "sample": dirty[:20]},
                )
    norm_patterns = _normalize_patterns(match_patterns)
    norm_tags = _normalize_tags(tags)
    clean_display_label = str(display_label or "").strip()
    clean_note = str(note or "").strip()
    if dry_run:
        return {
            "ok": True,
            "dryRun": True,
            "store": str(store),
            "base": base_vhdx,
            "fromDir": src,
            "sizeGB": size_gb,
            "blockSizeMB": block_size_mb,
            "label": label,
            "displayLabel": clean_display_label,
            "tags": norm_tags,
            "note": clean_note,
            "branch": branch,
            "matchPatterns": norm_patterns,
        }

    _require_windows()
    store.mkdir(parents=True, exist_ok=True)
    if os.path.exists(tmp_vhdx):
        try:
            unmount_vhdx(tmp_vhdx, force=True)
        except Exception:
            pass
        set_readonly(tmp_vhdx, False)
        os.unlink(tmp_vhdx)
    t0 = time.monotonic()
    if progress_cb:
        progress_cb(f"正在创建临时母盘镜像 {store.name}（上限 {size_gb} GiB，块 {block_size_mb}MB）")
    method = create_base_vhdx(tmp_vhdx, size_gb, block_size_mb)
    letter = pick_free_drive_letter()
    mounted = False
    completed = False
    rc_code = 0
    try:
        init_script = f"""
$img = Mount-DiskImage -ImagePath {ps_quote(tmp_vhdx)} -NoDriveLetter -PassThru
$d = $img | Get-Disk
if ($d.IsOffline) {{ Set-Disk -Number $d.Number -IsOffline $false }}
if ($d.IsReadOnly) {{ Set-Disk -Number $d.Number -IsReadOnly $false }}
Initialize-Disk -Number $d.Number -PartitionStyle GPT | Out-Null
$part = New-Partition -DiskNumber $d.Number -UseMaximumSize
Format-Volume -Partition $part -FileSystem NTFS -NewFileSystemLabel {ps_quote(label)} -Confirm:$false | Out-Null
Set-Partition -InputObject $part -NewDriveLetter {ps_quote(letter)} | Out-Null
"""
        run_ps(init_script, timeout=300)
        mounted = True
        dst = f"{letter}:\\"
        rc_code = _run_robocopy_monitored(
            src,
            dst,
            label=f"灌入隐藏母盘 {store.name}",
            size_probe_path=tmp_vhdx,
            progress_cb=progress_cb,
            cancel_event=cancel_event,
        )
        # 必须在 try 块内完成刷盘与干净卸载；卸载失败绝不把未刷盘的 base.tmp.vhdx 晋升为 base.vhdx。
        unmount_vhdx(tmp_vhdx, force=False)
        mounted = False
        completed = True
    finally:
        if mounted:
            try:
                unmount_vhdx(tmp_vhdx, force=True)
            except Exception:
                pass
        if not completed and os.path.exists(tmp_vhdx):
            try:
                set_readonly(tmp_vhdx, False)
                os.unlink(tmp_vhdx)
            except OSError:
                pass

    set_readonly(tmp_vhdx, True)
    os.replace(tmp_vhdx, base_vhdx)
    m = {
        "version": 1,
        "label": clean_display_label,
        "tags": norm_tags,
        "note": clean_note,
        "branch": branch.strip(),
        "matchPatterns": norm_patterns,
        "base": base_vhdx,
        "dailyChain": [],
        "head": base_vhdx,
        "children": {},
        "pendingDaily": None,
        "sourceDir": src,
        "blockSizeMB": block_size_mb,
        "createMethod": method,
        "createdAt": utc_now(),
    }
    save_manifest(store, m)
    return {
        "ok": True,
        "base": base_vhdx,
        "label": m["label"],
        "tags": m["tags"],
        "note": m["note"],
        "branch": m["branch"],
        "matchPatterns": m["matchPatterns"],
        "createMethod": method,
        "sizeMB": round(os.path.getsize(base_vhdx) / (1024 * 1024), 2),
        "elapsedSec": round(time.monotonic() - t0, 1),
        "robocopyExit": rc_code,
    }


def create_child(
    store: Path,
    name: str,
    mount: str | None = None,
    note: str = "",
    block_size_mb: int = DEFAULT_CHILD_BLOCK_SIZE_MB,
    stale_cmake_relpaths: tuple[str, ...] = (),
) -> dict[str, Any]:
    if not NAME_RE.match(name):
        raise VhdxError(f"Invalid child name: {name}", exit_code=64, code="INVALID_NAME")
    with _store_lock(store):
        return _create_child_locked(store, name, mount, note, block_size_mb, stale_cmake_relpaths)


def _create_child_locked(
    store: Path,
    name: str,
    mount: str | None = None,
    note: str = "",
    block_size_mb: int = DEFAULT_CHILD_BLOCK_SIZE_MB,
    stale_cmake_relpaths: tuple[str, ...] = (),
) -> dict[str, Any]:
    m = load_manifest(store)
    if m.get("pendingDaily"):
        raise VhdxError("Cannot create child while daily update is in progress", exit_code=21, code="DAILY_IN_PROGRESS")
    if name in (m.get("children") or {}):
        raise VhdxError(f"Child already exists: {name}", exit_code=21, code="CHILD_EXISTS")
    parent = m["head"]
    vhdx_path = str(store / f"verify-{name}.vhdx")
    elapsed_ms, method = create_differencing(vhdx_path, parent, block_size_mb=block_size_mb)
    mounted_at = None
    cmake_cleanup: dict[str, Any] = {"cleaned": False}
    if mount:
        try:
            mounted_at = mount_vhdx(vhdx_path, mount)
            cmake_cleanup = _clean_stale_cmake_cache(mounted_at, stale_cmake_relpaths)
        except Exception:
            unmount_vhdx(vhdx_path, mount, force=True)
            if os.path.exists(vhdx_path):
                os.unlink(vhdx_path)
            raise

    ch_rec: dict[str, Any] = {
        "vhdx": vhdx_path,
        "parent": parent,
        "mount": mounted_at,
        "createMethod": method,
        "createdAt": utc_now(),
        "note": note,
    }
    _record_child_size(ch_rec, "create", note=note)
    m.setdefault("children", {})[name] = ch_rec
    save_manifest(store, m)
    init_mb = _vhdx_size_mb(vhdx_path)
    out: dict[str, Any] = {
        "ok": True,
        "name": name,
        "vhdx": vhdx_path,
        "parent": parent,
        "mount": mounted_at,
        "createMethod": method,
        "degraded": not str(method).startswith("virtdisk:"),
        "elapsedMs": elapsed_ms,
        "initialSizeMB": init_mb,
        "sizeAfterGB": round(init_mb / 1024.0, 4) if init_mb is not None else None,
    }
    if cmake_cleanup.get("cleaned"):
        out["cmakeCacheCleanup"] = cmake_cleanup
    return out


def mount_child(
    store: Path,
    name: str,
    mount: str,
    stale_cmake_relpaths: tuple[str, ...] = (),
) -> dict[str, Any]:
    m = load_manifest(store)
    ch = (m.get("children") or {}).get(name)
    if not ch:
        raise VhdxError(f"Child not found: {name}", exit_code=20, code="CHILD_NOT_FOUND")
    mounted_at = mount_vhdx(ch["vhdx"], mount)
    cmake_cleanup = _clean_stale_cmake_cache(mounted_at, stale_cmake_relpaths)
    ch["mount"] = mounted_at
    _record_child_size(ch, "mount", note=mounted_at)
    save_manifest(store, m)
    out: dict[str, Any] = {"ok": True, "name": name, "vhdx": ch["vhdx"], "mount": mounted_at}
    if cmake_cleanup.get("cleaned"):
        out["cmakeCacheCleanup"] = cmake_cleanup
    return out


def unmount_child(store: Path, name: str, force_unmount: bool = False) -> dict[str, Any]:
    m = load_manifest(store)
    ch = (m.get("children") or {}).get(name)
    if not ch:
        raise VhdxError(f"Child not found: {name}", exit_code=20, code="CHILD_NOT_FOUND")
    dismounted = unmount_vhdx(ch["vhdx"], ch.get("mount"), force=force_unmount)
    ch["mount"] = None
    _record_child_size(ch, "unmount")
    save_manifest(store, m)
    return {"ok": True, "name": name, "dismounted": dismounted}


def switch_child(
    store: Path,
    name: str,
    mount: str,
    create: bool = False,
    note: str = "",
    block_size_mb: int = DEFAULT_CHILD_BLOCK_SIZE_MB,
    force_unmount: bool = False,
    stale_cmake_relpaths: tuple[str, ...] = (),
) -> dict[str, Any]:
    if not NAME_RE.match(name):
        raise VhdxError(f"Invalid child name: {name}", exit_code=64, code="INVALID_NAME")
    m = load_manifest(store)
    if m.get("pendingDaily"):
        raise VhdxError("Cannot switch child while daily update is in progress", exit_code=21, code="DAILY_IN_PROGRESS")

    target_norm = norm_mount(mount)
    unmounted_prev: list[str] = []
    for other_name, meta in (m.get("children") or {}).items():
        if other_name == name:
            continue
        if meta.get("mount") and norm_mount(meta["mount"]) == target_norm:
            unmount_vhdx(meta["vhdx"], meta["mount"], force=force_unmount)
            meta["mount"] = None
            _record_child_size(meta, "switch-unmount", note=f"to:{name}")
            unmounted_prev.append(other_name)
    if unmounted_prev:
        save_manifest(store, m)

    if name not in (m.get("children") or {}):
        if not create:
            raise VhdxError(f"Child not found: {name} (pass --create to create it)", exit_code=20, code="CHILD_NOT_FOUND")
        created = create_child(store, name, mount, note, block_size_mb, stale_cmake_relpaths)
        return {"ok": True, "switchedTo": name, "created": True, "unmountedPrevious": unmounted_prev, **created}

    ch = m["children"][name]
    if ch.get("mount") and norm_mount(ch["mount"]) == target_norm:
        cmake_cleanup = _clean_stale_cmake_cache(ch["mount"], stale_cmake_relpaths)
        out: dict[str, Any] = {
            "ok": True,
            "switchedTo": name,
            "created": False,
            "alreadyMounted": True,
            "mount": ch["mount"],
            "unmountedPrevious": unmounted_prev,
        }
        if cmake_cleanup.get("cleaned"):
            out["cmakeCacheCleanup"] = cmake_cleanup
        return out
    if ch.get("mount"):
        unmount_vhdx(ch["vhdx"], ch["mount"], force=force_unmount)
        ch["mount"] = None
    mounted_at = mount_vhdx(ch["vhdx"], mount)
    cmake_cleanup = _clean_stale_cmake_cache(mounted_at, stale_cmake_relpaths)
    ch["mount"] = mounted_at
    _record_child_size(ch, "switch-mount", note=mounted_at)
    save_manifest(store, m)
    out = {
        "ok": True,
        "switchedTo": name,
        "created": False,
        "alreadyMounted": False,
        "mount": mounted_at,
        "unmountedPrevious": unmounted_prev,
    }
    if cmake_cleanup.get("cleaned"):
        out["cmakeCacheCleanup"] = cmake_cleanup
    return out


def destroy_child(store: Path, name: str, force_unmount: bool = False) -> dict[str, Any]:
    with _store_lock(store):
        m = load_manifest(store)
        ch = (m.get("children") or {}).get(name)
        if not ch:
            raise VhdxError(f"Child not found: {name}", exit_code=20, code="CHILD_NOT_FOUND")
        unmount_vhdx(ch["vhdx"], ch.get("mount"), force=force_unmount)
        size_before_mb = _vhdx_size_mb(ch["vhdx"]) if os.path.exists(ch["vhdx"]) else None
        if os.path.exists(ch["vhdx"]):
            set_readonly(ch["vhdx"], False)
            os.unlink(ch["vhdx"])
        del m["children"][name]
        save_manifest(store, m)
        return {
            "ok": True,
            "name": name,
            "destroyed": ch["vhdx"],
            "sizeBeforeGB": round(size_before_mb / 1024.0, 4) if size_before_mb is not None else None,
        }


def update_base_meta(
    store: Path,
    branch: str | None = None,
    match_patterns: Sequence[str] | None = None,
    label: str | None = None,
    tags: Sequence[str] | None = None,
    note: str | None = None,
) -> dict[str, Any]:
    m = load_manifest(store)
    if branch is not None:
        m["branch"] = str(branch).strip()
    if match_patterns is not None:
        m["matchPatterns"] = _normalize_patterns(match_patterns)
    if label is not None:
        m["label"] = str(label).strip()
    if tags is not None:
        m["tags"] = _normalize_tags(tags)
    if note is not None:
        m["note"] = str(note).strip()
    save_manifest(store, m)
    return {
        "ok": True,
        "baseKey": store.name,
        "label": str(m.get("label") or ""),
        "tags": list(m.get("tags") or []),
        "note": str(m.get("note") or ""),
        "branch": m.get("branch") or "",
        "matchPatterns": list(m.get("matchPatterns") or []),
    }


def rename_base(store: Path, new_base_key: str) -> dict[str, Any]:
    _require_windows()
    if not NAME_RE.match(new_base_key):
        raise VhdxError(f"Invalid base key: {new_base_key}", exit_code=64, code="INVALID_NAME")
    old_store = Path(os.path.abspath(str(store)))
    new_store = old_store.parent / new_base_key
    if os.path.normcase(str(old_store)) == os.path.normcase(str(new_store)):
        m = load_manifest(old_store)
        return {
            "ok": True,
            "oldBaseKey": old_store.name,
            "newBaseKey": new_base_key,
            "oldStoreDir": str(old_store),
            "newStoreDir": str(new_store),
            "children": [
                {"name": cname, "vhdx": ch.get("vhdx"), "mount": ch.get("mount")}
                for cname, ch in (m.get("children") or {}).items()
            ],
        }
    if new_store.exists():
        raise VhdxError(f"Target base directory already exists: {new_store}", exit_code=21, code="BASE_EXISTS")

    m = load_manifest(old_store)
    if m.get("pendingDaily"):
        raise VhdxError("Cannot rename base while daily update is in progress", exit_code=21, code="DAILY_IN_PROGRESS")

    children = m.get("children") or {}
    prev_mounts: dict[str, str | None] = {cname: ch.get("mount") for cname, ch in children.items()}

    # 1. Unmount all children + base + daily chain
    for ch in children.values():
        if ch.get("vhdx"):
            unmount_vhdx(ch["vhdx"], ch.get("mount"), force=True)
    for p in list(m.get("dailyChain") or []) + [m.get("base") or ""]:
        if p and os.path.exists(p):
            unmount_vhdx(p, force=True)

    old_prefix = os.path.normcase(str(old_store)).rstrip("\\/") + os.sep

    def _rewrite(p: str) -> str:
        if not p:
            return p
        abs_p = os.path.abspath(p)
        if os.path.normcase(abs_p).startswith(old_prefix):
            return str(new_store / abs_p[len(old_prefix):])
        return p

    # 2. Rename directory on same volume (instant metadata operation)
    os.rename(old_store, new_store)

    # 3. Rewrite manifest paths and reparent VHDX internal ParentFilePath pointers
    m["base"] = _rewrite(str(m.get("base") or ""))
    new_chain = [_rewrite(str(p)) for p in (m.get("dailyChain") or [])]
    m["dailyChain"] = new_chain
    m["head"] = _rewrite(str(m.get("head") or m["base"]))

    prev_parent = m["base"]
    for chain_p in new_chain:
        reparent_vhdx(chain_p, prev_parent)
        prev_parent = chain_p

    out_children: list[dict[str, Any]] = []
    for cname, ch in children.items():
        ch["vhdx"] = _rewrite(str(ch.get("vhdx") or ""))
        ch["parent"] = _rewrite(str(ch.get("parent") or m["head"]))
        reparent_vhdx(ch["vhdx"], ch["parent"])
        out_children.append({"name": cname, "vhdx": ch["vhdx"], "mount": ch.get("mount")})

    save_manifest(new_store, m)

    # 4. Remount all children that were previously mounted
    remounted: list[dict[str, Any]] = []
    for cname, ch in children.items():
        mp = prev_mounts.get(cname)
        mounted_at = None
        if mp:
            mounted_at = mount_vhdx(ch["vhdx"], mp)
            ch["mount"] = mounted_at
        remounted.append({"name": cname, "vhdx": ch["vhdx"], "mount": mounted_at})
    save_manifest(new_store, m)

    return {
        "ok": True,
        "oldBaseKey": old_store.name,
        "newBaseKey": new_base_key,
        "oldStoreDir": str(old_store),
        "newStoreDir": str(new_store),
        "children": remounted,
    }


def delete_base(store: Path) -> dict[str, Any]:
    m = load_manifest(store)
    if m.get("pendingDaily"):
        raise VhdxError("隐藏母盘正在维护中，暂不可删除", exit_code=21, code="DAILY_IN_PROGRESS")
    children = m.get("children") or {}
    if children:
        names = ", ".join(sorted(children.keys()))
        raise VhdxError(f"仍有 {len(children)} 个活跃子盘依赖该母盘（{names}），请先卸载或销毁所有子盘后再删除", exit_code=21, code="BASE_HAS_CHILDREN")
    to_remove = [m.get("base") or ""] + list(m.get("dailyChain") or [])
    for p in to_remove:
        if p and os.path.exists(p):
            if os.name == "nt":
                try:
                    unmount_vhdx(p, force=True)
                except Exception:
                    pass
            set_readonly(p, False)
            os.unlink(p)
    mp = manifest_path(store)
    if mp.exists():
        set_readonly(str(mp), False)
        mp.unlink()
    try:
        shutil.rmtree(store)
    except OSError:
        pass
    return {"ok": True, "deletedStore": str(store), "baseKey": store.name}


def detach_child_to_physical(
    store: Path,
    child_name: str,
    target_dir: str,
    *,
    progress_cb: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    m = load_manifest(store)
    ch = (m.get("children") or {}).get(child_name)
    if not ch:
        raise VhdxError(f"Child not found: {child_name}", exit_code=20, code="CHILD_NOT_FOUND")
    _require_windows()
    target = Path(os.path.abspath(target_dir))
    staging = target.parent / f"{target.name}-physical-staging"
    if staging.exists():
        shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True, exist_ok=True)
    src_mount = str(ch.get("mount") or str(target))
    if not os.path.isdir(src_mount):
        raise VhdxError(f"子盘挂载目录不可访问：{src_mount}", exit_code=20, code="MOUNT_MISSING")
    t0 = time.monotonic()
    completed = False
    try:
        _run_robocopy_monitored(
            src_mount,
            str(staging),
            label=f"导出 VHDX 子盘 {child_name} 到物理目录",
            progress_cb=progress_cb,
            cancel_event=cancel_event,
        )
        if not any(staging.iterdir()):
            raise VhdxError("导出后的物理目录为空，已中止切换", exit_code=30, code="STAGING_EMPTY")
        completed = True
    finally:
        if not completed and staging.exists():
            shutil.rmtree(staging, ignore_errors=True)

    destroy_child(store, child_name, force_unmount=True)
    if os.path.lexists(target):
        try:
            target.rmdir()
        except OSError:
            pass
    os.replace(staging, target)
    return {
        "ok": True,
        "child": child_name,
        "targetDir": str(target),
        "elapsedSec": round(time.monotonic() - t0, 1),
    }


def reset_child(
    store: Path,
    name: str,
    mount: str | None = None,
    block_size_mb: int = DEFAULT_CHILD_BLOCK_SIZE_MB,
    force_unmount: bool = False,
    stale_cmake_relpaths: tuple[str, ...] = (),
) -> dict[str, Any]:
    with _store_lock(store):
        m = load_manifest(store)
        if m.get("pendingDaily"):
            raise VhdxError("Cannot reset child while daily update is in progress", exit_code=21, code="DAILY_IN_PROGRESS")
        ch = (m.get("children") or {}).get(name)
        if not ch:
            raise VhdxError(f"Child not found: {name}", exit_code=20, code="CHILD_NOT_FOUND")
        mount_spec = mount or ch.get("mount")
        note = ch.get("note", "")
        t0 = time.monotonic()
        unmount_vhdx(ch["vhdx"], ch.get("mount"), force=force_unmount)
        size_before_mb = _vhdx_size_mb(ch["vhdx"]) if os.path.exists(ch["vhdx"]) else None
        if os.path.exists(ch["vhdx"]):
            set_readonly(ch["vhdx"], False)
            os.unlink(ch["vhdx"])
        del m["children"][name]
        save_manifest(store, m)
        res = create_child(store, name, mount_spec, note, block_size_mb, stale_cmake_relpaths)
        res["elapsedMs"] = round((time.monotonic() - t0) * 1000.0, 1)
        res["sizeBeforeGB"] = round(size_before_mb / 1024.0, 4) if size_before_mb is not None else None
        return res


def compact_chain(store: Path) -> dict[str, Any]:
    with _store_lock(store):
        m = load_manifest(store)
        if m.get("children"):
            raise VhdxError(
                f"Cannot compact chain while active children exist: {list(m['children'].keys())}",
                exit_code=21,
                code="ACTIVE_CHILDREN",
            )
        if m.get("pendingDaily"):
            raise VhdxError("Cannot compact chain while daily update is in progress", exit_code=21, code="DAILY_IN_PROGRESS")

        chain: list[str] = list(m.get("dailyChain") or [])
        base = m["base"]
        if not chain:
            return {"ok": True, "alreadyCompact": True, "mergedLayers": [], "head": base}

        t0 = time.monotonic()
        merged: list[str] = []
        for idx in range(len(chain) - 1, -1, -1):
            layer = chain[idx]
            parent = chain[idx - 1] if idx > 0 else base
            unmount_vhdx(layer, force=True)
            unmount_vhdx(parent, force=True)
            set_readonly(layer, False)
            set_readonly(parent, False)
            run_diskpart([f'select vdisk file="{layer}"', "merge vdisk depth=1"])
            os.unlink(layer)
            merged.append(layer)

        set_readonly(base, True)
        m["dailyChain"] = []
        m["head"] = base
        save_manifest(store, m)
        return {
            "ok": True,
            "alreadyCompact": False,
            "mergedLayers": merged,
            "head": base,
            "elapsedMs": round((time.monotonic() - t0) * 1000.0, 1),
        }


def daily_begin(
    store: Path,
    mount: str,
    policy: str = "adaptive",
    force_unmount: bool = False,
) -> dict[str, Any]:
    with _store_lock(store):
        m = load_manifest(store)
        if m.get("pendingDaily"):
            raise VhdxError("Daily update already in progress", exit_code=21, code="DAILY_IN_PROGRESS", data={"pendingDaily": m["pendingDaily"]})

        children = list((m.get("children") or {}).keys())
        if not children:
            compacted = None
            if m.get("dailyChain"):
                compacted = compact_chain(store)
                m = load_manifest(store)
            base = m["base"]
            unmount_vhdx(base, force=True)
            set_readonly(base, False)
            mounted_at = mount_vhdx(base, mount)
            m["pendingDaily"] = {
                "mode": "base",
                "vhdx": base,
                "parent": None,
                "mount": mounted_at,
                "stashedChild": None,
                "startedAt": utc_now(),
            }
            save_manifest(store, m)
            return {
                "ok": True,
                "skipped": False,
                "mode": "base",
                "vhdx": base,
                "mount": mounted_at,
                "stashedChild": None,
                "compacted": compacted,
            }

        if policy == "skip":
            return {"ok": True, "skipped": True, "reason": "active_children_present", "children": children}

        target_norm = norm_mount(mount)
        stashed = None
        for cname, cmeta in (m.get("children") or {}).items():
            if cmeta.get("mount") and norm_mount(cmeta["mount"]) == target_norm:
                unmount_vhdx(cmeta["vhdx"], cmeta["mount"], force=force_unmount)
                stashed = {"name": cname, "mount": cmeta["mount"]}
                cmeta["mount"] = None
                break

        parent = m["head"]
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d-%H%M%S")
        daily_vhdx = str(store / f"daily-{stamp}.vhdx")
        suffix = 2
        while os.path.exists(daily_vhdx):
            daily_vhdx = str(store / f"daily-{stamp}-{suffix}.vhdx")
            suffix += 1
        bs = int(m.get("blockSizeMB") or DEFAULT_BASE_BLOCK_SIZE_MB)
        create_differencing(daily_vhdx, parent, block_size_mb=bs)
        try:
            mounted_at = mount_vhdx(daily_vhdx, mount)
        except Exception:
            unmount_vhdx(daily_vhdx, mount, force=True)
            if os.path.exists(daily_vhdx):
                os.unlink(daily_vhdx)
            if stashed and stashed["name"] in m["children"]:
                sc = m["children"][stashed["name"]]
                sc["mount"] = mount_vhdx(sc["vhdx"], stashed["mount"])
            save_manifest(store, m)
            raise

        m["pendingDaily"] = {
            "mode": "daily",
            "vhdx": daily_vhdx,
            "parent": parent,
            "mount": mounted_at,
            "stashedChild": stashed,
            "startedAt": utc_now(),
        }
        save_manifest(store, m)
        return {
            "ok": True,
            "skipped": False,
            "mode": "daily",
            "vhdx": daily_vhdx,
            "mount": mounted_at,
            "stashedChild": stashed,
        }


def squash_unreferenced_daily_layers(store: Path) -> dict[str, Any]:
    """Merge top daily layers that have no child VHDX referencing their target parent.

    Preserves base.vhdx and every layer at or below the highest child-referenced parent
    untouched (+R), while collapsing unreferenced tail daily layers down to depth 1 above
    the highest pinned layer so dailyChain never grows unboundedly when dirty/affinity
    children stay anchored on an older layer.
    """
    with _store_lock(store):
        m = load_manifest(store)
        if m.get("pendingDaily"):
            raise VhdxError("Cannot squash chain while daily update is in progress", exit_code=21, code="DAILY_IN_PROGRESS")
        chain: list[str] = list(m.get("dailyChain") or [])
        base = m["base"]
        if not chain:
            return {"ok": True, "alreadyCompact": True, "mergedLayers": [], "head": base, "chainDepth": 0}
        children = m.get("children") or {}
        if not children:
            res = compact_chain(store)
            res["chainDepth"] = 0
            return res

        base_norm = os.path.normcase(os.path.abspath(base))
        chain_norms = [os.path.normcase(os.path.abspath(p)) for p in chain]
        max_pinned_idx = -1
        for cmeta in children.values():
            cp_raw = str((cmeta or {}).get("parent") or "").strip()
            if not cp_raw:
                return {"ok": True, "alreadyCompact": True, "skipped": "unknown_child_parent", "mergedLayers": [], "head": m["head"], "chainDepth": len(chain)}
            cp = os.path.normcase(os.path.abspath(cp_raw))
            if cp == base_norm:
                continue
            if cp in chain_norms:
                max_pinned_idx = max(max_pinned_idx, chain_norms.index(cp))
            else:
                return {"ok": True, "alreadyCompact": True, "skipped": "external_child_parent", "mergedLayers": [], "head": m["head"], "chainDepth": len(chain)}

        # floor_idx is the lowest dailyChain index that no child depends on, so we may merge into it.
        floor_idx = max_pinned_idx + 1
        if floor_idx >= len(chain) - 1:
            return {"ok": True, "alreadyCompact": True, "mergedLayers": [], "head": m["head"], "chainDepth": len(chain)}

        t0 = time.monotonic()
        merged: list[str] = []
        while len(chain) - 1 > floor_idx:
            layer = chain[-1]
            parent = chain[-2]
            unmount_vhdx(layer, force=True)
            unmount_vhdx(parent, force=True)
            set_readonly(layer, False)
            set_readonly(parent, False)
            run_diskpart([f'select vdisk file="{layer}"', "merge vdisk depth=1"])
            os.unlink(layer)
            set_readonly(parent, True)
            chain.pop()
            merged.append(layer)
            m["dailyChain"] = list(chain)
            m["head"] = chain[-1]
            save_manifest(store, m)

        return {
            "ok": True,
            "alreadyCompact": False,
            "mergedLayers": merged,
            "head": m["head"],
            "chainDepth": len(chain),
            "elapsedMs": round((time.monotonic() - t0) * 1000.0, 1),
        }


def daily_end(store: Path, abort: bool = False, force_unmount: bool = False) -> dict[str, Any]:
    with _store_lock(store):
        m = load_manifest(store)
        pending = m.get("pendingDaily")
        if not pending:
            raise VhdxError("No daily update in progress", exit_code=20, code="NO_DAILY_PENDING")
        mode = pending["mode"]
        vhdx_path = pending["vhdx"]
        stashed = pending.get("stashedChild")
        unmount_vhdx(vhdx_path, pending.get("mount"), force=force_unmount)

        if abort:
            if mode == "daily" and os.path.exists(vhdx_path):
                set_readonly(vhdx_path, False)
                os.unlink(vhdx_path)
            elif mode == "base":
                set_readonly(vhdx_path, True)
        else:
            set_readonly(vhdx_path, True)
            if mode == "daily":
                m.setdefault("dailyChain", []).append(vhdx_path)
                m["head"] = vhdx_path

        restored_child = None
        if stashed and stashed.get("name") in (m.get("children") or {}):
            sc_name = stashed["name"]
            sc_mount = stashed["mount"]
            sc = m["children"][sc_name]
            sc["mount"] = mount_vhdx(sc["vhdx"], sc_mount)
            restored_child = {"name": sc_name, "mount": sc["mount"]}

        m["pendingDaily"] = None
        save_manifest(store, m)

        squashed = None
        if not abort and mode == "daily" and len(m.get("dailyChain") or []) > 1:
            try:
                squashed = squash_unreferenced_daily_layers(store)
                m = load_manifest(store)
            except Exception as exc:
                squashed = {"ok": False, "error": str(exc)}

        out = {
            "ok": True,
            "aborted": bool(abort),
            "mode": mode,
            "vhdx": m["head"] if (not abort and mode == "daily") else vhdx_path,
            "head": m["head"],
            "chainDepth": len(m.get("dailyChain") or []),
            "restoredChild": restored_child,
        }
        if squashed is not None:
            out["squashed"] = squashed
        return out


def reconcile_mounts(store_root: Path | str | Sequence[Path | str]) -> dict[str, Any]:
    """Remount any child VHDXs recorded with a mount path that detached (e.g. after reboot)."""
    roots = _normalize_store_roots(store_root)
    if not roots:
        return {"ok": True, "checkedCount": 0, "remounted": [], "errors": []}
    checked_count = 0
    remounted: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    for base_info in list_bases(roots):
        store = Path(base_info["storeDir"])
        try:
            m = load_manifest(store)
        except Exception as exc:
            errors.append({"store": str(store), "error": str(exc)})
            continue
        children = m.get("children") or {}
        if not children:
            continue
        paths = [c["vhdx"] for c in children.values() if c.get("mount") and c.get("vhdx")]
        if not paths:
            continue
        checked_count += len(paths)
        live = list_live_vhdx(paths)
        for cname, cmeta in children.items():
            target_mount = cmeta.get("mount")
            vhdx_path = cmeta.get("vhdx") or ""
            if not target_mount or not vhdx_path:
                continue
            info = live.get(vhdx_path) or {}
            if not info.get("exists"):
                errors.append({"base": base_info["baseKey"], "child": cname, "error": f"VHDX missing: {vhdx_path}"})
                continue
            if info.get("attached"):
                mapped = {norm_mount(ap) for ap in (info.get("accessPaths") or []) if ap}
                if norm_mount(target_mount) in mapped:
                    continue
            try:
                mounted_at = mount_vhdx(vhdx_path, target_mount)
                remounted.append({"base": base_info["baseKey"], "child": cname, "mount": mounted_at})
            except Exception as exc:
                errors.append({"base": base_info["baseKey"], "child": cname, "mount": target_mount, "error": str(exc)})
    return {"ok": len(errors) == 0, "checkedCount": checked_count, "remounted": remounted, "errors": errors}


def checkpoint_size(store: Path, name: str, stage: str, note: str = "") -> dict[str, Any]:
    m = load_manifest(store)
    ch = (m.get("children") or {}).get(name)
    if not ch:
        raise VhdxError(f"Child not found: {name}", exit_code=20, code="CHILD_NOT_FOUND")
    entry = _record_child_size(ch, stage, note=note)
    save_manifest(store, m)
    return {"ok": True, "name": name, "entry": entry, "sizeHistory": (ch.get("sizeHistory") or [])[-10:]}


# ---- Space Audit (Layer 1 BAT/SectorBitmap + Layer 2 Block-to-File Attribution) ----

def _inspect_vhdx_bat(vhdx_path: str) -> tuple[dict[str, Any], set[int], set[int]]:
    _require_windows()
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    k32.CreateFileW.restype = wintypes.HANDLE
    k32.SetFilePointer.argtypes = [wintypes.HANDLE, wintypes.LONG, ctypes.POINTER(wintypes.LONG), wintypes.DWORD]
    k32.SetFilePointer.restype = wintypes.DWORD
    k32.ReadFile.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
    k32.ReadFile.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL

    h = k32.CreateFileW(vhdx_path, 0x80000000, 0x7, None, 3, 0, None)
    invalid = wintypes.HANDLE(-1).value
    if not h or h == invalid:
        raise VhdxError(f"Failed to open VHDX for read (win32 err={ctypes.get_last_error()}): {vhdx_path}", exit_code=31, code="VHDX_OPEN_FAILED")
    try:
        def pread(offset: int, n: int) -> bytes:
            hi = wintypes.LONG(offset >> 32)
            lo = wintypes.LONG(offset & 0xFFFFFFFF)
            k32.SetFilePointer(h, lo, ctypes.byref(hi), 0)
            buf = ctypes.create_string_buffer(n)
            rn = wintypes.DWORD(0)
            k32.ReadFile(h, buf, n, ctypes.byref(rn), None)
            return buf.raw[: rn.value]

        file_size = os.path.getsize(vhdx_path)
        rt = pread(0x30000, 4096)
        if len(rt) < 16 or rt[:4] != b"regi":
            raise VhdxError(f"Invalid VHDX region table signature: {vhdx_path}", exit_code=31, code="VHDX_FORMAT_INVALID")
        _sig, _cksum, cnt, _res = struct.unpack_from("<4sIII", rt, 0)
        bat_off = bat_len = meta_off = meta_len = 0
        for i in range(cnt):
            g = rt[16 + i * 32 : 32 + i * 32]
            foff, flen, _req = struct.unpack_from("<QII", rt, 32 + i * 32)
            if g == VHDX_BAT_GUID:
                bat_off, bat_len = foff, flen
            elif g == VHDX_META_GUID:
                meta_off, meta_len = foff, flen
        if not bat_len or not meta_len:
            raise VhdxError(f"VHDX missing BAT or Metadata region: {vhdx_path}", exit_code=31, code="VHDX_FORMAT_INVALID")

        mt = pread(meta_off, meta_len)
        _msig, _mres, mcnt = struct.unpack_from("<8sHH", mt, 0)
        block_size = vdisk_size = 0
        for i in range(mcnt):
            g = mt[32 + i * 32 : 48 + i * 32]
            off, _length, _flags, _r = struct.unpack_from("<IIII", mt, 48 + i * 32)
            if g == VHDX_FP_GUID:
                block_size, _fbits = struct.unpack_from("<II", mt, off)
            elif g == VHDX_VDS_GUID:
                (vdisk_size,) = struct.unpack_from("<Q", mt, off)
        if not block_size or not vdisk_size:
            raise VhdxError(f"VHDX missing FileParameters or VirtualDiskSize metadata: {vhdx_path}", exit_code=31, code="VHDX_FORMAT_INVALID")

        chunk_ratio = (1 << 23) * 512 // block_size
        bat = pread(bat_off, bat_len)
        total_pb = (vdisk_size + block_size - 1) // block_size
        max_e = len(bat) // 8

        state_counts: Counter[int] = Counter()
        sb_present = 0
        chunk_to_sb: dict[int, int] = {}
        full_blocks: set[int] = set()
        partial_list: list[tuple[int, int]] = []
        partial_blocks: set[int] = set()

        p_idx = e_idx = 0
        while p_idx < total_pb and e_idx < max_e:
            if (e_idx + 1) % (chunk_ratio + 1) == 0:
                (sb_val,) = struct.unpack_from("<Q", bat, e_idx * 8)
                if (sb_val & 0x7) == 6:
                    sb_present += 1
                    chunk_to_sb[e_idx // (chunk_ratio + 1)] = (sb_val >> 20) << 20
                e_idx += 1
                continue
            (val,) = struct.unpack_from("<Q", bat, e_idx * 8)
            st = val & 0x7
            state_counts[st] += 1
            if st == 6:
                full_blocks.add(p_idx)
            elif st == 7:
                partial_blocks.add(p_idx)
                partial_list.append((p_idx, (val >> 20) << 20))
            p_idx += 1
            e_idx += 1

        bytes_per_block_bm = (block_size // 512) // 8
        sb_cache: dict[int, bytes] = {}
        dirty_sectors_total = 0
        hist_labels = ("<=4KB", "4-64KB", "64-512KB", "512KB-2MB", ">2MB")
        hist_blocks = [0, 0, 0, 0, 0]
        hist_bytes = [0, 0, 0, 0, 0]
        sig_counts: Counter[str] = Counter()

        for p, foff in partial_list:
            c = p // chunk_ratio
            in_c = p % chunk_ratio
            sb_off = chunk_to_sb.get(c)
            if sb_off is None:
                sig_counts["NO_SB"] += 1
                continue
            if c not in sb_cache:
                sb_cache[c] = pread(sb_off, 1024 * 1024)
            bm = sb_cache[c][in_c * bytes_per_block_bm : (in_c + 1) * bytes_per_block_bm]
            bits = sum(b.bit_count() for b in bm)
            dirty_sectors_total += bits
            dirty_bytes = bits * 512
            if dirty_bytes <= 4096:
                hidx = 0
            elif dirty_bytes <= 65536:
                hidx = 1
            elif dirty_bytes <= 524288:
                hidx = 2
            elif dirty_bytes <= 2097152:
                hidx = 3
            else:
                hidx = 4
            hist_blocks[hidx] += 1
            hist_bytes[hidx] += dirty_bytes

            first_sec = None
            for bi, byte in enumerate(bm):
                if byte:
                    for bit in range(8):
                        if byte & (1 << bit):
                            first_sec = bi * 8 + bit
                            break
                    break
            if first_sec is None:
                sig_counts["EMPTY_BM"] += 1
                continue
            sec = pread(foff + first_sec * 512, 1024)
            magic4 = sec[:4]
            if magic4 == b"FILE":
                sig_counts["NTFS_MFT(FILE)"] += 1
            elif magic4 == b"INDX":
                sig_counts["NTFS_DIR_INDEX(INDX)"] += 1
            elif magic4 == b"RCRD":
                sig_counts["NTFS_LOGFILE(RCRD)"] += 1
            elif sec[:512] == b"\x00" * 512:
                sig_counts["ALL_ZERO"] += 1
            elif b"SQLite" in sec or (len(sec) >= 4 and sec[0] in (2, 5, 10, 13) and sec[3] == 0):
                sig_counts["DB_PAGE(SQLite/LMDB)"] += 1
            elif sec[:64] and all(b in (0, 0xFF) for b in sec[:64]):
                sig_counts["BITMAP_OR_SPARSE"] += 1
            else:
                sig_counts["OTHER_FILE_DATA"] += 1

        gib = 1024 ** 3
        full_bytes = len(full_blocks) * block_size
        partial_alloc_bytes = len(partial_blocks) * block_size
        partial_dirty_bytes = dirty_sectors_total * 512
        payload_alloc_bytes = full_bytes + partial_alloc_bytes
        overhead_bytes = max(0, file_size - payload_alloc_bytes)
        amp = round(partial_alloc_bytes / partial_dirty_bytes, 2) if partial_dirty_bytes > 0 else 0.0

        summary = {
            "fileSizeGB": round(file_size / gib, 3),
            "blockSizeMB": round(block_size / (1024 * 1024), 2),
            "virtualDiskGB": round(vdisk_size / gib, 1),
            "batStates": {str(k): v for k, v in sorted(state_counts.items())},
            "sectorBitmapCount": sb_present,
            "fullBlocks": len(full_blocks),
            "fullGB": round(full_bytes / gib, 3),
            "partialBlocks": len(partial_blocks),
            "partialAllocatedGB": round(partial_alloc_bytes / gib, 3),
            "partialTrueDirtyGB": round(partial_dirty_bytes / gib, 3),
            "writeAmplificationRatio": amp,
            "vhdxOverheadGB": round(overhead_bytes / gib, 3),
            "dirtySizeHistogram": {
                hist_labels[i]: {
                    "blocks": hist_blocks[i],
                    "allocatedGB": round((hist_blocks[i] * block_size) / gib, 3),
                    "trueDirtyGB": round(hist_bytes[i] / gib, 3),
                }
                for i in range(5)
            },
            "partialSignatures": {
                k: {"blocks": v, "allocatedGB": round((v * block_size) / gib, 3)}
                for k, v in sig_counts.most_common()
            },
        }
        return summary, full_blocks, partial_blocks
    finally:
        k32.CloseHandle(h)


def _get_vhdx_partition_layout(vhdx_path: str) -> tuple[int, int] | None:
    script = f"""
$img = Get-DiskImage -ImagePath {ps_quote(vhdx_path)} -ErrorAction Stop
if (-not $img.Attached) {{ Write-Output ''; exit 0 }}
$part = Get-Partition -DiskNumber $img.Number | Where-Object {{ $_.Type -eq 'Basic' }} | Select-Object -First 1
if (-not $part) {{ Write-Output ''; exit 0 }}
$vol = $part | Get-Volume -ErrorAction SilentlyContinue
$cluster = if ($vol -and $vol.AllocationUnitSize) {{ [int]$vol.AllocationUnitSize }} else {{ 4096 }}
Write-Output "$($part.Offset)|$cluster"
"""
    try:
        out = run_ps(script, timeout=30).strip().splitlines()
        raw = out[-1].strip() if out else ""
        if not raw or "|" not in raw:
            return None
        off_s, cl_s = raw.split("|", 1)
        return int(off_s), int(cl_s)
    except Exception:
        return None


def _query_disable_last_access() -> dict[str, Any]:
    if os.name != "nt":
        return {"value": None, "enabled": None}
    try:
        proc = subprocess.run(
            ["fsutil", "behavior", "query", "disablelastaccess"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            creationflags=0x08000000,
        )
        raw = (proc.stdout or proc.stderr or "").strip()
        m = re.search(r"DisableLastAccess\s*=\s*(\d+)", raw, re.IGNORECASE)
        val = int(m.group(1)) if m else None
        enabled = val in (0, 2) if val is not None else None
        return {"value": val, "enabled": enabled, "raw": raw}
    except Exception as exc:
        return {"value": None, "enabled": None, "error": str(exc)}


def _attribute_vhdx_blocks(
    vhdx_path: str,
    mount_path: str,
    block_size: int,
    full_set: set[int],
    partial_set: set[int],
    cutoff_ts: float | None,
    top_n: int = 15,
    scan_subtrees: tuple[str, ...] | list[str] | None = None,
    skip_subtrees: tuple[str, ...] | list[str] = (),
) -> dict[str, Any]:
    layout = _get_vhdx_partition_layout(vhdx_path)
    if not layout:
        return {"ok": False, "reason": "VHDX is not attached or Basic partition offset could not be resolved"}
    part_off, cluster_size = layout
    all_alloc = full_set | partial_set
    skip_norm = {s.replace("/", os.sep).strip(os.sep).lower() for s in skip_subtrees if s}

    if scan_subtrees is not None:
        targets = [s.replace("/", os.sep).strip(os.sep) for s in scan_subtrees if s]
    else:
        targets = []
        try:
            for ent in sorted(os.scandir(mount_path), key=lambda e: e.name.lower()):
                if ent.is_dir(follow_symlinks=False):
                    if ent.name.lower() in skip_norm or ent.name.startswith("$"):
                        continue
                    targets.append(ent.name)
        except OSError:
            pass

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateFileW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
        wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE,
    ]
    k32.CreateFileW.restype = wintypes.HANDLE
    k32.DeviceIoControl.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
        ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
    ]
    k32.DeviceIoControl.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    invalid = wintypes.HANDLE(-1).value
    outbuf = ctypes.create_string_buffer(65536)
    ret = wintypes.DWORD(0)

    def file_blocks(fpath: str) -> tuple[set[int], int]:
        h = k32.CreateFileW(fpath, 0x80000000, 0x7, None, 3, 0, None)
        if not h or h == invalid:
            return set(), 0
        try:
            vcn = 0
            blocks: set[int] = set()
            extents = 0
            while True:
                inbuf = struct.pack("<q", vcn)
                ok = k32.DeviceIoControl(
                    h, FSCTL_GET_RETRIEVAL_POINTERS, inbuf, 8,
                    outbuf, len(outbuf), ctypes.byref(ret), None,
                )
                err = ctypes.get_last_error()
                if not ok and err != 234:
                    break
                (cnt,) = struct.unpack_from("<I", outbuf.raw, 0)
                (start_vcn,) = struct.unpack_from("<q", outbuf.raw, 8)
                cur_vcn = start_vcn
                for i in range(cnt):
                    next_vcn, lcn = struct.unpack_from("<qq", outbuf.raw, 16 + i * 16)
                    extents += 1
                    if lcn != -1:
                        b0 = (part_off + lcn * cluster_size) // block_size
                        b1 = (part_off + (lcn + (next_vcn - cur_vcn)) * cluster_size - 1) // block_size
                        for b in range(b0, b1 + 1):
                            if b in all_alloc:
                                blocks.add(b)
                    cur_vcn = next_vcn
                vcn = cur_vcn
                if ok:
                    break
            return blocks, extents
        finally:
            k32.CloseHandle(h)

    t0 = time.monotonic()
    subtrees_out: list[dict[str, Any]] = []
    top_files: list[dict[str, Any]] = []
    claimed: set[int] = set()
    gib = 1024 ** 3
    mib = 1024 ** 2

    for sub in targets:
        if sub.lower() in skip_norm:
            continue
        full_sub = os.path.join(mount_path, sub)
        if not os.path.isdir(full_sub):
            continue
        sub_blks: set[int] = set()
        live_files = 0
        live_bytes = 0
        stack = [full_sub]
        while stack:
            cur = stack.pop()
            try:
                with os.scandir(cur) as it:
                    for ent in it:
                        try:
                            rel_cur = ent.path[len(mount_path):].lstrip("\\/").lower()
                            if ent.is_dir(follow_symlinks=False):
                                if rel_cur in skip_norm:
                                    continue
                                stack.append(ent.path)
                            elif ent.is_file(follow_symlinks=False):
                                st = ent.stat(follow_symlinks=False)
                                if cutoff_ts is not None and st.st_mtime < cutoff_ts and st.st_ctime < cutoff_ts:
                                    continue
                                live_files += 1
                                live_bytes += st.st_size
                                blks, extents = file_blocks(ent.path)
                                if blks:
                                    sub_blks |= blks
                                    if len(blks) >= 2 or st.st_size >= 5 * mib:
                                        rel = ent.path[len(mount_path):].lstrip("\\/")
                                        top_files.append({
                                            "relPath": rel,
                                            "allocatedMB": round((len(blks) * block_size) / mib, 2),
                                            "logicalMB": round(st.st_size / mib, 2),
                                            "extents": extents,
                                            "blocks": len(blks),
                                            "fullBlocks": len(blks & full_set),
                                            "partialBlocks": len(blks & partial_set),
                                        })
                        except OSError:
                            pass
            except OSError:
                pass
        if sub_blks or live_files:
            claimed |= sub_blks
            subtrees_out.append({
                "subtree": sub,
                "liveFiles": live_files,
                "liveLogicalGB": round(live_bytes / gib, 3),
                "blocks": len(sub_blks),
                "allocatedGB": round((len(sub_blks) * block_size) / gib, 3),
                "fullBlocks": len(sub_blks & full_set),
                "partialBlocks": len(sub_blks & partial_set),
            })

    subtrees_out.sort(key=lambda x: -x["blocks"])
    top_files.sort(key=lambda x: (-x["blocks"], -x["logicalMB"]))
    unclaimed = all_alloc - claimed
    return {
        "ok": True,
        "scanSec": round(time.monotonic() - t0, 2),
        "partitionOffset": part_off,
        "clusterSize": cluster_size,
        "skippedSubtrees": list(skip_subtrees),
        "attributedBlocks": len(claimed),
        "attributedGB": round((len(claimed) * block_size) / gib, 3),
        "unattributedBlocks": len(unclaimed),
        "unattributedGB": round((len(unclaimed) * block_size) / gib, 3),
        "unattributedFullBlocks": len(unclaimed & full_set),
        "unattributedPartialBlocks": len(unclaimed & partial_set),
        "subtrees": subtrees_out,
        "topFiles": top_files[: max(1, int(top_n))],
    }


def _build_audit_diagnostics(bat_summary: dict[str, Any]) -> list[dict[str, Any]]:
    diags: list[dict[str, Any]] = []
    la = _query_disable_last_access()
    sigs = bat_summary.get("partialSignatures") or {}
    indx_gb = float((sigs.get("NTFS_DIR_INDEX(INDX)") or {}).get("allocatedGB") or 0.0)
    mft_gb = float((sigs.get("NTFS_MFT(FILE)") or {}).get("allocatedGB") or 0.0)

    if la.get("enabled") is True:
        diags.append({
            "severity": "warn",
            "code": "NTFS_LAST_ACCESS_ENABLED",
            "message": (
                f"Windows NTFS LastAccessTime 更新处于开启状态 (DisableLastAccess={la['value']})；"
                f"只读遍历目录会触发 NTFS 元数据 CoW 写放大（本盘 INDX={indx_gb:.2f} GiB + MFT={mft_gb:.2f} GiB）。"
            ),
            "disableLastAccess": la,
        })
    if float(bat_summary.get("blockSizeMB") or 0) >= 4.0:
        diags.append({
            "severity": "info",
            "code": "LARGE_BLOCK_SIZE",
            "message": f"当前子盘块大小为 {bat_summary['blockSizeMB']} MiB；新建子盘默认已调整为 1 MiB，可将随机小写入放大降至 1/4。",
        })
    if float(bat_summary.get("writeAmplificationRatio") or 0) >= 10.0:
        diags.append({
            "severity": "warn",
            "code": "HIGH_WRITE_AMPLIFICATION",
            "message": (
                f"PARTIAL 块写放大倍数为 {bat_summary['writeAmplificationRatio']}x "
                f"（实际脏数据 {bat_summary['partialTrueDirtyGB']} GiB vs 已分配 {bat_summary['partialAllocatedGB']} GiB）。"
            ),
        })
    return diags


def audit_space(
    vhdx_path: str,
    mount_path: str | None = None,
    since_utc: str | None = None,
    top_n: int = 15,
    skip_file_map: bool = False,
    scan_subtrees: tuple[str, ...] | list[str] | None = None,
    skip_subtrees: tuple[str, ...] | list[str] = (),
) -> dict[str, Any]:
    _require_windows()
    vp = os.path.abspath(vhdx_path)
    if not os.path.isfile(vp):
        raise VhdxError(f"VHDX file not found: {vp}", exit_code=20, code="VHDX_MISSING")
    bat_summary, full_set, partial_set = _inspect_vhdx_bat(vp)
    block_size_bytes = int(round(bat_summary["blockSizeMB"] * 1024 * 1024))
    cutoff_ts = _parse_iso_ts(since_utc)

    if skip_file_map:
        attribution: dict[str, Any] = {"ok": False, "skipped": True, "reason": "--skip-file-map"}
    elif not mount_path or not os.path.isdir(mount_path):
        attribution = {"ok": False, "skipped": True, "reason": "not mounted"}
    else:
        attribution = _attribute_vhdx_blocks(
            vhdx_path=vp,
            mount_path=mount_path,
            block_size=block_size_bytes,
            full_set=full_set,
            partial_set=partial_set,
            cutoff_ts=cutoff_ts,
            top_n=top_n,
            scan_subtrees=scan_subtrees,
            skip_subtrees=skip_subtrees,
        )
    return {
        "ok": True,
        "vhdx": vp,
        "mount": mount_path,
        "sinceUtc": since_utc,
        "batSummary": bat_summary,
        "attribution": attribution,
        "diagnostics": _build_audit_diagnostics(bat_summary),
    }


# ---- CLI ----

def build_parser() -> argparse.ArgumentParser:
    sub_common = argparse.ArgumentParser(add_help=False)
    sub_common.add_argument("--store", default=argparse.SUPPRESS, help="VHDX base store directory")
    sub_common.add_argument("--store-root", action="append", default=argparse.SUPPRESS, help="Root containing multiple base stores (repeatable)")

    parser = argparse.ArgumentParser(prog="toolset.py vhdx", description="Manage generic Windows Differencing VHDX stores.")
    parser.add_argument("--store", default="", help="VHDX base store directory")
    parser.add_argument("--store-root", action="append", default=[], help="Root containing multiple base stores (repeatable)")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("status", parents=[sub_common])
    sub.add_parser("list-bases", parents=[sub_common])
    sub.add_parser("reconcile-mounts", parents=[sub_common])
    sub.add_parser("compact-chain", parents=[sub_common])
    sub.add_parser("delete-base", parents=[sub_common])

    p_meta = sub.add_parser("update-meta", parents=[sub_common])
    p_meta.add_argument("--branch", default=None)
    p_meta.add_argument("--match-pattern", action="append", default=None)

    p_det = sub.add_parser("detach-to-physical", parents=[sub_common])
    p_det.add_argument("--name", required=True)
    p_det.add_argument("--target", required=True)

    p_init = sub.add_parser("init-base", parents=[sub_common])
    p_init.add_argument("--from-dir", required=True)
    p_init.add_argument("--size-gb", type=int, default=1400)
    p_init.add_argument("--block-size-mb", type=int, default=DEFAULT_BASE_BLOCK_SIZE_MB)
    p_init.add_argument("--label", default="FI_VHDX_BASE")
    p_init.add_argument("--branch", default="")
    p_init.add_argument("--match-pattern", action="append", default=[])
    p_init.add_argument("--allow-dirty", action="store_true")
    p_init.add_argument("--dry-run", action="store_true")

    p_create = sub.add_parser("create", parents=[sub_common])
    p_create.add_argument("--name", required=True)
    p_create.add_argument("--mount", default=None)
    p_create.add_argument("--note", default="")
    p_create.add_argument("--block-size-mb", type=int, default=DEFAULT_CHILD_BLOCK_SIZE_MB)

    p_mount = sub.add_parser("mount", parents=[sub_common])
    p_mount.add_argument("--name", required=True)
    p_mount.add_argument("--mount", required=True)

    p_unmount = sub.add_parser("unmount", parents=[sub_common])
    p_unmount.add_argument("--name", required=True)
    p_unmount.add_argument("--force-unmount", action="store_true")

    p_switch = sub.add_parser("switch", parents=[sub_common])
    p_switch.add_argument("--name", required=True)
    p_switch.add_argument("--mount", required=True)
    p_switch.add_argument("--create", action="store_true")
    p_switch.add_argument("--note", default="")
    p_switch.add_argument("--block-size-mb", type=int, default=DEFAULT_CHILD_BLOCK_SIZE_MB)
    p_switch.add_argument("--force-unmount", action="store_true")

    p_destroy = sub.add_parser("destroy", parents=[sub_common])
    p_destroy.add_argument("--name", required=True)
    p_destroy.add_argument("--force-unmount", action="store_true")

    p_reset = sub.add_parser("reset", parents=[sub_common])
    p_reset.add_argument("--name", required=True)
    p_reset.add_argument("--mount", default=None)
    p_reset.add_argument("--block-size-mb", type=int, default=DEFAULT_CHILD_BLOCK_SIZE_MB)
    p_reset.add_argument("--force-unmount", action="store_true")

    p_db = sub.add_parser("daily-begin", parents=[sub_common])
    p_db.add_argument("--mount", required=True)
    p_db.add_argument("--policy", choices=("adaptive", "skip"), default="adaptive")
    p_db.add_argument("--force-unmount", action="store_true")

    p_de = sub.add_parser("daily-end", parents=[sub_common])
    p_de.add_argument("--abort", action="store_true")
    p_de.add_argument("--force-unmount", action="store_true")

    p_cs = sub.add_parser("checkpoint-size", parents=[sub_common])
    p_cs.add_argument("--name", required=True)
    p_cs.add_argument("--stage", required=True)
    p_cs.add_argument("--note", default="")

    p_au = sub.add_parser("audit-space", parents=[sub_common])
    p_au.add_argument("--name", default=None)
    p_au.add_argument("--vhdx", default=None)
    p_au.add_argument("--mount", default=None)
    p_au.add_argument("--since", default=None)
    p_au.add_argument("--top", type=int, default=15)
    p_au.add_argument("--skip-file-map", action="store_true")
    p_au.add_argument("--skip-subtree", action="append", default=[])
    p_au.add_argument("--record-stage", default=None)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        cmd = args.command
        if cmd in ("list-bases", "reconcile-mounts"):
            roots = [str(r) for r in (args.store_root if isinstance(args.store_root, list) else [args.store_root]) if str(r).strip()]
            if not roots:
                raise VhdxError(f"{cmd} requires --store-root", exit_code=64, code="INVALID_ARGS")
            if cmd == "list-bases":
                res: dict[str, Any] = {"ok": True, "storeRoots": roots, "bases": list_bases(roots)}
            else:
                res = reconcile_mounts(roots)
        elif cmd == "audit-space":
            if args.name:
                if not args.store:
                    raise VhdxError("audit-space --name requires --store", exit_code=64, code="INVALID_ARGS")
                store = Path(os.path.abspath(args.store))
                m = load_manifest(store)
                ch = (m.get("children") or {}).get(args.name)
                if not ch:
                    raise VhdxError(f"Child not found: {args.name}", exit_code=20, code="CHILD_NOT_FOUND")
                if args.record_stage:
                    _record_child_size(ch, args.record_stage, note="audit-space")
                    save_manifest(store, m)
                res = audit_space(
                    ch["vhdx"],
                    mount_path=args.mount or ch.get("mount"),
                    since_utc=args.since or ch.get("createdAt"),
                    top_n=args.top,
                    skip_file_map=args.skip_file_map,
                    skip_subtrees=tuple(args.skip_subtree or ()),
                )
                res["name"] = args.name
                res["sizeHistory"] = ch.get("sizeHistory") or []
            elif args.vhdx:
                res = audit_space(
                    args.vhdx,
                    mount_path=args.mount,
                    since_utc=args.since,
                    top_n=args.top,
                    skip_file_map=args.skip_file_map,
                    skip_subtrees=tuple(args.skip_subtree or ()),
                )
            else:
                raise VhdxError("audit-space requires --name or --vhdx", exit_code=64, code="INVALID_ARGS")
        else:
            if not args.store:
                raise VhdxError(f"{cmd} requires --store", exit_code=64, code="INVALID_ARGS")
            store = Path(os.path.abspath(args.store))
            if cmd == "status":
                res = store_status(store)
            elif cmd == "init-base":
                res = init_base(
                    store,
                    args.from_dir,
                    args.size_gb,
                    args.block_size_mb,
                    args.label,
                    args.allow_dirty,
                    args.dry_run,
                    branch=args.branch,
                    match_patterns=args.match_pattern,
                )
            elif cmd == "update-meta":
                res = update_base_meta(store, branch=args.branch, match_patterns=args.match_pattern)
            elif cmd == "delete-base":
                res = delete_base(store)
            elif cmd == "detach-to-physical":
                res = detach_child_to_physical(store, args.name, args.target)
            elif cmd == "create":
                res = create_child(store, args.name, args.mount, args.note, args.block_size_mb)
            elif cmd == "mount":
                res = mount_child(store, args.name, args.mount)
            elif cmd == "unmount":
                res = unmount_child(store, args.name, args.force_unmount)
            elif cmd == "switch":
                res = switch_child(store, args.name, args.mount, args.create, args.note, args.block_size_mb, args.force_unmount)
            elif cmd == "destroy":
                res = destroy_child(store, args.name, args.force_unmount)
            elif cmd == "reset":
                res = reset_child(store, args.name, args.mount, args.block_size_mb, args.force_unmount)
            elif cmd == "daily-begin":
                res = daily_begin(store, args.mount, args.policy, args.force_unmount)
            elif cmd == "daily-end":
                res = daily_end(store, args.abort, args.force_unmount)
            elif cmd == "compact-chain":
                res = compact_chain(store)
            elif cmd == "checkpoint-size":
                res = checkpoint_size(store, args.name, args.stage, args.note)
            else:
                raise VhdxError(f"Unknown command: {cmd}", exit_code=64, code="INVALID_ARGS")
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    except VhdxError as exc:
        print(json.dumps({"ok": False, "error": exc.message, "errorCode": exc.code, **exc.data}, ensure_ascii=False, indent=2), file=sys.stderr)
        return exc.exit_code


if __name__ == "__main__":
    raise SystemExit(main())
