"""Project-aware operations used by the Launcher HTTP/GUI and toolset CLI.

No scheduler in this adapter, no second pool implementation, no arbitrary remote shell. App
launches use the command line configured in settings: it is split into words
before variables are substituted, and script entries go through their host
(cmd.exe / PowerShell / Python) with quoting done here. Long-running tools
retain the existing cancellation protocol and use the same workspace lock as
standalone toolset commands.

Pool state is read only through the pool engine (`status --brief`); the
engine's private state files are never parsed here. Local cards (origin
"local") point at a working copy the user manages: no pool, slot, lease or
hold is involved, and the Launcher never updates or releases them.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import vhdx as vhdx_mod
from .runtime import CANCEL_EVENT, CHILD_ENV, POOL_ENGINE, SVN_WORKCOPY, ToolContext, ToolError, run

TOOL_IDS = {"schedule-run"}
SCHEDULE_TOOLS = {"schedule-run"}
LEASE_TAG = "FiLauncher"
HOLD_PREFIX = "filauncher:"
TASK_HOLD_PREFIX = "filauncher-task:"
PIN_HOLD_PREFIX = "filauncher-pin:"
AGENT_HOLD_PREFIX = "filauncher-agent:"
AGENT_HOLDER_RE = re.compile(r"^[A-Za-z0-9._:-]{1,120}$")


def card_copy_id(project: dict) -> str | None:
    """工程池槽位实例 ID（无论 origin 是 pool 还是历史 copy，只要有 copyId 就透传给池引擎）。"""
    raw = str(project.get("copyId") or "").strip()
    return raw or None


def is_copy(project: dict) -> bool:
    """历史任务副本判定（向后兼容旧 origin='copy' 卡片）。"""
    return project.get("origin") == "copy"


def is_pinned_slot(project: dict) -> bool:
    """是否开启「固定独占槽位」（持久锁保护、不自动收工、跳过定时任务）。"""
    return project.get("pinnedSlot") is True or project.get("origin") == "copy"


def task_hold(project: dict) -> str:
    return TASK_HOLD_PREFIX + project["copyId"]


def pin_hold(project: dict) -> str:
    """固定独占持久锁 ID：统一优先 filauncher-pin:<cardId>，历史 origin=copy 兼容 task_hold。"""
    if project.get("origin") == "copy" and card_copy_id(project):
        return TASK_HOLD_PREFIX + str(project["copyId"])
    return PIN_HOLD_PREFIX + str(project.get("id") or "")


def all_pin_holds(project: dict) -> list[str]:
    """返回该卡片可能持有的所有持久独占锁 ID（含迁移自旧任务副本的 task hold）。"""
    out: list[str] = []
    card_id = str(project.get("id") or "").strip()
    if card_id:
        out.append(PIN_HOLD_PREFIX + card_id)
    cid = card_copy_id(project)
    if cid:
        out.append(TASK_HOLD_PREFIX + cid)
    return out


def has_pin_hold(project: dict, slot: dict) -> bool:
    present = set(hold_ids(slot))
    return any(h in present for h in all_pin_holds(project))


LINK_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def valid_link_name(raw: str) -> bool:
    """硬限制 ASCII 入口目录名：字母/数字/_/-/.，且须以字母或数字开头、不能以点结尾。"""
    trimmed = str(raw or "").strip()
    return 1 <= len(trimmed) <= 120 and not trimmed.endswith(".") and bool(LINK_NAME_RE.match(trimmed))


def card_link_name(project: dict) -> str:
    """卡片在池 work/<name> 下的独立入口名；缺省空串表示由池引擎回退为默认分支名。"""
    explicit = str(project.get("linkName") or "").strip()
    if explicit and valid_link_name(explicit):
        return explicit
    if project.get("customName") is True or card_copy_id(project):
        name = str(project.get("name") or "").strip()
        if name and valid_link_name(name):
            return name
    return ""


def branch_dir_name(raw: str) -> str:
    """与 pool-engine / Rust domain 的 branchDirName 一致：非法路径字符与空白归一为下划线。"""
    return "".join("_" if c in '\\/:*?"<>|' or c.isspace() else c for c in str(raw))



# ---------- link entry vs physical slot ----------
# 池化工程的稳定分支入口 work/<name> 是目录链接（junction）。某些原生引擎在检查文件时
# 会取物理真实路径并与传入路径逐字比对；经链接入口打开时两者前缀不同，可能导致资源路径
# 校验失败。默认改用物理槽位路径打开；勾选「允许使用链接入口」后恢复。


def allow_links(settings: dict) -> bool:
    """是否允许用稳定分支入口（链接）打开工程。默认 False（用物理槽位路径）。"""
    launch = settings.get("launch") or {}
    return isinstance(launch, dict) and launch.get("allowLinks") is True


def open_root(settings: dict, logical: Path, physical: Path) -> Path:
    """池化工程打开时实际使用的根路径：默认物理槽位路径；允许链接时用稳定入口。"""
    return logical if allow_links(settings) else physical


def session_hold(project: dict) -> str:
    """Hold kept while apps opened by the Launcher still use the working copy."""
    return HOLD_PREFIX + project["id"]


def operation_hold(project: dict) -> str:
    """Short-lived hold for one Launcher tool run; always removed in finally."""
    return HOLD_PREFIX + "op:" + project["id"]


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


# ---------- pool engine ----------

def pool_entry(runtime: dict) -> Path:
    """Configured entry, or the engine bundled with this toolset when left empty."""
    configured = str(runtime.get("poolEntry") or "").strip()
    entry = Path(configured) if configured else POOL_ENGINE
    if not entry.is_file():
        hint = "请检查设置里的路径，或清空以使用内置版本" if configured else "内置池引擎缺失，请重新安装 FiLauncher"
        raise ToolError(f"工作副本池入口不存在：{hint}", exit_code=10)
    manifest = entry.parent.parent / "toolset.json"
    try:
        metadata = read_json(manifest)
        tools = {tool["id"]: tool for tool in metadata["tools"]}
        hold_params = {p["name"] for p in tools["hold"]["params"]}
        unhold_params = {p["name"] for p in tools["unhold"]["params"]}
        supported = metadata["id"] == "workingCopyPool" and {"branch", "holdId", "expectedPath"} <= hold_params and {"branch", "holdId", "confirmClosed", "releaseLease"} <= unhold_params
    except (OSError, KeyError, TypeError, ValueError):
        supported = False
    if not supported:
        raise ToolError("工作副本池版本过旧，不支持 hold / unhold，已拒绝修改池", exit_code=21)
    return entry


def pool_run(ctx: ToolContext, settings: dict, pool_root: str, action: str, options: list[str]) -> dict:
    """Run one engine tool against a pool root."""
    runtime = settings["runtime"]
    entry = pool_entry(runtime)
    node = runtime.get("node") or "node"
    with tempfile.TemporaryDirectory(prefix="fi-pool-result-") as temp:
        result_file = Path(temp) / "result.json"
        result = run(ctx, [node, str(entry), action, "--project-root", pool_root, "--result-json", str(result_file), *options],
                     capture=True, allow_fail=True, cancel_via_stdin=action == "claim")
        payload = read_json(result_file) if result_file.exists() else {}
    if result.returncode != 0:
        detail = payload.get("detail") or (result.tail[-1] if result.tail else f"exit={result.returncode}")
        raise ToolError(f"工作副本池 {action} 未完成：{detail}", tail=result.tail, exit_code=result.returncode)
    return payload or {"summary": result.stdout}


def pool_root(project: dict, *, require_branch: bool = True) -> str:
    """Validate a pool target; pool-level queries do not need a branch."""
    root = str(project.get("poolRoot") or "")
    if not root.strip() or (require_branch and not str(project.get("branch") or "").strip()):
        field = "池根目录或分支" if require_branch else "池根目录"
        raise ToolError(f"工程缺少{field}，请检查工程配置", exit_code=10)
    return root


def pool_call(ctx: ToolContext, settings: dict, project: dict, action: str, options: list[str]) -> dict:
    cid = card_copy_id(project)
    copy_args = ["--copy", cid] if cid else []
    return pool_run(ctx, settings, pool_root(project), action, ["--branch", project["branch"], *copy_args, *options])

def pool_status(ctx: ToolContext, settings: dict, root: str, *, reconcile: bool = False) -> dict:
    """Slot view from the engine; `reconcile=True` reconciles out-of-pool disk changes first."""
    if not Path(root).is_dir():
        raise ToolError("池根目录不存在或不可访问", exit_code=20)
    args = ["--brief", "--reconcile"] if reconcile else ["--brief"]
    view = pool_run(ctx, settings, root, "status", args).get("pool")
    if not isinstance(view, dict) or not isinstance(view.get("slots"), list):
        raise ToolError("工作副本池没有返回槽位视图，请更新池引擎", exit_code=21)
    return view

def _match_slot(slots: list[dict], project: dict) -> dict | None:
    copy_id = card_copy_id(project)
    found = [s for s in slots
             if s.get("branch") == project["branch"] and (s.get("copy") or None) == copy_id]
    if len(found) > 1:
        raise ToolError("分支在池中映射不唯一，请先在工程池里处理", exit_code=20)
    return found[0] if found else None

def find_slot(ctx: ToolContext, settings: dict, project: dict) -> dict | None:
    """Slot view currently mounted for the branch, regardless of readiness; None when unmounted."""
    return _match_slot(pool_status(ctx, settings, pool_root(project))["slots"], project)

def hold_ids(slot: dict) -> list[str]:
    return [h["id"] for h in slot.get("holds") or [] if isinstance(h, dict) and h.get("id")]

def check_slot(slot: dict) -> tuple[Path, Path]:
    """(logical, physical) of a ready slot view; raises when it can't be used safely."""
    if slot.get("phase") != "ready" or slot.get("target"):
        raise ToolError("工作副本未就绪：" + (slot.get("blockedReason") or slot.get("phase") or "未知"), exit_code=20)
    if not slot.get("path") or (not slot.get("copy") and not slot.get("link")):
        raise ToolError("池视图缺少槽位目录或分支入口，请更新池引擎", exit_code=20)
    physical = Path(slot["path"]).resolve(strict=True)
    logical = Path(slot["link"]) if slot.get("link") else physical
    if logical.resolve(strict=True) != physical:
        raise ToolError("稳定入口与池槽位不一致，已停止操作", exit_code=20)
    if not (physical / ".svn").exists():
        raise ToolError("不是可用的 SVN 工作副本（缺少 .svn）", exit_code=20)
    return logical, physical

def slot_for(ctx: ToolContext, settings: dict, project: dict) -> tuple[dict, Path, Path]:
    slot = find_slot(ctx, settings, project)
    if slot is None:
        raise ToolError("分支未挂槽", exit_code=20)
    if is_copy(project) and not has_pin_hold(project, slot):
        raise ToolError("任务副本还没有保护或已结束，请勿打开", exit_code=20)
    return (slot, *check_slot(slot))


def pool_svn_root(pool_root: str) -> str:
    """编排层读池根 pool.toml 的 svnRoot（首次检出拼目标分支 URL 用）；读不到返回空。"""
    try:
        with open(Path(pool_root) / "pool.toml", "rb") as handle:
            return str(tomllib.load(handle).get("svnRoot") or "").rstrip("/")
    except (OSError, ValueError):
        return ""


def _run_pool_prepare_hook(
    ctx: ToolContext,
    settings: dict,
    project: dict,
    pool: dict | None,
    view: dict | None,
    slot: dict | None,
    physical: Path,
    *,
    revision: int | None = None,
    workcopy_type: str = "",
) -> None:
    """工作副本准备钩子：池配置了 prepareTool 则调工具；否则调通用 svn-workcopy.mjs。"""
    branch = str(project.get("branch") or "")
    pool_cfg = pool or pool_config_for(settings, project)
    prepare_tool_id = str((pool_cfg or {}).get("prepareTool") or "").strip()
    if prepare_tool_id:
        profile = next((a for a in settings.get("apps", []) if isinstance(a, dict) and a.get("id") == prepare_tool_id), None)
        if not isinstance(profile, dict):
            raise ToolError(f"工程池配置的 prepareTool「{prepare_tool_id}」未在工具列表中注册", exit_code=10)
        label = str(profile.get("label") or prepare_tool_id)
        ctx.progress(f"正在通过 {label} 准备工作副本 {branch}")
        effective_profile = dict(profile)
        if not physical.is_dir():
            parent = physical.parent if physical.parent.is_dir() else Path(standalone_dir(ctx, settings, prepare_tool_id))
            if "{projectRoot}" in str(effective_profile.get("cwd") or "{projectRoot}"):
                effective_profile["cwd"] = str(parent)
        variables = launch_variables(
            settings,
            tool_id=prepare_tool_id,
            project=project,
            pool=pool_cfg,
            view=view,
            slot=slot,
            projectRoot=str(physical),
            physicalPath=str(physical),
            branch=branch,
        )
        literal: dict[str, str] = {"branch": branch}
        if revision is not None:
            literal["revision"] = str(revision)
        if workcopy_type:
            literal["type"] = workcopy_type
        elif variables.get("workcopy.type"):
            literal["type"] = str(variables["workcopy.type"])
        plan = build_step_plan(settings, effective_profile, variables, {"id": prepare_tool_id, "literal": literal})
        run_captured_plan(ctx, plan)
        return

    if not SVN_WORKCOPY.is_file():
        raise ToolError(f"通用 svn 工作副本准备工具入口不存在：{SVN_WORKCOPY}", exit_code=10)
    target_url = str((slot or {}).get("url") or "").strip()
    svn_root = pool_svn_root(pool_root(project))
    node = str((settings.get("runtime") or {}).get("node") or "node")
    argv = [node, str(SVN_WORKCOPY), "prepare", "--project-root", str(physical), "--branch", branch, "--branch-label", branch]
    if target_url:
        argv += ["--url", target_url]
    elif svn_root:
        argv += ["--svn-root", svn_root]
    if revision is not None:
        argv += ["--revision", str(revision)]
    result = run(ctx, argv, capture=True, allow_fail=True, cancel_via_stdin=True)
    if result.returncode != 0:
        detail = result.tail[-1] if result.tail else f"exit={result.returncode}"
        raise ToolError(f"工作副本准备未完成：{detail}", tail=result.tail, exit_code=result.returncode)


def _run_post_mount_hooks(
    ctx: ToolContext,
    settings: dict,
    project: dict,
    pool: dict | None,
    view: dict | None,
    slot: dict | None,
    physical: Path,
) -> list[str]:
    """挂载/更新/切分支后按顺序执行池配置的 postMountTools。"""
    if not physical.is_dir():
        return []
    pool_cfg = pool or pool_config_for(settings, project)
    raw_hooks = (pool_cfg or {}).get("postMountTools") or []
    if not isinstance(raw_hooks, list) or not raw_hooks:
        return []
    summaries: list[str] = []
    for raw_id in raw_hooks:
        hook_id = str(raw_id or "").strip()
        if not hook_id:
            continue
        profile = next((a for a in settings.get("apps", []) if isinstance(a, dict) and a.get("id") == hook_id), None)
        if not isinstance(profile, dict):
            ctx.log(f"[WARN] postMountTools 工具「{hook_id}」未在工具列表中注册，跳过")
            continue
        label = str(profile.get("label") or hook_id)
        ctx.progress(f"正在执行挂载后钩子：{label}")
        try:
            variables = launch_variables(
                settings,
                tool_id=hook_id,
                project=project,
                pool=pool_cfg,
                view=view,
                slot=slot,
                projectRoot=str(physical),
                physicalPath=str(physical),
                branch=str(project.get("branch") or ""),
            )
            plan = build_step_plan(settings, profile, variables, {"id": hook_id})
            run_captured_plan(ctx, plan)
            summaries.append(label)
        except Exception as exc:
            ctx.log(f"[WARN] postMountTools 钩子「{label}」执行失败，已跳过：{exc}")
    return summaries


