from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Literal

from .launcher import cmd_launcher_action, cmd_open_program, cmd_schedule_run
from .runtime import CHILD_ENV, ToolContext, ToolError, run


def load_rule_categories(path: Path) -> dict[str, tuple[str, ...]]:
    """读取显式传入的 TOML 规则文件的类别，返回去掉尾部斜杠的相对路径。"""
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise ToolError(f"无法读取 SVN 规则文件 {path}: {exc}", exit_code=64, code="INVALID_ARGS") from exc
    if data.get("version") != 1:
        raise ToolError(f"{path}: version 必须为 1", exit_code=64, code="INVALID_ARGS")
    categories = data.get("categories")
    if not isinstance(categories, dict) or not categories:
        raise ToolError(f"{path}: 缺少 [categories]", exit_code=64, code="INVALID_ARGS")
    result: dict[str, tuple[str, ...]] = {}
    for name, items in categories.items():
        if not isinstance(items, list) or not all(isinstance(item, str) for item in items):
            raise ToolError(f"{path}: categories.{name} 必须是字符串数组", exit_code=64, code="INVALID_ARGS")
        rels: list[str] = []
        for item in items:
            rel = item.replace("\\", "/").strip("/")
            parts = rel.split("/")
            if not rel or any(part in ("", ".", "..") for part in parts) or ":" in rel:
                raise ToolError(f"{path}: categories.{name} 含非法路径 {item!r}", exit_code=64, code="INVALID_ARGS")
            rels.append(rel)
        result[name] = tuple(rels)
    return result


def require_tools(ctx: ToolContext, names: tuple[str, ...]) -> None:
    missing = [name for name in names if shutil.which(name) is None]
    if missing:
        raise ToolError(f"缺少工具: {', '.join(missing)}", exit_code=10)


def _parse_revision(raw: object) -> str:
    rev = str(raw or "").strip()
    if rev and (not rev.isdigit() or int(rev) < 1):
        raise ToolError("--revision 必须是正整数（留空按 HEAD）", exit_code=64)
    return rev


def _svn_url_from_xml(xml_text: str) -> str:
    root = ET.fromstring(xml_text)
    entry = root.find("entry")
    if entry is None:
        raise ToolError("svn info xml 无 entry", exit_code=11)
    url = entry.findtext("url")
    if not url:
        raise ToolError("svn info 无 url", exit_code=11)
    return url


# ==================== 通用工具（零项目假设） ====================

_SVN_TRANSIENT_RE = re.compile(
    r"E12010[4568]|E120171|E170013|E175002|E175012|E730053|E730054|E730060"
    r"|Unable to connect|truncated HTTP response body|unexpectedly closed the connection"
    r"|connection reset by peer|connection timed out",
    re.IGNORECASE,
)
_SVN_WC_LOCKED_RE = re.compile(r"E155004|working copy .* locked", re.IGNORECASE)
_SVN_ACCESS_DENIED_RE = re.compile(r"E720005|E155009|拒绝访问|Access is denied|being used by another process", re.IGNORECASE)
_SVN_CONFLICT_RE = re.compile(r"E155015|Tree conflict|Summary of conflicts|remains in conflict", re.IGNORECASE)
_GIT_LOCK_ERROR_RE = re.compile(
    r"Permission denied|Unlink of file|unable to unlink old|index\.lock|拒绝访问|being used by another process",
    re.IGNORECASE,
)
_LOCK_SINGLE_QUOTED_RE = re.compile(r"(?<![A-Za-z])'([^']{3,520})'")
_LOCK_DOUBLE_QUOTED_RE = re.compile(r'"([^"]{3,520})"')
_SVN_SKELTA_OPTS = (
    "--config-option=servers:global:http-bulk-updates=no",
    "--config-option=servers:global:http-timeout=300",
)
_SVN_RETRY_BACKOFFS = (2.0, 5.0, 10.0)


def _is_recover_lock(ctx: ToolContext) -> bool:
    return bool(getattr(ctx, "recover_lock", False)) or os.environ.get("FILAUNCHER_RECOVER_LOCK") == "1"


def _is_recover_lock_only(ctx: ToolContext) -> bool:
    return bool(getattr(ctx, "recover_lock_only", False)) or os.environ.get("FILAUNCHER_RECOVER_LOCK_ONLY") == "1"


def _extract_locked_files(text: str, base_dir: Path) -> list[str]:
    found: list[str] = []
    for line in (text or "").splitlines():
        if not (_SVN_ACCESS_DENIED_RE.search(line) or _GIT_LOCK_ERROR_RE.search(line)):
            continue
        if "permission denied (publickey" in line.lower():
            continue
        candidates = (
            *_LOCK_SINGLE_QUOTED_RE.findall(line),
            *_LOCK_DOUBLE_QUOTED_RE.findall(line),
        )
        for match in candidates:
            raw = match.strip()
            if not raw or raw.startswith(("http://", "https://", "svn://", "ssh://")):
                continue
            if "/" not in raw and "\\" not in raw:
                continue
            p = Path(raw)
            resolved = p if p.is_absolute() else (base_dir / p)
            norm = str(resolved).replace("\\", "/")
            if "/.svn/tmp/" in norm.lower():
                continue
            if not any(x.lower() == norm.lower() for x in found):
                found.append(norm)
    return found


def _attach_lock_hint(ctx: ToolContext, text: str, base_dir: Path, *, needs_recovery: bool = True) -> None:
    if not text:
        return
    if "permission denied (publickey" in text.lower():
        return
    if not (_SVN_ACCESS_DENIED_RE.search(text) or _GIT_LOCK_ERROR_RE.search(text)):
        return
    ctx.result_extra["lockHint"] = {
        "files": _extract_locked_files(text, base_dir),
        "needsRecovery": needs_recovery,
    }


def _recover_svn_lock(ctx: ToolContext, wc: Path) -> str:
    if not (wc / ".svn").is_dir():
        return "跳过 SVN 解锁（目录无 .svn）"
    ctx.progress(f"正在执行 SVN 解锁恢复（svn cleanup）：{wc}")
    out = run(ctx, ["svn", "--non-interactive", "cleanup", str(wc)], cwd=wc, capture=True, allow_fail=True)
    if out.returncode != 0:
        combined = "\n".join((out.stdout or "", *out.tail))
        _attach_lock_hint(ctx, combined, wc, needs_recovery=True)
        detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
        raise ToolError(f"SVN 解锁恢复失败：{detail}", tail=out.tail, exit_code=out.returncode or 1)
    return f"已完成 SVN 解锁恢复：{wc}"


def _resolve_git_dir(repo: Path) -> Path | None:
    dot_git = repo / ".git"
    if dot_git.is_dir():
        return dot_git
    if dot_git.is_file():
        try:
            first = dot_git.read_text(encoding="utf-8", errors="ignore").splitlines()[0].strip()
        except (OSError, IndexError):
            return None
        if first.lower().startswith("gitdir:"):
            target = Path(first[7:].strip())
            return target if target.is_absolute() else (repo / target).resolve()
    return None


def _recover_git_lock(ctx: ToolContext, repo: Path) -> str:
    git_dir = _resolve_git_dir(repo)
    if not git_dir or not git_dir.is_dir():
        return "跳过 Git 解锁（未找到 .git）"
    removed: list[str] = []
    for name in ("index.lock", "HEAD.lock", "shallow.lock"):
        lock_file = git_dir / name
        if lock_file.is_file():
            try:
                lock_file.unlink()
                removed.append(name)
            except OSError as exc:
                _attach_lock_hint(ctx, f"Permission denied: '{lock_file}' ({exc})", repo, needs_recovery=True)
                raise ToolError(f"无法移除 Git 锁文件 {lock_file}：{exc}", exit_code=1) from exc
    if removed:
        ctx.log(f"[LOCK-RECOVER] 已清理残留 Git 锁文件：{', '.join(removed)}")
        return f"已清理 Git 锁文件：{', '.join(removed)}"
    return "未发现残留 Git 锁文件"


def _classify_svn_error(text: str) -> tuple[str, bool, bool]:
    """返回 (error_code, retryable, recoverable)。"""
    if _SVN_ACCESS_DENIED_RE.search(text or ""):
        return ("FILE_LOCK", True, True)
    if _SVN_WC_LOCKED_RE.search(text or ""):
        return ("SVN_WC_LOCKED", True, True)
    if _SVN_CONFLICT_RE.search(text or ""):
        return ("SVN_CONFLICT", False, False)
    if _SVN_TRANSIENT_RE.search(text or ""):
        return ("NET_TRANSIENT", True, True)
    return ("EXEC_FAILED", False, False)


def _classify_git_error(text: str) -> tuple[str, bool, bool]:
    if _GIT_LOCK_ERROR_RE.search(text or "") and "permission denied (publickey" not in (text or "").lower():
        return ("FILE_LOCK", True, True)
    if re.search(r"Could not resolve host|Connection reset|timed out|RPC failed", text or "", re.IGNORECASE):
        return ("NET_TRANSIENT", True, False)
    return ("EXEC_FAILED", False, False)


_CMAKE_CACHE_STALE_RE = re.compile(
    r"CMake Error|does not match the source|Does not match the generator|could not load cache|MSB1009|ZERO_CHECK.*(?:failed|error)",
    re.IGNORECASE,
)


def _classify_build_error(text: str) -> tuple[str, bool, bool]:
    if _SVN_ACCESS_DENIED_RE.search(text or "") or re.search(r"LNK1104|LNK1168|cannot open output file|being used by another process", text or "", re.IGNORECASE):
        return ("FILE_LOCK", True, False)
    if _CMAKE_CACHE_STALE_RE.search(text or ""):
        return ("CMAKE_CACHE_STALE", True, True)
    return ("EXEC_FAILED", False, False)


def _parse_rel_paths(raw: object) -> tuple[str, ...]:
    text = str(raw or "").strip()
    if not text:
        return ()
    out: list[str] = []
    for part in re.split(r"[,;，；\r\n]+", text):
        rel = part.strip().replace("\\", "/")
        if rel and rel != ".":
            rel = rel.strip("/")
        if rel and rel not in out:
            out.append(rel)
    return tuple(out)


def _is_transient_svn_error(text: str) -> bool:
    return bool(_SVN_TRANSIENT_RE.search(text or ""))


def _run_svn_with_retry(
    ctx: ToolContext,
    argv: list[str],
    *,
    cwd: Path,
    wc: Path,
    max_retries: int = 3,
    backoffs: tuple[float, ...] = _SVN_RETRY_BACKOFFS,
) -> None:
    """运行 SVN 网络写命令；命中 ra_serf/HTTP 断流时自动 cleanup 解锁并切换分片传输续传。"""
    for attempt in range(max_retries + 1):
        cur = argv if attempt == 0 else [
            *argv,
            *(opt for opt in _SVN_SKELTA_OPTS if opt not in argv),
        ]
        out = run(ctx, cur, cwd=cwd, allow_fail=True)
        combined = "\n".join((out.stdout or "", *out.tail))
        if out.returncode == 0 and "svn: E" not in combined:
            return
        if attempt < max_retries and _is_transient_svn_error(combined):
            if (wc / ".svn").is_dir():
                ctx.progress(f"SVN 传输中断，正在自动 cleanup 解锁（第 {attempt + 1}/{max_retries} 次续传）")
                run(ctx, ["svn", "--non-interactive", "cleanup", str(wc)], cwd=wc, allow_fail=True)
            delay = backoffs[min(attempt, len(backoffs) - 1)] if backoffs else 0.0
            if delay > 0:
                time.sleep(delay)
            continue
        _attach_lock_hint(ctx, combined, wc, needs_recovery=True)
        code, retryable, recoverable = _classify_svn_error(combined)
        if (
            (wc / ".svn").is_dir()
            and not _SVN_WC_LOCKED_RE.search(combined)
            and not _SVN_ACCESS_DENIED_RE.search(combined)
        ):
            run(ctx, ["svn", "--non-interactive", "cleanup", str(wc)], cwd=wc, allow_fail=True)
        detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
        raise ToolError(
            f"SVN 命令未完成：{detail}",
            tail=out.tail,
            exit_code=out.returncode or 1,
            code=code,
            retryable=retryable,
            recoverable=recoverable,
        )


def _svn_revert_paths(ctx: ToolContext, rels: tuple[str, ...], label: str) -> str:
    """通用 SVN 安全子路径还原（防越界、防误入嵌套工作副本、统一附加锁提示与标准错误码）。"""
    require_tools(ctx, ("svn",))
    root = ctx.project_root.resolve()
    if not (root / ".svn").is_dir():
        raise ToolError("不是 SVN 工作副本根（缺少 .svn）；拒绝还原", exit_code=64, code="INVALID_ARGS")
    for rel in rels:
        if rel == ".":
            continue
        target = root / Path(rel)
        if not target.resolve().is_relative_to(root):
            raise ToolError(f"白名单路径通过链接越出工程根: {rel}", exit_code=64, code="INVALID_ARGS")
        parent = target
        while parent != root:
            if (parent / ".svn").exists():
                raise ToolError(f"白名单内含独立工作副本: {rel}；拒绝还原", exit_code=64, code="INVALID_ARGS")
            parent = parent.parent
    reverted: list[str] = []
    skipped: list[str] = []
    for rel in rels:
        target = root if rel == "." else (root / Path(rel))
        if rel != "." and not target.exists():
            tracked = False
            if not ctx.dry_run:
                info = run(ctx, ["svn", "--non-interactive", "info", "--depth", "empty", str(target)], capture=True, allow_fail=True)
                tracked = info.returncode == 0
            if not tracked:
                skipped.append(rel)
                ctx.log(f"跳过不存在或未检出路径: {rel}")
                continue
        ctx.progress(f"还原路径: {rel}")
        out = run(ctx, ["svn", "--non-interactive", "revert", "-R", str(target)], cwd=ctx.project_root, allow_fail=True)
        combined = "\n".join((out.stdout or "", *out.tail))
        if out.returncode != 0 or "svn: E" in combined:
            _attach_lock_hint(ctx, combined, ctx.project_root, needs_recovery=True)
            code, retryable, recoverable = _classify_svn_error(combined)
            detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
            raise ToolError(
                f"SVN revert 失败（{rel}）：{detail}",
                tail=out.tail,
                exit_code=out.returncode or 1,
                code=code,
                retryable=retryable,
                recoverable=recoverable,
            )
        reverted.append(rel)
    if not reverted and skipped:
        return f"{label}：无已存在路径（跳过 {', '.join(skipped)}）"
    detail = f"已还原: {', '.join(reverted)}" if reverted else "无需还原"
    if skipped:
        detail += f"；跳过: {', '.join(skipped)}"
    return f"{label} 完成（{detail}）"