def _pool_vhdx_config(p_root: str | Path) -> dict | None:
    toml_file = Path(p_root) / "pool.toml"
    if not toml_file.is_file():
        return None
    try:
        data = tomllib.loads(toml_file.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return None
    raw = data.get("vhdx")
    if not isinstance(raw, dict):
        return None
    collected: list[str] = []
    seen: set[str] = set()
    raw_roots = raw.get("storeRoots")
    if isinstance(raw_roots, list):
        for item in raw_roots:
            s = str(item or "").strip()
            if s:
                norm = os.path.normpath(s).rstrip("\\/")
                k = os.path.normcase(norm)
                if k not in seen:
                    seen.add(k)
                    collected.append(norm)
    single = str(raw.get("storeRoot") or "").strip()
    if single:
        norm = os.path.normpath(single).rstrip("\\/")
        k = os.path.normcase(norm)
        if k not in seen:
            seen.add(k)
            collected.append(norm)
    if not collected:
        return None
    store_root = collected[0]
    return {
        "storeRoot": store_root,
        "storeRoots": collected,
        "baseBlockSizeMB": int(raw.get("baseBlockSizeMB") or vhdx_mod.DEFAULT_BASE_BLOCK_SIZE_MB),
        "childBlockSizeMB": int(raw.get("childBlockSizeMB") or vhdx_mod.DEFAULT_CHILD_BLOCK_SIZE_MB),
        "defaultBaseSizeGB": int(raw.get("defaultBaseSizeGB") or 1400),
        "maintRoot": os.path.normpath(str(raw.get("maintRoot") or os.path.join(store_root, ".maint"))),
    }


def _vhdx_base_store(
    vhdx_cfg: dict | None,
    branch: str,
    link_name: str = "",
    *,
    allow_pattern: bool = False,
) -> tuple[str, Path] | tuple[None, None]:
    if not vhdx_cfg:
        return None, None
    store_roots = [Path(r) for r in (vhdx_cfg.get("storeRoots") or [vhdx_cfg["storeRoot"]]) if r]
    existing_roots = [r for r in store_roots if r.is_dir()]
    if not existing_roots:
        return None, None

    candidates: list[str] = []
    for raw in (branch, link_name):
        cleaned = branch_dir_name(str(raw or "").strip()) if str(raw or "").strip() else ""
        if cleaned and cleaned not in candidates:
            candidates.append(cleaned)

    # Tier 1a: exact directory key match
    for store_root in existing_roots:
        for key in candidates:
            cand = store_root / key
            if (cand / vhdx_mod.MANIFEST_NAME).is_file():
                try:
                    m = vhdx_mod.load_manifest(cand)
                    if m.get("base") and os.path.exists(str(m["base"])):
                        return key, cand
                except vhdx_mod.VhdxError:
                    continue

    # Tier 1b: exact manifest["branch"] match
    branch_clean = str(branch or "").strip()
    if branch_clean:
        branch_norm = branch_dir_name(branch_clean)
        for store_root in existing_roots:
            for cand in sorted(store_root.iterdir(), key=lambda p: p.name.lower()):
                if not cand.is_dir() or cand.name.startswith("."):
                    continue
                if not (cand / vhdx_mod.MANIFEST_NAME).is_file():
                    continue
                try:
                    m = vhdx_mod.load_manifest(cand)
                except vhdx_mod.VhdxError:
                    continue
                m_branch = str(m.get("branch") or "").strip()
                if not m_branch:
                    continue
                if (m_branch == branch_clean or branch_dir_name(m_branch) == branch_norm) and m.get("base") and os.path.exists(str(m["base"])):
                    return cand.name, cand

    # Tier 2: affinity matchPatterns (ONLY when explicitly allowed, e.g. new child slot creation)
    if allow_pattern and branch_clean:
        branch_low = branch_clean.lower()
        for store_root in existing_roots:
            for cand in sorted(store_root.iterdir(), key=lambda p: p.name.lower()):
                if not cand.is_dir() or cand.name.startswith("."):
                    continue
                if not (cand / vhdx_mod.MANIFEST_NAME).is_file():
                    continue
                try:
                    m = vhdx_mod.load_manifest(cand)
                except vhdx_mod.VhdxError:
                    continue
                patterns = m.get("matchPatterns") or []
                if not isinstance(patterns, list) or not patterns:
                    continue
                if m.get("base") and os.path.exists(str(m["base"])):
                    for pat in patterns:
                        pat_s = str(pat or "").strip().lower()
                        if pat_s and fnmatch.fnmatchcase(branch_low, pat_s):
                            return cand.name, cand
    return None, None


def _is_path_strictly_under(child: Path, parent: Path) -> bool:
    try:
        rel = os.path.relpath(os.path.abspath(str(child)), os.path.abspath(str(parent)))
    except ValueError:
        return False
    return rel not in (".", "..") and not rel.startswith(".." + os.sep) and not os.path.isabs(rel)


def _vhdx_base_store_by_key(vhdx_cfg: dict | None, base_key: str, store_dir: str = "") -> Path | None:
    if not vhdx_cfg or not base_key:
        return None
    if "/" in base_key or "\\" in base_key or ".." in base_key or base_key.startswith("."):
        return None
    roots = [Path(r) for r in (vhdx_cfg.get("storeRoots") or [vhdx_cfg["storeRoot"]]) if r]
    if store_dir:
        cand = Path(os.path.normpath(store_dir))
        if (
            cand.name == base_key
            and any(_is_path_strictly_under(cand, r) for r in roots)
            and (cand / vhdx_mod.MANIFEST_NAME).is_file()
        ):
            return cand
    for r in roots:
        cand = r / base_key
        if (cand / vhdx_mod.MANIFEST_NAME).is_file():
            return cand
    return None


def _vhdx_root_stats(store_roots: list[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for sr in store_roots:
        p = Path(sr)
        exists = p.is_dir()
        anchor = p if exists else p.parent
        total_gib = free_gib = used_gib = None
        while not anchor.exists() and anchor.parent != anchor:
            anchor = anchor.parent
        if anchor.exists():
            try:
                du = shutil.disk_usage(anchor)
                total_gib = round(du.total / (1024 ** 3), 1)
                free_gib = round(du.free / (1024 ** 3), 1)
                used_gib = round((du.total - du.free) / (1024 ** 3), 1)
            except OSError:
                pass
        out.append({
            "path": sr,
            "exists": exists,
            "totalGiB": total_gib,
            "usedGiB": used_gib,
            "freeGiB": free_gib,
        })
    return out


def _estimate_dir_bytes(path: Path) -> int:
    total = 0
    stack = [str(path)]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                        else:
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def _check_dir_occupants(ctx: ToolContext, target: Path) -> list[dict[str, Any]]:
    if os.name != "nt" or not target.exists():
        return []
    script = POOL_ENGINE.parent / "scripts" / "list-occupants.ps1"
    if not script.is_file():
        return []
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), "-Target", str(target)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            creationflags=0x08000000,
        )
        raw = (proc.stdout or "").strip()
        if not raw:
            return []
        parsed = json.loads(raw)
        if not isinstance(parsed, list):
            return []
        my_pid = os.getpid()
        parent_pid = os.getppid()
        return [
            p for p in parsed
            if isinstance(p, dict) and p.get("pid") not in (my_pid, parent_pid)
        ]
    except Exception:
        return []


def _parse_match_patterns(raw: Any) -> list[str]:
    if isinstance(raw, list):
        items = [str(x or "").strip() for x in raw]
    elif isinstance(raw, str):
        items = [s.strip() for s in re.split(r"[,;\r\n]+", raw)]
    else:
        items = []
    out: list[str] = []
    seen: set[str] = set()
    for it in items:
        if it and it.lower() not in seen:
            seen.add(it.lower())
            out.append(it)
    return out


def _pool_auto_expand_config(root: str | Path) -> dict[str, int]:
    """读取 pool.toml 的 [autoExpand] 段（当前仅需 minBaseFreeGiB 作为建子盘前的母盘所在盘门禁）。"""
    defaults = {"minBaseFreeGiB": 100}
    cfg_path = Path(root) / "pool.toml"
    if not cfg_path.is_file():
        return defaults
    try:
        raw = tomllib.loads(cfg_path.read_text(encoding="utf-8-sig"))
    except (OSError, tomllib.TOMLDecodeError):
        return defaults
    ae = raw.get("autoExpand")
    if not isinstance(ae, dict):
        return defaults
    val = ae.get("minBaseFreeGiB")
    if isinstance(val, int) and not isinstance(val, bool) and 0 <= val <= 10000:
        defaults["minBaseFreeGiB"] = val
    return defaults


def _is_existing_vcs_dir(path_str: str) -> bool:
    if not path_str:
        return False
    p = Path(path_str)
    if not p.is_dir():
        return False
    return (p / ".svn").is_dir() or (p / ".git").exists()


def _slot_is_ephemeral_clean(ctx: ToolContext, slot: dict, occupied_slot_ids: set[str]) -> bool:
    slot_id = str(slot.get("id") or "")
    if not slot_id or slot_id in occupied_slot_ids:
        return False
    if hold_ids(slot):
        return False
    if lease_active(slot.get("lease")):
        return False
    if slot.get("phase") != "ready" or slot.get("state") not in ("idle", None):
        return False
    path_str = str(slot.get("path") or "")
    if not path_str or not Path(path_str).is_dir():
        return True
    dirty = status_dirty(ctx, Path(path_str))
    return dirty is False


def vhdx_reconcile_mounts(ctx: ToolContext, settings: dict) -> dict:
    checked_count = 0
    remounted: list[dict] = []
    errors: list[dict] = []
    if os.name != "nt":
        return {"summary": "非 Windows 平台跳过 VHDX 重挂", "checkedCount": 0, "remounted": [], "errors": []}
    roots: list[str] = []
    seen_roots: set[str] = set()
    for pool in settings.get("pools") or []:
        p_root = str(pool.get("root") or "").strip()
        if not p_root:
            continue
        vhdx_cfg = _pool_vhdx_config(p_root)
        if not vhdx_cfg:
            continue
        for sr in vhdx_cfg.get("storeRoots") or [vhdx_cfg["storeRoot"]]:
            sr_key = os.path.normcase(sr)
            if sr_key not in seen_roots:
                seen_roots.add(sr_key)
                roots.append(sr)
    if roots:
        try:
            res = vhdx_mod.reconcile_mounts(roots)
            checked_count = int(res.get("checkedCount") or 0)
            remounted.extend(res.get("remounted") or [])
            errors.extend(res.get("errors") or [])
        except Exception as exc:
            errors.append({"storeRoots": roots, "error": str(exc)})
    summary = (
        f"VHDX 自动重挂完成：检查 {checked_count} 个子盘，恢复 {len(remounted)} 个"
        + (f"，错误 {len(errors)} 个" if errors else "")
    )
    return {"summary": summary, "checkedCount": checked_count, "remounted": remounted, "errors": errors}


def vhdx_slot_reset(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    slot_id = str(request.get("slot") or "").strip()
    if not p_root or not slot_id:
        raise ToolError("缺少 poolRoot 或 slot", exit_code=64)
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    view = pool_status(ctx, settings, p_root)
    slot = next((s for s in view.get("slots") or [] if s.get("id") == slot_id), None)
    if not slot:
        raise ToolError(f"槽位 {slot_id} 不存在", exit_code=20)
    ignore_hold_id = str(request.get("ignoreHoldId") or "").strip()
    blocking_holds = [
        h for h in hold_ids(slot)
        if not (ignore_hold_id.startswith("filauncher-agent:") and h == ignore_hold_id)
    ]
    if blocking_holds or lease_active(slot.get("lease")) or slot.get("state") in ("switching", "retiring", "interrupted"):
        raise ToolError(f"槽位 {slot_id} 当前被占用或受保护，无法重置子盘", exit_code=21)
    vmeta = slot.get("vhdx")
    if not isinstance(vmeta, dict):
        raise ToolError(f"槽位 {slot_id} 不是 VHDX 子盘槽位", exit_code=64)
    base_store = _vhdx_base_store_by_key(vhdx_cfg, str(vmeta.get("base") or ""))
    if not base_store:
        raise ToolError(f"找不到隐藏母盘 {vmeta.get('base')}", exit_code=20)
    prev_bs = int(vmeta.get("blockSizeMB") or vhdx_cfg["childBlockSizeMB"])
    req_bs = request.get("blockSizeMB")
    child_bs = int(req_bs) if req_bs is not None else prev_bs
    if child_bs < 1 or child_bs > 256 or (child_bs & (child_bs - 1)) != 0:
        raise ToolError(f"子盘块大小不合法：{child_bs}（应为 1..256 的 2 的幂）", exit_code=64)
    try:
        res = vhdx_mod.reset_child(
            base_store,
            str(vmeta.get("child") or slot_id),
            mount=str(slot.get("path") or ""),
            block_size_mb=child_bs,
        )
    except vhdx_mod.VhdxError as exc:
        raise ToolError(exc.message, exit_code=exc.exit_code or 30, code=exc.code) from exc
    if child_bs != prev_bs:
        pool_run(ctx, settings, p_root, "slot-bind-vhdx", [
            "--slot", slot_id,
            "--base", str(vmeta.get("base") or ""),
            "--child", str(vmeta.get("child") or slot_id),
            "--vhdx-path", str(res.get("vhdx") or vmeta.get("vhdxPath") or ""),
            "--block-size-mb", str(child_bs),
        ])
    return {
        "summary": f"已重置 VHDX 子盘 {slot_id}（{res.get('createMethod')}，{res.get('elapsedMs')}ms）",
        "slot": slot_id,
        "baseKey": str(vmeta.get("base") or ""),
        "child": str(vmeta.get("child") or slot_id),
        "vhdxPath": str(res.get("vhdx") or vmeta.get("vhdxPath") or ""),
        "sizeBeforeGB": res.get("sizeBeforeGB"),
        "sizeAfterGB": res.get("sizeAfterGB"),
        "createMethod": res.get("createMethod"),
        "degraded": res.get("degraded"),
        "elapsedMs": res.get("elapsedMs"),
        "reset": res,
    }


def vhdx_slot_audit(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    slot_id = str(request.get("slot") or "").strip()
    if not p_root or not slot_id:
        raise ToolError("缺少 poolRoot 或 slot", exit_code=64)
    view = pool_status(ctx, settings, p_root)
    slot = next((s for s in view.get("slots") or [] if s.get("id") == slot_id), None)
    if not slot:
        raise ToolError(f"槽位 {slot_id} 不存在", exit_code=20)
    vmeta = slot.get("vhdx")
    if not isinstance(vmeta, dict):
        raise ToolError(f"槽位 {slot_id} 不是 VHDX 子盘槽位", exit_code=64)
    try:
        audit = vhdx_mod.audit_space(
            str(vmeta.get("vhdxPath") or ""),
            mount_path=str(slot.get("path") or ""),
            top_n=int(request.get("top") or 15),
            skip_file_map=bool(request.get("skipFileMap", True)),
        )
    except vhdx_mod.VhdxError as exc:
        raise ToolError(exc.message, exit_code=exc.exit_code or 30, code=exc.code) from exc
    size_before_gb = (audit.get("batSummary") or {}).get("fileSizeGB") if isinstance(audit, dict) else None
    return {
        "summary": f"完成 {slot_id} VHDX 空间审计（{size_before_gb} GiB）",
        "slot": slot_id,
        "baseKey": str(vmeta.get("base") or ""),
        "child": str(vmeta.get("child") or slot_id),
        "vhdxPath": str(vmeta.get("vhdxPath") or ""),
        "sizeBeforeGB": size_before_gb,
        "audit": audit,
    }


def vhdx_base_list(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    vhdx_cfg = _pool_vhdx_config(p_root) if p_root else None
    if not vhdx_cfg:
        return {"summary": "该工程池未启用 [vhdx]", "config": None, "roots": [], "bases": [], "nextBaseKey": "b01"}
    store_roots = vhdx_cfg.get("storeRoots") or [vhdx_cfg["storeRoot"]]
    bases = vhdx_mod.list_bases(store_roots)
    roots = _vhdx_root_stats(store_roots)
    return {
        "summary": f"共 {len(bases)} 个隐藏母盘",
        "config": vhdx_cfg,
        "roots": roots,
        "bases": bases,
        "nextBaseKey": vhdx_mod.next_base_key(store_roots),
    }


def vhdx_base_update_meta(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    base_key = str(request.get("baseKey") or "").strip()
    store_dir = str(request.get("storeDir") or "").strip()
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    base_store = _vhdx_base_store_by_key(vhdx_cfg, base_key, store_dir)
    if not base_store:
        raise ToolError(f"隐藏母盘不存在：{base_key}", exit_code=20)
    branch = request.get("branch")
    patterns = _parse_match_patterns(request.get("matchPatterns")) if "matchPatterns" in request else None
    display_label = request.get("label")
    tags = _parse_match_patterns(request.get("tags")) if "tags" in request else None
    note = request.get("note")
    try:
        res = vhdx_mod.update_base_meta(
            base_store,
            branch=str(branch).strip() if branch is not None else None,
            match_patterns=patterns,
            label=str(display_label).strip() if display_label is not None else None,
            tags=tags,
            note=str(note).strip() if note is not None else None,
        )
    except vhdx_mod.VhdxError as exc:
        raise ToolError(exc.message, exit_code=exc.exit_code or 30, code=exc.code) from exc
    shown = res.get("label") or base_key
    return {"summary": f"已更新母盘 {shown}（{base_key}）信息与路由规则（branch={res['branch'] or '无'}，亲缘 {len(res['matchPatterns'])} 条）", "meta": res}


def vhdx_base_delete(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    base_key = str(request.get("baseKey") or "").strip()
    store_dir = str(request.get("storeDir") or "").strip()
    confirm = str(request.get("confirmBaseKey") or "").strip()
    if not base_key or confirm != base_key:
        raise ToolError(f"二次确认未通过：请输入准确的母盘名称 {base_key}", exit_code=64)
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    base_store = _vhdx_base_store_by_key(vhdx_cfg, base_key, store_dir)
    if not base_store:
        raise ToolError(f"隐藏母盘不存在：{base_key}", exit_code=20)
    view = pool_status(ctx, settings, p_root)
    bound_slots = [
        str(s["id"])
        for s in (list(view.get("slots") or []) + list(view.get("retired") or []))
        if isinstance(s.get("vhdx"), dict) and s["vhdx"].get("base") == base_key
    ]
    if bound_slots:
        raise ToolError(f"仍有槽位绑定在母盘 {base_key} 上（{', '.join(bound_slots)}），禁止删除", exit_code=21)
    try:
        res = vhdx_mod.delete_base(base_store)
    except vhdx_mod.VhdxError as exc:
        raise ToolError(exc.message, exit_code=exc.exit_code or 30, code=exc.code) from exc
    return {"summary": f"已删除隐藏母盘 {base_key}", "deleted": res}


def vhdx_child_destroy(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    base_key = str(request.get("baseKey") or "").strip()
    store_dir = str(request.get("storeDir") or "").strip()
    child_name = str(request.get("child") or "").strip()
    confirm = str(request.get("confirmChild") or "").strip()
    if not child_name or confirm != child_name:
        raise ToolError(f"二次确认未通过：请输入准确的子盘名称 {child_name}", exit_code=64)
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    base_store = _vhdx_base_store_by_key(vhdx_cfg, base_key, store_dir)
    if not base_store:
        raise ToolError(f"隐藏母盘不存在：{base_key}", exit_code=20)
    view = pool_status(ctx, settings, p_root)
    for s in list(view.get("slots") or []) + list(view.get("retired") or []):
        vm = s.get("vhdx")
        if isinstance(vm, dict) and vm.get("base") == base_key and vm.get("child") == child_name:
            raise ToolError(f"子盘 {child_name} 正绑定到池槽位 {s.get('id')}，请通过槽位管理转回物理目录或清理", exit_code=21)
    m = vhdx_mod.load_manifest(base_store)
    ch = (m.get("children") or {}).get(child_name)
    mount_path = str(ch.get("mount") or "") if isinstance(ch, dict) else ""
    try:
        res = vhdx_mod.destroy_child(base_store, child_name, force_unmount=True)
    except vhdx_mod.VhdxError as exc:
        raise ToolError(exc.message, exit_code=exc.exit_code or 30, code=exc.code) from exc
    if mount_path and os.path.lexists(mount_path):
        try:
            Path(mount_path).rmdir()
        except OSError:
            pass
    return {"summary": f"已卸载并销毁外部子盘 {base_key}/{child_name}", "destroyed": res}


def vhdx_base_compact(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    base_key = str(request.get("baseKey") or "").strip()
    store_dir = str(request.get("storeDir") or "").strip()
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    base_store = _vhdx_base_store_by_key(vhdx_cfg, base_key, store_dir)
    if not base_store:
        raise ToolError(f"隐藏母盘不存在：{base_key}", exit_code=20)
    try:
        res = vhdx_mod.compact_chain(base_store)
    except vhdx_mod.VhdxError as exc:
        raise ToolError(exc.message, exit_code=exc.exit_code or 30, code=exc.code) from exc
    return {"summary": f"隐藏母盘 {base_key} 增量链合并完成", "compact": res}


def vhdx_convert_slot(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    slot_id = str(request.get("slot") or "").strip()
    if not p_root or not slot_id:
        raise ToolError("缺少 poolRoot 或 slot", exit_code=64)
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    view = pool_status(ctx, settings, p_root)
    slot = next((s for s in view.get("slots") or [] if s.get("id") == slot_id), None)
    if not slot:
        raise ToolError(f"槽位 {slot_id} 不存在", exit_code=20)
    if slot.get("vhdx"):
        raise ToolError(f"槽位 {slot_id} 已经是差分 VHDX 子盘（坚持扁平两层模型，不允许子盘再转母盘）", exit_code=21)
    if slot.get("phase") != "ready":
        raise ToolError(f"槽位 {slot_id} 未就绪（phase={slot.get('phase')}），暂不可转换", exit_code=21)
    if hold_ids(slot) or lease_active(slot.get("lease")) or slot.get("state") in ("switching", "retiring", "interrupted"):
        raise ToolError(f"槽位 {slot_id} 当前被占用或受保护，无法转换", exit_code=21)
    slot_path_str = str(slot.get("path") or "").strip()
    slot_path = Path(slot_path_str)
    if not slot_path.is_dir():
        raise ToolError(f"槽位物理目录不存在：{slot_path_str}", exit_code=20)

    occupants = _check_dir_occupants(ctx, slot_path)
    if occupants:
        desc = "、".join(f"{o.get('name')}({o.get('pid')})" for o in occupants[:5])
        raise ToolError(f"槽位目录正在被以下进程占用：{desc}，请先关闭后再转换", exit_code=21)

    existing_base_key = str(request.get("existingBaseKey") or "").strip()
    child_bs = int(request.get("childBlockSizeMB") or vhdx_cfg["childBlockSizeMB"])
    cleanup_backup = request.get("cleanupBackup") is not False
    branch = str(request.get("branch") if request.get("branch") is not None else (slot.get("branch") or "")).strip()
    match_patterns = _parse_match_patterns(request.get("matchPatterns"))
    base_branch = branch

    if existing_base_key:
        base_key = existing_base_key
        base_store = _vhdx_base_store_by_key(vhdx_cfg, base_key, str(request.get("storeDir") or ""))
        if not base_store:
            raise ToolError(f"找不到已有隐藏母盘：{base_key}", exit_code=20)
        try:
            bm = vhdx_mod.load_manifest(base_store)
            base_branch = str(bm.get("branch") or "")
        except vhdx_mod.VhdxError:
            base_branch = ""
    else:
        allowed_roots = [os.path.normpath(r).rstrip("\\/") for r in (vhdx_cfg.get("storeRoots") or [vhdx_cfg["storeRoot"]])]
        base_key = str(request.get("baseKey") or "").strip() or vhdx_mod.next_base_key(allowed_roots)
        if not vhdx_mod.NAME_RE.match(base_key):
            raise ToolError(f"母盘键名不合法：{base_key}（仅限字母/数字/_/-，最长 64 字符）", exit_code=64)
        display_label = str(request.get("label") or "").strip()
        tags = _parse_match_patterns(request.get("tags"))
        note = str(request.get("note") or "").strip()
        target_root_raw = str(request.get("storeRoot") or allowed_roots[0]).strip()
        target_root = os.path.normpath(target_root_raw).rstrip("\\/")
        if not any(os.path.normcase(target_root) == os.path.normcase(r) for r in allowed_roots):
            raise ToolError(f"目标母盘目录不在 pool.toml 的 [vhdx].storeRoots 内：{target_root}", exit_code=64)
        Path(target_root).mkdir(parents=True, exist_ok=True)
        base_store = Path(target_root) / base_key
        if (base_store / "base.vhdx").exists():
            raise ToolError(f"母盘已存在：{base_store / 'base.vhdx'}，如需复用请改选「切为已有母盘子盘」", exit_code=21)
        size_gb = int(request.get("sizeGB") or vhdx_cfg.get("defaultBaseSizeGB") or 1400)
        base_bs = int(request.get("baseBlockSizeMB") or vhdx_cfg["baseBlockSizeMB"])
        allow_dirty = bool(request.get("allowDirty", False))

        ctx.progress(f"正在估算源目录 {slot_path} 体积并检查目标盘 {target_root} 空间…")
        needed_bytes = _estimate_dir_bytes(slot_path)
        reserve_bytes = 50 * (1024 ** 3)
        free_bytes = shutil.disk_usage(target_root).free
        if free_bytes < needed_bytes + reserve_bytes:
            need_gb = (needed_bytes + reserve_bytes) / (1024 ** 3)
            free_gb = free_bytes / (1024 ** 3)
            raise ToolError(
                f"目标母盘目录所在磁盘空间不足：可用 {free_gb:.1f} GiB，预计至少需要 {need_gb:.1f} GiB（含 50 GiB 安全余量）",
                exit_code=28,
            )

    ident = {"poolRoot": p_root, "branch": str(slot.get("branch") or ""), **({"copyId": slot["copy"]} if slot.get("copy") else {})}
    hold_id = operation_hold({"id": f"vhdx-convert:{slot_id}"})
    held = False
    if ident["branch"]:
        try:
            pool_call(ctx, settings, ident, "hold", hold_options(hold_id, slot_path, "FiLauncher 转换 VHDX 母盘", owner_pid=os.getpid()))
            held = True
        except ToolError:
            held = False
    try:
        if not existing_base_key:
            ctx.progress(f"开始将 {slot_id}（{slot_path}）封装为隐藏母盘 {base_key}…")
            vhdx_mod.init_base(
                base_store,
                str(slot_path),
                size_gb=size_gb,
                block_size_mb=base_bs,
                allow_dirty=allow_dirty,
                branch=branch,
                match_patterns=match_patterns,
                display_label=display_label,
                tags=tags,
                note=note,
                progress_cb=ctx.progress,
                cancel_event=CANCEL_EVENT,
            )
            ctx.log(f"已创建隐藏母盘 {base_key}：{base_store}")

        backup_path = slot_path.parent / f"{slot_path.name}-pre-vhdx-backup"
        if backup_path.exists():
            raise ToolError(
                f"母盘已就绪，但备份目标目录已存在：{backup_path}。请先处理后使用「切为已有母盘子盘」续接",
                exit_code=21,
            )
        ctx.progress(f"正在切换槽位 {slot_id} 为 {child_bs}MB 差分 VHDX 子盘…")
        try:
            os.rename(slot_path, backup_path)
        except OSError as exc:
            raise ToolError(
                f"隐藏母盘已准备完成，但重命名原槽位目录失败（可能被其他程序占用）：{exc}。关闭占用后可改用「切为已有母盘子盘」续接",
                exit_code=21,
            ) from exc
        try:
            child_res = vhdx_mod.create_child(
                base_store,
                name=slot_id,
                mount=str(slot_path),
                note=f"slot:{slot_id} branch:{slot.get('branch') or ''}",
                block_size_mb=child_bs,
            )
            pool_run(ctx, settings, p_root, "slot-bind-vhdx", [
                "--slot", slot_id,
                "--base", base_key,
                "--child", slot_id,
                "--vhdx-path", str(child_res["vhdx"]),
                "--block-size-mb", str(child_bs),
            ])
        except Exception:
            if not slot_path.exists() and backup_path.exists():
                try:
                    os.rename(backup_path, slot_path)
                except OSError:
                    pass
            raise

        slot_branch = str(slot.get("branch") or "").strip()
        if existing_base_key and slot_branch and base_branch and slot_branch != base_branch:
            ctx.progress(f"子盘已挂载，正在增量切换至分支 {slot_branch}…")
            pool_cfg = next((p for p in settings.get("pools") or [] if os.path.normcase(str(p.get("root") or "")) == os.path.normcase(p_root)), None)
            _run_pool_prepare_hook(
                ctx, settings, {"poolRoot": p_root, "branch": slot_branch},
                pool_cfg, view, slot, slot_path,
                workcopy_type=_infer_workcopy_type(pool_cfg, _read_pool_toml_tags(p_root), str(slot_path)),
            )

        cleaned_msg = ""
        if cleanup_backup and backup_path.exists():
            ctx.progress(f"正在后台清理旧物理备份 {backup_path}…")
            rep = safe_purge_directory(ctx, backup_path, cancel_event=CANCEL_EVENT)
            cleaned_msg = f"，已清理旧备份（释放 {rep.get('freedGiB', 0):.1f} GiB）" if rep.get("removed") else "，旧备份部分未删完请手动检查"
        elif backup_path.exists():
            cleaned_msg = f"，旧目录已保留在 {backup_path}"

        return {"summary": f"槽位 {slot_id} 已切换为 VHDX 子盘（母盘 {base_key}，{child_bs}MB{cleaned_msg}）"}
    finally:
        if held:
            try:
                pool_call(ctx, settings, ident, "unhold", ["--hold-id", hold_id, "--confirm-closed"])
            except ToolError:
                pass


def vhdx_detach_slot(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    slot_id = str(request.get("slot") or "").strip()
    if not p_root or not slot_id:
        raise ToolError("缺少 poolRoot 或 slot", exit_code=64)
    vhdx_cfg = _pool_vhdx_config(p_root)
    if not vhdx_cfg:
        raise ToolError("该工程池未启用 [vhdx]", exit_code=64)
    view = pool_status(ctx, settings, p_root)
    slot = next((s for s in view.get("slots") or [] if s.get("id") == slot_id), None)
    if not slot:
        raise ToolError(f"槽位 {slot_id} 不存在", exit_code=20)
    vmeta = slot.get("vhdx")
    if not isinstance(vmeta, dict):
        raise ToolError(f"槽位 {slot_id} 不是 VHDX 子盘槽位", exit_code=64)
    if hold_ids(slot) or lease_active(slot.get("lease")) or slot.get("state") in ("switching", "retiring", "interrupted"):
        raise ToolError(f"槽位 {slot_id} 当前被占用或受保护，无法转回物理目录", exit_code=21)
    slot_path = Path(str(slot.get("path") or ""))
    if not slot_path.is_dir():
        raise ToolError(f"槽位挂载目录不可访问：{slot_path}", exit_code=20)
    occupants = _check_dir_occupants(ctx, slot_path)
    if occupants:
        desc = "、".join(f"{o.get('name')}({o.get('pid')})" for o in occupants[:5])
        raise ToolError(f"槽位目录正在被以下进程占用：{desc}，请先关闭后再转回物理目录", exit_code=21)

    base_key = str(vmeta.get("base") or "")
    child_name = str(vmeta.get("child") or slot_id)
    base_store = _vhdx_base_store_by_key(vhdx_cfg, base_key)
    if not base_store:
        raise ToolError(f"找不到隐藏母盘 {base_key}", exit_code=20)

    ctx.progress(f"正在检查目标磁盘 {slot_path.parent} 剩余空间…")
    needed_bytes = _estimate_dir_bytes(slot_path)
    reserve_bytes = 50 * (1024 ** 3)
    free_bytes = shutil.disk_usage(slot_path.parent).free
    if free_bytes < needed_bytes + reserve_bytes:
        need_gb = (needed_bytes + reserve_bytes) / (1024 ** 3)
        free_gb = free_bytes / (1024 ** 3)
        raise ToolError(
            f"目标磁盘空间不足以转回物理目录：可用 {free_gb:.1f} GiB，预计至少需要 {need_gb:.1f} GiB（含 50 GiB 余量）",
            exit_code=28,
        )

    ident = {"poolRoot": p_root, "branch": str(slot.get("branch") or ""), **({"copyId": slot["copy"]} if slot.get("copy") else {})}
    hold_id = operation_hold({"id": f"vhdx-detach:{slot_id}"})
    held = False
    if ident["branch"]:
        try:
            pool_call(ctx, settings, ident, "hold", hold_options(hold_id, slot_path, "FiLauncher VHDX 转回物理目录", owner_pid=os.getpid()))
            held = True
        except ToolError:
            held = False
    try:
        res = vhdx_mod.detach_child_to_physical(
            base_store,
            child_name,
            str(slot_path),
            progress_cb=ctx.progress,
            cancel_event=CANCEL_EVENT,
        )
        pool_run(ctx, settings, p_root, "slot-bind-vhdx", ["--slot", slot_id, "--clear"])
        return {"summary": f"槽位 {slot_id} 已转回普通物理目录（耗时 {res['elapsedSec']}s）", "detach": res}
    finally:
        if held:
            try:
                pool_call(ctx, settings, ident, "unhold", ["--hold-id", hold_id, "--confirm-closed"])
            except ToolError:
                pass


def vhdx_base_maintain_begin(ctx: ToolContext, settings: dict, request: dict) -> dict:
    p_root = str(request.get("poolRoot") or "").strip()
    branch = str(request.get("branch") or "").strip()
    link_name = str(request.get("linkName") or "").strip()
    occupied_ids = {str(x) for x in (request.get("occupiedSlotIds") or []) if x}
    raw_pid = request.get("ownerPid")
    owner_pid = int(raw_pid) if isinstance(raw_pid, int) and raw_pid > 0 else None
    vhdx_cfg = _pool_vhdx_config(p_root)
    base_key, base_store = _vhdx_base_store(vhdx_cfg, branch, link_name, allow_pattern=False)
    if not vhdx_cfg or not base_key or not base_store:
        return {"summary": "未匹配到隐藏母盘，走常规槽位维护", "useVhdxBase": False}

    base_manifest = vhdx_mod.load_manifest(base_store)
    base_branch = str(base_manifest.get("branch") or branch or "").strip()
    base_branch_norm = branch_dir_name(base_branch) if base_branch else ""

    view = pool_status(ctx, settings, p_root)

    # Phase 1: read-only inspection across same-branch child slots only.
    # Never touch affinity-branch children (different branch) or mutate anything before checks finish.
    candidates: list[dict] = []
    skipped_followers: list[dict] = []
    for slot in view.get("slots") or []:
        vmeta = slot.get("vhdx")
        if not isinstance(vmeta, dict) or vmeta.get("base") != base_key:
            continue
        slot_id = str(slot["id"])
        slot_branch = str(slot.get("branch") or "").strip()
        if not base_branch or (slot_branch != base_branch and branch_dir_name(slot_branch) != base_branch_norm):
            skipped_followers.append({"slotId": slot_id, "branch": slot_branch, "reason": "different_branch"})
            continue
        if not _slot_is_ephemeral_clean(ctx, slot, occupied_ids):
            skipped_followers.append({"slotId": slot_id, "branch": slot_branch, "reason": "occupied_or_dirty"})
            continue
        copy_id = str(slot.get("copy") or "").strip()
        candidates.append({
            "slotId": slot_id,
            "branch": slot_branch,
            "copyId": copy_id,
            "path": str(slot.get("path") or ""),
            "childName": str(vmeta.get("child") or slot_id),
            "blockSizeMB": int(vmeta.get("blockSizeMB") or vhdx_cfg["childBlockSizeMB"]),
            "holdId": operation_hold({"id": f"vhdx-maint:{slot_id}"}),
            "ident": {"poolRoot": p_root, "branch": slot_branch, **({"copyId": copy_id} if copy_id else {})},
        })

    # Phase 2: hold -> detach -> daily_begin, with full rollback on any failure.
    detached: list[dict] = []
    held: list[dict] = []
    reusable_mount = ""
    for cand in candidates:
        slot_path = cand["path"]
        hold_acquired = False
        if slot_path:
            try:
                pool_call(
                    ctx,
                    settings,
                    cand["ident"],
                    "hold",
                    hold_options(cand["holdId"], Path(slot_path), "FiLauncher VHDX 母盘维护", owner_pid=owner_pid),
                )
                hold_acquired = True
            except ToolError:
                skipped_followers.append({"slotId": cand["slotId"], "branch": cand["branch"], "reason": "hold_failed"})
                continue
        try:
            vhdx_mod.destroy_child(base_store, cand["childName"], force_unmount=False)
        except vhdx_mod.VhdxError:
            if hold_acquired:
                try:
                    pool_call(ctx, settings, cand["ident"], "unhold", ["--hold-id", cand["holdId"], "--confirm-closed"])
                except ToolError:
                    pass
            skipped_followers.append({"slotId": cand["slotId"], "branch": cand["branch"], "reason": "destroy_failed"})
            continue
        if hold_acquired:
            held.append(cand)
        detached.append({
            "slotId": cand["slotId"],
            "branch": cand["branch"],
            "path": slot_path,
            "childName": cand["childName"],
            "blockSizeMB": cand["blockSizeMB"],
            **({"copyId": cand["copyId"]} if cand.get("copyId") else {}),
            **({"holdId": cand["holdId"], "poolRoot": p_root} if hold_acquired else {}),
        })
        if not reusable_mount and slot_path:
            reusable_mount = slot_path

    maint_path = reusable_mount or os.path.join(vhdx_cfg["maintRoot"], base_key)
    try:
        res = vhdx_mod.daily_begin(base_store, mount=maint_path, policy="adaptive", force_unmount=False)
    except Exception:
        # Roll back any detached clean followers and release their holds if daily_begin fails
        for item in detached:
            try:
                note = f"slot:{item['slotId']}" + (f" branch:{item['branch']}" if item.get("branch") else "")
                vhdx_mod.create_child(base_store, item["childName"], mount=item["path"], note=note, block_size_mb=item["blockSizeMB"])
            except Exception:
                pass
        for cand in held:
            try:
                pool_call(ctx, settings, cand["ident"], "unhold", ["--hold-id", cand["holdId"], "--confirm-closed"])
            except ToolError:
                pass
        raise
    skip_note = f"，跳过 {len(skipped_followers)} 个" if skipped_followers else ""
    return {
        "summary": f"隐藏母盘 {base_key} 进入 {res['mode']} 维护模式（挂载于 {res['mount']}，暂退干净跟随子盘 {len(detached)} 个{skip_note}）",
        "useVhdxBase": True,
        "baseKey": base_key,
        "baseStore": str(base_store),
        "mode": res["mode"],
        "mountPath": res["mount"],
        "detachedFollowers": detached,
        "skippedFollowers": skipped_followers,
    }


def vhdx_base_maintain_end(ctx: ToolContext, settings: dict, request: dict) -> dict:
    base_store_raw = str(request.get("baseStore") or "").strip()
    ok = bool(request.get("ok"))
    detached = [x for x in (request.get("detachedFollowers") or []) if isinstance(x, dict)]
    if not base_store_raw:
        return {"summary": "无需收尾 VHDX 母盘"}
    base_store = Path(base_store_raw)
    end_res = vhdx_mod.daily_end(base_store, abort=(not ok), force_unmount=True)
    restored: list[str] = []
    restore_errors: list[str] = []
    for item in detached:
        try:
            note = f"slot:{item['slotId']}" + (f" branch:{item['branch']}" if item.get("branch") else "")
            vhdx_mod.create_child(
                base_store,
                str(item["childName"]),
                mount=str(item["path"]),
                note=note,
                block_size_mb=int(item.get("blockSizeMB") or vhdx_mod.DEFAULT_CHILD_BLOCK_SIZE_MB),
            )
            restored.append(str(item["slotId"]))
        except Exception as exc:
            restore_errors.append(f"{item.get('slotId')}: {exc}")
        finally:
            if item.get("holdId") and item.get("poolRoot") and item.get("branch"):
                try:
                    ident = {
                        "poolRoot": str(item["poolRoot"]),
                        "branch": str(item["branch"]),
                        **({"copyId": str(item["copyId"])} if item.get("copyId") else {}),
                    }
                    pool_call(
                        ctx,
                        settings,
                        ident,
                        "unhold",
                        ["--hold-id", str(item["holdId"]), "--confirm-closed"],
                    )
                except ToolError:
                    pass
    summary = (
        f"隐藏母盘维护收尾（{'提交' if ok else '回滚'}，mode={end_res['mode']}，链深={end_res['chainDepth']}，"
        f"已恢复子盘 {len(restored)} 个"
        + (f"，恢复失败 {len(restore_errors)} 个" if restore_errors else "")
        + "）"
    )
    return {"summary": summary, "dailyEnd": end_res, "restored": restored, "restoreErrors": restore_errors}


def mount_branch(ctx: ToolContext, settings: dict, project: dict,
                 approved_slot: str = "", approved_path: str = "", revision: int | None = None,
                 workcopy_type: str = "", inplace_slot: str = "") -> dict:
    """占槽编排：引擎 claim（纯登记，op 属主为本进程）→ 准备钩子/通用 svn-workcopy → 引擎 complete 收养 → postMountTools 钩子。

    claim 命中已挂分支时无需重复准备；准备失败则 abandon 回滚登记，不留下半就绪槽位。
    """
    root = pool_root(project)
    pool_cfg = pool_config_for(settings, project)
    pinned = is_pinned_slot(project)
    link_name = card_link_name(project)
    args = ["--owner-pid", str(os.getpid())]
    if not pinned:
        args += ["--tag", LEASE_TAG]
    if link_name:
        args += ["--link-name", link_name]
    if pinned:
        args += ["--pin", "--pin-hold-id", pin_hold(project)]
    elif card_copy_id(project):
        args += ["--pin=false"]
    if inplace_slot:
        args += ["--inplace-slot", inplace_slot]
    if approved_slot:
        args += ["--approved-slot", approved_slot]
    if approved_path:
        args += ["--approved-path", approved_path]
    if revision is not None:
        args += ["--revision", str(revision)]
    claimed = pool_call(ctx, settings, project, "claim", args)
    view = claimed.get("pool") or pool_status(ctx, settings, root)
    cid = card_copy_id(project)
    slot = next((s for s in view.get("slots", []) if s.get("branch") == project["branch"]
                 and (s.get("copy") or None) == cid), None)
    if not isinstance(slot, dict):
        raise ToolError("工作副本池登记后没有返回槽位视图", exit_code=21)
    slot_id = str(slot.get("id") or "")
    physical = str(slot.get("path") or "")
    # 命中已挂分支（mode=hit）时槽已 ready，执行挂载后钩子直接返回。
    if slot.get("phase") == "ready" and not slot.get("op"):
        if physical and not ctx.dry_run:
            _run_post_mount_hooks(ctx, settings, project, pool_cfg, view, slot, Path(physical))
        return claimed
    wc_type = (workcopy_type or "").strip().lower()
    if wc_type not in ("full", "tiny"):
        wc_type = _infer_workcopy_type(pool_cfg, _read_pool_toml_tags(root), physical)
    ctx.progress(f"正在准备工作副本 {project['branch']}（{slot_id}{'，' + wc_type if wc_type else ''}）")
    created_vhdx: tuple[Path, str] | None = None
    created_vhdx_meta: dict | None = None
    vhdx_cfg = _pool_vhdx_config(root)
    if vhdx_cfg and os.name == "nt" and not slot.get("vhdx") and not _is_existing_vcs_dir(physical):
        base_key, base_store = _vhdx_base_store(vhdx_cfg, str(project.get("branch") or ""), link_name, allow_pattern=True)
        if base_key and base_store is not None:
            min_free_gib = _pool_auto_expand_config(root)["minBaseFreeGiB"]
            if min_free_gib > 0:
                try:
                    free_gib = shutil.disk_usage(base_store).free / (1024 ** 3)
                except OSError:
                    free_gib = None
                if free_gib is not None and free_gib < min_free_gib:
                    pool_run(ctx, settings, root, "abandon", ["--slot", slot_id])
                    raise ToolError(
                        f"隐藏母盘 {base_key} 所在磁盘（{base_store}）剩余空间仅 {free_gib:.1f} GiB，"
                        f"低于安全门禁 {min_free_gib} GiB，已拒绝创建新 VHDX 子盘",
                        exit_code=21,
                        code="DISK_SPACE_LOW",
                    )
            child_bs = int(vhdx_cfg["childBlockSizeMB"])
            ctx.progress(f"正在从隐藏母盘 {base_key} 创建 {child_bs}MB 差分 VHDX 子盘（{slot_id}）")
            try:
                child_res = vhdx_mod.create_child(
                    base_store,
                    name=slot_id,
                    mount=physical,
                    note=f"slot:{slot_id} branch:{project.get('branch') or ''}",
                    block_size_mb=child_bs,
                )
                created_vhdx = (base_store, slot_id)
                created_vhdx_meta = {
                    "poolRoot": root,
                    "slot": slot_id,
                    "baseKey": base_key,
                    "child": slot_id,
                    "vhdxPath": str(child_res.get("vhdx") or ""),
                    "sizeAfterGB": child_res.get("sizeAfterGB"),
                    "createMethod": child_res.get("createMethod"),
                    "degraded": child_res.get("degraded"),
                    "elapsedMs": child_res.get("elapsedMs"),
                }
                pool_run(ctx, settings, root, "slot-bind-vhdx", [
                    "--slot", slot_id,
                    "--base", base_key,
                    "--child", slot_id,
                    "--vhdx-path", str(child_res["vhdx"]),
                    "--block-size-mb", str(child_bs),
                ])
            except vhdx_mod.VhdxError as exc:
                pool_run(ctx, settings, root, "abandon", ["--slot", slot_id])
                raise ToolError(f"创建差分 VHDX 子盘失败：{exc.message}", exit_code=exc.exit_code or 30, code=exc.code) from exc
    try:
        _run_pool_prepare_hook(
            ctx, settings, project, pool_cfg, view, slot, Path(physical),
            revision=revision, workcopy_type=wc_type,
        )
    except Exception:
        if created_vhdx is not None:
            try:
                vhdx_mod.destroy_child(created_vhdx[0], created_vhdx[1], force_unmount=True)
            except Exception:
                pass
            try:
                pool_run(ctx, settings, root, "slot-bind-vhdx", ["--slot", slot_id, "--clear"])
            except Exception:
                pass
        pool_run(ctx, settings, root, "abandon", ["--slot", slot_id])
        raise
    completed = pool_run(ctx, settings, root, "complete", ["--slot", slot_id]
                         + (["--revision", str(revision)] if revision is not None else []))
    completed_view = completed.get("pool") or pool_status(ctx, settings, root)
    completed_slot = next((s for s in completed_view.get("slots", []) if s.get("id") == slot_id), slot)
    if physical and not ctx.dry_run:
        _run_post_mount_hooks(ctx, settings, project, pool_cfg, completed_view, completed_slot, Path(physical))
    if created_vhdx_meta is not None and isinstance(completed, dict):
        completed["vhdxCreated"] = created_vhdx_meta
    return completed


def ensure_slot(ctx: ToolContext, settings: dict, project: dict,
               approved_slot: str = "", approved_path: str = "") -> tuple[dict, Path, Path, bool]:
    """Mount the branch on demand. Returns (slot, logical, physical, acquired_now)."""
    if is_copy(project):
        return (*slot_for(ctx, settings, project), False)
    slot = find_slot(ctx, settings, project)
    if slot is not None:
        return (slot, *check_slot(slot), False)
    ctx.progress("分支未挂槽，正在向工程池占用槽位")
    mount_branch(ctx, settings, project, approved_slot, approved_path)
    return (*slot_for(ctx, settings, project), True)


def verify_svn(ctx: ToolContext, project: dict, physical: Path, slot: dict) -> None:
    result = run(ctx, ["svn", "--non-interactive", "info", "--xml", str(physical)], capture=True)
    url = ET.fromstring(result.stdout).findtext(".//url", "").rstrip("/")
    if url != str(slot.get("url") or "").rstrip("/"):
        raise ToolError("SVN 实际分支与池记录不一致", exit_code=20)


# ---------- local working copies ----------
# 本地工程是用户自己管理的工作副本目录：不经过工程池，没有槽位、租约和保护，Launcher 不更新、不收工。

LOCAL_UNSUPPORTED = {"prepare": "挂槽", "update": "更新", "release": "收工释放"}
GIT_UNSUPPORTED = LOCAL_UNSUPPORTED


def is_direct(project: dict) -> bool:
    return project.get("origin") == "direct"


def is_local(project: dict) -> bool:
    return project.get("origin") == "local"


def is_git(project: dict) -> bool:
    """用户自己管理的本地 Git 工程（origin=git 或直连卡探测为 vcs=git）。"""
    if project.get("origin") == "git":
        return True
    if project.get("origin") == "direct":
        insp = project.get("inspection") or {}
        if insp.get("vcs") == "git":
            return True
    return False


def is_self_managed(project: dict) -> bool:
    """统一判断自管直连目录卡片（direct / local / git）。"""
    return project.get("origin") in ("direct", "local", "git")


def direct_root(project: dict) -> tuple[Path, Path]:
    """(logical, physical) of a direct self-managed directory; zero project-structure assumptions."""
    raw = str(project.get("root") or "").strip()
    if not raw:
        raise ToolError("直连工程缺少目录，请移除后重新添加", exit_code=10)
    logical = Path(raw)
    if not logical.is_dir():
        raise ToolError("直连工程目录不存在或不可访问", exit_code=20)
    physical = logical.resolve(strict=True)
    return logical, physical


def local_root(project: dict) -> tuple[Path, Path]:
    """(logical, physical) of a local working copy; raises when it can't be used."""
    logical, physical = direct_root(project)
    if project.get("origin") == "local" and not (physical / ".svn").is_dir() and not (physical / ".git").exists():
        raise ToolError("不是 SVN 工作副本根目录（缺少 .svn）", exit_code=20)
    return logical, physical


def git_root(project: dict) -> tuple[Path, Path]:
    """(logical, physical) of a local Git working copy; raises when it can't be used."""
    logical, physical = direct_root(project)
    if not (physical / ".git").exists():
        raise ToolError("不是 Git 工作副本根目录（缺少 .git）", exit_code=20)
    return logical, physical


def parse_git_remote(remote: str) -> dict:
    """解析 remote 为平台/作者/仓库/URL。支持 https/ssh/scp 写法，未知平台也能给出 owner/repo。"""
    import urllib.parse as _up
    info: dict = {}
    text = (remote or "").strip()
    if not text:
        return info
    info["gitUrl"] = text.rstrip("/")
    if text.startswith(("http://", "https://", "ssh://", "git://")):
        parsed = _up.urlparse(text)
        host = (parsed.hostname or "").lower()
        path = parsed.path.strip("/")
    elif "@" in text and ":" in text:  # git@github.com:owner/repo.git
        host = text.split("@", 1)[1].split(":", 1)[0].lower()
        path = text.split(":", 1)[1].strip("/")
    else:
        host = ""
        path = text.strip("/")
    path = path[:-4] if path.endswith(".git") else path
    parts = [p for p in path.split("/") if p]
    if host:
        info["gitHost"] = host
        if "." in host:
            info["gitHost"] = host.split(".")[0]
    if len(parts) >= 2:
        info["gitOwner"] = parts[-2].lower()
        info["gitRepo"] = parts[-1].lower()
    elif len(parts) == 1:
        info["gitRepo"] = parts[0].lower()
    return info


def local_git(ctx: ToolContext, physical: Path) -> dict:
    """读取 Git 工程的 remote 与当前分支；失败时返回空字典，字段留空。"""
    try:
        result = run(ctx, ["git", "-C", str(physical), "remote", "get-url", "origin"], capture=True, allow_fail=True)
        info: dict = {}
        if result.returncode == 0 and result.stdout.strip():
            info.update(parse_git_remote(result.stdout.strip()))
        branch = run(ctx, ["git", "-C", str(physical), "rev-parse", "--abbrev-ref", "HEAD"], capture=True, allow_fail=True)
        if branch.returncode == 0 and branch.stdout.strip() and branch.stdout.strip() != "HEAD":
            info["branch"] = branch.stdout.strip()
        return info
    except (ToolError, OSError):
        return {}


def svn_branch(relative_url: str) -> str:
    """`^/trunk` -> trunk, `^/branches/App_Daily` -> App_Daily; anything else is shown as is."""
    rel = relative_url.strip().removeprefix("^/").strip("/")
    return rel.removeprefix("branches/")


def local_svn(ctx: ToolContext, physical: Path) -> dict:
    """Branch and revision for display only. `svn info` reads the working copy; failures leave them unknown."""
    try:
        result = run(ctx, ["svn", "--non-interactive", "info", "--xml", str(physical)], capture=True, allow_fail=True)
        if result.returncode != 0:
            return {}
        entry = ET.fromstring(result.stdout).find(".//entry")
    except (ToolError, ET.ParseError, OSError):
        return {}
    if entry is None:
        return {}
    info: dict = {}
    branch = svn_branch(entry.findtext("relative-url", ""))
    if branch:
        info["branch"] = branch
    if str(entry.get("revision") or "").isdigit():
        info["revision"] = int(entry.get("revision"))
    url = entry.findtext("url", "").rstrip("/")
    if url:
        info["svnUrl"] = url
    return info


# ---------- inspection ----------

def lease_active(lease: dict | None) -> bool:
    if not lease:
        return False
    until = lease.get("until", "")
    if until == "forever":
        return True
    try:
        deadline = datetime.fromisoformat(until.replace("Z", "+00:00"))
        if deadline.tzinfo is None:
            return True
        return deadline > datetime.now(timezone.utc)
    except (AttributeError, TypeError, ValueError):
        return True


def inspect_direct(ctx: ToolContext, project: dict) -> dict:
    """统一探测自管直连目录：自动识别根目录是 SVN、Git 还是普通目录，零项目结构假设。"""
    try:
        logical, physical = direct_root(project)
        base: dict = {"state": "ready", "path": str(logical), "physicalPath": str(physical), "held": False}
        if (physical / ".svn").is_dir():
            base["vcs"] = "svn"
            base.update(local_svn(ctx, physical))
        elif (physical / ".git").exists():
            base["vcs"] = "git"
            base.update(local_git(ctx, physical))
        else:
            base["vcs"] = "plain"
        return base
    except (ToolError, OSError, KeyError, ValueError) as exc:
        return {"state": "blocked", "reason": str(exc)}


def inspect_local(ctx: ToolContext, project: dict) -> dict:
    try:
        logical, physical = local_root(project)
        return {"state": "ready", "vcs": "svn", "path": str(logical), "physicalPath": str(physical), "held": False,
                **local_svn(ctx, physical)}
    except (ToolError, OSError, KeyError, ValueError) as exc:
        return {"state": "blocked", "reason": str(exc)}


def inspect_git(ctx: ToolContext, project: dict) -> dict:
    try:
        logical, physical = git_root(project)
        info: dict = {"state": "ready", "vcs": "git", "path": str(logical), "physicalPath": str(physical), "held": False}
        info.update(local_git(ctx, physical))
        return info
    except (ToolError, OSError, KeyError, ValueError) as exc:
        return {"state": "blocked", "reason": str(exc)}


def status_dirty(ctx: ToolContext, physical: Path) -> bool | None:
    """Only inspect versioned changes, not ignored caches, external working copies or unversioned files."""
    try:
        result = run(ctx, ["svn", "--non-interactive", "status", "--xml", "--quiet", "--ignore-externals", str(physical)], capture=True)
        root = ET.fromstring(result.stdout)
        statuses = []
        for child in root:
            if child.tag == "changelist" and (child.get("name") or "").strip().lower() in {"ignore", "ignore-on-commit"}:
                continue
            statuses.extend(child.iter("wc-status"))
        return any(s.get("item") in {"modified", "added", "deleted", "replaced", "missing", "conflicted", "obstructed"}
                   or s.get("props") in {"modified", "conflicted"} or s.get("tree-conflicted") == "true" for s in statuses)
    except (ToolError, OSError, ET.ParseError):
        return None


def inspect_project(ctx: ToolContext, settings: dict, project: dict, *, scan_dirty: bool = False, reconcile: bool = False) -> dict:
    if is_direct(project):
        return inspect_direct(ctx, project)
    if is_git(project):
        return inspect_git(ctx, project)
    if is_local(project):
        return inspect_local(ctx, project)
    try:
        root = pool_root(project)
        view = pool_status(ctx, settings, root, reconcile=reconcile)
        slot = _match_slot(view["slots"], project)
        if reconcile and isinstance(slot, dict) and slot.get("phase") == "ready" and not slot.get("op"):
            desired = card_link_name(project)
            actual = str(slot.get("linkName") or "").strip()
            slot_branch = str(slot.get("branch") or "").strip()
            desired_key = branch_dir_name(desired).lower()
            actual_key = branch_dir_name(actual).lower()
            already_default = not desired and (not actual or actual_key == branch_dir_name(slot_branch).lower())
            drifted = not already_default and desired_key != actual_key
            has_active_hold = any(
                not h.startswith((PIN_HOLD_PREFIX, TASK_HOLD_PREFIX))
                for h in hold_ids(slot)
            )
            if drifted and not has_active_hold:
                try:
                    set_card_link(ctx, settings, project, desired)
                    view = pool_status(ctx, settings, root)
                    slot = _match_slot(view["slots"], project)
                except ToolError:
                    pass
        info = inspect_pool_slot(ctx, project, slot, scan_dirty=scan_dirty)
        info["pool"] = view
        return info
    except (ToolError, OSError, KeyError, ValueError) as exc:
        return {"state": "blocked", "reason": str(exc)}


def inspect_pool_slot(ctx: ToolContext, project: dict, slot: dict | None, *, scan_dirty: bool = False) -> dict:
    try:
        if slot is None:
            return {"state": "unmounted", "reason": "任务副本未挂槽" if is_copy(project) else "分支未挂槽，维护时补齐；也可按需分配", "held": False}
        if is_copy(project) and not has_pin_hold(project, slot):
            raise ToolError("任务副本无保护，未开放使用", exit_code=20)
        logical, physical = check_slot(slot)
        holds = {h["id"]: {k: h[k] for k in ("at", "path", "label") if k in h} for h in slot.get("holds") or [] if h.get("id")}
        return {
            "state": "ready", "path": str(logical), "physicalPath": str(physical),
            "held": bool(holds) or lease_active(slot.get("lease")),
            "holds": holds, "lease": slot.get("lease"),
            **({"dirty": status_dirty(ctx, physical)} if scan_dirty else {}),
            "svnUrl": str(slot.get("url") or "").rstrip("/"), "slotId": slot.get("id"),
            "linkName": slot.get("linkName"),
            **({"vhdx": slot["vhdx"]} if isinstance(slot.get("vhdx"), dict) else {}),
        }
    except (ToolError, OSError, KeyError, ValueError) as exc:
        return {"state": "blocked", "reason": str(exc)}


# ---------- launching ----------
# 启动命令是一整行：按空白拆词，双引号成组（引号里连写两个双引号表示一个字面双引号），反斜杠不转义。
# 先拆词再替换变量，变量值始终留在原来那个词里，带空格或 & 也不会被重新拆开。第一个词是入口，按类型分派：
# EXE 直接启动；BAT/CMD 经 cmd.exe，参数由这里加引号；PS1 经 PowerShell -File；PY 用工具运行时的 Python。
# 入口是 cmd.exe 本身时，其余部分按 cmd 语法原样交给它，只把变量换成加了引号的值。

NATIVE_SUFFIXES = {".exe", ".com"}
BATCH_SUFFIXES = {".bat", ".cmd"}
PYTHON_SUFFIXES = {".py", ".pyw"}
# 以这些解释器或外壳为入口时，同名的早先进程不能当作“已有实例接手”。
INTERPRETERS = {"cmd.exe", "powershell.exe", "pwsh.exe", "python.exe", "pythonw.exe", "py.exe", "pyw.exe", "node.exe",
                "wscript.exe", "cscript.exe", "conhost.exe", "wt.exe", "bash.exe", "sh.exe", "wsl.exe",
                "bash", "sh", "zsh", "python", "python3", "node"}
VARIABLE = re.compile(r"\{([A-Za-z][A-Za-z0-9_.]*)\}")
# cmd 的参数分隔符和元字符：含这些字符的参数必须加引号。
CMD_SPECIAL = set(" \t&|<>^(),;=")


def split_command(text: str) -> tuple[list[str], int]:
    """Words of a one-line command, plus the offset where the first word ends."""
    words: list[str] = []
    current: list[str] = []
    started = quoted = False
    first_end = -1
    index = 0
    while index < len(text):
        char = text[index]
        if char in "\r\n":
            raise ToolError("启动命令只能写一行", exit_code=64)
        if quoted:
            if char == '"' and text.startswith('"', index + 1):
                current.append('"')
                index += 1
            elif char == '"':
                quoted = False
            else:
                current.append(char)
        elif char == '"':
            quoted = started = True
        elif char in " \t":
            if started:
                words.append("".join(current))
                current, started = [], False
                if first_end < 0:
                    first_end = index
        else:
            current.append(char)
            started = True
        index += 1
    if quoted:
        raise ToolError("启动命令的双引号没有配对", exit_code=64)
    if started:
        words.append("".join(current))
        if first_end < 0:
            first_end = len(text)
    return words, max(first_end, 0)


def quote_word(word: str) -> str:
    """Inverse of split_command for one word."""
    if word and not any(c in word for c in ' \t"'):
        return word
    return '"' + word.replace('"', '""') + '"'


def profile_command(profile: dict) -> str:
    """The configured command; profiles saved before `command` existed carry executable + args."""
    command = profile.get("command")
    if isinstance(command, str):
        return command
    executable = str(profile.get("executable") or "").strip()
    args = profile.get("args", ["{projectRoot}"])
    if not isinstance(args, list) or not all(isinstance(x, str) for x in args):
        raise ToolError("启动参数必须是字符串数组", exit_code=64)
    return " ".join(quote_word(w) for w in [executable, *args]) if executable else ""


def render(text: str, variables: dict[str, str | None], forbid: str = "") -> str:
    """Substitute {name} in one pass, so a value that itself contains braces is never expanded again."""
    def swap(match: re.Match) -> str:
        name = match[1]
        if name not in variables:
            raise ToolError(f"启动模板含未知变量 {{{name}}}", exit_code=64)
        value = variables[name]
        if value is None:
            raise ToolError(f"变量 {{{name}}} 当前没有可用值，请检查工具运行时设置", exit_code=10)
        bad = sorted({c for c in value if c in forbid or (forbid and ord(c) < 32)})
        if bad:
            shown = " ".join(repr(c)[1:-1] for c in bad)
            raise ToolError(f"变量 {{{name}}} 的值含 {shown}，经 cmd 传递会被改写，已拒绝启动；"
                            f"改用 EXE、PS1 或 PY 入口可原样传递。值：{value}", exit_code=64)
        return value
    return VARIABLE.sub(swap, text)


def cmd_quote(word: str) -> str:
    return f'"{word}"' if not word or any(c in CMD_SPECIAL for c in word) else word


def cmd_tail(tail: str, variables: dict[str, str | None]) -> str:
    """Rest of an explicit `cmd ...` command: kept as written, variables become quoted values.

    The quote state is tracked the way cmd does, so a value lands inside the user's
    quotes as is and gets its own quotes otherwise. `%` and `!` would still be
    expanded inside quotes and `"` can't be escaped, so values containing them are refused.
    """
    out: list[str] = []
    quoted = False
    index = 0
    while index < len(tail):
        char = tail[index]
        if char == "^" and not quoted:
            out.append(tail[index:index + 2])
            index += 2
            continue
        if char == "{" and (match := VARIABLE.match(tail, index)):
            value = render(match[0], variables, forbid='"%!')
            out.append(value if quoted else f'"{value}"')
            index = match.end()
            continue
        if char == '"':
            quoted = not quoted
        out.append(char)
        index += 1
    return "".join(out)


def system_program(*parts: str) -> str:
    """A Windows system program by absolute path, so PATH or the working directory can't shadow it."""
    candidate = Path(os.environ.get("SystemRoot", r"C:\Windows"), "System32", *parts)
    return str(candidate) if candidate.is_file() else parts[-1]


def find_entry(word: str, cwd: str) -> Path:
    """First word of the command: a path (relative ones resolve against the working directory) or a PATH command."""
    if not word.strip():
        raise ToolError("应用入口未配置，请在设置里填写启动命令", exit_code=10)
    path = Path(word)
    if path.is_absolute() or "/" in word or "\\" in word:
        path = path if path.is_absolute() else Path(cwd) / path
        if path.is_file():
            return path
        raise ToolError(f"找不到启动入口：{path}", exit_code=10)
    found = shutil.which(word)
    if not found:
        raise ToolError(f"在 PATH 中找不到 {word}，请写完整路径", exit_code=10)
    return Path(found)


def resolve_program(profile: dict) -> str:
    words, _ = split_command(profile_command(profile))
    return str(find_entry(words[0] if words else "", str(Path.cwd())))


def track_for(profile: dict, entry: Path, kind: str) -> str:
    """Program used to recognise a single-instance hand-off; empty disables it.

    Defaults to the entry itself when it is a native program. Script hosts and
    interpreters are left empty: any earlier cmd/python would otherwise count as the app.
    """
    explicit = str(profile.get("track") or "").strip()
    if explicit:
        return explicit
    return str(entry) if kind == "exe" and entry.name.lower() not in INTERPRETERS else ""


def track_window_for(profile: dict, variables: dict[str, str | None]) -> str:
    """可选的窗口标题匹配规则，供单实例多窗口 IDE（如 Rider/Cursor）按窗口区分工程占用。

    - 留空：不启用窗口级校验，维持纯进程 PID 跟踪；
    - `{path}`：保留为动态路径模式，交由宿主按工程逻辑入口与物理槽位路径集合做边界匹配；
    - 其余文本：按现有变量表渲染后作为标题匹配子串。
    """
    raw = str(profile.get("trackWindow") or "").strip()
    if not raw:
        return ""
    if raw.lower() == "{path}":
        return "{path}"
    return render(raw, variables)


def tool_dir_for(settings: dict, tool_id: str) -> str:
    """按工具 id 从工具源扫描结果取该工具目录的绝对路径（含 tool.json）。

    工具源清单由 Rust 在任务启动时扫本机缓存注入 settings["toolSourceTools"]；
    没有对应条目时返回空串，让命令模板里的 {toolDir} 渲染成空参数而不是报未知变量，
    由工具自己在缺配置时给出明确错误。
    """
    for tool in settings.get("toolSourceTools") or []:
        if isinstance(tool, dict) and str(tool.get("id") or "") == tool_id:
            return str(tool.get("path") or "")
    return ""


def effective_run_mode(profile: dict) -> str:
    """工具的运行模式：detach（界面程序，启动即放手）、captured（命令行工具，静默托管并实时捕获日志流）、terminal（独立控制台窗口）。"""
    explicit = str(profile.get("runMode") or "").strip().lower()
    if explicit in ("detach", "captured", "terminal"):
        return explicit
    return "captured" if profile.get("console") is True else "detach"


def launch_plan(profile: dict, variables: dict[str, str | None]) -> dict:
    variables = {"python": sys.executable, **variables}
    command = profile_command(profile)
    # 工具的参数也是一段可含变量的命令行，渲染后与启动命令同样被解析、逐词替换。
    params = str(profile.get("params") or "").strip()
    if params:
        command = f"{command} {params}"
    words, first_end = split_command(command)
    cwd = render(str(profile.get("cwd") or "{projectRoot}"), variables)
    if not Path(cwd).is_dir():
        raise ToolError("工作目录不存在", exit_code=20)
    entry = find_entry(render(words[0], variables) if words else "", cwd)
    suffix = entry.suffix.lower()
    run_mode = effective_run_mode(profile)
    plan: dict = {"entry": str(entry), "cwd": cwd, "runMode": run_mode, "console": run_mode == "terminal"}
    if os.name == "nt" and entry.name.lower() == "cmd.exe":
        plan.update(kind="shell", executable=str(entry), commandLine=f'"{entry}"' + cmd_tail(command[first_end:], variables))
    elif os.name == "nt" and suffix in BATCH_SUFFIXES:
        args = [render(w, variables, forbid='"%') for w in words[1:]]
        if any('"' in a for a in args):
            raise ToolError("BAT/CMD 入口的参数不能含双引号", exit_code=64)
        host = system_program("cmd.exe")
        inner = " ".join([f'"{entry}"', *map(cmd_quote, args)])
        # /d 跳过 AutoRun，/v:off 关闭延迟展开，/s 只剥掉最外层那对引号。
        plan.update(kind="batch", executable=host, commandLine=f'"{host}" /d /v:off /s /c "{inner}"')
    else:
        args = [render(w, variables) for w in words[1:]]
        if os.name != "nt":
            if suffix in PYTHON_SUFFIXES:
                kind, argv = "python", [str(variables["python"]), str(entry), *args]
            elif suffix == ".sh":
                if os.access(entry, os.X_OK):
                    kind, argv = "exe", [str(entry), *args]
                else:
                    kind, argv = "shell", ["/bin/sh", str(entry), *args]
            elif os.access(entry, os.X_OK):
                kind, argv = "exe", [str(entry), *args]
            else:
                raise ToolError(f"不支持的入口类型 {suffix or '（无扩展名）'}：支持可执行文件、SH、PY，"
                                "其他脚本请在命令开头写明解释器或添加执行权限", exit_code=10)
            plan.update(kind=kind, argv=argv, commandLine=shlex.join(argv))
        else:
            if suffix in NATIVE_SUFFIXES:
                kind, argv = "exe", [str(entry), *args]
            elif suffix == ".ps1":
                host = system_program("WindowsPowerShell", "v1.0", "powershell.exe")
                kind, argv = "powershell", [host, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(entry), *args]
            elif suffix in PYTHON_SUFFIXES:
                kind, argv = "python", [str(variables["python"]), str(entry), *args]
            else:
                raise ToolError(f"不支持的入口类型 {suffix or '（无扩展名）'}：支持 EXE、BAT、CMD、PS1、PY，"
                                "其他脚本请在命令开头写明解释器", exit_code=10)
            plan.update(kind=kind, argv=argv, commandLine=subprocess.list2cmdline(argv))
    plan["track"] = track_for(profile, entry, plan["kind"])
    plan["trackWindow"] = track_window_for(profile, variables)
    return plan


def pool_config_for(settings: dict, project: dict) -> dict | None:
    """按工程卡的池根找对应的池实例配置；本地/Git 工程与未登记池根时返回 None。"""
    root = str(project.get("poolRoot") or "").strip()
    if not root:
        return None
    for pool in settings.get("pools") or []:
        if isinstance(pool, dict) and str(pool.get("root") or "").strip().rstrip("/\\").lower() == root.rstrip("/\\").lower():
            return pool
    return None


def _read_pool_toml_tags(pool_root: str) -> list[str]:
    if not pool_root:
        return []
    toml_path = Path(pool_root) / "pool.toml"
    if not toml_path.is_file():
        return []
    try:
        import tomllib
        data = tomllib.loads(toml_path.read_text(encoding="utf-8"))
        tags = data.get("tags")
        if isinstance(tags, list):
            return [str(t).strip() for t in tags if str(t).strip()]
    except (OSError, ValueError):
        pass
    return []


def _infer_workcopy_type(pool: dict | None, pool_tags: list[str], project_root: str) -> str:
    """推导当前工程池的工作副本形态标签（纯通用：仅依据 pool.toml tags 与名称提示，不做特定项目目录探测）。"""
    del project_root
    lower_tags = {t.lower() for t in pool_tags}
    if any(t in ("lite", "tiny", "精简") or "lite" in t or "tiny" in t for t in lower_tags):
        return "tiny"
    if any(t in ("full", "全量") or "full" in t for t in lower_tags):
        return "full"
    if pool:
        hint = f"{pool.get('id', '')} {pool.get('label', '')} {pool.get('root', '')}".lower()
        if any(k in hint for k in ("lite", "tiny", "精简")):
            return "tiny"
        if any(k in hint for k in ("full", "全量")):
            return "full"
    return ""


def launch_variables(settings: dict, *, tool_id: str = "", project: dict | None = None,
                     pool: dict | None = None, view: dict | None = None,
                     slot: dict | None = None, **values: str) -> dict[str, str | None]:
    """按当前可用的实体逐层叠加变量：L0 运行时 → L1 工程 → L2 池 → L3 槽。

    有哪个实例就叠哪层，没有就不叠，工具引用时表里有什么用什么；`render()` 对表里
    没有的键报错，是唯一的硬边界。动作面不必按变量分层：open 与维护都调本函数，
    各自把上下文里已有的实体传进来；`bound_variables()` 再叠加 vars 的 use/literal 映射。

    L0 来自 settings.runtime 与依赖视图；toolDir 按 tool_id 从工具源扫描结果取当前工具目录；
    L1 的 projectRoot/physicalPath/branch/workcopy.type
    由调用方按工程卡与链接入口开关给出（也可经 **values 覆盖）；L2 的池实例内置属性
    与大驼峰自定义键来自 pool 配置与池实况 view；L3 的槽实例内置属性与 slot.* 来自槽实况。
    内置属性用大驼峰，与 [variables]/槽 variables 的小写自定义键天然区分。
    """
    runtime = settings.get("runtime") or {}
    base: dict[str, str | None] = {
        "python": runtime.get("python") or sys.executable,
        "node": runtime.get("node") or None,
        "toolsetRoot": runtime.get("toolsetRoot") or None,
        "poolEntry": str(pool_entry(runtime)),
        # toolDir 是「工具源里当前工具目录」，按本次执行的工具 id 从扫描结果取，
        # 不再从全局 settings 读一个固定值（那样只能是空串或某一次的工具路径）。
        "toolDir": tool_dir_for(settings, tool_id),
    }
    # L1 工程层：由调用方给出（工程卡、核验结果与路径开关）。
    if isinstance(project, dict) and project.get("id") and project.get("origin") not in ("tool", "schedule", None, ""):
        base["projectId"] = str(project.get("id") or "")
        base["projectName"] = str(project.get("name") or "")
        base["projectOrigin"] = str(project.get("origin") or "")
    else:
        base.setdefault("projectId", "")
        base.setdefault("projectName", "")
        base.setdefault("projectOrigin", "")
    base.update(values)
    raw_root = str(base.get("projectRoot") or base.get("physicalPath") or "").strip()
    if raw_root and not base.get("dirName"):
        base["dirName"] = Path(raw_root).name
    else:
        base.setdefault("dirName", "")
    pool_tags: list[str] = []
    effective_pool = pool
    if effective_pool is None and isinstance(project, dict) and project.get("poolRoot"):
        effective_pool = {
            "id": str(project.get("poolId") or ""),
            "root": str(project.get("poolRoot") or ""),
        }
    # L2 池层：池实例存在才叠加；池实况 view 提供预设分支与小写自定义变量。
    if effective_pool is not None:
        view = view or {}
        branches = view.get("projects") or []
        pool_root = str(effective_pool.get("root") or "")
        raw_tags = view.get("tags")
        if isinstance(raw_tags, list) and raw_tags:
            pool_tags = [str(t).strip() for t in raw_tags if str(t).strip()]
        else:
            pool_tags = _read_pool_toml_tags(pool_root)
        base.update({"pool.RootPath": pool_root,
                     "pool.SvnRoot": pool_svn_root(pool_root),
                     "pool.Id": str(effective_pool.get("id") or ""),
                     "pool.Tags": ",".join(pool_tags),
                     "pool.PresetBranches": " ".join(str(b) for b in branches),
                     "pool.NodePath": str(runtime.get("node") or "")})
        for key, value in (view.get("variables") or {}).items():
            if isinstance(key, str) and isinstance(value, str):
                base.setdefault(f"pool.{key}", value)
    # 推导当前工程的工作副本形态（full / tiny），便于 {workcopy.type} 作为上下文默认值使用。
    if not (isinstance(project, dict) and project.get("origin") == "git"):
        wc_type = _infer_workcopy_type(effective_pool, pool_tags, str(base.get("physicalPath") or base.get("projectRoot") or ""))
        if wc_type:
            base.setdefault("workcopy.type", wc_type)
    # L3 槽层：槽实例存在才叠加（当前挂的分支也是一种槽级变量）。
    if slot is not None:
        base.setdefault("slot.Id", str(slot.get("id") or ""))
        base.setdefault("slot.Revision", str(slot.get("revision") or ""))
        for key, value in (slot.get("variables") or {}).items():
            if isinstance(key, str) and isinstance(value, str):
                base.setdefault(f"slot.{key}", value)
        base.setdefault("slot.bind_svn_branch", str(slot.get("branch") or ""))
    return base


def launch_program(plan: dict) -> int:
    console = plan.get("console") is True
    flags = 0
    if os.name == "nt":
        # 后台运行给一个隐藏的控制台，脚本再起的控制台程序共用它，不会各自弹窗；GUI 程序忽略这两个标志。
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | (subprocess.CREATE_NEW_CONSOLE if console else subprocess.CREATE_NO_WINDOW)
    # 显示控制台时不重定向标准流，脚本直接读写新窗口；后台运行时丢弃输出。
    streams = {} if console else {"stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL}
    if "argv" in plan:
        args, executable = plan["argv"], None
    else:
        host = str(plan.get("executable") or "")
        args, executable = plan["commandLine"], host if Path(host).is_absolute() else None
    proc = subprocess.Popen(args, executable=executable, cwd=plan["cwd"], env=CHILD_ENV, creationflags=flags,
                            start_new_session=os.name != "nt", close_fds=True, **streams)
    return proc.pid


def run_captured_plan(ctx: ToolContext, plan: dict) -> int:
    """受管日志流模式（captured）：无窗口执行，子进程直接继承 stdout/stderr 管道直连 Rust 高性能日志引擎。

    不经 Python 逐行读写与解码，避免百万行输出（如大型 SVN 更新）时出现额外 CPU/内存开销或管道反压；
    同时通过 FILAUNCHER_STEP_RESULT_JSON 侧通道零损耗回收原子工具上报的标准 error 与 lockHint，
    并将子进程登记到取消表，支持从日志页随时优雅终止整棵进程树。
    """
    import tempfile
    from .runtime import _terminate_on_abort

    flags = (subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW) if os.name == "nt" else 0
    if "argv" in plan:
        args, executable = plan["argv"], None
    else:
        host = str(plan.get("executable") or "")
        args, executable = plan["commandLine"], host if Path(host).is_absolute() else None

    side_fd, side_name = tempfile.mkstemp(prefix="fi-step-res-", suffix=".json")
    os.close(side_fd)
    side_path = Path(side_name)
    try:
        side_path.unlink(missing_ok=True)
    except OSError:
        pass

    env = {**CHILD_ENV, "PYTHONUNBUFFERED": "1", "FILAUNCHER_STEP_RESULT_JSON": str(side_path)}
    if getattr(ctx, "recover_lock", False):
        env["FILAUNCHER_RECOVER_LOCK"] = "1"
    if getattr(ctx, "recover_lock_only", False):
        env["FILAUNCHER_RECOVER_LOCK_ONLY"] = "1"
    sys.stdout.flush()
    sys.stderr.flush()
    try:
        try:
            proc = subprocess.Popen(
                args,
                executable=executable,
                cwd=plan["cwd"],
                env=env,
                creationflags=flags,
                # 不继承 stdin（留给 Rust 发送 cancel 指令），直接继承 stdout/stderr 零拷贝透传给 Rust 管道
                stdin=subprocess.DEVNULL,
                stdout=None,
                stderr=None,
                close_fds=True,
            )
        except FileNotFoundError as exc:
            raise ToolError(f"找不到命令：{plan.get('entry') or args}", exit_code=10, code="TOOL_MISSING") from exc
        except OSError as exc:
            raise ToolError(f"无法启动工具：{exc}", exit_code=10, code="TOOL_MISSING") from exc

        with _terminate_on_abort(proc, stdin_cancel=False):
            code = proc.wait()

        side_payload: dict | None = None
        if side_path.is_file():
            try:
                raw = json.loads(side_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    side_payload = raw
            except (OSError, ValueError):
                side_payload = None
        if side_payload:
            if isinstance(side_payload.get("lockHint"), dict):
                ctx.result_extra["lockHint"] = side_payload["lockHint"]
            if isinstance(side_payload.get("error"), dict):
                ctx.result_extra["error"] = side_payload["error"]

        if code != 0:
            err_obj = (side_payload or {}).get("error") if isinstance(side_payload, dict) else None
            err_code = str(err_obj.get("code") or "") if isinstance(err_obj, dict) else ""
            err_retryable = bool(err_obj.get("retryable")) if isinstance(err_obj, dict) else False
            err_recoverable = bool(err_obj.get("recoverable")) if isinstance(err_obj, dict) else False
            err_data = err_obj.get("data") if isinstance(err_obj, dict) and isinstance(err_obj.get("data"), dict) else None
            summary = str((side_payload or {}).get("summary") or f"工具执行失败（退出码 {code}）")
            raise ToolError(
                summary,
                exit_code=code,
                code=err_code,
                retryable=err_retryable,
                recoverable=err_recoverable,
                data=err_data,
            )
        return code
    finally:
        try:
            side_path.unlink(missing_ok=True)
        except OSError:
            pass


def tracked_occupants(request: dict) -> list[str]:
    """收工复核与占用跟踪同口径：只核 Launcher 登记的会话 pid 是否还活着。
    Lack of matches proves nothing about other processes: those the user checks and handles separately.
    """
    if os.name != "nt":
        return []
    pids = request.get("trackedPids") or []
    if not isinstance(pids, list) or not pids:
        return []
    wanted = {int(p) for p in pids if isinstance(p, (int, float)) and int(p) > 0}
    if not wanted:
        return []
    script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,Name | ConvertTo-Json -Compress"
    result = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
                            capture_output=True, encoding="utf-8", errors="replace", timeout=15)
    if result.returncode:
        raise ToolError("无法检查应用占用，保留工程保护", exit_code=21)
    values = json.loads(result.stdout or "[]")
    if isinstance(values, dict):
        values = [values]
    return [f"{p.get('Name', '')} #{p['ProcessId']}" for p in values if p.get("ProcessId") in wanted]


def hold_options(
    hold_id: str,
    physical: Path,
    label: str,
    *,
    owner_pid: int | None = None,
    ttl: str = "",
    mode: str = "",
) -> list[str]:
    # captured 临时保护传 owner_pid（任务进程退出/崩溃时池 gc 自动回收）；
    # Agent 无状态多轮保护传 ttl（到期自动回收，不绑短命 shell PID），单进程 exec 可同时传 owner_pid + ttl；
    # 长期 GUI 会话保护两者都不传（由 Launcher 占用跟踪空闲宽限期收工，退出 Launcher 不释放工程）。
    opts = ["--hold-id", hold_id, "--expected-path", str(physical), "--label", label]
    if owner_pid:
        opts += ["--owner-pid", str(owner_pid)]
    if ttl:
        opts += ["--ttl", ttl]
    if mode:
        opts += ["--mode", mode]
    return opts


def check_profile(project: dict, profile: dict) -> str:
    app_id = profile.get("id", "")
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,63}", app_id):
        raise ToolError("该应用不适用于当前工程", exit_code=64)
    return app_id


def apply_param_values(profile: dict, variables: dict[str, str | None],
                       param_values: dict | None = None) -> tuple[dict, dict[str, str | None]]:
    """根据工具的 paramDefs 与调用方传入的 paramValues 解析参数：

    - 有传入非空值时采用传入值；否则使用 paramDef.default（支持 {branch} 等变量渲染）。
    - 仍为空且 required=True 时拒绝执行；非必填留空时从 command / params 里连带 --flag 一起剔除。
    - paramValues 中未在 paramDefs 声明的字符串键也写入变量表，便于外部调用方透传。
    """
    raw_defs = profile.get("paramDefs")
    defs = [d for d in raw_defs if isinstance(d, dict) and isinstance(d.get("name"), str) and d["name"]] if isinstance(raw_defs, list) else []
    supplied = {k: v for k, v in param_values.items() if isinstance(k, str) and isinstance(v, str)} if isinstance(param_values, dict) else {}
    if not defs and not supplied:
        return profile, variables

    resolved = dict(variables)
    ignore: list[str] = []
    for item in defs:
        name = item["name"]
        label = str(item.get("label") or name)
        if name in supplied:
            val = supplied[name]
        else:
            default_raw = item.get("default")
            if isinstance(default_raw, str) and default_raw != "":
                val = render(default_raw, resolved) if "{" in default_raw else default_raw
            else:
                val = ""
        if val == "":
            if item.get("required") is True:
                raise ToolError(f"缺少必填参数：{label}（{name}）", exit_code=64)
            ignore.append(name)
        else:
            resolved[name] = val

    defined_names = {d["name"] for d in defs}
    for key, val in supplied.items():
        if key not in defined_names:
            if val == "":
                ignore.append(key)
            else:
                resolved[key] = val

    effective = dict(profile)
    if ignore:
        if isinstance(effective.get("command"), str):
            effective["command"] = strip_ignored_params(effective["command"], ignore)
        if isinstance(effective.get("params"), str):
            effective["params"] = strip_ignored_params(effective["params"], ignore)
    return effective, resolved


def parse_param_options(stdout: str) -> list[dict]:
    """解析动态候选提供器的标准输出 JSON，统一归一化为 [{value, label?, desc?}].

    支持以下格式（可前带普通日志行，自动尝试整段或尾部 JSON）：
    - ["aaa", "bbb"]
    - [{"value": "aaa", "label": "显示名", "desc": "说明"}, ...]
    - {"options": [...]}
    """
    text = (stdout or "").strip()
    if not text:
        return []
    parsed: Any = None
    candidates_text = [text]
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) > 1:
        candidates_text.append(lines[-1])
        for marker in ("[", "{"):
            idx = text.find(marker)
            if idx > 0:
                candidates_text.append(text[idx:])
    for chunk in candidates_text:
        try:
            parsed = json.loads(chunk)
            break
        except json.JSONDecodeError:
            continue
    if parsed is None:
        raise ToolError("动态参数提供器输出的不是合法 JSON", exit_code=64)
    if isinstance(parsed, dict):
        parsed = parsed.get("options")
    if not isinstance(parsed, list):
        raise ToolError("动态参数提供器须输出 JSON 数组或 {\"options\": [...]}", exit_code=64)

    seen: set[str] = set()
    options: list[dict] = []
    for entry in parsed:
        if isinstance(entry, str):
            value = entry
            item: dict = {"value": value}
        elif isinstance(entry, dict) and isinstance(entry.get("value"), str):
            value = entry["value"]
            item = {"value": value}
            if isinstance(entry.get("label"), str) and entry["label"]:
                item["label"] = entry["label"]
            if isinstance(entry.get("desc"), str) and entry["desc"]:
                item["desc"] = entry["desc"]
            elif isinstance(entry.get("description"), str) and entry["description"]:
                item["desc"] = entry["description"]
        else:
            continue
        if not value or value in seen:
            continue
        seen.add(value)
        options.append(item)
        if len(options) >= 200:
            break
    return options


def fetch_param_options(ctx: ToolContext, settings: dict, project: dict | None,
                        provider_id: str, provider_params: str = "",
                        project_root: str = "") -> dict:
    """运行已登记的辅助工具即时获取动态候选列表（只读上下文、短超时、绝不占槽/加保护）。"""
    profile = next((a for a in settings.get("apps", []) if isinstance(a, dict) and a.get("id") == provider_id), None)
    if not isinstance(profile, dict):
        raise ToolError(f"动态参数提供器「{provider_id}」未在工具列表中配置", exit_code=64)

    effective = dict(profile)
    base_params = str(profile.get("params") or "").strip()
    extra = (provider_params or "").strip()
    if extra:
        effective["params"] = f"{base_params} {extra}".strip()

    pool = None
    view = None
    slot = None
    root_str = ""
    physical_str = ""
    branch_str = ""
    if isinstance(project, dict) and project:
        if is_self_managed(project):
            root_str = str(project.get("root") or "")
            physical_str = root_str
            branch_str = str((project.get("inspection") or {}).get("branch") or project.get("branch") or "")
        else:
            branch_str = str(project.get("branch") or "")
            pool = pool_config_for(settings, project)
            insp = project.get("inspection") or {}
            physical_str = str(insp.get("physicalPath") or "")
            logical_str = str(insp.get("path") or "")
            if not logical_str and project.get("poolRoot") and branch_str:
                entry_name = card_link_name(project) or branch_str
                logical_str = str(Path(project["poolRoot"]) / "work" / branch_dir_name(entry_name))
            root_str = logical_str if allow_links(settings) else (physical_str or logical_str)
            if pool and pool.get("root") and Path(str(pool["root"])).is_dir():
                try:
                    view = pool_status(ctx, settings, str(pool["root"]))
                    cid = card_copy_id(project)
                    slot = next((s for s in view.get("slots", [])
                                 if s.get("branch") == branch_str and (s.get("copy") or None) == cid), None)
                    if slot and slot.get("path"):
                        physical_str = str(slot["path"])
                        if not allow_links(settings):
                            root_str = physical_str
                except (ToolError, OSError):
                    pass
    elif project_root.strip():
        root_str = project_root.strip()
        physical_str = root_str
        branch_str = detect_dir_branch(ctx, Path(root_str)) if Path(root_str).is_dir() else ""

    if not root_str or not Path(root_str).is_dir():
        fallback = standalone_dir(ctx, settings, provider_id)
        if not root_str:
            root_str = fallback
        if not physical_str:
            physical_str = root_str
        # 若工程尚未挂槽导致目录不存在，工作目录退回可用目录，避免 Popen cwd 报错。
        if not Path(root_str).is_dir():
            effective["cwd"] = fallback

    variables = launch_variables(
        settings,
        tool_id=provider_id,
        project=project if isinstance(project, dict) and project else None,
        pool=pool,
        view=view,
        slot=slot,
        projectRoot=root_str,
        physicalPath=physical_str or root_str,
        branch=branch_str,
    )
    # Provider 在本地/独立上下文下可能没有 pool.* / slot.* / branch，自动剥离 command 与 params 中空值对应的 --flag {var} 避免渲染报错。
    empty_keys = {
        k for k in ("pool.RootPath", "pool.SvnRoot", "pool.Id", "pool.Tags", "branch", "workcopy.type", "slot.Id", "slot.Revision")
        if not variables.get(k)
    }
    if empty_keys:
        if effective.get("command"):
            effective["command"] = strip_ignored_params(str(effective.get("command") or ""), empty_keys)
        if effective.get("params"):
            effective["params"] = strip_ignored_params(str(effective.get("params") or ""), empty_keys)
    plan = launch_plan(effective, variables)
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    if "argv" in plan:
        args, executable = plan["argv"], None
    else:
        host = str(plan.get("executable") or "")
        args, executable = plan["commandLine"], host if Path(host).is_absolute() else None
    try:
        completed = subprocess.run(
            args,
            executable=executable,
            cwd=plan["cwd"],
            env=CHILD_ENV,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=45,
            creationflags=flags,
        )
    except subprocess.TimeoutExpired as exc:
        raise ToolError(f"动态参数提供器「{provider_id}」超时（超过 45 秒）", exit_code=124) from exc
    except OSError as exc:
        raise ToolError(f"无法启动动态参数提供器「{provider_id}」：{exc}", exit_code=10) from exc

    if completed.returncode != 0:
        err = (completed.stderr or completed.stdout or "").strip().splitlines()
        detail = err[-1] if err else f"exit={completed.returncode}"
        raise ToolError(f"动态参数提供器「{provider_id}」执行失败：{detail}", exit_code=completed.returncode)

    options = parse_param_options(completed.stdout)
    return {"options": options, "summary": f"获取到 {len(options)} 个候选项"}


def open_local(ctx: ToolContext, settings: dict, project: dict, profile: dict, preview: bool,
               param_values: dict | None = None) -> dict:
    """Self-managed direct working copy (SVN / Git / Plain): open the directory as is. No slot, lease or hold."""
    app_id = check_profile(project, profile)
    logical, physical = direct_root(project)
    inspection = inspect_project(ctx, settings, project)
    git = inspection.get("vcs") == "git" or is_git(project)
    base_vars = launch_variables(settings, tool_id=str(profile.get("id") or ""),
                                 project=project,
                                 projectRoot=str(logical),
                                 physicalPath=str(physical),
                                 branch=str(inspection.get("branch") or project.get("branch") or ""))
    effective_profile, final_vars = apply_param_values(profile, base_vars, param_values)
    missing_pool_vars = [k for k in ("pool.RootPath", "pool.SvnRoot", "pool.Id", "pool.Tags", "pool.PresetBranches", "pool.NodePath") if not final_vars.get(k)]
    if missing_pool_vars:
        for key in ("command", "params"):
            if isinstance(effective_profile.get(key), str):
                effective_profile[key] = strip_ignored_params(effective_profile[key], missing_pool_vars)
    plan = launch_plan(effective_profile, final_vars)
    if preview:
        return plan
    if plan.get("runMode") == "captured":
        label = str(profile.get("label") or app_id)
        code = run_captured_plan(ctx, plan)
        return {
            "plan": plan, "acquired": False, "captured": True, "exitCode": code,
            "summary": f"{label} 执行完成",
            "inspection": inspect_project(ctx, settings, project),
        }
    return {
        "deferredLaunch": True, "plan": plan, "acquired": False,
        "summary": "启动请求已发送；Git 工程由你自己管理，Launcher 只显示占用" if git else "启动请求已发送；直连目录由你自己管理，Launcher 只显示占用",
        "sessionMeta": {"executable": plan.get("track", ""), "windowMatch": plan.get("trackWindow", ""),
                        "holdId": "",
                        "paths": [str(logical), str(physical)], "appId": app_id},
        "inspection": inspect_project(ctx, settings, project),
    }

def open_project(ctx: ToolContext, settings: dict, project: dict, profile: dict, preview: bool,
                 approved_slot: str = "", approved_path: str = "",
                 param_values: dict | None = None) -> dict:
    if is_self_managed(project):
        return open_local(ctx, settings, project, profile, preview, param_values)
    app_id = check_profile(project, profile)
    if preview:
        slot, logical, physical = slot_for(ctx, settings, project)
        acquired = False
    else:
        slot, logical, physical, acquired = ensure_slot(ctx, settings, project, approved_slot, approved_path)
    pinned_card = is_pinned_slot(project)
    hold_id = "" if pinned_card else session_hold(project)
    pinned = False
    lease_ours = acquired
    root = open_root(settings, logical, physical)
    captured = False
    try:
        verify_svn(ctx, project, physical, slot)
        pool = pool_config_for(settings, project)
        view = pool_status(ctx, settings, str(pool.get("root") or project["poolRoot"])) if pool else None
        base_vars = launch_variables(settings, tool_id=str(profile.get("id") or ""),
                                     project=project, pool=pool, view=view, slot=slot,
                                     projectRoot=str(root),
                                     physicalPath=str(physical), branch=project["branch"])
        effective_profile, final_vars = apply_param_values(profile, base_vars, param_values)
        plan = launch_plan(effective_profile, final_vars)
        if preview:
            return plan
        captured = plan.get("runMode") == "captured"
        if captured and hold_id:
            # 命令行工具执行期间使用独立临时保护，结束后自动释放，不占用长期 GUI 会话。
            hold_id = f"filauncher:run:{project['id']}:{os.getpid()}"
        # Pin before launch so the slot can't be switched under the starting app.
        if hold_id:
            existing = hold_id in hold_ids(slot)
            pool_call(ctx, settings, project, "hold", hold_options(
                hold_id, physical,
                "FiLauncher 执行工具" if captured else "FiLauncher 开工",
                owner_pid=os.getpid() if captured else None,
            ))
            pinned = not existing
        if lease_ours:
            # The session hold now protects the slot; the lease taken just for this open is not needed.
            pool_call(ctx, settings, project, "release", [])
            lease_ours = False
        if captured:
            try:
                code = run_captured_plan(ctx, plan)
            finally:
                if pinned and hold_id:
                    try:
                        pool_call(ctx, settings, project, "unhold", ["--hold-id", hold_id, "--confirm-closed"])
                    except ToolError as cleanup_err:
                        ctx.progress(f"释放临时保护失败（池引擎将在进程退出后自动回收）：{cleanup_err}")
            prefix = "已自动分配槽位，" if acquired else ""
            label = str(profile.get("label") or app_id)
            return {
                "plan": plan, "acquired": acquired, "captured": True, "exitCode": code,
                "summary": f"{prefix}{label} 执行完成",
                "inspection": inspect_project(ctx, settings, project),
            }
    except Exception:
        # Nothing was started (or captured failed): undo only what this call added.
        try:
            if pinned and not captured:
                pool_call(ctx, settings, project, "unhold", ["--hold-id", hold_id, "--confirm-closed", *(["--release-lease"] if lease_ours else [])])
            elif lease_ours:
                pool_call(ctx, settings, project, "release", [])
        except ToolError as rollback:
            ctx.progress(f"回滚未完成，工程池会在租约到期后回收：{rollback}")
        raise
    prefix = "已自动分配槽位，" if acquired else ""
    return {
        "deferredLaunch": True, "plan": plan, "acquired": acquired,
        "summary": f"{prefix}启动请求已发送；槽位处于固定独占保护状态" if pinned_card else f"{prefix}启动请求已发送；Launcher 会跟踪占用，关闭后空闲超过宽限期自动收工",
        "sessionMeta": {"executable": plan.get("track", ""), "windowMatch": plan.get("trackWindow", ""),
                        "holdId": hold_id,
                        "paths": [str(logical), str(physical)], "appId": app_id},
        "inspection": inspect_project(ctx, settings, project),
    }


_PROJECT_VAR_RE = re.compile(r"\{(?:projectRoot|physicalPath|branch|pool\.|slot\.)")


def effective_project_target(profile: dict) -> str:
    """工具的工程绑定模式：显式配置优先，未配置时按命令/参数/工作目录是否引用工程级变量自动推断。"""
    explicit = str(profile.get("projectTarget") or "").strip().lower()
    if explicit in ("none", "optional", "required"):
        return explicit
    for key in ("command", "params", "cwd"):
        if _PROJECT_VAR_RE.search(str(profile.get(key) or "")):
            return "required"
    return "none"


def detect_dir_branch(ctx: ToolContext, path: Path) -> str:
    """尽力探测任意目录的 Git / SVN 当前分支名，失败返回空串。"""
    try:
        dot_git = path / ".git"
        if dot_git.exists():
            git_dir = dot_git
            if dot_git.is_file():
                first = dot_git.read_text(encoding="utf-8", errors="replace").strip()
                if first.lower().startswith("gitdir:"):
                    raw_dir = first.split(":", 1)[1].strip()
                    git_dir = (path / raw_dir).resolve()
            head_file = git_dir / "HEAD"
            if head_file.is_file():
                head = head_file.read_text(encoding="utf-8", errors="replace").strip()
                if head.startswith("ref: refs/heads/"):
                    return head[len("ref: refs/heads/"):].strip()
                return ""
        if (path / ".svn").is_dir():
            return str(local_svn(ctx, path).get("branch") or "")
    except Exception:
        pass
    return ""


def run_standalone_app(ctx: ToolContext, settings: dict, profile: dict, *,
                       project: dict | None = None, project_root: str = "",
                       param_values: dict | None = None, preview: bool = False,
                       approved_slot: str = "", approved_path: str = "") -> dict:
    """脱离工程卡片独立运行工具：
    - 指定了已登记工程卡 project → 直接走 open_project（池化工程自动挂槽+保护，本地/Git 直接打开）；
    - 指定了任意目录 project_root → 校验绝对路径并注入 L0+L1 变量后启动；
    - 两者皆未指定 → 仅当 projectTarget != required 时以 L0 变量独立启动。
    """
    if isinstance(project, dict) and project.get("id"):
        return open_project(ctx, settings, project, profile, preview, approved_slot, approved_path, param_values)

    app_id = str(profile.get("id") or "").strip()
    target_mode = effective_project_target(profile)
    raw_root = (project_root or "").strip()
    effective_profile = dict(profile)

    if raw_root:
        target_path = Path(raw_root)
        if not target_path.is_absolute():
            raise ToolError(f"目标目录必须是绝对路径：{raw_root}", exit_code=64)
        resolved = target_path.resolve()
        # 若目录尚未创建（如首次 clone/checkout），工作目录回退到已存在的父目录或 standalone_dir
        exists = resolved.is_dir()
        cwd_fallback = str(resolved) if exists else (str(resolved.parent) if resolved.parent.is_dir() else standalone_dir(ctx, settings, app_id))
        if not exists and "{projectRoot}" in str(effective_profile.get("cwd") or "{projectRoot}"):
            effective_profile["cwd"] = cwd_fallback
        branch = detect_dir_branch(ctx, resolved) if exists else ""
        base_vars = launch_variables(
            settings,
            tool_id=app_id,
            projectRoot=str(resolved),
            physicalPath=str(resolved),
            branch=branch,
        )
    else:
        if target_mode == "required":
            label = str(profile.get("label") or app_id or "工具")
            raise ToolError(f"「{label}」需要指定目标工程或目录才能运行", exit_code=64)
        fallback = standalone_dir(ctx, settings, app_id)
        if not effective_profile.get("cwd") or _PROJECT_VAR_RE.search(str(effective_profile.get("cwd") or "")):
            effective_profile["cwd"] = fallback
        base_vars = launch_variables(
            settings,
            tool_id=app_id,
            projectRoot="",
            physicalPath="",
            branch="",
        )

    effective_profile, final_vars = apply_param_values(effective_profile, base_vars, param_values)
    # 可选工程/池模式下未注入对应变量时，温和剥离空的 {projectRoot}/{branch}/{pool.*} 开关
    if not raw_root:
        for key in ("command", "params"):
            if isinstance(effective_profile.get(key), str):
                effective_profile[key] = strip_ignored_params(effective_profile[key], ["projectRoot", "physicalPath", "branch"])
    missing_pool_vars = [k for k in ("pool.RootPath", "pool.SvnRoot", "pool.Id", "pool.Tags", "pool.PresetBranches", "pool.NodePath") if not final_vars.get(k)]
    if missing_pool_vars:
        for key in ("command", "params"):
            if isinstance(effective_profile.get(key), str):
                effective_profile[key] = strip_ignored_params(effective_profile[key], missing_pool_vars)
    plan = launch_plan(effective_profile, final_vars)
    if preview:
        return plan
    label = str(profile.get("label") or app_id)
    target_desc = f"（目标：{raw_root}）" if raw_root else "（独立运行）"
    if plan.get("runMode") == "captured":
        code = run_captured_plan(ctx, plan)
        return {"plan": plan, "acquired": False, "captured": True, "exitCode": code,
                "summary": f"{label} 执行完成{target_desc}"}
    return {"deferredLaunch": True, "plan": plan, "acquired": False, "summary": f"{label} 启动请求已发送{target_desc}"}


def run_tool(ctx: ToolContext, settings: dict, project: dict, tool_id: str, params: dict,
             request: dict | None = None, approved_slot: str = "", approved_path: str = "") -> dict:
    request = request or {}
    if tool_id not in TOOL_IDS:
        raise ToolError("该工具未暴露给 Launcher", exit_code=64)
    from .tools import TOOLS
    params = {**params, "toolDir": params.get("toolDir") or tool_dir_for(settings, tool_id)}
    # 定时执行器不占槽、不加会话保护：按步骤序列编排工具，可关联项目集也可独立运行。
    root_str = str(project.get("poolRoot") or project.get("root") or "")
    root = Path(root_str) if root_str else Path.cwd()
    payload = {
        "settings": settings,
        "set": request.get("set"),
        "projects": request.get("projects"),
        "steps": request.get("steps"),
        "label": request.get("label") or "",
    }
    result = TOOLS[tool_id](ToolContext(project_root=root, dry_run=ctx.dry_run), params | payload)
    if isinstance(result, dict):
        return {"summary": result.get("summary", "操作完成"), **result}
    return {"summary": str(result)}


def update_project(ctx: ToolContext, settings: dict, project: dict) -> dict:
    """Manual update of one branch: 优先走池配置的 prepareTool，否则走通用 svn-workcopy.mjs。"""
    slot, _, physical = slot_for(ctx, settings, project)
    verify_svn(ctx, project, physical, slot)
    root = pool_root(project)
    pool_cfg = pool_config_for(settings, project)
    view = pool_status(ctx, settings, root) if Path(root).is_dir() else None
    wc_type = _infer_workcopy_type(pool_cfg, _read_pool_toml_tags(root), str(physical))
    _run_pool_prepare_hook(ctx, settings, project, pool_cfg, view, slot, physical, workcopy_type=wc_type)
    _run_post_mount_hooks(ctx, settings, project, pool_cfg, view, slot, physical)
    return {"summary": f"{project['branch']} 已更新", "skipped": False,
            "inspection": inspect_project(ctx, settings, project)}


def wait_launch_plan(ctx: ToolContext, plan: dict):
    """按「应用启动」的同一份启动计划执行命令并等待退出；直连父进程管道以保障百万行输出零反压。"""
    from .runtime import CommandResult
    code = run_captured_plan(ctx, plan)
    return CommandResult(code, "", "", ())


def schedule_steps(explicit: list | None) -> list[dict]:
    """步骤序列：工具 ID 字符串，或 {id, params?, use?, literal?, ignore?}。

    允许同一工具在序列中出现多次（可各自携带不同参数与变量绑定）。
    use/literal/ignore 是「变量绑定」：use[name] 取变量表里的某个来源变量，
    literal[name] 是手填字面量，ignore 里的变量不产生参数。
    """
    raw = explicit if isinstance(explicit, list) else []
    if len(raw) > 32:
        raise ToolError("定时任务步骤最多 32 项", exit_code=64)
    steps: list[dict] = []
    for item in raw:
        if isinstance(item, str) and item:
            entry = {"id": item, "params": "", "use": {}, "literal": {}, "ignore": []}
        elif isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]:
            params = item.get("params")
            mapping = lambda value: {k: v for k, v in value.items() if isinstance(k, str) and isinstance(v, str)} if isinstance(value, dict) else {}
            entry = {"id": item["id"], "params": params if isinstance(params, str) else "",
                     "use": mapping(item.get("use")), "literal": mapping(item.get("literal")),
                     "ignore": [v for v in item.get("ignore", []) if isinstance(v, str)] if isinstance(item.get("ignore"), list) else []}
        else:
            raise ToolError("定时任务步骤须为工具 ID 字符串或 {id, params}", exit_code=64)
        steps.append(entry)
    return steps


maintenance_steps = schedule_steps


def maintenance_tool(settings: dict, tool_id: str) -> dict:
    profile = next((a for a in settings.get("apps", []) if a.get("id") == tool_id), None)
    if not isinstance(profile, dict):
        raise ToolError(f"定时任务步骤 {tool_id} 未在「工具」里配置", exit_code=64)
    return profile


def bound_variables(step: dict, variables: dict[str, str | None]) -> dict[str, str | None]:
    """把步骤的 use/literal 绑定解析成变量表：use 取来源变量的值，literal 是字面量。

    被忽略的变量不进变量表；同名绑定覆盖变量表里原有的同名键。
    """
    result = dict(variables)
    for name, source in (step.get("use") or {}).items():
        if name in (step.get("ignore") or []):
            continue
        if source not in variables:
            raise ToolError(f"变量 {name} 的来源 {{{source}}} 不在可用变量里", exit_code=64)
        result[name] = variables[source]
    for name, text in (step.get("literal") or {}).items():
        if name not in (step.get("ignore") or []):
            result[name] = text
    return result


def strip_ignored_params(text: str, ignore: list[str]) -> str:
    """从参数文本里删掉被忽略变量的参数片段：`--flag {name}`、`-flag {name}` 或独立 `{name}`。

    忽略的语义是「不传这个参数」，而不是传空值；因此连前导开关一起去掉。
    """
    for name in ignore:
        text = re.sub(rf"(?<!\S)--?[^\s{{}}]+\s*\{{{re.escape(name)}\}}", "", text)
        text = text.replace("{" + name + "}", "")
    return " ".join(text.split())


def build_step_plan(settings: dict, profile: dict, variables: dict[str, str | None], step: dict | None = None,
                    *, drop_empty_project_vars: bool = False) -> dict:
    """将单条原子步骤（含 params / use / literal / ignore / outerParams）渲染为标准 launch_plan。"""
    step = step or {}
    effective = dict(profile)
    params = str(profile.get("params") or "").strip()
    ignore = list(step.get("ignore") or [])
    params = strip_ignored_params(params, ignore)
    extra = str(step.get("params") or "").strip()
    if extra:
        params = f"{params} {extra}".strip()
    effective["params"] = params

    # 合入外层链透传下来的非空参数（不覆盖宿主注入的核心变量）
    base_vars = dict(variables)
    outer_params = step.get("outerParams")
    if isinstance(outer_params, dict):
        for k, v in outer_params.items():
            if isinstance(k, str) and isinstance(v, str) and v != "" and k not in base_vars:
                base_vars[k] = v

    bound = bound_variables(step, base_vars)
    auto_ignore: list[str] = []
    raw_defs = profile.get("paramDefs")
    if isinstance(raw_defs, list):
        for item in raw_defs:
            if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"]:
                continue
            name = item["name"]
            if name in ignore or name in bound:
                continue
            default_raw = item.get("default")
            if isinstance(default_raw, str) and default_raw != "":
                bound[name] = render(default_raw, bound) if "{" in default_raw else default_raw
            elif item.get("required") is True:
                raise ToolError(f"步骤缺少必填参数：{item.get('label') or name}（{name}）", exit_code=64)
            else:
                auto_ignore.append(name)
    if drop_empty_project_vars:
        for pv in ("projectRoot", "physicalPath", "branch"):
            if not bound.get(pv) and pv not in auto_ignore:
                auto_ignore.append(pv)
    all_ignore = [*ignore, *[n for n in auto_ignore if n not in ignore]]
    for pk in ("pool.RootPath", "pool.SvnRoot", "pool.Id", "pool.Tags", "pool.PresetBranches", "pool.NodePath"):
        if not bound.get(pk) and pk not in all_ignore:
            all_ignore.append(pk)
    if all_ignore:
        if isinstance(effective.get("command"), str):
            effective["command"] = strip_ignored_params(effective["command"], all_ignore)
        effective["params"] = strip_ignored_params(effective["params"], all_ignore)
    return launch_plan(effective, bound)


def run_maintenance_tool(ctx: ToolContext, settings: dict, profile: dict, variables: dict[str, str | None], label: str, step: dict | None = None) -> str:
    plan = build_step_plan(settings, profile, variables, step)
    result = wait_launch_plan(ctx, plan)
    return f"{label}：完成 exit={result.returncode}"


def execute_chain_step(ctx: ToolContext, settings: dict, project: dict | None, step: dict, *,
                       project_root: str = "", schedule_mode: bool = False,
                       approved_slot: str = "", approved_path: str = "") -> dict:
    """执行工具链或定时任务流水线中的单个原子步骤，覆盖全部 4 类运行目标：
    1. 已登记池化/副本工程卡（schedule_mode 下未挂槽跳过，主动触发下自动 ensure_slot 并加临时保护）
    2. 已登记本地 SVN / Git 工程卡
    3. 脱离卡片指定的任意绝对路径 project_root
    4. 无工程独立运行
    """
    norm_steps = schedule_steps([step])
    norm_step = norm_steps[0]
    if isinstance(step, dict) and isinstance(step.get("outerParams"), dict):
        norm_step["outerParams"] = step["outerParams"]
    step_id = norm_step["id"]
    profile = maintenance_tool(settings, step_id)
    label = str(profile.get("label") or step_id)

    has_card = isinstance(project, dict) and bool(project.get("id")) and project.get("origin") not in ("tool", "schedule", None, "")

    if has_card and is_self_managed(project):
        logical, physical = direct_root(project)
        insp = inspect_project(ctx, settings, project)
        variables = launch_variables(
            settings,
            tool_id=step_id,
            project=project,
            projectRoot=str(logical),
            physicalPath=str(physical),
            branch=str(insp.get("branch") or project.get("branch") or ""),
        )
        plan = build_step_plan(settings, profile, variables, norm_step)
        code = run_captured_plan(ctx, plan)
        return {
            "summary": f"{label} 完成",
            "plan": plan,
            "exitCode": code,
            "inspection": inspect_project(ctx, settings, project),
        }

    if has_card:
        # 已登记池化 / 任务副本工程卡
        branch = str(project.get("branch") or "")
        pool = pool_config_for(settings, project)
        if schedule_mode:
            if not pool:
                raise ToolError("找不到所属工程池配置", exit_code=20)
            p_root = str(pool.get("root") or project.get("poolRoot") or "")
            view = pool_status(ctx, settings, p_root)
            cid = card_copy_id(project)
            slot = next((s for s in view.get("slots", [])
                         if s.get("branch") == branch and s.get("phase") == "ready"
                         and (s.get("copy") or None) == cid and s.get("path")), None)
            override_root = (project_root or "").strip()
            if override_root:
                physical = Path(override_root)
                should_hold = (
                    slot is not None
                    and os.path.normcase(str(physical)) == os.path.normcase(str(slot.get("path") or ""))
                )
            else:
                if slot is None:
                    ctx.log(f"[SKIP] {label} / {branch}：未挂槽或未就绪")
                    return {"summary": "跳过（未挂槽或未就绪）", "skipped": True}
                physical = Path(slot["path"])
                should_hold = True
            ident = {"poolRoot": p_root, "branch": branch, **({"copyId": cid} if cid else {}),
                     "pinnedSlot": is_pinned_slot(project)}
            hold_id = operation_hold({"id": f"schedule:{slot.get('id')}"}) if should_hold and slot else ""
            if should_hold and hold_id:
                pool_call(ctx, settings, ident, "hold", hold_options(hold_id, physical, "FiLauncher 定时任务", owner_pid=os.getpid()))
            try:
                variables = launch_variables(
                    settings,
                    tool_id=step_id,
                    project=project,
                    pool=pool,
                    view=view,
                    slot=slot,
                    projectRoot=str(physical),
                    physicalPath=str(physical),
                    branch=branch,
                )
                plan = build_step_plan(settings, profile, variables, norm_step)
                code = run_captured_plan(ctx, plan)
            finally:
                if should_hold and hold_id:
                    try:
                        pool_call(ctx, settings, ident, "unhold", ["--hold-id", hold_id, "--confirm-closed"])
                    except ToolError as cleanup_err:
                        ctx.progress(f"释放临时保护失败（池引擎将在进程退出后自动回收）：{cleanup_err}")
            return {"summary": f"{label} 完成", "plan": plan, "exitCode": code}

        # 用户主动触发的池化工程卡工具链
        slot, logical, physical, acquired = ensure_slot(ctx, settings, project, approved_slot, approved_path)
        root = open_root(settings, logical, physical)
        hold_id = "" if is_pinned_slot(project) else f"filauncher:chain:{project['id']}:{os.getpid()}"
        pinned = False
        lease_ours = acquired
        try:
            verify_svn(ctx, project, physical, slot)
            view = pool_status(ctx, settings, str((pool or {}).get("root") or project["poolRoot"])) if pool else None
            variables = launch_variables(
                settings,
                tool_id=step_id,
                project=project,
                pool=pool,
                view=view,
                slot=slot,
                projectRoot=str(root),
                physicalPath=str(physical),
                branch=branch,
            )
            plan = build_step_plan(settings, profile, variables, norm_step)
            if hold_id:
                existing = hold_id in hold_ids(slot)
                pool_call(ctx, settings, project, "hold", hold_options(
                    hold_id, physical, "FiLauncher 工具链步骤", owner_pid=os.getpid(),
                ))
                pinned = not existing
            if lease_ours:
                pool_call(ctx, settings, project, "release", [])
                lease_ours = False
            try:
                code = run_captured_plan(ctx, plan)
            finally:
                if pinned and hold_id:
                    try:
                        pool_call(ctx, settings, project, "unhold", ["--hold-id", hold_id, "--confirm-closed"])
                    except ToolError as cleanup_err:
                        ctx.progress(f"释放临时保护失败（池引擎将在进程退出后自动回收）：{cleanup_err}")
            prefix = "已自动分配槽位，" if acquired else ""
            return {
                "summary": f"{prefix}{label} 完成",
                "plan": plan,
                "acquired": acquired,
                "exitCode": code,
                "inspection": inspect_project(ctx, settings, project),
            }
        except Exception:
            if lease_ours:
                try:
                    pool_call(ctx, settings, project, "release", [])
                except ToolError:
                    pass
            raise

    # 脱离卡片指定任意绝对路径，或无工程独立运行
    raw_root = (project_root or "").strip()
    effective_profile = dict(profile)
    if raw_root:
        target_path = Path(raw_root)
        if not target_path.is_absolute():
            raise ToolError(f"目标目录必须是绝对路径：{raw_root}", exit_code=64)
        resolved = target_path.resolve()
        exists = resolved.is_dir()
        cwd_fallback = str(resolved) if exists else (str(resolved.parent) if resolved.parent.is_dir() else standalone_dir(ctx, settings, step_id))
        if not exists and "{projectRoot}" in str(effective_profile.get("cwd") or "{projectRoot}"):
            effective_profile["cwd"] = cwd_fallback
        branch = detect_dir_branch(ctx, resolved) if exists else ""
        variables = launch_variables(
            settings,
            tool_id=step_id,
            projectRoot=str(resolved),
            physicalPath=str(resolved),
            branch=branch,
        )
        plan = build_step_plan(settings, effective_profile, variables, norm_step)
    else:
        if effective_project_target(profile) == "required":
            raise ToolError(f"步骤「{label}」需要指定目标工程或目录才能运行", exit_code=64)
        fallback = standalone_dir(ctx, settings, step_id)
        if not effective_profile.get("cwd") or _PROJECT_VAR_RE.search(str(effective_profile.get("cwd") or "")):
            effective_profile["cwd"] = fallback
        variables = launch_variables(
            settings,
            tool_id=step_id,
            projectRoot="",
            physicalPath="",
            branch="",
        )
        plan = build_step_plan(settings, effective_profile, variables, norm_step, drop_empty_project_vars=True)
    code = run_captured_plan(ctx, plan)
    return {"summary": f"{label} 完成", "plan": plan, "exitCode": code}


def preview_chain(ctx: ToolContext, settings: dict, project: dict | None, steps: list, *,
                  project_root: str = "") -> dict:
    """预览工具链全部展平原子步骤的最终命令行，返回兼容现有预览窗口的结构。"""
    has_card = isinstance(project, dict) and bool(project.get("id")) and project.get("origin") not in ("tool", "schedule", None, "")
    pool = None
    view = None
    slot = None
    root_str = ""
    physical_str = ""
    branch_str = ""
    drop_empty = False

    if has_card:
        if is_self_managed(project):
            logical, physical = direct_root(project)
            insp = inspect_project(ctx, settings, project)
            root_str, physical_str = str(logical), str(physical)
            branch_str = str(insp.get("branch") or project.get("branch") or "")
        else:
            slot, logical, physical = slot_for(ctx, settings, project)
            verify_svn(ctx, project, physical, slot)
            root_str = str(open_root(settings, logical, physical))
            physical_str = str(physical)
            branch_str = str(project.get("branch") or "")
            pool = pool_config_for(settings, project)
            view = pool_status(ctx, settings, str((pool or {}).get("root") or project["poolRoot"])) if pool else None
    elif (project_root or "").strip():
        target_path = Path(project_root.strip())
        if not target_path.is_absolute():
            raise ToolError(f"目标目录必须是绝对路径：{project_root}", exit_code=64)
        resolved = target_path.resolve()
        root_str = str(resolved)
        physical_str = str(resolved)
        branch_str = detect_dir_branch(ctx, resolved) if resolved.is_dir() else ""
    else:
        drop_empty = True

    rendered_steps: list[dict] = []
    lines: list[str] = []
    for idx, raw_step in enumerate(steps or []):
        norm = schedule_steps([raw_step])[0]
        if isinstance(raw_step, dict) and isinstance(raw_step.get("outerParams"), dict):
            norm["outerParams"] = raw_step["outerParams"]
        sid = norm["id"]
        profile = maintenance_tool(settings, sid)
        slabel = str(profile.get("label") or sid)
        eff = dict(profile)
        if drop_empty:
            fallback = standalone_dir(ctx, settings, sid)
            if not eff.get("cwd") or _PROJECT_VAR_RE.search(str(eff.get("cwd") or "")):
                eff["cwd"] = fallback
        elif root_str and not Path(root_str).is_dir() and "{projectRoot}" in str(eff.get("cwd") or "{projectRoot}"):
            parent = Path(root_str).parent
            eff["cwd"] = str(parent) if parent.is_dir() else standalone_dir(ctx, settings, sid)
        variables = launch_variables(
            settings,
            tool_id=sid,
            project=project if has_card else None,
            pool=pool,
            view=view,
            slot=slot,
            projectRoot=root_str,
            physicalPath=physical_str,
            branch=branch_str,
        )
        plan = build_step_plan(settings, eff, variables, norm, drop_empty_project_vars=drop_empty)
        cmd_line = str(plan.get("commandLine") or "")
        chain_path = raw_step.get("chainPath") if isinstance(raw_step, dict) and isinstance(raw_step.get("chainPath"), list) else []
        rendered_steps.append({
            "index": idx,
            "id": sid,
            "label": slabel,
            "chainPath": chain_path,
            "commandLine": cmd_line,
            "cwd": str(plan.get("cwd") or ""),
        })
        lines.append(f"[{idx + 1}/{len(steps)}] {slabel}: {cmd_line}")

    return {
        "chain": True,
        "steps": rendered_steps,
        "commandLine": "\n".join(lines) if lines else "（工具链为空，没有可执行步骤）",
        "cwd": rendered_steps[0]["cwd"] if rendered_steps else root_str,
        "runMode": "captured",
        "summary": f"工具链预览（共 {len(rendered_steps)} 步）",
    }


def standalone_dir(ctx: ToolContext, settings: dict, tool_id: str) -> str:
    """无关联工程池时为独立定时步骤提供可用的默认工作目录。"""
    candidates = [
        tool_dir_for(settings, tool_id),
        str((settings.get("runtime") or {}).get("toolsetRoot") or ""),
        str(ctx.project_root) if ctx.project_root else "",
    ]
    for raw in candidates:
        if raw and Path(raw).is_dir():
            return raw
    return str(Path.cwd())


def execute_step(ctx: ToolContext, settings: dict, target_set: dict | None,
                 projects: list[dict], step: dict, *, pool_views: dict[str, dict] | None = None) -> dict:
    """执行定时任务中的单个工具步骤。

    不关联项目集时直接执行一次；关联项目集时对集合命中的每个就绪工程逐一执行
    （池化工程自动加槽位保护并注入池/槽变量，本地/Git 工程直接在其目录执行）。
    """
    step_id = step["id"]
    profile = maintenance_tool(settings, step_id)
    details, errors = [], []
    if not isinstance(target_set, dict):
        base_dir = standalone_dir(ctx, settings, step_id)
        ctx.progress(f"执行工具 {step_id}：独立运行")
        try:
            details.append(run_maintenance_tool(ctx, settings, profile,
                launch_variables(settings, tool_id=step_id,
                                 projectRoot=base_dir, physicalPath=base_dir), "执行", step))
        except (ToolError, OSError) as exc:
            ctx.log(f"[ERR] {step_id} 失败：{exc}")
            errors.append(str(exc))
            details.append(f"执行：失败 {exc}")
        return {"summary": f"{step_id}：执行 {len(details) - len(errors)} 项，失败 {len(errors)}",
                "ok": not errors, "errors": errors, "details": details}

    views_cache = pool_views if pool_views is not None else {}

    def get_view(pool: dict) -> dict:
        root = str(pool.get("root") or "")
        if not root or not Path(root).is_dir():
            raise ToolError(f"工程池目录不可访问：{root or pool.get('id') or '?'}", exit_code=20)
        key = root.strip().rstrip("/\\").lower()
        if key not in views_cache:
            views_cache[key] = pool_status(ctx, settings, root)
        return views_cache[key]

    ran, skipped = 0, 0
    targets = [p for p in projects if isinstance(p, dict)
               and p.get("origin") != "copy" and not is_pinned_slot(p)]
    if not targets:
        ctx.log(f"[SKIP] {step_id}：项目集未命中任何工程")
        return {"summary": f"{step_id}：项目集未命中任何工程，跳过", "ok": True, "errors": [], "details": []}
    by_id = {str(p.get("id") or ""): p for p in (settings.get("pools") or []) if isinstance(p, dict) and p.get("id")}
    for proj in targets:
        origin = str(proj.get("origin") or "pool")
        if is_self_managed(proj):
            root = str(proj.get("root") or "")
            name = str(proj.get("name") or root or "?")
            if not root or not Path(root).is_dir():
                skipped += 1
                ctx.log(f"[SKIP] {step_id} / {name}：目录不可访问（{root or '空路径'}）")
                details.append(f"{name}：跳过（目录不可访问）")
                continue
            ctx.progress(f"执行工具 {step_id}：{name}")
            try:
                details.append(run_maintenance_tool(ctx, settings, profile,
                    launch_variables(settings, tool_id=step_id, project=proj,
                                     projectRoot=root, physicalPath=root,
                                     branch=str(proj.get("branch") or "")),
                    name, step))
                ran += 1
            except (ToolError, OSError) as exc:
                ctx.log(f"[ERR] {step_id} / {name} 失败：{exc}")
                errors.append(f"{name}：{exc}")
                details.append(f"{name}：失败 {exc}")
        else:
            branch = str(proj.get("branch") or "")
            name = str(proj.get("name") or branch or "?")
            pool = pool_config_for(settings, proj) or by_id.get(str(proj.get("poolId") or ""))
            if not pool:
                ctx.log(f"[ERR] {step_id} / {name} 失败：找不到所属工程池配置")
                errors.append(f"{name}：找不到所属工程池配置")
                details.append(f"{name}：失败 找不到所属工程池配置")
                continue
            try:
                view = get_view(pool)
                cid = card_copy_id(proj)
                slot = next((s for s in view.get("slots", [])
                             if s.get("branch") == branch and s.get("phase") == "ready"
                             and (s.get("copy") or None) == cid and s.get("path")), None)
                if slot is None:
                    skipped += 1
                    ctx.log(f"[SKIP] {step_id} / {name}：未挂槽或未就绪")
                    details.append(f"{name}：跳过（未挂槽或未就绪）")
                    continue
                root = str(pool.get("root") or "")
                physical = Path(slot["path"])
                ident = {"poolRoot": root, "branch": branch, **({"copyId": cid} if cid else {}),
                         "pinnedSlot": is_pinned_slot(proj)}
                ctx.progress(f"执行工具 {step_id}：{slot.get('id') or ''} {branch}")
                hold_id = operation_hold({"id": f"schedule:{slot.get('id')}"})
                pool_call(ctx, settings, ident, "hold", hold_options(hold_id, physical, "FiLauncher 定时任务", owner_pid=os.getpid()))
                try:
                    details.append(f"{slot.get('id') or '?'}：{run_maintenance_tool(ctx, settings, profile,
                        launch_variables(settings, tool_id=step_id, project=proj, pool=pool, view=view, slot=slot,
                                         projectRoot=str(physical), physicalPath=str(physical),
                                         branch=branch),
                        branch or name, step)}")
                    ran += 1
                finally:
                    pool_call(ctx, settings, ident, "unhold", ["--hold-id", hold_id, "--confirm-closed"])
            except (ToolError, OSError) as exc:
                ctx.log(f"[ERR] {step_id} / {name} 失败：{exc}")
                errors.append(f"{name}：{exc}")
                details.append(f"{name}：失败 {exc}")

    suffix = f"，跳过 {skipped}" if skipped else ""
    return {"summary": f"{step_id}：执行 {ran} 项，失败 {len(errors)}{suffix}",
            "ok": not errors, "errors": errors, "details": details}


maintain_step = execute_step


def cmd_schedule_run(ctx: ToolContext, args: dict):
    """通用定时任务执行器：按编排的工具顺序与参数依次执行，不限定业务用途。"""
    settings = args.get("settings") or {}
    target_set = args.get("set") if isinstance(args.get("set"), dict) and args.get("set") else None
    projects = [p for p in (args.get("projects") or []) if isinstance(p, dict)]
    order = schedule_steps(args.get("steps"))
    ids = [s["id"] for s in order]
    title = str(args.get("label") or (target_set.get("label") if target_set else "") or "定时任务")
    ctx.progress(f"定时任务 {title}：{' → '.join(ids) or '（无步骤）'}")
    reports, step_results, segments, failures = {}, [], [], []
    pool_views: dict[str, dict] = {}
    for index, step in enumerate(order):
        try:
            outcome = execute_step(ctx, settings, target_set, projects, step, pool_views=pool_views)
        except ToolError as exc:
            ctx.log(f"[ERR] {step['id']} 失败：{exc}")
            outcome = {"summary": f"失败：{exc}", "ok": False, "errors": [str(exc)], "details": []}
        key = step["id"] if step["id"] not in reports else f"{step['id']}#{index + 1}"
        reports[key] = outcome
        step_results.append({"index": index, "id": step["id"], **outcome})
        raw_summary = str(outcome.get("summary") or "")
        prefix = f"{step['id']}："
        formatted = raw_summary if raw_summary.startswith(prefix) else f"{prefix}{raw_summary}"
        segments.append(formatted)
        if not outcome.get("ok"):
            failures.append(formatted)
    summary = "；".join(segments) or "定时任务完成"
    return {"summary": summary, "failed": bool(failures), "steps": reports,
            "stepResults": step_results, "failures": failures}


def release_project(ctx: ToolContext, settings: dict, project: dict, request: dict) -> dict:
    if request.get("confirmedClosed") is not True:
        raise ToolError("请先关闭工程相关应用并明确确认收工", exit_code=21)
    extra = request.get("holdIds") or []
    if not isinstance(extra, list) or not all(isinstance(h, str) and h.startswith(HOLD_PREFIX) for h in extra):
        raise ToolError("只能解除 FiLauncher 自己的保护", exit_code=64)
    prefix = "空闲超时自动收工：" if request.get("auto") else ""
    slot = find_slot(ctx, settings, project)
    if slot is None:
        return {"summary": prefix + "分支未挂槽，无需收工", "released": [], "leaseReleased": False,
                "inspection": inspect_project(ctx, settings, project)}
    occupants = tracked_occupants(request)
    if occupants:
        raise ToolError("仍发现工程占用：" + ", ".join(occupants), exit_code=21)
    ours = {session_hold(project), operation_hold(project), *extra}
    holds = [h for h in hold_ids(slot) if h in ours]
    # Only a lease this Launcher took is ours to drop; other consumers' leases stay.
    drop_lease = (slot.get("lease") or {}).get("tag") == LEASE_TAG
    for index, hold_id in enumerate(holds):
        last = index == len(holds) - 1
        pool_call(ctx, settings, project, "unhold", ["--hold-id", hold_id, "--confirm-closed", *(["--release-lease"] if last and drop_lease else [])])
    if drop_lease and not holds:
        pool_call(ctx, settings, project, "release", [])
    if holds or drop_lease:
        parts = [f"解除 {len(holds)} 项保护"] if holds else []
        parts.append("释放租约" if drop_lease else "租约不属于 Launcher，保留")
        summary = prefix + "已收工：" + "，".join(parts)
    else:
        summary = prefix + "没有 Launcher 的保护或租约，无需收工"
    return {"summary": summary, "released": holds, "leaseReleased": drop_lease, "inspection": inspect_project(ctx, settings, project)}


def create_copy(ctx: ToolContext, settings: dict, project: dict, revision: int | None = None,
                approved_slot: str = "", approved_path: str = "") -> dict:
    mounted = mount_branch(ctx, settings, project, approved_slot, approved_path, revision)
    inspection = inspect_project(ctx, settings, project)
    if inspection["state"] != "ready":
        raise ToolError(f"任务副本尚未通过工程核验：{inspection.get('reason', '')}；可结束该任务解除保护", exit_code=20)
    out: dict = {"summary": "任务副本已就绪", "inspection": inspection, "acquired": True}
    if isinstance(mounted, dict):
        if isinstance(mounted.get("pool"), dict):
            out["pool"] = mounted["pool"]
        if isinstance(mounted.get("vhdxCreated"), dict):
            out["vhdxCreated"] = mounted["vhdxCreated"]
    return out


def finish_copy(ctx: ToolContext, settings: dict, project: dict, request: dict) -> dict:
    if (not is_copy(project) and not is_pinned_slot(project)) or request.get("confirmedClosed") is not True:
        raise ToolError("请先关闭相关应用并确认归还槽位", exit_code=21)
    occupants = tracked_occupants(request)
    if occupants:
        raise ToolError("仍发现工程占用：" + ", ".join(occupants), exit_code=21)
    res = release_card_slot(ctx, settings, project, clear_link=True)
    return {**res, "summary": "任务已结束；工作副本原地保留，之后由工程池按需使用"}


def set_card_link(ctx: ToolContext, settings: dict, project: dict, link_name: str) -> dict:
    """原子更新已挂槽工程池卡片的独立入口链接名（work/<name>）。"""
    root = pool_root(project)
    slot = find_slot(ctx, settings, project)
    if slot is None:
        return {"summary": "分支未挂槽，将在下次分配槽位时使用新入口名", "skipped": True, "pool": pool_status(ctx, settings, root)}
    result = pool_call(ctx, settings, project, "set-link", ["--link-name", link_name])
    view = result.get("pool") or pool_status(ctx, settings, root)
    return {"summary": result.get("summary") or result.get("detail") or "已更新入口链接", "pool": view}


def set_card_pin(ctx: ToolContext, settings: dict, project: dict, *, pinned: bool, request: dict) -> dict:
    """切换工程池卡片的「固定独占槽位」状态，同步挂载或解除槽位持久保护锁。"""
    root = pool_root(project)
    slot = find_slot(ctx, settings, project)
    if slot is None:
        return {
            "summary": "已更新槽位策略（当前未挂槽，下次分配槽位时生效）",
            "skipped": True,
            "pool": pool_status(ctx, settings, root),
        }
    if pinned:
        physical = str(slot.get("path") or "")
        if not physical:
            raise ToolError("槽位缺少实际路径，无法加固定独占锁", exit_code=20)
        res = pool_call(ctx, settings, project, "hold", hold_options(
            pin_hold(project), Path(physical), "FiLauncher 固定独占",
        ))
        view = res.get("pool") or pool_status(ctx, settings, root)
        return {"summary": f"已锁定独占槽位 {slot.get('id', '')}", "pool": view}

    # 解锁：解除该卡所有持久独占锁（pin + 历史 task），保留物理槽位供池弹性调度。
    present = set(hold_ids(slot))
    to_remove = [h for h in all_pin_holds(project) if h in present]
    view = None
    for h in to_remove:
        res = pool_call(ctx, settings, project, "unhold", ["--hold-id", h, "--confirm-closed"])
        view = res.get("pool")
    if view is None:
        view = pool_status(ctx, settings, root)
    return {"summary": f"已切回弹性共享（槽位 {slot.get('id', '')}）", "pool": view}


def release_card_slot(ctx: ToolContext, settings: dict, project: dict, *, clear_link: bool = True) -> dict:
    """移除工程池卡片前释放其持久锁/会话锁与租约，并清理专属入口软链（物理目录留池做空闲缓存）。"""
    root = pool_root(project)
    slot = find_slot(ctx, settings, project)
    if slot is None:
        return {"summary": "分支未挂槽，已直接移除卡片", "pool": pool_status(ctx, settings, root)}
    present = set(hold_ids(slot))
    to_remove = [h for h in [*all_pin_holds(project), session_hold(project), operation_hold(project)] if h in present]
    drop_lease = (slot.get("lease") or {}).get("tag") == LEASE_TAG
    want_clear_link = clear_link and bool(slot.get("linkName"))
    view = None
    if to_remove:
        for idx, h in enumerate(to_remove):
            last = idx == len(to_remove) - 1
            opts = ["--hold-id", h, "--confirm-closed"]
            if last and drop_lease:
                opts.append("--release-lease")
            if last and want_clear_link:
                opts.append("--clear-link")
            res = pool_call(ctx, settings, project, "unhold", opts)
            view = res.get("pool")
    else:
        if clear_link and card_copy_id(project):
            opts = ["--hold-id", session_hold(project), "--confirm-closed", "--release-lease", "--clear-link"]
            res = pool_call(ctx, settings, project, "unhold", opts)
            view = res.get("pool")
        else:
            if drop_lease:
                res = pool_call(ctx, settings, project, "release", [])
                view = res.get("pool")
            if want_clear_link:
                res = pool_call(ctx, settings, project, "set-link", ["--link-name", ""])
                view = res.get("pool")
    if view is None:
        view = pool_status(ctx, settings, root)
    return {"summary": f"已归还槽位 {slot.get('id', '')} 至空闲缓存池（物理工作副本保留）", "pool": view}


def _validate_agent_hold_id(raw: str) -> str:
    hold_id = str(raw or "")
    if not hold_id.startswith(AGENT_HOLD_PREFIX):
        raise ToolError(f"Agent 保护 ID 必须以 {AGENT_HOLD_PREFIX} 开头", exit_code=64)
    holder = hold_id[len(AGENT_HOLD_PREFIX):]
    if not AGENT_HOLDER_RE.fullmatch(holder):
        raise ToolError("Agent holder 标识不合法（仅支持 1-120 位 ASCII 字母、数字及 ._:-）", exit_code=64)
    return hold_id


AGENT_HOLD_TTL_RE = re.compile(r"^(\d+)([mh])$")


def _validate_agent_hold_ttl(raw: Any) -> str:
    text = str(raw or "").strip()
    if not text:
        return ""
    m = AGENT_HOLD_TTL_RE.fullmatch(text)
    if not m:
        raise ToolError("ttl 格式不合法（仅支持分钟 m 或小时 h，例如 30m、2h，最长 8h）", exit_code=64)
    val, unit = int(m.group(1)), m.group(2)
    minutes = val * 60 if unit == "h" else val
    if minutes < 1 or minutes > 480:
        raise ToolError("ttl 须在 1 分钟到 8 小时（480m）之间", exit_code=64)
    return text


def agent_hold_slot(
    ctx: ToolContext,
    settings: dict,
    project: dict,
    *,
    hold_id: str,
    owner_pid: Any = None,
    ttl: str = "30m",
    mode: str = "exclusive",
    label: str = "",
) -> dict:
    """为跨项目 Agent（如外部自动化验证）在已挂槽工程池槽位上加保护锁（默认 TTL 租约，可选绑定 PID）。"""
    valid_hold_id = _validate_agent_hold_id(hold_id)
    pid_val: int | None = None
    if owner_pid is not None:
        if isinstance(owner_pid, bool) or not isinstance(owner_pid, int) or owner_pid <= 0:
            raise ToolError("ownerPid 必须为正整数", exit_code=64)
        pid_val = owner_pid
    clean_ttl = _validate_agent_hold_ttl(ttl)
    if pid_val is None and not clean_ttl:
        clean_ttl = "30m"
    clean_mode = str(mode or "exclusive").strip() or "exclusive"
    if clean_mode not in ("exclusive", "attach"):
        raise ToolError("mode 仅支持 exclusive 或 attach", exit_code=64)
    if is_self_managed(project):
        raise ToolError("直连目录不使用工程池保护锁", exit_code=64)
    slot, _logical, physical = slot_for(ctx, settings, project)
    holder = valid_hold_id[len(AGENT_HOLD_PREFIX):]
    effective_label = str(label or "").strip() or f"Agent {holder}"
    res = pool_call(
        ctx, settings, project, "hold",
        hold_options(valid_hold_id, physical, effective_label, owner_pid=pid_val, ttl=clean_ttl, mode=clean_mode),
    )
    root = pool_root(project)
    view = res.get("pool") or pool_status(ctx, settings, root)
    slot_id = str(slot.get("id") or "")
    refreshed = _match_slot(view.get("slots") or [], project)
    expires_at = None
    if isinstance(refreshed, dict):
        for h in refreshed.get("holds") or []:
            if isinstance(h, dict) and h.get("id") == valid_hold_id:
                expires_at = h.get("expiresAt")
                break
    desc_parts = [f"mode={clean_mode}"]
    if clean_ttl:
        desc_parts.append(f"ttl={clean_ttl}")
    if pid_val is not None:
        desc_parts.append(f"PID {pid_val}")
    return {
        "summary": f"已为槽位 {slot_id} 建立 Agent 保护 {valid_hold_id}（{'，'.join(desc_parts)}）",
        "holdId": valid_hold_id,
        "slot": slot_id,
        "physicalPath": str(physical),
        "ownerPid": pid_val,
        "ttl": clean_ttl or None,
        "expiresAt": expires_at,
        "mode": clean_mode,
        "label": effective_label,
        "pool": view,
    }


def agent_unhold_slot(
    ctx: ToolContext,
    settings: dict,
    project: dict,
    *,
    hold_id: str,
) -> dict:
    """解除指定 filauncher-agent:* 保护锁（幂等；绝不触碰 Launcher 会话锁、持久锁、租约或软链）。"""
    valid_hold_id = _validate_agent_hold_id(hold_id)
    if is_self_managed(project):
        raise ToolError("直连目录不使用工程池保护锁", exit_code=64)
    root = pool_root(project)
    slot = find_slot(ctx, settings, project)
    if slot is None:
        return {
            "summary": f"分支未挂槽，无需解除 Agent 保护 {valid_hold_id}",
            "holdId": valid_hold_id,
            "removed": False,
            "holders": [],
            "pool": pool_status(ctx, settings, root),
        }
    present = hold_ids(slot)
    slot_id = str(slot.get("id") or "")
    if valid_hold_id not in present:
        return {
            "summary": f"槽位 {slot_id} 未持有 {valid_hold_id}，无需解除",
            "holdId": valid_hold_id,
            "removed": False,
            "holders": present,
            "pool": pool_status(ctx, settings, root),
        }
    res = pool_call(ctx, settings, project, "unhold", ["--hold-id", valid_hold_id, "--confirm-closed"])
    view = res.get("pool") or pool_status(ctx, settings, root)
    refreshed = _match_slot(view.get("slots") or [], project)
    remaining = hold_ids(refreshed) if isinstance(refreshed, dict) else [h for h in present if h != valid_hold_id]
    return {
        "summary": f"已解除槽位 {slot_id} 的 Agent 保护 {valid_hold_id}",
        "holdId": valid_hold_id,
        "removed": True,
        "holders": remaining,
        "pool": view,
    }


def _win_long_path(path: Path | str) -> str:
    raw = os.path.abspath(str(path))
    if os.name != "nt" or raw.startswith("\\\\?\\"):
        return raw
    if raw.startswith("\\\\"):
        return "\\\\?\\UNC\\" + raw[2:]
    return "\\\\?\\" + raw


def _display_path(raw: str) -> str:
    if raw.startswith("\\\\?\\UNC\\"):
        return "\\\\" + raw[8:]
    if raw.startswith("\\\\?\\"):
        return raw[4:]
    return raw


def _is_reparse_entry(entry: os.DirEntry[str]) -> bool:
    try:
        if entry.is_symlink():
            return True
    except OSError:
        pass
    is_junc = getattr(entry, "is_junction", None)
    if callable(is_junc):
        try:
            if is_junc():
                return True
        except OSError:
            pass
    if os.name == "nt":
        try:
            st = entry.stat(follow_symlinks=False)
            if bool(getattr(st, "st_file_attributes", 0) & 0x0400):
                return True
        except OSError:
            pass
    return False


def _is_reparse_path(path_str: str) -> bool:
    try:
        st = os.lstat(path_str)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    if os.name == "nt" and bool(getattr(st, "st_file_attributes", 0) & 0x0400):
        return True
    return False


def _lower_process_priority() -> None:
    if os.name == "nt":
        try:
            import ctypes
            BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
            kernel32 = ctypes.windll.kernel32
            kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS)
        except Exception:
            pass


def _unlink_one(path_str: str, is_dir: bool) -> str | None:
    def _do() -> None:
        if is_dir:
            os.rmdir(path_str)
        else:
            os.unlink(path_str)

    try:
        _do()
        return None
    except FileNotFoundError:
        return None
    except PermissionError:
        try:
            os.chmod(path_str, stat.S_IWRITE | stat.S_IREAD)
        except OSError:
            pass
        try:
            _do()
            return None
        except FileNotFoundError:
            return None
        except OSError as exc:
            return f"{_display_path(path_str)}（{exc.strerror or exc}）"
    except OSError as exc:
        return f"{_display_path(path_str)}（{exc.strerror or exc}）"


def _fmt_duration(seconds: float) -> str:
    sec = max(0, int(seconds))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h:02d}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def safe_purge_directory(
    ctx: ToolContext,
    target: Path,
    *,
    cancel_event: threading.Event | None = None,
    max_workers: int = 8,
    progress_interval: float = 2.0,
) -> dict[str, Any]:
    """海量小文件稳妥后台删除引擎：
    - 使用 \\?\\ 长路径与低优先级多线程并行删文件，内存占用恒定 O(目录深度)；
    - 严格跳过任何 Junction / Symlink / 重解析点（只摘掉链接本身，绝不穿透外部目标）；
    - 遇到只读自动去只读重试；遇到被占用文件跳过并记录，不中断其余清理，支持取消与断点续删；
    - 不预先遍历数文件总数，通过 O(1) disk_usage 实时反馈磁盘释放 GiB。
    """
    stop = cancel_event or CANCEL_EVENT
    long_target = _win_long_path(target)
    if not os.path.exists(long_target):
        return {"removed": True, "canceled": False, "files": 0, "dirs": 0, "errors": [], "freedGiB": 0.0, "elapsedSec": 0.0}
    if _is_reparse_path(long_target) or not os.path.isdir(long_target):
        raise ToolError(f"目标路径不是普通实体目录，拒绝删除：{target}", exit_code=64)

    _lower_process_priority()
    anchor = target.parent if target.parent.exists() else target
    try:
        start_free = shutil.disk_usage(anchor).free
    except OSError:
        start_free = 0
    started = time.monotonic()
    last_report = started

    files_deleted = 0
    dirs_deleted = 0
    errors: list[str] = []
    max_errors = 20

    def record_error(msg: str | None) -> None:
        if msg and len(errors) < max_errors:
            errors.append(msg)

    def maybe_report(force: bool = False) -> tuple[float, float]:
        nonlocal last_report
        now_t = time.monotonic()
        if not force and now_t - last_report < progress_interval:
            return 0.0, 0.0
        last_report = now_t
        elapsed = now_t - started
        try:
            cur_free = shutil.disk_usage(anchor).free
            freed_gib = max(0.0, (cur_free - start_free) / (1024 ** 3))
            free_gib = cur_free / (1024 ** 3)
        except OSError:
            freed_gib, free_gib = 0.0, 0.0
        msg = (f"正在后台清理 {target}：已删 {files_deleted:,} 文件 / {dirs_deleted:,} 目录，"
               f"耗时 {_fmt_duration(elapsed)}，磁盘已释放 +{freed_gib:.2f} GiB（剩余 {free_gib:.1f} GiB）")
        ctx.progress(msg)
        ctx.log(msg)
        return freed_gib, free_gib

    batch: list[tuple[str, bool]] = []
    BATCH_LIMIT = 128

    def flush_batch(pool: ThreadPoolExecutor) -> None:
        nonlocal files_deleted, dirs_deleted
        if not batch:
            return
        work = batch[:]
        batch.clear()
        futs = [(is_dir, pool.submit(_unlink_one, p, is_dir)) for p, is_dir in work]
        for is_dir, fut in futs:
            err = fut.result()
            if err is None:
                if is_dir:
                    dirs_deleted += 1
                else:
                    files_deleted += 1
            else:
                record_error(err)
        maybe_report()

    ctx.log(f"开始低优先级后台清理目录：{target}（并发线程 {max_workers}，严格跳过软链与目录联接）")
    canceled = False
    stack: list[tuple[str, bool]] = [(long_target, False)]

    with ThreadPoolExecutor(max_workers=max(1, max_workers)) as pool:
        while stack:
            if stop.is_set():
                canceled = True
                break
            cur_dir, visited = stack.pop()
            if visited:
                flush_batch(pool)
                if stop.is_set():
                    canceled = True
                    break
                err = _unlink_one(cur_dir, True)
                if err is None:
                    dirs_deleted += 1
                else:
                    record_error(err)
                maybe_report()
                continue

            stack.append((cur_dir, True))
            subdirs: list[str] = []
            try:
                with os.scandir(cur_dir) as it:
                    for entry in it:
                        if stop.is_set():
                            canceled = True
                            break
                        entry_path = entry.path
                        if _is_reparse_entry(entry):
                            # 严格不进入 Junction / Symlink：只移除链接节点本身
                            is_dir_link = False
                            try:
                                is_dir_link = entry.is_dir(follow_symlinks=False)
                            except OSError:
                                pass
                            err = _unlink_one(entry_path, is_dir_link)
                            if err is not None and is_dir_link:
                                err = _unlink_one(entry_path, False)
                            if err is None:
                                dirs_deleted += 1 if is_dir_link else 0
                                files_deleted += 0 if is_dir_link else 1
                            else:
                                record_error(err)
                            continue
                        try:
                            is_sub = entry.is_dir(follow_symlinks=False)
                        except OSError as exc:
                            record_error(f"{_display_path(entry_path)}（{exc.strerror or exc}）")
                            continue
                        if is_sub:
                            subdirs.append(entry_path)
                        else:
                            batch.append((entry_path, False))
                            if len(batch) >= BATCH_LIMIT:
                                flush_batch(pool)
            except FileNotFoundError:
                continue
            except PermissionError:
                try:
                    os.chmod(cur_dir, stat.S_IWRITE | stat.S_IREAD | stat.S_IEXEC)
                except OSError:
                    pass
                record_error(f"无法读取目录：{_display_path(cur_dir)}")
                continue
            except OSError as exc:
                record_error(f"读取目录失败 {_display_path(cur_dir)}（{exc.strerror or exc}）")
                continue

            flush_batch(pool)
            if canceled:
                break
            for sub in reversed(subdirs):
                stack.append((sub, False))

        flush_batch(pool)

    elapsed = time.monotonic() - started
    try:
        end_free = shutil.disk_usage(anchor).free
        freed_gib = max(0.0, (end_free - start_free) / (1024 ** 3))
    except OSError:
        freed_gib = 0.0
    removed = not os.path.exists(long_target)
    return {
        "removed": removed,
        "canceled": canceled,
        "files": files_deleted,
        "dirs": dirs_deleted,
        "errors": errors,
        "freedGiB": round(freed_gib, 2),
        "elapsedSec": round(elapsed, 1),
    }


def purge_retired_slot(ctx: ToolContext, settings: dict, request: dict) -> dict:
    """阶段 2 彻底删除退役槽位：短暂持锁登记 purging → 池锁外执行海量文件稳妥删除 → 回写 state.json。"""
    p_root = Path(str(request.get("poolRoot") or "")).resolve()
    slot_id = str(request.get("slot") or "").strip()
    if not p_root.is_dir() or not re.fullmatch(r"s\d{2,3}", slot_id):
        raise ToolError("彻底删除参数无效（缺少有效的 poolRoot 或槽位 ID）", exit_code=64)

    begin = pool_run(ctx, settings, p_root, "slot-purge-begin", ["--slot", slot_id, "--owner-pid", str(os.getpid())])
    target_info = begin.get("target") if isinstance(begin.get("target"), dict) else {}
    target_raw = str(target_info.get("path") or "").strip()
    if not target_raw:
        raise ToolError("池引擎未返回待清理路径", exit_code=64)
    target = Path(target_raw)

    vhdx_meta = target_info.get("vhdx")
    if isinstance(vhdx_meta, dict) and vhdx_meta.get("vhdxPath") and vhdx_meta.get("child"):
        base_store = Path(str(vhdx_meta["vhdxPath"])).parent
        child_name = str(vhdx_meta["child"])
        try:
            vhdx_mod.destroy_child(base_store, child_name, force_unmount=True)
            if target.is_dir():
                try:
                    target.rmdir()
                except OSError:
                    pass
            pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--ok"])
            summary = f"已卸载并秒级销毁 VHDX 子盘 {slot_id}（{vhdx_meta['vhdxPath']}）"
            ctx.log(summary)
            return {"summary": summary}
        except Exception as exc:
            pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--error", str(exc)[:400]])
            raise ToolError(f"销毁 VHDX 子盘失败：{exc}", exit_code=30) from exc

    if not target.exists():
        pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--ok"])
        return {"summary": f"目录 {target} 已不存在，已从待删清单清除"}

    try:
        report = safe_purge_directory(ctx, target)
    except Exception as exc:
        pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--error", str(exc)[:400]])
        raise

    if report["removed"]:
        pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--ok"])
        summary = (f"已彻底删除 {slot_id}（{target}）：共清理 {report['files']:,} 文件 / {report['dirs']:,} 目录，"
                   f"耗时 {_fmt_duration(report['elapsedSec'])}，磁盘净释放 +{report['freedGiB']:.2f} GiB")
        ctx.log(summary)
        return {"summary": summary, "purge": report}

    if report["canceled"]:
        msg = (f"已取消清理（已删除 {report['files']:,} 文件 / {report['dirs']:,} 目录，"
               f"释放 +{report['freedGiB']:.2f} GiB），目录仍在待删清单可随时继续清理")
        pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--error", msg])
        raise ToolError(msg, exit_code=130)

    sample = "；".join(report["errors"][:5]) or "仍有未清空目录或被占用文件"
    msg = (f"部分文件被占用无法删除（已清理 {report['files']:,} 文件，释放 +{report['freedGiB']:.2f} GiB），"
           f"请关闭占用程序后点击「继续清理」：{sample}")
    pool_run(ctx, settings, p_root, "slot-purge-finish", ["--slot", slot_id, "--error", msg])
    raise ToolError(msg, exit_code=21)


def _svn_repo_base_url(current_url: str) -> str:
    """从工作副本的完整 SVN URL 推导仓库根（去掉 /trunk 或 /branches/<name>）。"""
    url = (current_url or "").strip().rstrip("/")
    if not url:
        return ""
    if url.endswith("/trunk"):
        return url[: -len("/trunk")]
    marker = "/branches/"
    idx = url.find(marker)
    if idx > 0:
        return url[:idx]
    return ""


def _release_pool_card_best_effort(ctx: ToolContext, settings: dict, project: dict) -> None:
    """切分支前尽量释放弹性共享原分支槽位上的本卡保护与租约，使原槽位立即回归空闲缓存池。"""
    old_branch = str(project.get("branch") or "").strip()
    if not old_branch or is_pinned_slot(project):
        return
    try:
        slot = find_slot(ctx, settings, project)
        if slot is None:
            return
        holds = hold_ids(slot)
        sid = session_hold(project)
        if sid in holds:
            pool_call(ctx, settings, project, "unhold", ["--hold-id", sid, "--confirm-closed", "--release-lease"])
        else:
            pool_call(ctx, settings, project, "release", [])
    except ToolError:
        pass


def switch_branch_project(ctx: ToolContext, settings: dict, project: dict, *,
                          target_branch: str, mode: str = "switch",
                          revision: int | None = None, workcopy_type: str = "",
                          target_link_name: str | None = None) -> dict:
    """统一一等切分支引擎原语：
    - 固定独占池化卡（已挂槽）：直接在当前独占槽位上增量 switch（保留 copyId、持久锁与稳定入口）；
    - 弹性共享池化卡：复用池内已有目标分支空闲槽位，或释放原租约后走正规 claim → prepare → complete 原子切槽；
    - direct 卡：prepare-target 模式安全跳过（留给工具链后续步骤原地切换），switch 模式按 SVN/Git 原地切换。
    """
    branch = (target_branch or "").strip()
    if not branch:
        raise ToolError("缺少目标分支 branch", exit_code=64)

    if is_self_managed(project):
        if mode == "prepare-target":
            return {"skipped": True, "summary": "直连目录由后续步骤原地切换", "branch": str(project.get("branch") or "")}
        logical, physical = direct_root(project)
        if (physical / ".svn").is_dir():
            svn_info = local_svn(ctx, physical)
            base_url = _svn_repo_base_url(str(svn_info.get("svnUrl") or ""))
            if not base_url:
                raise ToolError("无法从当前 SVN 工作副本 URL 推导仓库根地址，无法自动切换分支", exit_code=20)
            target_url = f"{base_url}/trunk" if branch == "trunk" else f"{base_url}/branches/{branch}"
            cmd = ["svn", "--non-interactive", "switch", "--accept", "postpone"]
            if revision is not None:
                cmd += ["-r", str(revision)]
            cmd += [target_url, str(physical)]
            run(ctx, cmd, capture=True)
            insp = inspect_direct(ctx, project)
            return {
                "summary": f"已将直连 SVN 目录切换到 {branch}",
                "branch": str(insp.get("branch") or branch),
                "inspection": insp,
            }
        if (physical / ".git").exists():
            run(ctx, ["git", "-c", "credential.helper=", "-C", str(physical), "checkout", branch], capture=True)
            insp = inspect_direct(ctx, project)
            return {
                "summary": f"已将直连 Git 目录切换到 {branch}",
                "branch": str(insp.get("branch") or branch),
                "inspection": insp,
            }
        raise ToolError("当前直连目录既不是 SVN 也不是 Git 仓库，不支持切分支", exit_code=64)

    root = pool_root(project)
    old_branch = str(project.get("branch") or "").strip()
    cid = card_copy_id(project)
    pinned_card = is_pinned_slot(project)
    view = pool_status(ctx, settings, root, reconcile=True)
    slots = view.get("slots") or []
    current_slot = next((s for s in slots if s.get("branch") == old_branch and (s.get("copy") or None) == cid and s.get("phase") == "ready"), None)

    next_project = {**project, "branch": branch}
    if target_link_name is not None:
        next_project["linkName"] = target_link_name

    if branch == old_branch:
        if current_slot is None:
            mount_branch(ctx, settings, next_project, revision=revision, workcopy_type=workcopy_type)
            view = pool_status(ctx, settings, root)
        elif current_slot.get("path"):
            _run_post_mount_hooks(ctx, settings, next_project, pool_config_for(settings, next_project), view, current_slot, Path(str(current_slot["path"])))
        return {"summary": f"池化卡已对齐分支 {branch}", "branch": branch, "pool": view}

    # 固定独占卡已挂槽时：直接在原独占槽位增量切分支，保留持久锁与独立入口，不抢其他槽位。
    if pinned_card and current_slot is not None and current_slot.get("id"):
        claimed = mount_branch(
            ctx, settings, next_project,
            revision=revision,
            workcopy_type=workcopy_type,
            inplace_slot=str(current_slot["id"]),
        )
        fresh_view = claimed.get("pool") or pool_status(ctx, settings, root)
        return {
            "summary": f"已在独占槽位 {current_slot['id']} 原地切换到分支 {branch}",
            "branch": branch,
            "reusedSlot": current_slot["id"],
            "acquire": claimed,
            "pool": fresh_view,
        }

    # 弹性共享无 copyId 卡片：目标分支若已在池中有就绪主槽，直接零耗时秒切复用，并释放原槽位。
    reusable = None
    if not cid:
        reusable = next((s for s in slots if s.get("branch") == branch and not s.get("copy") and s.get("phase") == "ready"), None)
    _release_pool_card_best_effort(ctx, settings, project)
    if reusable is not None:
        if reusable.get("path"):
            _run_post_mount_hooks(ctx, settings, next_project, pool_config_for(settings, next_project), view, reusable, Path(str(reusable["path"])))
        # 命中缓存槽属于零耗时秒切：若卡片有自定义入口名，需显式对齐 pool 的 work/<linkName> 软链，
        # 否则新卡仍沿用被复用槽位的旧入口名（或不建入口）。
        if card_link_name(next_project):
            try:
                set_card_link(ctx, settings, next_project, card_link_name(next_project))
            except ToolError as link_err:
                ctx.progress(f"对齐独立入口链接失败（不影响秒切复用）：{link_err}")
        fresh_view = pool_status(ctx, settings, root)
        return {
            "summary": f"命中工程池已缓存槽位 {reusable.get('id', '')}，已秒切到 {branch}",
            "branch": branch,
            "reusedSlot": reusable.get("id", ""),
            "pool": fresh_view,
        }

    claimed = mount_branch(ctx, settings, next_project, revision=revision, workcopy_type=workcopy_type)
    fresh_view = claimed.get("pool") or pool_status(ctx, settings, root)
    return {
        "summary": f"已通过工程池切换到分支 {branch} 并更新分支入口链接",
        "branch": branch,
        "acquire": claimed,
        "pool": fresh_view,
    }


def sync_branch_project(ctx: ToolContext, settings: dict, project: dict, *, target_branch: str = "") -> dict:
    """切分支后对齐状态原语：
    - pool 卡：触发池引擎 reconcile（删旧链接、建新 work/<入口名> 链接、更新 state.json）并返回新分支与池视图；
    - direct 卡：重新探测根目录 SVN/Git 状态并返回最新分支与 inspection。
    """
    hint = (target_branch or "").strip()
    if is_self_managed(project):
        insp = inspect_direct(ctx, project)
        actual = str(insp.get("branch") or hint or project.get("branch") or "")
        return {
            "summary": f"已刷新直连目录分支状态（{actual or '普通目录'}）",
            "branch": actual,
            "inspection": insp,
        }
    root = pool_root(project)
    view = pool_status(ctx, settings, root, reconcile=True)
    slots = view.get("slots") or []
    cid = card_copy_id(project)
    resolved = hint
    if resolved and not any(s.get("branch") == resolved and (s.get("copy") or None) == cid for s in slots):
        # 对账后未找到提示分支，则保持当前分支不强改。
        resolved = str(project.get("branch") or "")
    if not resolved:
        resolved = str(project.get("branch") or "")
    return {
        "summary": f"已对账工程池槽位与目录链接（分支 {resolved}）",
        "branch": resolved,
        "pool": view,
    }


def _directory_opener() -> str | None:
    if os.name == "nt":
        return "explorer.exe"
    if sys.platform == "darwin":
        return shutil.which("open")
    if os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"):
        return shutil.which("xdg-open")
    return None


def perform(ctx: ToolContext, request: dict) -> dict:
    return _perform(ctx, request)


def _perform(ctx: ToolContext, request: dict) -> dict:
    ctx.recover_lock = bool(request.get("recoverLock"))
    ctx.recover_lock_only = bool(request.get("recoverLockOnly"))
    action, settings = request["action"], request["settings"]
    raw_project = request.get("project")
    project = raw_project if isinstance(raw_project, dict) else {}
    approved_slot = str(request.get("approvedSlot") or "")
    approved_path = str(request.get("approvedPath") or "")
    if action == "slot-purge":
        return purge_retired_slot(ctx, settings, request)
    if action == "vhdx-reconcile-mounts":
        return vhdx_reconcile_mounts(ctx, settings)
    if action == "vhdx-slot-reset":
        return vhdx_slot_reset(ctx, settings, request)
    if action == "vhdx-slot-audit":
        return vhdx_slot_audit(ctx, settings, request)
    if action == "vhdx-base-list":
        return vhdx_base_list(ctx, settings, request)
    if action == "vhdx-base-meta":
        return vhdx_base_update_meta(ctx, settings, request)
    if action == "vhdx-base-delete":
        return vhdx_base_delete(ctx, settings, request)
    if action == "vhdx-child-destroy":
        return vhdx_child_destroy(ctx, settings, request)
    if action == "vhdx-base-compact":
        return vhdx_base_compact(ctx, settings, request)
    if action == "vhdx-convert":
        return vhdx_convert_slot(ctx, settings, request)
    if action == "vhdx-detach":
        return vhdx_detach_slot(ctx, settings, request)
    if action == "vhdx-base-maintain-begin":
        return vhdx_base_maintain_begin(ctx, settings, request)
    if action == "vhdx-base-maintain-end":
        return vhdx_base_maintain_end(ctx, settings, request)
    if action == "set-link":
        return set_card_link(ctx, settings, project, str(request.get("linkName") or ""))
    if action == "set-pin":
        return set_card_pin(ctx, settings, project, pinned=bool(request.get("pinned")), request=request)
    if action == "release-card":
        return release_card_slot(ctx, settings, project, clear_link=request.get("clearLink") is not False)
    if action == "agent-hold":
        return agent_hold_slot(
            ctx, settings, project,
            hold_id=str(request.get("holdId") or ""),
            owner_pid=request.get("ownerPid"),
            ttl=str(request.get("ttl") if request.get("ttl") is not None else "30m"),
            mode=str(request.get("mode") or "exclusive"),
            label=str(request.get("label") or ""),
        )
    if action == "agent-unhold":
        return agent_unhold_slot(
            ctx, settings, project,
            hold_id=str(request.get("holdId") or ""),
        )
    if action == "switch-branch":
        return switch_branch_project(
            ctx, settings, project,
            target_branch=str(request.get("branch") or ""),
            mode=str(request.get("mode") or "switch"),
            revision=request.get("revision"),
            workcopy_type=str(request.get("workcopyType") or ""),
            target_link_name=request.get("linkName") if "linkName" in request else None,
        )
    if action == "sync-branch":
        return sync_branch_project(
            ctx, settings, project,
            target_branch=str(request.get("branch") or ""),
        )
    if action == "copy-plan":
        args = ["--purpose", "copy" if request.get("forCopy") else "open"]
        if request.get("planCopy") and not card_copy_id(project):
            args.extend(["--copy", request["planCopy"]])
        if request.get("revision") is not None:
            args.extend(["--revision", str(request["revision"])])
        result = pool_call(ctx, settings, project, "plan", args)
        return {"summary": result.get("detail") or "放置计划", "placement": result.get("placement")}
    if action == "copy-candidates":
        result = pool_run(ctx, settings, pool_root(project, require_branch=False), "candidates", [])
        return {"summary": "候选分支查询完成", "choices": result.get("choices", [])}
    if action == "copy-create":
        return create_copy(ctx, settings, project, request.get("revision"), approved_slot, approved_path)
    if action == "finish":
        return finish_copy(ctx, settings, project, request)
    if is_copy(project) and action in {"prepare", "release"}:
        raise ToolError("任务副本不使用挂槽和自动收工，请使用结束任务", exit_code=64)
    if is_self_managed(project) and action in LOCAL_UNSUPPORTED:
        raise ToolError(f"{'Git 工程' if is_git(project) else '直连目录'}由你自己管理，Launcher 不做{LOCAL_UNSUPPORTED[action]}", exit_code=64)
    if action == "inspect":
        return inspect_project(ctx, settings, project, scan_dirty=True, reconcile=True)
    if action == "detect-app":
        return {"executable": resolve_program(request["profile"])}
    if action == "prepare":
        result = mount_branch(ctx, settings, project, approved_slot, approved_path)
        return {"summary": result.get("summary") or result.get("detail") or "已占用分支", "acquire": result, "acquired": True,
                "inspection": inspect_project(ctx, settings, project)}
    if action == "update":
        return update_project(ctx, settings, project)
    if action == "directory":
        opener = _directory_opener()
        if not opener:
            raise ToolError(
                "当前环境不支持打开目录（无图形界面或未找到可用的文件管理器，如 xdg-open / open）",
                exit_code=10,
            )
        if is_self_managed(project):
            logical, _ = direct_root(project)
            acquired = False
            root = logical
        else:
            slot, logical, physical, acquired = ensure_slot(ctx, settings, project, approved_slot, approved_path)
            root = open_root(settings, logical, physical)
        plan = {"kind": "exe", "argv": [opener, str(root)], "cwd": str(root), "runMode": "detach", "console": False}
        return {"deferredLaunch": True, "plan": plan,
                "summary": "已请求打开目录" + ("（已自动分配槽位，租约按池默认时长）" if acquired else ""),
                "acquired": acquired, "inspection": inspect_project(ctx, settings, project)}
    if action == "param-options":
        provider_id = str(request.get("providerId") or "").strip()
        if not provider_id:
            raise ToolError("缺少 providerId", exit_code=64)
        return fetch_param_options(ctx, settings, project if isinstance(project, dict) else None,
                                   provider_id, str(request.get("providerParams") or ""),
                                   str(request.get("projectRoot") or ""))
    if action == "chain-step":
        return execute_chain_step(
            ctx,
            settings,
            project if isinstance(project, dict) else None,
            request.get("step") or {},
            project_root=str(request.get("projectRoot") or ""),
            schedule_mode=bool(request.get("scheduleMode")),
            approved_slot=approved_slot,
            approved_path=approved_path,
        )
    if action in ("run-app", "preview-app"):
        target_project = project if isinstance(project, dict) and project.get("id") and project.get("origin") != "tool" else None
        if action == "preview-app" and request.get("pipelinePreview") is True:
            return preview_chain(
                ctx, settings, target_project,
                request.get("steps") or [],
                project_root=str(request.get("projectRoot") or ""),
            )
        pv = request.get("paramValues") if isinstance(request.get("paramValues"), dict) else None
        return run_standalone_app(
            ctx, settings, request.get("profile", {}),
            project=target_project,
            project_root=str(request.get("projectRoot") or ""),
            param_values=pv,
            preview=(action == "preview-app"),
            approved_slot=approved_slot,
            approved_path=approved_path,
        )
    if action == "release":
        return release_project(ctx, settings, project, request)
    if action in ("open", "preview"):
        if action == "preview" and request.get("pipelinePreview") is True:
            return preview_chain(ctx, settings, project, request.get("steps") or [])
        pv = request.get("paramValues") if isinstance(request.get("paramValues"), dict) else None
        return open_project(ctx, settings, project, request.get("profile", {}), action == "preview",
                            approved_slot, approved_path, pv)
    if action == "tool":
        return run_tool(ctx, settings, project, request.get("toolId"), request.get("params", {}), request, approved_slot, approved_path)
    raise ToolError("未知 Launcher 操作", exit_code=64)


def cmd_launcher_action(ctx: ToolContext, args: dict) -> str:
    request_file = Path(args.get("requestFile", ""))
    if not request_file.is_file():
        raise ToolError("缺少 --request-file", exit_code=64)
    request = read_json(request_file)
    if ctx.dry_run:
        ctx.result_extra = {"action": request.get("action"), "skipped": True}
        return "dry-run：不启动应用，不修改工程或占用"
    result = perform(ctx, request)
    ctx.result_extra = {"result": result}
    return result.get("summary", "操作完成")


def cmd_open_program(ctx: ToolContext, args: dict) -> str:
    """Generic trusted-local CLI primitive; profile+variables file, same command rules as the Launcher."""
    payload = read_json(Path(args.get("requestFile", "")))
    plan = launch_plan(payload["profile"], payload["variables"])
    if ctx.dry_run:
        ctx.result_extra = {"result": plan}
        return "dry-run：启动预览"
    pid = launch_program(plan)
    ctx.result_extra = {"result": {"pid": pid, "plan": plan}}
    return "启动请求已发送（通用入口不负责工程池生命周期）"