def _svn_add_paths(ctx: ToolContext, rels: tuple[str, ...]) -> str:
    """通用 SVN 子路径登记（svn add --force，防越界并统一附加锁提示与标准错误码）。"""
    require_tools(ctx, ("svn",))
    root = ctx.project_root.resolve()
    if not ctx.dry_run and not (root / ".svn").is_dir():
        ctx.log("当前目录非 SVN 工作副本，跳过 svn add")
        return "SVN add：非 SVN 工作副本，已跳过"
    added: list[str] = []
    skipped: list[str] = []
    for rel in rels:
        target = root if rel == "." else (root / Path(rel))
        if rel != "." and not target.resolve().is_relative_to(root):
            raise ToolError(f"路径越出工程根: {rel}", exit_code=64, code="INVALID_ARGS")
        if not ctx.dry_run and not target.exists():
            skipped.append(rel)
            ctx.log(f"跳过不存在的路径: {rel}")
            continue
        ctx.progress(f"登记路径: {rel}")
        out = run(ctx, ["svn", "--non-interactive", "add", str(target), "--force"], cwd=ctx.project_root, allow_fail=True)
        combined = "\n".join((out.stdout or "", *out.tail))
        if out.returncode != 0 or "svn: E" in combined:
            _attach_lock_hint(ctx, combined, ctx.project_root, needs_recovery=True)
            code, retryable, recoverable = _classify_svn_error(combined)
            detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
            raise ToolError(
                f"SVN add 失败（{rel}）：{detail}",
                tail=out.tail,
                exit_code=out.returncode or 1,
                code=code,
                retryable=retryable,
                recoverable=recoverable,
            )
        added.append(rel)
    if not added and skipped:
        return f"SVN add：路径不存在，已跳过（{', '.join(skipped)}）"
    detail = f"已登记: {', '.join(added)}" if added else "无需登记"
    if skipped:
        detail += f"；跳过: {', '.join(skipped)}"
    return f"SVN add 完成（{detail}）"


def cmd_svn_tool(ctx: ToolContext, args: dict) -> str:
    """通用 SVN 原子工具（单工作副本，零项目假设）。

    支持 --action：
      - unlock：仅执行 svn cleanup 解除工作副本锁（轻量，不做 pristine 瘦身）
      - cleanup（默认）：svn cleanup 解锁 + svn cleanup --vacuum-pristines 回收空间
      - update：svn update（可选 --revision）
      - switch：svn switch --ignore-ancestry <url>（需 --url，可选 --revision）
      - checkout：首次 svn checkout <url> <projectRoot>（需 --url，可选 --revision）
      - revert：还原指定 --paths 或显式传入的 --rules-file 中的 --rule 类别
      - add：对指定 --paths 执行 svn add --force
      - status：查看工作副本变更状态摘要
    """
    require_tools(ctx, ("svn",))
    action = str(args.get("action") or "").strip().lower() or "cleanup"
    rev = _parse_revision(args.get("revision"))
    url = str(args.get("url") or "").strip()
    rule = str(args.get("rule") or "").strip()
    rules_file = str(args.get("rulesFile") or args.get("rules_file") or "").strip()
    paths = _parse_rel_paths(args.get("paths"))
    wc = str(ctx.project_root)

    if action not in {"unlock", "cleanup", "update", "switch", "checkout", "revert", "add", "status"}:
        raise ToolError(
            f"不支持的 svn-tool 动作：{action}（支持 unlock / cleanup / update / switch / checkout / revert / add / status）",
            exit_code=64,
            code="INVALID_ARGS",
        )

    if action == "checkout":
        if not url:
            raise ToolError("svn-tool checkout 需要指定 --url", exit_code=64, code="INVALID_ARGS")
        if ctx.dry_run:
            return f"dry-run：将 checkout {url}" + (f"@{rev}" if rev else "") + f" 到 {wc}"
        if (ctx.project_root / ".svn").is_dir():
            raise ToolError(f"目标目录已是 SVN 工作副本，请改用 update 或 switch：{wc}", exit_code=64, code="INVALID_ARGS")
        ctx.project_root.mkdir(parents=True, exist_ok=True)
        argv = ["svn", "--non-interactive", "checkout", *(["-r", rev] if rev else []), url, wc]
        _run_svn_with_retry(ctx, argv, cwd=ctx.project_root.parent, wc=ctx.project_root)
        return f"SVN checkout 完成：{wc}" + (f"（@{rev}）" if rev else "")

    if action == "add":
        if not paths:
            raise ToolError("svn-tool add 需要指定 --paths（相对路径，逗号分隔）", exit_code=64, code="INVALID_ARGS")
        if not ctx.dry_run and _is_recover_lock_only(ctx):
            return _recover_svn_lock(ctx, ctx.project_root)
        if not ctx.dry_run and _is_recover_lock(ctx):
            _recover_svn_lock(ctx, ctx.project_root)
        if ctx.dry_run:
            return f"dry-run：将对 {wc} 中的 {', '.join(paths)} 执行 svn add --force"
        return _svn_add_paths(ctx, paths)

    if not ctx.dry_run and not (ctx.project_root / ".svn").is_dir():
        raise ToolError(f"不是 SVN 工作副本（缺少 .svn 目录）：{wc}", exit_code=64, code="INVALID_ARGS")

    if not ctx.dry_run and _is_recover_lock_only(ctx):
        return _recover_svn_lock(ctx, ctx.project_root)

    if action == "unlock":
        if ctx.dry_run:
            return f"dry-run：将对 {wc} 跑 svn cleanup 轻量解锁（不做 pristine 瘦身）"
        out = run(ctx, ["svn", "--non-interactive", "cleanup", wc], capture=True, allow_fail=True)
        if out.returncode != 0:
            combined = "\n".join((out.stdout or "", *out.tail))
            _attach_lock_hint(ctx, combined, ctx.project_root, needs_recovery=True)
            code, retryable, recoverable = _classify_svn_error(combined)
            detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
            raise ToolError(
                f"SVN unlock 未完成：{detail}",
                tail=out.tail,
                exit_code=out.returncode or 1,
                code=code,
                retryable=retryable,
                recoverable=recoverable,
            )
        return f"SVN 轻量解锁：{wc} 完成（svn cleanup）"

    if action == "cleanup":
        if ctx.dry_run:
            return f"dry-run：将对 {wc} 跑 svn cleanup 解锁 + svn cleanup --vacuum-pristines 回收空间"
        for label, options in (("cleanup", ["cleanup", wc]), ("vacuum", ["cleanup", "--vacuum-pristines", wc])):
            out = run(ctx, ["svn", "--non-interactive", *options], capture=True, allow_fail=True)
            if out.returncode != 0:
                combined = "\n".join((out.stdout or "", *out.tail))
                _attach_lock_hint(ctx, combined, ctx.project_root, needs_recovery=True)
                code, retryable, recoverable = _classify_svn_error(combined)
                detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
                raise ToolError(
                    f"SVN {label} 未完成：{detail}",
                    tail=out.tail,
                    exit_code=out.returncode or 1,
                    code=code,
                    retryable=retryable,
                    recoverable=recoverable,
                )
        return f"SVN 清理：{wc} 完成（cleanup 解锁 + vacuum-pristines 回收空间）"

    if action in {"update", "switch", "revert"} and not ctx.dry_run and _is_recover_lock(ctx):
        _recover_svn_lock(ctx, ctx.project_root)

    if action == "revert":
        rels: list[str] = list(paths)
        if rule:
            if not rules_file:
                raise ToolError(
                    "svn-tool revert 使用 --rule 时必须显式指定 --rules-file <TOML路径>",
                    exit_code=64,
                    code="INVALID_ARGS",
                )
            categories = load_rule_categories(Path(rules_file))
            rule_rels = categories.get(rule)
            if not rule_rels:
                raise ToolError(
                    f"未知的 SVN 规则类别：{rule}（可用：{', '.join(sorted(categories.keys()))}）",
                    exit_code=64,
                    code="INVALID_ARGS",
                )
            for item in rule_rels:
                if item not in rels:
                    rels.append(item)
        if not rels:
            raise ToolError("svn-tool revert 需要指定 --paths 或 --rules-file + --rule（防误清整个工作副本）", exit_code=64, code="INVALID_ARGS")
        if ctx.dry_run:
            return f"dry-run：将还原 {wc} 中的 {', '.join(rels)}"
        return _svn_revert_paths(ctx, tuple(rels), f"SVN revert（{rule or '指定路径'}）")

    if action == "update":
        if ctx.dry_run:
            return f"dry-run：将对 {wc} 跑 svn update" + (f"@{rev}" if rev else "（HEAD）")
        argv = ["svn", "--non-interactive", "update", "--accept", "postpone", *(["-r", rev] if rev else []), wc]
        _run_svn_with_retry(ctx, argv, cwd=ctx.project_root, wc=ctx.project_root)
        return f"SVN update 完成：{wc}" + (f"（@{rev}）" if rev else "（HEAD）")

    if action == "switch":
        if not url:
            raise ToolError("svn-tool switch 需要指定 --url", exit_code=64, code="INVALID_ARGS")
        if ctx.dry_run:
            return f"dry-run：将把 {wc} switch 到 {url}" + (f"@{rev}" if rev else "（HEAD）")
        argv = ["svn", "--non-interactive", "switch", "--ignore-ancestry", "--accept", "postpone",
                *(["-r", rev] if rev else []), url, wc]
        _run_svn_with_retry(ctx, argv, cwd=ctx.project_root, wc=ctx.project_root)
        return f"SVN switch 完成：{wc} → {url}" + (f"@{rev}" if rev else "")

    # status
    if ctx.dry_run:
        return f"dry-run：将查看 {wc} 的 svn status"
    out = run(ctx, ["svn", "--non-interactive", "status", wc], capture=True)
    lines = [line for line in out.stdout.splitlines() if line.strip()]
    return f"SVN status：{wc}（{len(lines)} 条改动）" if lines else f"SVN status：{wc} 工作副本干净"


def _git_cmd(args: list[str]) -> list[str]:
    return ["git", *args]


def _run_git_write(ctx: ToolContext, args: list[str], *, cwd: Path, repo: Path) -> None:
    out = run(ctx, _git_cmd(args), cwd=cwd, allow_fail=True)
    if out.returncode == 0:
        return
    combined = "\n".join((out.stdout or "", *out.tail))
    _attach_lock_hint(ctx, combined, repo, needs_recovery=True)
    code, retryable, recoverable = _classify_git_error(combined)
    detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
    raise ToolError(
        f"Git 命令未完成：{detail}",
        tail=out.tail,
        exit_code=out.returncode or 1,
        code=code,
        retryable=retryable,
        recoverable=recoverable,
    )


def _git_align_branch(ctx: ToolContext, repo: Path, branch: str, sub_flags: list[str], *, fallback_branch: str = "", clean_reset: bool = False) -> str:
    if clean_reset:
        _run_git_write(ctx, ["reset", "--hard", "HEAD"], cwd=repo, repo=repo)
        _run_git_write(ctx, ["clean", "-fd"], cwd=repo, repo=repo)
    show = run(ctx, _git_cmd(["show-ref", "--verify", f"refs/heads/{branch}"]), cwd=repo, capture=True, allow_fail=True)
    if show.returncode == 0:
        _run_git_write(ctx, ["checkout", *(["-f"] if clean_reset else []), branch, *sub_flags, "--"], cwd=repo, repo=repo)
        if clean_reset:
            remote = run(ctx, _git_cmd(["show-ref", "--verify", f"refs/remotes/origin/{branch}"]), cwd=repo, capture=True, allow_fail=True)
            if remote.returncode == 0:
                _run_git_write(ctx, ["reset", "--hard", f"origin/{branch}"], cwd=repo, repo=repo)
        return branch
    remote = run(ctx, _git_cmd(["show-ref", "--verify", f"refs/remotes/origin/{branch}"]), cwd=repo, capture=True, allow_fail=True)
    if remote.returncode == 0:
        _run_git_write(ctx, ["checkout", *(["-f"] if clean_reset else []), "-B", branch, f"origin/{branch}", *sub_flags, "--"], cwd=repo, repo=repo)
        return branch
    if fallback_branch and fallback_branch != branch:
        ctx.log(f"[WARN] 找不到本地或远程 Git 分支 {branch}，已自动回退对齐到 {fallback_branch}")
        return _git_align_branch(ctx, repo, fallback_branch, sub_flags, fallback_branch="", clean_reset=clean_reset)
    raise ToolError(f"找不到本地或远程 Git 分支：{branch}", exit_code=11)


def cmd_git_tool(ctx: ToolContext, args: dict) -> str:
    """通用 Git 底座工具（单工作副本，零项目假设）。"""
    require_tools(ctx, ("git",))
    action = str(args.get("action") or "").strip().lower() or "sync"
    branch = str(args.get("branch") or "").strip()
    fallback_branch = str(args.get("fallbackBranch") or args.get("fallback_branch") or "").strip()
    clean_reset = bool(args.get("cleanReset") or args.get("clean_reset"))
    url = str(args.get("url") or "").strip()
    rebase = bool(args.get("rebase"))
    recurse = bool(args.get("recurseSubmodules") or args.get("recurse_submodules"))
    sub_flags = ["--recurse-submodules"] if recurse else []
    repo = ctx.project_root

    if action not in {"sync", "pull", "fetch", "checkout", "status", "clean"}:
        raise ToolError(f"不支持的 git-tool 动作：{action}（支持 sync / pull / fetch / checkout / status / clean）", exit_code=64)

    if action == "sync" and not (repo / ".git").exists():
        if not url:
            if ctx.dry_run:
                return f"dry-run：将同步 Git 仓库 {repo}" + (f"（分支 {branch}）" if branch else "")
            raise ToolError(f"不是 Git 仓库（缺少 .git）；首次克隆请提供 --url：{repo}", exit_code=64)
        if ctx.dry_run:
            return f"dry-run：将 clone {url} 到 {repo}" + (f" 并对齐分支 {branch}" if branch else "")
        if repo.exists() and any(repo.iterdir()):
            raise ToolError(f"目标目录非空且不是 Git 仓库，已停止以免覆盖：{repo}", exit_code=64)
        repo.parent.mkdir(parents=True, exist_ok=True)
        _run_git_write(ctx, ["clone", *sub_flags, url, str(repo)], cwd=repo.parent, repo=repo)
        if branch:
            _git_align_branch(ctx, repo, branch, sub_flags, fallback_branch=fallback_branch, clean_reset=clean_reset)
        return f"Git clone 完成：{repo}" + (f"（{branch}）" if branch else "")

    if not ctx.dry_run and not (repo / ".git").exists():
        raise ToolError(f"不是 Git 仓库（缺少 .git）：{repo}", exit_code=64)

    if not ctx.dry_run and _is_recover_lock_only(ctx):
        return _recover_git_lock(ctx, repo)
    if not ctx.dry_run and action in {"sync", "pull", "checkout", "clean"} and _is_recover_lock(ctx):
        _recover_git_lock(ctx, repo)

    if action == "sync":
        if ctx.dry_run:
            return f"dry-run：将对 {repo} 执行 git fetch" + (f" + checkout {branch}" if branch else "") + " + pull"
        _run_git_write(ctx, ["fetch", "--all", "--prune", *sub_flags], cwd=repo, repo=repo)
        if branch:
            actual = _git_align_branch(ctx, repo, branch, sub_flags, fallback_branch=fallback_branch, clean_reset=clean_reset)
        else:
            actual = ""
        if not clean_reset:
            upstream = run(
                ctx,
                _git_cmd(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
                cwd=repo,
                capture=True,
                allow_fail=True,
            )
            if upstream.returncode == 0:
                pull_args = ["pull", "--rebase" if rebase else "--ff-only", *sub_flags]
                _run_git_write(ctx, pull_args, cwd=repo, repo=repo)
            else:
                ctx.log("当前分支无上游跟踪分支，跳过 git pull")
        return f"Git sync 完成：{repo}" + (f"（{actual or branch}）" if (actual or branch) else "")

    if action == "fetch":
        if ctx.dry_run:
            return f"dry-run：将对 {repo} 执行 git fetch --all --prune"
        _run_git_write(ctx, ["fetch", "--all", "--prune", *sub_flags], cwd=repo, repo=repo)
        return f"Git fetch 完成：{repo}"

    if action == "pull":
        if ctx.dry_run:
            return f"dry-run：将对 {repo} 执行 git pull{' --rebase' if rebase else ' --ff-only'}"
        _run_git_write(ctx, ["pull", "--rebase" if rebase else "--ff-only", *sub_flags], cwd=repo, repo=repo)
        return f"Git pull 完成：{repo}"

    if action == "checkout":
        if not branch:
            raise ToolError("git-tool checkout 需要指定 --branch", exit_code=64)
        if ctx.dry_run:
            return f"dry-run：将把 {repo} 切换到分支 {branch}"
        actual = _git_align_branch(ctx, repo, branch, sub_flags, fallback_branch=fallback_branch, clean_reset=clean_reset)
        return f"Git checkout 完成：{repo} → {actual}"

    if action == "clean":
        if ctx.dry_run:
            return f"dry-run：将对 {repo} 执行 git clean -fd"
        _run_git_write(ctx, ["clean", "-fd"], cwd=repo, repo=repo)
        return f"Git clean 完成：{repo}"

    # status
    if ctx.dry_run:
        return f"dry-run：将查看 {repo} 的 git status"
    out = run(ctx, _git_cmd(["status", "--short", "--branch"]), cwd=repo, capture=True)
    lines = [line for line in out.stdout.splitlines() if line.strip()]
    head = lines[0] if lines else ""
    changes = max(0, len(lines) - 1)
    return f"Git status：{head}（{changes} 条改动）" if head else f"Git status：{repo} 干净"


def cmd_cmake_build(ctx: ToolContext, args: dict) -> str:
    """通用 CMake 构建原子工具（零项目假设）：按指定构建目录、配置与目标顺序执行 `cmake --build`。"""
    require_tools(ctx, ("cmake",))
    raw_dir = str(args.get("buildDir") or args.get("build-dir") or "").strip()
    if not raw_dir:
        raise ToolError("cmake-build 需要指定 --build-dir", exit_code=64)
    build_dir = Path(raw_dir) if Path(raw_dir).is_absolute() else (ctx.project_root / raw_dir)
    config = str(args.get("config") or "Debug").strip() or "Debug"
    raw_targets = str(args.get("target") or "").strip()
    targets = [t.strip() for t in re.split(r"[\s,，]+", raw_targets) if t.strip()]
    if ctx.dry_run:
        t_desc = " → ".join(targets) if targets else "默认目标"
        return f"dry-run：将在 {build_dir} 以 {config} 配置构建 {t_desc}"
    if not build_dir.is_dir():
        raise ToolError(
            f"CMake 构建目录不存在，请先生成工程：{build_dir}",
            exit_code=14,
            code="CMAKE_CACHE_STALE",
            retryable=True,
            recoverable=True,
        )
    if not targets:
        out = run(ctx, ["cmake", "--build", str(build_dir), "--config", config], cwd=build_dir.parent, allow_fail=True)
        if out.returncode != 0:
            combined = "\n".join((out.stdout or "", *out.tail))
            _attach_lock_hint(ctx, combined, ctx.project_root, needs_recovery=False)
            code, retryable, recoverable = _classify_build_error(combined)
            detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
            raise ToolError(
                f"CMake 构建失败：{detail}",
                tail=out.tail,
                exit_code=out.returncode or 1,
                code=code,
                retryable=retryable,
                recoverable=recoverable,
            )
        return f"CMake 构建完成（{config}）"
    for target in targets:
        ctx.progress(f"CMake 构建目标：{target} ({config})")
        out = run(ctx, ["cmake", "--build", str(build_dir), "--config", config, "--target", target], cwd=build_dir.parent, allow_fail=True)
        if out.returncode != 0:
            combined = "\n".join((out.stdout or "", *out.tail))
            _attach_lock_hint(ctx, combined, ctx.project_root, needs_recovery=False)
            code, retryable, recoverable = _classify_build_error(combined)
            detail = out.tail[-1] if out.tail else f"exit={out.returncode}"
            raise ToolError(
                f"CMake 构建目标 {target} 失败：{detail}",
                tail=out.tail,
                exit_code=out.returncode or 1,
                code=code,
                retryable=retryable,
                recoverable=recoverable,
            )
    return f"CMake 构建完成（{' → '.join(targets)}｜{config}）"


# ==================== 标准动态参数提供器（kind: provider） ====================

def _emit_provider_options(options: list[dict[str, str]]) -> str:
    text = json.dumps({"options": options}, ensure_ascii=False)
    sys.stdout.write(text + "\n")
    sys.stdout.flush()
    return text


def _short_iso_date(raw: str) -> str:
    text = (raw or "").strip()
    return text[:10] if len(text) >= 10 else text


def _svn_branch_from_url(url: str) -> tuple[str, str]:
    """返回 (当前分支名, 仓库根目录 URL)。"""
    norm = (url or "").rstrip("/")
    lower = norm.lower()
    if "/branches/" in lower:
        idx = lower.index("/branches/")
        repo_root = norm[:idx]
        rest = norm[idx + len("/branches/"):]
        branch = rest.split("/")[0]
        return (branch, repo_root)
    if lower.endswith("/trunk"):
        return ("trunk", norm[:-len("/trunk")])
    if "/trunk/" in lower:
        idx = lower.index("/trunk/")
        return ("trunk", norm[:idx])
    return ("", norm)


def _list_svn_branches_xml(branches_url: str, timeout: float = 4.2) -> list[tuple[str, str]]:
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.run(
        ["svn", "--non-interactive", "ls", "--xml", branches_url],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=CHILD_ENV,
        creationflags=flags,
    )
    if proc.returncode != 0:
        return []
    entries: list[tuple[str, str]] = []
    try:
        root = ET.fromstring(proc.stdout)
    except ET.ParseError:
        return []
    for entry in root.findall(".//entry"):
        if entry.get("kind") != "dir":
            continue
        name = (entry.findtext("name") or "").strip().strip("/")
        date = (entry.findtext(".//date") or "").strip()
        if name:
            entries.append((name, date))
    entries.sort(key=lambda x: x[1], reverse=True)
    return entries


def cmd_provider_svn_branches(ctx: ToolContext, args: dict) -> str:
    """动态参数提供器：列出当前工程或工程池的 SVN 分支（优先使用池缓存与 pool.toml，兜底 svn info/ls）。"""
    options: list[dict[str, str]] = []
    seen: set[str] = set()

    def push(val: str, label: str = "", desc: str = "") -> None:
        v = (val or "").strip()
        if not v or v in seen:
            return
        seen.add(v)
        item: dict[str, str] = {"value": v}
        if label:
            item["label"] = label
        if desc:
            item["desc"] = desc
        options.append(item)

    current_branch = str(args.get("branch") or "").strip()
    repo_root = ""
    if (ctx.project_root / ".svn").is_dir() and shutil.which("svn"):
        try:
            flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            proc = subprocess.run(
                ["svn", "--non-interactive", "info", "--xml", str(ctx.project_root)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=3.0,
                env=CHILD_ENV,
                creationflags=flags,
            )
            if proc.returncode == 0:
                url = _svn_url_from_xml(proc.stdout)
                detected, repo_root = _svn_branch_from_url(url)
                if detected and not current_branch:
                    current_branch = detected
        except (OSError, subprocess.SubprocessError, ToolError):
            pass

    if current_branch:
        push(current_branch, current_branch, "当前工程分支")

    pool_root_str = str(args.get("poolRoot") or "").strip()
    pool_dir = Path(pool_root_str) if pool_root_str else None
    if pool_dir and (pool_dir / "pool.toml").is_file():
        try:
            cfg = tomllib.loads((pool_dir / "pool.toml").read_text(encoding="utf-8"))
        except (OSError, tomllib.TOMLDecodeError):
            cfg = {}
        aliases = cfg.get("aliases") or {}
        for alias in aliases.keys():
            push(str(alias), str(alias), "主干 / 池别名")
        for proj in cfg.get("projects") or []:
            push(str(proj), str(proj), "工程池常驻分支")
        if not repo_root and isinstance(cfg.get("svnRoot"), str):
            repo_root = str(cfg["svnRoot"]).rstrip("/")
        cache_path = pool_dir / ".pool" / "cache" / "list-from.json"
        used_cache = False
        if cache_path.is_file():
            try:
                cached = json.loads(cache_path.read_text(encoding="utf-8"))
                entries = cached.get("entries") if isinstance(cached, dict) else None
                if isinstance(entries, list) and entries:
                    for item in entries[:60]:
                        if isinstance(item, dict) and item.get("branch"):
                            b = str(item["branch"])
                            dt = _short_iso_date(str(item.get("date") or ""))
                            push(b, b, f"最近提交 {dt}" if dt else "远端分支")
                    used_cache = True
            except (OSError, ValueError):
                pass
        if not used_cache and repo_root and shutil.which("svn"):
            list_from = (cfg.get("branches") or {}).get("listFrom") or ["branches"]
            for rel_dir in list_from[:2]:
                for name, dt in _list_svn_branches_xml(f"{repo_root}/{str(rel_dir).strip('/')}")[:40]:
                    short = _short_iso_date(dt)
                    push(name, name, f"最近提交 {short}" if short else "远端分支")
    else:
        push("trunk", "trunk", "主干分支")
        if repo_root and shutil.which("svn"):
            for name, dt in _list_svn_branches_xml(f"{repo_root}/branches")[:40]:
                short = _short_iso_date(dt)
                push(name, name, f"最近提交 {short}" if short else "远端分支")

    push("trunk", "trunk", "主干分支")
    return _emit_provider_options(options)


def cmd_provider_git_branches(ctx: ToolContext, args: dict) -> str:
    """动态参数提供器：列出当前 Git 仓库（或 --sub-dir 指定子目录）的本地与远程分支。"""
    repo = ctx.project_root
    sub_dir = str(args.get("subDir") or args.get("sub_dir") or "").strip().replace("\\", "/").strip("/")
    if sub_dir:
        candidate = (repo / sub_dir).resolve()
        if candidate.is_relative_to(repo.resolve()) and (candidate / ".git").exists():
            repo = candidate
    if not (repo / ".git").exists() or not shutil.which("git"):
        return _emit_provider_options([])

    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    current = ""
    try:
        head = subprocess.run(
            ["git", "rev-parse", "--abbrev-ref", "HEAD"],
            cwd=str(repo),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2.0,
            env=CHILD_ENV,
            creationflags=flags,
        )
        if head.returncode == 0:
            cur = head.stdout.strip()
            if cur and cur != "HEAD":
                current = cur
    except (OSError, subprocess.SubprocessError):
        pass

    options: list[dict[str, str]] = []
    seen: set[str] = set()

    def push(val: str, desc: str) -> None:
        v = val.strip()
        if not v or v == "HEAD" or v.endswith("/HEAD") or v in seen:
            return
        seen.add(v)
        options.append({"value": v, "label": v, "desc": desc})

    if current:
        push(current, "当前分支")

    try:
        proc = subprocess.run(
            [
                "git",
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname:short)\t%(committerdate:short)\t%(refname)",
                "refs/heads",
                "refs/remotes/origin",
            ],
            cwd=str(repo),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=3.5,
            env=CHILD_ENV,
            creationflags=flags,
        )
        if proc.returncode == 0:
            for line in proc.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) < 3:
                    continue
                short_ref, dt, full_ref = parts[0].strip(), parts[1].strip(), parts[2].strip()
                if full_ref.endswith("/HEAD") or short_ref == "origin":
                    continue
                if full_ref.startswith("refs/heads/"):
                    push(short_ref, f"本地分支 · {dt}" if dt else "本地分支")
                elif full_ref.startswith("refs/remotes/origin/"):
                    name = short_ref[len("origin/"):] if short_ref.startswith("origin/") else short_ref
                    push(name, f"远程 origin · {dt}" if dt else "远程 origin")
                if len(options) >= 60:
                    break
    except (OSError, subprocess.SubprocessError):
        pass

    return _emit_provider_options(options)


def cmd_provider_cmake_presets(ctx: ToolContext, args: dict) -> str:
    """动态参数提供器：递归解析工程 CMakePresets.json / CMakeUserPresets.json（支持 --search-dir 指定相对子目录）。"""
    candidates: list[Path] = []
    search_dir = str(args.get("searchDir") or args.get("search_dir") or "").strip().replace("\\", "/").strip("/")
    if search_dir:
        base = (ctx.project_root / search_dir).resolve()
        if base.is_relative_to(ctx.project_root.resolve()):
            candidates.extend([base / "CMakePresets.json", base / "CMakeUserPresets.json"])
    candidates.extend([
        ctx.project_root / "CMakePresets.json",
        ctx.project_root / "CMakeUserPresets.json",
    ])
    options: list[dict[str, str]] = []
    seen: set[str] = set()
    visited_files: set[str] = set()

    def parse_file(path: Path, depth: int = 0) -> None:
        if depth > 8 or not path.is_file():
            return
        try:
            key = str(path.resolve()).lower()
        except OSError:
            key = str(path).lower()
        if key in visited_files:
            return
        visited_files.add(key)
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        presets = data.get("configurePresets")
        if isinstance(presets, list):
            for item in presets:
                if not isinstance(item, dict) or item.get("hidden") is True:
                    continue
                name = str(item.get("name") or "").strip()
                if not name or name in seen:
                    continue
                seen.add(name)
                label = str(item.get("displayName") or name).strip()
                desc_parts = [str(item.get("description") or "").strip(), str(item.get("generator") or "").strip()]
                desc = " · ".join(p for p in desc_parts if p)
                entry: dict[str, str] = {"value": name, "label": label}
                if desc:
                    entry["desc"] = desc
                options.append(entry)
        includes = data.get("include")
        if isinstance(includes, list):
            for inc in includes:
                if isinstance(inc, str) and inc.strip():
                    inc_path = Path(inc.strip())
                    if not inc_path.is_absolute():
                        inc_path = path.parent / inc_path
                    parse_file(inc_path, depth + 1)

    for candidate in candidates:
        parse_file(candidate)
    return _emit_provider_options(options)


# ==================== 内部卡片引擎工具 ====================

def _launcher_discovery_path() -> Path:
    data_dir = os.environ.get("FILAUNCHER_DATA_DIR", "").strip()
    if data_dir:
        return Path(data_dir) / "discovery.json"
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        return Path(local_app_data) / "FiLauncher" / "discovery.json"
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg_data:
        return Path(xdg_data) / "filauncher" / "discovery.json"
    return Path.home() / ".local" / "share" / "filauncher" / "discovery.json"


def _launcher_api_request(
    method: str,
    route: str,
    payload: dict[str, Any],
    *,
    timeout: float = 60.0,
) -> dict[str, Any]:
    """向本机 FiLauncher 回环 HTTP API 发起认证请求（绕过系统代理）。"""
    discovery_path = _launcher_discovery_path()
    if not discovery_path.is_file():
        raise ToolError(
            f"未找到 FiLauncher 运行时发现文件：{discovery_path}（请确认 FiLauncher 正在运行）",
            exit_code=15,
        )
    try:
        info = json.loads(discovery_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as exc:
        raise ToolError(f"无法读取 discovery.json：{exc}", exit_code=15) from exc
    port = info.get("port")
    token = str(info.get("token") or "").strip()
    if not isinstance(port, int) or port <= 0 or not token:
        raise ToolError("discovery.json 缺少有效的 port 或 token", exit_code=15)

    url = f"http://127.0.0.1:{port}{route}"
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method=method.upper(),
        headers={
            "Host": f"127.0.0.1:{port}",
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json; charset=utf-8",
            "Accept": "application/json",
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        raw = ""
        try:
            raw = exc.read().decode("utf-8", errors="replace")
        except OSError:
            pass
        message = f"FiLauncher API 返回 HTTP {exc.code}"
        try:
            err_obj = json.loads(raw)
            if isinstance(err_obj, dict) and err_obj.get("error"):
                message = str(err_obj["error"])
        except ValueError:
            if raw.strip():
                message = f"{message}: {raw.strip()[:240]}"
        raise ToolError(message, exit_code=15) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise ToolError(f"无法连接 FiLauncher 本机服务（127.0.0.1:{port}）：{exc}", exit_code=15) from exc

    try:
        parsed = json.loads(raw) if raw.strip() else {}
    except ValueError as exc:
        raise ToolError(f"FiLauncher API 返回了非法 JSON：{exc}", exit_code=15) from exc
    if not isinstance(parsed, dict):
        raise ToolError("FiLauncher API 返回了非对象响应", exit_code=15)
    return parsed


def cmd_card_update(ctx: ToolContext, args: dict) -> str:
    """内部原子工具：调用宿主 PATCH /api/projects/{id} 修改卡片名称、备注或工具状态徽章。"""
    project_id = str(args.get("projectId") or "").strip()
    if not project_id:
        raise ToolError("card-update 需要指定 --project-id", exit_code=64)

    payload: dict[str, Any] = {}
    name = args.get("name")
    if isinstance(name, str) and name.strip():
        payload["name"] = name.strip()

    custom_name = args.get("customName")
    if isinstance(custom_name, bool):
        payload["customName"] = custom_name

    note = args.get("note")
    if note is not None:
        payload["note"] = str(note)

    meta_key = str(args.get("metaKey") or "").strip()
    clear_meta = args.get("clearMeta") is True
    if meta_key:
        if clear_meta:
            payload["meta"] = {meta_key: None}
        else:
            meta_value = str(args.get("metaValue") or "").strip()
            if not meta_value:
                raise ToolError("写入工具状态徽章需要提供 --meta-value（或传 --clear-meta 清除）", exit_code=64)
            entry: dict[str, Any] = {"value": meta_value}
            meta_label = str(args.get("metaLabel") or "").strip()
            if meta_label:
                entry["label"] = meta_label
            meta_tone = str(args.get("metaTone") or "").strip()
            if meta_tone:
                entry["tone"] = meta_tone
            payload["meta"] = {meta_key: entry}
    elif clear_meta:
        raise ToolError("--clear-meta 需要配合 --meta-key 使用", exit_code=64)

    if not payload:
        raise ToolError("card-update 至少需要指定 --name / --note / --meta-key 之一", exit_code=64)

    parent_task_id = os.environ.get("FILAUNCHER_TASK_ID", "").strip()
    if parent_task_id:
        payload["parentTaskId"] = parent_task_id

    route = f"/api/projects/{urllib.parse.quote(project_id, safe='')}"
    if ctx.dry_run:
        ctx.log(f"[DRY-RUN] PATCH {route} {json.dumps(payload, ensure_ascii=False)}")
        return f"dry-run: 更新卡片 {project_id}"

    card = _launcher_api_request("PATCH", route, payload, timeout=30.0)
    updated_keys = [k for k in payload.keys() if k != "parentTaskId"]
    card_name = str(card.get("name") or project_id)
    ctx.log(f"已更新卡片「{card_name}」字段：{', '.join(updated_keys)}")
    return f"已更新卡片 {card_name}（{', '.join(updated_keys)}）"


def cmd_card_switch_branch(ctx: ToolContext, args: dict) -> str:
    """内部原子工具：调用宿主一等分支切换/同步接口，支持池化卡槽位切换与直连卡探针同步。"""
    project_id = str(args.get("projectId") or "").strip()
    if not project_id:
        raise ToolError("card-switch-branch 需要指定 --project-id", exit_code=64)

    action = str(args.get("action") or "switch").strip().lower()
    if action not in ("switch", "prepare-target", "sync"):
        raise ToolError(f"card-switch-branch 不支持的 --action：{action}（可选 switch/prepare-target/sync）", exit_code=64)

    rename = str(args.get("rename") or "auto").strip().lower()
    if rename not in ("auto", "always", "never"):
        raise ToolError(f"card-switch-branch 不支持的 --rename：{rename}（可选 auto/always/never）", exit_code=64)

    branch = str(args.get("branch") or "").strip()
    if action in ("switch", "prepare-target") and not branch:
        raise ToolError(f"card-switch-branch --action {action} 需要指定 --branch", exit_code=64)

    payload: dict[str, Any] = {"rename": rename}
    if action != "sync":
        payload["mode"] = action
        payload["branch"] = branch
        revision = str(args.get("revision") or "").strip()
        if revision:
            payload["revision"] = revision
        wc_type = str(args.get("type") or "").strip()
        if wc_type:
            payload["workcopyType"] = wc_type

    parent_task_id = os.environ.get("FILAUNCHER_TASK_ID", "").strip()
    if parent_task_id:
        payload["parentTaskId"] = parent_task_id

    endpoint = "sync-branch" if action == "sync" else "switch-branch"
    route = f"/api/projects/{urllib.parse.quote(project_id, safe='')}/{endpoint}"
    if ctx.dry_run:
        ctx.log(f"[DRY-RUN] POST {route} {json.dumps(payload, ensure_ascii=False)}")
        return f"dry-run: {endpoint} {project_id}"

    timeout = 150.0 if action == "sync" else 14460.0
    ctx.progress(f"调用引擎接口 {endpoint}（mode={action}）")
    result = _launcher_api_request("POST", route, payload, timeout=timeout)
    summary = str(result.get("summary") or "").strip()
    skipped = result.get("skipped") is True
    card = result.get("project") if isinstance(result.get("project"), dict) else {}
    res_branch = str(result.get("branch") or card.get("branch") or branch)
    card_name = str(card.get("name") or "")
    if skipped:
        msg = summary or "已跳过（直连目录由后续步骤切换）"
        ctx.log(msg)
        return msg
    msg = summary or f"分支已切换/同步至 {res_branch}" + (f"（卡片名：{card_name}）" if card_name else "")
    ctx.log(msg)
    return msg


def cmd_pool_shrink(ctx: ToolContext, args: dict) -> str:
    """按 pool.toml [autoExpand] 默认保留数量缩容超限空闲自动扩容槽，并可选 Reset 空闲 VHDX 子盘。"""
    raw_pool = str(args.get("pool") or "").strip()
    if raw_pool:
        pool_ids = [raw_pool]
    else:
        settings = _launcher_api_request("GET", "/api/settings", timeout=15.0)
        pools = settings.get("pools") if isinstance(settings, dict) else []
        pool_ids = [
            str(p.get("id") or "").strip()
            for p in (pools or [])
            if isinstance(p, dict) and str(p.get("id") or "").strip()
        ]
        if not pool_ids:
            return "当前未配置任何工程池，跳过缩容维护"

    payload: dict[str, Any] = {}
    branch = str(args.get("branch") or "").strip()
    if branch:
        payload["branch"] = branch
    default_keep_raw = str(args.get("defaultKeep") if args.get("defaultKeep") is not None else "").strip()
    if default_keep_raw:
        try:
            default_keep = int(default_keep_raw)
        except ValueError as exc:
            raise ToolError(f"--default-keep 须为 0..99 的整数：{default_keep_raw}", exit_code=64) from exc
        if not (0 <= default_keep <= 99):
            raise ToolError(f"--default-keep 须为 0..99 的整数：{default_keep}", exit_code=64)
        payload["defaultKeep"] = default_keep
    if bool(args.get("resetIdle")):
        payload["resetIdle"] = True
    reset_over_raw = str(args.get("resetOverGb") if args.get("resetOverGb") is not None else "").strip()
    if reset_over_raw:
        try:
            reset_over = float(reset_over_raw)
        except ValueError as exc:
            raise ToolError(f"--reset-over-gb 须为正数：{reset_over_raw}", exit_code=64) from exc
        if reset_over <= 0:
            raise ToolError(f"--reset-over-gb 须为正数：{reset_over}", exit_code=64)
        payload["resetOverGb"] = reset_over
    if ctx.dry_run or bool(args.get("preview")):
        payload["dryRun"] = True

    summaries: list[str] = []
    errors: list[str] = []
    for pid in pool_ids:
        route = f"/api/pools/{urllib.parse.quote(pid, safe='')}/shrink"
        res = _launcher_api_request("POST", route, payload, timeout=1800.0)
        summary = str(res.get("summary") or f"工程池 {pid} 处理完成")
        ctx.log(summary)
        summaries.append(summary)
        for err in res.get("errors") or []:
            if isinstance(err, dict):
                errors.append(f"{pid}/{err.get('slot')}: {err.get('error')}")
            else:
                errors.append(f"{pid}: {err}")
    if errors:
        raise ToolError("部分槽位缩容/重置失败：" + "；".join(errors), exit_code=1)
    return "；".join(summaries)


RootPolicy = Literal["required", "optional", "allow_missing"]


@dataclass(frozen=True)
class ToolSpec:
    handler: Callable[[ToolContext, dict[str, Any]], str]
    root: RootPolicy = "required"
    raw_stdout: bool = False


TOOL_SPECS: dict[str, ToolSpec] = {
    # 内部编排底座（无需 --project-root 即可运行）
    "launcher-action": ToolSpec(cmd_launcher_action, root="optional"),
    "schedule-run": ToolSpec(cmd_schedule_run, root="optional"),
    "open-program": ToolSpec(cmd_open_program, root="optional"),
    "card-update": ToolSpec(cmd_card_update, root="optional"),
    "card-switch-branch": ToolSpec(cmd_card_switch_branch, root="optional"),
    "pool-shrink": ToolSpec(cmd_pool_shrink, root="optional"),
    # 通用原子工具（svn-tool / git-tool 支持首次检出/克隆到尚不存在的目录）
    "svn-tool": ToolSpec(cmd_svn_tool, root="allow_missing"),
    "git-tool": ToolSpec(cmd_git_tool, root="allow_missing"),
    "cmake-build": ToolSpec(cmd_cmake_build),
    # 动态参数提供器（kind: provider，纯 JSON 输出到 stdout）
    "provider-svn-branches": ToolSpec(cmd_provider_svn_branches, root="optional", raw_stdout=True),
    "provider-git-branches": ToolSpec(cmd_provider_git_branches, root="optional", raw_stdout=True),
    "provider-cmake-presets": ToolSpec(cmd_provider_cmake_presets, root="optional", raw_stdout=True),
}

TOOLS: dict[str, Callable[[ToolContext, dict[str, Any]], str]] = {
    name: spec.handler for name, spec in TOOL_SPECS.items()
}
